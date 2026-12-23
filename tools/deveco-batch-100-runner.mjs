#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const moduleRoot = new URL(fs.existsSync(new URL("./e2e_test_skill_ver/case-evidence.mjs", import.meta.url))
  ? "./e2e_test_skill_ver/" : "../e2e_test_skill_ver/", import.meta.url);
const { ownedRuns, recoveryFacts, evaluateSession } = await import(new URL("case-evidence.mjs", moduleRoot));
const { runPreflight, runProjectQueue } = await import(new URL("batch-preflight.mjs", moduleRoot));
const { readWorkspaceReady, refactorLimitMs, sampleTiming } = await import(new URL("case-timing.mjs", moduleRoot));
const { fragmentEvidence } = await import(new URL("source-fragments.mjs", moduleRoot));
const { repoOptions, prepareRepositories } = await import(new URL("batch-repositories.mjs", moduleRoot));
const rules = new Set(["feature-envy", "long-method", "switch-statement", "code-clone-fragment"]
  .map(name => "@extrulesproject/" + name + "-check"));
// Keep the same source/config/resource boundary as Skill's frozen project snapshot.
const ignored = new Set([".git", ".idea", ".hvigor", ".homegraph", ".cache", ".test",
  "build", "coverage", "oh_modules", "node_modules", "report", "reports", ".preview", ".gradle"]);
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const existsFile = name => fs.statSync(name, { throwIfNoEntry: false })?.isFile();
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const slash = name => name.split(path.sep).join("/");
const samePath = (left, right) => typeof left === "string" && typeof right === "string" &&
  path.relative(left, right) === "";

const retryTimer = new Int32Array(new SharedArrayBuffer(4));
function retryMetadataOperation(action) {
  const delays = [10, 25, 50, 100, 200, 400, 800];
  for (let i = 0; ; i++) {
    try { return action(); }
    catch (err) {
      if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(err.code) || i >= delays.length) throw err;
      Atomics.wait(retryTimer, 0, 0, delays[i]);
    }
  }
}

function writeJson(file, value) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
    retryMetadataOperation(() => fs.renameSync(temporary, file));
  } catch (err) {
    try { retryMetadataOperation(() => fs.rmSync(temporary, { force: true })); } catch { /* retain original write error */ }
    throw err;
  }
}

function options(argv) {
  const switches = ["--list", "--recover", "--prepare-only", "--preflight-only", "--skip-preflight", "--signed", "--show-trace", "--native-ui"];
  const parameters = ["--repo-mode", "--repo-root", "--repo-lock", "--dataset", "--workspace", "--skill-dir", "--output", "--config", "--start", "--end",
    "--deveco", "--openharmony-sdk", "--model", "--timeout-seconds", "--jobs"];
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if ((!switches.includes(flag) && !parameters.includes(flag))
        || Object.hasOwn(values, flag)) throw new Error("未知或重复的参数 " + flag);
    if (switches.includes(flag)) values[flag] = true;
    else {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(flag + " 缺少参数");
      values[flag] = value;
    }
  }
  if (values["--recover"] && Object.keys(values).length > 1) throw new Error("--recover 单独使用，按中断日志恢复原任务");
  if (values["--timeout-seconds"] && (!/^\d+$/.test(values["--timeout-seconds"]) ||
      +values["--timeout-seconds"] < 1 || +values["--timeout-seconds"] > 2147483)) throw new Error("--timeout-seconds 无效");
  if (values["--jobs"] && (!/^\d+$/.test(values["--jobs"]) ||
      !Number.isSafeInteger(+values["--jobs"]) || +values["--jobs"] < 1))
    throw new Error("--jobs 必须是正整数");
  if (values["--list"] && values["--preflight-only"]) throw new Error("--list 不能与 --preflight-only 同时使用");
  if (values["--skip-preflight"] && (values["--preflight-only"] || values["--list"]))
    throw new Error("--skip-preflight 不能与 --preflight-only 或 --list 同时使用");
  if (values["--prepare-only"] && (values["--list"] || values["--preflight-only"]))
    throw new Error("--prepare-only 不能与 --list 或 --preflight-only 同时使用");
  return values;
}

function relativeName(value) {
  if (typeof value !== "string" || /[:\0]/.test(value) ||
      value.split(/[\\/]/).some(part => !part || part === "." || part === ".."))
    throw new Error("清单路径必须是安全的相对路径：" + value);
  return value.replaceAll("\\", "/");
}

function select(records, args) {
  if (!Array.isArray(records) || !records.length) throw new Error("样例清单必须是非空 JSON 数组");
  const cases = records.map((item, index) => {
    const filePath = relativeName(item?.filePath), source = relativeName(item.sourceProject);
    if (source.includes("/") || !filePath.startsWith(source + "/") ||
        !["local-test", "instrument-test"].includes(item.testKind) || item.messages?.length !== 1 ||
        typeof item.messages[0]?.message !== "string" || !rules.has(item.messages[0]?.rule) ||
        (item.messages[0].testKind && item.messages[0].testKind !== item.testKind))
      throw new Error("样例路径、异味或测试类型无效，序号 " + (index + 1));
    return { ...item, filePath, ordinal: index + 1 };
  });
  const first = Number(args["--start"] ?? 1), last = Number(args["--end"] ?? 0) || cases.length;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first ||
      last > cases.length || (args["--end"] && !/^\d+$/.test(args["--end"])))
    throw new Error(`序号范围无效；清单有 ${cases.length} 条，区间两端均包含在内`);
  return cases.slice(first - 1, last);
}

