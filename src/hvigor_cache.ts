import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertUnlinkedPath } from "./cache_cleanup.js";
import { runCommand } from "./process.js";
import { hash, isFile, readJson, readJson5, writeJson, writeText } from "./utils.js";

// Optional, operator-provided cache. Never source a lockfile from the candidate.
export async function prepareHvigorCache(workspace: string, env: NodeJS.ProcessEnv) {
  const home = env.HVIGOR_USER_HOME, seed = env.ARKTS_HVIGOR_SEED;
  const pinned = env.ARKTS_HVIGOR_LOCK_SHA256;
  if (!home || !seed || !pinned) return "disabled";
  const deps = readJson5(path.join(workspace, "hvigor/hvigor-config.json5")).dependencies;
  if (!deps || !Object.keys(deps).length) return "empty";
  const pkg = readJson(path.join(seed, "package.json"));
  if (!isDeepStrictEqual(deps, pkg.dependencies)) return "different-dependencies";
  const id = createHash("sha256").update(workspace).digest("hex").slice(0, 32);
  const dest = path.join(home, "project_caches", id, "workspace");
  assertUnlinkedPath(dest);
  if (fs.existsSync(dest)) return "existing";
  const lock = path.join(seed, "pnpm-lock.yaml");
  // Parallel batches isolate HVIGOR_USER_HOME per project. Reuse only the
  // operator-selected tool and content store, never a project's node_modules.
  const tools = env.ARKTS_HVIGOR_SEED_HOME || home;
  const pnpm = path.join(tools, "wrapper/tools/node_modules/pnpm/bin/pnpm.cjs");
  if (!isFile(pnpm) || hash(lock) !== pinned) return "unverified";
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Windows pnpm links are absolute junctions. Install at their final path;
  // moving an installed tree leaves every junction pointing at the old root.
  fs.mkdirSync(dest);
  let ready = false;
  try {
    writeJson(path.join(dest, "package.json"), { dependencies: deps });
    writeText(path.join(dest, ".npmrc"), "store-dir=" + path.join(tools, "caches"));
    const copy = path.join(dest, "pnpm-lock.yaml");
    fs.copyFileSync(lock, copy);
    if (hash(copy) !== pinned) return "unverified";
    const clean: NodeJS.ProcessEnv = { ...env, npm_config_auto_install_peers: "false" };
    delete clean.DEVECO_CONFIG_CONTENT;
    delete clean.ARKTS_EVAL_KEY;
    const installed = await runCommand([process.execPath, pnpm, "install", "--offline",
      "--frozen-lockfile", "--ignore-scripts"], { cwd: dest, env: clean, timeoutSeconds: 45 });
    if (installed.code !== 0 || !Object.keys(deps).every(name =>
      isFile(path.join(dest, "node_modules", name, "package.json")))) return "unavailable";
    ready = true;
    return "installed";
  } finally {
    if (!ready && fs.existsSync(dest)) {
      assertUnlinkedPath(dest);
      fs.rmSync(dest, { recursive: true, force: true });
    }
  }
}
