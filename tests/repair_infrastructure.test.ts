import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { fixture, task } from "./helpers.js";
import { writeText } from "../src/utils.js";
import { intactCloneMember } from "../src/ide/scan.js";
import { matchingAbi, selectTestEndpoint, captureCrash, crashInventory } from "../src/device_diagnostics.js";
import { movedAccesses, cloneChecklist } from "../src/analysis/repair_evidence.js";
import { buildRepairPrompt } from "../src/prompts.js";

test("omitted clone windows need a unique unchanged method, correct owner and matching offset", () => {
  const a = "class Ledger {\n  add() {\n    this.sum += price;\n    publish(this.sum);\n  }\n}";
  const b = "// shifted\n" + a;
  const check = (text: string, symbol = "Ledger.add", start = 4) => intactCloneMember(a, text, symbol, 3, start, 1);
  assert.ok(check(b));
  assert.ok(!check(b, "Other.add"));
  assert.ok(!check(b, "Ledger.add", 5));
  assert.ok(!check(b.replace("publish", "report")));
  assert.ok(!check(b + "\n    this.sum += price;"));
  assert.ok(!check(b.replace("price", "total")));
});

test("a selected endpoint must match all installed libraries and remain a verified emulator", async t => {
  const root = fixture(t), env = { ARKTS_TEST_HDC_PORTS: "not-a-port,8123,8134" };
  for (const lib of ["account", "ui"]) writeText(path.join(root, "client/libs/arm64-v8a", lib + ".so"), "");
  const query = (_cmd: string, _dir: string, e: NodeJS.ProcessEnv) => async (args: string[]) =>
    args[0] === "list" ? (e.OHOS_HDC_SERVER_PORT === "8123" ? "one\ntwo" : "single") :
    e.OHOS_HDC_SERVER_PORT ? "arm64-v8a" : "x86_64";
  const choose = (confirmed: boolean) => selectTestEndpoint(process.execPath, root, env, ["client"], true, query,
    async () => confirmed ? "single" : undefined);
  assert.equal((await choose(true))?.port, "8134");
  assert.equal((await choose(false))?.matched, undefined);
  assert.deepEqual(Object.keys(env), ["ARKTS_TEST_HDC_PORTS"]);
  assert.equal(matchingAbi({ a: ["x86_64"], b: ["arm64-v8a"] }, ["x86_64","arm64-v8a"]), undefined);
});

test("collect only fresh stack lines for the tested bundle, with redaction and no shell metacharacters", async t => {
  const root = fixture(t), files = ["jscrash-org.sample-5-1.log", "cppcrash-org.samplex-4-3.log"];
  let calls = 0;
  const probe = async (args: string[]) => {
    if (args.includes("ls")) return files.join("\n");
    calls++;
    assert.equal(args.at(-1), "/data/log/faultlog/faultlogger/jscrash-org.sample-5-2.log");
    return "Process:org.sample\nReason: secret\nat main (Index.ets:8:3)\nOther private log";
  };
  const before = await crashInventory(probe, "device", "org.sample");
  assert.deepEqual(before, [files[0]]);
  files.push("jscrash-org.sample-5-2.log", "jscrash-org.sample-5-3;pwd.log");
  const run = (base?: string[]) => captureCrash(probe, "device", "org.sample", base, root, x => x.replace("secret", "***"));
  const result = await run(before);
  assert.equal(result.status, "captured");
  assert.equal(fs.readFileSync(result.file!, "utf8").trim(), "Reason: ***\nat main (Index.ets:8:3)");
  files.push("cppcrash-org.sample-4-4.log");
  assert.equal((await run(before)).status, "ambiguous");
  assert.equal((await run()).status, "unavailable");
  assert.equal(calls, 1);
});

test("edit budget reserves previous validation cost without modifying the scoring boundary", async () => {
  const { editBudget, sampleTiming } = await import(pathToFileURL(path.resolve("tools/e2e_test_skill_ver/case-timing.mjs")).href);
  const ready = { clockNs: 100n, workspaceId: "s" };
  for (const limit of [420000, 900000]) {
    const history = [{ action: "prepare", durationMs: 999999 }, { action: "validate-workspace", durationMs: limit / 2 }];
    const end = ready.clockNs + BigInt(limit) * 1000000n;
    const hint = editBudget(limit, ready, history, end - 10000000000n);
    assert.equal(hint.remainingMs, 10000);
    assert.ok(hint.reserveMs > limit/2 && hint.reserveMs < limit);
    assert.ok(hint.urgent && hint.editMs === 0);
    const row = { verdict: "PASS", workspaceId: "s", rollbackVerified: true, refactorLimitMs: limit };
    assert.ok(sampleTiming(row, 0n, end, ready).withinLimit);
    assert.ok(!sampleTiming(row, 0n, end + 1000000n, ready).withinLimit);
    assert.ok(!sampleTiming({ ...row, rollbackVerified: false }, 0n, end, ready).withinLimit);
  }
});

test("repair evidence follows a moved receiver and ignores local comments, strings and missing files", t => {
  const root = fixture(t), data = task(root);
  const filePath = "library/src/main/ets/State.ets";
  writeText(path.join(root,filePath), "class State {\n  transfer() {\n    a.key = row.key;\n    a.caption = row.caption;\n    // fake.example\n    log('row.password');\n  }\n}");
  const issue = { filePath, line: 2, rule: data.rule, message: "Method 'transfer' is feature-envious toward 'Row'" };
  const receiverEvidence = movedAccesses(data, [issue, { ...issue, filePath: "../outside.ets" }]);
  const prompt = buildRepairPrompt(data, {}, { stage:"smell", issues: [], receiverEvidence }, 1);
  assert.match(prompt, /transfer 对 row 的集中访问 \[key, caption\]/);
  assert.doesNotMatch(prompt, /password/);
});

test("cross-host repair checklist covers state and construction only when present", () => {
  const a = { filePath: "a.ets", source: "class View { static instance = 1 }" };
  assert.equal(cloneChecklist({contexts:[a,a]}).length,0);
  const advice = cloneChecklist({contexts:[a,{filePath:"b.ets",source:"@Builder paint() { Row() {} }"}]}).join(" ");
  assert.match(advice,/单例/);
  assert.match(advice,/点击时/);
});