function inside(base, name) {
  const rel = path.relative(base, name);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

function targetUnder(workspace, name) {
  const target = path.resolve(workspace, relativeName(name));
  // Resolve every component; never silently rebind a dataset record via a junction.
  const canonical = fs.realpathSync(target);
  if (!samePath(canonical, target) || !inside(workspace, canonical) || !existsFile(canonical))
    throw new Error("样例指向链接、越界路径或非文件：" + target);
  return canonical;
}

export function locate(item, workspace) {
  const target = targetUnder(workspace, item.filePath), repo = path.join(workspace, item.sourceProject);
  let project = path.dirname(target);
  while (!(existsFile(path.join(project, "build-profile.json5")) &&
           existsFile(path.join(project, "hvigor/hvigor-config.json5")))) {
    if (samePath(project, repo)) throw new Error("找不到样例对应的 Harmony 工程：" + target);
    project = path.dirname(project);
  }
  const msg = item.messages[0], peers = [];
  const message = msg.message.replace(/(similar to\s+)(.+?\.(?:ets|ts))(?=(?:\s*>\s*[^:]+)?:(\d+)-(\d+))/gi,
    (_, prefix, other, start, end) => {
      const related = targetUnder(workspace, other);
      if (!inside(project, related)) throw new Error("克隆关联片段跨 Harmony 工程：" + other);
      peers.push({ path: related, start: Number(start), end: Number(end) });
      return prefix + slash(path.relative(project, related));
    });
  if (msg.rule.includes("code-clone") && !peers.length) throw new Error("克隆记录缺少可定位的对端：" + item.filePath);
  return { item, project, repo, target, peers, scanFiles: [...new Set([target, ...peers.map(p => p.path)])], report: [{
    filePath: slash(path.relative(project, target)), sourceProject: path.basename(project),
    commitHash: item.commitHash, testKind: item.testKind, messages: [{ ...msg, message, testKind: item.testKind }],
  }] };
}

function fileHash(file, buffer) {
  const hash = createHash("sha256"), fd = fs.openSync(file, "r");
  try {
    let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length)) > 0) hash.update(buffer.subarray(0, size));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

function baseline(root, expected, includeNamedSourceModules = true) {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
  let count = 0;
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const child = path.join(dir, name), stat = fs.lstatSync(child);
      if (ignored.has(name) && !(
        includeNamedSourceModules && stat.isDirectory() && ["report", "reports", "coverage"].includes(name) &&
        existsFile(path.join(child, "oh-package.json5")) &&
        (existsFile(path.join(child, "hvigorfile.ts")) || existsFile(path.join(child, "src/main/module.json5")))
      )) continue;
      if (stat.isSymbolicLink()) throw new Error("工程基线包含链接：" + child);
      if (stat.isDirectory()) visit(child);
      else if (stat.isFile()) {
        const name = slash(path.relative(root, child)), digest = fileHash(child, buffer);
        if (expected && expected[name] !== digest) throw new Error("实际业务文件与冻结候选不符：" + name);
        hash.update(JSON.stringify([name, digest]) + "\n");
        count++;
      }
    }
  }
  visit(root);
  if (expected && Object.keys(expected).length !== count) throw new Error("已应用工程的文件数与冻结候选不符");
  return hash.digest("hex");
}

function repositoryHead(repo) {
  // A worktree can use a .git file. A directory of unpacked sources can also sit
  // inside the experimenter's unrelated Git checkout, which must not supply its HEAD.
  if (!fs.existsSync(path.join(repo, ".git"))) return null;
  const check = spawnSync("git", ["-C", repo, "rev-parse", "--show-toplevel", "HEAD"],
    { windowsHide: true, encoding: "utf8" });
  if (check.status !== 0) return null;
  const [root, head] = check.stdout.trimEnd().split(/\r?\n/);
  return root && /^[a-f\d]{40}(?:[a-f\d]{24})?$/i.test(head) && samePath(fs.realpathSync(root), repo) ? head : null;
}

function launcher(explicit) {
  const dir = path.dirname(script);
  const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const locations = explicit ? [explicit] : [path.dirname(dir), dir, path.join(dir, "arkts-smell-refactor"),
    path.join(config, "deveco/skills/arkts-smell-refactor")];
  for (const root of locations) {
    const entry = path.resolve(root, "scripts/run.mjs");
    if (existsFile(entry)) return fs.realpathSync(entry);
  }
  throw new Error("找不到 Skill 的 scripts/run.mjs。请安装完整发行包或用 --skill-dir 指定解压后的 Skill 目录。");
}

async function lockDevice(endpoint) {
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once("error", err => reject(new Error("无法独占批量实验设备锁：" + err.message)));
    server.listen(endpoint, resolve);
  });
  return () => new Promise(resolve => server.close(resolve));
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== "ESRCH"; }
}

