import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  executePipeline,
  extractReviewJson,
  buildFailureReport,
  buildAgentFailureReport,
  agentErrorOutput,
} from "../src/runner.js";
import { taskFromJson } from "../src/models.js";
import { gateBlocker } from "../src/gate_blockers.js";
import { readJson, readText, writeJson, writeText, now } from "../src/utils.js";
import { fixture, setupTask, goodConfig, spec } from "./helpers.js";
test("Dry Run 渲染六个步骤且不运行不存在的命令", async (t) => {
  const dir = setupTask(fixture(t)),
    config = goodConfig();
  config.refactorAgent = { command: ["must-not-exist", "{prompt_file}"] };
  const r = await executePipeline(dir, config, true);
  assert.equal(r.verdict, "DRY_RUN");
  assert.equal(r.steps.length, 6);
  assert(r.steps.every((s: any) => s.status === "DRY_RUN"));
  assert(r.steps[0].command.includes(dir));
});
test("真实子进程完整通过，记录墙上时间", async (t) => {
  const dir = setupTask(fixture(t)),
    r = await executePipeline(dir, goodConfig());
  assert.equal(r.verdict, "PASS");
  assert(r.durationSeconds > 0);
  assert.equal(r.repairAttempts, 0);
});
test("首轮 Agent 失败时不执行后续门禁", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.refactorAgent = spec("process.exit(1)");
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "FAIL");
  assert(r.steps.slice(1).every((s: any) => s.status === "SKIPPED"));
  assert.equal(
    readJson(path.join(dir, "failure-report-agent.json")).classification,
    "AGENT_EXECUTION_FAILURE",
  );
});
test("并行任一失败会取消同组慢任务，不运行 Test 和 Review", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  // Measure cancellation of this group, without timing three subsequent repair attempts.
  c.maxRepairAttempts = 0;
  c.gates!.smell = spec("process.exit(1)");
  c.gates!.build = spec("setTimeout(()=>process.exit(0), 30000)");
  const begin = now(),
    r = await executePipeline(dir, c);
  assert(now() - begin < 10);
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.steps.find((s: any) => s.name === "build").status, "SKIPPED");
  assert.equal(r.steps.find((s: any) => s.name === "test").status, "SKIPPED");
  assert.equal(
    r.steps.find((s: any) => s.name === "review-agent").status,
    "SKIPPED",
  );
});
test("单例总期限终止进程并记录 TIMEOUT，而非等待单步超时", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.taskTimeoutSeconds = 0.3;
  c.refactorAgent = spec("setInterval(()=>{},1000)", { timeoutSeconds: 60 });
  const begin = now(),
    r = await executePipeline(dir, c);
  assert(now() - begin < 10);
  assert.equal(r.verdict, "BLOCKED");
  assert.equal(r.timedOut, true);
  assert(readJson(path.join(dir, "result.json")).timedOut);
  const failure = readJson(path.join(dir, "failure-report.json"));
  assert.equal(failure.classification, "AGENT_TIMEOUT");
  assert.equal(failure.stage, "refactor-agent");
});
test("语义 Review 失败进入定向修复，随后重新验证通过", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.reviewAgent = spec(
    'const fs=require("node:fs");console.log(JSON.stringify({verdict:fs.existsSync("repaired")?"PASS":"FAIL",summary:"guard changed",issues:[]}))',
    { cwd: "{task_dir}" },
  );
  c.repairAgent = spec('require("node:fs").writeFileSync("repaired","yes")', {
    cwd: "{task_dir}",
  });
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "PASS");
  assert.equal(r.repairAttempts, 1);
  assert.equal(
    readJson(path.join(dir, "failure-report-1.json")).classification,
    "SEMANTIC_REVIEW_FAILURE",
  );
  assert(fs.existsSync(path.join(dir, "repair-prompt-1.md")));
  assert(!fs.existsSync(path.join(dir, "failure-report.json")));
});

