import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startNativeHost } from "./deveco-native.mjs";
import { hostDeadline, readWorkspaceReady, refactorLimitMs } from "./case-timing.mjs";

const skillName = "arkts-smell-refactor";
const validationToolTimeoutMs = 20 * 60 * 1000;
let hostInspection = Promise.resolve();
function knownHostError(message) {
  if (/review the product agreements|deveco auth consent/i.test(message))
    return "DevEco Code 尚未确认产品协议。请打开 DevEco Code 查看并确认，或手动运行 deveco auth consent。";
  if (/model not found|ProviderModelNotFoundError/i.test(message))
    return "DevEco 找不到指定模型，请用 deveco models 核对模型名称及服务商配置";
  if (/invalid api key|unauthori[sz]ed|authentication failed|API key (?:is )?(?:missing|invalid)/i.test(message))
    return "DevEco 模型认证失败，请检查对应服务商的凭据";
  if (/达到速率限制|too many requests|rate.limit|"statusCode"\s*:\s*429/i.test(message))
    return "DevEco 模型服务触发速率限制，请降低请求并发后补跑本条";
  if (/permission requested:\s*external_directory.*auto-rejecting/i.test(message))
    return "DevEco 非交互会话拒绝了外部目录权限，详见宿主日志";
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network error|cannot connect to API|ECONNRESET|ETIMEDOUT/i.test(message))
    return "DevEco 无法连接模型端点，请检查服务地址和网络";
}

// Only use a fresh data store when the selected provider has explicit credentials.
// Interactive sign-in may depend on the user's existing data directory.
export function isolateHostData(env, config, model, directory) {
  const provider = (model || config.model || "").split("/")[0];
  if (!config.provider?.[provider]?.options?.apiKey) return;
  const data = path.join(directory, "host-data");
  fs.mkdirSync(data, { mode: 0o700 });
  for (const key of Object.keys(env)) if (key.toUpperCase() === "XDG_DATA_HOME") delete env[key];
  env.XDG_DATA_HOME = data;
}

function transientConnection(event) {
  const data = event.error?.data;
  return event.type === "error" && event.error?.name === "APIError" &&
    data?.isRetryable === true && data.statusCode == null &&
    /cannot connect to API|ECONNRESET|ETIMEDOUT|fetch failed/i.test(data.message) &&
    !/unauthori[sz]ed|invalid api key|authentication|rate.limit|\b(?:401|403|429)\b/i.test(data.message);
}

// A new turn may resume only the gap between a completed edit and its submit.
// Never replay start, a live tool, an application transaction or a failed validator.
export function resumableEdit(events, sessionId, ready) {
  if (!ready || !sessionId || events.length < 3 || !transientConnection(events.at(-1))) return false;
  if (events.some((e, i) => e.sessionID !== sessionId || (e.part?.sessionID && e.part.sessionID !== sessionId) ||
    (e.type === "error" && i !== events.length - 1) ||
    (e.type === "tool_use" && (e.part?.state?.status !== "completed" || e.part.state.error)))) return false;
  const edit = events.at(-3), end = events.at(-2);
  return edit.type === "tool_use" && edit.part.tool === "task" &&
    edit.part.state.input?.subagent_type === "general" && !!edit.part.callID &&
    end.type === "step_finish" && end.part?.reason === "tool-calls";
}
// DevEco debug config can contain credentials. Consume it locally and never log its output.
async function inspectHost(spawn, command, what, project, env, timeoutMs) {
  const child = spawn(command, ["debug", what], { cwd: project, env, windowsHide: true,
    detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  const limit = 32 * 1024 * 1024;
  let stdout = "", stderr = "", stopped = false;
  const result = await new Promise(resolve => {
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (!stopTree(child.pid)) child.kill("SIGKILL");
    };
    const timer = setTimeout(stop, timeoutMs);
    const finish = code => { clearTimeout(timer); resolve(code); };
    child.once("error", () => finish(null));
    child.once("close", finish);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (stopped) return;
      stdout += chunk;
      if (stdout.length > limit) stop();
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      if (stderr.length < 16384) stderr += chunk;
    });
  });
  if (result !== 0 || stopped) throw new Error(knownHostError(stderr) ||
    "无法读取 DevEco debug " + what + "，请检查 DevEco 启动配置");
  try { return JSON.parse(stdout.trim()); }
  catch { throw new Error("DevEco debug " + what + " 未返回有效 JSON"); }
}