async function invoke(state, journal, command, flags = []) {
  const prefix = path.join(state.dir, `${++state.sequence}-${command}`);
  state.pending = { command, prefix };
  writeJson(journal, state);
  console.log(`[${state.ordinal}] ${command}`);
  const argv = [state.launcher, command, "--project", state.project, "--runs", state.runs,
    ...(state.config ? ["--config", state.config] : []), ...flags];
  const out = fs.openSync(prefix + ".json", "wx"), err = fs.openSync(prefix + ".log", "wx");
  let code;
  try {
    const child = spawn(process.execPath, argv, { cwd: state.dir, windowsHide: true, stdio: ["ignore", out, err],
      env: { ...process.env, ...state.batchEnv, ARKTS_BATCH_RECOVERY_TOKEN: state.recoveryToken ?? "" } });
    const closed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    state.pending.pid = child.pid;
    try { writeJson(journal, state); }
    finally { code = await closed; }
  } finally { fs.closeSync(out); fs.closeSync(err); }
  const receipt = readJson(prefix + ".json");
  if (receipt.command !== command || (receipt.projectRoot && !samePath(receipt.projectRoot, state.project)))
    throw new Error(command + " 返回了其他命令或工程的回执：" + prefix);
  if (receipt.result?.cleanup?.deferred) state.deferred = command;
  state.pending = null;
  writeJson(journal, state);
  if (!receipt.ok || ![0, 3].includes(code)) {
    const detail = receipt.result?.missing?.map(x => [x.name, x.reason, x.action].join(" — ")).join("\n");
    const error = new Error(command + " 失败：" + (detail || receipt.error?.message || prefix));
    if (command === "doctor" && receipt.result?.missing?.length === 1 &&
        receipt.result.missing[0].reasonCode === "MODEL_CATALOG_TIMEOUT") error.code = "MODEL_CATALOG_TIMEOUT";
    throw error;
  }
  const failed = (receipt.result.result?.verdict && receipt.result.result.verdict !== "PASS") ||
    receipt.result.transaction?.state === "CONFLICT";
  if (code !== (failed ? 3 : 0)) throw new Error(command + " 退出码与回执不一致：" + prefix);
  return receipt;
}

async function finish(state, journal) {
  if (!state.task || state.finished) return;
  const { result } = await invoke(state, journal, "finish", ["--task", state.task]);
  if (result.state !== "FINISHED" || result.taskHandle !== state.task) throw new Error("任务收尾回执不匹配");
  for (const warning of result.warnings ?? []) console.warn(warning);
  state.finished = true;
  writeJson(journal, state);
}

async function restore(state, journal) {
  if (state.deferred || state.pending) throw new Error("子进程状态未确认；请确认编辑、构建及设备进程均已结束后运行 --recover");
  // The host may have written a transaction even if its final message/receipt was lost.
  const facts = state.version === 2 ? recoveryFacts(state, ownedRuns(state)) : null;
  const ids = facts ? facts.transactions.filter(tx => tx.state !== "ROLLED_BACK")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(tx => tx.candidateId)
    : (state.applyIntent ? [state.applyIntent] : []);
  for (const id of ids) {
    const flags = ["--candidate", id];
    const saved = (await invoke(state, journal, "restore", flags)).result;
    if (saved.candidate?.candidateId !== id || !samePath(saved.candidate.originalRoot, state.project))
      throw new Error("恢复回执与待回滚候选不符");
    if (saved.transaction && saved.transaction.state !== "ROLLED_BACK") {
      const { result } = await invoke(state, journal, "rollback", [...flags, "--confirm", id]);
      if (result.transaction?.state !== "ROLLED_BACK" || result.transaction.candidateId !== id)
        throw new Error("回滚未完成：" + JSON.stringify(result.transaction?.conflicts ?? []));
    }
  }
  if (facts) {
    for (const task of facts.tasks) {
      state.task = task;
      const file = path.join(state.runs, task, "task-lifecycle.json");
      state.finished = existsFile(file) && readJson(file).state === "FINISHED";
      await finish(state, journal);
    }
  } else await finish(state, journal);
  const restored = baseline(state.project, undefined, state.includeNamedSourceModules === true);
  if (restored !== state.baseline)
    throw new Error("工程文件与实验前基线不一致；保留现场与日志，请检查可能的并发修改");
  return restored;
}

