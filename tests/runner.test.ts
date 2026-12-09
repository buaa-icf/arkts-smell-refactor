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
import { buildRepairPrompt } from "../src/prompts.js";
import type { Json } from "../src/models.js";
import { readJson, readText, writeJson, writeText, now } from "../src/utils.js";
import { fixture, setupTask, goodConfig, spec, task } from "./helpers.js";

test("构建失败分析以同轮基线证据为准，警告里提及变更文件不等于引入失败", (t) => {
  const dir = setupTask(fixture(t)),
    log = path.join(dir, "build.log"),
    task = taskFromJson(readJson(path.join(dir, "task.json")));
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: [task.target.file_path],
  });
  writeText(
    log,
    `WARN File: ${task.target.file_path}:1\nGeneratePackRes: widget_1-2x2.png invalid`,
  );
  const failed = {
    name: "build",
    status: "FAIL" as const,
    duration_seconds: 1,
    output_file: log,
  };
  writeJson(path.join(dir, "build-evidence.json"), {
    engine: "devecocli",
    runId: "a",
    status: "BLOCKED",
    classification: "BASELINE_BUILD_FAILURE",
    baseline: { status: "FAIL", runId: "a" },
  });
  assert.equal(buildFailureReport(dir, task, failed, 1).repairable, false);
  writeJson(path.join(dir, "build-evidence.json"), {
    engine: "devecocli",
    runId: "b",
    status: "FAIL",
    classification: "INTRODUCED_BUILD_FAILURE",
    baseline: { status: "PASS", runId: "b" },
  });
  assert.equal(buildFailureReport(dir, task, failed, 1).repairable, true);
  const newErrors = [{filePath: task.target.file_path, line: 24, message: "Structural typing is not supported"}];
  writeJson(path.join(dir, "build-evidence.json"), {
    engine: "devecocli", runId: "mixed", status: "FAIL", classification: "ADDITIONAL_BUILD_ERRORS",
    baseline: {status: "FAIL", runId: "mixed"}, introducedErrors: newErrors,
  });
  const mixed = buildFailureReport(dir, task, failed, 1);
  assert.equal(mixed.repairable, true);
  assert.deepEqual(mixed.issues, newErrors);
  writeJson(path.join(dir, "build-evidence.json"), {
    engine: "devecocli", runId: "candidate", status: "FAIL", classification: "NEW_SOURCE_BUILD_ERRORS",
    introducedErrors: newErrors,
  });
  assert.equal(buildFailureReport(dir, task, failed, 1).repairable, false);
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: [task.target.file_path], newProductionFiles: [task.target.file_path],
  });
  const newSource = buildFailureReport(dir, task, failed, 1);
  assert.equal(newSource.repairable, true);
  assert.deepEqual(newSource.issues, newErrors);
  writeJson(path.join(dir, "build-evidence.json"), {
    engine: "devecocli",
    runId: "b",
    status: "FAIL",
    classification: "INTRODUCED_BUILD_FAILURE",
    baseline: { status: "PASS", runId: "old" },
  });
  assert.equal(buildFailureReport(dir, task, failed, 1).repairable, false);
});

test("测试超时优先显示本轮结构化原因，不用日志里的 TLS 或 GATE_BLOCKED 掩盖", async (t) => {
  const dir = setupTask(fixture(t)), config = goodConfig();
  const reason = "测试阶段 awaiting-test-result 超过 300 秒，未收到下一阶段完成证据";
  config.gates!.test = spec(`require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, "test-results.json"))},JSON.stringify({status:'BLOCKED',jobs:[{status:'BLOCKED',reason:${JSON.stringify(reason)}}]}));console.log('tls:0.000\\nTEST_GATE_BLOCKED: timeout');process.exit(3);`, { blockedOutputRegex: "TLS|GATE_BLOCKED" });
  const result = await executePipeline(dir, config);
  const step = result.steps.find((s: Json) => s.name === "test");
  assert.equal(step.status, "BLOCKED");
  assert.equal(step.reason, reason);
});

