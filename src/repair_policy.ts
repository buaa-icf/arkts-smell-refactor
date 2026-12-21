import { createHash } from "node:crypto";
import type { Json } from "./models.js";

// Compare actual diagnostics, never just the stage, exit code or attempt.
// A gate with no usable evidence must not suppress an otherwise valid repair.
function fingerprint(failure: Json): string | undefined {
  let evidence: unknown;
  if (failure.classification === "NO_ALLOWED_PRODUCTION_CHANGE") evidence = "no-change";
  else if (failure.rejectedFiles?.length) evidence = [...failure.rejectedFiles].sort();
  else if (failure.stage === "test" && failure.logTail?.trim()) evidence = failure.logTail.trim();
  else if (failure.issues?.length) {
    evidence = failure.issues.map((issue: Json) => JSON.stringify([
      issue.category, issue.filePath, issue.line, issue.rule, issue.reason, issue.requiredFix,
    ])).sort();
  } else if (failure.logTail?.trim()) evidence = failure.logTail.trim();
  else return undefined;
  return createHash("sha256").update(JSON.stringify([
    failure.stage, failure.classification, evidence,
  ])).digest("hex");
}

export type FailureHistory = Record<string, number>;

export function recordFailure(failure: Json, history: FailureHistory = {}, limit = 2): FailureHistory {
  const key = fingerprint(failure);
  if (!key || !limit || !failure.repairable) return history;
  // Keep earlier fingerprints too. A repair can move the same smell between
  // two methods and back again (A -> B -> A, as in task 019).
  const count = history[key] = (history[key] ?? 0) + 1;
  if (count >= limit) {
    failure.repairable = false;
    failure.stopReason = "REPEATED_FAILURE";
    failure.repeatedFailureCount = count;
    failure.summary += `。相同诊断已出现 ${count} 次，停止自动返修`;
  }
  return history;
}
