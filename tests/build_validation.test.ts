import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {
  moduleBuildPlan,
  addedCompilerErrors,
  compilerErrorsInNewFiles,
  restoreBuildBaseline,
} from "../src/build_validation.js";
import { fixture, makeProject } from "./helpers.js";
import { readText, writeJson, writeText } from "../src/utils.js";
import { freshCopy } from "../src/workspace.js";

test("基线构建也失败时只归因补丁新增的有位置编译错误", (t) => {
  const root = fixture(t),
    before = path.join(root, "before"),
    after = path.join(root, "after");
  for (const file of ["AddVisitorPage.ets", "EditVisitorPage.ets"])
    writeText(path.join(before, file), "old();");
  writeText(path.join(after, "AddVisitorPage.ets"), "\nold();");
  writeText(path.join(after, "EditVisitorPage.ets"), "newCall();");
  const diag = (dir: string, file: string, line: number) =>
    "1 ERROR: 10605030 ArkTS Compiler Error\nError Message: Structural typing is not supported At File: " +
    path.join(dir, file) +
    ":" +
    line +
    ":29";
  const baseline = diag(before, "AddVisitorPage.ets", 1);
  const current = [
    diag(after, "AddVisitorPage.ets", 2),
    diag(after, "EditVisitorPage.ets", 1),
    diag(after, "EditVisitorPage.ets", 1),
  ].join("\n");
  const changes = ["AddVisitorPage.ets", "EditVisitorPage.ets"];
  assert.deepEqual(
    addedCompilerErrors(baseline, current, before, after, changes).map(
      (e) => e.filePath,
    ),
    ["EditVisitorPage.ets"],
  );
  assert.deepEqual(
    addedCompilerErrors("tool unavailable", current, before, after, changes),
    [],
  );
  assert.deepEqual(addedCompilerErrors(baseline, current.replaceAll("ERROR:", "WARN:"), before, after, changes), []);
});

test("只凭候选新增源码里的定位编译诊断进入定向修复", t => {
  const root = fixture(t), workspace = path.join(root, "workspace"), taskDir = path.join(root, "task");
  const fresh = "feature/src/main/ets/Shared.ets", edited = "feature/src/main/ets/Existing.ets";
  for (const file of [fresh, edited]) writeText(path.join(workspace, file), "useResource();");
  writeText(path.join(taskDir, "baseline-production", edited), "oldResource();");
  const diag = (file: string, prefix = "ERROR") =>
    `${prefix}: 10605030 ArkTS Compiler Error\nError Message: Unknown resource name. At File: ${path.join(workspace, file)}:1:3`;
  const output = [diag(fresh), diag(edited), diag(fresh, "WARN")].join("\n");
  const manifest = { changedProductionFiles: [fresh, edited], newProductionFiles: [fresh, edited] };
  assert.deepEqual(compilerErrorsInNewFiles(output, workspace, taskDir, manifest),
    [{ filePath: fresh, line: 1, column: 3, message: "Unknown resource name." }]);
  assert.deepEqual(compilerErrorsInNewFiles(diag(edited), workspace, taskDir, manifest), []);
  assert.deepEqual(compilerErrorsInNewFiles(output, workspace, taskDir, { ...manifest, newProductionFiles: [] }), []);
});

test("构建显式选择全部 HAP 和本次变更库模块，不误切到 assembleApp", (t) => {
  const p = makeProject(fixture(t));
  writeJson(path.join(p.source, "build-profile.json5"), {
    app: { products: [{ name: "default" }] },
    modules: [
      { name: "phone", srcPath: "products/phone" },
      { name: "tablet", srcPath: "products/tablet" },
      { name: "hotel", srcPath: "features/hotel" },
      { name: "unused", srcPath: "commons/unused" },
    ],
  });
  for (const [dir, type] of [
    ["products/phone", "entry"],
    ["products/tablet", "entry"],
    ["features/hotel", "shared"],
    ["commons/unused", "har"],
  ])
    writeJson(path.join(p.source, dir, "src/main/module.json5"), {
      module: { type },
    });
  const plan = moduleBuildPlan(p.source, [
    "features/hotel/src/main/ets/VM.ets",
  ]);
  assert.deepEqual(plan.modules, [
    "phone@default",
    "tablet@default",
    "hotel@default",
  ]);
  assert(plan.args.includes("--modules"));
  assert.equal(plan.scope, "module-artifacts-not-app");
  assert.deepEqual(moduleBuildPlan(p.source, [], true).modules, plan.modules);
});

