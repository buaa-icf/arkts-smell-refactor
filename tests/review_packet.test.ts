import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPatch } from "diff";
import { DEFAULT_LIMITS, PACKET_VERSION, prepareReviewPrompt } from "../src/review_packet.js";
import { buildReviewPrompt } from "../src/prompts.js";
import { readJson, readText, writeJson, writeText } from "../src/utils.js";
import { fixture, task } from "./helpers.js";
function taskDir(root: string, options: { gates?: unknown; files?: string[] } = {}): string {
  const dir = path.join(root, "task"),
    files = options.files ?? ["entry/src/main/ets/Page.ets"];
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: files,
    changedProductionResources: [],
  });
  writeJson(path.join(dir, "review-risk.json"), { riskLevel: "medium", risks: [] });
  writeJson(path.join(dir, "review-context.json"), { productionDependencies: [] });
  writeJson(
    path.join(dir, "gates.json"),
    options.gates ?? {
      attempt: 1,
      validationPolicy: { linterMode: "required" },
      gates: [
        { name: "smell", status: "PASS", exit_code: 0 },
        { name: "build", status: "PASS", exit_code: 0 },
        { name: "test", status: "PASS", exit_code: 0 },
      ],
    },
  );
  writeText(path.join(dir, "review-diff.patch"), "--- a\n+++ b\n+changed\n");
  for (const file of files) {
    writeText(path.join(dir, "baseline-production", file), "export class Page {\n  work() { return 1; }\n}\n");
    writeText(path.join(dir, "current-production", file), "export class Page {\n  work() { return 2; }\n}\n");
  }
  writeText(path.join(dir, "review-prompt.md"), "你是独立的评审 Agent。");
  return dir;
}
test("集中材料内联完整源码、diff 与门禁摘要并记录版本", (t) => {
  const root = fixture(t),
    dir = taskDir(root),
    destination = prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"));
  assert.equal(path.basename(destination), "review-agent-prompt.md");
  const manifest = readJson(path.join(dir, "review-packet.json"));
  assert.equal(manifest.packetVersion, PACKET_VERSION);
  assert.equal(manifest.gateAttempt, 1);
  assert.equal(manifest.diff.inline, true);
  const changed = manifest.changedFiles[0];
  assert.equal(changed.file, "entry/src/main/ets/Page.ets");
  assert.equal(changed.before.inline, true);
  assert.equal(changed.after.inline, true);
  assert.equal(changed.before.lines, 3);
  assert.equal(changed.byteIdentical, false);
  assert.deepEqual(changed.textComparison, { identicalPrefixLines: 1, identicalSuffixLines: 1 });
  assert.match(String(changed.after.sha256), /^[0-9a-f]{64}$/);
  const prompt = readText(destination);
  assert.match(prompt, /你是独立的评审 Agent。/);
  assert.match(prompt, /## 本轮集中评审材料/);
  assert.match(prompt, /review-packet\.json（清单）/);
  assert.match(prompt, /2: +work\(\) \{ return 2; \}/, "源码带原文件行号");
  assert.match(prompt, /review-diff\.patch（完整）/);
  assert.match(buildReviewPrompt(task(root), {}), /只使用[^\n]*review-literals\.json/);
});

test("集中评审内联响应式参数风险，保持为证据并在修复后刷新", t => {
  const dir = taskDir(fixture(t)), file = "entry/src/main/ets/Page.ets";
  const before = "struct Page {\n @Local city: string = '';\n @Builder Body() { Text(this.city); }\n}";
  const after = "struct Page {\n @Local city: string = '';\n @Builder Value(value: string) { Text(value); }\n @Builder Body() { this.Value(this.city); }\n}";
  writeText(path.join(dir, "baseline-production", file), before);
  writeText(path.join(dir, "current-production", file), after);
  const prompt = prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"));
  assert.equal(readJson(path.join(dir, "reactive-extraction.json")).issues.length, 1);
  assert.match(readText(prompt), /reactive-extraction.json（完整）/);
  assert.match(readText(prompt), /不能仅凭命中判 FAIL/);
  writeText(path.join(dir, "current-production", file), before);
  prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"));
  assert.equal(readJson(path.join(dir, "reactive-extraction.json")).issues.length, 0);
  assert.doesNotMatch(readText(prompt), /reactive-extraction.json（完整）/);
});

test("评审内联小型依赖的完整内容，并保留大文件的精确读取路径", t => {
  const dir = taskDir(fixture(t));
  writeJson(path.join(dir, "review-context.json"), { productionDependencies: ["shared/Config.ts", "shared/Large.ts"] });
  writeText(path.join(dir, "review-context-production/shared/Config.ts"), "export const config = { enabled: true };");
  writeText(path.join(dir, "review-context-production/shared/Large.ts"), "x".repeat(6500));
  const prompt = prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"));
  const deps = readJson(path.join(dir, "review-packet.json")).dependencies;
  assert.deepEqual(deps.map((entry: { path: string; inline: boolean }) => [entry.path, entry.inline]), [
    ["review-context-production/shared/Config.ts", true], ["review-context-production/shared/Large.ts", false],
  ]);
  assert.match(readText(prompt), /1: export const config = \{ enabled: true \};/);
});

test("并行评审只在完整差异与单文件快照一致时折叠重复基线", t => {
  const root = fixture(t), file = "entry/src/main/ets/Page.ets";
  const dir = taskDir(root, { gates: { attempt: 0, gates: [{ name: "smell", status: "PASS" }], pending: ["build", "test"] } });
  const before = `class Page {\n${Array.from({ length: 40 }, (_, i) => `  field${i}: string = 'initial value';`).join("\n")}\n  run(): number { return 1; }\n}\n`;
  const after = before.replace("return 1", "return 2");
  const baseline = path.join(dir, "baseline-production", file);
  writeText(baseline, before);
  writeText(path.join(dir, "current-production", file), after);
  writeText(path.join(dir, "review-diff.patch"), createPatch(file, before, after, "baseline", "current"));
  const make = () => prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"));
  const prompt = readText(make());
  const manifest = readJson(path.join(dir, "review-packet.json"));
  assert.equal(manifest.changedFiles[0].before.sourceInDiff, true);
  assert.equal(manifest.changedFiles[0].before.inline, false);
  assert.equal(manifest.changedFiles[0].after.inline, true);
  assert.match(prompt, /^-.*return 1;/m);
  assert.equal(readText(baseline), before);
  writeText(path.join(dir, "review-diff.patch"), "corrupt patch\n");
  make();
  assert.equal(readJson(path.join(dir, "review-packet.json")).changedFiles[0].before.inline, true);
});

test("超出上限的源码与 diff 不截断内联，改为定向补读", (t) => {
  const root = fixture(t),
    dir = taskDir(root),
    destination = prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"), {
      source: 10,
      file: 40,
      diff: 4,
      json: DEFAULT_LIMITS.json,
    }),
    manifest = readJson(path.join(dir, "review-packet.json")),
    prompt = readText(destination);
  assert.equal(manifest.diff.inline, false);
  assert.match(String(manifest.diff.readHint), /未截断/);
  assert.equal(manifest.changedFiles[0].before.inline, false);
  assert.equal(manifest.changedFiles[0].after.inline, false);
  assert.match(String(manifest.changedFiles[0].before.readHint), /按精确路径读取/);
  assert.doesNotMatch(prompt, /work\(\) \{ return 2; \}/, "未内联时不能只附前半部分");
  assert.match(prompt, /inline=false 的必要证据须按精确路径批量补读/);
});
test("门禁缺少当前 attempt 时阻止生成材料", (t) => {
  const root = fixture(t),
    dir = taskDir(root, {
      gates: { validationPolicy: {}, gates: [{ name: "smell", status: "PASS" }] },
    });
  assert.throws(
    () => prepareReviewPrompt(dir, path.join(dir, "review-prompt.md")),
    /gates\.json lacks current attempt or gates/,
  );
});
test("变化的文件必须出现在至少一侧快照", (t) => {
  const root = fixture(t),
    dir = taskDir(root);
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: ["entry/src/main/ets/Missing.ets"],
    changedProductionResources: [],
  });
  assert.throws(
    () => prepareReviewPrompt(dir, path.join(dir, "review-prompt.md")),
    /missing from both snapshots/,
  );
});
test("越界证据路径被拒绝", (t) => {
  const root = fixture(t),
    dir = taskDir(root);
  writeJson(path.join(dir, "refactor-changes.json"), {
    changedProductionFiles: ["../outside.ets"],
    changedProductionResources: [],
  });
  assert.throws(
    () => prepareReviewPrompt(dir, path.join(dir, "review-prompt.md")),
    /Invalid review evidence path|escapes snapshot/,
  );
});
test("本轮跳过或未执行的门禁不内联残留明细", (t) => {
  const root = fixture(t),
    dir = taskDir(root, {
      gates: {
        attempt: 2,
        validationPolicy: { linterMode: "skip" },
        gates: [
          { name: "smell", status: "PASS" },
          { name: "linter", status: "SKIPPED" },
        ],
      },
    });
  writeJson(path.join(dir, "linter-after.json"), { status: "FAIL", residual: "STALE_LINTER_OUTPUT" });
  const destination = prepareReviewPrompt(dir, path.join(dir, "review-prompt.md")),
    manifest = readJson(path.join(dir, "review-packet.json")),
    entry = (manifest.evidence as Record<string, any>[]).find((item) => item.path === "linter-after.json");
  assert.ok(entry);
  assert.equal(entry!.inline, false);
  assert.match(String(entry!.readHint), /勿使用残留文件/);
  assert.doesNotMatch(readText(destination), /STALE_LINTER_OUTPUT/);
});
test("返修后重新生成材料反映当前源码", (t) => {
  const root = fixture(t),
    dir = taskDir(root),
    source = path.join(dir, "review-prompt.md");
  prepareReviewPrompt(dir, source);
  writeText(
    path.join(dir, "current-production/entry/src/main/ets/Page.ets"),
    "export class Page {\n  work() { return 3; }\n}\n",
  );
  const destination = prepareReviewPrompt(dir, source),
    text = readText(destination);
  assert.match(text, /return 3;/);
  assert.doesNotMatch(text, /return 2;/);
  assert.ok(fs.existsSync(path.join(dir, "review-packet.json")));
});

