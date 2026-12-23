import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, goodConfig } from "./helpers.js";
import type { Json } from "../src/models.js";
import { hash, readJson, readText, writeJson, writeText } from "../src/utils.js";
import { BridgeContext, BridgeError, snapshot } from "../src/ide/common.js";
import { serveRequest } from "../src/ide_bridge.js";
import { normalizeIssues } from "../src/ide/scan.js";
import { prepareCandidate, checkCandidate, copyArtifacts, validateCandidate, validateApplied, runPipelineLogged, pipelineConfig } from "../src/ide/candidates.js";
import { openWorkspace, validateWorkspace } from "../src/ide/external_workspace.js";
import { buildTestPlan, relocateFrozenTestPlan } from "../src/test_plan.js";
import { executePipeline } from "../src/runner.js";
import { applyCandidate, recoverApplication } from "../src/client/apply.js";
import type { Candidate } from "../src/client/types.js";
import type { PluginConfig } from "../src/client/config.js";

const name = "entry/src/main/ets/Page.ets";
const source = "export class Page {\n  work(): number { return 1; }\n  other(): number { return 9; }\n}\n";

function setup(t: TestContext, platformVerification = false) {
  const base = fixture(t), root = path.join(base, "中文外部工程"), target = path.join(root, name);
  writeText(target, source);
  writeText(path.join(root, "build-profile.json5"), '{modules:[{name:"entry",srcPath:"entry"}]}');
  writeText(path.join(root, "hvigor/hvigor-config.json5"), "{}");
  for (const [suite, method] of [["Original", "work"], ["Other", "other"]]) {
    writeText(path.join(root, `entry/src/test/${suite}.test.ets`),
      `import { Page } from '../main/ets/Page';\nexport default function run() { describe('${suite}', () => {\n` +
      `let page: Page; beforeEach(() => { page = new Page(); }); it('case',0,()=>{page.${method}();}); }); }`);
  }
  writeText(path.join(root, "entry/src/test/List.test.ets"),
    "import original from './Original.test'; import other from './Other.test'; original(); other();");
  const config = { backend: path.join(base, "backend"), runs: path.join(base, "runs"), node: process.execPath,
    deveco: process.execPath, hvigor: process.execPath, ohpm: process.execPath, linter: process.execPath, linterMode: "required" };
  const events: Json[] = [], ctx = new BridgeContext(config, root, path.join(base, "scanner.cjs"), event => events.push(event));
  const issue = normalizeIssues({ filePath: name, messages: [{ line: 2, rule: "@extrulesproject/long-method-check",
    message: "Method 'work' is too long" }] }, root)[0];
  const prepareRun = ctx.createRun("task.prepare");
  const prepared = prepareCandidate(ctx, { issue, scanScope: { scopePath: target } }, prepareRun);
  if (platformVerification) {
    prepared.platformVerification = true;
    writeJson(path.join(prepareRun, "prepared.json"), prepared);
  }
  const openRun = ctx.createRun("task.openWorkspace");
  const opened = openWorkspace(ctx, { taskHandle: prepared.taskHandle }, openRun);
  const editFile = path.join(opened.editDirectory, name);
  const edit = (value = 2) => writeText(editFile, source.replace("return 1", "return " + value));
  const validate = (runner: Parameters<typeof validateWorkspace>[3]) =>
    validateWorkspace(ctx, { workspaceId: opened.workspaceId }, ctx.createRun("task.validateWorkspace"), runner);
  return { base, root, target, config, ctx, events, prepareRun, prepared, openRun, opened, editFile, edit, validate };
}
const code = (expected: string) => (error: unknown) => error instanceof BridgeError && error.code === expected;
const pass = async () => ({ verdict: "PASS", steps: [{ name: "review-agent", status: "PASS", duration_seconds: 0 }] });

