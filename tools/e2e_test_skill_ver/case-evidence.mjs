import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fragmentReportMessage, matchesFragmentIssue } from "./source-fragments.mjs";

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const samePath = (a, b) => typeof a === "string" && typeof b === "string" && path.relative(a, b) === "";
const read = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const one = (items, description) => {
  check(items.length === 1, description + "需要唯一证据，实际 " + items.length + " 条");
  return items[0];
};

function checkedJson(file) {
  check(fs.lstatSync(file).isFile() && samePath(fs.realpathSync(file), file), "证据文件不存在或通过链接重定向：" + file);
  return read(file);
}

/** Only artifacts owned by the case's process tree may drive rollback or count as evidence. */
export function ownedRuns(state) {
  if (!fs.existsSync(state.runs)) return [];
  check(samePath(state.runs, path.join(state.dir, "runs")) && samePath(state.dir, fs.realpathSync(state.dir)) &&
    samePath(state.runs, fs.realpathSync(state.runs)), "样例运行证据目录不符");
  return fs.readdirSync(state.runs).filter(id => uuid.test(id)).flatMap(id => {
    const dir = path.join(state.runs, id);
    check(samePath(dir, fs.realpathSync(dir)) && fs.lstatSync(dir).isDirectory(), "运行目录不完整：" + dir);
    if (!fs.readdirSync(dir).length) return []; // A hard stop between mkdir and session creation.
    const session = checkedJson(path.join(dir, "session.json"));
    check(uuid.test(state.recoveryToken) && session.batchRecoveryToken === state.recoveryToken &&
      session.runId === id && samePath(session.projectRoot, state.project), "无法确认运行记录归属：" + dir);
    return [{ ...session, id, dir }];
  });
}

export function recoveryFacts(state, records) {
  const tasks = [], transactions = [];
  for (const record of records) {
    if (record.method === "task.prepare" && fs.existsSync(path.join(record.dir, "prepared.json"))) {
      const prep = checkedJson(path.join(record.dir, "prepared.json"));
      check(prep.taskHandle === record.id && samePath(prep.originalRoot, state.project), "准备任务归属不匹配");
      tasks.push(record.id);
    }
    const txFile = path.join(record.dir, "apply-transaction.json");
    if (!fs.existsSync(txFile)) continue;
    const tx = checkedJson(txFile);
    const candidate = checkedJson(path.join(record.dir, "candidate.json"));
    check(tx.candidateId === record.id && candidate.candidateId === record.id &&
      samePath(tx.originalRoot, state.project) && samePath(candidate.originalRoot, state.project) &&
      candidate.taskHandle === record.taskHandle, "应用事务不属于当前工程的候选：" + txFile);
    transactions.push(tx);
  }
  return { tasks, transactions };
}

function cloneQualifiers(message) {
  const type = /^Code Clone (Type-\d+)\b/i.exec(message)?.[1];
  const sides = String(message).split(/\s+is similar to\s+/i).map(side => {
    const range = /:(\d+)-(\d+)(?:\.|$)/.exec(side);
    return {
      member: />\s*([^:>]+):\d+-\d+/.exec(side)?.[1]?.trim(),
      start: range && Number(range[1]), end: range && Number(range[2]),
    };
  });
  return { type, sides };
}

const intersection = (start, end, otherStart, otherEnd) =>
  Math.max(0, Math.min(end, otherEnd) - Math.max(start, otherStart) + 1);

function cloneRangeScore(expected, observed, typeChanged) {
  const size = intersection(expected.start, expected.end, observed.start, observed.end);
  const expectedLength = expected.end - expected.start + 1;
  const observedLength = observed.end - observed.start + 1;
  const comparisonLength = typeChanged ? Math.max(expectedLength, observedLength) :
    Math.min(expectedLength, observedLength);
  if (!size || 2 * size < comparisonLength ||
      (expected.member && observed.member && expected.member !== observed.member)) return 0;
  if (expected.start === observed.start && expected.end === observed.end) return 3;
  // A run can split one labeled pair into smaller windows. Rank by the
  // portion of the labeled region covered, then by the window's containment.
  return size / expectedLength + size / observedLength;
}