test("格式修复后的语义 FAIL 保留问题并进入代码返修", async (t) => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  const review = JSON.stringify({
    verdict: "FAIL", summary: 'guard "changed"',
    issues: [{ severity: "blocking", filePath: "entry/src/main/ets/Page.ets", reason: "lost guard", requiredFix: "Restore guard" }],
  });
  const malformed = review.replaceAll('\\"', '"');
  c.reviewAgent = spec(
    `console.log(require('node:fs').existsSync('repaired') ? '{"verdict":"PASS","issues":[]}' : ${JSON.stringify(malformed)})`,
    { cwd: "{task_dir}" },
  );
  c.reviewFormatAgent = spec(`console.log(${JSON.stringify(review)})`);
  c.repairAgent = spec("require('node:fs').writeFileSync('repaired','yes')", { cwd: "{task_dir}" });
  const result = await executePipeline(dir, c);
  assert.equal(result.verdict, "PASS");
  assert.equal(result.repairAttempts, 1);
  assert.equal(result.reviewFormatRetries, 1);
  const failure = readJson(path.join(dir, "failure-report-1.json"));
  assert.equal(failure.stage, "review-agent");
  assert.equal(failure.classification, "SEMANTIC_REVIEW_FAILURE");
  assert.equal(failure.repairable, true);
  assert.equal(failure.issues[0].reason, "lost guard");
  assert.equal(failure.issues[0].requiredFix, "Restore guard");
  assert.match(readText(path.join(dir, "repair-prompt-1.md")), /Restore guard/);
});