test("platform always inspects the submitted overlay before running gates without an extra attempt", async t => {
  const f = setup(t, true);
  writeText(f.editFile, source.replace("return 1", "Object.assign(this, other); return 1"));
  let checked = false;
  await f.validate(async (ctx, taskDir) => {
    const report = readJson(path.join(taskDir, "../source-check.json"));
    assert.equal(report.attempt, 0);
    assert.deepEqual(report.files, [name]);
    assert.match(report.warnings.join(" "), /Object\.assign/);
    assert.equal(report.digests[name], hash(f.editFile));
    checked = true;
    return pass();
  });
  assert.ok(checked);
  assert.equal(readJson(path.join(f.openRun, "workspace.json")).validations, 1);
  assert.equal(readText(f.target), source);
});

test("an empty repair fails without deferring batch cleanup or consuming a validation", async t => {
  const f = setup(t);
  f.edit();
  await f.validate(pass);
  writeText(f.editFile, source);
  const events: Json[] = [];
  const status = await serveRequest({
    protocolVersion: 1, requestId: "empty-repair", method: "task.validateWorkspace",
    config: f.config, projectRoot: f.root, params: { workspaceId: f.opened.workspaceId },
  }, { scanner: path.join(f.base, "scanner.cjs"), output: event => events.push(event) });
  const error = events.at(-1)!.error;
  assert.equal(status, 2);
  assert.equal(error.code, "NO_CHANGES");
  assert.ok(!error.cleanup.deferred);
  const run = events.find(e => e.event === "run.started")!.data.runDirectory;
  assert.equal(readJson(path.join(run, "session.json")).state, "FAILED");
  assert.ok(!readJson(path.join(run, "cache-cleanup.json")).deferred);
  assert.equal(readJson(path.join(f.openRun, "workspace.json")).validations, 1);
});

test("external workspace exposes no tests and freezes original test identity before editing", async t => {
  const f = setup(t), baseline = snapshot(f.root);
  assert.equal(fs.existsSync(path.join(f.opened.editDirectory, "entry/src/test")), false);
  assert.ok(readText(f.opened.promptFile).includes(f.opened.editDirectory));
  assert.match(readText(f.opened.promptFile), /原样复用读取成功的完整路径/);
  assert.equal(readText(f.opened.promptFile).includes(path.join(f.openRun, "staging")), false);
  assert.equal(readText(f.opened.promptFile).includes(path.join(f.prepareRun, "staging")), false);
  const frozen = readJson(path.join(f.openRun, "backend/baseline-test-plan.json"));
  assert.deepEqual(frozen.plan.jobs.map((job: Json) => job.scope), ["Original"]);
  // Rename and remove the original interface: selection must still follow pre-edit identity.
  writeText(f.editFile, source.replace("work", "renamed"));
  const response = await f.validate(async (_ctx, taskDir, plan) => {
    assert.equal(plan.refactorAgent, undefined);
    assert.equal(plan.repairAgent, undefined);
    assert.equal(plan.maxRepairAttempts, 0);
    assert.ok(plan.reviewAgent);
    const raw = readJson(path.join(taskDir, "task.json"));
    const selected = buildTestPlan(taskDir, raw.project_root);
    assert.equal(selected.selectionBasis, "frozen-before-refactor");
    assert.deepEqual(selected.jobs.map((job: Json) => job.scope), ["Original"]);
    assert.equal(selected.selectionEvidence[0].target.method, "work");
    return pass();
  });
  assert.equal(response.candidate.verdict, "PASS");
  assert.equal(response.attempt, 0);
  assert.equal(response.workspaceId, f.opened.workspaceId);
  assert.equal(response.repairEligible, false);
  assert.deepEqual(response.candidate.scanScope, { scopePath: f.target });
  assert.deepEqual(snapshot(f.root), baseline);
  assert.equal(checkCandidate(f.ctx, response.candidate.candidateId).verdict, "PASS");
  assert.equal(hash(path.join(response.runDirectory, "content/before", name)), hash(f.target));
  const rechecked = await validateCandidate(f.ctx, { candidateId: response.candidate.candidateId },
    f.ctx.createRun("task.validateCandidate"), async (_ctx, taskDir) => {
      const selected = buildTestPlan(taskDir, readJson(path.join(taskDir, "task.json")).project_root);
      assert.deepEqual(selected.jobs.map((job: Json) => job.scope), ["Original"]);
      assert.equal(selected.selectionEvidence[0].target.method, "work");
      return pass();
    });
  fs.copyFileSync(path.join(rechecked.runDirectory, "content/after", name), f.target);
  const applied = await validateApplied(f.ctx, { candidateId: rechecked.candidate.candidateId },
    f.ctx.createRun("task.validateApplied"), async (taskDir, task) => {
      const selected = buildTestPlan(taskDir, task.project_root);
      assert.equal(selected.selectionBasis, "frozen-before-refactor");
      assert.deepEqual(selected.jobs.map((job: Json) => job.scope), ["Original"]);
      return ["smell", "build", "test", "linter"].map(name => ({ name, status: "PASS", duration_seconds: 0 }));
    });
  assert.equal(applied.result.verdict, "PASS");
});