function cloneScore(issue, selected, sourceSha256) {
  const { target, report, peers } = selected;
  if (peers.length !== 1 || issue.relatedTargets?.length !== 1) return 0;
  const message = report[0].messages[0], peer = peers[0], related = issue.relatedTargets[0];
  const expected = cloneQualifiers(message.message), observed = cloneQualifiers(issue.message);
  const typeChanged = expected.type && observed.type !== expected.type;
  if (typeChanged && !(expected.type === "Type-2" && observed.type === "Type-3")) return 0;
  const label = [
    { start: message.rangeStart ?? message.line, end: message.rangeEnd ?? message.line, member: expected.sides[0]?.member },
    { start: peer.start, end: peer.end, member: expected.sides[1]?.member },
  ];
  const current = [
    { start: observed.sides[0]?.start ?? issue.startLine, end: observed.sides[0]?.end ?? issue.endLine,
      member: observed.sides[0]?.member },
    { start: related.startLine, end: related.endLine, member: observed.sides[1]?.member },
  ];
  const rank = (a, b) => {
    const first = cloneRangeScore(label[0], current[a], typeChanged),
      second = cloneRangeScore(label[1], current[b], typeChanged);
    return first && second ? first + second + (typeChanged ? 0 : 6) : 0;
  };
  const direct = samePath(issue.absolutePath, target) && issue.sourceSha256 === sourceSha256 &&
    samePath(related.filePath, peer.path) ? rank(0, 1) : 0;
  const reverse = samePath(related.filePath, target) && related.sourceSha256 === sourceSha256 &&
    samePath(issue.absolutePath, peer.path) ? rank(1, 0) : 0;
  return Math.max(direct, reverse);
}

const envyTarget = message => /(?:feature-envious toward|highly coupled to|attribute operations on)\s+['"]([^'"]+)['"]/i.exec(message)?.[1];
const caseKeys = message => new Set(Array.from(
  String(message).matchAll(/(?:Case line counts:\s*|;\s*)(.*?)\s*\(\d+ lines?\)/gi), m => m[1]));
const stableAnonymousName = symbol => String(symbol).replace(/%AM\d+\$/g, "%AM$");

function adjacentLongMethod(issue, target, start, sameSymbol) {
  if (issue.startLine !== start + 1 || !/^[A-Za-z_]\w*$/.test(issue.symbol) || !fs.existsSync(target))
    return false;
  const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
  if (!sameSymbol && !/^\s*@Builder\b/.test(lines[start - 1] ?? "")) return false;
  return new RegExp("^\\s*(?:(?:export|private|public|protected|static|async|function)\\s+)*" +
    issue.symbol + "\\s*\\(").test(lines[start] ?? "");
}

function findingScore(issue, selected, sourceSha256) {
  const { target, report, peers } = selected, m = report[0].messages[0];
  if (!issue.supported || !uuid.test(issue.issueId) || issue.rule !== m.rule) return 0;
  if (peers.length) return cloneScore(issue, selected, sourceSha256);
  if (!samePath(issue.absolutePath, target) || issue.sourceSha256 !== sourceSha256) return 0;
  const start = m.rangeStart ?? m.line, end = m.rangeEnd ?? start;
  const symbol = /(?:method|function)\s+['"]([^'"]+)['"]/i.exec(m.message)?.[1];
  const sameSymbol = symbol ? issue.symbol === symbol : issue.message === m.message;
  const inLabel = intersection(start, end, issue.startLine, issue.endLine) > 0;
  if (m.rule.endsWith("/switch-statement-check")) {
    if (sameSymbol && issue.message === m.message) {
      if (issue.startLine === issue.endLine && issue.startLine === m.line) return 4;
      if (issue.startLine === start && issue.endLine === end) return 3;
      if ((end > start && inLabel) || (start === end && issue.methodRelativeLine === start)) return 1;
    }
    if (!inLabel || end <= start) return 0;
    const expectedCases = caseKeys(m.message), observedCases = caseKeys(issue.message);
    if (expectedCases.size > 1 && [...expectedCases].every(key => observedCases.has(key)) &&
        (sameSymbol || /^%AM\d+$/.test(issue.symbol))) return 2;
    // Related-switch diagnostics summarize the cases of multiple statements.
    return sameSymbol && /^Related switch statements with \d+ combined cases\b/.test(issue.message) ? 1 : 0;
  }
  if (m.rule.endsWith("/feature-envy-check") && sameSymbol && inLabel) {
    const provider = envyTarget(m.message);
    return provider && provider === envyTarget(issue.message) ? 3 : 1;
  }
  const max = message => /\bMax:\s*(\d+)\s*\)/.exec(message)?.[1];
  if (m.rule.endsWith("/long-method-check") && inLabel) {
    if (sameSymbol && issue.startLine === start && issue.endLine === end) return 3;
    if (!max(m.message) || max(issue.message) !== max(m.message)) return 0;
    if (sameSymbol && issue.startLine === start) return 2;
    if (symbol?.includes("%AM") && stableAnonymousName(symbol) === stableAnonymousName(issue.symbol)) return 2;
    // Some labels start on a decorator immediately before the live declaration.
    if (adjacentLongMethod(issue, target, start, sameSymbol)) return sameSymbol ? 2 : 1;
  }
  return 0;
}