test("既有构建失败记 BLOCKED 并保存基线归因，不进入修复 Loop", async (t) => {
  const dir = setupTask(fixture(t)),
    config = goodConfig();
  config.gates!.build = spec(
    `require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, "build-evidence.json"))},JSON.stringify({engine:'devecocli',status:'BLOCKED',classification:'BASELINE_BUILD_FAILURE',reason:'baseline failed'}));console.error('BUILD_GATE_BLOCKED: baseline failed');process.exit(3);`,
    { blockedOutputRegex: "GATE_BLOCKED" },
  );
  config.repairAgent = spec("throw Error('must not run repair');");
  const result = await executePipeline(dir, config);
  assert.equal(result.verdict, "BLOCKED");
  assert.equal(result.repairAttempts, 0);
  assert.equal(
    readJson(path.join(dir, "failure-report.json")).classification,
    "BASELINE_BUILD_FAILURE",
  );
  assert.equal(
    readJson(path.join(dir, "failure-report.json")).repairable,
    false,
  );
});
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
for (const scenario of ["pass", "uncertain", "build-failure", "linter-failure"] as const) {
  test(`评审与构建、Linter 重叠并以最终门禁及评审结果定稿：${scenario}`, async (t) => {
    const dir = setupTask(fixture(t)), config = goodConfig();
    const marker = JSON.stringify(path.join(dir, "early-review-started"));
    config.overlapReview = true;
    config.maxRepairAttempts = 0;
    const waitForReview = (exitCode: number) => spec(`const fs=require('node:fs');let polls=0;const timer=setInterval(()=>{
      if(fs.existsSync(${marker})){clearInterval(timer);process.exit(${exitCode});}
      if(++polls===200){clearInterval(timer);process.exit(42);}
    },20);`);
    config.gates!.build = waitForReview(scenario === "build-failure" ? 1 : 0);
    config.gates!.linter = waitForReview(scenario === "linter-failure" ? 1 : 0);
    config.reviewAgent = spec(`const fs=require('node:fs');
      const gates=JSON.parse(fs.readFileSync('gates.json','utf8'));
      if(gates.pending){
        if(!gates.pending.includes('build')||!gates.pending.includes('linter')||fs.existsSync('test-results.json'))process.exit(2);
        fs.writeFileSync(${marker},'started');
      }
      const verdict=gates.pending&&${scenario === "uncertain"}?'UNCERTAIN':'PASS';
      console.log(JSON.stringify({verdict,issues:[],summary:gates.pending?'early':'full'}));`);
    const result = await executePipeline(dir, config);
    assert(fs.existsSync(JSON.parse(marker)));
    const latest = result.attempts.at(-1).steps.at(-1);
    if (scenario.endsWith("-failure")) {
      assert.equal(result.verdict, "FAIL");
      assert.equal(latest.status, "SKIPPED");
      assert(!fs.existsSync(path.join(dir, "review.json")));
    } else {
      assert.equal(result.verdict, "PASS");
      assert.equal(latest.name, "review-agent");
      assert.equal(readJson(path.join(dir, "review.json")).summary, scenario === "uncertain" ? "full" : "early");
    }
    const finalGates = readJson(path.join(dir, "gates.json"));
    assert.equal(finalGates.pending, undefined);
    const gateName = scenario === "linter-failure" ? "linter" : "build";
    assert.equal(finalGates.gates.find((gate: Json) => gate.name === gateName).status, scenario.endsWith("-failure") ? "FAIL" : "PASS");
  });
}
for (const localized of [true, false]) {
  test(`并行评审的失败需有具体改动证据才可提前返修（定位=${localized}）`, async t => {
    const dir = setupTask(fixture(t)), config = goodConfig();
    const current = taskFromJson(readJson(path.join(dir, "task.json")));
    const marker = JSON.stringify(path.join(dir, "early-review-finished"));
    writeJson(path.join(dir, "refactor-changes.json"), { changedProductionFiles: [current.target.file_path] });
    config.overlapReview = true;
    config.maxRepairAttempts = 0;
    config.gates!.build = spec(`const fs=require('node:fs');let polls=0;
      const check=setInterval(()=>{
        if(fs.existsSync(${marker})){clearInterval(check);setTimeout(()=>process.exit(0),350);}
        if(++polls===200)process.exit(42);
      },20);`);
    config.reviewAgent = spec(`const fs=require('node:fs');
      const {pending}=JSON.parse(fs.readFileSync('gates.json','utf8'));
      const issues=${JSON.stringify([{ severity: "blocking", category: "semantic", filePath: current.target.file_path,
        line: localized ? 2 : undefined, reason: "Changes the return value", requiredFix: "Restore the original value" }])};
      console.log(JSON.stringify({verdict:pending?'FAIL':'PASS',issues:pending?issues:[],summary:pending?'early':'full'}));
      if(pending)fs.writeFileSync(${marker},'done');`);
    const outcome = await executePipeline(dir, config);
    assert.equal(outcome.verdict, localized ? "FAIL" : "PASS");
    assert.equal(outcome.steps.find((step: Json) => step.name === "build").status, "PASS");
    assert.equal(outcome.steps.find((step: Json) => step.name === "test").status, localized ? "SKIPPED" : "PASS");
    assert.equal(readJson(path.join(dir, "review.json")).summary, localized ? "early" : "full");
  });
}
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
  assert.equal(r.firstFailureStage, "review-agent");
  assert.equal(r.finalFailureStage, null);
  assert.equal(
    readJson(path.join(dir, "failure-report-1.json")).classification,
    "SEMANTIC_REVIEW_FAILURE",
  );
  assert(fs.existsSync(path.join(dir, "repair-prompt-1.md")));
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
test("修复 Agent 无有效改动可继续下一轮，而非第一轮失败立即退出", async (t) => {
  const dir = setupTask(fixture(t)),
    c = goodConfig();
  c.gates!.smell = spec("process.exit(1)");
  c.repairAgent = spec(
    'console.log("未产生允许的生产代码修改"); process.exit(5)',
  );
  const r = await executePipeline(dir, c);
  assert.equal(r.repairAttempts, 3);
  assert.equal(r.verdict, "FAIL");
  assert.equal(
    readJson(path.join(dir, "failure-report-2.json")).classification,
    "NO_ALLOWED_PRODUCTION_CHANGE",
  );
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

test("残留克隆返修附上当前成对源码，保持字面量并拒绝越界和测试片段", t => {
  const base = fixture(t), root = path.join(base, "app"), dir = setupTask(root);
  const left = path.join(root, "entry/src/main/ets/Left.ets"), right = path.join(root, "entry/src/main/ets/Right.ets"),
    outside = path.join(base, "Outside.ets"), testFile = path.join(root, "entry/src/test/Hidden.ets");
  const current = task(root, "code-clone", "entry/src/main/ets/Left.ets", null);
  current.rule = "@extrulesproject/code-clone-fragment-check";
  writeText(left, "// skip\nconst text = '原报告片段';\nthis.applyLeft();\n");
  writeText(right, "// skip\nconst text = 'right';\nthis.applyRight();\n");
  writeText(outside, "// external-source-marker\n");
  writeText(testFile, "// test-source-marker\n");
  writeJson(path.join(dir, "smell-after.json"), [right, outside, testFile].map(file => ({
    filePath: left, rule: current.rule, line: 2,
    message: `Code Clone Type-2 (different classes): Left.ets:2-3 is similar to ${file}:2-3. (100 tokens, 2 lines)`,
  })));
  const failure = buildFailureReport(dir, current, { name: "smell", status: "FAIL", duration_seconds: 0 }, 1);
  assert.equal(failure.cloneEvidence.length, 1);
  assert.equal(failure.cloneEvidence[0].contexts.length, 2);
  const prompt = buildRepairPrompt(current, {}, failure, 1);
  assert.match(prompt, /本轮残留克隆的当前源码/);
  assert.match(prompt, /const text = '原报告片段'/);
  assert.match(prompt, /this\.applyRight\(\)/);
  assert.doesNotMatch(prompt, /external-source-marker|test-source-marker/);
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