test("batch workspace reuses the read-only prepared stage while remaining isolated for editing and testing", async t => {
  const f = setup(t, true);
  const originalStage = path.join(f.prepareRun, "staging", path.basename(f.root));
  const originalHashes = snapshot(originalStage);
  assert.equal(fs.existsSync(path.join(f.openRun, "staging")), false);
  assert.equal(fs.existsSync(path.join(f.opened.editDirectory, "entry/src/test")), false);
  assert(!readText(f.opened.promptFile).includes(originalStage));
  f.edit();
  const response = await f.validate(async (_ctx, taskDir) => {
    const staged = readJson(path.join(taskDir, "task.json")).project_root;
    assert.notEqual(staged, originalStage);
    assert.deepEqual(buildTestPlan(taskDir, staged).jobs.map((job: Json) => job.scope), ["Original"]);
    return pass();
  });
  assert.equal(response.result.verdict, "PASS");
  assert.deepEqual(snapshot(originalStage), originalHashes);
  writeText(path.join(originalStage, "entry/src/test/Original.test.ets"), "changed");
  await assert.rejects(f.validate(pass), code("CANDIDATE_CHANGED"));
});

test("external validation uses existing pipeline gates and reviewer without a refactor or repair process", async t => {
  const f = setup(t);
  f.edit();
  const response = await f.validate(async (_ctx, taskDir, plan) => {
    assert.equal(plan.refactorAgent, undefined);
    assert.equal(plan.repairAgent, undefined);
    const controlled = goodConfig();
    return executePipeline(taskDir, { ...plan, gates: controlled.gates, reviewAgent: controlled.reviewAgent,
      reviewFormatAgent: null, taskTimeoutSeconds: 20 });
  });
  assert.equal(response.result.verdict, "PASS");
  assert.equal(response.result.steps.find((s: Json) => s.name === "refactor-agent").status, "SKIPPED");
  assert.equal(response.result.steps.some((s: Json) => s.name.startsWith("repair-agent")), false);
  assert.equal(response.result.steps.find((s: Json) => s.name === "review-agent").status, "PASS");
});

