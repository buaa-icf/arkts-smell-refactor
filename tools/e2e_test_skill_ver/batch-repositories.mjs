import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
export const pins = Object.freeze({
  "agc-template-market-harmonyos-demos": "5a9ce01e89f72dd9c402df1ead5e9d8606bc79f6",
  applications_photos: "2136d479acb81ba9a2ba26e6221ec0afbd0e24c7",
  applications_settings: "cfe51ff0429624785ed6e190591f87af12ea2ec8",
});
const remote = name => "https://github.com/buaa-icf/" + name + ".git";

async function git(args, signal) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
  const { stdout } = await run("git", ["-c", "core.autocrlf=false", "-c", "core.longpaths=true", ...args],
    { env, windowsHide: true, signal, timeout: 15 * 60_000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
}

// Resolve every branch once, then fetch by object ID. A concurrent push must never
// silently substitute another revision. No URLs or refspecs come from the dataset.
async function mainCommit(url, signal) {
  const commit = (await git(["ls-remote", "--exit-code", url, "refs/heads/main"], signal)).split(/\s/)[0];
  if (!sha.test(commit)) throw new Error("无效的 main 提交：" + url);
  return commit;
}

async function parallel(items, action) {
  const results = await Promise.allSettled(items.map(action));
  const errors = results.filter(r => r.status === "rejected");
  if (errors.length) throw new Error(errors.map(r => r.reason.message).join("\n"));
  return results.map(r => r.value);
}

export function repoOptions(args, workspace, cases) {
  const lock = args["--repo-lock"];
  const mode = args["--repo-mode"]?.toLowerCase() ?? (lock ? "pinned" : workspace ? "local" : "latest");
  if (!["local", "pinned", "latest"].includes(mode)) throw new Error("无效的 RepoMode");
  if (lock && mode !== "pinned") throw new Error("RepoLock 仅适用于 Pinned");
  if (mode === "local" && !workspace) throw new Error("Local 需要 -Workspace 或 workspaceRoot");
  if (mode !== "local" && args["--workspace"]) throw new Error("自动同步与 -Workspace 不能同时使用");
  const names = [...new Set(cases.map(c => c.sourceProject))];
  if (mode !== "local") for (const name of names) {
    if (!Object.hasOwn(pins, name)) throw new Error("未登记的仓库 " + name + "，请指定 -Workspace 或 workspaceRoot");
  }
  return { mode, names, root: args["--repo-root"] || path.join(os.homedir(), ".arkts-batch"), lock };
}

export async function prepareRepositories(options, identity, signal, urlFor = remote) {
  const { root, names, mode, lock } = options;
  const pinned = lock ? JSON.parse(fs.readFileSync(lock, "utf8").replace(/^\uFEFF/, "")) : null;
  if (lock && (pinned?.schemaVersion !== 1 || pinned.samplesSha256 !== identity.samplesSha256 ||
      pinned.skillSourceDigest !== identity.skillSourceDigest || pinned.skillVersion !== identity.skillVersion))
    throw new Error("RepoLock 与当前数据集或 Skill 不匹配");
  const revisions = lock ? pinned.repositories : pins;
  if (mode === "pinned") for (const name of names) {
    if (typeof revisions?.[name] !== "string" || !sha.test(revisions[name]))
      throw new Error("缺少有效的完整提交号：" + name);
  }
  const latest = mode === "latest";
  console.log(latest ? "正在核对远端 main 提交..." : "正在准备固定版本...");
  const tips = latest ? await parallel([...names, "arkts-smell-refactor"],
    name => mainCommit(urlFor(name), signal)) : [];
  const repositories = Object.fromEntries(names.map((name, i) => [name, latest ? tips[i] : revisions[name]]));
  const toolMain = latest ? tips.at(-1) : null;
  if (latest && toolMain !== identity.toolCommit)
    console.warn("重构工具 main=" + toolMain + "，当前包提交=" + (identity.toolCommit || "未知") +
      "。本批沿用当前 Skill；可单独执行 -UpdateTool 构建最新版。");
  fs.mkdirSync(root, { recursive: true });
  const parent = fs.realpathSync(root);
  const cache = path.join(parent, "cache");
  fs.mkdirSync(cache, { recursive: true });
  if (fs.lstatSync(cache).isSymbolicLink()) throw new Error("仓库缓存不能是链接");
  const workspace = fs.mkdtempSync(path.join(parent, "w-"));
  const owned = [];
  async function cleanup() {
    for (const { args, dest } of owned) {
      try {
        // Never force-remove dirty trees. Interrupted batches need the original paths.
        await git([...args, "worktree", "remove", dest]);
      } catch (err) { console.warn("保留未清理的工程 " + dest + "：" + err.message); }
    }
    try { fs.rmdirSync(workspace); } catch { /* preserve any remaining files */ }
  }
  try {
    await parallel(names, async name => {
      const db = path.join(cache, name + ".git"), dest = path.join(workspace, name);
      const args = ["--git-dir=" + db];
      const commit = repositories[name];
      console.log("[仓库] " + name + " @ " + commit);
      if (!fs.existsSync(db)) await git(["init", "--bare", "--quiet", db], signal);
      if (fs.lstatSync(db).isSymbolicLink() ||
          await git([...args, "rev-parse", "--is-bare-repository"], signal) !== "true")
        throw new Error("无效的工具缓存：" + db);
      const ref = "refs/arkts/" + commit;
      const cached = await git([...args, "for-each-ref", "--format=%(objectname)", ref], signal);
      if (cached !== commit) {
        console.log("[下载] " + name + "，首次下载可能需要几分钟");
        await git([...args, "fetch", "--quiet", "--no-tags", "--depth=1", urlFor(name), commit + ":" + ref], signal);
      }
      if (await git([...args, "rev-parse", "--verify", ref + "^{commit}"], signal) !== commit)
        throw new Error("仓库版本不匹配：" + name);
      await git([...args, "worktree", "add", "--quiet", "--detach", dest, commit], signal);
      owned.push({ args, dest });
      if (await git(["-C", dest, "rev-parse", "HEAD"], signal) !== commit)
        throw new Error("检出版本不匹配：" + name);
    });
    return { workspace, repositories, toolMain, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