// Only used after the operator has confirmed that the case's build, agent and
// device processes have stopped. A dead owner alone says nothing about children.
function recoverBackendRecords(state) {
  if (!samePath(state.runs, path.join(state.dir, "runs")) || inside(state.project, state.dir) ||
      !samePath(fs.realpathSync(state.dir), state.dir))
    throw new Error("恢复记录目录不符，保留现场：" + state.dir);
  if (!fs.existsSync(state.runs)) return;
  const manual = file => {
    const instructions = file.endsWith(".lock")
      ? "仅在人工确认锁属于本次中断且相关进程均已退出后，把该锁改名留档，再运行 --recover。"
      : path.basename(file) === "session.json"
        ? "核对本条样例的 projectRoot、taskHandle 和日志；确认相应进程均已退出后，备份该文件，将该条中断记录的 RUNNING 改为 INTERRUPTED，再运行 --recover。"
        : "核对日志中的原始案例目录并恢复正确目录，随后运行 --recover。";
    return new Error(`无法确认该记录属于中断样例，保持原状：${file}。${instructions}`);
  };
  function regular(file, directory = false) {
    const stat = fs.lstatSync(file);
    if (!(directory ? stat.isDirectory() : stat.isFile()) || !samePath(file, fs.realpathSync(file)))
      throw manual(file);
  }
  regular(state.runs, true);
  const records = [];
  function legacyValidationToken(file, row) {
    const workspace = path.dirname(file), run = row?.runDirectory;
    if (path.basename(file) !== ".validate.lock" || typeof run !== "string" ||
        !samePath(path.dirname(run), state.runs) || !uuid.test(path.basename(run))) return undefined;
    const ownerFile = path.join(run, "session.json"), workspaceFile = path.join(workspace, "workspace.json");
    regular(run, true);
    regular(ownerFile);
    regular(workspaceFile);
    const owner = readJson(ownerFile), manifest = readJson(workspaceFile);
    if (owner.pid === row.pid && owner.method === "task.validateWorkspace" &&
        ["RUNNING", "INTERRUPTED"].includes(owner.state) && owner.runId === path.basename(run) &&
        samePath(owner.projectRoot, state.project) && samePath(manifest.originalRoot, state.project) &&
        manifest.workspaceId === path.basename(workspace) && manifest.taskHandle === owner.taskHandle)
      return owner.batchRecoveryToken;
  }
  function stale(file, session = false) {
    regular(file);
    const text = fs.readFileSync(file, "utf8");
    let row;
    try { row = JSON.parse(text); } catch { throw manual(file); }
    if (session && row?.state !== "RUNNING") return;
    if (!uuid.test(state.recoveryToken ?? "") || !Number.isSafeInteger(row?.pid) || row.pid < 1 ||
        (row.batchRecoveryToken ?? (!session ? legacyValidationToken(file, row) : undefined)) !== state.recoveryToken)
      throw manual(file);
    if (processAlive(row.pid)) throw new Error(`相关进程仍在运行或不可检查（PID ${row.pid}），未处理：${file}`);
    if (session && (!samePath(row.projectRoot, state.project) || row.runId !== path.basename(path.dirname(file)) ||
        !["scan.start", "task.prepare", "task.openWorkspace", "task.validateWorkspace", "task.execute", "task.validateCandidate", "task.validateApplied"].includes(row.method) ||
        (state.version === 1 && state.task && row.taskHandle && row.taskHandle !== state.task))) throw manual(file);
    records.push({ file, text, row, session });
  }
  for (const name of [".operation.lock", ".apply.lock"]) {
    const file = path.join(state.runs, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) stale(file);
  }
  for (const id of fs.readdirSync(state.runs).filter(id => uuid.test(id))) {
    const run = path.join(state.runs, id);
    regular(run, true);
    const file = path.join(run, "session.json");
    if (fs.lstatSync(file, { throwIfNoEntry: false })) stale(file, true);
    const workspaceLock = path.join(run, ".validate.lock");
    if (fs.lstatSync(workspaceLock, { throwIfNoEntry: false })) stale(workspaceLock);
  }
  // Inspect all owners before changing any record. Keep the old locks until the
  // identified sessions are retired. Recheck contents in case of manual recovery.
  for (const { file, text, row, session } of records.sort((a, b) => Number(b.session) - Number(a.session))) {
    regular(file);
    if (fs.readFileSync(file, "utf8") !== text || processAlive(row.pid)) throw manual(file);
    if (session) writeJson(file, { ...row, state: "INTERRUPTED", recoveredAt: new Date().toISOString() });
    else fs.unlinkSync(file);
  }
}

async function recover(journal) {
  if (!existsFile(journal)) throw new Error("当前用户没有待恢复的批量实验");
  const state = readJson(journal);
  if (![1, 2].includes(state.version) || !path.isAbsolute(state.project) || !path.isAbsolute(state.dir))
    throw new Error("无法识别恢复日志：" + journal);
  for (const pid of [state.pending?.pid, state.pending?.serverPid])
    if (processAlive(pid)) throw new Error("命令进程仍在运行，PID " + pid);
  recoverBackendRecords(state);
  // A runner may die between prepare returning and recording its handle. The runs directory
  // belongs to this single case, so only this invocation's prepared task can be recovered.
  if (state.version === 1 && !state.task && fs.existsSync(state.runs)) {
    const prepared = fs.readdirSync(state.runs).filter(id =>
      uuid.test(id) && existsFile(path.join(state.runs, id, "prepared.json")));
    if (prepared.length > 1) throw new Error("同一样例下存在多个准备任务，需人工核对：" + state.runs);
    if (prepared.length) {
      const id = prepared[0], run = path.join(state.runs, id);
      const session = readJson(path.join(run, "session.json")), manifest = readJson(path.join(run, "prepared.json"));
      if (!uuid.test(state.recoveryToken ?? "") || session.batchRecoveryToken !== state.recoveryToken ||
          session.method !== "task.prepare" || session.runId !== id || manifest.taskHandle !== id ||
          !samePath(session.projectRoot, state.project) || !samePath(manifest.originalRoot, state.project))
        throw new Error("无法确认准备记录属于中断样例，未清理；请核对本条 prepare 回执与任务目录：" + run);
      state.task = id;
    }
  }
  state.pending = null;
  state.deferred = null;
  writeJson(journal, state);
  const restoredSha256 = await restore(state, journal);
  writeJson(path.join(state.dir, "recovery.json"), {
    ordinal: state.ordinal, rollbackVerified: true, baselineSha256: state.baseline, restoredSha256,
  });
  retryMetadataOperation(() => fs.unlinkSync(journal));
  console.log("中断样例已完成恢复与基线核验：" + state.dir);
}

