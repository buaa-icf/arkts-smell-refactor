import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_LIMITS, PACKET_VERSION, prepareReviewPrompt } from "../src/review_packet.js";
import { buildReviewPrompt } from "../src/prompts.js";
import { prepareReviewMaterials } from "../src/workspace.js";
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

test("评审收集变更前后和传递依赖的资源，保留模块、限定词和循环别名", t => {
  const root = fixture(t), source = path.join(root, "app"), file = "feature/src/main/ets/Page.ets";
  const dir = taskDir(root, { files: [file] });
  writeText(path.join(dir, "baseline-production", file), "Text($r('app.string.old'))");
  writeText(path.join(source, file), [
    "import { helper } from './Helper';",
    'Text($r( /* desc */ "app.string.caption", count))',
    "Color($r('app.color.accent'))",
    "const sample = \"$r('app.string.ignored')\"; // $r('app.string.ignored')",
    "const computed = $r('app.string.' + variable);",
    "const sys = $r('sys.float.external');",
  ].join("\n"));
  writeText(path.join(source, "feature/src/main/ets/Helper.ets"), "export { helper } from './Nested';");
  writeText(path.join(source, "feature/src/main/ets/Nested.ets"), "export const helper = $r('app.float.spacing');");
  writeText(path.join(source, "AppScope/resources/base/element/definitions.json5"),
    "{string:[{name:'old',value:'before'},{name:'caption',value:'hello'},{name:'ignored',value:'PRIVATE'}],float:[{name:'spacing',value:'1vp'}]}");
  const colors = "feature/src/main/resources/dark/element/theme.json";
  writeJson(path.join(source, colors), { color: [{ name: "accent", value: "$color:alias" }, { name: "alias", value: "$color:accent" }] });
  writeJson(path.join(source, "lib/src/main/resources/base/element/other.json"), { color: [{name:"accent",value:"#01ABEF"}] });
  for (const folder of ["src/ohosTest/resources", "src/test/resources", "oh_modules/foo/src/main/resources"])
    writeJson(path.join(source, folder, "base/element/other.json"), { color: [{name:"accent",value:"PRIVATE"}] });
  prepareReviewMaterials(dir, source, [file]);
  const report = readJson(path.join(dir, "review-resources.json"));
  assert.deepEqual(report.references.filter((r: any) => !r.key).map((r: any) => r.line), [5]);
  assert.deepEqual(report.system, ["sys.float.external"]);
  assert.deepEqual(report.unresolved, []);
  assert.equal(report.references.at(-1).side, "dependency");
  assert.equal(report.definitions.filter((d: any) => d.key === "app.color.accent").length, 2);
  assert.equal(report.definitions.find((d: any) => d.key === "app.color.alias").qualifier, "dark");
  const prompt = readText(prepareReviewPrompt(dir, path.join(dir, "review-prompt.md")));
  for (const value of ["#01ABEF", "before", "hello", "1vp", colors]) assert.ok(prompt.includes(value));
  assert.doesNotMatch(prompt, /PRIVATE/);
  writeText(path.join(source, file), "Text('done')");
  prepareReviewMaterials(dir, source, [file]);
  assert.deepEqual(readJson(path.join(dir, "review-resources.json")).definitions.map((d: any) => d.key), ["app.string.old"]);
});

test("评审区分已修改资源的前后定义，二进制仅提供摘要，越界名称不读取文件", t => {
  const root = fixture(t), source = path.join(root, "app"), file = "entry/src/main/ets/Page.ets";
  const dir = taskDir(root), res = "entry/src/main/resources/", element = res + "base/element/fonts.json";
  writeText(path.join(source, file), [
    "$r('app.float.size'); $r('app.media.logo'); $rawfile('icons/icon.bin')",
    "$rawfile('../../secret'); $r('app.string.absent')",
  ].join("\n"));
  for (const [folder, value] of [[source, "12fp"], [path.join(dir, "baseline-production"), "24fp"]])
    writeJson(path.join(folder, element), { float: [{ name: "size", value }] });
  writeText(path.join(source, res, "base/element/broken.json"), "{");
  for (const name of ["base/media/logo.png", "rawfile/icons/icon.bin"])
    writeText(path.join(source, res, name), "binary-secret");
  prepareReviewMaterials(dir, source, [file], [element]);
  const report = readJson(path.join(dir, "review-resources.json"));
  assert.deepEqual(report.definitions.filter((d: any) => d.entry).map((d: any) => [d.side, d.entry.value]),
    [["baseline", "24fp"], ["current", "12fp"]]);
  assert.equal(report.definitions.filter((d: any) => d.sha256?.length === 64).length, 2);
  assert.doesNotMatch(JSON.stringify(report), /binary-secret/);
  assert.deepEqual(report.unresolved, ["rawfile:../../secret", "app.string.absent"]);
  assert.deepEqual(report.incomplete, [res + "base/element/broken.json"]);
  prepareReviewPrompt(dir, path.join(dir, "review-prompt.md"), { ...DEFAULT_LIMITS, json: 80 });
  const ev = readJson(path.join(dir, "review-packet.json")).evidence.find((e: any) => e.path === "review-resources.json");
  assert.equal(ev.inline, false);
});
