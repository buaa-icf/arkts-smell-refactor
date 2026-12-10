import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { relatedCloneRanges, type CloneRangePair } from "../src/analysis/clone_ranges.js";
import type { Issue } from "../src/client/types.js";
import { normalizeIssues } from "../src/ide/scan.js";

const matcherUrl = new URL("../../tools/e2e_test_skill_ver/case-evidence.mjs", import.meta.url).href;

test("batch verifies both fixed clone fragments and opens the imported issue without scanning", async t => {
  const { fragmentEvidence } = await import(new URL("../../tools/e2e_test_skill_ver/source-fragments.mjs", import.meta.url).href);
  const { startCase } = await import(new URL("../../tools/e2e_test_skill_ver/case-workflow.mjs", import.meta.url).href);
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arkts-clone-fragment-")));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const left = "entry/src/main/ets/Left.ets", right = "entry/src/main/ets/Right.ets";
  const target = path.join(project, left), peer = path.join(project, right);
  const anchor = "export function clone(x: number) {";
  const fragment = [anchor, "  return x * 2;", "}"].join("\n");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, fragment);
  fs.writeFileSync(peer, "\uFEFF" + fragment.replaceAll("\n", "\r\n"));
  const message = { rule: "@extrulesproject/code-clone-fragment-check", line: 1, rangeStart: 1, rangeEnd: 3,
    message: `Code Clone Type-1: ${left}:1-3 is similar to ${right}:1-3` };
  const report = [{ filePath: left, messages: [message] }];
  const reportFile = path.join(project, "input.json");
  fs.writeFileSync(reportFile, JSON.stringify(report));
  const fingerprint = { start: 1, end: 3, anchorLine: 1, anchor, digest: createHash("sha256").update(fragment).digest("hex") };
  const sample = { project, target, peers: [{ path: peer }], report,
    item: { ...report[0], sourceFragments: [fingerprint, fingerprint] } };
  const fragmentProof = fragmentEvidence(sample);
  const spec = { project, reportFile, fragmentProof, testKind: "local-test" };
  const calls: string[] = [];
  const invoke = async (command: string) => {
    calls.push(command);
    if (command === "import") return { responseFile: "imported.json", result: { issues: normalizeIssues(report, project) } };
    if (command === "prepare") return { result: { taskHandle: "task" } };
    return { result: { workspaceId: "workspace" } };
  };
  assert.equal((await startCase(spec, invoke)).verdict, "READY");
  assert.deepEqual(calls, ["import", "prepare", "open-workspace"]);
  calls.length = 0;
  // Preserve the regex anchor while changing the other clone lines.
  fs.writeFileSync(peer, fragment.replace("x * 2", "x * 3"));
  assert.throws(() => fragmentEvidence(sample), /固定源码片段不匹配/);
  await assert.rejects(startCase(spec, invoke), /片段核验后发生变化/);
  assert.deepEqual(calls, []);
});

test("提交只收尾已达终态的批测候选，只应用本工作区验收通过的候选", async () => {
  const { validateCase } = await import(new URL("../../tools/e2e_test_skill_ver/case-workflow.mjs", import.meta.url).href);
  const workspace = { workspaceId: "workspace", taskHandle: "task" };
  for (const [verdict, repairEligible, expected] of [
    ["PASS", false, ["validate-workspace", "finish", "apply", "validate-applied"]],
    ["FAIL", true, ["validate-workspace"]],
    ["FAIL", false, ["validate-workspace", "finish"]],
  ] as const) {
    const calls: string[] = [];
    const outcome = await validateCase(workspace, async (command: string, ...args: string[]) => {
      calls.push(command);
      if (command === "validate-workspace") return { result: { result: { verdict }, repairEligible,
        candidate: { taskHandle: "task", candidateId: "final-candidate", changes: [], verdict } } };
      if (command === "finish") return { result: { warnings: [], retained: [] } };
      if (command === "apply") {
        assert.deepEqual(args, ["--candidate", "final-candidate", "--confirm", "final-candidate"]);
        return { result: { transaction: { state: "APPLIED" } } };
      }
      return { result: { result: { verdict: "PASS", validationMode: "REUSED_CANDIDATE" } } };
    }, true);
    assert.deepEqual(calls, expected);
    assert.equal(outcome.verdict, verdict);
    assert.equal(outcome.closed, repairEligible ? undefined : true);
  }
});