test("模块 target 按所选 product 匹配；纯库工程仍构建模块产物", (t) => {
  const p = makeProject(fixture(t));
  writeJson(path.join(p.source, "build-profile.json5"), {
    app: { products: [{ name: "custom" }] },
    modules: [
      {
        name: "lib",
        srcPath: "feature",
        targets: [
          { name: "phone", applyToProducts: ["custom"] },
          { name: "other", applyToProducts: ["other"] },
        ],
      },
    ],
  });
  writeJson(path.join(p.source, "feature/src/main/module.json5"), {
    module: { type: "har" },
  });
  assert.deepEqual(moduleBuildPlan(p.source).args, [
    "build",
    "--product",
    "custom",
    "--modules",
    "lib@phone",
  ]);
  assert.deepEqual(moduleBuildPlan(p.source, [], true).modules, ["lib@phone"]);
});

test("构建范围无法确定时阻塞，不猜 product、类型或越界模块", (t) => {
  const p = makeProject(fixture(t));
  assert.throws(() => moduleBuildPlan(p.source), /无法确定模块/);
  writeJson(path.join(p.source, "build-profile.json5"), {
    app: { products: [{ name: "a" }, { name: "b" }] },
    modules: [{ name: "lib", srcPath: "feature" }],
  });
  assert.throws(() => moduleBuildPlan(p.source), /多个 product/);
  writeJson(path.join(p.source, "build-profile.json5"), {
    modules: [{ name: "external", srcPath: "../external" }],
  });
  assert.throws(() => moduleBuildPlan(p.source), /超出/);
});

test("构建基线只在独立副本回放本任务原始代码/资源并去掉新增文件，保留其他修改", (t) => {
  const p = makeProject(fixture(t)),
    dest = path.join(p.taskDir, "baseline-copy"),
    file = "feature/src/main/ets/Page.ets",
    resource = "feature/src/main/resources/base/element/string.json",
    added = "feature/src/main/ets/Added.ets";
  writeText(p.target, "refactored");
  writeText(path.join(p.source, resource), "new resource");
  writeText(path.join(p.source, added), "new source");
  writeText(path.join(p.source, "unrelated.txt"), "pre-existing dirty edit");
  writeText(
    path.join(p.taskDir, "baseline-production", file),
    "original dirty source, not Git HEAD",
  );
  writeText(
    path.join(p.taskDir, "baseline-production", resource),
    "original resource",
  );
  writeJson(path.join(p.taskDir, "refactor-changes.json"), {
    changedProductionFiles: [file, added],
    changedProductionResources: [resource],
    newProductionFiles: [added],
  });
  freshCopy(p.source, dest, false);
  const replay = restoreBuildBaseline(p.taskDir, p.source, dest);
  assert.equal(
    readText(path.join(dest, file)).trim(),
    "original dirty source, not Git HEAD",
  );
  assert.equal(readText(path.join(dest, resource)).trim(), "original resource");
  assert(!fs.existsSync(path.join(dest, added)));
  assert.equal(
    readText(path.join(dest, "unrelated.txt")).trim(),
    "pre-existing dirty edit",
  );
  assert.equal(readText(p.target).trim(), "refactored");
  assert(fs.existsSync(path.join(p.source, added)));
  assert.equal(replay.restored.length, 2);
});

test("基线快照缺失或路径越界不能补猜，更不能删除真实源文件", (t) => {
  const p = makeProject(fixture(t)),
    dest = path.join(p.taskDir, "baseline-copy");
  freshCopy(p.source, dest, false);
  assert.throws(
    () => restoreBuildBaseline(p.taskDir, p.source, dest),
    /缺少本任务/,
  );
  writeJson(path.join(p.taskDir, "refactor-changes.json"), {
    changedProductionFiles: ["feature/src/main/ets/Page.ets"],
  });
  assert.throws(
    () => restoreBuildBaseline(p.taskDir, p.source, dest),
    /缺少原始/,
  );
  writeJson(path.join(p.taskDir, "refactor-changes.json"), {
    changedProductionFiles: ["../outside"],
    newProductionFiles: ["../outside"],
  });
  assert.throws(() => restoreBuildBaseline(p.taskDir, p.source, dest), /越界/);
  assert.throws(
    () => restoreBuildBaseline(p.taskDir, p.source, p.source),
    /独立/,
  );
});