test("verification ignores unused refactor model settings across external, candidate and applied checks", async t => {
  const previous = Object.fromEntries(["ARKTS_REFACTOR_MODEL", "ARKTS_REFACTOR_VARIANT", "ARKTS_REVIEW_MODEL", "ARKTS_REVIEW_VARIANT"]
    .map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  process.env.ARKTS_REFACTOR_MODEL = "deveco/obsolete-model";
  process.env.ARKTS_REFACTOR_VARIANT = "obsolete-variant";
  process.env.ARKTS_REVIEW_MODEL = "zhipu-coding/glm-5";
  process.env.ARKTS_REVIEW_VARIANT = "high";
  const f = setup(t);
  // dev_cly passes explicit models to the host for resolution.
  const editingPlan = pipelineConfig(f.ctx, path.join(f.prepareRun, "backend"));
  assert.ok(editingPlan.refactorAgent?.command?.includes("deveco/obsolete-model"));
  f.edit();
  const verifyPlan = async (_ctx: BridgeContext, _taskDir: string, plan: Parameters<typeof runPipelineLogged>[2]) => {
    assert.equal(plan.refactorAgent, undefined);
    assert.equal(plan.repairAgent, undefined);
    assert.equal(plan.maxRepairAttempts, 0);
    assert.equal(plan.agentPolicy?.refactor, undefined);
    assert.ok(plan.reviewAgent?.command?.includes("zhipu-coding/glm-5"));
    assert.ok(plan.reviewAgent?.command?.includes("high"));
    return pass();
  };
  const response = await f.validate(verifyPlan);
  const rechecked = await validateCandidate(f.ctx, { candidateId: response.candidate.candidateId },
    f.ctx.createRun("task.validateCandidate"), verifyPlan);
  fs.copyFileSync(path.join(rechecked.runDirectory, "content/after", name), f.target);
  const applied = await validateApplied(f.ctx, { candidateId: rechecked.candidate.candidateId },
    f.ctx.createRun("task.validateApplied"), async (_taskDir, _task, plan) => {
      assert.equal(plan.refactorAgent, undefined);
      assert.equal(plan.repairAgent, undefined);
      return ["smell", "build", "test", "linter"].map(name => ({ name, status: "PASS", duration_seconds: 0 }));
    });
  assert.equal(applied.result.verdict, "PASS");
  const invalidReview = setup(t);
  invalidReview.edit();
  process.env.ARKTS_REVIEW_MODEL = "deveco/invalid-review";
  const blocked = await invalidReview.validate(async (_ctx, _taskDir, plan) => {
    assert.ok(plan.reviewAgent?.command?.includes("deveco/invalid-review"));
    return { verdict: "BLOCKED", steps: [{ name: "review-agent", status: "BLOCKED", duration_seconds: 0 }] };
  });
  assert.equal(blocked.candidate.verdict, "BLOCKED");
});

test("logged real pipeline accepts generated evidence, offers repair on review FAIL, and seals the next PASS", async t => {
  const f = setup(t), baseline = snapshot(f.root), stub = path.join(f.base, "pipeline-tools.mjs");
  // Run actual child commands and the production packet builder. Only external SDK/model work is stubbed.
  writeText(stub, `import fs from 'node:fs';
import path from 'node:path';
import { prepareReviewPrompt } from ${JSON.stringify(new URL("../src/review_packet.js", import.meta.url).href)};
const [kind, dir, verdict] = process.argv.slice(2);
const save = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
if (kind === 'smell') save('smell-after.json', []);
if (kind === 'linter') save('linter-after.json', []);
if (kind === 'test') save('test-results.json', {status:'PASS', jobs:[]});
if (kind === 'review') {
  const prompt = prepareReviewPrompt(dir, path.join(dir, 'review-prompt.md'));
  const packet = JSON.parse(fs.readFileSync(path.join(dir, 'review-packet.json'), 'utf8'));
  save('review-stub-evidence.json', {prompt, gateAttempt:packet.gateAttempt, changes:packet.changedFiles});
  console.log(JSON.stringify({verdict, summary:verdict === 'FAIL' ? 'deterministic semantic failure' : 'review passed',
    issues:verdict === 'FAIL' ? [{category:'semantic-regression', filePath:'entry/src/main/ets/Page.ets', line:2,
      reason:'preserve the original return-value contract'}] : []}));
} else console.log(kind + ': deterministic local check passed');`);
  let lastCandidate = "";
  for (const [attempt, verdict] of ["FAIL", "PASS"].entries()) {
    f.edit(attempt + 2);
    const response = await f.validate((ctx, taskDir, plan) => {
      assert.equal(plan.refactorAgent, undefined);
      assert.equal(plan.repairAgent, undefined);
      assert.equal(plan.maxRepairAttempts, 0);
      return runPipelineLogged(ctx, taskDir, {
        ...plan, taskTimeoutSeconds: 20,
        gates: Object.fromEntries(Object.keys(plan.gates ?? {}).map(kind => [kind,
          {command:[process.execPath, stub, kind, taskDir], timeoutSeconds:10}])),
        reviewAgent: {command:[process.execPath, stub, "review", taskDir, verdict], timeoutSeconds:10},
        reviewFormatAgent: null,
      });
    });
    assert.equal(response.result.verdict, verdict);
    assert.equal(response.candidate.verdict, verdict);
    assert.equal(response.attempt, attempt);
    assert.notEqual(response.candidate.candidateId, lastCandidate);
    lastCandidate = response.candidate.candidateId;
    const taskDir = path.join(response.runDirectory, "backend");
    const gates = readJson(path.join(taskDir, "gates.json"));
    assert.ok(gates.gates.every((gate: Json) => gate.status === "PASS"));
    assert.equal(readJson(path.join(taskDir, "review.json")).verdict, verdict);
    assert.equal(readJson(path.join(taskDir, "result.json")).verdict, verdict);
    const evidence = readJson(path.join(taskDir, "review-stub-evidence.json"));
    assert.equal(evidence.changes[0].after.sha256, response.candidate.changes[0].afterSha256);
    for (const artifact of ["review-agent-prompt.md", "review-packet.json", "review-literals.json", "reactive-extraction.json"])
      assert.ok(fs.existsSync(path.join(taskDir, artifact)), artifact);
    if (verdict === "FAIL") {
      assert.equal(response.repairEligible, true);
      assert.ok(readText(response.repairPromptFile).includes("preserve the original return-value contract"));
      assert.equal(readJson(path.join(taskDir, "failure-report.json")).classification, "SEMANTIC_REVIEW_FAILURE");
      assert.throws(() => checkCandidate(f.ctx, response.candidate.candidateId), code("BASELINE_CHANGED"));
    } else {
      assert.equal(response.repairEligible, false);
      assert.equal(response.repairPromptFile, undefined);
      assert.equal(checkCandidate(f.ctx, response.candidate.candidateId).verdict, "PASS");
      const candidate = response.candidate as Candidate;
      const config = { ...f.config, projectRoot: f.root } as PluginConfig;
      assert.equal((await applyCandidate(config, candidate)).state, "APPLIED");
      const params = { candidateId: candidate.candidateId, reuseIfIdentical: true };
      const mustNotRerun = async () => assert.fail("same-content verification must reuse the candidate");
      const verified = await validateApplied(f.ctx, params, f.ctx.createRun("task.validateApplied"), mustNotRerun);
      assert.equal(verified.result.validationMode, "REUSED_CANDIDATE");
      assert.equal(verified.result.candidateEvidenceFrom, response.runDirectory);
      writeJson(path.join(taskDir, "review.json"), { verdict: "FAIL" });
      await assert.rejects(validateApplied(f.ctx, params, f.ctx.createRun("task.validateApplied"), mustNotRerun), code("CANDIDATE_CHANGED"));
      assert.equal((await recoverApplication(config, candidate)).state, "ROLLED_BACK");
    }
    assert.deepEqual(snapshot(f.root), baseline);
  }
  assert.ok(f.events.some(event => event.event === "log.appended" && String(event.data.text).includes("deterministic local check passed")));
  assert.ok(f.events.some(event => event.event === "step.updated" && event.data.stepId === "评审 Agent" && event.data.status === "FAIL"));
  assert.ok(f.events.some(event => event.event === "step.updated" && event.data.stepId === "评审 Agent" && event.data.status === "PASS"));
});

test("empty edits never reach verification and do not consume an attempt", async t => {
  const f = setup(t);
  await assert.rejects(f.validate(async () => { assert.fail("runner must not execute"); }), code("NO_CHANGES"));
  assert.equal(readJson(path.join(f.openRun, "workspace.json")).validations, 0);
  fs.writeFileSync(f.editFile, source.replaceAll("\n", "\r\n"));
  await assert.rejects(f.validate(async () => { assert.fail("format-only changes must not run tools"); }), code("NO_CHANGES"));
  assert.equal(readJson(path.join(f.openRun, "workspace.json")).validations, 0);
});

test("external DevEco HomeGraph cache is excluded while production changes remain verifiable", async t => {
  const f = setup(t);
  f.edit();
  writeText(path.join(f.opened.editDirectory, ".homegraph/runtime.db"), "disposable agent cache");
  const response = await f.validate(pass);
  assert.deepEqual(response.candidate.changes.map((change: Json) => change.relativePath), [name]);
  assert.equal(fs.existsSync(path.join(response.runDirectory, "backend/external-edits/.homegraph")), false);
  assert.equal(fs.existsSync(path.join(response.runDirectory, "backend/external-edits/build-profile.json5")), false);
  assert.equal(fs.existsSync(path.join(f.root, ".homegraph")), false);
});

for (const mutation of ["test", "config", "delete"] as const) {
  test(`external validation rejects ${mutation} changes before running tools`, async t => {
    const f = setup(t);
    f.edit();
    if (mutation === "test") writeText(path.join(f.opened.editDirectory, "entry/src/test/Fake.test.ets"), "fake");
    if (mutation === "config") writeText(path.join(f.opened.editDirectory, "build-profile.json5"), "{}");
    if (mutation === "delete") fs.unlinkSync(f.editFile);
    await assert.rejects(f.validate(async () => { assert.fail("runner must not execute"); }), code("INVALID_INPUT"));
    assert.equal(readText(f.target), source);
  });
}

test("external validation rejects original, config, frozen plan and baseline drift", async t => {
  for (const mutation of ["original", "config", "plan", "baseline"]) {
    const f = setup(t);
    f.edit();
    if (mutation === "original") writeText(f.target, "user changes");
    if (mutation === "config") f.ctx.config.linterMode = "skip";
    if (mutation === "plan") writeJson(path.join(f.openRun, "backend/baseline-test-plan.json"), {});
    if (mutation === "baseline") writeText(path.join(f.prepareRun, "baseline", name), "changed");
    await assert.rejects(f.validate(pass), code(["original", "config"].includes(mutation) ? "BASELINE_CHANGED" : "CANDIDATE_CHANGED"));
  }
});

test("concurrent validation is rejected and edits during validation invalidate the result", async t => {
  const f = setup(t);
  f.edit();
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const first = f.validate(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); return pass(); });
  await ready;
  await assert.rejects(f.validate(pass), code("WORKSPACE_BUSY"));
  f.edit(3);
  release();
  await assert.rejects(first, code("WORKSPACE_CHANGED"));
  assert.equal(fs.existsSync(path.join(f.openRun, ".validate.lock")), false);
  assert.equal(readText(f.target), source);
});