async function runCase(selected, setup, signal) {
  const caseStart = process.hrtime.bigint(), startedAt = new Date().toISOString();
  const { item, project, target, repo, report } = selected;
  const dir = path.join(setup.output, String(item.ordinal).padStart(3, "0"));
  fs.mkdirSync(dir);
  const baselineSha256 = setup.checkSource(project);
  const batchEnv = setup.environment(project);
  const state = { version: 2, ordinal: item.ordinal, recoveryToken: randomUUID(), dir, runs: path.join(dir, "runs"),
    project, launcher: setup.launcher, config: setup.config, sequence: 0, batchEnv,
    includeNamedSourceModules: true, baseline: baselineSha256 };
  const info = { ordinal: item.ordinal, filePath: item.filePath, rule: item.messages[0].rule, testKind: item.testKind,
    refactorLimitMs: refactorLimitMs(item.messages[0]),
    commitHash: item.commitHash, gitHead: repositoryHead(repo), baselineSha256: state.baseline,
    sourceSha256: fileHash(target, Buffer.allocUnsafe(65536)), project, startedAt, devecoRunDurationMs: null };
  const journal = setup.journal;
  const reportFile = path.join(dir, "input.json");
  writeJson(reportFile, report);
  writeJson(path.join(dir, "sample.json"), info);
  writeJson(journal, state);
  try {
    info.fragmentProof = fragmentEvidence(selected);
    writeJson(path.join(dir, "source-fragments.json"), info.fragmentProof);
    const doctor = await invoke(state, journal, "doctor");
    if (doctor.result.verdict !== "PASS" || doctor.result.stop !== false) throw new Error("预检未通过");
    signal.throwIfAborted();
    state.pending = { command: "deveco run" };
    writeJson(journal, state);
    console.log(`[${state.ordinal}] deveco run`);
    const hostStart = performance.now();
    let host;
    try {
      host = await setup.runDevecoCase({
        project, item, target, runs: state.runs, recoveryToken: state.recoveryToken, launcher: state.launcher,
        reportFile, fragmentProof: info.fragmentProof, preflightSkipped: setup.preflightSkipped,
        config: state.config, batchEnv, outputDirectory: dir, signal, command: setup.command,
        timeoutMs: setup.timeoutMs, model: setup.model, nativeUI: setup.nativeUI,
        onSpawn(pid) { state.pending.pid = pid; writeJson(journal, state); },
        onServerSpawn(pid) { state.pending.serverPid = pid; writeJson(journal, state); },
      });
    } finally {
      info.devecoRunDurationMs = Math.round(performance.now() - hostStart);
    }
    info.hostSessionId = host.sessionId;
    if (host.timing?.connectionRetries) info.connectionRetries = host.timing.connectionRetries;
    info.hostLog = host.eventsFile;
    info.subagentCount = host.taskCalls?.length ?? 0;
    if ((host.timedOut || host.stopped) && !host.treeStopped) state.deferred = "deveco run";
    else state.pending = null;
    writeJson(journal, state);
    const rows = ownedRuns(state);
    if (rows.some(row => row.state === "RUNNING" || fs.existsSync(path.join(row.dir, ".validate.lock"))) ||
        [".operation.lock", ".apply.lock"].some(name => fs.existsSync(path.join(state.runs, name))))
      state.deferred = "unfinished Skill operation";
    if (rows.some(row => {
      const cleanup = path.join(row.dir, "cache-cleanup.json");
      const finished = row.taskHandle && path.join(state.runs, row.taskHandle, "task-lifecycle.json");
      return existsFile(cleanup) && readJson(cleanup).deferred && (!finished || !existsFile(finished) || readJson(finished).state !== "FINISHED");
    })) state.deferred = "deferred Skill cleanup";
    if (state.deferred && host.timedOut && host.treeStopped && !signal.aborted) {
      writeJson(journal, state);
      // The same ownership and PID checks used by --recover apply before any
      // interrupted record is retired. An unconfirmed process still stops the batch.
      recoverBackendRecords(state);
      state.deferred = null;
    }
    writeJson(journal, state);
    if (state.deferred) throw new Error("外层会话或后端子进程尚未确认结束，请核对本条日志后运行 -Recover");
    if (host.connectionRetriesExhausted && host.skillLoaded && host.treeStopped &&
        host.incomplete && !host.stopped && !host.timedOut && !signal.aborted) {
      info.verdict = "BLOCKED";
      info.reason = "DevEco 模型端点续接失败，已用尽本条连接重试";
      return info; // finally must restore and verify the baseline before dispatch continues.
    }
    if (host.timedOut && host.treeStopped && !signal.aborted) {
      info.verdict = "INCOMPLETE";
      info.reason = host.reason || "当前 DevEco 会话超过运行时限";
      return info;
    }
    if (host.sessionCancelled && host.skillLoaded && host.treeStopped && !host.stopped && !host.timedOut && !signal.aborted) {
      info.verdict = "INCOMPLETE";
      info.reason = host.reason || "当前 DevEco 会话已取消";
      return info;
    }
    if (host.code !== 0 || host.timedOut || host.stopped || host.incomplete)
      throw new Error(host.reason || "DevEco 会话未正常结束，详见宿主日志");
    try {
      Object.assign(info, evaluateSession(state, selected, info, host, candidate => {
        if (!candidate.changes?.length || !candidate.afterFiles) throw new Error("PASS 候选没有可核验的实际改动");
        info.appliedSha256 = baseline(project, candidate.afterFiles);
      }));
    } catch (err) {
      // A completed model session may omit a required step. Record this sample and
      // continue the range only after restoring the transaction and checking the baseline.
      info.verdict = "INCOMPLETE";
      info.reason = err.message;
    }
  } catch (err) {
    // A spawn error before a PID was assigned has no running host process to leave behind.
    if (state.pending?.command === "deveco run" && !state.pending.pid && !state.pending.serverPid) state.pending = null;
    info.verdict = "BLOCKED";
    info.reason = err.message;
    if (err.code !== "MODEL_CATALOG_TIMEOUT" || signal.aborted) info.stopReason = err.message;
  } finally {
    try {
      info.restoredSha256 = await restore(state, journal);
      info.rollbackVerified = true;
    } catch (err) {
      info.rollbackVerified = false;
      info.recoveryError = err.message;
    }
    info.completedAt = new Date().toISOString();
    const completed = process.hrtime.bigint();
    Object.assign(info, sampleTiming(info, caseStart, completed, readWorkspaceReady(dir)));
    writeJson(path.join(dir, "result.json"), info);
    if (info.rollbackVerified) retryMetadataOperation(() => fs.unlinkSync(journal));
  }
  return info;
}

