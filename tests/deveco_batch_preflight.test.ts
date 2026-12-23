import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { acquireOwnedLock } from "../src/owned_lock.js";

const moduleUrl = pathToFileURL(path.resolve("tools/deveco-batch-100-runner.mjs")).href;
const traceUrl = pathToFileURL(path.resolve("tools/e2e_test_skill_ver/watch-trace.mjs")).href;
const timingUrl = pathToFileURL(path.resolve("tools/e2e_test_skill_ver/case-timing.mjs")).href;

test("refactor scoring starts at verified readiness", async () => {
  const { refactorLimitMs, hostDeadline, sampleTiming } = await import(timingUrl);
  const cloneRule = "@extrulesproject/code-clone-fragment-check";
  for (const [rule, message, limit] of [
    ["@extrulesproject/long-method-check", "Method 'run' is too long", 420_000],
    [cloneRule, "Code Clone Type-2 (same class): reported range", 420_000],
    [cloneRule, "Code Clone Type-2 (same method): reported range", 420_000],
    [cloneRule, "Code Clone Type-3 (different classes): reported range", 900_000],
    ["@extrulesproject/feature-envy-check", "Method 'run' is feature-envious", 900_000],
    ["@extrulesproject/switch-statement-check", "Switch has too many cases", 900_000],
  ]) assert.equal(refactorLimitMs({ rule, message }), limit);
  const ms = (n: number) => BigInt(n) * 1_000_000n;
  const started = ms(100), ready = { workspaceId: "workspace", clockNs: ms(80_100), readyAt: "2026-12-09T00:00:00.000Z" };
  assert.deepEqual(hostDeadline(started, 900_000, ready), { deadline: ms(980_100), phase: "refactor" });
  assert.deepEqual(hostDeadline(started, 900_000, null), { deadline: ms(900_100), phase: "preparation" });
  assert.deepEqual(hostDeadline(started, 900_000, { ...ready, clockNs: ms(900_101) }),
    { deadline: ms(900_100), phase: "preparation" });
  const row = { verdict: "PASS", rollbackVerified: true, workspaceId: ready.workspaceId, refactorLimitMs: 420_000 };
  const atLimit = sampleTiming(row, started, ms(500_100), ready);
  assert.deepEqual(atLimit, { refactorDurationMs: 420_000,
    refactorStartedAt: ready.readyAt, withinLimit: true });
  assert.equal(sampleTiming(row, started, ms(500_101), ready).withinLimit, false);
  assert.equal(sampleTiming({ ...row, rollbackVerified: false }, started, ms(500_100), ready).withinLimit, false);
  for (const marker of [null, { ...ready, workspaceId: "another" }, { ...ready, clockNs: ms(99) }, { ...ready, clockNs: ms(500_101) }]) {
    const scored = sampleTiming(row, started, ms(500_100), marker);
    assert.equal(scored.refactorDurationMs, null);
    assert.equal(scored.withinLimit, false);
  }
});

test("live trace reads a split Unicode event once and displays only safe tool details", async t => {
  const { TraceReader, formatTraceEvent } = await import(traceUrl);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-trace-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "events.jsonl");
  const secret = "0123456789abcdef0123456789abcdef.synthetic";
  const lines = [
    { type: "text", part: { text: "开始 Authorization: Bearer " + secret } },
    { type: "tool_use", part: { tool: "skill", state: { status: "completed",
      input: { name: "arkts-smell-refactor", command: secret }, output: secret } } },
  ].map(event => JSON.stringify(event) + "\n").join("");
  const bytes = Buffer.from(lines), split = bytes.indexOf(Buffer.from("开")) + 1;
  const reader = new TraceReader(), seen: string[] = [];
  const observe = (event: unknown) => seen.push(formatTraceEvent(event));
  fs.writeFileSync(file, bytes.subarray(0, split));
  reader.poll(file, observe);
  assert.deepEqual(seen, []);
  fs.appendFileSync(file, bytes.subarray(split));
  reader.poll(file, observe);
  reader.poll(file, observe);
  assert.deepEqual(seen, [
    "开始 Authorization: Bearer [已隐去]", "工具 skill completed arkts-smell-refactor",
  ]);
});

