import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Json } from "./models.js";
import { now, round } from "./utils.js";

const readOnly = new Set(["read", "grep", "glob"]);
type Phase = "starting" | "step-started" | "model-stream" | "tool-running" |
  "tool-finished" | "text" | "step-finished";
export interface AgentProgress {
  events: number;
  lastEvent?: string;
  maxSilenceSeconds: number;
  phase: Phase;
  firstEventSeconds?: number;
  lastEventSeconds?: number;
  readOnly: boolean;
  budgetStall?: boolean;
  toolGraceSeconds?: number;
  stream?: {
    samples: number;
    firstSeconds: number;
    lastSeconds: number;
    extendedSteps: number;
    extraSeconds: number;
    budgetExhausted?: boolean;
  };
  idleAttempts?: IdleAttempt[];
}
export interface IdleAttempt {
  progress: AgentProgress;
  decision: string;
  durationSeconds: number;
}

// The CLI may only print a tool_use event *after* the tool exits. At an
// idle boundary consult only this invocation's new, session-scoped metadata.
// Never copy argsPreview, tool output, model text or session IDs into reports.
export function runtimeProbe(env: NodeJS.ProcessEnv) {
  const file = path.join(env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "deveco", "log", "deveco.log");
  let before: fs.Stats | undefined;
  try { before = fs.statSync(file, { throwIfNoEntry: false }); }
  catch { return () => undefined; }
  if (before && !before.isFile()) return () => undefined;
  const start = before?.size ?? 0;
  return (session: string) => {
    let fd: number | undefined;
    try {
      if (!fs.statSync(file).isFile()) return;
      fd = fs.openSync(file, "r");
      const stat = fs.fstatSync(fd), size = stat.size - start;
      if (!stat.isFile() || size <= 0 || size > 4 * 1024 * 1024 ||
          (before && stat.ino !== before.ino)) return;
      const buf = Buffer.alloc(size);
      if (fs.readSync(fd, buf, 0, size, start) !== size) return;
      let phase: Phase | undefined, unsafe = false, running = 0;
      const text = buf.toString("utf8");
      if (!text.endsWith("\n")) return;
      for (const line of text.split(/\r?\n/)) {
        const meta = line.split(" argsPreview=", 1)[0];
        if (!/^timestamp="[^"]+" level=INFO run=\S+ message=/.test(meta)) continue;
        const fields = meta.split(" ");
        if (fields.includes("message=stream") && fields.includes("session.id=" + session) &&
            fields.includes("mode=primary")) {
          // A failed read need not log "completed". A new primary request supersedes it.
          running = 0;
          phase = "model-stream";
        }
        if (!fields.includes("sessionID=" + session)) continue;
        const match = /message="tool execution (starting|completed|failed)" service=tool tool=(\S+)/.exec(meta);
        if (!match) continue;
        if (!readOnly.has(match[2])) unsafe = true;
        running = match[1] === "starting" ? running + 1 : Math.max(0, running - 1);
        phase = running ? "tool-running" : "tool-finished";
      }
      return { phase: running ? "tool-running" as const : phase, unsafe };
    } catch { return; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  };
}

// Sampled deltas do not reset the full idle timer. Only a still active message
// can borrow time, and never from the validation reserve or a future step.
export function streamWaitSeconds(idle: number, age: number, remaining: number): number {
  return Math.max(0, Math.min(Math.min(30, idle / 2) - age, remaining));
}

export function watchAgent(idleSeconds: number, probe?: ReturnType<typeof runtimeProbe>, until = 0,
  canRecover?: () => boolean) {
  const controller = new AbortController(), seen = new Set<string>();
  const started = now();
  const deadline = started + (until - Date.now()) / 1000;
  let last = started, longest = 0, lastEvent: string | undefined;
  let first: number | undefined, session: string | undefined, unsafe = false;
  let phase: Phase = "starting", grace = 0, extended = false;
  let messageKey: string | undefined, seq = 0, samples = 0;
  let firstDelta = 0, lastDelta = 0, currentDelta: number | undefined;
  let extendedSteps = 0, extra = 0, extending = false, budgetExhausted = false;
  function finishExtension(time: number) {
    if (extending) extra += Math.max(0, time - last - idleSeconds);
    extending = false;
  }
  let timer: NodeJS.Timeout | undefined;
  let budgetStall = false;
  // Check only a first, restartable repair. Do not interrupt an active stream,
  // a tool, an edited workspace, or a request with too little restart budget.
  const budget = deadline - started;
  const silence = Math.max(90, Math.min(idleSeconds, budget * 0.4));
  const checkStall = () => {
    const time = now();
    if (!canRecover || controller.signal.aborted || !session || unsafe ||
        phase !== "step-started" || deadline - time < Math.max(90, budget * 0.3) ||
        time - last < silence || (currentDelta !== undefined && time - currentDelta < 60)) return;
    const runtime = probe?.(session);
    if (runtime?.phase !== "model-stream" || runtime.unsafe || !canRecover()) return;
    phase = "model-stream";
    budgetStall = true;
    controller.abort();
  };
  const expire = () => {
    const time = now();
    if (phase === "step-started" && currentDelta !== undefined) {
      const age = time - currentDelta;
      const wait = streamWaitSeconds(idleSeconds, age, deadline - time);
      if (wait > 0) {
        if (!extending) extendedSteps++;
        extending = true;
        timer = setTimeout(expire, Math.ceil(wait * 1000));
        return;
      }
      // A live response reached the allowed budget. Do not misreport an
      // idle failure, replay it, or stack a second tool grace on this wait.
      if (until > 0 && time >= deadline && streamWaitSeconds(idleSeconds, age, Infinity) > 0) {
        budgetExhausted = true;
        phase = "model-stream";
        finishExtension(time);
        controller.abort();
        return;
      }
    }
    finishExtension(time);
    const runtime = session && probe ? probe(session) : undefined;
    if (runtime?.unsafe) unsafe = true;
    if (runtime?.phase === "tool-running") phase = "tool-running";
    else if (phase === "step-started" && runtime?.phase === "model-stream") phase = "model-stream";
    // One bounded extension per silent interval. A stale log cannot keep a job alive.
    if (phase === "tool-running" && !extended) {
      extended = true;
      const extra = Math.min(120, idleSeconds);
      grace += extra;
      timer = setTimeout(expire, extra * 1000);
      return;
    }
    controller.abort();
  };
  if (idleSeconds > 0) timer = setTimeout(expire, idleSeconds * 1000);
  const observeStream = (line: string) => {
    const match = /^ARKTS_STREAM_V1 ([a-f0-9]{64}) ([1-9]\d{0,15})$/.exec(line);
    if (!match) return false;
    const serial = Number(match[2]);
    if (controller.signal.aborted || match[1] !== messageKey || !Number.isSafeInteger(serial) ||
        serial <= seq) return true;
    seq = serial;
    currentDelta = lastDelta = now();
    if (samples === 0) firstDelta = lastDelta;
    samples++;
    return true;
  };
  const observe = (line: string) => {
    if (controller.signal.aborted) return;
    let event: Json;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type === "error") unsafe = true;
    const part = event?.part;
    if (!part || !["step_start", "step_finish", "tool_use", "text"].includes(event.type)) return;
    if (event.sessionID && typeof event.sessionID === "string") {
      session ??= event.sessionID;
      if (session !== event.sessionID || (part.sessionID && part.sessionID !== session)) {
        unsafe = true;
        return;
      }
    }
    const status = part.state?.status;
    if (event.type === "tool_use") {
      if (!readOnly.has(part.tool)) unsafe = true;
      if (!["running", "completed", "error"].includes(status)) return;
    }
    if (event.type === "text" && !String(part.text ?? "").trim()) return;
    const key = createHash("sha256").update(JSON.stringify([
      event.type, event.sessionID, part.id ?? part.callID ?? part.messageID, part.tool, status, part.text,
    ])).digest("hex");
    if (seen.has(key)) return;
    seen.add(key);
    const time = now();
    finishExtension(time);
    currentDelta = undefined;
    messageKey = event.type === "step_start" && session && event.sessionID === session &&
      typeof part.messageID === "string" && part.messageID
      ? createHash("sha256").update(JSON.stringify([session, part.messageID])).digest("hex")
      : undefined;
    first ??= time;
    longest = Math.max(longest, time - last);
    last = time;
    lastEvent = event.type;
    phase = event.type === "step_start" ? "step-started" :
      event.type === "step_finish" ? "step-finished" :
      event.type === "text" ? "text" : status === "running" ? "tool-running" : "tool-finished";
    if (timer) {
      clearTimeout(timer);
      extended = false;
      timer = setTimeout(expire, idleSeconds * 1000);
    }
  };
  return {
    observe, observeStream, signal: controller.signal,
    stop() { clearTimeout(timer); finishExtension(now()); },
    summary(): AgentProgress {
      return { events: seen.size, lastEvent, phase, readOnly: !unsafe,
        ...(budgetStall ? { budgetStall: true } : {}),
        ...(grace ? { toolGraceSeconds: grace } : {}),
        ...(samples ? { stream: { samples, firstSeconds: round(firstDelta - started),
          lastSeconds: round(lastDelta - started), extendedSteps, extraSeconds: round(extra),
          ...(budgetExhausted ? { budgetExhausted: true } : {}) } } : {}),
        ...(first === undefined ? {} : {
          firstEventSeconds: round(first - started), lastEventSeconds: round(last - started),
        }),
        maxSilenceSeconds: round(Math.max(longest, now() - last)) };
    },
    checkStall,
  };
}