test("batch workflow dispatches only the unique live counterpart of the preflight finding", async () => {
  const { startCase } = await import(new URL("../../tools/e2e_test_skill_ver/case-workflow.mjs", import.meta.url).href);
  const project = path.resolve("example"), target = path.join(project, "View.ets"), peer = path.join(project, "Shared.ets");
  const detector = { rulesSha256: "rules" };
  const baselineIssue = { issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507", supported: true, absolutePath: target,
    sourceSha256: "source", relatedTargets: [{ filePath: peer, sourceSha256: "paired source" }] };
  const issue = { ...baselineIssue, issueId: "98ec1ec0-84dc-48ba-9c72-feb7470b1a78" };
  const scan = { detector, scopePath: project, scannedFiles: [target, peer], issues: [issue] };
  const spec = { project, baselineScan: { detector, scannedFileCount: 2 }, baselineIssue, scanFiles: [target, peer], testKind: "local-test" };
  const calls: string[][] = [];
  const invoke = async (...args: string[]) => {
    calls.push(args);
    if (args[0] === "scan") return { result: scan, responseFile: "live-scan.json" };
    if (args[0] === "prepare") return { result: { taskHandle: "task" } };
    return { result: { workspaceId: "workspace", editDirectory: "edit", promptFile: "prompt" } };
  };
  assert.equal((await startCase(spec, invoke)).verdict, "READY");
  assert.deepEqual(calls[1], ["prepare", "--from", "live-scan.json", "--issue", issue.issueId, "--test-kind", "local-test"]);
  assert.deepEqual(calls[2], ["open-workspace", "--task", "task"]);
  for (const issues of [[issue, { ...issue, issueId: baselineIssue.issueId }],
    [{ ...issue, relatedTargets: [{ ...issue.relatedTargets[0], sourceSha256: "changed" }] }]]) {
    scan.issues = issues;
    calls.length = 0;
    assert.equal((await startCase(spec, invoke)).verdict, "INCOMPLETE");
    assert.deepEqual(calls, [["scan", "--scope", project]]);
  }
  scan.issues = [issue];
  scan.detector = { rulesSha256: "other rules" };
  assert.equal((await startCase(spec, invoke)).verdict, "INCOMPLETE");
});

