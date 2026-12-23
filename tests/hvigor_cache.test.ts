import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { prepareHvigorCache } from "../src/hvigor_cache.js";
import { hash, writeJson, writeText } from "../src/utils.js";
import { fixture } from "./helpers.js";

test("Hvigor 只预装依赖完全匹配且锁文件已验证的缓存，不覆盖已有缓存", async t => {
  const root = fixture(t), home = path.join(root, "tools"), seed = path.join(root, "seed");
  const project = path.join(root, "project"), lock = path.join(seed, "pnpm-lock.yaml");
  const deps = { a: "1", b: "2" };
  writeJson(path.join(project, "hvigor/hvigor-config.json5"), { dependencies: deps });
  writeJson(path.join(seed, "package.json"), { dependencies: { a: "1" } });
  writeText(lock, "test");
  writeText(path.join(home, "wrapper/tools/node_modules/pnpm/bin/pnpm.cjs"), `
    const args = process.argv.slice(2);
    if (!["--offline", "--frozen-lockfile", "--ignore-scripts"].every(s => args.includes(s)) ||
        process.env.ARKTS_EVAL_KEY || process.env.DEVECO_CONFIG_CONTENT) process.exit(2);
    const fs = require("node:fs"), path = require("node:path");
    for (const name of ["a", "b"]) {
      const target = path.resolve("node_modules", ".pnpm", name);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "package.json"), "{}");
      fs.symlinkSync(target, path.resolve("node_modules", name), "junction");
    }
  `);
  const env = { ...process.env, ARKTS_EVAL_KEY: "secret", DEVECO_CONFIG_CONTENT: "secret",
    HVIGOR_USER_HOME: home, ARKTS_HVIGOR_SEED: seed, ARKTS_HVIGOR_LOCK_SHA256: hash(lock) };
  assert.equal(await prepareHvigorCache(project, env), "different-dependencies");
  writeJson(path.join(seed, "package.json"), { dependencies: { b: "2", a: "1" } });
  writeText(lock, "changed");
  assert.equal(await prepareHvigorCache(project, env), "unverified");
  assert(!fs.existsSync(path.join(home, "project_caches")));
  writeText(lock, "test");
  assert.equal(await prepareHvigorCache(project, env), "installed");
  const caches = path.join(home, "project_caches");
  const finalRoot = path.join(caches, fs.readdirSync(caches)[0], "workspace");
  assert(fs.existsSync(path.join(finalRoot, "node_modules", "a", "package.json")));
  assert.equal(await prepareHvigorCache(project, env), "existing");
});
