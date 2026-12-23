import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readWorkspaceReady } from "./case-timing.mjs";

const here = fileURLToPath(import.meta.url);
const stageNames = { scan: "异味检查", build: "原工程编译", test: "重构前测试" };

function display(value, limit = 650) {
  return typeof value === "string" ? value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ")
    .replace(/\b[0-9a-f]{26,}\.[0-9a-z_-]{8,}\b/gi, "[已隐去]")
    .replace(/((?:bearer\s+|(?:api[_ -]?key|token|password)\s*["']?\s*[:=]\s*["']?))[\w./+~=-]+/gi, "$1[已隐去]")
    .trim().slice(0, limit) : "";
}

export function formatTraceEvent(event) {
  const part = event.part ?? {};
  switch (event.type) {
    case "step_start": return "开始步骤";
    case "step_finish": return `步骤结束 ${display(part.reason, 80)}`.trim();
    case "text": return display(part.text);
    case "error": return `会话错误 ${display(event.error?.data?.message ?? event.error?.message, 300)}`.trim();
    case "tool_use": {
      const state = part.state ?? {};
      const input = state.input ?? {};
      const detail = part.tool === "skill" ? input.name :
        part.tool === "task" ? input.description ?? input.subagent_type :
        state.title ?? input.description;
      return `工具 ${display(part.tool, 80)} ${display(state.status, 50)} ${display(detail, 180)}`.trim();
    }
    default: return "";
  }
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "EBUSY", "EPERM"].includes(error.code)) return null;
    throw error;
  }
}

function formatPreflight(preflight, summary, total) {
  if (summary?.preflight?.skipped) return "预检 · 已跳过批量预检";
  const rows = preflight?.samples ?? [];
  const checks = Object.entries(stageNames).map(([stage, label]) => {
    const passed = rows.filter(row => row[stage]?.status === "PASS").length;
    const blocked = rows.filter(row => ["FAIL", "BLOCKED"].includes(row[stage]?.status)).length;
    const current = !preflight?.passed && stage === preflight?.stage ? "（当前）" : "";
    return `${label}${current} ${passed}/${total} 通过${blocked ? `，${blocked} 阻塞` : ""}`;
  });
  return `预检 · ${checks.join(" | ")}`;
}

export function formatBatchProgress(preflight, summary, results, active) {
  const total = preflight?.samples?.length || (summary ? summary.last - summary.first + 1 : 0);
  if (!total) return "正在准备批跑";
  const passed = results.filter(verifiedPass).length;
  const pending = Math.max(0, total - results.length - active);
  const timed = summary?.timing ? `\n重构限时通过 · ${results.filter(row => row.withinLimit).length}/${total}` : "";
  return `${formatPreflight(preflight, summary, total)}\n重构 · ${active} 运行中，${results.length}/${total} 已结束，${passed} 通过，${results.length - passed} 未通过，${pending} 待运行${timed}`;
}

const verifiedPass = row => row.verdict === "PASS" && row.rollbackVerified === true;

export function formatSampleResult(row) {
  const seconds = ms => `${(ms / 1000).toFixed(1)} 秒`;
  let duration = "";
  if (Number.isFinite(row.refactorLimitMs)) {
    const timed = Number.isFinite(row.refactorDurationMs);
    const scope = timed ? seconds(row.refactorDurationMs) : "无计时回执";
    const limit = row.refactorLimitMs / 60_000;
    duration = ` · 重构 ${scope} · 限时 ${limit} 分钟`;
    if (verifiedPass(row) && timed)
      duration += ` · ${row.withinLimit ? "重构限时通过" : "重构超时"}`;
  }
  const rollback = row.rollbackVerified === true ? " · 已核验回滚" : row.rollbackVerified === false ? " · 回滚待核验" : "";
  const reason = display(row.recoveryError ?? row.reason, 300);
  return `[#${row.ordinal}] 已结束 · ${display(row.verdict, 32) || "状态未知"}${duration}${rollback}${reason ? ` · ${reason}` : ""}`;
}

function readDirectory(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if (["ENOENT", "EBUSY", "EPERM"].includes(error.code)) return [];
    throw error;
  }
}