test("without batch preflight, the live scan must uniquely match the dataset and source hash", async () => {
  const { startCase } = await import(new URL("../../tools/e2e_test_skill_ver/case-workflow.mjs", import.meta.url).href);
  const project = path.resolve("example"), target = path.join(project, "View.ets");
  const rule = "@extrulesproject/long-method-check", sourceSha256 = "a".repeat(64);
  const issue = { issueId: "98ec1ec0-84dc-48ba-9c72-feb7470b1a78", supported: true, rule, absolutePath: target,
    sourceSha256, symbol: "run", startLine: 10, endLine: 10 };
  const scan = { detector: { rulesSha256: "rules" }, scopePath: project, scannedFiles: [target], issues: [issue] };
  const spec = { project, baselineScan: null, scanFiles: [target], testKind: "local-test",
    selection: { target, sourceSha256, peers: [], report: [{ messages: [{ rule, line: 10, message: "Method 'run' is too long" }] }] } };
  for (const [reply, ready] of [
    [scan, true],
    [{ ...scan, issues: [{ ...issue, sourceSha256: "b".repeat(64) }] }, false],
    [{ ...scan, issues: [issue, { ...issue, issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507" }] }, false],
    [{ ...scan, scannedFiles: [] }, false],
    [{ ...scan, detector: {} }, false],
  ] as const) {
    const calls: string[][] = [];
    const outcome = await startCase(spec, async (...args: string[]) => {
      calls.push(args);
      if (args[0] === "scan") return { result: reply, responseFile: "live-scan.json" };
      if (args[0] === "prepare") return { result: { taskHandle: "task" } };
      return { result: { workspaceId: "workspace" } };
    });
    assert.equal(outcome.verdict, ready ? "READY" : "INCOMPLETE");
    if (ready) assert.deepEqual(calls[1], ["prepare", "--from", "live-scan.json", "--issue", issue.issueId, "--test-kind", "local-test"]);
    else assert.deepEqual(calls, [["scan", "--scope", project]]);
  }
});

test("batch clone context keeps the selected finding and only supplies related evidence from identical source pairs", async () => {
  const { startCase } = await import(new URL("../../tools/e2e_test_skill_ver/case-workflow.mjs", import.meta.url).href);
  const project = path.resolve("project"), left = path.join(project, "Left.ets"), right = path.join(project, "Right.ets");
  const primary: Issue = {
    issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507", supported: true, rule: "@extrulesproject/code-clone-fragment-check",
    smellType: "code-clone", filePath: "Left.ets", message: "", symbol: null, rawMessage: {}, commitHash: "",
    absolutePath: left, sourceSha256: "a".repeat(64), startLine: 10, endLine: 35,
    relatedTargets: [{ filePath: right, sourceSha256: "b".repeat(64), startLine: 20, endLine: 45 }],
  };
  const reversed = { ...primary, issueId: "98ec1ec0-84dc-48ba-9c72-feb7470b1a78", filePath: "Right.ets", absolutePath: right,
    sourceSha256: "b".repeat(64), startLine: 90, endLine: 105,
    relatedTargets: [{ filePath: left, sourceSha256: "a".repeat(64), startLine: 55, endLine: 70 }] };
  const detector = { rulesSha256: "rules" };
  const scan = { detector, scopePath: project, scannedFiles: [left, right], issues: [primary, reversed,
    { ...reversed, sourceSha256: "c".repeat(64) }, { ...reversed, absolutePath: path.join(project, "Other.ets") }] };
  const spec = { project, baselineScan: { detector, scannedFileCount: 2 }, baselineIssue: primary, scanFiles: [left, right], testKind: "local-test" };
  const calls: string[][] = [];
  let captured: CloneRangePair[] = [];
  const result = await startCase(spec, async (...args: string[]) => {
    calls.push(args);
    if (args[0] === "scan") return { result: scan, responseFile: "live-scan.json" };
    if (args[0] === "prepare") {
      const selected = scan.issues.find(issue => issue.issueId === args[4]);
      assert.ok(selected);
      captured = relatedCloneRanges(scan.issues, selected);
      return { result: { taskHandle: "task" } };
    }
    return { result: { workspaceId: "workspace", editDirectory: "edit", promptFile: "prompt" } };
  });
  assert.equal(result.verdict, "READY");
  assert.deepEqual(calls[1], ["prepare", "--from", "live-scan.json", "--issue", primary.issueId, "--test-kind", "local-test"]);
  assert.deepEqual(captured, [[{ startLine: 55, endLine: 70 }, { startLine: 90, endLine: 105 }]]);
});

test("the official declaration point identifies the labeled method despite an updated measured length", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Api.ets");
  const rule = "@extrulesproject/long-method-check";
  const message = (length: string, limit = 50) => `Method 'sendRequest' is too long. Consider refactoring. (Current: ${length}, Max: ${limit})`;
  const selected = { target, peers: [], report: [{ messages: [{ rule, message: message("111 statements"), line: 67, rangeStart: 67, rangeEnd: 141 }] }] };
  const issue = { supported: true, absolutePath: target, sourceSha256: "source", issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507",
    symbol: "sendRequest", message: message("55 lines"), rule, startLine: 67, endLine: 67 };
  assert.deepEqual(matchingFindings([issue], selected, "source"), [issue]);
  assert.deepEqual(matchingFindings([{ ...issue, startLine: 68, endLine: 68 }], selected, "source"), []);
  assert.deepEqual(matchingFindings([{ ...issue, message: message("55 lines", 80) }], selected, "source"), []);
  assert.deepEqual(matchingFindings([issue], selected, "different source"), []);
  const exact = { ...issue, endLine: 141 };
  assert.deepEqual(matchingFindings([issue, exact], selected, "source"), [exact]);
});

test("switch findings honor the diagnostic line and an unambiguous point inside the labeled context", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Player.ets");
  const rule = "@extrulesproject/switch-statement-check";
  const message = "Switch statement with 10 cases detected in method 'setAVPlayerStateListen'. Case line counts: 'idle' (3 lines).";
  const selected = { target, peers: [], report: [{ messages: [{ rule, message, line: 277, rangeStart: 276, rangeEnd: 344 }] }] };
  const issue = { supported: true, absolutePath: target, sourceSha256: "source", issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507",
    symbol: "setAVPlayerStateListen", message, rule, startLine: 278, endLine: 278 };
  const exact = { ...issue, startLine: 277, endLine: 277 };
  assert.deepEqual(matchingFindings([issue], selected, "source"), [issue]);
  assert.deepEqual(matchingFindings([issue, exact], selected, "source"), [exact]);
  assert.equal(matchingFindings([issue, { ...issue, startLine: 279, endLine: 279 }], selected, "source").length, 2);
  assert.deepEqual(matchingFindings([{ ...issue, startLine: 345, endLine: 345 }], selected, "source"), []);
  assert.deepEqual(matchingFindings([{ ...issue, message: message + " Changed cases." }], selected, "source"), []);
});

test("a structural clone can match both labeled regions in reverse, with a lower rank than a same-type match", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Alpha.ets"), peer = path.resolve("example/Beta.ets");
  const rule = "@extrulesproject/code-clone-fragment-check";
  const selected = { target, peers: [{ path: peer, start: 30, end: 49 }], report: [{ messages: [{
    rule, message: "Code Clone Type-2: Alpha.ets:10-29 is similar to Beta.ets:30-49.",
    line: 10, rangeStart: 10, rangeEnd: 29,
  }] }] };
  const issue = { supported: true, absolutePath: peer, sourceSha256: "peer",
    issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507", rule, startLine: 31, endLine: 52,
    message: "Code Clone Type-3: Beta.ets:31-52 is similar to Alpha.ets:12-34.",
    relatedTargets: [{ filePath: target, sourceSha256: "source", startLine: 12, endLine: 34 }],
  };
  assert.deepEqual(matchingFindings([issue], selected, "source"), [issue]);
  assert.deepEqual(matchingFindings([issue], selected, "changed"), []);
  const wrongPeer = { ...issue, relatedTargets: [{ ...issue.relatedTargets[0], filePath: path.resolve("example/Other.ets") }] };
  assert.deepEqual(matchingFindings([wrongPeer], selected, "source"), []);
  const sameType = { ...issue, message: issue.message.replace("Type-3", "Type-2") };
  assert.deepEqual(matchingFindings([issue, sameType], selected, "source"), [sameType]);
});

test("allocator-only callback renumbering retains the owning method and nesting", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Page.ets"), rule = "@extrulesproject/long-method-check";
  const msg = (symbol: string) => `Method '${symbol}' is too long. (Current: 65 lines, Max: 50)`;
  const selected = { target, peers: [], report: [{ messages: [{
    rule, message: msg("%AM1$render"), line: 10, rangeStart: 10, rangeEnd: 30,
  }] }] };
  const issue = { supported: true, absolutePath: target, sourceSha256: "source",
    issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507", rule, startLine: 12, endLine: 12,
    symbol: "%AM4$render", message: msg("%AM4$render"),
  };
  const inner = { ...issue, symbol: "%AM5$%AM4$render", message: msg("%AM5$%AM4$render") };
  assert.deepEqual(matchingFindings([issue, inner], selected, "source"), [issue]);
});