test("EPIPE 后的 PASS 文本只触发评审重试；持续异常保留候选并阻塞", async t => {
  for (const recover of [true, false]) {
    const dir = setupTask(fixture(t)), config = goodConfig();
    config.reviewAgent = spec([
      "const fs = require('node:fs')",
      "console.log(JSON.stringify({verdict:'PASS',issues:[]}))",
      "const retried = fs.existsSync('review-count')",
      "fs.appendFileSync('review-count','x')",
      `if (!retried || !${recover}) { console.error('EPIPE: broken pipe, write'); process.exitCode = 1 }`,
    ].join(";"), { cwd: "{task_dir}", maxEnvironmentRetries: 1, retryDelaySeconds: 0 });
    config.gates!.test = spec("require('node:fs').appendFileSync('test-count','x')", { cwd: "{task_dir}" });
    const result = await executePipeline(dir, config);
    assert.equal(result.verdict, recover ? "PASS" : "BLOCKED");
    assert.equal(result.reviewRetries, 1);
    assert.equal(result.repairAttempts, 0);
    assert.equal(readText(path.join(dir, "test-count")), "x");
    assert.equal(readText(path.join(dir, "review-count")), "xx");
    assert.equal(result.steps.find((s: any) => s.name === "review-agent").status, "BLOCKED");
    assert.equal(fs.existsSync(path.join(dir, "review.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "review-retry-1.json")), recover);
    if (!recover) assert.equal(readJson(path.join(dir, "failure-report.json")).classification, "REVIEW_EXECUTION_FAILURE");
  }
});

test("格式修复识别正确的返修和环境重试评审轮次", (t) => {
  const dir = setupTask(fixture(t)), task = taskFromJson(readJson(path.join(dir, "task.json")));
  for (const suffix of ["", "-retry-1", "-repair-1", "-repair-2-retry-1"]) {
    const summary = "current round " + suffix;
    writeJson(path.join(dir, `review${suffix}.json`), {
      verdict: "FAIL", summary, issues: [{ reason: summary }],
    });
    // A leftover format file must never replace the accepted review for this round.
    writeJson(path.join(dir, `review${suffix}-format.json`), { summary: "stale", issues: [] });
    const failure = buildFailureReport(dir, task, {
      name: `review-agent${suffix}-format`, status: "FAIL", duration_seconds: 0,
    }, 3);
    assert.equal(failure.stage, "review-agent");
    assert.equal(failure.repairable, true);
    assert.equal(failure.summary, summary);
    assert.equal(failure.issues[0].reason, summary);
  }
});

test("格式修复通过不重跑门禁，改写评审内容时仍阻塞", async (t) => {
  const review = JSON.stringify({
    verdict: "PASS", summary: 'verified "result"', smellRemoved: true,
    behaviorEquivalent: true, riskChecks: [], issues: [],
  });
  for (const changed of [false, true]) {
    const dir = setupTask(fixture(t)), c = goodConfig();
    c.gates!.smell = spec("require('node:fs').appendFileSync('gate-count','x')", { cwd: "{task_dir}" });
    c.reviewAgent = spec(`console.log(${JSON.stringify(review.replaceAll('\\"', '"'))})`);
    c.reviewFormatAgent = spec(`console.log(${JSON.stringify(changed ? review.replace("verified", "invented") : review)})`);
    c.repairAgent = spec("require('node:fs').writeFileSync('unexpected-repair','x')", { cwd: "{task_dir}" });
    const result = await executePipeline(dir, c);
    assert.equal(result.verdict, changed ? "BLOCKED" : "PASS");
    assert.equal(result.reviewFormatRetries, 1);
    assert.equal(result.repairAttempts, 0);
    assert.equal(readText(path.join(dir, "gate-count")), "x");
    assert(!fs.existsSync(path.join(dir, "unexpected-repair")));
  }
});

test("前置说明加唯一 PASS JSON 直接收尾，不调用格式修复、返修或重复门禁", async (t) => {
  const dir = setupTask(fixture(t)), config = goodConfig();
  const review = {verdict:"PASS",summary:"两处克隆均已处理",smellRemoved:true,behaviorEquivalent:true,
    riskChecks:[{riskCode:"REACTIVE_STATE",status:"passed",evidence:"原状态读取位置保留"}],issues:[]};
  const response = "核对完成。裁剪顺序保留 [高→宽上限] 与 [日志]。\n\n" + JSON.stringify(review);
  const events = [
    {type:"text",sessionID:"s",part:{type:"text",messageID:"old",text:'{"verdict":"FAIL"}'}},
    {type:"text",sessionID:"s",part:{type:"text",messageID:"final",text:response}},
    {type:"step_finish",sessionID:"s",part:{type:"step-finish",messageID:"final",reason:"stop"}},
  ];
  config.reviewAgent = spec(`console.log(${JSON.stringify(events.map(e=>JSON.stringify(e)).join("\n"))})`);
  const unexpected = spec("require('node:fs').writeFileSync('unexpected-call','x'); process.exit(1)", {cwd:"{task_dir}"});
  config.reviewFormatAgent = unexpected;
  config.repairAgent = unexpected;
  config.gates!.smell = spec("require('node:fs').appendFileSync('gate-count','x')", {cwd:"{task_dir}"});
  const result = await executePipeline(dir, config);
  assert.equal(result.verdict,"PASS");
  assert.equal(result.reviewFormatRetries,0);
  assert.equal(result.repairAttempts,0);
  assert.deepEqual(readJson(path.join(dir,"review.json")),review);
  assert.equal(readText(path.join(dir,"gate-count")),"x");
  assert(!fs.existsSync(path.join(dir,"unexpected-call")));
});
test("异味持续失败最多三轮修复，修复基于已有修改继续", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.gates!.smell = spec("process.exit(1)");
  c.repairAgent = spec(
    'require("node:fs").appendFileSync("repair-count","x")',
    { cwd: "{task_dir}" },
  );
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.repairAttempts, 3);
  assert.equal(fs.readFileSync(path.join(dir, "repair-count"), "utf8"), "xxx");
  assert.equal(
    readJson(path.join(dir, "failure-report-3.json")).stage,
    "smell",
  );
});
test("返修一次无改动可再试，连续两次无改动停止并保留未解决的门禁", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.gates!.smell = spec("process.exit(1)");
  c.repairAgent = spec(
    'console.log("未产生允许的生产代码修改"); process.exit(5)',
  );
  const r = await executePipeline(dir, c);
  assert.equal(r.repairAttempts, 2);
  assert.equal(r.verdict, "FAIL");
  const report = readJson(path.join(dir, "failure-report.json"));
  assert.equal(report.unresolvedGate.stage, "smell");
  assert.equal(report.stopReason, "REPEATED_FAILURE");
  assert.equal(report.repairable, false);
  assert.equal(r.repairStopReason, report.stopReason);
  assert(!fs.existsSync(path.join(dir, "repair-prompt-3.md")));
  assert.equal(
    readJson(path.join(dir, "failure-report-2.json")).classification,
    "NO_ALLOWED_PRODUCTION_CHANGE",
  );
});
test("087/096 Agent 无进展超时保留最后事件，重复事件和 stderr 不算新进展", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.refactorAgent = spec(`
    const event = JSON.stringify({type:'step_start',part:{id:'same'}});
    console.log(event);
    setInterval(()=>{console.error("waiting"); console.log(event)}, 80);
    setTimeout(()=>process.exit(1), 4500);
  `, { idleTimeoutSeconds: 1.5, timeoutSeconds: 10, maxIdleRetries: 1 });
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "BLOCKED");
  assert.equal(r.timedOut, false);
  assert.equal(r.steps[0].timeoutKind, "idle");
  assert.equal(r.steps[0].agentProgress.events, 1);
  assert.equal(r.steps[0].agentProgress.lastEvent, "step_start");
  assert.equal(r.steps[0].agentProgress.idleAttempts, undefined);
  assert.equal(readJson(path.join(dir, "failure-report.json")).classification, "AGENT_IDLE_TIMEOUT");
  assert.match(readText(path.join(dir, "refactor-agent.log")), /IDLE_TIMEOUT/);
});
test("Agent 持续产生新工具事件时重置空闲计时器，步骤时限仍然生效", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.refactorAgent = spec(`
    let n=0;
    setInterval(()=>console.log(JSON.stringify({type:'tool_use',part:{id:String(n++),tool:'read',state:{status:'completed'}}})),100)
  `, { idleTimeoutSeconds: 1.5, timeoutSeconds: 2.4 });
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "BLOCKED");
  assert.equal(r.steps[0].timeoutKind, "step");
  assert.ok(r.steps[0].agentProgress.events > 1);
  assert.equal(readJson(path.join(dir, "failure-report.json")).classification, "AGENT_TIMEOUT");
});
test("041/090 只剩预留时间不启动返修，不覆盖真实失败或消耗轮数", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.refactorAgent = null;
  c.taskTimeoutSeconds = 1200;
  c.validationReserveSeconds = 180;
  c.gates!.smell = spec("process.exit(1)");
  c.repairAgent = spec('require("fs").writeFileSync("started","yes")', { cwd: "{task_dir}" });
  const r = await executePipeline(dir, c, false, undefined, now() - 1182);
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.repairAttempts, 0);
  assert.equal(r.repairStopReason, "VALIDATION_BUDGET_RESERVED");
  assert(!fs.existsSync(path.join(dir, "started")));
  const report = readJson(path.join(dir, "failure-report.json"));
  assert.equal(report.stage, "smell");
  assert.equal(report.stopReason, r.repairStopReason);
});
test("083 返修运行中触及复测预留边界，提前停止并保留原诊断", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.refactorAgent = null;
  c.taskTimeoutSeconds = 20;
  c.validationReserveSeconds = 16;
  c.gates!.smell = spec("process.exit(1)");
  c.repairAgent = spec("setTimeout(()=>process.exit(1), 6000)");
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "BLOCKED");
  assert.equal(r.timedOut, false);
  assert.equal(r.repairAttempts, 1);
  assert.equal(r.steps.at(-1).timeoutKind, "validation-reserve");
  const report = readJson(path.join(dir, "failure-report.json"));
  assert.equal(report.classification, "AGENT_TIMEOUT");
  assert.equal(report.unresolvedGate.stage, "smell");
  assert.match(report.summary, /预留/);
});
test("019 重复相同异味停止，不同诊断仍允许继续修复", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.gates!.smell = spec(`
    const fs=require('fs');
    const message=fs.existsSync('repair-prompt-1.md') && !fs.existsSync('repair-prompt-2.md')
      ?'other method reads five fields':'copyContactFields reads five fields';
    fs.writeFileSync('smell-after.json',JSON.stringify([{filePath:'Page.ets', message}]));
    process.exit(1);
  `, { cwd: "{task_dir}" });
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.repairAttempts, 2);
  const report = readJson(path.join(dir, "failure-report.json"));
  assert.equal(report.classification, "SMELL_REMAINS_OR_MOVED");
  assert.equal(report.stopReason, "REPEATED_FAILURE");
  assert.match(report.issues[0].reason, /copyContactFields/);
});
test("重复越界忽略文件顺序，关闭重复限制后仍受返修轮数上限约束", async t => {
  for (const limit of [2, 0]) {
    const dir = setupTask(fixture(t)), c = goodConfig();
    c.maxRepeatedFailures = limit;
    c.gates!.smell = spec("process.exit(1)");
    c.repairAgent = spec(`
      const fs = require('fs'), n = fs.readdirSync('.').filter(f=>/^repair-prompt-/.test(f)).length;
      const files = ['config.json', 'module.json5'];
      fs.writeFileSync('agent-change-attempt-refactor-workspace-repair-prompt-'+n+'.json',
        JSON.stringify({rejectedFiles:n===2?files.reverse():files}));
      process.exit(4);
    `, { cwd: "{task_dir}" });
    const result = await executePipeline(dir, c);
    assert.equal(result.repairAttempts, limit || 3);
    assert.equal(result.repairStopReason, limit ? "REPEATED_FAILURE" : undefined);
    assert.equal(result.verdict, "FAIL");
    const report = readJson(path.join(dir, "failure-report.json"));
    assert.equal(report.classification, "MODIFICATION_BOUNDARY_VIOLATION");
    assert.equal(report.unresolvedGate.stage, "smell");
  }
});
test("083 返修超时不借用旧轮次越界，也不把阻塞标成可修复", t => {
  const dir = setupTask(fixture(t));
  const first = path.join(dir, "agent-change-attempt-refactor-workspace-repair-prompt-1.json");
  writeJson(first, { rejectedFiles: ["old.ets (deleted)"] });
  const step = { name: "repair-agent-2", duration_seconds: 138 };
  const report = buildAgentFailureReport(dir, { ...step, status: "BLOCKED", reason: "单条异味总执行时间超过限制" }, 3);
  assert.equal(report.classification, "AGENT_TIMEOUT");
  assert.equal(report.repairable, false);
  assert.deepEqual(report.rejectedFiles, []);
  assert.match(report.summary, /总执行时间/);
  const second = path.join(dir, "agent-change-attempt-refactor-workspace-repair-prompt-2.json");
  writeJson(second, { rejectedFiles: ["current.json"] });
  fs.utimesSync(first, new Date(), new Date(Date.now() + 10000));
  const current = buildAgentFailureReport(dir, { ...step, status: "FAIL", exit_code: 4 }, 3);
  assert.deepEqual(current.rejectedFiles, ["current.json"]);
  assert.equal(current.classification, "MODIFICATION_BOUNDARY_VIOLATION");
  const initial = buildAgentFailureReport(dir, { ...step, name: "refactor-agent", status: "FAIL", exit_code: 1 }, 0);
  assert.equal(initial.stage, "refactor-agent");
  assert.equal(initial.classification, "AGENT_EXECUTION_FAILURE");
});
test("回写冲突阻断流水线，过期的同名变更记录不能污染下一次运行", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  const file = "agent-change-attempt-refactor-workspace.json";
  c.refactorAgent = spec(`require("fs").writeFileSync("${file}", JSON.stringify({ conflictingFiles: ["Page.ets"] })); process.exit(6)`, { cwd: "{task_dir}" });
  const result = await executePipeline(dir, c);
  assert.equal(result.verdict, "BLOCKED");
  const failure = readJson(path.join(dir, "failure-report.json"));
  assert.equal(failure.classification, "WORKSPACE_CONFLICT");
  assert.equal(failure.repairable, false);
  assert.deepEqual(failure.conflictingFiles, ["Page.ets"]);
  writeJson(path.join(dir, file), { rejectedFiles: ["stale"] });
  c.refactorAgent = spec("process.exit(4)");
  await executePipeline(dir, c);
  assert.equal(readJson(path.join(dir, "failure-report.json")).classification, "AGENT_EXECUTION_FAILURE");
});
test("最后一次门禁失败覆盖旧报告，返修未回写时保留原始诊断", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.maxRepairAttempts = 2;
  c.gates!.smell = spec("process.exit(1)");
  writeJson(path.join(dir, "smell-after.json"), [{ filePath: "Page.ets", message: "remaining-feature-envy" }]);
  c.repairAgent = spec('if (!require("fs").existsSync("repair-prompt-2.md")) process.exit(5)', { cwd: "{task_dir}" });
  const result = await executePipeline(dir, c);
  assert.equal(result.verdict, "FAIL");
  assert.match(readText(path.join(dir, "repair-prompt-2.md")), /remaining-feature-envy/);
  const final = readJson(path.join(dir, "failure-report.json"));
  assert.equal(final.stage, "smell");
  assert.equal(final.attempt, 3);
});
test("修复后门禁阻塞时只报告本轮阻塞，保留首轮诊断供审计", async t => {
  const dir = setupTask(fixture(t)), c = goodConfig();
  c.gates!.smell = spec('if (!require("fs").existsSync("repaired")) process.exit(1)', { cwd: "{task_dir}" });
  c.repairAgent = spec('require("fs").writeFileSync("repaired","x")', { cwd: "{task_dir}" });
  c.gates!.test = spec("setInterval(()=>{},1000)", { timeoutSeconds: 0.3 });
  const result = await executePipeline(dir, c);
  assert.equal(result.verdict, "BLOCKED");
  const failure = readJson(path.join(dir, "failure-report.json"));
  assert.equal(failure.step, "test-repair-1");
  assert.equal(failure.classification, "TEST_GATE_TIMEOUT");
  assert.equal(failure.repairable, false);
  assert.equal(readJson(path.join(dir, "failure-report-1.json")).stage, "smell");
});
test("环境错误 BLOCKED 不进入生产修复", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.gates!.build = spec(
    'console.log("Invalid storeFile value");process.exit(1)',
    { blockedOutputRegex: "Invalid storeFile value" },
  );
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "BLOCKED");
  assert.equal(r.repairAttempts, 0);
  assert.equal(readJson(path.join(dir, "failure-report.json")).classification, "SIGNING_UNAVAILABLE");
});
test("Linter skip 是明确豁免，其他门禁仍须通过", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.linterMode = "skip";
  c.gates!.linter = spec("process.exit(1)");
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "PASS");
  assert.equal(r.steps.find((s: any) => s.name === "linter").status, "SKIPPED");
});
test("缺少必需门禁不误报 PASS", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  delete c.gates!.test;
  const r = await executePipeline(dir, c);
  assert.equal(r.verdict, "INCOMPLETE");
  assert.equal(r.steps.at(-1).status, "SKIPPED");
});
for (const output of [
  "",
  "finished",
  '{"verdict":',
  '{"verdict":"UNCERTAIN"}',
  '{"verdict":"PASS"}\n{"verdict":"UNKNOWN"}',
])
  test(`无效或不确定评审不得借用旧 PASS：${output}`, async (t) => {
    const dir = setupTask(fixture(t)),
      c = goodConfig();
    writeJson(path.join(dir, "review.json"), { verdict: "PASS" });
    c.reviewAgent = spec(`console.log(${JSON.stringify(output)})`);
    const r = await executePipeline(dir, c);
    assert.equal(r.verdict, "BLOCKED");
    assert.equal(r.repairAttempts, 0);
    assert.equal(readJson(path.join(dir, "failure-report.json")).classification,
      output.includes("UNCERTAIN") ? "REVIEW_UNCERTAIN" : "REVIEW_OUTPUT_INVALID");
  });
