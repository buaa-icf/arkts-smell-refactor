import path from "node:path";
import type { Issue } from "../client/types.js";

export interface CloneRange { startLine: number; endLine: number }
export type CloneRangePair = [CloneRange, CloneRange];
const MAX_PAIRS = 6;

export function isCloneRange(value: unknown): value is CloneRange {
  if (!value || typeof value !== "object") return false;
  const { startLine, endLine } = value as CloneRange;
  return Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine) && startLine >= 1 && endLine >= startLine;
}

function endpoints(issue: Issue) {
  if (issue.relatedTargets?.length !== 1) return null;
  const peer = issue.relatedTargets[0];
  const source = (file: unknown, hash: unknown, range: unknown) => {
    if (typeof file !== "string" || !path.isAbsolute(file) || typeof hash !== "string" ||
        !/^[a-f\d]{64}$/i.test(hash) || !isCloneRange(range)) return null;
    return { file, hash, range: { startLine: range.startLine, endLine: range.endLine } };
  };
  const left = source(issue.absolutePath, issue.sourceSha256, issue);
  const right = source(peer?.filePath, peer?.sourceSha256, peer);
  return left && right ? [left, right] as const : null;
}

/** Advisory findings from the same scan and same byte versions of the two selected files. */
export function relatedCloneRanges(issues: readonly Issue[], selected: Issue): CloneRangePair[] {
  if (selected.smellType !== "code-clone") return [];
  const pair = endpoints(selected);
  if (!pair || path.relative(pair[0].file, pair[1].file) === "") return [];
  const [left, right] = pair;
  const key = (ranges: CloneRangePair) => JSON.stringify(ranges);
  const sameSource = (a: typeof left, b: typeof left) => a.hash === b.hash && path.relative(a.file, b.file) === "";
  const seen = new Set([key([left.range, right.range])]);
  const result: CloneRangePair[] = [];
  for (const row of issues) {
    if (!row.supported || row.rule !== selected.rule) continue;
    const entry = endpoints(row);
    if (!entry) continue;
    const [a, b] = sameSource(entry[0], right) ? [entry[1], entry[0]] : entry;
    if (!sameSource(a, left) || !sameSource(b, right)) continue;
    const ranges: CloneRangePair = [a.range, b.range];
    const id = key(ranges);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(ranges);
    if (result.length >= MAX_PAIRS) break;
  }
  return result;
}

export function readRelatedCloneRanges(raw: unknown): CloneRangePair[] {
  if (!Array.isArray(raw) || raw.length > MAX_PAIRS) return [];
  return raw.filter((row): row is CloneRangePair =>
    Array.isArray(row) && row.length === 2 && isCloneRange(row[0]) && isCloneRange(row[1]))
    .map(pair => pair.map(({ startLine, endLine }) => ({ startLine, endLine })) as CloneRangePair);
}