export function matchingFindings(issues, selected, sourceSha256) {
  const scored = issues.map(issue => ({ issue, score: findingScore(issue, selected, sourceSha256) }));
  const best = scored.reduce((rank, row) => Math.max(rank, row.score), 0);
  return best ? scored.filter(row => row.score === best).map(row => row.issue) : [];
}

export function liveScanMatches(scan, project, baseline, requiredFiles) {
  return samePath(scan.scopePath, project) && Array.isArray(scan.issues) && Array.isArray(scan.scannedFiles) &&
    !!scan.detector?.rulesSha256 &&
    (baseline === null || (scan.scannedFiles.length === baseline?.scannedFileCount &&
      isDeepStrictEqual(scan.detector, baseline.detector))) &&
    requiredFiles.every(file => scan.scannedFiles.some(actual => samePath(file, actual)));
}

/** A preselected finding must be reproduced by the live detector under the same scope. */
export function reproduceFinding(issues, baseline) {
  const fields = ["rule", "symbol", "startLine", "endLine", "message", "sourceSha256",
    "methodRelativeLine", "relatedTargets", "rawMessage"];
  const matches = issues.filter(issue => issue.supported && uuid.test(issue.issueId) &&
    samePath(issue.absolutePath, baseline.absolutePath) &&
    fields.every(field => isDeepStrictEqual(issue[field], baseline[field])));
  return matches.length === 1 ? matches[0] : undefined;
}

function skillReceipts(state) {
  const directory = path.join(state.runs, "skill-results");
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith(".json") && uuid.test(name.slice(0, -5))).map(name => {
    const file = path.join(directory, name), receipt = checkedJson(file);
    check(receipt.schemaVersion === 1 && receipt.ok && samePath(receipt.responseFile, file) &&
      samePath(receipt.projectRoot, state.project), "Skill 命令回执与工程不符：" + file);
    return receipt;
  });
}

function checkTaskCall(call, editDirectory, promptFile) {
  const input = call?.input;
  const normalized = value => {
    const name = String(value).replaceAll("\\", "/");
    return process.platform === "win32" ? name.toLowerCase() : name;
  };
  const prompt = normalized(input?.prompt ?? "");
  check(input?.subagent_type === "general" && prompt.includes(normalized(editDirectory)) && prompt.includes(normalized(promptFile)),
    "外层原生 task 缺少本轮编辑目录或提示文件的对应证据");
}

