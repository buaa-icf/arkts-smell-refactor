import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const sha = value => createHash("sha256").update(value).digest("hex");
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const codeLines = content => content.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
const sha256 = /^[a-f\d]{64}$/;
const samePath = (left, right) => typeof left === "string" && typeof right === "string" && path.relative(left, right) === "";
let fragments;

function bundledFragments() {
  if (!fragments) {
    const bundled = new URL("./batch-source-fragments.json", import.meta.url);
    fragments = readJson(fs.existsSync(bundled) ? bundled : new URL("../../data/batch-source-fragments.json", import.meta.url));
  }
  return fragments;
}

export function fragmentKey(item) {
  const m = item.messages[0];
  return sha(JSON.stringify([item.filePath, m.rule, m.line ?? null, m.rangeStart ?? null, m.rangeEnd ?? null, m.message]));
}

export function fragmentEvidence(sample) {
  const expected = sample.item.sourceFragments ?? bundledFragments()[fragmentKey(sample.item)];
  const files = [sample.target, ...sample.peers.map(peer => peer.path)];
  if (!Array.isArray(expected) || expected.length !== files.length) {
    throw new Error("样例缺少与标注及克隆对端对应的固定源码片段");
  }
  const verified = files.map((file, index) => {
    const { start, end, anchorLine, anchor, digest } = expected[index] ?? {};
    if (![start, end, anchorLine].every(Number.isSafeInteger) || start < 1 || end < start ||
        anchorLine < start || anchorLine > end || typeof anchor !== "string" || !anchor || !sha256.test(digest)) {
      throw new Error("样例的固定源码片段无效");
    }
    const source = fs.readFileSync(file);
    const lines = codeLines(source);
    const exact = new RegExp("^" + escapeRegex(anchor) + "$", "u");
    if (end > lines.length || !exact.test(lines[anchorLine - 1]) || sha(lines.slice(start - 1, end).join("\n")) !== digest) {
      throw new Error(`固定源码片段不匹配：${path.relative(sample.project, file)}:${start}-${end}`);
    }
    return { filePath: file, start, end, sourceSha256: sha(source) };
  });
  return { method: "dataset-source-fragments", files: verified, reportSha256: sha(JSON.stringify(sample.report)) };
}

export function fragmentReportMessage(reportFile, proof) {
  if (proof?.method !== "dataset-source-fragments" || !Array.isArray(proof.files) || !proof.files.length) {
    throw new Error("缺少批测源码片段核验回执");
  }
  const report = readJson(reportFile);
  if (sha(JSON.stringify(report)) !== proof.reportSha256) throw new Error("批测标注在片段核验后发生变化");
  return report[0].messages[0];
}

export function verifyFragmentImport(reportFile, proof, project) {
  const message = fragmentReportMessage(reportFile, proof);
  if (proof.files.some(file => {
    const relative = path.relative(project, file.filePath);
    return !path.isAbsolute(file.filePath) || path.isAbsolute(relative) || relative.split(path.sep)[0] === ".." ||
      !samePath(fs.realpathSync(file.filePath), file.filePath) ||
      sha(fs.readFileSync(file.filePath)) !== file.sourceSha256;
  })) {
    throw new Error("批测源码或标注在片段核验后发生变化");
  }
  return message;
}

export function matchesFragmentIssue(issue, message, proof) {
  if (!issue?.supported || issue.rule !== message.rule || issue.message !== message.message ||
      (issue.relatedTargets?.length ?? 0) + 1 !== proof.files.length) return false;
  const imported = [{ ...issue, filePath: issue.absolutePath }, ...(issue.relatedTargets ?? [])];
  return imported.every(({ filePath, sourceSha256, startLine, endLine }, i) => {
    const verified = proof.files[i];
    return samePath(filePath, verified.filePath) && sourceSha256 === verified.sourceSha256 &&
      verified.start <= startLine && endLine <= verified.end;
  });
}