test("final sealing still rejects changes to the original or frozen baseline during the gates", async t => {
  for (const original of [false, true]) {
    const f = setup(t);
    f.edit();
    await assert.rejects(f.validate(async () => {
      writeText(original ? f.target : path.join(f.prepareRun, "baseline", name), "changed after freeze");
      return pass();
    }), code(original ? "BASELINE_CHANGED" : "CANDIDATE_CHANGED"));
  }
});

test("verification cannot seal a candidate if the validator changes its source", async t => {
  const f = setup(t);
  f.edit();
  await assert.rejects(f.validate(async (_ctx, taskDir) => {
    const task = readJson(path.join(taskDir, "task.json"));
    writeText(path.join(task.project_root, name), "unexpected validator edit");
    return pass();
  }), code("WORKSPACE_CHANGED"));
});

test("verification cannot seal a candidate if frozen task evidence is modified", async t => {
  const f = setup(t);
  f.edit();
  await assert.rejects(f.validate(async (_ctx, taskDir) => {
    const task = readJson(path.join(taskDir, "task.json"));
    task.target.symbol = "other";
    writeJson(path.join(taskDir, "task.json"), task);
    return pass();
  }), code("CANDIDATE_CHANGED"));
});

test("repair attribution is available without a repair agent and stops after three repairs", async t => {
  const f = setup(t);
  const ids: string[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    f.edit(2 + attempt);
    const response = await f.validate(async () => ({ verdict: "FAIL", steps: [
      { name: "smell", status: "FAIL", duration_seconds: 0, reason: "remaining smell" },
    ] }));
    ids.push(response.candidate.candidateId);
    assert.equal(response.attempt, attempt);
    assert.equal(response.repairEligible, attempt < 3);
    assert.equal(readJson(path.join(response.runDirectory, "backend/failure-report.json")).repairable, true);
    if (attempt < 3) {
      assert.ok(fs.existsSync(response.repairPromptFile));
      assert.ok(readText(response.repairPromptFile).includes(f.opened.editDirectory));
    } else assert.equal(response.repairPromptFile, undefined);
  }
  assert.equal(new Set(ids).size, 4);
  await assert.rejects(f.validate(pass), code("REPAIR_LIMIT"));
  assert.equal(readText(f.target), source);
});

