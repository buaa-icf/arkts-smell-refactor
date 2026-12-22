import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fixture } from "./helpers.js";
import { readText, writeText, writeJson } from "../src/utils.js";
import { draftIsClean } from "../src/ide/external_workspace.js";
import { snapshot } from "../src/ide/common.js";
import { editWarnings, surface, callerHints, prepareAdvice, checkEdits } from "../src/ide/edit_advice.js";
import { reducesForeignReads, guardedTransferDraft } from "../src/analysis/feature_envy.js";
import { task } from "./helpers.js";
import { repairFacts, repairHistory } from "../src/analysis/repair_evidence.js";
import { uiOperationOverlap } from "../src/uitest_recovery.js";

test("draft must have complete scanner proof for target and newly moved methods", () => {
  const file = "Main.ets", rule = "detector";
  const draft = "class Store {\n  save() {}\n  copy() {\n    this.log();\n  }\n  other() {}\n}";
  const accepts = (issues: unknown[], scannedFiles = [file]) =>
    draftIsClean({ issues, scannedFiles, rules: [rule] }, file, rule, "save", draft, new Set([4]));
  const hit = (method: string, startLine: number) => ({ absolutePath: file, rule, startLine, message: "Method '" + method + "'" });
  assert.ok(accepts([]));
  assert.ok(accepts([hit("other", 6)]));
  assert.ok(!accepts([], []));
  assert.ok(!accepts([], ["Other.ets"]));
  assert.ok(!accepts([{}]));
  assert.ok(!accepts([hit("save", 2)]));
  assert.ok(!accepts([hit("copy", 3)]));
});

test("unchanged foreign reads in private helpers veto an apparently clean draft", () => {
  const source = ["class Checkout {", "  restore(): void {", "    if (this.cache.form) {",
    ...["email", "homeStreet", "homeCity", "active"].map(f => "      this.form." + f + " = this.cache.form." + f + ";"),
    "    }", "  }", "}"].join("\n");
  const draft = guardedTransferDraft(task("/tmp", "feature-envy", "Checkout.ets", "restore"), source);
  assert.ok(draft);
  assert.equal(reducesForeignReads(source, draft, "this.cache"), false);
  assert.equal(reducesForeignReads(source, draft.replaceAll("this.cache.", "this.cache?."), "this.cache"), false);
  assert.equal(reducesForeignReads(source, "this.cache.restore(this.form)", null), false);
  assert.equal(reducesForeignReads(source, "this.cache.restore(this.form) // this.cache.form", "this.cache"), true);
});

const original = "export class Cart {\n  pay(id: number) {}\n  private internal() {}\n  static shared() {}\n}";
test("cross-host advice includes implicit public entries used in another file, excluding comments and private methods", () => {
  const entries = callerHints({cart: surface(original)}, ["// Cart c.pay(1)", "let v: Cart; v.internal(); Cart.shared()"]);
  assert.deepEqual(entries, []);
  assert.deepEqual(callerHints({cart: surface(original)}, ["let c: Cart; c.pay(2)"]), ["Cart.pay(id: number)"]);
});

test("read-only pre-submit advice never consumes a validation or exposes test code", t => {
  const run = fixture(t), edit = path.join(run, "edit"), stage = path.join(run, "base");
  for (const root of [stage, edit]) writeText(path.join(root, "Cart.ets"), original);
  writeText(path.join(stage, "src/test/Foo.ets"), "let x: Cart; x.pay(987654);");
  const msg = prepareAdvice(run, stage, ["Cart.ets", "src/test/Foo.ets"], ["Cart.ets"]);
  assert.match(msg, /Cart\.pay/);
  assert.doesNotMatch(msg, /987654/);
  writeJson(path.join(run,"workspace.json"), { editBaseline: snapshot(edit), validations: 0 });
  writeText(path.join(edit, "Cart.ets"), original.replace("  pay", "  static pay"));
  const before = snapshot(run);
  assert.match(checkEdits(run).join(" "), /Cart\.pay/);
  assert.deepEqual(snapshot(run), before);
  assert.equal(JSON.parse(readText(path.join(run, "workspace.json"))).validations, 0);
});

test("moved strings retain decoded code points, new exports, types and UI components are distinguished", () => {
  const before = { a: surface("let s = '甲\\ue010'; export * from 'a';") };
  const moved = { a: surface("export * from 'a';"), b: surface("Text('甲\ue010')") };
  assert.deepEqual(editWarnings(before, moved), []);
  const next = surface("import { Foo } from '@kit.Test'\n@ComponentV2\nstruct X {}\nconst arg = { a:1 }\nexport * from 'z'; Text('甲')");
  const msg = editWarnings(before, { ...moved, b: next }).join(" ");
  for (const re of [/\\ue010/, /export \*/, /@Builder/, /@kit\.Test\/Foo/, /对象字面量/]) assert.match(msg, re);
  assert.deepEqual(editWarnings({b: next}, {b: next}), []);
});

test("repair history keeps a prior failure through stage changes and moved diagnostics", () => {
  const facts = (n: number) => repairFacts({ stage:"build", issues:[{line:n, message:"Invalid (arkts-type-rule)"}] });
  const notes = repairHistory([facts(1), ["linter avoid-overusing-custom-component"]], facts(72));
  assert.match(notes, /重复命中 build arkts-type-rule/);
  assert.match(notes, /@Builder/);
  assert.equal(repairHistory([], facts(1)), "");
});

test("only a continuous same-suite timeout and driver conflict qualifies for isolated replay", () => {
  const a = { suite:"A", result:"Error", details:"Error in one, execute timeout 3000ms" };
  const b = { ...a, details:"Error in two, uitest-api does not allow calling concurrently, current processing:Component.click, incoming: On.text, error in beforeEach function" };
  const summary = { failures:0, errors:2 };
  assert.ok(uiOperationOverlap([a,b],summary));
  for (const cases of [[a], [b,a], [a,{...b,suite:"B"}], [a,{...b,result:"Failure"}], [a,{...b,details:b.details+"\nexpected value"}]])
    assert.equal(uiOperationOverlap(cases,summary),false);
  assert.equal(uiOperationOverlap([a,b],{failures:1,errors:2}),false);
});