async function hostEnvironment(options, skillRoot, spawn) {
  const env = { ...process.env, ...options.batchEnv };
  const scratch = path.join(options.outputDirectory, "tmp");
  fs.mkdirSync(scratch);
  for (const key of Object.keys(env))
    if (["TEMP", "TMP", "TMPDIR"].includes(key.toUpperCase())) delete env[key];
  Object.assign(env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch });
  let config;
  try { config = JSON.parse(env.DEVECO_CONFIG_CONTENT?.trim() || "{}"); }
  catch { throw new Error("DEVECO_CONFIG_CONTENT 必须是有效的 JSON 对象"); }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("DEVECO_CONFIG_CONTENT 必须是有效的 JSON 对象");
  isolateHostData(env, config, options.model, options.outputDirectory);
  const paths = config.skills?.paths ?? [];
  if (!Array.isArray(paths)) throw new Error("DEVECO_CONFIG_CONTENT.skills.paths 必须是数组");
  config.skills = { ...config.skills, paths: [...new Set([...paths, skillRoot])] };
  env.DEVECO_CONFIG_CONTENT = JSON.stringify(config);
  env.ARKTS_BATCH_PROJECT_ROOT = options.project;
  env.ARKTS_BATCH_RUNS_ROOT = options.runs;
  env.ARKTS_BATCH_RECOVERY_TOKEN = options.recoveryToken;
  if (options.config) env.ARKTS_BATCH_TOOL_CONFIG = options.config;
  else delete env.ARKTS_BATCH_TOOL_CONFIG;
  const command = options.command ?? "deveco";
  const debugTimeout = options.nativeUI ? 60000 : 30000;
  const discovered = (await inspectHost(spawn, command, "skill", options.project, env, debugTimeout))
    .find(skill => skill.name === skillName);
  const loadedRoot = discovered?.location && path.dirname(discovered.location);
  if (!loadedRoot || !sameSkill(skillRoot, loadedRoot))
    throw new Error("DevEco 当前加载的 " + skillName + " 路径为 " + (loadedRoot || "未发现") +
      "。请安装所选版本或选用当前安装目录，本轮期望 " + skillRoot);

  const effective = await inspectHost(spawn, command, "config", options.project, env, debugTimeout);
  if (!Object.keys(env).some(name => name.toUpperCase() === "DEVECO_PERMISSION"))
    env.DEVECO_CONFIG_CONTENT = JSON.stringify(batchHostConfig(config, effective));
  return env;
}

// Only the per-case DevEco process receives these defaults. Never serialize
// debug config back to the environment (it may contain resolved credentials).
export function batchHostConfig(config, effective = {}) {
  const policy = effective.permission ?? config.permission;
  const rules = typeof policy === "string" ? { "*": policy } : policy ?? {};
  const permission = { "*": "allow", external_directory: "allow", ...rules };
  // A configured wildcard or specific tool restriction takes precedence.
  if (rules["*"] !== undefined && rules.external_directory === undefined)
    delete permission.external_directory;
  const result = { ...config, permission };
  const configured = value => !!value && Object.keys(value).length > 0;
  const defaults = !configured(rules) && !configured(effective.tools) && !configured(config.tools);
  if (defaults) result.tools = { "*": true };
  const general = config.agent?.general ?? {};
  const active = effective.agent?.general ?? general;
  if (defaults && ![active.permission, active.tools, general.permission, general.tools].some(configured)) {
    result.agent = { ...config.agent, general: { ...general, permission: { ...permission }, tools: { "*": true } } };
  }
  return result;
}

