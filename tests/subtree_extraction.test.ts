import test from "node:test";
import assert from "node:assert/strict";
import { task } from "./helpers.js";
import { guardedTransferDraft } from "../src/analysis/feature_envy.js";
import { longMethodStructure } from "../src/analysis/long_method_structure.js";
import { analyzeCrossHostClone, crossHostCloneHints } from "../src/analysis/clone_cross_host.js";

const record = [
  "class Editor {",
  "  restore(): void {",
  "    if (this.store.draft) {",
  ...["email", "billingCity", "billingZip", "active"].map(field =>
    "      this.form." + field + " = this.store.draft." + field + ";"),
  "    }", "  }", "}",
].join("\r\n");
const transfer = (source: string) => guardedTransferDraft(task("/tmp", "feature-envy", "Editor.ets", "restore"), source);

test("guarded transfer preserves receiver reads, write order, line endings and original guard", () => {
  const draft = transfer(record);
  assert.ok(draft);
  assert.match(draft, /if \(this.store.draft\)[\s\S]*form.email[^;]+;\s*this\._copyBillingFields\(\);\s*this.form.active/);
  assert.match(draft, /private _copyBillingFields\(\): void \{\s*this.form.billingCity = this.store.draft!.billingCity;\s*this.form.billingZip = this.store.draft!.billingZip;/);
  assert(!draft.replaceAll("\r\n", "").includes("\n"));
  assert.equal(draft.match(/this\.store\.draft/g)?.length, record.match(/this\.store\.draft/g)?.length);
});

test("no draft for mixed receivers, reordered fields, extra logic or conflicting names", () => {
  for (const source of [
    record.replace("form.billingCity", "other.billingCity"),
    record.replace("draft.billingCity", "draft.other"),
    record.replace("draft.billingZip", "other.billingZip"),
    record.replace("draft.billingZip", "draft.billingZip.trim()"),
    record.replace("draft.billingCity;", "draft.billingCity;\r\n      this.touch();"),
    record.replace("class Editor {", "class Editor {\r\n  _copyBillingFields(): void {}"),
    record.replaceAll("billingCity", "street"),
    record.replace("if (this.store.draft)", "if (!this.store.draft)"),
  ]) assert.equal(transfer(source), undefined);
});

const view = [
  "@Component", "struct Panel {", "  reset() {", "  }", "", "  build() {", "    Column() {",
  ...Array.from({ length: 11 }, (_, i) =>
    "      Text('" + i + "')\n        .width(20)\n        .height(12)\n        .opacity(1)\n        .padding(2)\n        .fontSize(12)\n        .margin(1)\n        .fontColor(Color.Blue)"),
  "    }", "  }", "}",
].join("\n");
function structure(source: string, line = 4) {
  const current = task("/tmp", "long-method", "Panel.ets", "build");
  current.target.range = { start_line: line, end_line: line, column: 3 };
  current.message = "Method 'build' is too long. (Current: 92 lines, Max: 36)";
  return longMethodStructure(current, source, true);
}

test("point on adjacent closing brace can recover a unique member and extract more than six subtrees", () => {
  const plan = structure(view);
  assert.equal(plan.target.startLine, 6);
  assert.equal(plan.candidates.length, 6);
  assert.ok(plan.draft.match(/@Builder/g).length > 6);
  for (let i = 0; i < 11; i++) assert.equal(plan.draft.split("Text('" + i + "')").length, 2);
});
test("no drift recovery across code, comments, ambiguous methods or a different host", () => {
  for (const source of [view.replace("  build", "  // unrelated\n  build"),
    view + "\n" + view.replace("Panel", "Other"), view.replace("  build", "}\nstruct New {\n  build")])
    assert.equal(structure(source).status, "unresolved");
  assert.equal(structure(view, 3).status, "unresolved");
});

test("clone guidance includes matching neighbours beyond the clipped range and distinguishes observed classes", () => {
  const profile = analyzeCrossHostClone(["Red", "Green"].map(name => ({
    filePath: name + ".ets", resolved: true, startLine: 3, endLine: 3,
    source: "@ObservedV2\nexport class " + name + " {\n  @Trace color: string = '';\n  reset" + name + "(): void { this.color = ''; }\n}",
  })));
  assert.ok(profile);
  assert.deepEqual(profile.alignedMembers?.at(-1), ["resetRed@4-4", "resetGreen@4-4"]);
  const hints = crossHostCloneHints(profile).join("\n");
  assert.match(hints, /明确返回类型/);
  assert.doesNotMatch(hints, /avoid-overusing-custom-component/);
});