test("解析多行 JSON 和 JSONL 内嵌中文评审", (t) => {
  const dir = fixture(t),
    file = path.join(dir, "review.log");
  writeText(
    file,
    "noise\n" +
      JSON.stringify({
        type: "text",
        part: {
          type: "text",
          text: JSON.stringify(
            { verdict: "PASS", summary: "语义一致" },
            null,
            2,
          ),
        },
      }),
  );
  assert.equal(extractReviewJson(file)?.summary, "语义一致");
});
test("Agent 错误匹配排除正常工具输出里的网络字符串", () => {
  const normal = JSON.stringify({
    type: "tool_use",
    part: {
      state: { status: "completed", output: "TLS environment unavailable" },
    },
  });
  assert.equal(agentErrorOutput(normal), "");
  assert(
    agentErrorOutput('{"type":"error","error":"overloaded"}').includes(
      "overloaded",
    ),
  );
});
test("异味转移报告定位新增 Helper，不错误指回原样例", (t) => {
  const dir = setupTask(fixture(t));
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: ["entry/src/main/ets/NewMapper.ets"],
  });
  writeJson(path.join(dir, "smell-after.json"), [
    {
      filePath: "D:/validation/entry/src/main/ets/NewMapper.ets",
      message: "remaining",
      line: 5,
    },
  ]);
  const task = taskFromJson(readJson(path.join(dir, "task.json"))),
    failure = buildFailureReport(
      dir,
      task,
      { name: "smell", status: "FAIL", duration_seconds: 0 },
      1,
    );
  assert.equal(failure.issues[0].filePath, "entry/src/main/ets/NewMapper.ets");
  assert.equal(failure.classification, "SMELL_REMAINS_OR_MOVED");
});