function buildPrompt(o, workflow) {
  if (workflow) return [
    "使用 DevEco 原生 skill 工具加载 arkts-smell-refactor，重构已选定的一处异味。",
    o.fragmentProof ?
      "按数据集的已核验源码片段准备指定异味。加载 Skill 后直接执行以下批测流程。" :
    o.baselineScan === null ?
      "已跳过批量预检。以下流程仍会扫描当前工程，唯一匹配清单指定的异味后才开始编辑。" :
      "批测启动预检已通过。加载 Skill 后直接执行以下批测流程，回执保留在运行目录。",
    "以当前 shell 正确转义参数。Node 可执行文件：" + JSON.stringify(process.execPath),
    "脚本：" + JSON.stringify(workflow),
    "为每轮子任务原样传递回执中的目录，不拼写或猜测其他路径。如果访问被拒绝，先核对回执并纠正路径，无法在本条范围内继续时报告阻塞。",
    "先运行脚本 start。若返回 READY，直接派发可编辑的原生 general task。子任务 prompt 必须逐字包含返回的 promptFile 和 editDirectory 完整路径。引导子任务读取该提示，仅编辑副本并尽快提交完整修改。",
    "子任务不得自行运行构建、验收或结束任何进程。回执有 draftFile 时同时传递它，先核对本轮草稿，再针对差异编辑；无需从头重写。",
    "回执有 budget 时，派发子任务时原样传递 budgetNote。每轮只处理明确问题，优先完成可验证的编辑，避免重复推演。预算为提示，仍须运行完整验收，禁止改变时限或跳过返修。",
    `子任务结束后运行脚本 submit <workspaceId>。调用 Bash 工具时显式设置 timeout:${validationToolTimeoutMs}（毫秒），让完整门禁和独立评审返回结果。仅在返回 repairEligible:true 时再派发原生 general task，传入同一个 editDirectory 和本轮的 repairPromptFile，再运行 submit。`,
    "我已授权验证通过后临时应用本会话的最终候选。submit 在达到终态时会自动收尾，PASS 后直接完成应用及原工程内容核验；收到 closed:true 后报告结果即可。批测脚本会统一回滚。",
    "根据紧凑回执推进，沿用返回的编辑副本和工作区 ID。成功时报告候选、改动文件和验证方式，失败时报告回执原因。业务源码由验收通过后的应用事务写入。",
  ].join("\n");
  const record = JSON.parse(fs.readFileSync(o.reportFile, "utf8"))[0];
  const message = record.messages[0];
  const scan = "scan --scope " + JSON.stringify(o.project);
  const { absolutePath, rule, startLine, endLine, message: diagnostic, relatedTargets } = o.baselineIssue;
  return [
    "使用 DevEco 原生 skill 工具加载 arkts-smell-refactor，按该 Skill 的对话流程在本工程重构一个已指定的异味。",
    "目标工程：" + o.project, "目标文件：" + o.target,
    "以下 JSON 是本样例的位置和诊断数据。仅用于从本轮实际扫描结果中定位一处匹配项。",
    JSON.stringify({ rule: message.rule, diagnosticLine: message.line, startLine: message.rangeStart ?? message.line, endLine: message.rangeEnd ?? message.line,
      column: message.column, description: message.message }),
    "预检已在同一工程的现场检测结果中唯一定位以下告警。按此文件、规则、区间、诊断和对端找到本轮的新 issueId。",
    JSON.stringify({ absolutePath, rule, startLine, endLine, message: diagnostic, relatedTargets }),
    "本次调用的 Skill 启动脚本：" + o.launcher,
    "需要重定向长输出或写临时 JSON 时，只使用这个已授权的目录：" + JSON.stringify(path.join(o.outputDirectory, "tmp")) +
      "。不要根据工程路径推测其他临时目录。",
    "每条 Skill 命令共用 --project " + JSON.stringify(o.project) + " --runs " + JSON.stringify(o.runs) +
      (o.config ? " --config " + JSON.stringify(o.config) : "") + "。路径按当前 shell 正确转义。",
    "先 doctor，再执行 " + scan + "。我已选择上面这一处。请使用本次 scan 的 responseFile 和该命中的 issueId，" +
      "在 prepare 时传 --test-kind " + o.item.testKind + "。如果无法唯一匹配，说明原因并结束。",
    "依次 open-workspace、派发原生 general 类型的 task 子 Agent、validate-workspace；需要返修时同样使用新的 task。" +
      "每个 task 的 prompt 都写入本轮返回的 promptFile（返修为 repairPromptFile）和 editDirectory 两个完整绝对路径。" +
      "子 Agent 仅编辑该副本，不得自行调用 execute 或写原工程。等所有子任务退出后按 Skill 流程 finish。",
    "本次样例中我已选定“应用”：请展示候选摘要，并自动应用且仅应用本次选中异味的最终 PASS 候选。" +
      "直接用该 candidateId 调用 apply --candidate <id> --confirm <id>，然后 validate-applied，并报告回执。" +
      "无需再次展示选择问题。失败或阻塞就按 Skill 收尾并如实报告。",
    "请将应用事务保留给批测脚本统一回滚，结束时给出运行标识和结果。",
  ].join("\n");
}

