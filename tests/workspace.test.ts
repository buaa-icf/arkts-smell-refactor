import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  freshCopy,
  refreshValidationCopy,
  syncProductionChanges,
  changedCurrentLines,
  prepareReviewMaterials,
} from "../src/workspace.js";
import {
  issueTouchesChangedSymbol,
  smellScanFiles,
  symbolMatches,
} from "../src/smell.js";
import {
  parseLinterIssues,
  refactorGate,
  publicContractGate,
} from "../src/gate.js";
import {
  preparePublicContract,
  comparePublicContract,
  snapshotPublicContract,
} from "../src/public_contract.js";
import {
  buildRuntimeSmokePlan,
  renderRuntimeSmokeTest,
} from "../src/runtime_smoke.js";
import { analyzeRisks } from "../src/risk.js";
import {
  hash,
  readJson,
  readText,
  writeJson,
  writeText,
} from "../src/utils.js";
import { taskFromJson } from "../src/models.js";
import { fixture, makeProject, task } from "./helpers.js";
test("重构副本排除测试、依赖与缓存；验证副本保留测试", (t) => {
  const root = fixture(t),
    source = path.join(root, "source"),
    mirror = path.join(root, "mirror");
  for (const r of [
    "feature/src/main/ets/Foo.ets",
    "feature/src/test/Foo.test.ets",
    "feature/src/ohosTest/Foo.test.ets",
    "node_modules/foo/index.ts",
    ".git/config",
    ".homegraph/homegraph.db",
  ])
    writeText(path.join(source, r), "data");
  freshCopy(source, mirror, true);
  assert(fs.existsSync(path.join(mirror, "feature/src/main/ets/Foo.ets")));
  assert(!fs.existsSync(path.join(mirror, "feature/src/test/Foo.test.ets")));
  assert(!fs.existsSync(path.join(mirror, "node_modules")));
  assert(!fs.existsSync(path.join(mirror, ".homegraph")));
  freshCopy(source, mirror, false);
  assert(fs.existsSync(path.join(mirror, "feature/src/test/Foo.test.ets")));
  assert(!fs.existsSync(path.join(mirror, ".homegraph")));
});