test("测试失败归因不能因日志含目标名就掩盖同轮无关失败", (t) => {
  const dir = setupTask(fixture(t)),
    attempt = path.join(dir, "test-attempts/current"),
    report = path.join(attempt, "test_result.txt");
  writeText(
    report,
    "class=PageTest\ntest=work\nassertion failed\nresult=Failure\nclass=UnrelatedTest\ntest=other\nother failure\nresult=Failure\n",
  );
  writeJson(path.join(dir, "test-results.json"), {
    plan: path.join(attempt, "plan.json"),
    jobs: [
      {
        status: "FAIL",
        selectionReason: "target-named-suite",
        expectedSuites: ["PageTest"],
        artifacts: { "test_result.txt": report },
      },
    ],
  });
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: ["entry/src/main/ets/Page.ets"],
  });
  const current = taskFromJson(readJson(path.join(dir, "task.json"))),
    failure = buildFailureReport(
      dir,
      current,
      { name: "test", status: "FAIL", duration_seconds: 0 },
      1,
    );
  assert.equal(failure.repairable, false);
  assert.equal(failure.classification, "UNATTRIBUTED_TEST_FAILURE");
});

test("失败分析不读取旧轮次或验证副本共享测试报告", (t) => {
  const dir = setupTask(fixture(t)),
    report = path.join(dir, "old/test_result.txt");
  writeText(report, "class=PageTest\ntest=work\nresult=Failure\n");
  writeJson(path.join(dir, "test-results.json"), {
    plan: path.join(dir, "test-attempts/current/plan.json"),
    jobs: [
      {
        status: "FAIL",
        selectionReason: "target-named-suite",
        expectedSuites: ["PageTest"],
        artifacts: { "test_result.txt": report },
      },
    ],
  });
  const failure = buildFailureReport(
    dir,
    taskFromJson(readJson(path.join(dir, "task.json"))),
    { name: "test", status: "FAIL", duration_seconds: 0 },
    1,
  );
  assert.equal(failure.repairable, false);
  assert.equal(failure.logTail, "");
});

