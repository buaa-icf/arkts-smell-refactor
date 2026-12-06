import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const skillName = "arkts-smell-refactor";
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
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network error/i.test(message))
    return "DevEco 无法连接模型端点，请检查服务地址和网络";
}
// DevEco debug config can contain credentials. Consume it locally and never log its output.
function inspectHost(spawn, command, what, project, env) {
  const result = spawn.sync(command, ["debug", what], { cwd: project, env, encoding: "utf8",
    windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(knownHostError(String(result.stderr)) ||
    "无法读取 DevEco debug " + what + "，请检查 DevEco 启动配置");
  try { return JSON.parse(result.stdout.trim()); }
  catch { throw new Error("DevEco debug " + what + " 未返回有效 JSON"); }
}

function hostEnvironment(options, skillRoot, spawn) {
  const env = { ...process.env };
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
  const discovered = inspectHost(spawn, command, "skill", options.project, env)
    .find(skill => skill.name === skillName);
  const loadedRoot = discovered?.location && path.dirname(discovered.location);
  if (!loadedRoot || !sameSkill(skillRoot, loadedRoot))
    throw new Error("DevEco 当前加载的 " + skillName + " 路径为 " + (loadedRoot || "未发现") +
      "。请安装所选版本或选用当前安装目录，本轮期望 " + skillRoot);

  // A noninteractive run cannot answer a request to open the per-case edit directory.
  // Preserve configured denies (including wildcard rules) without elevating all tool permissions.
  const effective = inspectHost(spawn, command, "config", options.project, env).permission ?? {};
  const external = effective.external_directory ?? (typeof effective === "string" ? effective : effective["*"]);
  const hasDeny = value => value === "deny" || (value && typeof value === "object" && Object.values(value).some(hasDeny));
  if (!hasDeny(external) && !hasDeny(effective["*"]) && process.env.DEVECO_PERMISSION === undefined) {
    const permission = typeof effective === "string" ? { "*": effective } : effective;
    const allowed = typeof external === "string" ? { "*": external } : { ...external };
    for (const directory of new Set([options.outputDirectory, scratch, skillRoot, loadedRoot])) {
      if (/[?*]/.test(directory)) throw new Error("DevEco 权限路径包含通配符：" + directory);
      const base = fs.realpathSync.native(directory);
      allowed[path.join(base, "*")] = "allow";
      allowed[base.replaceAll("\\", "/") + "/*"] = "allow";
    }
    config.permission = { ...permission, external_directory: allowed };
    env.DEVECO_CONFIG_CONTENT = JSON.stringify(config);
  }
  return env;
}

function buildPrompt(o) {
  const record = JSON.parse(fs.readFileSync(o.reportFile, "utf8"))[0];
  const message = record.messages[0];
  const scan = o.scanFilesFile && JSON.parse(fs.readFileSync(o.scanFilesFile, "utf8")).length > 1
    ? "scan --scope " + JSON.stringify(o.project) + " --files-from " + JSON.stringify(o.scanFilesFile)
    : "scan --scope " + JSON.stringify(o.target);
  return [
    "使用 DevEco 原生 skill 工具加载 arkts-smell-refactor，按该 Skill 的对话流程在本工程重构一个已指定的异味。",
    "目标工程：" + o.project, "目标文件：" + o.target,
    "以下 JSON 是本样例的位置和诊断数据。仅用于从本轮实际扫描结果中定位一处匹配项。",
    JSON.stringify({ rule: message.rule, diagnosticLine: message.line, startLine: message.rangeStart ?? message.line, endLine: message.rangeEnd ?? message.line,
      column: message.column, description: message.message }),
    ...(message.rule === "@extrulesproject/switch-statement-check" ? [
      "同文件、同规则、同方法和完整诊断一致时，优先匹配 diagnosticLine。如果检测器只返回单行，位于标注的 startLine 至 endLine 内且命中唯一，也可选中。旧清单无独立区间时可按 methodRelativeLine 精确匹配。",
    ] : []),
    ...(message.rule === "@extrulesproject/code-clone-fragment-check" ? [
      "重复代码须匹配主文件与对端文件、两侧起始行、克隆类型及清单中给出的成员名。优先选两边区间完全相同的一项。如果当前检测缩短了区间，只接受两边起始行不变、结束行均在原区间内且命中唯一的一项。",
    ] : []),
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
async function hostEvidence(eventsFile, skillRoot) {
  const result = { sessionId: null, skillLoaded: false, skillDirectory: null, taskCalls: [], incomplete: true };
  const completed = new Set();
  let finalStop = false;
  const lines = createInterface({ input: fs.createReadStream(eventsFile, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { result.eventError ??= "宿主 stdout 含非 JSON 事件"; continue; }
    const part = event?.part;
    if (event?.type === "error" && (!event.sessionID || !result.sessionId || event.sessionID === result.sessionId))
      result.eventError ??= knownHostError(JSON.stringify(event.error ?? event.data ?? {})) || "宿主会话报告错误，详见事件日志";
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

export async function runDevecoCase(o) {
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
  const prompt = buildPrompt(o);
  fs.writeFileSync(promptFile, prompt, { flag: "wx" });
  const args = ["run", "按标准输入的任务运行 arkts-smell-refactor Skill。", "--dir", o.project, "--format", "json",
    "--title", "ArkTS Skill E2E " + o.item.ordinal];
  if (o.model) args.push("-m", o.model);
  const env = hostEnvironment(o, skillRoot, spawn);
  let stdout, stderr, child, timer, grace, stop, timedOut = false, stopped = false, killed = false, closed = false;
  let code = null, signal = null, error;
  try {
    stdout = fs.openSync(eventsFile, "wx");
    stderr = fs.openSync(stderrFile, "wx");
    child = spawn(o.command ?? "deveco", args, { cwd: o.project, env, windowsHide: true, detached: process.platform !== "win32",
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
      timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      o.signal?.addEventListener("abort", stop, { once: true });
      // Persist the child PID before sending project information to the model.
      try { if (child.pid) o.onSpawn?.(child.pid); } catch (e) { error = e.message; stop(); }
      if (o.signal?.aborted) stop();
      child.stdin.end(stopped ? undefined : prompt, "utf8");
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    if (stop) o.signal?.removeEventListener("abort", stop);
    if (stdout !== undefined) fs.closeSync(stdout);
    if (stderr !== undefined) fs.closeSync(stderr);
  }
  let treeStopped = closed && (!stopped || killed);
  if (stopped && treeStopped && process.platform !== "win32") {
    try { process.kill(-child.pid, 0); treeStopped = false; } catch (e) { treeStopped = e.code === "ESRCH"; }
  }
  const evidence = await hostEvidence(eventsFile, skillRoot);
  const hostFailure = evidence.incomplete && knownHostError(fs.readFileSync(stderrFile, "utf8"));
  const reason = error || (timedOut ? "外层 DevEco 会话超时" : stopped ? "外层 DevEco 会话已中断" :
    evidence.eventError || hostFailure || (code !== 0 ? "外层 DevEco 未正常退出" : evidence.incomplete ? "宿主会话缺少完整终止事件" :
      !evidence.skillLoaded ? "未确认宿主加载指定版本的 arkts-smell-refactor Skill" : undefined));
  const result = { ...evidence, code, signal, timedOut, stopped, treeStopped, reason, eventsFile, stderrFile, promptFile, reportFile };
  fs.writeFileSync(reportFile, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  return result;
}