test("TD.52 HomeGraph 缓存不参与回写和删除判定，其他配置边界仍严格", (t) => {
  const p = makeProject(fixture(t)),
    mirror = path.join(p.taskDir, "refactor-workspace"),
    originalCache = path.join(p.source, ".homegraph/existing.db");
  writeText(originalCache, "original runtime state");
  freshCopy(p.source, mirror, true);
  writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "modified");
  for (const name of [".gitignore", "daemon.log", "homegraph.db", "homegraph.lock", "homegraph.db-shm", "homegraph.db-wal"])
    writeText(path.join(mirror, ".homegraph", name), "live runtime state");
  assert.equal(syncProductionChanges(mirror, p.source), 0);
  assert.equal(readText(p.target).trimEnd(), "modified");
  assert.equal(readText(originalCache).trimEnd(), "original runtime state");
  assert(!fs.existsSync(path.join(p.source, ".homegraph/homegraph.db")));
  assert.deepEqual(
    readJson(path.join(p.taskDir, "refactor-changes.json")).changedProductionFiles,
    ["feature/src/main/ets/Page.ets"],
  );
  // An exact cache-directory exemption must not authorize neighboring files/configs.
  writeText(path.join(mirror, ".homegraph-config.json"), "unauthorized");
  writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "must not sync");
  assert.equal(syncProductionChanges(mirror, p.source), 4);
  assert.equal(readText(p.target).trimEnd(), "modified");
});
test("DevEco 长输出分片只记入丢弃清单，首次重构和返修都能回写源码", (t) => {
  const p = makeProject(fixture(t)),
    page = "feature/src/main/ets/Page.ets",
    artifacts = [
      ".deveco/.gitignore",
      ".deveco/tool-output/.gitignore",
      ".deveco/tool-output/out_example/_meta/full.txt",
      ".deveco/tool-output/out_example/_meta/index.json",
      ".deveco/tool-output/out_example/s0.txt",
      ".deveco/tool-output/out_other/s59.txt",
    ];
  for (const name of ["refactor-workspace", "refactor-workspace-repair-prompt-1"]) {
    const mirror = path.join(p.taskDir, name);
    freshCopy(p.source, mirror, true);
    writeText(path.join(mirror, page), name);
    for (const file of artifacts) writeText(path.join(mirror, file), "tool output");
    assert.equal(syncProductionChanges(mirror, p.source), 0);
    assert.equal(readText(p.target).trimEnd(), name);
    assert(!fs.existsSync(path.join(p.source, ".deveco")));
    const attempt = readJson(path.join(p.taskDir, `agent-change-attempt-${name}.json`));
    assert.deepEqual(attempt.rejectedFiles, []);
    assert.deepEqual(attempt.discardedValidationFiles.sort(), [...artifacts].sort());
    assert.deepEqual(readJson(path.join(p.taskDir, "refactor-changes.json")).changedProductionFiles, [page]);
  }
});
test("只生成 DevEco 工具文件时仍判定没有生产修改", (t) => {
  const p = makeProject(fixture(t)), mirror = path.join(p.taskDir, "mirror");
  freshCopy(p.source, mirror, true);
  writeText(path.join(mirror, ".deveco/tool-output/out_example/s0.txt"), "output");
  assert.equal(syncProductionChanges(mirror, p.source), 5);
  assert(!fs.existsSync(path.join(p.source, ".deveco")));
});
test("DevEco 输出不能掩盖已有配置修改、相似目录或生产删除", (t) => {
  const p = makeProject(fixture(t)), mirror = path.join(p.taskDir, "mirror"),
    before = hash(p.target), removed = "feature/src/main/ets/Helper.ets";
  writeText(path.join(p.source, removed), "helper");
  writeText(path.join(p.source, ".deveco/.gitignore"), "original");
  freshCopy(p.source, mirror, true);
  writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "must not sync");
  writeText(path.join(mirror, ".deveco/tool-output/out_example/s0.txt"), "output");
  const unauthorized = [
    ".deveco/.gitignore",
    ".deveco/settings.json",
    ".deveco/tool-output-backup/s0.txt",
    "feature/.deveco/tool-output/out_example/s0.txt",
  ];
  for (const file of unauthorized) writeText(path.join(mirror, file), "changed");
  fs.unlinkSync(path.join(mirror, removed));
  assert.equal(syncProductionChanges(mirror, p.source), 4);
  const attempt = readJson(path.join(p.taskDir, "agent-change-attempt-mirror.json"));
  assert.deepEqual(attempt.rejectedFiles.sort(), [...unauthorized, removed + " (deleted)"].sort());
  assert.equal(hash(p.target), before);
  assert.equal(readText(path.join(p.source, ".deveco/.gitignore")).trimEnd(), "original");
});
test("拒绝副本嵌套在原工程，避免递归复制或删除", (t) => {
  const root = fixture(t),
    source = path.join(root, "source");
  writeText(path.join(source, "x"), "x");
  assert.throws(() => freshCopy(source, path.join(source, "mirror"), false));
  assert.throws(() => freshCopy(source, root, false));
});
test("只同步生产源码、模块入口和生产资源，保留精确基线", (t) => {
  const root = fixture(t),
    p = makeProject(root),
    mirror = path.join(p.taskDir, "refactor-workspace");
  freshCopy(p.source, mirror, true);
  const before = hash(p.target);
  writeText(
    path.join(mirror, "feature/src/main/ets/Page.ets"),
    "export class Page { work() { return 2; } }",
  );
  writeText(
    path.join(mirror, "feature/Index.ets"),
    "export { Page } from './src/main/ets/Page';",
  );
  writeText(
    path.join(mirror, "feature/src/main/resources/base/element/string.json"),
    '{"key":"value"}',
  );
  assert.equal(syncProductionChanges(mirror, p.source), 0);
  assert.equal(
    hash(
      path.join(p.taskDir, "baseline-production/feature/src/main/ets/Page.ets"),
    ),
    before,
  );
  assert(
    readJson(path.join(p.taskDir, "refactor-changes.json"))
      .changedProductionResources.length,
  );
});
test("配置被修改时整批拒绝，不能先同步一半", (t) => {
  const p = makeProject(fixture(t)),
    mirror = path.join(p.taskDir, "refactor-workspace");
  freshCopy(p.source, mirror, true);
  const before = hash(p.target);
  writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "modified");
  writeText(path.join(mirror, "build-profile.json5"), "{}");
  assert.equal(syncProductionChanges(mirror, p.source), 4);
  assert.equal(hash(p.target), before);
});
test("生产删除拒绝；生成 wrapper/lock 不回写", (t) => {
  const p = makeProject(fixture(t)),
    mirror = path.join(p.taskDir, "refactor-workspace");
  freshCopy(p.source, mirror, true);
  fs.rmSync(path.join(mirror, "feature/src/main/ets/Page.ets"));
  assert.equal(syncProductionChanges(mirror, p.source), 4);
  freshCopy(p.source, mirror, true);
  writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "modified");
  writeText(path.join(mirror, "local.properties"), "discard");
  writeText(path.join(mirror, "oh-package-lock.json5"), "{}");
  assert.equal(syncProductionChanges(mirror, p.source), 0);
  assert(!fs.existsSync(path.join(p.source, "local.properties")));
});
test("新增文件跨 Loop 仍算新增，不能把上一轮内容伪装原始基线", (t) => {
  const p = makeProject(fixture(t));
  for (const index of [1, 2]) {
    const mirror = path.join(p.taskDir, "refactor-workspace-" + index);
    freshCopy(p.source, mirror, true);
    writeText(
      path.join(mirror, "feature/src/main/ets/Helper.ets"),
      `export const value = ${index};`,
    );
    assert.equal(syncProductionChanges(mirror, p.source), 0);
  }
  assert(
    !fs.existsSync(
      path.join(
        p.taskDir,
        "baseline-production/feature/src/main/ets/Helper.ets",
      ),
    ),
  );
  assert(
    readJson(
      path.join(p.taskDir, "refactor-changes.json"),
    ).newProductionFiles.includes("feature/src/main/ets/Helper.ets"),
  );
});
test("三方回写保留用户独立修改、新增和删除的文件", (t) => {
  const p = makeProject(fixture(t)), mirror = path.join(p.taskDir, "refactor-workspace");
  const other = path.join(p.source, "feature/src/main/ets/Other.ets");
  const removed = path.join(p.source, "feature/src/main/ets/Removed.ets");
  writeText(other, "before");
  writeText(removed, "before");
  freshCopy(p.source, mirror, true);
  writeText(other, "user");
  fs.unlinkSync(removed);
  writeText(path.join(p.source, "feature/src/main/ets/User.ets"), "user");
  writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "agent");
  assert.equal(syncProductionChanges(mirror, p.source), 0);
  assert.equal(readText(other).trim(), "user");
  assert(!fs.existsSync(removed));
  assert.equal(readText(p.target).trim(), "agent");
  assert.deepEqual(readJson(path.join(p.taskDir, "refactor-changes.json")).changedProductionFiles,
    ["feature/src/main/ets/Page.ets"]);
});
test("复用镜像时只更新已回写文件的基线，保留格式差异并识别后续并发修改", (t) => {
  const p = makeProject(fixture(t)), mirror = path.join(p.taskDir, "refactor-workspace");
  const page = path.join(mirror, "feature/src/main/ets/Page.ets");
  const other = "feature/src/main/ets/Other.ets", live = path.join(p.source, other);
  fs.writeFileSync(p.target, "original\r\n");
  writeText(live, "before");
  freshCopy(p.source, mirror, true);
  writeText(live, "user");
  fs.writeFileSync(page, "first\n");
  assert.equal(syncProductionChanges(mirror, p.source), 0);
  assert.equal(fs.readFileSync(p.target, "utf8"), "first\r\n");
  assert.equal(syncProductionChanges(mirror, p.source), 5);
  fs.writeFileSync(page, "second\n");
  assert.equal(syncProductionChanges(mirror, p.source), 0);
  writeText(path.join(mirror, other), "agent");
  assert.equal(syncProductionChanges(mirror, p.source), 6);
  assert.equal(readText(live).trim(), "user");
  assert.equal(fs.readFileSync(p.target, "utf8"), "second\r\n");
  writeText(p.target, "user later");
  fs.writeFileSync(page, "third\n");
  assert.equal(syncProductionChanges(mirror, p.source), 6);
  assert.equal(readText(p.target).trim(), "user later");
  assert.deepEqual(readJson(path.join(p.taskDir, "agent-change-attempt-refactor-workspace.json")).conflictingFiles.sort(),
    [other, "feature/src/main/ets/Page.ets"]);
});
test("三方回写在覆盖用户修改、恢复用户删除或同名新增前拒绝整批", (t) => {
  for (const mode of ["edit", "delete", "add"]) {
    const p = makeProject(fixture(t)), mirror = path.join(p.taskDir, "refactor-workspace");
    const target = "feature/src/main/ets/Z.ets", live = path.join(p.source, target);
    if (mode !== "add") writeText(live, "before");
    freshCopy(p.source, mirror, true);
    const original = hash(p.target);
    writeText(path.join(mirror, "feature/src/main/ets/Page.ets"), "must not sync");
    writeText(path.join(mirror, target), "agent");
    if (mode === "delete") fs.unlinkSync(live);
    else writeText(live, "user");
    assert.equal(syncProductionChanges(mirror, p.source), 6);
    assert.equal(hash(p.target), original);
    if (mode === "delete") assert(!fs.existsSync(live));
    else assert.equal(readText(live).trim(), "user");
    assert.deepEqual(readJson(path.join(p.taskDir, "agent-change-attempt-refactor-workspace.json")).conflictingFiles, [target]);
    assert(!fs.existsSync(path.join(p.taskDir, "refactor-changes.json")));
  }
});
test("三方回写期间用户再次保存，回滚已写文件且不覆盖用户编辑", (t) => {
  const p = makeProject(fixture(t)), mirror = path.join(p.taskDir, "refactor-workspace");
  const other = "feature/src/main/ets/Other.ets", second = path.join(p.source, other);
  writeText(second, "original");
  freshCopy(p.source, mirror, true);
  for (const file of [other, "feature/src/main/ets/Page.ets"]) writeText(path.join(mirror, file), "agent");
  const rename = fs.renameSync;
  let saved = "";
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    rename(from, to);
    if (!saved && (to === p.target || to === second)) {
      saved = to === p.target ? second : p.target;
      writeText(saved, "user");
    }
  });
  const before = new Map([p.target, second].map(file => [file, readText(file)]));
  assert.equal(syncProductionChanges(mirror, p.source), 6);
  assert.equal(readText(saved).trim(), "user");
  for (const [file, text] of before) if (file !== saved) assert.equal(readText(file), text);
  assert(!fs.existsSync(path.join(p.taskDir, "refactor-changes.json")));
});
test("返修可撤销本任务新增的源码和资源，清除评审及变更清单中的旧文件", (t) => {
  const p = makeProject(fixture(t)), first = path.join(p.taskDir, "refactor-workspace"),
    repair = path.join(p.taskDir, "refactor-workspace-repair-prompt-1");
  const page = "feature/src/main/ets/Page.ets", helper = "feature/src/main/ets/Helper.ets",
    resource = "feature/src/main/resources/rawfile/new.txt";
  freshCopy(p.source, first, true);
  for (const r of [page, helper, resource]) writeText(path.join(first, r), "first");
  assert.equal(syncProductionChanges(first, p.source), 0);
  const validation = path.join(p.taskDir, "validation");
  refreshValidationCopy(p.source, validation, p.taskDir);
  assert(fs.existsSync(path.join(validation, helper)));
  freshCopy(p.source, repair, true);
  for (const r of [helper, resource]) fs.unlinkSync(path.join(repair, r));
  writeText(path.join(repair, page), "repaired");
  assert.equal(syncProductionChanges(repair, p.source), 0);
  const changes = readJson(path.join(p.taskDir, "refactor-changes.json"));
  assert.deepEqual(changes.changedProductionFiles, [page]);
  assert.deepEqual(changes.newProductionFiles, []);
  assert.deepEqual(changes.changedProductionResources, []);
  assert.deepEqual(changes.productionResourceManifest, []);
  refreshValidationCopy(p.source, validation, p.taskDir);
  for (const r of [helper, resource]) {
    assert(!fs.existsSync(path.join(validation, r)));
    assert(!fs.existsSync(path.join(p.source, r)));
    assert(!fs.existsSync(path.join(p.taskDir, "current-production", r)));
    assert(!readText(path.join(p.taskDir, "review-diff.patch")).includes(r));
  }
  assert.equal(readText(p.target).trim(), "repaired");
});
test("返修不能撤销被用户接管的新增文件，也不能夹带原始文件删除", (t) => {
  for (const mode of ["before", "during", "original"]) {
    const p = makeProject(fixture(t)), first = path.join(p.taskDir, "refactor-workspace"),
      repair = path.join(p.taskDir, "refactor-workspace-repair-prompt-1");
    const helper = "feature/src/main/ets/Helper.ets", live = path.join(p.source, helper);
    freshCopy(p.source, first, true);
    writeText(path.join(first, helper), "created");
    assert.equal(syncProductionChanges(first, p.source), 0);
    if (mode === "before") writeText(live, "user");
    freshCopy(p.source, repair, true);
    if (mode === "during") writeText(live, "user");
    if (mode === "original") fs.unlinkSync(path.join(repair, "feature/src/main/ets/Page.ets"));
    fs.unlinkSync(path.join(repair, helper));
    assert.equal(syncProductionChanges(repair, p.source), mode === "original" ? 4 : 6);
    assert.equal(readText(live).trim(), mode === "original" ? "created" : "user");
    assert(fs.existsSync(p.target));
  }
});
test("Review 材料包含二级依赖、本地包入口和末端实现", (t) => {
  const p = makeProject(fixture(t));
  writeText(
    p.target,
    "import { Facade } from '../../../../common/Index';\nexport class Page {}\n",
  );
  writeText(
    path.join(p.source, "common/Index.ets"),
    "export { Facade } from './Facade';",
  );
  writeText(
    path.join(p.source, "common/Facade.ets"),
    "import { Mapper } from './Mapper'; export class Facade {}",
  );
  writeText(path.join(p.source, "common/Mapper.ets"), "export class Mapper {}");
  prepareReviewMaterials(p.taskDir, p.source, [
    "feature/src/main/ets/Page.ets",
  ]);
  assert(
    fs.existsSync(
      path.join(p.taskDir, "review-context-production/common/Mapper.ets"),
    ),
  );
});
test("本地 Harmony 包别名和循环重导出解析有限终止", (t) => {
  const p = makeProject(fixture(t));
  writeText(
    p.target,
    "import { Facade } from 'common'; export class Page {}\n",
  );
  writeText(
    path.join(p.source, "feature/oh-package.json5"),
    "{dependencies:{common:'file:../common'}}",
  );
  writeText(
    path.join(p.source, "common/oh-package.json5"),
    "{main:'Index.ets'}",
  );
  writeText(
    path.join(p.source, "common/Index.ets"),
    "export { Facade } from './Facade';",
  );
  writeText(
    path.join(p.source, "common/Facade.ets"),
    "import { Facade } from './Index'; export class Facade {}\n",
  );
  prepareReviewMaterials(p.taskDir, p.source, [
    "feature/src/main/ets/Page.ets",
  ]);
  assert(
    fs.existsSync(
      path.join(p.taskDir, "review-context-production/common/Facade.ets"),
    ),
  );
});
test("变更行定位使用修改后代码，旧行号不能命中无关方法", (t) => {
  const root = fixture(t),
    before = path.join(root, "before"),
    after = path.join(root, "after");
  writeText(
    before,
    "class Page {\n  old() { return 1; }\n  target() { return 2; }\n}",
  );
  writeText(
    after,
    "class Page {\n  old() { return 1; }\n  target() { return 3; }\n}",
  );
  const changed = changedCurrentLines(before, after);
  assert.deepEqual([...changed], [3]);
  assert(!issueTouchesChangedSymbol(readText(after), "old", 2, changed));
  assert(issueTouchesChangedSymbol(readText(after), "target", 3, changed));
});
test("HomeCheck 只扫描本任务目标和变更文件，支持匿名方法归属", (t) => {
  const p = makeProject(fixture(t));
  writeText(
    path.join(p.source, "feature/src/main/ets/Helper.ets"),
    "export class Helper {}",
  );
  writeText(
    path.join(p.source, "feature/src/main/ets/Unrelated.ets"),
    "export class Other {}",
  );
  writeJson(path.join(p.taskDir, "refactor-changes.json"), {
    changedProductionFiles: ["feature/src/main/ets/Helper.ets"],
  });
  assert.equal(smellScanFiles(p.taskDir, p.source, p.target).length, 2);
  assert(symbolMatches("%AM2$work", "work"));
  assert(!symbolMatches("%AM2$work", "other"));
});
test("Linter 解析位置、规则与多行输出", () => {
  const issues = parseLinterIssues(
    "  12:3 warning bad naming @rule/naming\nfile.ets:15:2 error missing semi @rule/semi",
    "Page.ets",
  );
  assert.equal(issues.length, 2);
  assert.equal(issues[0].rule, "@rule/naming");
  assert.equal(issues[0].severity, "warn");
  assert.equal(issues[1].filePath, "file.ets");
});
test("契约比较忽略新增接口，但拒绝删除和参数变更", () => {
  const before = {
    exports: {
      Foo: {
        contract: { members: { "method:run": { parameters: ["string"] } } },
      },
    },
  };
  assert(comparePublicContract(before, before).passed);
  assert(!comparePublicContract(before, { exports: {} }).passed);
  assert(
    !comparePublicContract(before, {
      exports: {
        Foo: {
          contract: { members: { "method:run": { parameters: ["number"] } } },
        },
      },
    }).passed,
  );
});
test("模块 Index 契约基线能验证方法保留与移除", (t) => {
  const root = fixture(t),
    current = task(
      root,
      "god-class",
      "common/src/main/ets/Service.ets",
      "Service",
    );
  writeText(
    path.join(root, current.target.file_path),
    "export class Service {\n public run(x: string): number { return 1; }\n}",
  );
  writeText(
    path.join(root, "common/Index.ets"),
    "export {Service} from './src/main/ets/Service';",
  );
  const dir = path.join(root, "task");
  writeJson(path.join(dir, "task.json"), current);
  const plan = preparePublicContract(current, dir);
  assert(plan.enabled);
  assert.equal(publicContractGate(dir, root), 0);
  writeText(
    path.join(root, current.target.file_path),
    "export class Service {}",
  );
  assert.equal(publicContractGate(dir, root), 1);
});
test("Runtime smoke 只对零参数可公开构造的 God Class 触发", (t) => {
  const root = fixture(t),
    current = task(
      root,
      "god-class",
      "common/src/main/ets/Service.ets",
      "Service",
    );
  writeText(
    path.join(root, current.target.file_path),
    "export class Service {\n constructor() { getContext().resourceManager; }\n public getCount(): number { return 1; }\n}",
  );
  writeText(
    path.join(root, "common/Index.ets"),
    "export {Service} from './src/main/ets/Service';",
  );
  const risk = analyzeRisks(current),
    plan = buildRuntimeSmokePlan(current, risk);
  assert(plan.enabled);
  assert(renderRuntimeSmokeTest(plan).includes("new Service()"));
  assert.equal(plan.hiddenTestsUsed, false);
  risk.godClassAnalysis.methods[0].requiredParameterCount = 1;
  assert(!buildRuntimeSmokePlan(current, risk).enabled);
});
