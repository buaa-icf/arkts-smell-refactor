import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  loadDatasetTasks,
  normalizeInput,
  relatedTargets,
} from "../src/dataset.js";
import { autoConfig, findHomecheck } from "../src/automatic.js";
import { executePipeline } from "../src/runner.js";
import {
  buildRefactorPrompt,
  buildRepairPrompt,
  buildReviewPrompt,
} from "../src/prompts.js";
import { readJson, writeJson, writeText } from "../src/utils.js";
import { fixture, makeProject, task } from "./helpers.js";
const record = {
  filePath: "demo/entry/src/main/ets/Page.ets",
  sourceProject: "demo",
  commitHash: "meta",
  messages: [
    {
      rule: "@extrulesproject/long-method-check",
      message: "Method 'work' is too long",
      line: 10,
      rangeEnd: 30,
    },
    {
      rule: "@extrulesproject/switch-statement-check",
      message: "Switch statement detected in method 'work'.",
      line: 12,
    },
  ],
};
test("HomeCheck 固定使用 npm 内置版本，不搜索工作区或旧环境变量", (t) => {
  const root = fixture(t),
    workspace = path.join(root, "workspace"),
    scanner = path.join(root, "二阶段/homecheck-extrule");
  for (const dir of [path.join(workspace, "homecheck-extrule"), scanner]) {
    writeText(path.join(dir, "node_modules/homecheck/lib/run.js"), "");
    writeText(path.join(dir, "extrulesproject-1.0.0.tgz"), "fixture");
  }
  const previous = process.env.ARKTS_REFACTOR_HOMECHECK;
  try {
    delete process.env.ARKTS_REFACTOR_HOMECHECK;
    const bundled = findHomecheck(workspace);
    assert(
      bundled?.includes(path.join("@arkts-refactor", "homecheck-runtime")),
    );
    process.env.ARKTS_REFACTOR_HOMECHECK = scanner;
    assert.equal(findHomecheck(workspace), bundled);
    process.env.ARKTS_REFACTOR_HOMECHECK = path.join(root, "missing");
    assert.equal(findHomecheck(workspace), bundled);
  } finally {
    if (previous === undefined) delete process.env.ARKTS_REFACTOR_HOMECHECK;
    else process.env.ARKTS_REFACTOR_HOMECHECK = previous;
  }
});
test("粘贴对象和数组保持标准数据格式", () => {
  assert.deepEqual(normalizeInput(record), [record]);
  assert.deepEqual(normalizeInput([record]), [record]);
  assert.deepEqual(normalizeInput({ workspaceRoot: "", samples: [record] }), [record]);
  assert.throws(() => normalizeInput({ filePath: "a", message: "flat" }));
  assert.throws(() => normalizeInput([null]));
});
test("每条 messages 独立任务、索引与行号保持", (t) => {
  const root = fixture(t),
    file = path.join(root, "input.json");
  writeJson(file, [record]);
  const tasks = loadDatasetTasks(file, root);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].task_id, "switch-statement-0002-work");
  assert.equal(tasks[0].target.range.end_line, 30);
  assert.equal(tasks[0].commit_hash, "meta");
  assert.equal(loadDatasetTasks(file, root, 2).length, 1);
  assert.throws(() => loadDatasetTasks(file, root, 9));
});
test("保留 God Class 与循环依赖 analysisContext", (t) => {
  const root = fixture(t),
    file = path.join(root, "input.json");
  writeJson(file, [
    {
      ...record,
      analysisContext: { baselineCycles: [["a", "b", "a"]] },
      messages: [{ rule: "formal/god-class", message: "God Class 'Service'" }],
    },
  ]);
  const current = loadDatasetTasks(file, root)[0];
  assert.equal(current.smell_type, "god-class");
  assert.equal(current.target.symbol, "Service");
  assert.deepEqual(current.raw.analysisContext.baselineCycles, [
    ["a", "b", "a"],
  ]);
});
test("数据集类型只作元信息并保持严格值", (t) => {
  const root = fixture(t),
    file = path.join(root, "instrument-test/input.json");
  writeJson(file, [record]);
  assert.equal(loadDatasetTasks(file, root)[0].raw.testKind, "instrument-test");
  writeJson(file, [{ ...record, testKind: "bad" }]);
  assert.throws(() => loadDatasetTasks(file, root));
});
test("克隆消息解析绝对路径和所属方法", () => {
  const targets = relatedTargets(
    "similar to D:\\demo\\Other.ets > Other.build():128-148. (100 tokens)",
  );
  assert.equal(targets[0].filePath, "D:/demo/Other.ets");
  assert.equal(targets[0].range.endLine, 148);
});
test("自动命令使用 Node 而非 Python，保留并行验证和返修配置", (t) => {
  const root = fixture(t),
    p = makeProject(root),
    current = readJson(path.join(p.taskDir, "task.json"));
  writeText(path.join(p.source, "hvigor/hvigor-config.json5"), "{}");
  const config = autoConfig(
    current as any,
    p.taskDir,
    {
      deveco: "deveco",
      hvigorw: "hvigorw",
      ohpm: "ohpm",
      homecheck: "homecheck",
      codelinter: "codelinter",
    },
    {},
    { enabled: true },
  );
  assert.equal(config.maxRepairAttempts, 3);
  assert.equal(config.taskTimeoutSeconds, 1200);
  assert.equal(
    (config.refactorAgent!.command as string[])[0],
    process.execPath,
  );
  assert(!JSON.stringify(config).includes("python"));
  assert(config.gates!.test.command!.includes("test"));
  assert(config.gates!.test.command!.includes("--deveco"));
  assert(!config.gates!.test.command!.includes("--hvigorw"));
  assert(config.gates!.build.command!.includes("--deveco"));
  assert(!config.gates!.build.command!.includes("--hvigorw"));
  assert(config.gates!.linter.command!.includes("--deveco"));
  assert(!config.gates!.linter.command!.includes("--codelinter"));

  assert.equal(
    (config.reviewAgent!.command as string[])[0],
    process.execPath,
  );
  assert(config.reviewAgent!.command!.includes("review"));
  assert(!JSON.stringify(config).includes("--dangerously-skip-permissions"));
});
test("build 只依赖 DevEco Code，不因 hvigorw/ohpm 未在 PATH 而被禁用", (t) => {
  const p = makeProject(fixture(t));
  writeText(path.join(p.source, "hvigor/hvigor-config.json5"), "{}");
  const config = autoConfig(
    readJson(path.join(p.taskDir, "task.json")) as any,
    p.taskDir,
    { deveco: "deveco", hvigorw: null, ohpm: null },
  );
  assert(config.gates!.build.command!.includes("--deveco"));
  assert(config.gates!.test.command!.includes("--deveco"));
});
test("DevEco Code 未确认产品协议是环境阻塞，不进入代码修复", async (t) => {
  const root = fixture(t),
    p = makeProject(root);
  writeText(path.join(p.source, "hvigor/hvigor-config.json5"), "{}");
  const config = autoConfig(
    readJson(path.join(p.taskDir, "task.json")) as any,
    p.taskDir,
    { deveco: "deveco" },
  );
  const message =
    "Review the product agreements in DevEco Code or run `deveco auth consent` on the server before continuing.";
  for (const agent of [
    config.refactorAgent,
    config.repairAgent,
    config.reviewAgent,
  ])
    assert(new RegExp(agent!.blockedOutputRegex!, "i").test(message));
  config.refactorAgent!.command = [
    process.execPath,
    "-e",
    `console.log(JSON.stringify({type:'error',error:{name:'UnknownError',data:{message:${JSON.stringify(message)}}}}));process.exit(1)`,
  ];
  const result = await executePipeline(p.taskDir, config);
  assert.equal(result.verdict, "BLOCKED");
  assert.equal(result.repairAttempts, 0);
  assert.equal(result.steps[0].status, "BLOCKED");
  assert(result.steps.slice(1).every((step: any) => step.status === "SKIPPED"));
});