function sameSkill(expectedRoot, actualRoot) {
  try {
    if (path.relative(fs.realpathSync(expectedRoot), fs.realpathSync(actualRoot)) === "") return true;
    return ["package-manifest.json", "SKILL.md"].every(file =>
      fs.readFileSync(path.join(expectedRoot, file)).equals(fs.readFileSync(path.join(actualRoot, file))));
  } catch { return false; }
}

/** Derive host evidence only from structured, completed tool events in the root session. */
export async function hostEvidence(eventsFile, skillRoot, resumedPrefix = []) {
  const result = { sessionId: null, skillLoaded: false, skillDirectory: null, taskCalls: [], incomplete: true };
  const completed = new Set();
  let finalStop = false;
  let index = 0;
  const lines = createInterface({ input: fs.createReadStream(eventsFile, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { result.eventError ??= "宿主 stdout 含非 JSON 事件"; continue; }
    const position = index++;
    if (position < resumedPrefix.length) {
      if (line !== resumedPrefix[position]) result.eventError ??= "续接会话的历史事件不一致";
      else if (position === resumedPrefix.length - 1 && transientConnection(event)) continue;
    }
    const part = event?.part;
    if (event?.type === "error" && (!event.sessionID || !result.sessionId || event.sessionID === result.sessionId)) {
      const cancelled = event.error?.name === "MessageAbortedError" && !!event.sessionID;
      result.sessionCancelled = cancelled && (!result.eventError || result.sessionCancelled);
      result.eventError ??= cancelled ? "当前 DevEco 会话已取消" :
        knownHostError(JSON.stringify(event.error ?? event.data ?? {})) || "宿主会话报告错误，详见事件日志";
    }
    if (!event?.sessionID) continue;
    result.sessionId ??= event.sessionID;
    if (event.sessionID !== result.sessionId || (part?.sessionID && part.sessionID !== result.sessionId)) continue;
    if (event.type === "step_start") finalStop = false;
    if (event.type === "step_finish") finalStop = part?.type === "step-finish" && part.reason === "stop";
    if (event.type !== "tool_use" || part?.type !== "tool" || part.state?.status !== "completed" || part.state.error) continue;
    const state = part.state;
    if (part.tool === "skill" && state.input?.name === skillName) {
      let directory = state.metadata?.name === skillName && state.metadata?.dir;
      if (typeof directory !== "string" || !path.isAbsolute(directory)) {
        const output = String(state.output ?? "");
        const base = /^Base directory for this skill:\s*(file:\/\/[^\r\n]+)\s*$/m.exec(output);
        if (output.includes('<skill_content name="' + skillName + '">') && base)
          try { directory = fileURLToPath(base[1].trim()); } catch { directory = null; }
      }
      if (typeof directory === "string" && path.isAbsolute(directory)) {
        result.skillDirectory = directory;
        result.skillLoaded = sameSkill(skillRoot, result.skillDirectory);
        if (!result.skillLoaded) result.eventError ??= "宿主加载了不同的 Skill 版本：" + result.skillDirectory;
      }
    }
    if (part.tool === "task" && state.input?.subagent_type === "general" && typeof state.input.prompt === "string" &&
        typeof part.callID === "string" && !completed.has(part.callID)) {
      completed.add(part.callID);
      const childSessionId = state.metadata?.sessionId ?? state.metadata?.sessionID;
      result.taskCalls.push({ callId: part.callID, sessionId: event.sessionID, input: state.input,
        ...(typeof childSessionId === "string" && childSessionId ? { childSessionId } : {}) });
    }
  }
  if (index <= resumedPrefix.length && resumedPrefix.length) result.eventError ??= "续接未产生新事件";
  result.incomplete = !!result.eventError || !result.sessionId || !finalStop;
  return result;
}

function stopTree(pid) {
  if (!pid) return false;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot, "System32", "taskkill.exe");
    return spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 12000 }).status === 0;
  }
  try { process.kill(-pid, "SIGKILL"); return true; } catch { return false; }
}

