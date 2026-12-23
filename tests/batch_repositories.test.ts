import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const { repoOptions, prepareRepositories } = await import(
  new URL("../../tools/e2e_test_skill_ver/batch-repositories.mjs", import.meta.url).href);
const { runBatch } = await import(new URL("../../tools/deveco-batch-100-runner.mjs", import.meta.url).href);
const name = "applications_photos";
const cases = [{ sourceProject: name }];
const identity = { samplesSha256: "data", skillVersion: "1", skillSourceDigest: "skill" };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const write = (p: string, s: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "batch git & "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const origin = path.join(dir, "origin"), root = path.join(dir, "cache root");
  fs.mkdirSync(origin);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c",
    "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false",
    ...args], { cwd: origin, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  const commit = (text: string) => {
    write(path.join(origin, "version"), text);
    git("add", ".");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const url = () => pathToFileURL(origin).href;
  return { dir, origin, root, commit, url, options: { names: [name], root, mode: "latest" } };
}

test("repo modes keep local workspaces offline and reject unsafe or conflicting inputs", () => {
  assert.equal(repoOptions({}, undefined, cases).mode, "latest");
  assert.equal(repoOptions({}, "existing", cases).mode, "local");
  assert.equal(repoOptions({ "--repo-lock": "lock" }, undefined, cases).mode, "pinned");
  assert.throws(() => repoOptions({ "--repo-mode": "Local" }, undefined, cases), /workspaceRoot/);
  assert.throws(() => repoOptions({ "--repo-mode": "Latest", "--workspace": "x" }, "x", cases), /Workspace/);
  assert.throws(() => repoOptions({ "--repo-mode": "Latest", "--repo-lock": "a" }, undefined, cases), /RepoLock/);
  for (const sourceProject of ["../repo", "constructor", "https://unknown", "other"])
    assert.throws(() => repoOptions({}, undefined, [{ sourceProject }]), /未登记/);
});

test("latest advances on a new batch only; pinned replays offline and dirty trees survive cleanup", async t => {
  const { dir, root, options, url, commit } = fixture(t);
  const old = commit("first");
  const a = await prepareRepositories(options, identity, undefined, url);
  assert.equal(a.repositories[name], old);
  const next = commit("second");
  const b = await prepareRepositories(options, identity, undefined, url);
  assert.notEqual(a.workspace, b.workspace);
  assert.equal(b.repositories[name], next);
  const version = (folder: string) => path.join(folder, name, "version");
  assert.equal(fs.readFileSync(version(a.workspace), "utf8"), "first");
  assert.equal(fs.readFileSync(version(b.workspace), "utf8"), "second");
  await b.cleanup();
  assert.ok(!fs.existsSync(b.workspace));
  const lock = path.join(dir, "repos.lock.json");
  const replay = { ...options, mode: "pinned", lock };
  const metadata = { ...identity, schemaVersion: 1, repositories: a.repositories };
  write(lock, JSON.stringify(metadata));
  const offline = () => { throw new Error("offline"); };
  await assert.rejects(prepareRepositories(options, identity, undefined, offline), /offline/);
  const c = await prepareRepositories(replay, identity, undefined, offline);
  assert.equal(fs.readFileSync(version(c.workspace), "utf8"), "first");
  await c.cleanup();
  for (const override of [{ samplesSha256: "different" }, { skillSourceDigest: "different" },
    { repositories: { [name]: "main" } }, { repositories: {} }]) {
    write(lock, JSON.stringify({ ...metadata, ...override }));
    await assert.rejects(prepareRepositories(replay, identity, undefined, offline), /不匹配|提交号/);
  }
  write(version(a.workspace), "user edit");
  await a.cleanup();
  assert.equal(fs.readFileSync(version(a.workspace), "utf8"), "user edit");
  assert.ok(fs.existsSync(path.join(root, "cache", name + ".git")));
});

test("prepare-only validates the actual selected tests, records commits, and blocks drift even when skipping preflight", async t => {
  const { origin, root, dir, commit, url } = fixture(t);
  const skill = path.join(dir, "skill"), dataset = path.join(dir, "samples.json");
  const out = path.join(dir, "out");
  write(path.join(skill, "scripts/run.mjs"), 'throw Error("unexpected launch")');
  write(path.join(skill, "package-manifest.json"), JSON.stringify({ version: "1", sourceDigest: "skill" }));
  write(path.join(origin, "build-profile.json5"), JSON.stringify({ modules: [{ name: "entry", srcPath: "./entry" }] }));
  write(path.join(origin, "hvigor/hvigor-config.json5"), "{}");
  const file = "entry/src/main/ets/Target.ets", source = "export function target(): number { return 1; }";
  const target = path.join(origin, file);
  write(target, source);
  const businessTest = path.join(origin, "entry/src/test/Target.test.ets");
  write(businessTest, "import { target } from '../main/ets/Target';\nit('target', 0, () => { expect(target()).assertEqual(1); });");
  const first = commit("baseline");
  write(dataset, JSON.stringify([{ filePath: name + "/" + file, sourceProject: name, testKind: "local-test",
    messages: [{ line: 1, rule: "@extrulesproject/long-method-check", message: "Long method" }],
    sourceFragments: [{ start: 1, end: 1, anchorLine: 1, anchor: source, digest: hash(source) }] }]));
  const host = { stateRoot: path.join(dir, "state"), endpoint: { host: "127.0.0.1", port: 0 },
    repoUrl: url, runDevecoCase() { assert.fail("model started"); } };
  const args = ["--dataset", dataset, "--repo-root", root, "--skill-dir", skill, "--output", out];
  assert.equal(await runBatch([...args, "--list"], { ...host, repoUrl: () => assert.fail("network") }), 0);
  assert.ok(!fs.existsSync(root));
  assert.equal(await runBatch([...args, "--prepare-only"], host), 0);
  const result = path.join(out, fs.readdirSync(out)[0]);
  const lock = JSON.parse(fs.readFileSync(path.join(result, "repos.lock.json"), "utf8"));
  assert.equal(lock.repositories[name], first);
  assert.equal(lock.skillSourceDigest, "skill");
  assert.match(fs.readFileSync(path.join(result, "inputs.json"), "utf8"), /Target.test.ets/);
  write(target, source + " // drift");
  commit("drift");
  await assert.rejects(runBatch([...args, "--skip-preflight"], host), /固定源码片段不匹配/);
  write(target, source);
  fs.unlinkSync(businessTest);
  commit("missing test");
  await assert.rejects(runBatch([...args, "--skip-preflight"], host), /No runnable/);
  assert.equal(await runBatch([...args, "--prepare-only", "--repo-lock", path.join(result, "repos.lock.json")],
    { ...host, repoUrl: () => assert.fail("network") }), 0);
});
