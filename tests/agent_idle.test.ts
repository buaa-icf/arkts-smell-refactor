import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { runtimeProbe, streamWaitSeconds, watchAgent, type AgentProgress } from "../src/agent_progress.js";
import { ArktsStreamProgress } from "../src/agent_stream_plugin.js";
import { progressFile, retryDecision, runWithIdleRecovery } from "../src/agent_recovery.js";
import { runSpec } from "../src/runner.js";
import { readText, writeText, now } from "../src/utils.js";
import { fixture, makeProject } from "./helpers.js";

const prefix = 'timestamp="2026-12-19 01:00:00" level=INFO run=abc message=';
const stream = prefix + "stream providerID=local session.id=ses_test small=false agent=build mode=primary";
const tool = (name: string) => prefix + '"tool execution starting" service=tool tool=' + name +
  ' sessionID=ses_test messageID=msg_one argsPreview="SECRET"';
const event = (type: string, id: string, extra = {}) => JSON.stringify({
  type, sessionID: "ses_test", part: { id, sessionID: "ses_test", ...extra },
});
const frame = (serial: number, message = "msg_one", session = "ses_test") =>
  "ARKTS_STREAM_V1 " + createHash("sha256").update(JSON.stringify([session, message])).digest("hex") + " " + serial;

test("增量插件仅发送限频的会话和消息摘要，不输出正文或工具参数", async t => {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => { lines.push(line); return true; });
  const plugin = await ArktsStreamProgress();
  const emit = (delta: string, field = "text", type = "message.part.delta") => plugin.event({
    event: { type, properties: { sessionID: "ses_test", messageID: "msg_one", field, delta } },
  });
  await emit("  ");
  await emit("secret", "input");
  await emit("secret", "text", "message.part.updated");
  assert.deepEqual(lines, []);
  await emit("secret");
  await emit("more");
  assert.deepEqual(lines, [frame(1) + "\n"]);
});

test("只接受当前步骤的新序号，拒绝过期、其他会话和心跳，不污染工具事件或回写许可", () => {
  const m = watchAgent(300, undefined, Date.now() + 800000);
  try {
    assert.equal(m.observeStream("ping"), false);
    m.observeStream(frame(1));
    m.observe(event("step_start", "one", { messageID: "msg_one" }));
    m.observeStream(frame(99, "msg_other"));
    m.observeStream(frame(99, "msg_one", "ses_other"));
    assert.equal(m.summary().stream, undefined);
    assert.equal(m.observeStream(frame(2)), true);
    m.observeStream(frame(2));
    m.observeStream(frame(1));
    m.observe(event("step_finish", "two", { messageID: "msg_one" }));
    m.observeStream(frame(3));
    m.observe(event("step_start", "three", { messageID: "msg_next" }));
    m.observeStream(frame(4));
    assert.equal(m.summary().stream?.samples, 1);
    m.observeStream(frame(5, "msg_next"));
    m.observe(event("tool_use", "four", { tool: "edit", state: { status: "completed" } }));
    m.observeStream(frame(6, "msg_next"));
    const s = m.summary();
    assert.equal(s.stream?.samples, 2);
    assert.equal(s.events, 4);
    assert.equal(s.readOnly, false);
    assert(!JSON.stringify(s).includes("msg_"));
  } finally { m.stop(); }
});

test("预算内提前恢复只处理长时间无增量、无写入且已确认停滞的模型会话", t => {
  let seconds = 0;
  t.mock.method(performance, "now", () => seconds * 1000);
  for (const mode of ["stall", "stream", "tool", "unknown", "changed", "write", "late", "disabled"]) {
    seconds = 0;
    const m = watchAgent(300, () => mode === "unknown" ? undefined :
      { phase: mode === "tool" ? "tool-running" : "model-stream", unsafe: false },
      Date.now() + 420000, mode === "disabled" ? undefined : () => mode !== "changed");
    try {
      if (mode === "write") m.observe(event("tool_use", "x", { tool: "edit", state: { status: "completed" } }));
      m.observe(event("step_start", "one", { messageID: "msg_one" }));
      seconds = 160;
      m.checkStall();
      assert(!m.signal.aborted);
      if (mode === "stream") m.observeStream(frame(1));
      seconds = mode === "late" ? 330 : 180;
      m.checkStall();
      assert.equal(m.signal.aborted, mode === "stall", mode);
      assert.equal(!!m.summary().budgetStall, mode === "stall", mode);
    } finally { m.stop(); }
  }
});

test("运行中持久化脱敏进度，正常结束时替换临时快照", async t => {
  const dir = fixture(t), workspace = path.join(dir, "copy");
  const file = progressFile(dir, "copy");
  fs.mkdirSync(workspace);
  t.mock.timers.enable({ apis: ["setInterval"] });
  await runWithIdleRecovery(dir, workspace, { XDG_DATA_HOME: dir },
    { seconds: 300, retry: true, retryUntil: Date.now() + 420000, repair: true },
    async monitor => {
      monitor.observe(event("step_start", "first", { messageID: "msg_one" }));
      monitor.observeStream(frame(1));
      t.mock.timers.tick(3001);
      const raw = readText(file);
      assert(!raw.includes("msg_one") && !raw.includes("ses_test"));
      assert.equal(JSON.parse(raw).partial, true);
      assert.equal(JSON.parse(raw).stream.samples, 1);
      monitor.observeStream(frame(2));
      return { code: 0, cancelled: false, timedOut: false, output: "" };
    });
  t.mock.timers.tick(3001);
  const final = JSON.parse(readText(file));
  assert.equal(final.partial, undefined);
  assert.equal(final.stream.samples, 2);
});