export async function runDevecoCase(o, createNativeHost = startNativeHost) {
  const started = performance.now();
  const timing = {};
  const timeoutMs = o.timeoutMs ?? 60 * 60 * 1000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
    throw new Error("宿主会话超时必须在 1..2147483647 毫秒之间");
  if (o.signal?.aborted) throw new Error("宿主会话启动前已取消");
  const skillRoot = path.dirname(path.dirname(o.launcher));
  // Use the release's cross-spawn for Windows npm shims. Arguments and stdin are separate.
  const spawn = createRequire(path.join(skillRoot, "runtime/package.json"))("cross-spawn");
  const dir = o.outputDirectory;
  const promptFile = path.join(dir, "host-prompt.txt"), eventsFile = path.join(dir, "host-events.jsonl"),
    stderrFile = path.join(dir, "host-stderr.log"), reportFile = path.join(dir, "host-result.json");
  const helper = path.join(path.dirname(o.launcher), "e2e_test_skill_ver", "case-workflow.mjs");
  const workflow = fs.existsSync(helper) ? helper : undefined;
  if (!workflow && (o.fragmentProof || o.baselineScan === null)) throw new Error("当前 Skill 发行包缺少批测流程脚本");
  const workflowSpec = path.join(dir, "case-workflow.json");
  if (workflow) fs.writeFileSync(workflowSpec, JSON.stringify({ project: o.project, testKind: o.item.testKind,
    refactorLimitMs: o.item.messages?.[0]?.rule ? refactorLimitMs(o.item.messages[0]) : undefined,
    reportFile: o.reportFile, fragmentProof: o.fragmentProof,
    baselineScan: o.baselineScan, baselineIssue: o.baselineIssue, selection: o.selection, scanFiles: o.scanFiles }), { flag: "wx" });
  const prompt = buildPrompt(o, workflow);
  fs.writeFileSync(promptFile, prompt, { flag: "wx" });
  const args = ["run", "按标准输入的任务运行 arkts-smell-refactor Skill。", "--dir", o.project, "--format", "json",
    "--title", "ArkTS Skill E2E " + o.item.ordinal];
  if (o.model) args.push("-m", o.model);
  // DevEco debug can initialize the shared default skills on a fresh machine.
  // Serialize this bootstrap; the servers and model turns use the case concurrency.
  const inspection = hostInspection.then(() => {
    o.signal?.throwIfAborted();
    return hostEnvironment(o, skillRoot, spawn);
  });
  hostInspection = inspection.catch(() => {});
  const env = await inspection;
  timing.hostSetupMs = Math.round(performance.now() - started);
  if (workflow) {
    env.ARKTS_BATCH_WORKFLOW_SPEC = workflowSpec;
    // Allow the complete verification tool call to return. Sample wall time is measured separately.
    const key = "DEVECO_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS";
    const existing = Object.keys(env).find(name => name.toUpperCase() === key);
    const configured = Number(existing && env[existing]);
    if (existing && existing !== key) delete env[existing];
    env[key] = String(Number.isSafeInteger(configured) && configured > validationToolTimeoutMs &&
      configured <= 2147483647 ? configured : validationToolTimeoutMs);
  } else delete env.ARKTS_BATCH_WORKFLOW_SPEC;
  o.signal?.throwIfAborted();
  let stdout, stderr, child, timer, grace, stop, native, nativeWindowPid, serverStopped = true;
  let timedOut = false, stopped = false, killed = false, closed = false, timeoutPhase;
  let evidenceFile = eventsFile, resumedPrefix = [], retryExhausted = false;
  let code = null, signal = null, error;
  try {
    stdout = fs.openSync(eventsFile, "wx");
    stderr = fs.openSync(stderrFile, "wx");
    const command = o.command ?? "deveco";
    const launchStarted = performance.now();
    if (o.nativeUI) {
      native = createNativeHost({ spawn, command, project: o.project, env, signal: o.signal,
        ordinal: o.item.ordinal, stderr, outputDirectory: dir });
      if (native.child.pid) o.onServerSpawn?.(native.child.pid);
      const address = await native.ready();
      o.signal?.throwIfAborted();
      nativeWindowPid = await native.openWindow();
      o.signal?.throwIfAborted();
      args.push("--attach", address, "--session", native.sessionId);
    }
    const sessionClock = process.hrtime.bigint();
    timing.nativeStartupMs = Math.round(performance.now() - launchStarted);
    const sessionStarted = performance.now();
    async function sendTurn(input) {
      closed = false;
      code = signal = null;
      child = spawn(command, args, { cwd: o.project, env: native?.env ?? env, windowsHide: true, detached: process.platform !== "win32",
        stdio: ["pipe", stdout, stderr] });
      await new Promise(resolve => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        stop = () => {
          if (stopped || closed) return;
          stopped = true;
          killed = stopTree(child.pid);
          if (!killed) { try { child.kill("SIGKILL"); } catch { /* recovery requires explicit confirmation */ } }
          if (!closed) grace = setTimeout(() => { child.unref(); done(); }, 5000);
        };
        child.once("close", (status, bySignal) => { code = status; signal = bySignal; closed = true; done(); });
        child.once("error", e => { error ??= e.message; if (!child.pid) done(); });
        child.stdin.on("error", e => { if (e.code !== "EPIPE") error ??= e.message; });
        const checkDeadline = () => {
          if (closed || stopped) return;
          const ready = workflow ? readWorkspaceReady(dir) : null;
          const { deadline, phase } = hostDeadline(sessionClock, timeoutMs, ready);
          const remaining = Math.ceil(Number(deadline - process.hrtime.bigint()) / 1_000_000);
          if (remaining > 0) {
            timer = setTimeout(checkDeadline, remaining);
            return;
          }
          timeoutPhase = workflow ? phase : undefined;
          timedOut = true;
          stop();
        };
        checkDeadline();
        o.signal?.addEventListener("abort", stop, { once: true });
        // Persist the child PID before sending project information to the model.
        try { if (child.pid) o.onSpawn?.(child.pid); } catch (e) { error = e.message; stop(); }
        if (o.signal?.aborted) stop();
        child.stdin.end(stopped ? undefined : input, "utf8");
      });
      clearTimeout(timer);
      clearTimeout(grace);
      o.signal?.removeEventListener("abort", stop);
    }
    await sendTurn(prompt);
    if (native && !stopped && !error && code === 0) {
      const history = path.join(dir, "host-server-events.jsonl");
      const events = [];
      for await (const event of native.events()) events.push(event);
      const ready = workflow && readWorkspaceReady(dir);
      const deadline = hostDeadline(sessionClock, timeoutMs, ready).deadline;
      const remaining = () => Number(deadline - process.hrtime.bigint()) / 1e6;
      if (resumableEdit(events, native.sessionId, ready) && remaining() > 5000) {
        const first = path.join(dir, "host-before-resume.jsonl");
        resumedPrefix = events.map(event => JSON.stringify(event));
        fs.writeFileSync(first, resumedPrefix.join("\n") + "\n", { flag: "wx" });
        evidenceFile = first;
        const prior = await hostEvidence(first, skillRoot);
        if (prior.skillLoaded && prior.taskCalls.length && prior.sessionId === native.sessionId) {
          await delay(1000, undefined, { signal: o.signal });
          o.signal?.throwIfAborted();
          if (remaining() > 0) {
            timing.connectionRetries = 1;
            await sendTurn("上一轮编辑子任务已完成，连接中断。请沿用同一工作区，按原流程执行 submit " +
              ready.workspaceId + "，不要重复 start 或重做已完成的编辑。");
            if (!stopped && !error && code === 0) {
              events.length = 0;
              for await (const event of native.events()) events.push(event);
              const tail = events.slice(resumedPrefix.length);
              retryExhausted = tail.length > 0 && transientConnection(tail.at(-1)) &&
                tail.every(e => e.sessionID === native.sessionId && e.type !== "tool_use") &&
                tail.filter(e => e.type === "error").length === 1 &&
                resumedPrefix.every((line, i) => JSON.stringify(events[i]) === line);
            }
          }
        }
      }
      fs.writeFileSync(history, events.map(event => JSON.stringify(event) + "\n").join(""), { flag: "wx" });
      evidenceFile = history;
    }
    timing.sessionMs = Math.round(performance.now() - sessionStarted);
  } catch (e) {
    if (!native) throw e;
    error ??= e.message;
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    if (stop) o.signal?.removeEventListener("abort", stop);
    if (native) {
      const closedWindow = await native.closeWindow(nativeWindowPid).catch(() => false);
      if (!closedWindow && nativeWindowPid) stopTree(nativeWindowPid);
    }
    if (native?.child.pid) {
      serverStopped = native.child.exitCode !== null || native.child.signalCode !== null || stopTree(native.child.pid);
      if (!serverStopped) {
        native.child.stdout.destroy();
        native.child.unref();
      }
    }
    if (stdout !== undefined) fs.closeSync(stdout);
    if (stderr !== undefined) fs.closeSync(stderr);
  }
  stopped ||= !serverStopped;
  let treeStopped = serverStopped && (!child?.pid || (closed && (!stopped || killed)));
  if (stopped && treeStopped && process.platform !== "win32") {
    try { process.kill(-child.pid, 0); treeStopped = false; } catch (e) { treeStopped = e.code === "ESRCH"; }
  }
  const evidence = await hostEvidence(evidenceFile, skillRoot, timing.connectionRetries ? resumedPrefix : []);
  if (native?.sessionId && evidence.sessionId !== native.sessionId) {
    evidence.incomplete = true;
    evidence.sessionCancelled = false;
    evidence.eventError ??= "未在日志中确认原生界面附加的 DevEco 会话";
  }
  const hostFailure = evidence.incomplete && knownHostError(fs.readFileSync(stderrFile, "utf8"));
  const reason = error || (timedOut ? "外层 DevEco 会话超时" : stopped ? "外层 DevEco 会话已中断" :
    evidence.eventError || hostFailure || (code !== 0 ? "外层 DevEco 未正常退出" : evidence.incomplete ? "宿主会话缺少完整终止事件" :
      !evidence.skillLoaded ? "未确认宿主加载指定版本的 arkts-smell-refactor Skill" : undefined));
  const result = { ...evidence, code, signal, timedOut, stopped, treeStopped, reason,
    ...(retryExhausted && !error ? { connectionRetriesExhausted: true } : {}),
    eventsFile: evidenceFile, stderrFile, promptFile, reportFile, timing,
    ...(timeoutPhase ? { timeoutPhase } : {}),
    ...(native ? { nativeSessionId: native.sessionId ?? null, nativeWindowPid: nativeWindowPid ?? null, cliEventsFile: eventsFile } : {}) };
  fs.writeFileSync(reportFile, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  return result;
}
