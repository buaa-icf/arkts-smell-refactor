import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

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

function progress(preflight, summary) {
  if (preflight?.stage && !preflight.passed) {
    const rows = preflight.samples ?? [];
    const passed = rows.filter(row => row[preflight.stage]?.status === "PASS").length;
    const blocked = rows.filter(row => row[preflight.stage]?.status === "BLOCKED").length;
    return `预检 · ${stageNames[preflight.stage] ?? display(preflight.stage)}：${passed}/${rows.length} 通过，${blocked} 阻塞`;
  }
  if (!summary || !preflight?.passed) return "正在准备批跑";
  const results = summary.results ?? [];
  const passed = results.filter(row => row.verdict === "PASS").length;
  return `Skill · ${results.length}/${summary.last - summary.first + 1} 已结束，${passed} 通过`;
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
  const root = fs.realpathSync(directory), readers = new Map();
  console.log("DevEco Code · Skill 实时 trace");
  console.log(root);
  let lastStatus, idlePasses = 0;
  for (;;) {
    const p = readState(path.join(root, "preflight.json"));
    const s = readState(path.join(root, "summary.json"));
    const state = progress(p, s);
    if (state !== lastStatus) console.log(state);
    lastStatus = state;
    let activity = false;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{3,}$/.test(entry.name)) continue;
      if (!readers.has(entry.name)) readers.set(entry.name, new TraceReader());
      const read = readers.get(entry.name).poll(path.join(root, entry.name, "host-events.jsonl"), event => {
        const line = formatTraceEvent(event);
        if (!line) return;
        const session = typeof event.sessionID === "string" && /^ses_[a-z0-9_-]+$/i.test(event.sessionID)
          ? " " + event.sessionID.slice(0, 13) : "";
        console.log(`[#${Number(entry.name)}${session}] ${line}`);
      });
      activity ||= read === true;
    }
    const ended = pid ? !processAlive(pid) : s?.completedRange || s?.stopReason;
    idlePasses = ended && !activity ? idlePasses + 1 : 0;
    if (idlePasses >= 2) {
      console.log(s?.stopReason ? `批跑结束：${display(s.stopReason)}` : "批跑已结束。");
      return;
    }
    await delay(1000);
  }
}

export function openTraceWindow(directory, pid = process.pid) {
  if (process.platform !== "win32") throw new Error("自动打开 trace 窗口目前支持 Windows");
  const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const trace = "$Host.UI.RawUI.WindowTitle = 'DevEco Code - Skill Trace'; " +
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); " +
    "& $env:ARKTS_TRACE_NODE $env:ARKTS_TRACE_SCRIPT $env:ARKTS_TRACE_DIRECTORY $env:ARKTS_TRACE_PID";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|PATHEXT|ComSpec|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(key)));
  Object.assign(env, {
    ARKTS_TRACE_NODE: process.execPath, ARKTS_TRACE_SCRIPT: here,
    ARKTS_TRACE_DIRECTORY: path.resolve(directory), ARKTS_TRACE_PID: String(pid),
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

if (process.argv[1] && path.relative(here, path.resolve(process.argv[1])) === "") {
  const [directory, rawPid] = process.argv.slice(2);
  const pid = rawPid === undefined ? undefined : Number(rawPid);
  if (!directory || (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1))) {
    console.error("用法：node watch-trace.mjs <批跑结果目录> [批跑进程 PID]");
    process.exitCode = 2;
  } else {
    try { await watch(directory, pid); }
    catch (error) { console.error(display(error.message)); process.exitCode = 2; }
  }
}