test("模型断流后不重置 300 秒，续期受最近一次采样及剩余预算双重约束", () => {
  assert.equal(streamWaitSeconds(300, 3, 500), 27);
  assert.equal(streamWaitSeconds(300, 29, 500), 1);
  assert.equal(streamWaitSeconds(300, 30, 500), 0);
  assert.equal(streamWaitSeconds(300, 290, 500), 0);
  assert.equal(streamWaitSeconds(300, 1, 4), 4);
  assert.equal(streamWaitSeconds(300, 1, -1), 0);
  assert.equal(streamWaitSeconds(2, 0, 500), 1);
});

test("持续增量到达验证预算边界后终止等待，不产生新一轮空闲重试", async () => {
  const m = watchAgent(1, undefined, Date.now() + 1600);
  m.observe(event("step_start", "start", { messageID: "msg_one" }));
  let seq = 0;
  const timer = setInterval(() => m.observeStream(frame(++seq)), 50);
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("stream exceeded budget")), 6000);
      m.signal.addEventListener("abort", () => { clearTimeout(timeout); resolve(); });
    });
    assert.equal(m.summary().stream?.budgetExhausted, true);
    assert.equal(m.summary().stream?.extendedSteps, 1);
  } finally { clearInterval(timer); m.stop(); }
});

test("运行日志只读取本轮和同一会话，失败的只读调用不会掩盖后续模型请求", t => {
  const root = fixture(t), file = path.join(root, "deveco/log/deveco.log");
  writeText(file, tool("edit"));
  const probe = runtimeProbe({ XDG_DATA_HOME: root });
  fs.appendFileSync(file, [tool("bash").replace("ses_test", "ses_test2"), tool("read"), stream, ""].join("\n"));
  assert.deepEqual(probe("ses_test"), { phase: "model-stream", unsafe: false });
  fs.appendFileSync(file, tool("bash") + "\n");
  assert.deepEqual(probe("ses_test"), { phase: "tool-running", unsafe: true });
  fs.appendFileSync(file, stream + "\n");
  assert.equal(probe("ses_test")?.unsafe, true);
  fs.truncateSync(file, 0);
  assert.equal(probe("ses_test"), undefined);
});

test("工具运行中只宽限一次，重放同一进度、其他会话和心跳不能续期", async () => {
  const m = watchAgent(0.1);
  m.observe(event("step_start", "one"));
  const running = event("tool_use", "two", { tool: "bash", state: { status: "running" } });
  m.observe(running);
  const loop = setInterval(() => {
    m.observe(running);
    m.observe(event("text", "other", { text: "secret" }).replaceAll("ses_test", "ses_other"));
    m.observe("ping");
  }, 20);
  try {
    await new Promise<void>((resolve, reject) => {
      const stop = setTimeout(() => reject(new Error("idle timer never fired")), 3000);
      m.signal.addEventListener("abort", () => { clearTimeout(stop); resolve(); });
    });
    const s = m.summary();
    assert.equal(s.events, 2);
    assert.equal(s.toolGraceSeconds, 0.1);
    assert.equal(s.phase, "tool-running");
    assert.equal(s.readOnly, false);
    assert(!JSON.stringify(s).includes("secret"));
  } finally { clearInterval(loop); m.stop(); }
});

test("只允许确认模型请求停滞、旧进程退出、无写入且有剩余预算的会话恢复", () => {
  const p: AgentProgress = { events: 1, phase: "model-stream", readOnly: true, maxSilenceSeconds: 300 };
  const policy = { seconds: 300, retry: true, retryUntil: Date.now() + 110000 };
  assert.equal(retryDecision(p, policy, true, () => true), "restart");
  assert.equal(retryDecision(p, policy, false, () => true), "stop-unconfirmed");
  assert.equal(retryDecision(p, policy, true, () => false), "workspace-changed-or-unreadable");
  assert.equal(retryDecision({ ...p, readOnly: false }, policy, true, () => true), "unsafe-tool-or-error");
  assert.equal(retryDecision({ ...p, phase: "step-started" }, policy, true, () => true), "model-stream-unconfirmed");
  assert.equal(retryDecision(p, { ...policy, retryUntil: Date.now() + 59000 }, true, () => true), "insufficient-budget");
  assert.equal(retryDecision(p, { ...policy, retry: false }, true, () => true), "retry-disabled");
});