function samplePhase(directory) {
  const runs = path.join(directory, "runs");
  if (readDirectory(runs).some(entry => entry.isDirectory() &&
      fs.existsSync(path.join(runs, entry.name, ".validate.lock")))) return "候选验收";
  if (fs.existsSync(path.join(directory, "host-result.json"))) return "收尾与回滚核验";
  if (readWorkspaceReady(directory)) return "工作区就绪，开始重构计时";
  if (fs.existsSync(path.join(directory, "host-prompt.txt"))) return "启动 DevEco 并准备工作区";
  return "检查样本运行环境";
}

export class TraceReader {
  #offset = 0;
  #partial = "";
  #decoder = new StringDecoder("utf8");

  poll(file, emit) {
    let fd;
    try { fd = fs.openSync(file, "r"); }
    catch (error) {
      if (["ENOENT", "EBUSY", "EPERM"].includes(error.code)) return;
      throw error;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size < this.#offset) {
        this.#offset = 0;
        this.#partial = "";
        this.#decoder = new StringDecoder("utf8");
      }
      if (size === this.#offset) return false;
      const buffer = Buffer.allocUnsafe(Math.min(size - this.#offset, 64 * 1024));
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, this.#offset);
      this.#offset += bytes;
      const lines = (this.#partial + this.#decoder.write(buffer.subarray(0, bytes))).split("\n");
      this.#partial = lines.pop();
      for (const line of lines) {
        let event;
        try { event = JSON.parse(line); }
        catch (error) {
          if (error instanceof SyntaxError) continue;
          throw error;
        }
        if (event && typeof event === "object") emit(event);
      }
      return bytes > 0;
    } finally { fs.closeSync(fd); }
  }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

async function watch(directory, pid) {
  const root = fs.realpathSync(directory), readers = new Map(), phases = new Map(), results = new Map();
  const displayedResults = new Set();
  console.log("DevEco Code · 批测总进度");
  console.log(root);
  let lastStatus, preflight, summary, idlePasses = 0;
  for (;;) {
    preflight = readState(path.join(root, "preflight.json")) ?? preflight;
    summary = readState(path.join(root, "summary.json")) ?? summary;
    for (const result of summary?.results ?? []) results.set(result.ordinal, result);
    let activity = false;
    for (const entry of readDirectory(root)) {
      if (!entry.isDirectory() || !/^\d{3,}$/.test(entry.name)) continue;
      const ordinal = Number(entry.name), sampleDir = path.join(root, entry.name);
      if (!results.has(ordinal)) {
        const result = readState(path.join(sampleDir, "result.json"));
        if (result?.ordinal === ordinal) results.set(ordinal, result);
      }
      if (results.has(ordinal)) phases.delete(ordinal);
      else if (readState(path.join(sampleDir, "sample.json"))?.ordinal === ordinal) {
        const phase = samplePhase(sampleDir);
        if (phases.get(ordinal) !== phase) console.log(`[#${ordinal}] ${phase}`);
        phases.set(ordinal, phase);
      }
      if (!readers.has(entry.name)) readers.set(entry.name, new TraceReader());
      const read = readers.get(entry.name).poll(path.join(sampleDir, "host-events.jsonl"), event => {
        const line = formatTraceEvent(event);
        if (!line) return;
        const session = typeof event.sessionID === "string" && /^ses_[a-z0-9_-]+$/i.test(event.sessionID)
          ? " " + event.sessionID.slice(0, 13) : "";
        console.log(`[#${Number(entry.name)}${session}] ${line}`);
      });
      activity ||= read === true;
    }
    for (const [ordinal, result] of results) {
      if (displayedResults.has(ordinal)) continue;
      console.log(formatSampleResult(result));
      displayedResults.add(ordinal);
    }
    const state = formatBatchProgress(preflight, summary, [...results.values()], phases.size);
    if (state !== lastStatus) console.log(state);
    lastStatus = state;
    const ended = pid ? !processAlive(pid) : summary?.completedRange || summary?.stopReason;
    idlePasses = ended && !activity ? idlePasses + 1 : 0;
    if (idlePasses >= 2) {
      console.log(summary?.stopReason ? `批跑结束：${display(summary.stopReason)}` : "批跑已结束。");
      return;
    }
    await delay(1000);
  }
}

function roundBatchDirectory(root, round) {
  if (!round?.folder) return null;
  const relative = path.relative(root, round.folder);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
  const folder = path.join(root, relative);
  const batch = readDirectory(folder).find(entry => entry.isDirectory() && entry.name.startsWith("batch-"));
  return batch ? path.join(folder, batch.name) : null;
}

async function watchSupervisor(directory, pid) {
  const root = fs.realpathSync(directory);
  const displayedResults = new Map();
  const reportedStops = new Set();
  const readers = new Map();
  const phases = new Map();
  let snapshot, lastRound, lastProgress, previousBatch, lastPreflight;
  let ownerMissing = 0, haveSnapshot = false;
  console.log("DevEco Code · 批测总进度（整批）");
  console.log(root);

  for (;;) {
    snapshot = readState(path.join(root, "result.json")) ?? snapshot;
    const active = snapshot?.activeRound;
    const round = active ?? snapshot?.rounds?.at(-1);
    const batch = roundBatchDirectory(root, round);
    const summary = batch ? readState(path.join(batch, "summary.json")) : null;
    if (batch !== previousBatch) {
      readers.clear();
      phases.clear();
      lastPreflight = undefined;
      previousBatch = batch;
    }

    if (round && round.number !== lastRound) {
      console.log(`第 ${round.number} 轮 · ${round.ordinals?.length ?? 0} 条待处理`);
      lastRound = round.number;
    }
    if (summary?.stopReason && !reportedStops.has(round.number)) {
      const message = display(summary.stopReason);
      if (snapshot?.status === "running") {
        console.log(`第 ${round.number} 轮中断 · ${message} · 等待监督进程恢复`);
      } else {
        console.log(`第 ${round.number} 轮中断 · ${message}`);
      }
      reportedStops.add(round.number);
    }

    const running = [];
    if (active && batch && !summary?.stopReason) {
      const preflight = readState(path.join(batch, "preflight.json"));
      if (summary?.preflight?.skipped || preflight?.samples?.length) {
        const line = formatPreflight(preflight, summary, preflight?.samples?.length);
        if (line !== lastPreflight) console.log(line);
        lastPreflight = line;
      }
      for (const entry of readDirectory(batch)) {
        if (!entry.isDirectory() || !/^\d{3,}$/.test(entry.name)) continue;
        const ordinal = active.ordinals?.[Number(entry.name) - 1];
        if (!Number.isSafeInteger(ordinal)) continue;
        const sample = path.join(batch, entry.name);
        if (readState(path.join(sample, "sample.json"))?.ordinal !== Number(entry.name) ||
            readState(path.join(sample, "result.json"))) continue;
        const phase = samplePhase(sample);
        running.push(ordinal);
        if (phases.get(ordinal) !== phase) console.log(`[#${ordinal}] ${phase}`);
        phases.set(ordinal, phase);
        if (!readers.has(ordinal)) readers.set(ordinal, new TraceReader());
        readers.get(ordinal).poll(path.join(sample, "host-events.jsonl"), event => {
          const line = formatTraceEvent(event);
          if (line) console.log(`[#${ordinal}] ${line}`);
        });
      }
    }

    for (const { ordinal, result, attempts } of snapshot?.cases ?? []) {
      if (!result) continue;
      const state = JSON.stringify([result.receipt ?? attempts?.length, result.verdict, result.rollbackVerified, result.withinLimit]);
      if (state === displayedResults.get(ordinal)) continue;
      displayedResults.set(ordinal, state);
      // When attaching to a running batch, start at its current progress.
      if (haveSnapshot || snapshot.status !== "running") {
        console.log(formatSampleResult({ ...result, ordinal }));
      }
    }
    haveSnapshot ||= Boolean(snapshot);

    const counts = snapshot?.counts;
    const status = !counts ? "正在等待批跑启动" :
      `重构 · ${counts.finished}/${counts.total} 已出回执，${counts.passed} 通过` +
      (running.length ? `，进行中 ${running.map(ordinal => `#${ordinal}`).join("、")}` : "") +
      `\n重构限时通过 · ${counts.timedPass}/${counts.total}` +
      (snapshot.status === "running" && (!active || summary?.stopReason) ? "\n等待恢复或下一轮补跑" : "");
    if (status !== lastProgress) console.log(status);
    lastProgress = status;

    if (snapshot?.status === "completed") {
      console.log("整批任务已结束。");
      return;
    }
    if (snapshot?.status === "blocked") {
      console.log(`整批任务阻塞 · ${display(snapshot.reason) || "请检查监督进程日志"}`);
      return;
    }
    ownerMissing = pid && !processAlive(pid) ? ownerMissing + 1 : 0;
    if (ownerMissing >= 3) {
      throw new Error("监督进程已退出，未写入整批终态。请检查监督进程日志。");
    }
    await delay(1000);
  }
}

function launchTraceWindow(directory, pid, supervised) {
  if (process.platform !== "win32") throw new Error("自动打开 trace 窗口目前支持 Windows");
  const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const title = supervised ? "DevEco Code - 批测总进度（整批）" : "DevEco Code - 批测总进度";
  const mode = supervised ? "'--supervisor' " : "";
  const targetPid = pid === undefined ? "" : " $env:ARKTS_TRACE_PID";
  const trace = `$Host.UI.RawUI.WindowTitle = '${title}'; ` +
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); " +
    `& $env:ARKTS_TRACE_NODE $env:ARKTS_TRACE_SCRIPT ${mode}$env:ARKTS_TRACE_DIRECTORY${targetPid}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|PATHEXT|ComSpec|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(key)));
  Object.assign(env, {
    ARKTS_TRACE_NODE: process.execPath, ARKTS_TRACE_SCRIPT: here,
    ARKTS_TRACE_DIRECTORY: path.resolve(directory), ARKTS_TRACE_PID: String(pid ?? ""),
    ARKTS_TRACE_POWERSHELL: powershell, ARKTS_TRACE_COMMAND: Buffer.from(trace, "utf16le").toString("base64"),
  });
  const launch = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:ARKTS_TRACE_POWERSHELL " +
    "-ArgumentList @('-NoLogo','-NoProfile','-NoExit','-EncodedCommand',$env:ARKTS_TRACE_COMMAND) " +
    "-WorkingDirectory $env:ARKTS_TRACE_DIRECTORY -WindowStyle Normal"], {
    env, windowsHide: true, encoding: "utf8", timeout: 10000,
  });
  if (launch.error || launch.status !== 0) throw new Error(launch.error?.message || launch.stderr.trim());
}

export function openTraceWindow(directory, pid = process.pid) {
  launchTraceWindow(directory, pid, false);
}

if (process.argv[1] && path.relative(here, path.resolve(process.argv[1])) === "") {
  const args = process.argv.slice(2);
  const mode = args[0]?.startsWith("--") ? args.shift() : undefined;
  const [directory, rawPid] = args;
  const pid = rawPid === undefined ? undefined : Number(rawPid);
  if (!directory || args.length > 2 || ![undefined, "--supervisor", "--open-supervisor"].includes(mode) ||
      (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1))) {
    console.error("用法：node watch-trace.mjs [--supervisor|--open-supervisor] <结果目录> [对应进程 PID]");
    process.exitCode = 2;
  } else {
    try {
      if (mode === "--supervisor") await watchSupervisor(directory, pid);
      else if (mode === "--open-supervisor") launchTraceWindow(directory, pid, true);
      else await watch(directory, pid);
    }
    catch (error) { console.error(display(error.message)); process.exitCode = 2; }
  }
}
