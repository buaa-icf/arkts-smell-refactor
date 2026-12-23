import fs from "node:fs";
import path from "node:path";

const readyFile = "workspace-ready.json";
const workspaceIdPattern = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

export function refactorLimitMs(finding) {
  const short = finding.rule.endsWith("/long-method-check") ||
    (finding.rule.endsWith("/code-clone-fragment-check") && /Code Clone Type-\d+ \(same (?:method|class)\)/i.test(finding.message));
  return (short ? 7 : 15) * 60_000;
}

// Advisory only. Never shorten a session, grant extra scoring time, or skip a gate.
export function editBudget(limitMs, ready, history = [], now = process.hrtime.bigint()) {
  if (!ready || !Number.isSafeInteger(limitMs) || limitMs <= 0 || now < ready.clockNs) return;
  const remainingMs = Math.max(0, limitMs - Math.ceil(Number(now - ready.clockNs) / 1e6));
  const samples = history.filter(x => x.action === "validate-workspace" &&
    Number.isFinite(x.durationMs) && x.durationMs > 0).map(x => x.durationMs);
  const reserveMs = Math.max(Math.ceil(limitMs / 4), ...samples.map(ms => Math.ceil(ms * 1.1)));
  const available = Math.max(0, remainingMs - reserveMs);
  const editMs = Math.min(available, Math.ceil(limitMs / 4));
  return { remainingMs, reserveMs, editMs, urgent: available < limitMs / 10 };
}

export function recordWorkspaceReady(directory, workspaceId) {
  if (!workspaceIdPattern.test(workspaceId)) throw new Error("无法确认就绪工作区的 ID");
  // The workflow and the runner use the same host's monotonic clock.
  const ready = { workspaceId, clockNs: process.hrtime.bigint().toString(), readyAt: new Date().toISOString() };
  fs.writeFileSync(path.join(directory, readyFile), JSON.stringify(ready) + "\n", { flag: "wx" });
}

export function readWorkspaceReady(directory) {
  const file = path.join(directory, readyFile);
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const ready = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!workspaceIdPattern.test(ready?.workspaceId) || typeof ready.clockNs !== "string" ||
        !/^\d{1,30}$/.test(ready.clockNs) || !Number.isFinite(Date.parse(ready.readyAt))) return null;
    return { workspaceId: ready.workspaceId, clockNs: BigInt(ready.clockNs), readyAt: ready.readyAt };
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "EBUSY", "EPERM", "EACCES"].includes(error.code)) return null;
    throw error;
  }
}

export function hostDeadline(sessionStart, timeoutMs, ready) {
  const budget = BigInt(timeoutMs) * 1_000_000n;
  const preparationDeadline = sessionStart + budget;
  if (ready && ready.clockNs >= sessionStart && ready.clockNs < preparationDeadline)
    return { deadline: ready.clockNs + budget, phase: "refactor" };
  return { deadline: preparationDeadline, phase: "preparation" };
}

export function sampleTiming(row, started, completed, ready) {
  const pass = row.verdict === "PASS" && row.rollbackVerified === true;
  const usable = ready && ready.clockNs >= started && ready.clockNs <= completed &&
    (row.workspaceId ? row.workspaceId === ready.workspaceId : !pass);
  const refactorDurationMs = usable ? Math.round(Number(completed - ready.clockNs) / 1_000_000) : null;
  return { refactorDurationMs,
    refactorStartedAt: usable ? ready.readyAt : null,
    withinLimit: pass && refactorDurationMs !== null && refactorDurationMs <= row.refactorLimitMs };
}
