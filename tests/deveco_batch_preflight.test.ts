import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const moduleUrl = pathToFileURL(path.resolve("tools/deveco-batch-100-runner.mjs")).href;
const traceUrl = pathToFileURL(path.resolve("tools/e2e_test_skill_ver/watch-trace.mjs")).href;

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

const fakeLauncher = String.raw`
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const [command, ...args] = process.argv.slice(2);
const flag = key => args[args.indexOf("--" + key) + 1];
const config = JSON.parse(fs.readFileSync(flag("config"), "utf8"));
const append = info => fs.appendFileSync(config.events, JSON.stringify(info) + "\n");
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
if (command === "doctor") {
  console.log(JSON.stringify({ command, ok: true, projectRoot: flag("project"), result: { verdict: "PASS", stop: false } }));
} else if (command === "batch-preflight") {
  const stage = flag("stage"), spec = JSON.parse(fs.readFileSync(flag("spec"), "utf8"));
  const event = { stage, project: spec.project, unsigned: process.env.ARKTS_EMULATOR_UNSIGNED,
    openHarmonySdk: process.env.OHOS_BASE_SDK_HOME };
  append({ ...event, action: "start" });
  await new Promise(resolve => setTimeout(resolve, 85));
  for (const sample of spec.samples) {
    const dir = path.join(process.cwd(), String(sample.ordinal).padStart(3, "0"));
    if (stage === "scan") {
      const target = sample.scanFiles[0];
      const hit = { supported: true, issueId: "ca5c0000-1111-2222-3333-444444444444",
        absolutePath: target, sourceSha256: createHash("sha256").update(fs.readFileSync(target)).digest("hex"),
        rule: "@extrulesproject/long-method-check", symbol: "run", startLine: 1, endLine: 1 };
      write(path.join(dir, "scan-result.json"), { scannedFiles: sample.scanFiles,
        issues: config.failureOrdinal === sample.ordinal && config.failureStage === "scan" ? [] : [hit] });
    } else if (stage === "build") {
      fs.mkdirSync(path.join(process.cwd(), "build"), { recursive: true });
      write(path.join(process.cwd(), "build", "build-evidence.json"),
        config.failureOrdinal === sample.ordinal && config.failureStage === "build"
          ? { status: "FAIL", reason: "fixture compiler failure" } : { status: "PASS", completionEvidence: true });
      if (config.failureOrdinal === sample.ordinal && config.failureStage === "build") process.exitCode = 1;
      break;
    } else {
      const failed = config.failureOrdinal === sample.ordinal && config.failureStage === "test";
      write(path.join(dir, "test-results.json"), failed ? { status: "PASS", jobs: [] }
        : { status: "PASS", jobs: [{ status: "PASS" }] });
    }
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
  fs.writeFileSync(dataset, JSON.stringify({ workspaceRoot: "workspace",
    samples: ["Alpha", "Alpha", "Beta"].map(name => ({ filePath: `repo/${name}/Sample.ets`, sourceProject: "repo",
      testKind: "local-test", messages: [{ line: 1, message: "Method 'run' is too long", rule: "@extrulesproject/long-method-check" }] })) }));
  const skill = path.join(dir, "skill"), config = path.join(dir, "config.json"), output = path.join(dir, "out");
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skill, "scripts/run.mjs"), fakeLauncher);
  const events = path.join(dir, "events.jsonl");
  fs.writeFileSync(config, JSON.stringify({ events, ...options }));
  return {
    args: ["--dataset", dataset, "--config", config, "--skill-dir", skill, "--output", output, "--jobs", "2"],
    host: { stateRoot: path.join(dir, "state"), endpoint: { port: 0, host: "127.0.0.1", exclusive: true } },
    events() { return fs.readFileSync(events, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line)); },
    result(file: string) { return readJson(path.join(output, fs.readdirSync(output)[0], file)); },
  };
}

test("every sample must pass live detection, project build and original tests before any model is started", async t => {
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
    assert.ok(f.events().every(e => ["scan", "build", "test"].indexOf(e.stage) <= ["scan", "build", "test"].indexOf(stage)));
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
  for (const [left, right] of [["scan", "build"], ["build", "test"]])
    assert.ok(stages.lastIndexOf(left) < stages.indexOf(right));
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