test("environment BLOCKED never offers external code repair or reuses an old repair prompt", async t => {
  const f = setup(t);
  f.edit();
  const response = await f.validate(async () => ({ verdict: "BLOCKED", steps: [
    { name: "build", status: "BLOCKED", duration_seconds: 0, reason: "SDK unavailable" },
  ] }));
  assert.equal(response.repairEligible, false);
  assert.equal(response.repairPromptFile, undefined);
  assert.equal(response.result.verdict, "BLOCKED");
});

test("a completed semantic FAIL after a reviewer transport retry permits external repair", async t => {
  const f = setup(t);
  f.edit();
  const response = await f.validate(async (_ctx, taskDir) => {
    const previous = { name: "review-agent", status: "BLOCKED", exit_code: 1, duration_seconds: 0 };
    const final = { name: "review-agent-retry-1", status: "FAIL", exit_code: 0, duration_seconds: 0 };
    writeJson(path.join(taskDir, "review-retry-1.json"), { verdict: "FAIL", summary: "return value changed", issues: [] });
    return { verdict: "FAIL", steps: [previous, final], attempts: [{ attempt: 0, steps: [final] }] };
  });
  assert.equal(response.repairEligible, true);
  assert.ok(readText(response.repairPromptFile).includes("return value changed"));
});

