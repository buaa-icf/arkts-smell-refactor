import fs from "node:fs";
import path from "node:path";
import type { CommandResult, Json } from "./models.js";
import { readJson } from "./utils.js";
import { signingToolFailure } from "./signing.js";
import { testToolBlocker } from "./test_execution.js";

function version(file: string): string | undefined {
  const s = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (s?.isFile()) return [s.ino, s.ctimeNs, s.mtimeNs, s.size].join("/");
}

// A repair can reuse the task directory. A previous attempt's successful or
// blocked manifest must never explain an unrelated failure of this command.
export function observeGateReport(taskDir: string, name: string): () => Json | undefined {
  const stage = name.split("-repair-")[0];
  if (stage !== "build" && stage !== "test") return () => undefined;
  const file = path.join(taskDir, stage === "test" ? "test-results.json" : "signing-report-build.json");
  const before = version(file);
  return () => {
    try {
      const after = version(file);
      if (after && after !== before) return readJson(file);
    } catch { /* No trustworthy structured report. Retain the command evidence. */ }
  };
}

const code = (v: unknown) => typeof v === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(v) ? v : undefined;
export function gateBlocker(name: string, output: string, matched: string, report?: Json): Partial<CommandResult> {
  const stage = name.split("-repair-")[0];
  if (report?.status === "BLOCKED") {
    const job = Array.isArray(report.jobs) ? report.jobs.find((j: Json) => j?.status === "BLOCKED") : undefined;
    const classification = stage === "build" ? "SIGNING_UNAVAILABLE" :
      code(report.classification) ?? code(job?.classification);
    if (classification && /^(TEST|SIGNING|DEVICE|EMULATOR)_/.test(classification)) {
      const reason = report.reason || job?.reason;
      return { classification, reasonCode: code(report.reasonCode ?? job?.reasonCode),
        ...(typeof reason === "string" ? { reason } : {}) };
    }
  }
  // Only classify commands the configured policy already identified as blocked.
  const marker = [...output.matchAll(/^[ \t]*((?:(?:BUILD|LINTER|SIGNING|SMELL|TEST|CONTRACT|EMULATOR)_)?GATE_BLOCKED|REVIEW_PACKET_BLOCKED|RUNTIME_SMOKE_BASELINE_UNAVAILABLE)\b/gm)].at(-1)?.[1];
  if (marker === "SIGNING_GATE_BLOCKED" || signingToolFailure(matched) || /\b(?:signing|signature)\b/i.test(matched))
    return { classification: "SIGNING_UNAVAILABLE" };
  if (marker && marker !== "GATE_BLOCKED" && marker !== "TEST_GATE_BLOCKED")
    return { classification: marker };
  if (stage === "test") {
    const tool = testToolBlocker(output);
    if (tool) return { classification: tool.classification };
  }
  if (/REVIEW_PACKET_BLOCKED/i.test(matched)) return { classification: "REVIEW_PACKET_BLOCKED" };
  if (/overloaded|rate limit|temporarily unavailable/i.test(matched)) return { classification: "MODEL_SERVICE_UNAVAILABLE" };
  if (/agreements|auth consent|authentication|unauthorized/i.test(matched)) return { classification: "AUTH_REQUIRED" };
  if (/certificate|CERT_|SSL|TLS|ECONNRESET|ENETUNREACH|ETIMEDOUT|network/i.test(matched)) return { classification: "NETWORK_UNAVAILABLE" };
  if (/Invalid project path|Permissions Error/i.test(matched)) return { classification: "PROJECT_ACCESS_BLOCKED" };
  return { classification: marker ?? "GATE_BLOCKED" };
}

export function blockedFailure(failed: CommandResult, attempt: number, review?: Json | null): Json {
  const stage = failed.name.replace(/-format$/, "").split("-repair-")[0].split("-retry-")[0];
  const classification = failed.timeoutKind
    ? (stage === "test" ? "TEST_GATE_TIMEOUT" : "GATE_TIMEOUT")
    : failed.classification ?? (stage === "review-agent" ? "REVIEW_EXECUTION_FAILURE" : "GATE_BLOCKED");
  return {
    schemaVersion: "1.0", attempt, stage, step: failed.name, classification, repairable: false,
    reasonCode: failed.reasonCode, timeoutKind: failed.timeoutKind,
    summary: failed.reason ?? (stage + " 阻塞"),
    issues: Array.isArray(review?.issues) ? review.issues : [],
    ...(review ? { reviewVerdict: "UNCERTAIN", missingEvidence: missingEvidence(review) } : {}),
  };
}

export function missingEvidence(review: Json): string[] {
  return Array.isArray(review.missingEvidence)
    ? review.missingEvidence.filter((item: unknown) => typeof item === "string" && item.trim()) : [];
}