export function evaluateSession(state, selected, info, host, checkAppliedTree) {
  check(host.code === 0 && host.sessionId && host.skillLoaded && !host.incomplete && !host.timedOut && !host.stopped,
    host.reason || "DevEco 未在完整会话中成功加载并执行指定 Skill");
  const rows = ownedRuns(state), byMethod = method => rows.filter(r => r.method === method);
  const receipts = skillReceipts(state);
  check(!byMethod("task.execute").length, "检测到后端 execute，未走指定端到端链路");
  const response = row => {
    check(row.state === "SUCCEEDED", "外层操作未完成：" + row.method);
    return checkedJson(path.join(row.dir, "response.json"));
  };
  let selections;
  if (info.fragmentProof) {
    const message = fragmentReportMessage(path.join(state.dir, "input.json"), info.fragmentProof);
    const receipt = one(receipts.filter(row => row.command === "import"), "已核验的批测标注导入");
    const issues = receipt.result?.issues;
    check(!byMethod("scan.start").length && issues?.length === 1 &&
      matchesFragmentIssue(issues[0], message, info.fragmentProof), "导入的异味与已核验源码片段不一致");
    selections = [{ issues }];
  } else {
    check(!receipts.some(row => row.command === "import"), "旧批测链路收到非预期报告导入");
    const scans = byMethod("scan.start").filter(row => row.state === "SUCCEEDED").map(row => ({ row, result: response(row) }))
      .filter(({ row, result }) => samePath(result.runDirectory, row.dir) &&
        liveScanMatches(result, state.project, info.baselineScan, selected.scanFiles));
    check(scans.length, info.baselineScan === null ? "现场扫描缺少工程范围、检测规则或目标文件证据" :
      "现场扫描的工程范围、检测规则或目标文件与预检不一致");
    const scansWithMatches = scans.map(({ row, result }) => ({
      id: row.id, issues: matchingFindings(result.issues, selected, info.sourceSha256),
    }));
    selections = scansWithMatches.filter(scan => scan.issues.length === 1);
    if (!selections.length) {
      check(!byMethod("task.prepare").length && !host.taskCalls.length && !recoveryFacts(state, rows).transactions.length,
        "现场目标无法唯一定位，但外层仍准备任务、调度了子 Agent 或应用了业务修改");
      return { verdict: "INCOMPLETE", reason: "现场扫描未唯一复现清单指定的异味", scanRunIds: scansWithMatches.map(s => s.id) };
    }
  }
  const prep = one(byMethod("task.prepare"), "准备任务"), prepared = response(prep);
  const scan = one(selections.filter(s => s.issues[0].issueId === prepared.issue?.issueId), "选定的原始异味");
  const issue = scan.issues[0];
  check(prepared.taskHandle === prep.id &&
    prepared.issue?.rawMessage?.testKind === selected.item.testKind && samePath(prepared.originalRoot, state.project),
    "实际准备的异味、工程或选测类型与清单不一致");
  const workspace = one(byMethod("task.openWorkspace"), "外层工作区"), opened = response(workspace);
  check(workspace.taskHandle === prep.id && opened.workspaceId === workspace.id && opened.taskHandle === prep.id &&
    samePath(opened.editDirectory, path.join(workspace.dir, "edit")), "外层工作区不属于当前任务");
  const attempts = byMethod("task.validateWorkspace").map(row => ({ row, value: response(row) }))
    .sort((a, b) => a.value.attempt - b.value.attempt);
  check(attempts.length > 0 && attempts.length <= 4 && host.taskCalls.length === attempts.length,
    "外层原生子任务与候选验收轮次数量不符");
  let promptFile = opened.promptFile;
  for (const [i, { row, value }] of attempts.entries()) {
    check(row.taskHandle === prep.id && value.workspaceId === workspace.id && value.attempt === i &&
      value.candidate?.taskHandle === prep.id && value.candidate?.candidateId === row.id &&
      value.result?.externalWorkspaceId === workspace.id && value.result?.externalAttempt === i &&
      value.candidate.verdict === value.result.verdict, "验收候选与外层工作区或轮次不符");
    checkTaskCall(host.taskCalls[i], opened.editDirectory, promptFile);
    if (i < attempts.length - 1) {
      check(value.result.verdict === "FAIL" && value.repairEligible && typeof value.repairPromptFile === "string",
        "外层未取得上一轮返修资格");
      promptFile = value.repairPromptFile;
    }
  }
  const { row, value } = attempts.at(-1), candidate = checkedJson(path.join(row.dir, "candidate.json"));
  check(isDeepStrictEqual(candidate, value.candidate), "候选冻结清单与验收回执不一致");
  const finished = checkedJson(path.join(prep.dir, "finish-result.json"));
  check(finished.state === "FINISHED" && finished.taskHandle === prep.id, "宿主未完成本条任务收尾");
  const summary = { ...(scan.id ? { scanRunId: scan.id } : { selectionMethod: info.fragmentProof.method }),
    issueId: issue.issueId, taskHandle: prep.id, workspaceId: workspace.id,
    attempts: attempts.length, candidateId: row.id, candidateVerdict: candidate.verdict, verdict: candidate.verdict,
    reason: value.result.failureReason ?? value.result.reason };
  const applications = receipts.filter(r => r.command === "apply");
  if (candidate.verdict !== "PASS") {
    check(["BLOCKED", "FAIL", "INCOMPLETE"].includes(candidate.verdict) && !applications.length &&
      !value.repairEligible && !recoveryFacts(state, rows).transactions.length,
      "未完成有效终态、仍可返修或未通过的候选触发了应用");
    return summary;
  }
  const applied = one(applications, "宿主应用回执").result;
  const transaction = one(recoveryFacts(state, rows).transactions, "业务工程应用事务");
  check(applied.candidateId === row.id && transaction.candidateId === row.id && transaction.state === "APPLIED" &&
    isDeepStrictEqual(applied.transaction, transaction), "宿主未通过本候选的事务应用业务改动");
  checkAppliedTree(candidate);
  const validation = one(byMethod("task.validateApplied"), "应用后状态核验"), result = response(validation).result;
  check(validation.taskHandle === prep.id && result?.candidateId === row.id && result.verdict === "PASS" &&
    result.validationMode === "REUSED_CANDIDATE" && samePath(result.candidateEvidenceFrom, row.dir) &&
    isDeepStrictEqual(result, checkedJson(path.join(validation.dir, "backend/result.json"))),
    "写入后缺少同一候选的内容校验和验收复用证据");
  return { ...summary, appliedVerdict: result.verdict, appliedValidationMode: result.validationMode };
}