test("本机模型不存在记为 BLOCKED，默认命令不注入模型或 provider 黑名单", async (t) => {
  const p = makeProject(fixture(t));
  writeText(path.join(p.source, "hvigor/hvigor-config.json5"), "{}");
  const config = autoConfig(readJson(path.join(p.taskDir, "task.json")) as any, p.taskDir, { deveco: "deveco" });
  for (const agent of [config.refactorAgent, config.repairAgent, config.reviewAgent, config.reviewFormatAgent]) {
    assert(!(agent!.command as string[]).includes("--model"));
    assert(new RegExp(agent!.blockedOutputRegex!, "i").test("Model not found: provider/missing"));
  }
  assert.deepEqual(config.agentPolicy!.disabledProviders, []);
  assert.equal(config.agentPolicy!.refactor.modelSource, "deveco-local-config");
  config.refactorAgent!.command = [process.execPath, "-e", "console.log(JSON.stringify({type:'error',error:{name:'UnknownError',data:{message:'Model not found: provider/missing'}}}));process.exit(1)"];
  const result = await executePipeline(p.taskDir, config);
  assert.equal(result.verdict, "BLOCKED");
  assert.equal(result.repairAttempts, 0);
});

test("TLS/SSL 计时和普通文本不是错误，明确的握手/证书错误仍阻塞", (t) => {
  const p = makeProject(fixture(t));
  writeText(path.join(p.source, "hvigor/hvigor-config.json5"), "{}");
  const config = autoConfig(readJson(path.join(p.taskDir, "task.json")) as any, p.taskDir, { deveco: "deveco" });
  const re = new RegExp(config.gates!.test.blockedOutputRegex!, "i");
  for (const text of ["NETSTACK INFO dns:0.000, connect:0.000, tls:0.000, total:0.000", "TLS 1.3 enabled", "SSL configuration loaded"])
    assert.equal(re.test(text), false, text);
  for (const text of ["TLS handshake failed", "SSL certificate verify failed", "SSL error", "TLS environment unavailable", "TLS: error", "SSLError", "ERR_TLS_CERT_ALTNAME_INVALID", "CERTIFICATE_VERIFY_FAILED"])
    assert.equal(re.test(text), true, text);
});
test("首轮和返修保留验证限制、类型和键语义保护", (t) => {
  const root = fixture(t),
    current = task(root, "long-method");
  for (const prompt of [
    buildRefactorPrompt(current, {}),
    buildRepairPrompt(current, {}, { stage: "linter" }, 1),
  ]) {
    for (const fragment of [
      "`build_project` 或 `arkts_check`",
      "两者每轮合计最多 2 次",
      "第一次通过即停止内部验证",
      "devecocli build",
      "devecocli check arkts",
      "平台会执行 HomeCheck、构建、公共契约、测试",
      "包括原来未提供的情况",
      "擅自新增 index-only key",
      "已有私有方法的前导下划线",
      "不反复猜测空白行数量",
      "不调用 skill（含内置 HarmonyOS 技能）",
      "不得到原仓库、历史 runs 或快照中搜索或复制实现",
    ])
      assert(prompt.includes(fragment), fragment);
  }
});
test("返修定向读取新增文件，允许必要上下文", (t) => {
  const current = task(fixture(t));
  const prompt = buildRepairPrompt(
    current,
    {},
    {
      stage: "smell",
      changedProductionFiles: ["entry/src/main/ets/NewHelper.ets"],
      issues: [
        {
          filePath: "entry/src/main/ets/NewHelper.ets",
          line: 9,
          reason: "remaining",
        },
      ],
    },
    1,
  );
  assert(prompt.includes("NewHelper.ets"));
  assert(prompt.includes("原画像行号可能已漂移"));
  assert(prompt.includes("定向查找并读取直接相关生产文件"));
});
test("Review 只读、完整依赖及 Linter skip 约定", (t) => {
  const current = task(fixture(t)),
    initial = buildRefactorPrompt(current, {}, "skip"),
    review = buildReviewPrompt(current, {});
  assert(initial.includes("本轮 Linter 已明确跳过"));
  assert(review.includes("传递生产依赖"));
  assert(review.includes("禁止读取或搜索原项目目录"));
  assert(review.includes("UNCERTAIN"));
  assert(review.includes("validationPolicy.linterMode=skip"));
});

test("跳过附加 Linter 时仍保留内部编译检查和平台测试", (t) => {
  const current = task(fixture(t));
  for (const prompt of [
    buildRefactorPrompt(current, {}, "skip"),
    buildRepairPrompt(current, {}, { stage: "build" }, 1, "skip"),
  ]) {
    assert(prompt.includes("本轮 Linter 已明确跳过，不参与验收或返修"));
    assert(prompt.includes("内部构建和 ArkTS 类型/语法检查仍可执行"));
    assert(prompt.includes("两者每轮合计最多 2 次"));
    assert(!prompt.includes("Agent 完成编辑和源码差异自查后立即交回"));
  }
});
