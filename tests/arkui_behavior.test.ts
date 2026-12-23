import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { compareArkUiBehavior } from "../src/arkui_evidence.js";
import { buildFailureReport, runGates } from "../src/runner.js";
import { buildRepairPrompt } from "../src/prompts.js";
import { readJson, writeJson, writeText } from "../src/utils.js";
import { fixture, task } from "./helpers.js";

const file = "feature/src/main/ets/Page.ets";
const helper = "feature/src/main/ets/DialogOptions.ets";
const callback = "() => { this.showDetails(); }";
const baselineDialog = `import { CustomContentDialog as Content } from '@kit.ArkUI';
struct Page {
  private controller: CustomDialogController =
    new CustomDialogController({ builder: Content({ contentBuilder: ${callback} }), autoCancel: true });
}
`;
const sharedDialog = `import { makeDialogOptions as options } from './DialogOptions';
struct Page {
  private controller: CustomDialogController =
    new CustomDialogController(options(${callback}));
}
`;
const compareDialog = (builder: string, source = sharedDialog) => compareArkUiBehavior(
  new Map([[file, baselineDialog]]), new Map([[file, source], [helper, `
import { CustomContentDialog } from '@kit.ArkUI';
export function makeDialogOptions(content: CustomBuilder): CustomDialogControllerOptions {
  return { builder: ${builder}, autoCancel: true };
}
`]]), [file, helper],
);

test("ArkUI recognizes a dropped framework wrapper around the same callback through a relative imported helper", () => {
  const [finding] = compareDialog("content");
  assert.equal(finding.category, "DIALOG_BUILDER_WRAPPER_CHANGED");
  assert.equal(finding.severity, "blocking");
  assert.match(finding.before.text, /Content\(\{ contentBuilder/);
  assert.equal(finding.after.text, callback);
  assert.deepEqual(compareDialog("CustomContentDialog({ contentBuilder: content })"), []);
  assert.equal(compareDialog("content", sharedDialog.replace("showDetails", "showOther"))[0]?.severity, "warning");
  assert.equal(compareDialog("content", sharedDialog.replace("./DialogOptions", "./unavailable"))[0]?.severity, "warning");
});

function view(node: string, id = "'selector'", click = true) {
  return `struct Page {
  build() {
    ${node}() {}
      .id(${id})${click ? "\n      .onClick(() => this.toggle())" : ""}
  }
}
`;
}

test("ArkUI blocks an exact selector changing node type and leaves uncertain bindings for review", () => {
  const compare = (before: string, after: string) => compareArkUiBehavior(
    new Map([[file, before]]), new Map([[file, after]]), [file],
  );
  const [changedNode] = compare(view("Button"), view("Row"));
  assert.equal(changedNode.category, "UI_ID_NODE_CHANGED");
  assert.equal(changedNode.severity, "blocking");
  assert.match(changedNode.after.text, /Row\.id/);
  const [changedClick] = compare(view("Button"), view("Button", "'selector'", false));
  assert.equal(changedClick.category, "UI_CLICK_ATTACHMENT_CHANGED");
  assert.equal(changedClick.severity, "warning");
  assert.deepEqual(compare(view("Button"), view("Row") + view("Text")), []);
  const reused = (node: string) => "const PAGE_ID = 'selector';\n" + view(node, "PAGE_ID");
  assert.equal(compare(reused("Button"), reused("Row"))[0]?.severity, "warning");
  assert.deepEqual(compare(view("Button"), view("Button", "entryKey")), []);
});

test("cross-module resource movement is evidence for review, including when stored in a new file", () => {
  const other = "shared/src/main/ets/View.ets", content = "Text($r('app.string.title'));";
  const [finding] = compareArkUiBehavior(new Map([[file, content]]),
    new Map([[file, "drawTitle(title);"], [other, content]]), [file, other]);
  assert.equal(finding.category, "MODULE_RESOURCE_LOOKUP_MOVED");
  assert.equal(finding.severity, "warning");
  assert.equal(finding.after.filePath, other);
});

test("a positional selector is traced to the actual node of an imported Builder", () => {
  const original = view("Button");
  const candidate = `import { draw as inner } from './DialogOptions';
struct Page {
  build() {
    inner('selector');
  }
}
`;
  const shared = `@Builder
export function draw(selector: string): void {
  Row() {}
    .id(selector)
}
`;
  const [finding] = compareArkUiBehavior(new Map([[file, original]]),
    new Map([[file, candidate], [helper, shared]]), [file, helper]);
  assert.equal(finding.category, "UI_ID_NODE_CHANGED");
  assert.equal(finding.severity, "blocking");
  assert.equal(finding.after.filePath, helper);
  assert.equal(finding.after.line, 4);
  assert.match(finding.reason, /调用点.*Page\.ets:L4/);
});

test("ArkUI early failure skips expensive gates and supplies both frozen locations to targeted repair", async t => {
  const root = fixture(t), taskDir = path.join(root, "task");
  const selected = task(root, "code-clone", file);
  writeText(path.join(taskDir, "baseline-production", file), view("Button"));
  writeText(path.join(taskDir, "current-production", file), view("Row"));
  writeJson(path.join(taskDir, "refactor-changes.json"), { changedProductionFiles: [file] });
  const gates = await runGates(taskDir, selected, {}, {}, false);
  assert.equal(gates[0].name, "ui-behavior");
  assert.equal(gates[0].status, "FAIL");
  assert(gates.slice(1).every(gate => gate.status === "SKIPPED"));
  const report = buildFailureReport(taskDir, selected, gates[0], 1);
  assert.equal(report.classification, "ARKUI_BEHAVIOR_CHANGED");
  assert.equal(report.repairable, true);
  const prompt = buildRepairPrompt(selected, {}, report, 1);
  assert.match(prompt, /本轮 ArkUI 前后证据/);
  assert.match(prompt, /基线 .*Page\.ets:L4.*Button\.id/);
  assert.match(prompt, /候选 .*Page\.ets:L4.*Row\.id/);

  writeText(path.join(taskDir, "current-production", file), view("Button", "'selector'", false));
  const next = await runGates(taskDir, selected, {}, {}, false, undefined, "-repair-1");
  assert.equal(next[0].status, "PASS");
  const evidence = readJson(path.join(taskDir, "arkui-behavior.json"));
  assert.equal(evidence.blockingCount, 0);
  assert.equal(evidence.issues[0].severity, "warning");
});