test("评审缺证据时保留具体缺口和问题，不进入生产代码返修", async t => {
  const dir = setupTask(fixture(t)), config = goodConfig();
  const review = { verdict: "UNCERTAIN", summary: "无法确认跨包契约", missingEvidence: ["外部接口约束"],
    issues: [{ category: "contract", reason: "外部接口缺少契约说明" }] };
  config.reviewAgent = spec("console.log(" + JSON.stringify(JSON.stringify(review)) + ")");
  const result = await executePipeline(dir, config);
  const failure = readJson(path.join(dir, "failure-report.json"));
  assert.equal(result.verdict, "BLOCKED");
  assert.equal(result.repairAttempts, 0);
  assert.equal(failure.classification, "REVIEW_CONTEXT_INCOMPLETE");
  assert.equal(failure.summary, review.summary);
  assert.deepEqual(failure.issues, review.issues);
  assert.deepEqual(failure.missingEvidence, review.missingEvidence);
});

test("阻塞分类使用本轮选测、任务与签名证据，旧报告和未知阻塞不冒充根因", async t => {
  for (const [report, expected] of [
    [{ classification: "TEST_PLAN_NO_RUNNABLE_TESTS", reason: "no suites", jobs: [] }, "TEST_PLAN_NO_RUNNABLE_TESTS"],
    [{ jobs: [{status: "BLOCKED", classification: "DEVICE_ABI_MISMATCH", reason: "bad ABI"}] }, "DEVICE_ABI_MISMATCH"],
    [{ classification: "SIGNING_UNAVAILABLE", reasonCode: "SIGNING_CANDIDATES_REJECTED" }, "SIGNING_UNAVAILABLE"],
    [null, "TEST_GATE_BLOCKED"],
  ] as const) {
    const dir = setupTask(fixture(t)), config = goodConfig();
    writeJson(path.join(dir, "test-results.json"), { status: "BLOCKED", classification: "TEST_PHASE_TIMEOUT" });
    const save = report ? "require('fs').writeFileSync('test-results.json'," +
      JSON.stringify(JSON.stringify({ status: "BLOCKED", ...report })) + ");" : "";
    config.gates!.test = spec(save + "console.error('TEST_GATE_BLOCKED: stopped'); process.exitCode=3",
      { cwd: "{task_dir}", blockedOutputRegex: "GATE_BLOCKED" });
    const result = await executePipeline(dir, config), failure = readJson(path.join(dir, "failure-report.json"));
    assert.equal(result.verdict, "BLOCKED");
    assert.equal(failure.classification, expected);
    assert.equal(result.classification, expected);
    assert.equal(failure.repairable, false);
    if (expected === "SIGNING_UNAVAILABLE") assert.equal(failure.reasonCode, "SIGNING_CANDIDATES_REJECTED");
    if (expected === "DEVICE_ABI_MISMATCH") assert.equal(failure.summary, "bad ABI");
  }
});

test("按当前门禁标记和服务错误分类，不用项目名或样本内容识别阻塞", () => {
  for (const [step, marker, expected] of [
    ["linter-repair-2", "LINTER_GATE_BLOCKED", "LINTER_GATE_BLOCKED"],
    ["smell", "SMELL_GATE_BLOCKED", "SMELL_GATE_BLOCKED"],
    ["build", "BUILD_GATE_BLOCKED", "BUILD_GATE_BLOCKED"],
    ["review-agent", "REVIEW_PACKET_BLOCKED", "REVIEW_PACKET_BLOCKED"],
    ["review-agent-retry-1", "rate limit", "MODEL_SERVICE_UNAVAILABLE"],
    ["refactor-agent", "ECONNRESET", "NETWORK_UNAVAILABLE"],
    ["build", "custom message", "GATE_BLOCKED"],
  ]) assert.equal(gateBlocker(step, marker + ": detail", marker).classification, expected);
});
