import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

const matcherUrl = new URL("../../tools/e2e_test_skill_ver/case-evidence.mjs", import.meta.url).href;

test("the official declaration point identifies the labeled method despite an updated measured length", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Api.ets");
  const rule = "@extrulesproject/long-method-check";
  const message = (length: string, limit = 50) => `Method 'sendRequest' is too long. Consider refactoring. (Current: ${length}, Max: ${limit})`;
  const selected = { target, peers: [], report: [{ messages: [{ rule, message: message("111 statements"), line: 67, rangeStart: 67, rangeEnd: 141 }] }] };
  const issue = { supported: true, absolutePath: target, sourceSha256: "source", issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507",
    symbol: "sendRequest", message: message("55 lines"), rule, startLine: 67, endLine: 67 };
  assert.deepEqual(matchingFindings([issue], selected, "source"), [issue]);
  assert.deepEqual(matchingFindings([{ ...issue, startLine: 68, endLine: 68 }], selected, "source"), []);
  assert.deepEqual(matchingFindings([{ ...issue, message: message("55 lines", 80) }], selected, "source"), []);
  assert.deepEqual(matchingFindings([issue], selected, "different source"), []);
  const exact = { ...issue, endLine: 141 };
  assert.deepEqual(matchingFindings([issue, exact], selected, "source"), [exact]);
});

test("switch findings honor the diagnostic line and an unambiguous point inside the labeled context", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Player.ets");
  const rule = "@extrulesproject/switch-statement-check";
  const message = "Switch statement with 10 cases detected in method 'setAVPlayerStateListen'. Case line counts: 'idle' (3 lines).";
  const selected = { target, peers: [], report: [{ messages: [{ rule, message, line: 277, rangeStart: 276, rangeEnd: 344 }] }] };
  const issue = { supported: true, absolutePath: target, sourceSha256: "source", issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507",
    symbol: "setAVPlayerStateListen", message, rule, startLine: 278, endLine: 278 };
  const exact = { ...issue, startLine: 277, endLine: 277 };
  assert.deepEqual(matchingFindings([issue], selected, "source"), [issue]);
  assert.deepEqual(matchingFindings([issue, exact], selected, "source"), [exact]);
  assert.equal(matchingFindings([issue, { ...issue, startLine: 279, endLine: 279 }], selected, "source").length, 2);
  assert.deepEqual(matchingFindings([{ ...issue, startLine: 345, endLine: 345 }], selected, "source"), []);
  assert.deepEqual(matchingFindings([{ ...issue, message: message + " Changed cases." }], selected, "source"), []);
});