// Only select tests. No SDK, model, emulator or timed candidate execution here.
async function checkInputs(selected, output, signal) {
  const dist = fs.existsSync(new URL("../runtime/dist/test_plan.js", import.meta.url))
    ? "../runtime/dist/" : "../dist/";
  const load = file => import(new URL(dist + file + ".js", import.meta.url));
  const [{ normalizeIssues }, { taskForScannedIssue }, { buildTestPlan }] =
    await Promise.all(["ide/scan", "ide/candidates", "test_plan"].map(load));
  const errors = [], checks = [];
  for (const sample of selected) {
    signal.throwIfAborted();
    const { item, project, report } = sample;
    try {
      const proof = fragmentEvidence(sample);
      const [issue] = normalizeIssues(report, project);
      const dir = path.join(output, "inputs", String(item.ordinal));
      fs.mkdirSync(dir, { recursive: true });
      const task = taskForScannedIssue({ ...issue, rawMessage: { ...issue.rawMessage, testKind: item.testKind } },
        project, project, path.join(dir, "input.json"));
      writeJson(path.join(dir, "task.json"), task);
      const plan = buildTestPlan(dir, project);
      checks.push({ ordinal: item.ordinal, files: proof.files, tests: plan.jobs.map(j => ({
        kind: j.kind, module: j.modulePath, files: j.testFiles,
      })) });
    } catch (err) { errors.push({ ordinal: item.ordinal, file: item.filePath, error: err.message }); }
    await new Promise(resolve => setImmediate(resolve));
  }
  writeJson(path.join(output, "inputs.json"), { checks, errors });
  if (errors.length) throw new Error("批次输入不兼容，详见 inputs.json：" +
    errors.map(e => "#" + e.ordinal + " " + e.error).join("；"));
  console.log("源码片段和业务测试计划已核对：" + checks.length + " 条");
}

