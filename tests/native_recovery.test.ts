import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { waitForBatchEmulator } from "../src/emulator_unsigned.js";
import { fixture } from "./helpers.js";
import type { Json } from "../src/models.js";
import { writeText } from "../src/utils.js";

const url = pathToFileURL(path.resolve("tools/e2e_test_skill_ver/deveco-host.mjs")).href;
function history(dir: string): Json[] {
  const tool = (name: string, state: object) => ({ type: "tool_use", sessionID: "s",
    part: { sessionID: "s", type: "tool", tool: name, callID: name, state: { status: "completed", ...state } } });
  return [
    tool("skill", { input: { name: "arkts-smell-refactor" }, metadata: { name: "arkts-smell-refactor", dir } }),
    tool("task", { input: { subagent_type: "general", prompt: "edit" } }),
    { type: "step_finish", sessionID: "s", part: { type: "step-finish", reason: "tool-calls" } },
    { type: "error", sessionID: "s", error: { name: "APIError", data: { message: "Cannot connect to API", isRetryable: true } } },
  ];
}

test("native resume accepts only a retryable connection loss after a completed edit in the same session", async t => {
  const { resumableEdit } = await import(url), events = history(fixture(t));
  assert.ok(resumableEdit(events, "s", true));
  assert.ok(!resumableEdit(events, "other", true));
  assert.ok(!resumableEdit(events, "s", null));
  for (const update of [{ isRetryable: false }, { statusCode: 429 }, { message: "Unauthorized" }]) {
    const altered = structuredClone(events);
    Object.assign(altered.at(-1)!.error!.data, update);
    assert.ok(!resumableEdit(altered, "s", true));
  }
  for (const change of [{ tool: "bash" }, { state: { status: "running" } }, { sessionID: "child" }]) {
    const altered = structuredClone(events);
    Object.assign(altered[1].part!, change);
    assert.ok(!resumableEdit(altered, "s", true));
  }
  assert.ok(!resumableEdit([...events, ...events], "s", true));
});

test("a retry never erases a mismatched history, a second error or a missing final stop", async t => {
  const { hostEvidence } = await import(url), dir = fixture(t), file = path.join(dir, "events");
  const prefix = history(dir).map(e => JSON.stringify(e));
  const stop = JSON.stringify({ type: "step_finish", sessionID: "s", part: { type: "step-finish", reason: "stop" } });
  const read = async (lines: string[], before = prefix) => {
    fs.writeFileSync(file, lines.join("\n"));
    return hostEvidence(file, dir, before);
  };
  const recovered = await read([...prefix, stop]);
  assert.ok(recovered.skillLoaded && !recovered.incomplete);
  assert.equal(recovered.taskCalls.length, 1);
  assert.ok((await read(prefix)).incomplete);
  assert.ok((await read([...prefix, prefix.at(-1)!, stop])).incomplete);
  assert.ok((await read([...prefix, stop], [])).incomplete);
  assert.ok((await read([...prefix, stop], ["{}", ...prefix.slice(1)])).incomplete);
});

test("each credential-configured host gets a private memory store, preserving existing sign-in otherwise", async t => {
  const { isolateHostData } = await import(url), root = fixture(t);
  const config = { provider: { service: { options: { apiKey: "fixture" } } } };
  const stores = new Set();
  for (const d of ["a", "b"]) {
    const env = { XDG_DATA_HOME: "shared" }, dir = path.join(root,d);
    fs.mkdirSync(dir);
    isolateHostData(env, config, "service/model", dir);
    assert.equal(path.dirname(env.XDG_DATA_HOME), dir);
    stores.add(env.XDG_DATA_HOME);
  }
  assert.equal(stores.size, 2);
  const env = { XDG_DATA_HOME: "login" };
  isolateHostData(env, config, "other/model", root);
  assert.equal(env.XDG_DATA_HOME, "login");
});

