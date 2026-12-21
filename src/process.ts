import spawn from "cross-spawn";
import { spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { createInterface } from "node:readline";
export interface ProcessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutSeconds?: number;
  /** A nested gate owns separate POSIX process groups for its CLI children. */
  forwardTermination?: boolean;
  stream?: boolean;
  onOutput?: (text: string) => void;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Consume private progress frames before they can enter the combined log. */
  consumeStderrLine?: (line: string) => boolean;
  input?: string;
}
export interface ProcessOutput {
  code: number | null;
  output: string;
  error?: string;
  cancelled: boolean;
  timedOut: boolean;
  /** Set only after a successful tree stop and the actual close event. */
  terminationConfirmed?: boolean;
}
const activeChildren = new Set<ChildProcess>();
export function installCancellationHandlers(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      for (const child of activeChildren) terminateTree(child);
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
}
export function which(command: string): string | null {
  const extensions =
    process.platform === "win32" && !path.extname(command)
      ? [
          ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
            .split(";")
            .filter(Boolean),
          "",
        ]
      : [""];
  const explicit =
    path.isAbsolute(command) || command.includes("/") || command.includes("\\");
  const directories = explicit
    ? [""]
    : (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of directories)
    for (const ext of extensions) {
      const p = path.resolve(dir.replace(/^"|"$/g, ""), command + ext);
      try {
        if (fs.statSync(p).isFile()) {
          fs.accessSync(
            p,
            process.platform === "win32"
              ? fs.constants.F_OK
              : fs.constants.X_OK,
          );
          return p;
        }
      } catch {}
    }
  return null;
}
export function terminateTree(child: ChildProcess): boolean {
  if (!child.pid) return false;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    // A second kill can emit EPERM on the exiting process and turn a
    // successful validation handoff into an Agent failure.
    if (result.status === 0) return true;
    try {
      child.kill("SIGKILL");
    } catch {}
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
      return true;
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
  return false;
}
export async function runCommand(
  command: string[] | string,
  options: ProcessOptions,
): Promise<ProcessOutput> {
  if (options.signal?.aborted)
    return { code: null, output: "", cancelled: true, timedOut: false };
  return new Promise((resolve) => {
    let output = "",
      error: string | undefined,
      cancelled = false,
      timedOut = false,
      settled = false;
    const child = Array.isArray(command)
      ? spawn(command[0], command.slice(1), {
          cwd: options.cwd,
          env: options.env ?? process.env,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        })
      : spawn(command, [], {
          cwd: options.cwd,
          env: options.env ?? process.env,
          windowsHide: true,
          detached: process.platform !== "win32",
          shell: true,
          stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
    activeChildren.add(child);
    // StringDecoder avoids splitting a multi-byte Chinese character between chunks.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const collectText = (text: string) => {
      output += text;
      if (options.stream) process.stdout.write(text);
      options.onOutput?.(text);
    };
    child.stdout?.on("data", collectText);
    if (options.consumeStderrLine && child.stderr) {
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", line => {
        if (!options.consumeStderrLine!(line)) collectText(line + "\n");
      });
    } else child.stderr?.on("data", collectText);
    if (options.onStdoutLine && child.stdout)
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", options.onStdoutLine);
    if (options.onStderrLine && child.stderr)
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", options.onStderrLine);
    let hardStop: NodeJS.Timeout | undefined, escalation: NodeJS.Timeout | undefined;
    let treeStopped = false;
    const kill = () => {
      if (hardStop) return;
      if (options.forwardTermination && process.platform !== "win32" && child.pid) {
        // Give installCancellationHandlers a chance to reap the detached CLI first.
        child.kill("SIGTERM");
        escalation = setTimeout(() => terminateTree(child), 1000);
      } else treeStopped = terminateTree(child);
      hardStop = setTimeout(() => finish(null), 3000);
    };
    const abort = () => {
      cancelled = true;
      kill();
    };
    const timer =
      options.timeoutSeconds === undefined
        ? undefined
        : setTimeout(
            () => {
              timedOut = true;
              kill();
            },
            Math.max(0, options.timeoutSeconds) * 1000,
          );
    const finish = (code: number | null, closed = false) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      if (timer) clearTimeout(timer);
      if (hardStop) clearTimeout(hardStop);
      if (escalation) clearTimeout(escalation);
      options.signal?.removeEventListener("abort", abort);
      if (cancelled || timedOut) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolve({ code, output, error, cancelled, timedOut,
        ...(closed && treeStopped ? { terminationConfirmed: true } : {}) });
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (e) => {
      error = e.message;
      finish(null);
    });
    child.on("close", code => finish(code, true));
    if (options.input !== undefined) {
      child.stdin?.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code !== "EPIPE") error = e.message;
      });
      child.stdin?.end(options.input, "utf8");
    }
  });
}
export const displayCommand = (command: string[] | string) =>
  typeof command === "string"
    ? command
    : command
        .map((s) => (/[\s"&|<>^]/.test(s) ? JSON.stringify(s) : s))
        .join(" ");