function trial(t: TestContext, mode: string, repair = false) {
  const root = fixture(t), p = makeProject(root);
  const previous = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
  });
  const log = path.join(root, "deveco/log/deveco.log");
  const calls = path.join(root, "calls");
  const script = path.join(root, "agent.cjs");
  const win = process.platform === "win32";
  const cli = path.join(root, win ? "agent.cmd" : "agent");
  writeText(log, "");
  writeText(cli, win ? `@"${process.execPath}" "${script}" %*` :
    `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"`);
  if (!win) fs.chmodSync(cli, 0o755);
  writeText(script, `
    const fs=require("node:fs"), calls=${JSON.stringify(calls)}, log=${JSON.stringify(log)};
    const mode=${JSON.stringify(mode)}, file="feature/src/main/ets/Page.ets";
    const second=fs.existsSync(calls);
    fs.appendFileSync(calls, "1");
    if (fs.readFileSync(file, "utf8").includes("return 7")) process.exit(4);
    if (mode !== "missing") fs.appendFileSync(log, ${JSON.stringify(stream + "\n")});
    console.log(${JSON.stringify(event("step_start", "start", { messageID: "msg_one" }))});
    if (mode==="edited") fs.writeFileSync(file, "return 7");
    if (mode==="tool") fs.appendFileSync(log, ${JSON.stringify(tool("bash") + "\n")});
    if (mode==="stream") {
      const config = JSON.parse(process.env.DEVECO_CONFIG_CONTENT);
      if (!config.plugin.some(url => url.endsWith("/agent_stream_plugin.js"))) process.exit(3);
      let n=0;
      const timer=setInterval(() => console.error(${JSON.stringify(frame(1).slice(0,-1))} + ++n), 100);
      setTimeout(() => {
        clearInterval(timer);
        console.error("ordinary diagnostic");
        fs.writeFileSync(file, "export class Page { work() { return 42; } }");
        console.log(${JSON.stringify(event("step_finish", "finish", { messageID: "msg_one" }))});
      }, 2100);
    } else if (mode==="recover" && second) {
      fs.writeFileSync(file, "export class Page { work() { return 42; } }");
    } else {
      setTimeout(() => process.exit(7), 12000);
    }
  `);
  const prompt = path.join(p.taskDir, repair ? "repair-prompt-1.md" : "refactor-prompt.md");
  writeText(prompt, "fixture");
  const name = repair ? "repair-agent-1" : "refactor-agent";
  const command = [process.execPath, fileURLToPath(new URL("../src/gate.js", import.meta.url)), "refactor",
    "--task-dir", p.taskDir, "--source-root", p.source, "--deveco", cli,
    ...(repair ? ["--prompt-file", prompt] : [])];
  const start = () => runSpec(name, {
    command, idleTimeoutSeconds: 1.5, timeoutSeconds: 18, maxIdleRetries: 1,
  }, {}, root, p.taskDir, false, undefined, now() + 30, repair ? 4 : 0);
  return { ...p, start, calls };
}

test("只有模型增量而无标准输出的长推理可跨过空闲阈值，保留原进程，仅回写一次", async t => {
  const p = trial(t, "stream");
  const r = await p.start();
  const log = readText(r.output_file!);
  assert.equal(r.status, "PASS", log);
  assert.equal(readText(p.calls), "1");
  assert.match(readText(p.target), /return 42/);
  assert.equal(r.agentProgress?.stream?.extendedSteps, 1);
  assert.ok(r.agentProgress!.stream!.extraSeconds > 0);
  assert.equal(r.agentProgress?.idleAttempts?.length, 0);
  assert.match(log, /ordinary diagnostic/);
  assert.doesNotMatch(log, /ARKTS_STREAM_V1/);
});

for (const repair of [false, true])
  test(`内置${repair ? "返修" : "重构"}在纯读取后模型停滞可恢复一次，仅同步最终成功的内容`, async t => {
    const p = trial(t, "recover", repair);
    const r = await p.start();
    assert.equal(r.status, "PASS", readText(r.output_file!));
    assert.equal(readText(p.calls), "11");
    assert.match(readText(p.target), /return 42/);
    assert.equal(r.agentProgress?.idleAttempts?.[0].decision, "restart");
    assert.equal(r.agentProgress?.idleAttempts?.[0].progress.phase, "model-stream");
    assert(!JSON.stringify(r.agentProgress).includes("ses_test"));
  });

for (const mode of ["edited", "tool", "twice", "missing"])
  test(`超时禁止同步或无限重试 ${mode}`, async t => {
    const p = trial(t, mode);
    const r = await p.start();
    assert.equal(r.timeoutKind, "idle", readText(r.output_file!));
    assert.equal(r.status, "BLOCKED");
    assert.equal(readText(p.calls), mode === "twice" ? "11" : "1");
    assert.match(readText(p.target), /return 1/);
    const attempts = r.agentProgress!.idleAttempts!;
    assert.equal(attempts.at(-1)!.decision, mode === "twice" ? "retry-exhausted" :
      mode === "tool" ? "unsafe-tool-or-error" :
      mode === "missing" ? "model-stream-unconfirmed" : "workspace-changed-or-unreadable");
    if (mode === "tool") assert.equal(attempts[0].progress.toolGraceSeconds, 1.5);
    assert(!JSON.stringify(attempts).includes("SECRET"));
  });