for (const again of [true, false]) test("native turn reattaches once and preserves its receipts, repeated error=" + again, async t => {
  const { runDevecoCase } = await import(url);
  const dir = fixture(t), project = path.join(dir, "project"), out = path.join(dir, "out");
  fs.mkdirSync(project);
  fs.mkdirSync(out);
  writeText(path.join(dir, "scripts/e2e_test_skill_ver/case-workflow.mjs"), "");
  const command = path.join(dir, process.platform === "win32" ? "host.cmd" : "host");
  const program = path.join(dir, "fake.cjs");
  writeText(program, [
    "const fs=require('fs'),args=process.argv.slice(2);",
    "if(args[0]==='debug')console.log(JSON.stringify(args[1]==='skill'?[{name:'arkts-smell-refactor',location:__dirname+'/SKILL.md'}]:{}));",
    "else { const input=fs.readFileSync(0,'utf8');fs.appendFileSync('turns',JSON.stringify({args,input})+'\\n'); }",
  ].join("\n"));
  writeText(command, process.platform === "win32" ? '@echo off\r\n"' + process.execPath + '" "' + program + '" %*\r\n' :
    "#!/bin/sh\nexec '" + process.execPath + "' '" + program + "' \"$@\"\n");
  if (process.platform !== "win32") fs.chmodSync(command, 0o755);
  const workspaceId = "aaaabbbb-cccc-dddd-eeee-aaaabbbbcccc";
  let reads = 0, starts = 0;
  const response = await runDevecoCase({
    project, outputDirectory: out, item: { ordinal: 1 }, launcher: path.join(dir, "scripts/launch.mjs"),
    runs: path.join(out, "runs"), recoveryToken: "fixture", command, nativeUI: true,
    batchEnv: { DEVECO_CONFIG_CONTENT: "{}" }, timeoutMs: 30_000, onSpawn() { starts++; },
  }, ({ env }: {env: NodeJS.ProcessEnv}) => ({
    child: { exitCode: 0 }, sessionId: "s", env, ready: async () => {
      const config = JSON.parse(env.DEVECO_CONFIG_CONTENT!);
      assert.equal(config.permission.external_directory, "allow");
      assert.equal(config.permission["*"], "allow");
      assert.equal(config.agent.general.tools["*"], true);
      return "http://127.0.0.1:1";
    },
    openWindow: async () => 0, closeWindow: async () => true,
    async *events() {
      const events = history(dir);
      if (++reads === 1) writeText(path.join(out, "workspace-ready.json"), JSON.stringify({
        workspaceId, clockNs: String(process.hrtime.bigint()), readyAt: new Date().toISOString(),
      }));
      yield* events;
      if (reads === 2) yield again ? events.at(-1) : {
        type: "step_finish", sessionID: "s", part: { type: "step-finish", reason: "stop" },
      };
    },
  }));
  assert.equal(starts, 2);
  assert.equal(reads, 2);
  assert.equal(response.timing.connectionRetries, 1);
  assert.equal(response.incomplete, again);
  assert.equal(!!response.connectionRetriesExhausted, again);
  assert.ok(fs.existsSync(path.join(out, "host-before-resume.jsonl")));
  const turns = fs.readFileSync(path.join(project, "turns"), "utf8").trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(turns[0].args.slice(-2), ["--session", "s"]);
  assert.deepEqual(turns[0].args, turns[1].args);
  assert.ok(turns[1].input.includes("submit " + workspaceId));
});

test("batch host and general default to automatic permissions without changing the caller or review policy", async () => {
  const { batchHostConfig } = await import(url);
  const config = { agent: { general: { model: "local" }, "arkts-review": { permission: "deny" } } };
  const original = structuredClone(config);
  const result = batchHostConfig(config, { provider: { secret: "do-not-copy" }, agent: { general: { permission: {} } } });
  for (const agent of [result, result.agent.general]) {
    assert.deepEqual(agent.permission, { "*": "allow", external_directory: "allow" });
    assert.deepEqual(agent.tools, { "*": true });
  }
  assert.equal(result.agent.general.model, "local");
  assert.equal(result.agent["arkts-review"].permission, "deny");
  assert.equal(result.provider, undefined);
  assert.deepEqual(config, original);
});

test("explicit DevEco permission restrictions take precedence over the batch defaults", async () => {
  const { batchHostConfig } = await import(url);
  const selected = { external_directory: { "private/*": "deny" }, edit: "ask" };
  const result = batchHostConfig({}, { permission: selected });
  assert.deepEqual(result.permission.external_directory, selected.external_directory);
  assert.equal(result.permission.edit, "ask");
  assert.equal(result.tools, undefined);
  assert.equal(result.agent, undefined);
  assert.deepEqual(batchHostConfig({}, { permission: "deny" }).permission, { "*": "deny" });
  const configured = { agent: { general: { permission: { bash: "deny" } } } };
  assert.deepEqual(batchHostConfig(configured).agent, configured.agent);
});

test("unsigned batch waits for a unique booted emulator and checks its identity again", async () => {
  let time = 0;
  async function run(...outputs: string[]) {
    time = 0;
    return waitForBatchEmulator(async () => outputs.shift(), async ms => { time += ms; }, () => time);
  }
  assert.ok(await run("[Empty]", "a", "emulator", "false", "a", "emulator", "true", "a"));
  assert.equal(time, 3000);
  assert.ok(!await run("a\nb")); assert.equal(time, 0);
  assert.ok(!await run("a", "physical")); assert.equal(time, 0);
  assert.ok(!await run("a", "emulator", "true", "b"));
  assert.ok(!await run("a", "emulator", "false", "b", "emulator", "true", "b"));
  assert.ok(!await run("[Empty]")); assert.equal(time, 45_000);
});