test("batch progress keeps all three checks visible and reports individual results once", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-progress-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const passed = { ordinal: 1, verdict: "PASS", durationMs: 480123, endToEndDurationMs: 480123,
    refactorDurationMs: 401234, refactorLimitMs: 420_000, withinLimit: true, endToEndWithinLimit: false, rollbackVerified: true };
  const failed = { ordinal: 2, verdict: "BLOCKED", durationMs: 12400, rollbackVerified: false,
    reason: "Bearer dummy-secret", recoveryError: "Bearer dummy-recovery-secret" };
  fs.writeFileSync(path.join(dir, "preflight.json"), JSON.stringify({ stage: "test", passed: true,
    samples: [1, 2].map(() => ({ scan: { status: "PASS" }, build: { status: "PASS" }, test: { status: "PASS" } })) }));
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ first: 1, last: 2, completedRange: true,
    timing: { withinLimit: 1, endToEndWithinLimit: 0 }, results: [passed, failed] }));
  fs.mkdirSync(path.join(dir, "001"));
  fs.writeFileSync(path.join(dir, "001", "result.json"), JSON.stringify(passed));
  const runner = spawnSync(process.execPath, [path.join("tools", "e2e_test_skill_ver", "watch-trace.mjs"), dir], {
    encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  assert.ifError(runner.error);
  assert.equal(runner.status, 0, runner.stderr);
  assert.match(runner.stdout, /异味检查 2\/2 通过 \| 原工程编译 2\/2 通过 \| 重构前测试 2\/2 通过/);
  assert.match(runner.stdout, /2\/2 已结束，1 通过，1 未通过/);
  assert.match(runner.stdout, /重构限时通过 · 1\/2/);
  assert.equal(runner.stdout.match(/\[#1\] 已结束 · PASS · 重构 401\.2 秒 · 限时 7 分钟 · 重构限时通过 · 已核验回滚/g)?.length, 1);
  assert.match(runner.stdout, /\[#2\] 已结束 · BLOCKED · 回滚待核验 · Bearer \[已隐去\]/);
  assert.doesNotMatch(runner.stdout, /dummy-|端到端|480\.1 秒|12\.4 秒/);
});

test("supervised progress keeps watching after a round stops and follows original sample ordinals", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deveco-supervised-progress-")));
  const result = path.join(dir, "result.json");
  const write = (file: string, value: object) => fs.writeFileSync(file, JSON.stringify(value));
  const createRound = (number: number, original: number) => {
    const folder = path.join(dir, "rounds", String(number));
    const batch = path.join(folder, "batch-fixture");
    const sample = path.join(batch, "001");
    fs.mkdirSync(sample, { recursive: true });
    write(path.join(sample, "sample.json"), { ordinal: 1 });
    write(path.join(batch, "summary.json"), { first: 1, last: 1, preflight: { skipped: true } });
    return { number, folder, ordinals: [original], batch, sample };
  };
  const round1 = createRound(1, 7);
  const counts = { total: 9, finished: 0, passed: 0, timedPass: 0 };
  write(result, { status: "running", counts, activeRound: round1 });
  const watcher = spawn(process.execPath, [path.join("tools", "e2e_test_skill_ver", "watch-trace.mjs"),
    "--supervisor", dir, String(process.pid)], { windowsHide: true, timeout: 12_000 });
  const closed = once(watcher, "close");
  t.after(async () => {
    watcher.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let stdout = "", stderr = "";
  watcher.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  watcher.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const waitFor = async (pattern: RegExp) => {
    const deadline = Date.now() + 3500;
    while (!pattern.test(stdout) && Date.now() < deadline && watcher.exitCode === null) await delay(25);
    assert.match(stdout, pattern, stderr);
  };

  await waitFor(/\[#7\] 检查样本运行环境/);
  write(path.join(round1.batch, "summary.json"), { stopReason: "无法读取 DevEco debug skill，请检查 DevEco 启动配置" });
  await waitFor(/第 1 轮中断 .* 等待监督进程恢复/);
  write(result, { status: "running", counts, activeRound: null, rounds: [round1] });
  await waitFor(/等待恢复或下一轮补跑/);
  assert.equal(watcher.exitCode, null);
  assert.doesNotMatch(stdout, /批跑结束|整批任务已结束/);

  const round2 = createRound(2, 9);
  fs.writeFileSync(path.join(round2.sample, "host-events.jsonl"),
    JSON.stringify({ type: "text", part: { text: "补跑已接续" } }) + "\n");
  write(result, { status: "running", counts, activeRound: round2, rounds: [round1] });
  await waitFor(/\[#9\] 补跑已接续/);
  const passed = { ordinal: 1, verdict: "PASS", rollbackVerified: true,
    withinLimit: true, refactorDurationMs: 380_000, refactorLimitMs: 420_000 };
  write(result, { status: "completed", counts: { total: 9, finished: 9, passed: 9, timedPass: 9 },
    rounds: [round1, round2], cases: [{ ordinal: 9, result: passed }] });
  const [code] = await closed;
  assert.equal(code, 0, stderr);
  assert.match(stdout, /\[#9\] 已结束 · PASS.*重构限时通过/);
  assert.match(stdout, /重构限时通过 · 9\/9\r?\n整批任务已结束/);
  assert.doesNotMatch(stdout, /\[#1\]/);
});

test("PowerShell opens the Windows progress window by default with an explicit opt-out", { skip: process.platform !== "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-progress-launch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scripts = path.join(dir, "scripts"), modules = path.join(scripts, "e2e_test_skill_ver");
  fs.mkdirSync(modules, { recursive: true });
  fs.writeFileSync(path.join(scripts, "batch-100-runner.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  for (const file of ["deveco-host.mjs", "case-evidence.mjs", "batch-preflight.mjs", "batch-repositories.mjs"])
    fs.writeFileSync(path.join(modules, file), "");
  const env = { ...process.env, ARKTS_TEST_LAUNCHER: path.resolve("tools/run_batch_100.ps1"),
    ARKTS_TEST_SKILL: dir, ARKTS_TEST_NODE: process.execPath };
  const command = "Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force; & $env:ARKTS_TEST_LAUNCHER -SkillDirectory $env:ARKTS_TEST_SKILL -NodeExe $env:ARKTS_TEST_NODE";
  const run = (flags = "") => {
    const response = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command + flags], {
      env, encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.ifError(response.error);
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout) as string[];
  };
  assert(run().includes("--show-trace"));
  assert(run(" -PreflightOnly").includes("--show-trace"));
  assert(!run().includes("--skip-preflight"));
  assert(run(" -SkipPreflight").includes("--skip-preflight"));
  assert(!run(" -ShowTrace:$false").includes("--show-trace"));
  assert(!run(" -ListOnly").includes("--show-trace"));
  const prepare = run(" -RepoMode Pinned -RepoRoot D:/cache -RepoLock D:/repos.lock.json -PrepareOnly");
  assert.deepEqual(prepare.slice(-7), ["--repo-mode", "Pinned", "--repo-lock", "D:/repos.lock.json",
    "--repo-root", "D:/cache", "--prepare-only"]);
  assert.deepEqual(run(" -Recover"), ["--recover"]);
});

const fakeLauncher = String.raw`
import fs from "node:fs";
import path from "node:path";
const [command, ...args] = process.argv.slice(2);
const flag = key => args[args.indexOf("--" + key) + 1];
const config = JSON.parse(fs.readFileSync(flag("config"), "utf8"));
const append = info => fs.appendFileSync(config.events, JSON.stringify(info) + "\n");
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
if (command === "doctor") {
  if (config.catalogTimeout && path.basename(process.cwd()) === "001") {
    console.log(JSON.stringify({ command, ok: false, projectRoot: flag("project"), result: { verdict: "BLOCKED", stop: true,
      missing: [{ name: "review model", reason: "local catalog timed out", action: "retry", reasonCode: "MODEL_CATALOG_TIMEOUT" }] } }));
    process.exit(3);
  }
  console.log(JSON.stringify({ command, ok: true, projectRoot: flag("project"), result: { verdict: "PASS", stop: false } }));
} else if (command === "batch-preflight") {
  const stage = flag("stage"), spec = JSON.parse(fs.readFileSync(flag("spec"), "utf8"));
  const event = { stage, project: spec.project, unsigned: process.env.ARKTS_EMULATOR_UNSIGNED,
    openHarmonySdk: process.env.OHOS_BASE_SDK_HOME };
  append({ ...event, action: "start" });
  await new Promise(resolve => setTimeout(resolve, 85));
  for (const sample of spec.samples) {
    const dir = path.join(process.cwd(), String(sample.ordinal).padStart(3, "0"));
    if (stage === "build") {
      fs.mkdirSync(path.join(process.cwd(), "build"), { recursive: true });
      write(path.join(process.cwd(), "build", "build-evidence.json"),
        config.failureOrdinal === sample.ordinal && config.failureStage === "build"
          ? { status: "FAIL", reason: "fixture compiler failure" } : { status: "PASS", completionEvidence: true });
      if (config.failureOrdinal === sample.ordinal && config.failureStage === "build") process.exitCode = 1;
      break;
    } else if (stage === "test") {
      const failed = config.failureOrdinal === sample.ordinal && config.failureStage === "test";
      write(path.join(dir, "test-results.json"), failed ? { status: "PASS", jobs: [] }
        : { status: "PASS", jobs: [{ status: "PASS" }] });
    } else throw new Error("The original smell check must not launch a detector");
  }
  append({ ...event, action: "end" });
} else throw new Error("Unexpected command " + command);
`;

function readJson(file: string) { return JSON.parse(fs.readFileSync(file, "utf8")); }

function fixture(t: TestContext, options: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-preflight-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(dir, "workspace", "repo");
  for (const name of ["Alpha", "Beta"]) {
    const project = path.join(repo, name);
    fs.mkdirSync(path.join(project, "hvigor"), { recursive: true });
    fs.writeFileSync(path.join(project, "build-profile.json5"), "{}");
    fs.writeFileSync(path.join(project, "hvigor/hvigor-config.json5"), "{}");
    fs.writeFileSync(path.join(project, "Sample.ets"), "function run() {}\n");
  }
  const dataset = path.join(dir, "samples.json");
  const code = "function run() {}";
  const digest = createHash("sha256").update(code).digest("hex");
  fs.writeFileSync(dataset, JSON.stringify({ workspaceRoot: "workspace",
    samples: ["Alpha", "Alpha", "Beta"].map((name, i) => ({ filePath: `repo/${name}/Sample.ets`, sourceProject: "repo",
      testKind: "local-test", messages: [{ line: 1, message: "Method 'run' is too long", rule: "@extrulesproject/long-method-check" }],
      sourceFragments: [{ start: 1, end: 1, anchorLine: 1, anchor: code,
        digest: options.failureStage === "scan" && options.failureOrdinal === i + 1 ? "0".repeat(64) : digest }] })) }));
  const skill = path.join(dir, "skill"), config = path.join(dir, "config.json"), output = path.join(dir, "out");
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skill, "scripts/run.mjs"), fakeLauncher);
  const events = path.join(dir, "events.jsonl");
  fs.writeFileSync(config, JSON.stringify({ events, ...options }));
  return {
    args: ["--dataset", dataset, "--config", config, "--skill-dir", skill, "--output", output, "--jobs", "2"],
    host: { stateRoot: path.join(dir, "state"), endpoint: { port: 0, host: "127.0.0.1", exclusive: true },
      batchDevice: () => ({ ready: async () => true, monitor() {}, close() {} }) },
    events() { return fs.readFileSync(events, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line)); },
    result(file: string) { return readJson(path.join(output, fs.readdirSync(output)[0], file)); },
  };
}

test("every sample must pass source fragment, build and original test checks before a model starts", async t => {
  const { runBatch } = await import(moduleUrl);
  for (const stage of ["scan", "build", "test"]) {
    const f = fixture(t, { failureStage: stage, failureOrdinal: 3 });
    let modelStarted = false;
    const status = await runBatch([...f.args, "--native-ui"], { ...f.host, runDevecoCase() { modelStarted = true; } });
    assert.equal(status, 3);
    assert.equal(modelStarted, false);
    const report = f.result("preflight.json");
    assert.equal(report.stage, stage);
    assert.equal(report.passed, false);
    assert.equal(report.samples[2][stage].status, "BLOCKED");
    if (stage === "scan") assert.throws(() => f.events(), { code: "ENOENT" });
    else assert.ok(f.events().every(e => ["build", "test"].indexOf(e.stage) <= ["build", "test"].indexOf(stage)));
  }
});

test("preflight gates form barriers and independent projects overlap without sharing per-case transactions", async t => {
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t);
  const active = new Set<string>();
  let peak = 0, hosts = 0, deviceLock: string | undefined;
  const status = await runBatch([...f.args, "--native-ui"], { ...f.host, async runDevecoCase(o: {
    project: string; nativeUI: boolean; batchEnv: { ARKTS_BATCH_DEVICE_LOCK: string; ARKTS_EMULATOR_UNSIGNED: string };
  }) {
    assert.equal(f.events().filter(e => e.stage === "test" && e.action === "end").length, 2);
    assert.equal(active.has(o.project), false);
    assert.equal(o.batchEnv.ARKTS_EMULATOR_UNSIGNED, "1");
    assert.equal(o.nativeUI, true);
    deviceLock ??= o.batchEnv.ARKTS_BATCH_DEVICE_LOCK;
    assert.equal(o.batchEnv.ARKTS_BATCH_DEVICE_LOCK, deviceLock);
    hosts++;
    active.add(o.project);
    peak = Math.max(peak, active.size);
    await delay(250);
    active.delete(o.project);
    return { code: 0, taskCalls: [] };
  } });
  assert.equal(status, 3); // These synthetic hosts deliberately provide no candidate evidence.
  assert.equal(hosts, 3);
  assert.equal(peak, 2);
  const events = f.events();
  const stages = events.map(e => e.stage);
  assert.ok(stages.lastIndexOf("build") < stages.indexOf("test"));
  assert.ok(stages.every(stage => stage === "build" || stage === "test"));
  assert.ok(events.every(e => e.unsigned === "1"));
  const summary = f.result("summary.json");
  assert.equal(summary.preflight.passed, true);
  assert.equal(summary.nativeUI, true);
  assert.equal(summary.completedRange, true);
  assert.ok(summary.results.every((r: { rollbackVerified: boolean }) => r.rollbackVerified));
});

test("preflight-only runs all three checks without a host and can select normal signing", async t => {
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t);
  const sdk = path.join(path.dirname(f.host.stateRoot), "OpenHarmony SDK");
  fs.mkdirSync(sdk);
  assert.equal(await runBatch([...f.args, "--preflight-only", "--signed", "--openharmony-sdk", sdk], {
    ...f.host, runDevecoCase() { throw new Error("model must not start"); },
  }), 0);
  assert.ok(f.events().every(e => e.unsigned === "0"));
  assert.ok(f.events().every(e => e.openHarmonySdk === fs.realpathSync(sdk)));
  assert.equal(f.result("preflight.json").passed, true);
  assert.deepEqual(f.result("summary.json").results, []);
});

test("skip-preflight starts Skill cases directly and labels the batch as skipped", async t => {
  const { runBatch } = await import(moduleUrl);
  const { formatBatchProgress } = await import(traceUrl);
  const f = fixture(t);
  for (const flag of ["--preflight-only", "--list"])
    await assert.rejects(runBatch([...f.args, "--skip-preflight", flag], f.host), /--skip-preflight/);
  const started: number[] = [];
  const status = await runBatch([...f.args, "--skip-preflight"], { ...f.host, async runDevecoCase(o: {
    item: { ordinal: number }; target: string; preflightSkipped: boolean;
    fragmentProof: { method: string; files: { filePath: string; sourceSha256: string }[] };
  }) {
    started.push(o.item.ordinal);
    assert.equal(o.preflightSkipped, true);
    assert.equal(o.fragmentProof.method, "dataset-source-fragments");
    assert.equal(o.fragmentProof.files[0].filePath, o.target);
    assert.match(o.fragmentProof.files[0].sourceSha256, /^[a-f0-9]{64}$/);
    return { code: 0, taskCalls: [] };
  } });
  assert.equal(status, 3); // The mock sessions have no candidate validation evidence.
  assert.deepEqual(started.sort(), [1, 2, 3]);
  assert.throws(() => f.events(), { code: "ENOENT" });
  assert.throws(() => f.result("preflight.json"), { code: "ENOENT" });
  const summary = f.result("summary.json");
  assert.deepEqual(summary.preflight, { skipped: true, passed: null });
  assert.match(formatBatchProgress(undefined, summary, summary.results, 0), /已跳过批量预检/);
  assert.ok(summary.results.every((r: { verdict: string; rollbackVerified: boolean }) =>
    r.verdict === "INCOMPLETE" && r.rollbackVerified));
});

test("device admission remains active with skipped preflight and refuses to start the next session", async t => {
  const { runBatch } = await import(moduleUrl);
  for (const healthyChecks of [0, 2]) {
    const f = fixture(t);
    let checks = 0, closed = 0, started = 0;
    const status = await runBatch([...f.args, "--skip-preflight"], { ...f.host,
      batchDevice: () => ({ ready: async () => ++checks <= healthyChecks, reason: "OFFLINE",
        monitor() {}, close() { closed++; } }),
      async runDevecoCase() { started++; return { code: 0, taskCalls: [] }; },
    });
    assert.equal(status, 3);
    assert.equal(closed, 1);
    assert.equal(f.result("summary.json").stopReason, "OFFLINE");
    assert.equal(f.result("summary.json").completedRange, false);
    assert.equal(started, healthyChecks ? 1 : 0);
  }
});

test("the batch emits only refactor timing even when a host fails after readiness", async t => {
  const { recordWorkspaceReady } = await import(timingUrl);
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t), workspace = "23d3232a-faa3-4746-9a93-5ae9b7883507";
  const status = await runBatch([...f.args, "--skip-preflight"], { ...f.host,
    async runDevecoCase(o: { item: { ordinal: number }; outputDirectory: string }) {
      await delay(100);
      if (o.item.ordinal === 1) {
        recordWorkspaceReady(o.outputDirectory, workspace);
        await delay(25);
      }
      return { code: 0, taskCalls: [] };
    },
  });
  assert.equal(status, 3);
  const summary = f.result("summary.json");
  const [first, second] = summary.results;
  assert.deepEqual(first, f.result(path.join("001", "result.json")));
  assert.ok(first.refactorDurationMs >= 20);
  assert.equal(first.withinLimit, false);
  assert.equal(second.refactorDurationMs, null);
  for (const row of summary.results) {
    assert.equal(Object.hasOwn(row, "durationMs"), false);
    assert.equal(Object.hasOwn(row, "endToEndDurationMs"), false);
    assert.equal(Object.hasOwn(row, "endToEndWithinLimit"), false);
  }
  assert.deepEqual(summary.timing, { refactorStart: "workspace-ready", end: "rollback-verified", withinLimit: 0 });
});

test("exhausted connection recovery keeps the failure and continues only after verified rollback", async t => {
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t);
  await runBatch([...f.args, "--native-ui"], { ...f.host, async runDevecoCase() {
    return { code: 0, incomplete: true, connectionRetriesExhausted: true, skillLoaded: true,
      timing: { connectionRetries: 1 }, treeStopped: true };
  } });
  const summary = f.result("summary.json");
  assert.equal(summary.results.length, 3);
  assert.equal(summary.stopReason, null);
  for (const result of summary.results) {
    assert.equal(result.verdict, "BLOCKED");
    assert.equal(result.connectionRetries, 1);
    assert.equal(result.withinLimit, false);
    assert.equal(result.rollbackVerified, true);
  }
});

test("a cancelled DevEco session is recorded after rollback and does not stop independent samples", async t => {
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t);
  let started = 0;
  const status = await runBatch([...f.args, "--native-ui"], { ...f.host, async runDevecoCase() {
    started++;
    return { code: 1, incomplete: true, sessionCancelled: true, skillLoaded: true, treeStopped: true };
  } });
  assert.equal(status, 3);
  assert.equal(started, 3);
  const summary = f.result("summary.json");
  assert.equal(summary.stopReason, null);
  assert.equal(summary.completedRange, true);
  for (const result of summary.results) {
    assert.equal(result.verdict, "INCOMPLETE");
    assert.equal(result.rollbackVerified, true);
    assert.match(result.reason, /DevEco 会话已取消/);
  }
});

test("a timed-out session yields to the next sample only when its processes have stopped", async t => {
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t);
  let started = 0;
  const stopped = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(stopped.status, 0);
  const interrupted: string[] = [], runId = "23d3232a-faa3-4746-9a93-5ae9b7883507";
  const status = await runBatch([...f.args, "--native-ui"], { ...f.host, async runDevecoCase(o: any) {
    started++;
    fs.mkdirSync(path.join(o.runs, runId), { recursive: true });
    const owner = { pid: stopped.pid, batchRecoveryToken: o.recoveryToken };
    acquireOwnedLock(path.join(o.runs, ".operation.lock"), owner);
    acquireOwnedLock(path.join(o.runs, runId, ".validate.lock"), owner);
    const session = path.join(o.runs, runId, "session.json");
    fs.writeFileSync(session, JSON.stringify({ pid: stopped.pid, batchRecoveryToken: o.recoveryToken,
      runId, projectRoot: o.project, state: "RUNNING", method: "scan.start" }));
    interrupted.push(session);
    return { code: 1, incomplete: true, timedOut: true, stopped: true, treeStopped: true };
  } });
  assert.equal(status, 3);
  assert.equal(started, 3);
  const summary = f.result("summary.json");
  assert.equal(summary.stopReason, null);
  assert.equal(summary.completedRange, true);
  assert(interrupted.every(file => !fs.existsSync(path.join(path.dirname(path.dirname(file)), ".operation.lock"))));
  assert(interrupted.every(file => !fs.existsSync(path.join(path.dirname(file), ".validate.lock"))));
  assert(interrupted.every(file => readJson(file).state === "INTERRUPTED"));
  for (const result of summary.results) {
    assert.equal(result.verdict, "INCOMPLETE");
    assert.equal(result.rollbackVerified, true);
    assert.match(result.reason, /超过运行时限/);
  }
});

test("one local catalog timeout can block its sample without stopping the entire batch", async t => {
  const { runBatch } = await import(moduleUrl);
  const f = fixture(t, { catalogTimeout: true });
  let started = 0;
  const status = await runBatch(f.args, { ...f.host, async runDevecoCase() {
    started++;
    return { code: 0, taskCalls: [] };
  } });
  assert.equal(status, 3);
  assert.equal(started, 2);
  const summary = f.result("summary.json");
  assert.equal(summary.stopReason, null);
  assert.equal(summary.completedRange, true);
  assert.equal(summary.results[0].verdict, "BLOCKED");
  assert.equal(summary.results[0].rollbackVerified, true);
  assert.match(summary.results[0].reason, /local catalog timed out/);
});

test("the second worker prefers a local test while an independent device test is active", async () => {
  const { runProjectQueue } = await import(new URL("../../tools/e2e_test_skill_ver/batch-preflight.mjs", import.meta.url).href);
  const items = ["instrument-test", "instrument-test", "local-test"].map((testKind, index) =>
    ({ project: path.resolve(String(index)), item: { testKind } }));
  const admission: string[] = [];
  await runProjectQueue(items, 2, () => false, async ({ item }: (typeof items)[number]) => {
    admission.push(item.testKind);
  });
  assert.deepEqual(admission, ["instrument-test", "local-test", "instrument-test"]);
});
