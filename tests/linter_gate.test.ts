import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { linterGate, parseLinterIssues } from "../src/gate.js";
import { readJson, writeJson, writeText } from "../src/utils.js";
import { fixture } from "./helpers.js";

function project(t: TestContext, added = false) {
  const root = fixture(t), source = path.join(root, "my project");
  const file = "entry/Page.ets", report = path.join(root, "linter-after.json");
  writeText(path.join(root, "baseline-production", file), "old\nbefore\n");
  writeText(path.join(source, file), "old\nafter\n");
  if (added) writeText(path.join(source, "New.ets"), "new\n");
  writeJson(path.join(root, "refactor-changes.json"), {
    changedProductionFiles: added ? [file, "New.ets"] : [file],
  });
  const script = path.join(root, "lint.cjs");
  const win = process.platform === "win32";
  const tool = path.join(root, win ? "lint.cmd" : "lint");
  writeText(tool, win ? `@"${process.execPath}" "${script}" %*` :
    `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"`);
  if (!win) fs.chmodSync(tool, 0o755);
  const run = (code: number, output: string) => {
    writeText(script, `console.log(${JSON.stringify(output)}); process.exitCode = ${code}`);
    return linterGate(root, source, tool);
  };
  return { run, report, file, current: path.join(source, file) };
}

test("CodeLinter 按文件分组，保留 Windows 路径、ANSI 样式下的列号和行内路径", () => {
  const issues = parseLinterIssues(
    "\x1b[32mD:\\Some App\\module.json5(1)\x1b[0m\r\n41:27 suggestion icon @rule/icon\r\n" +
    "src/Page.ets(1)\n4:15 warn old\nother/File.ets(5,6) error missing", "fallback.ets");
  assert.deepEqual(issues.map(i => [i.filePath, i.line, i.column]), [
    ["D:\\Some App\\module.json5", 41, 27], ["src/Page.ets", 4, 15], ["other/File.ets", 5, 6],
  ]);
});

test("退出码 2/3 的旧行告警、同名文件和配置提示都不会触发返修", async t => {
  const { run, current, report } = project(t);
  const old = current + "(1)\n1:2 warn old @rule/builder\n";
  assert.equal(await run(2, old + "-Defects: 1; Errors: 0; Warns: 1; Suggestions: 0;"), 0);
  assert.equal(await run(3, old + "else/Page.ets(1)\n2:3 warn unrelated\n" +
    "module.json5(1)\n2:1 suggestion icon\n-Defects: 3; Errors: 0; Warns: 2; Suggestions: 1;"), 0);
  assert.deepEqual(readJson(report), []);
});

test("混合位掩码只保留修改行和新增文件的真实缺陷，跨调用去重", async t => {
  const { run, file, report } = project(t, true);
  assert.equal(await run(7, "entry\\Page.ets(2)\n1:1 warn old\n2:7 error changed @rule/error\n" +
    "New.ets(1)\n1:2 suggestion added\n-Defects: 3; Errors: 1; Warns: 1; Suggestions: 1;"), 1);
  const issues = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.deepEqual(issues.map((i: any) => [i.filePath, i.line, i.severity]),
    [[file, 2, "error"], ["New.ets", 1, "suggestion"]]);
});

test("保留旧版行内格式，工具崩溃、截断、位掩码不一致时阻塞并清除旧报告", async t => {
  const { run, report } = project(t);
  assert.equal(await run(1, "2:2 error inline"), 1);
  assert.equal(await run(1, "tool crashed"), 3);
  assert.equal(fs.existsSync(report), false);
  const summary = "-Defects: 1; Errors: 0; Warns: 1; Suggestions: 0;";
  assert.equal(await run(2, summary), 3);
  assert.equal(await run(4, "1:1 warn old\n" + summary), 3);
  assert.equal(await run(2, "Page.ets(2)\n1:1 warn old\n" + summary), 3);
  assert.equal(await run(0, "No defects found in your code."), 0);
});
