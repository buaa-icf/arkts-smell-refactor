import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { hash, IGNORED, now, round, writeJson } from "./utils.js";
import { runtimeProbe, watchAgent, type IdleAttempt, type AgentProgress } from "./agent_progress.js";
import type { ProcessOutput } from "./process.js";

export interface IdlePolicy {
  seconds: number;
  retry: boolean;
  retryUntil: number;
  repair?: boolean;
}
export const IDLE_EXIT = 124;

export function progressFile(taskDir: string, mirror: string) {
  return path.join(taskDir, "agent-progress-" + mirror + ".json");
}

// Include the prompt and repair evidence. An unobserved write must never be
// carried into a new session. Refuse recovery if the snapshot is incomplete.
function snapshot(root: string): string | undefined {
  const digest = createHash("sha256");
  function visit(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      digest.update(path.relative(root, file)).update("\0");
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) digest.update(hash(file));
      else throw new Error("Unsupported workspace entry");
    }
  }
  try { visit(root); return digest.digest("hex"); }
  catch { return undefined; }
}

export function retryDecision(
  progress: AgentProgress, policy: IdlePolicy, stopped: boolean, unchanged: () => boolean,
): string {
  if (!policy.retry) return "retry-disabled";
  if (!stopped) return "stop-unconfirmed";
  if (!progress.readOnly) return "unsafe-tool-or-error";
  if (progress.phase !== "model-stream") return "model-stream-unconfirmed";
  if (!unchanged()) return "workspace-changed-or-unreadable";
  if (policy.retryUntil - Date.now() < Math.min(60, policy.seconds) * 1000)
    return "insufficient-budget";
  return "restart";
}

// The gate retains its original frozen workspace and performs sync only once,
// after a normal completion. Each launch starts a new CLI process and session.
export async function runWithIdleRecovery(
  taskDir: string, cwd: string, env: NodeJS.ProcessEnv, policy: IdlePolicy,
  launch: (monitor: ReturnType<typeof watchAgent>) => Promise<ProcessOutput>,
): Promise<ProcessOutput> {
  const file = progressFile(taskDir, path.basename(cwd));
  const initial = policy.retry ? snapshot(cwd) : undefined;
  const idleAttempts: IdleAttempt[] = [];
  for (;;) {
    const started = now();
    const unchanged = () => !!initial && initial === snapshot(cwd);
    const monitor = watchAgent(policy.seconds, runtimeProbe(env), policy.retryUntil,
      policy.repair && initial && !idleAttempts.length ? unchanged : undefined);
    // The parent can kill the gate at the hard deadline. Keep a last-known
    // snapshot even if the normal completion path never runs.
    const checkpoint = setInterval(() => {
      monitor.checkStall();
      try {
        writeJson(file + ".pending", { ...monitor.summary(), idleAttempts, partial: true });
        fs.renameSync(file + ".pending", file);
      } catch { /* Diagnostic I/O must not interrupt the CLI. */ }
    }, 3000);
    const result = await (async () => {
      try { return await launch(monitor); }
      finally { clearInterval(checkpoint); monitor.stop(); }
    })();
    const progress = monitor.summary();
    if (!monitor.signal.aborted) {
      writeJson(file, { ...progress, idleAttempts });
      return result;
    }
    const decision = progress.stream?.budgetExhausted ? "stream-budget-exhausted" :
      idleAttempts.length ? "retry-exhausted" : retryDecision(
      progress, policy, !!result.terminationConfirmed && !result.error,
      unchanged,
    );
    idleAttempts.push({ progress, decision, durationSeconds: round(now() - started) });
    writeJson(file, { ...progress, idleAttempts });
    console.log(JSON.stringify({ type: "agent_idle", phase: progress.phase, decision }));
    if (decision !== "restart") return { ...result, code: IDLE_EXIT };
  }
}