test("frozen test relocation rejects changed tests and changed task identity", t => {
  const f = setup(t), sourceDir = path.join(f.openRun, "backend"),
    sourceRoot = readJson(path.join(sourceDir, "task.json")).project_root;
  const destinationDir = path.join(f.base, "relocated-task");
  copyArtifacts(sourceDir, destinationDir, path.dirname(sourceRoot), path.dirname(sourceRoot));
  const raw = readJson(path.join(destinationDir, "task.json"));
  raw.target.symbol = "other";
  writeJson(path.join(destinationDir, "task.json"), raw);
  assert.throws(() => relocateFrozenTestPlan(sourceDir, destinationDir, sourceRoot, sourceRoot), /TEST_PLAN_STALE/);
  copyArtifacts(sourceDir, destinationDir, path.dirname(sourceRoot), path.dirname(sourceRoot));
  writeText(path.join(sourceRoot, "entry/src/test/Original.test.ets"), "tampered");
  assert.throws(() => relocateFrozenTestPlan(sourceDir, destinationDir, sourceRoot, sourceRoot), /TEST_PLAN_STALE/);
});

test("junctions or symbolic links cannot redirect external edits", async t => {
  const f = setup(t), linked = path.join(f.opened.editDirectory, "entry/src/main/ets/link"), outside = path.join(f.base, "outside");
  fs.mkdirSync(outside);
  try { fs.symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.skip("link creation is unavailable in this sandbox"); return; }
    throw error;
  }
  f.edit();
  await assert.rejects(f.validate(pass), code("PATH_OUTSIDE_ROOT"));
});

test("external validation discards new DevEco tool output but still rejects config edits", async t => {
  const f = setup(t);
  writeText(path.join(f.opened.editDirectory, ".deveco/tool-output/out_demo/s0.txt"), "output");
  writeText(path.join(f.opened.editDirectory, ".deveco/.gitignore"), "tool-output/");
  await assert.rejects(f.validate(pass), code("NO_CHANGES"));
  f.edit();
  const response = await f.validate(pass);
  assert.deepEqual(response.candidate.changes.map((change: Json) => change.relativePath), [name]);
  assert(!fs.existsSync(path.join(response.runDirectory, "staging", path.basename(f.root), ".deveco")));
  writeText(path.join(f.opened.editDirectory, ".deveco/config.json"), "{}");
  await assert.rejects(f.validate(pass), code("INVALID_INPUT"));
});
