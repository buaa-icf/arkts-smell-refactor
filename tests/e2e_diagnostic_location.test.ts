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

test("a structural clone can match both labeled regions in reverse, with a lower rank than a same-type match", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Alpha.ets"), peer = path.resolve("example/Beta.ets");
  const rule = "@extrulesproject/code-clone-fragment-check";
  const selected = { target, peers: [{ path: peer, start: 30, end: 49 }], report: [{ messages: [{
    rule, message: "Code Clone Type-2: Alpha.ets:10-29 is similar to Beta.ets:30-49.",
    line: 10, rangeStart: 10, rangeEnd: 29,
  }] }] };
  const issue = { supported: true, absolutePath: peer, sourceSha256: "peer",
    issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507", rule, startLine: 31, endLine: 52,
    message: "Code Clone Type-3: Beta.ets:31-52 is similar to Alpha.ets:12-34.",
    relatedTargets: [{ filePath: target, sourceSha256: "source", startLine: 12, endLine: 34 }],
  };
  assert.deepEqual(matchingFindings([issue], selected, "source"), [issue]);
  assert.deepEqual(matchingFindings([issue], selected, "changed"), []);
  const wrongPeer = { ...issue, relatedTargets: [{ ...issue.relatedTargets[0], filePath: path.resolve("example/Other.ets") }] };
  assert.deepEqual(matchingFindings([wrongPeer], selected, "source"), []);
  const sameType = { ...issue, message: issue.message.replace("Type-3", "Type-2") };
  assert.deepEqual(matchingFindings([issue, sameType], selected, "source"), [sameType]);
});

test("allocator-only callback renumbering retains the owning method and nesting", async () => {
  const { matchingFindings } = await import(matcherUrl);
  const target = path.resolve("example/Page.ets"), rule = "@extrulesproject/long-method-check";
  const msg = (symbol: string) => `Method '${symbol}' is too long. (Current: 65 lines, Max: 50)`;
  const selected = { target, peers: [], report: [{ messages: [{
    rule, message: msg("%AM1$render"), line: 10, rangeStart: 10, rangeEnd: 30,
  }] }] };
  const issue = { supported: true, absolutePath: target, sourceSha256: "source",
    issueId: "23d3232a-faa3-4746-9a93-5ae9b7883507", rule, startLine: 12, endLine: 12,
    symbol: "%AM4$render", message: msg("%AM4$render"),
  };
  const inner = { ...issue, symbol: "%AM5$%AM4$render", message: msg("%AM5$%AM4$render") };
  assert.deepEqual(matchingFindings([issue, inner], selected, "source"), [issue]);
});