export async function runBatch(argv, testHost = {}) {
  const args = options(argv);
  const base = testHost.stateRoot ?? path.join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME ||
    path.join(os.homedir(), ".local", "state"), "arkts-smell-refactor", "batch");
  const legacyJournal = path.join(base, "active-case.json");
  const activeCases = path.join(base, "active-cases");
  const preflightMarker = path.join(base, "active-preflight.json");
  const journals = () => [
    ...(existsFile(legacyJournal) ? [legacyJournal] : []),
    ...(fs.existsSync(activeCases) ? fs.readdirSync(activeCases).filter(name => /^\d+\.json$/.test(name))
      .map(name => path.join(activeCases, name)) : []),
  ];
  let cases, dataset, datasetDigest, workspacePath, repos, samplesSha256, managed;
  if (!args["--recover"]) {
    if (!args["--dataset"]) throw new Error("请用 --dataset 指定 JSON 清单");
    dataset = fs.realpathSync(args["--dataset"]);
    const data = fs.readFileSync(dataset);
    datasetDigest = createHash("sha256").update(data).digest("hex");
    const manifest = JSON.parse(data.toString("utf8").replace(/^\uFEFF/, ""));
    const records = Array.isArray(manifest) ? manifest : manifest?.samples;
    cases = select(records, args);
    samplesSha256 = createHash("sha256").update(JSON.stringify(records)).digest("hex");
    if (args["--list"]) {
      for (const item of cases) console.log(`${item.ordinal}\t${item.testKind}\t${item.messages[0].rule}\t${item.filePath}`);
      return 0;
    }
    workspacePath = args["--workspace"];
    if (!workspacePath && typeof manifest.workspaceRoot === "string" && manifest.workspaceRoot.trim())
      workspacePath = path.resolve(path.dirname(dataset), manifest.workspaceRoot);
    repos = repoOptions(args, workspacePath, cases);
  }
  // A single loopback listener serializes independent runners, regardless of cwd or user.
  const endpoint = testHost.endpoint ?? { host: "127.0.0.1", port: 49731, exclusive: true };
  const unlock = await lockDevice(endpoint);
  const controller = new AbortController();
  let stopping = false, device;
  const stop = () => { stopping = true; controller.abort(); console.warn("正在停止外层会话，核对事务并回滚后结束批测。"); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (args["--recover"]) {
      const pending = journals(), marker = existsFile(preflightMarker);
      if (!pending.length && !marker) throw new Error("当前用户没有待恢复的批量实验");
      if (marker) {
        const record = readJson(preflightMarker);
        if (record.version !== 1 || !Array.isArray(record.active))
          throw new Error("无法识别批量预检恢复日志：" + preflightMarker);
        if (record.active.some(({ pid }) => processAlive(pid)))
          throw new Error("预检进程仍在运行，保留预检记录：" + preflightMarker);
        fs.unlinkSync(preflightMarker);
        console.log("已确认预检进程退出，保留预检证据：" + record.output);
      }
      for (const journal of pending) await recover(journal);
      return 0;
    }
    if (existsFile(preflightMarker) || journals().length)
      throw new Error("上次批测未完成。确认相关进程已停止后运行 --recover：" + base);
    const entry = launcher(args["--skill-dir"]);
    const pkg = path.resolve(path.dirname(entry), "../package-manifest.json");
    const bundle = existsFile(pkg) ? readJson(pkg) : {};
    const identity = { toolCommit: bundle.toolCommit ?? null, skillVersion: bundle.version ?? null,
      skillSourceDigest: bundle.sourceDigest ?? null, samplesSha256, datasetSha256: datasetDigest };
    if (repos.mode !== "local") {
      managed = await prepareRepositories(repos, identity, controller.signal, testHost.repoUrl);
      workspacePath = managed.workspace;
    }
    const workspace = fs.realpathSync(workspacePath);
    const selected = cases.map(item => locate(item, workspace));
    const config = args["--config"] ? fs.realpathSync(args["--config"]) : undefined;
    const outputParent = path.resolve(args["--output"] || path.join(base, "results"));
    const canonical = name => fs.existsSync(name) ? fs.realpathSync(name) : path.join(canonical(path.dirname(name)), path.basename(name));
    const actualParent = canonical(outputParent);
    if (selected.some(({ project }) => inside(project, actualParent) || inside(project, canonical(base))))
      throw new Error("日志和运行证据目录必须位于被测 Harmony 工程外");
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(actualParent, { recursive: true });
    const output = fs.mkdtempSync(path.join(actualParent, "batch-"));
    console.log("批量实验目录：" + output);
    const settings = path.resolve(path.dirname(entry), "../settings.json");
    const command = args["--deveco"] || (config && readJson(config).deveco) ||
      (existsFile(settings) && readJson(settings).deveco) || "deveco";
    const model = args["--model"], timeoutMs = +args["--timeout-seconds"] * 1000 || undefined;
    const jobs = +(args["--jobs"] ?? 1), unsigned = !args["--signed"];
    const skipPreflight = args["--skip-preflight"] === true;
    const openHarmonySdk = args["--openharmony-sdk"] && fs.realpathSync(args["--openharmony-sdk"]);
    if (openHarmonySdk && !fs.statSync(openHarmonySdk).isDirectory())
      throw new Error("OpenHarmony SDK 根路径必须为目录：" + openHarmonySdk);
    const repositories = managed?.repositories ?? Object.fromEntries(repos.names.map(name =>
      [name, repositoryHead(path.join(workspace, name))]));
    const repoLock = { schemaVersion: 1, mode: repos.mode, ...identity, repositories,
      toolMain: managed?.toolMain ?? null, options: { first: cases[0].ordinal, last: cases.at(-1).ordinal,
        jobs, unsigned, skipPreflight, model, nativeUI: !!args["--native-ui"], timeoutMs } };
    writeJson(path.join(output, "repos.lock.json"), repoLock);
    if (managed || args["--prepare-only"]) {
      await checkInputs(selected, output, controller.signal);
      if (args["--prepare-only"]) return 0;
    }
    const sources = new Map();
    for (const item of selected)
      if (!sources.has(item.project)) sources.set(item.project, baseline(item.project));
    const checkSource = project => {
      const expected = sources.get(project);
      if (baseline(project) !== expected) throw new Error("工程与批测启动时的源码基线不一致：" + project);
      return expected;
    };
    const environment = project => {
      const env = { ARKTS_EMULATOR_UNSIGNED: unsigned ? "1" : "0",
        ARKTS_BATCH_DEVICE_LOCK: path.join(output, "device.lock"),
        ...(openHarmonySdk ? { OHOS_BASE_SDK_HOME: openHarmonySdk } : {}),
        ...(args["--deveco"] ? { ARKTS_BATCH_DEVECO: command } : {}) };
      if (jobs > 1) {
        const id = createHash("sha256").update(project).digest("hex").slice(0, 12);
        env.HVIGOR_USER_HOME = path.join(output, "hvigor", id);
        fs.mkdirSync(env.HVIGOR_USER_HOME, { recursive: true });
      }
      return env;
    };
    const results = [];
    const summary = { mode: "deveco-run-e2e", repoMode: repos.mode, repositories, command, model, dataset, datasetSha256: datasetDigest, workspace,
      first: cases[0].ordinal, last: cases.at(-1).ordinal, skillDirectory: path.dirname(path.dirname(entry)),
      skillVersion: bundle.version ?? null, skillSourceDigest: bundle.sourceDigest ?? null, jobs, unsigned,
      nativeUI: args["--native-ui"] === true,
      timing: { refactorStart: "workspace-ready", end: "rollback-verified", withinLimit: 0 },
      ...(skipPreflight ? { preflight: { skipped: true, passed: null } } : {}),
      completedRange: false, stopReason: null, results };
    const save = () => writeJson(path.join(output, "summary.json"), summary);
    save();
    if (args["--show-trace"]) {
      try {
        const { openTraceWindow } = await import(new URL("watch-trace.mjs", moduleRoot));
        openTraceWindow(output);
      } catch (error) {
        console.warn("无法打开 trace 窗口：" + error.message);
      }
    }
    // This is resource admission, independent of expensive baseline preflight.
    // Mixes of local and instrument tests can only be finalized after edits.
    const dependent = new Set();
    if (unsigned) {
      const runtime = fs.existsSync(new URL("../runtime/dist/batch_device.js", import.meta.url))
        ? "../runtime/dist/" : "../dist/";
      const { needsDevice, batchDevice } = await import(new URL(runtime + "batch_device.js", import.meta.url));
      const inventory = new Map();
      for (const sample of selected) {
        const { project, item } = sample;
        if (!inventory.has(project)) inventory.set(project, needsDevice(project, "local-test"));
        if (item.testKind !== "local-test" || inventory.get(project)) dependent.add(sample);
      }
      if (dependent.size) {
        const tools = config ? readJson(config) : existsFile(settings) ? readJson(settings) : {};
        try {
          device = (testHost.batchDevice ?? batchDevice)(output, controller.signal, tools.hvigor, tools.studio);
          summary.device = { dependent: [...dependent].map(s => s.item.ordinal), log: "device.jsonl" };
          if (!await device.ready()) {
            summary.stopReason = device.reason || "操作中断";
            save();
            return 3;
          }
          device.monitor();
          save();
        } catch (error) {
          summary.stopReason = "设备检查失败 " + error.message;
          save();
          return 3;
        }
      }
    }
    if (skipPreflight) {
      console.log("批量自检：已跳过。每条样例仍核对固定源码片段并执行候选验收。");
    } else {
      const preflight = await runPreflight(selected, { output, launcher: entry, config, jobs,
        marker: preflightMarker, stopping: () => stopping, writeJson, checkSource, environment });
      summary.preflight = { passed: preflight.passed, stage: preflight.stage, evidence: preflight.file };
      summary.stopReason = preflight.stopReason ?? null;
      save();
      if (!preflight.passed) return 3;
      if (args["--preflight-only"]) return 0;
    }
    fs.mkdirSync(activeCases, { recursive: true });
    const runDevecoCase = testHost.runDevecoCase ?? (await import(new URL("deveco-host.mjs", moduleRoot))).runDevecoCase;
    await runProjectQueue(selected, jobs, () => stopping || !!summary.stopReason, async sample => {
      if (dependent.has(sample) && !await device.ready()) {
        summary.stopReason ??= device.reason || "操作中断";
        save();
        return;
      }
      if (stopping || summary.stopReason) return;
      const journal = path.join(activeCases, String(sample.item.ordinal) + ".json");
      const result = await runCase(sample, { launcher: entry, output, config, journal, command, model, timeoutMs,
        runDevecoCase, environment, checkSource, nativeUI: summary.nativeUI,
        preflightSkipped: skipPreflight }, controller.signal);
      results.push(result);
      results.sort((a, b) => a.ordinal - b.ordinal);
      summary.timing.withinLimit += Number(result.withinLimit);
      summary.stopReason ??= result.recoveryError || result.stopReason || (stopping ? "操作中断" : null);
      summary.completedRange = !summary.stopReason && results.length === selected.length;
      save();
      console.log(`[${result.ordinal}] ${result.verdict} refactorDurationMs=${result.refactorDurationMs ?? "n/a"} ` +
        `refactorLimitMs=${result.refactorLimitMs} withinLimit=${result.withinLimit} ` +
        `rollbackVerified=${result.rollbackVerified} ${result.reason || ""}`);
      if (!result.rollbackVerified) throw new Error(result.recoveryError + "。恢复日志：" + journal);
    });
    if (stopping && !summary.stopReason) { summary.stopReason = "操作中断"; save(); }
    return !stopping && results.length === selected.length && results.every(r => r.verdict === "PASS") ? 0 : 3;
  } finally {
    await device?.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      if (managed && !existsFile(preflightMarker) && !journals().length) await managed.cleanup();
    } finally { await unlock(); }
  }
}

if (process.argv[1] && samePath(script, process.argv[1])) {
  try { process.exitCode = await runBatch(process.argv.slice(2)); }
  catch (err) { console.error(err.message); process.exitCode = 2; }
}