test("评审附真实短文案码点差异，等值转义修复后清除旧差异", (t) => {
  const dir = taskDir(fixture(t)), relative = "entry/src/main/ets/Page.ets", prompt = path.join(dir, "review-prompt.md");
  writeText(path.join(dir, "baseline-production", relative), "Text('鍑哄彂鍩庡競');");
  writeText(path.join(dir, "current-production", relative), "helper('鍑哄彂鍩庡兢');");
  const generated = prepareReviewPrompt(dir, prompt);
  let report = readJson(path.join(dir, "review-literals.json"));
  assert.equal(report.files[0].missingValueCount, 1);
  assert.match(readText(generated), /U\+7AF6/);
  assert.match(readText(generated), /U\+5162/);
  writeText(path.join(dir, "current-production", relative), 'helper("\\u9351\\u54c4\\u5f42\\u9369\\u5ea1\\u7af6");');
  prepareReviewPrompt(dir, prompt);
  report = readJson(path.join(dir, "review-literals.json"));
  assert.equal(report.files[0].missingValueCount, 0);
  assert.equal(report.files[0].newValueCount, 0);
  assert.doesNotMatch(readText(generated), /U\+5162/);
});

test("短文案报告超出附件限制时保存真实文件供定向读取", (t) => {
  const dir = taskDir(fixture(t)), relative = "entry/src/main/ets/Page.ets";
  writeText(path.join(dir, "baseline-production", relative), "Text('城市');");
  writeText(path.join(dir, "current-production", relative), "Text('城池');");
  prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"), { ...DEFAULT_LIMITS, json: 50 });
  const entry = readJson(path.join(dir, "review-packet.json")).evidence.find((e: any) => e.path === "review-literals.json");
  assert.equal(entry.inline, false);
  assert.equal(readJson(path.join(dir, entry.path)).files[0].missingValueCount, 1);
});
