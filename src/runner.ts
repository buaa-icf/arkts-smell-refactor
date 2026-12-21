import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  Config,
  CommandResult,
  CommandSpec,
  Json,
  RefactorTask,
  Status,
} from "./models.js";
import { taskFromJson, targetPath } from "./models.js";
import {
  escapeRe,
  isDir,
  isFile,
  now,
  parents,
  readJson,
  readText,
  relative,
  round,
  within,
  writeJson,
  writeText,
  walk,
} from "./utils.js";
import { displayCommand, runCommand } from "./process.js";
import { watchAgent } from "./agent_progress.js";
import { IDLE_EXIT, progressFile } from "./agent_recovery.js";
import { recordFailure, type FailureHistory } from "./repair_policy.js";
import { interruptTestResults } from "./test_progress.js";
import { blockedFailure, gateBlocker, missingEvidence, observeGateReport } from "./gate_blockers.js";
import { buildRepairPrompt } from "./prompts.js";
import { frozenUiFailureEvidence } from "./test_ui.js";
import { collectReactiveEvidence } from "./reactive_evidence.js";
import { finalReviewText, parseReview, formatRetryPrompt, preservesReview } from "./review_output.js";
import {
  failedHypiumCases,
  hostUnavailable,
  missingUiId,
  parseHypiumCases,
} from "./test_execution.js";
export const PLACEHOLDERS = [
  "task_dir",
  "task_file",
  "risk_file",
  "prompt_file",
  "review_prompt_file",
  "review_format_prompt_file",
  "repair_prompt_file",
  "project_root",
  "workspace_root",
  "target_file",
  "backend_root",
  "harmony_root",
];
export function loadConfig(file: string): Config {
  const data = readJson(file);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("配置顶层必须为 JSON 对象");
  return data as Config;
}
export function contextFor(
  taskDir: string,
  task: RefactorTask,
): Record<string, string> {
  const backendRoot =
    parents(path.dirname(fileURLToPath(import.meta.url))).find(
      (p) => isFile(path.join(p, "package.json")) && isDir(path.join(p, "src")),
    ) ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const harmonyRoot =
    parents(path.dirname(targetPath(task)), task.project_root).find(
      (p) =>
        isFile(path.join(p, "build-profile.json5")) &&
        isFile(path.join(p, "hvigor/hvigor-config.json5")),
    ) ?? task.project_root;
  return {
    task_dir: taskDir,
    task_file: path.join(taskDir, "task.json"),
    risk_file: path.join(taskDir, "risk-report.json"),
    prompt_file: path.join(taskDir, "refactor-prompt.md"),
    review_prompt_file: path.join(taskDir, "review-prompt.md"),
    repair_prompt_file: path.join(taskDir, "repair-prompt.md"),
    project_root: task.project_root,
    workspace_root: task.workspace_root,
    target_file: targetPath(task),
    backend_root: backendRoot,
    harmony_root: harmonyRoot,
  };
}
export function render(value: string, context: Record<string, string>): string {
  for (const key of PLACEHOLDERS)
    value = value.replaceAll("{" + key + "}", context[key] ?? "");
  return value;
}
const result = (
  name: string,
  status: Status,
  fields: Partial<CommandResult> = {},
): CommandResult => ({ name, status, duration_seconds: 0, ...fields });
export function agentErrorOutput(output: string): string {
  const selected: string[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    let event: Json;
    try {
      event = JSON.parse(line);
    } catch {
      selected.push(line);
      continue;
    }
    if (!event || typeof event !== "object") continue;
    if (
      String(event.type ?? "")
        .toLowerCase()
        .endsWith("error") ||
      event.error
    )
      selected.push(JSON.stringify(event));
    else if (event.part && typeof event.part === "object") {
      const p = event.part;
      if (
        String(p.type ?? "")
          .toLowerCase()
          .endsWith("error") ||
        p.error
      )
        selected.push(JSON.stringify(p));
      else if (p.state?.status === "error")
        selected.push(String(p.state.error ?? p.state.output ?? "tool error"));
    }
  }
  return selected.join("\n");
}
function agentMirror(step: string): string | undefined {
  const repair = /^repair-agent-(\d+)$/.exec(step);
  if (step !== "refactor-agent" && !repair) return undefined;
  const suffix = repair ? "-repair-prompt-" + repair[1] : "";
  return "refactor-workspace" + suffix;
}
function agentAttemptFile(taskDir: string, step: string): string | undefined {
  const mirror = agentMirror(step);
  return mirror && path.join(taskDir, `agent-change-attempt-${mirror}.json`);
}

export async function runSpec(
  name: string,
  spec: CommandSpec,
  context: Record<string, string>,
  defaultCwd: string,
  taskDir: string,
  dry = false,
  signal?: AbortSignal,
  taskDeadline?: number,
  reserveSeconds = 0,
  retryReserveSeconds = reserveSeconds,
): Promise<CommandResult> {
  if (!spec.command) return result(name, "SKIPPED", { reason: "缺少 command" });
  const command = Array.isArray(spec.command)
      ? spec.command.map((s) => render(String(s), context))
      : render(spec.command, context),
    display = displayCommand(command),
    cwd = render(spec.cwd ?? defaultCwd, context);
  if (dry)
    return result(name, "DRY_RUN", { command: display, reason: "cwd=" + cwd });
  const attemptFile = agentAttemptFile(taskDir, name);
  if (attemptFile) fs.rmSync(attemptFile, { force: true });
  if (!isDir(cwd))
    return result(name, "BLOCKED", {
      command: display,
      classification: "WORKING_DIRECTORY_MISSING",
      reason: "工作目录不存在：" + cwd,
    });
  if (taskDeadline !== undefined && now() >= taskDeadline)
    return result(name, "BLOCKED", {
      command: display,
      reason: "单条异味总执行时间超过限制", timeoutKind: "task",
    });
  const started = now(),
    timeout = spec.timeoutSeconds ?? (name.startsWith("repair-agent-") ? 420 : 1800),
    available = taskDeadline === undefined ? Infinity : taskDeadline - started - reserveSeconds,
    idle = spec.idleTimeoutSeconds ?? (attemptFile ? 300 : 0),
    seconds = Math.min(timeout, available);
  if (available <= 0 && reserveSeconds > 0)
    return result(name, "BLOCKED", { command: display, timeoutKind: "validation-reserve",
      reason: "剩余时间已达到复测预留边界" });
  const log = path.join(taskDir, name + ".log"),
    isTest = /^test(?:-repair-\d+)?$/.test(name);
  if (isTest) {
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(log, "", "utf8");
  }
  // Only the bundled editing gate can safely restart its CLI in isolation.
  // Arbitrary commands keep the parent watchdog and are never replayed.
  const managed = !!attemptFile && idle > 0 && Array.isArray(command) &&
    command[2] === "refactor" && path.resolve(cwd, command[1]) === fileURLToPath(new URL("./gate.js", import.meta.url));
  const progress = managed ? progressFile(taskDir, agentMirror(name)!) : undefined;
  if (progress) fs.rmSync(progress, { force: true });
  const retryBudget = taskDeadline === undefined ? timeout :
    Math.min(timeout, taskDeadline - started - retryReserveSeconds);
  const invocation = managed ? [
    ...command, "--idle-seconds", String(idle), "--idle-retry", spec.maxIdleRetries === 1 ? "1" : "0",
    "--idle-retry-until", String(Date.now() + 1000 * retryBudget),
  ] : command;
  const watcher = attemptFile && idle > 0 ? watchAgent(!managed && idle < seconds ? idle : 0) : undefined;
  const reportForRun = observeGateReport(taskDir, name);
  const run = await runCommand(invocation, {
    cwd,
    forwardTermination: managed,
    signal: watcher && signal ? AbortSignal.any([watcher.signal, signal]) : watcher?.signal ?? signal,
    timeoutSeconds: seconds,
    onStdoutLine: watcher?.observe,
    onOutput: isTest ? (text) => fs.appendFileSync(log, text, "utf8") : undefined,
  }).finally(() => watcher?.stop());
  let diagnostic: CommandResult["agentProgress"];
  if (progress && isFile(progress)) {
    try { diagnostic = readJson(progress) as CommandResult["agentProgress"]; }
    catch { /* A hard deadline may interrupt the diagnostic write. Keep the process result. */ }
  }
  const lastIdle = diagnostic?.idleAttempts?.at(-1);
  const stalled = !run.timedOut && !signal?.aborted &&
    (watcher?.signal.aborted || (managed && run.code === IDLE_EXIT && lastIdle && lastIdle.decision !== "restart"));
  const ending = stalled ? "\nIDLE_TIMEOUT" : run.timedOut
    ? "\nTIMEOUT"
    : run.cancelled
      ? "\nCANCELLED_BY_FAIL_FAST"
      : "";
  if (isTest) fs.appendFileSync(log, ending, "utf8");
  else writeText(log, run.output + ending);
  const interruptTest = (reason: string, classification: string) => {
    if (isTest) interruptTestResults(taskDir, reason, classification);
  };
  const fields = {
    command: display,
    duration_seconds: round(now() - started),
    output_file: log,
    ...(watcher ? { agentProgress: diagnostic ?? watcher.summary() } : {}),
  };
  if (stalled && lastIdle?.progress.stream?.budgetExhausted) {
    const timeoutKind = taskDeadline === undefined || taskDeadline - started - retryReserveSeconds > timeout
      ? "step" : retryReserveSeconds > 0 ? "validation-reserve" : "task";
    return result(name, "BLOCKED", { ...fields, timeoutKind,
      reason: timeoutKind === "validation-reserve"
        ? `模型仍有增量，已为验证预留 ${round(retryReserveSeconds)} 秒，停止等待`
        : "模型仍有增量，已达到运行时限" });
  }
  if (stalled) return result(name, "BLOCKED", { ...fields, timeoutKind: "idle",
    reason: `Agent 连续 ${idle} 秒无新进展，已停止` +
      (lastIdle ? `（${lastIdle.progress.phase}，${lastIdle.decision}）` : "") });
  if (run.cancelled && !run.timedOut) {
    interruptTest("同组门禁未通过，已由 fail-fast 终止", "TEST_GATE_CANCELLED");
    return result(name, "SKIPPED", {
      ...fields,
      reason: "同组门禁未通过，已由 fail-fast 终止",
    });
  }
  if (run.timedOut) {
    const timeoutKind = available > timeout ? "step" : reserveSeconds > 0 ? "validation-reserve" : "task";
    const reason = timeoutKind === "task" ? "单条异味总执行时间超过限制"
      : timeoutKind === "validation-reserve" ? `已为复测预留 ${round(reserveSeconds)} 秒，停止返修`
      : `步骤执行时间超过 ${timeout} 秒`;
    interruptTest(reason, "TEST_GATE_TIMEOUT");
    return result(name, "BLOCKED", { ...fields, reason, timeoutKind });
  }
  if (run.error) {
    interruptTest(run.error, "TEST_GATE_INTERRUPTED");
    return result(name, "BLOCKED", { ...fields, reason: run.error,
      classification: isTest ? "TEST_GATE_INTERRUPTED" : "COMMAND_LAUNCH_FAILED" });
  }
  if (run.code === 6 && attemptFile && isFile(attemptFile) &&
      readJson(attemptFile).conflictingFiles?.length) {
    return result(name, "BLOCKED", { ...fields, exit_code: 6,
      reason: "工作区发生并发修改，已阻止整批回写" });
  }
  const report = reportForRun();
  if (isTest && report?.status === "RUNNING") {
    const reason = `测试进程已退出（code=${run.code}），未保存最终测试状态`;
    interruptTest(reason, "TEST_GATE_INTERRUPTED");
    return result(name, "BLOCKED", { ...fields, exit_code: run.code, reason, classification: "TEST_GATE_INTERRUPTED" });
  }
  let passed = run.code === 0;
  if (spec.successOutputRegex)
    passed ||= new RegExp(spec.successOutputRegex, "i").test(run.output);
  const blockers =
      spec.blockedOutputScope === "agent-errors"
        ? agentErrorOutput(run.output)
        : run.output,
    blocked =
      !passed && spec.blockedOutputRegex
        ? new RegExp(spec.blockedOutputRegex, "i").exec(blockers)
        : null;
  return result(name, passed ? "PASS" : blocked ? "BLOCKED" : "FAIL", {
    ...fields,
    exit_code: run.code,
    reason: blocked ? `环境或工具链阻塞（匹配：${blocked[0]}）` : null,
    ...(blocked ? gateBlocker(name, blockers, blocked[0], report) : {}),
  });
}
export function extractReviewJson(log: string, output?: string): Json | null {
  const candidate = parseReview(finalReviewText(log));
  if (output) {
    if (candidate) writeJson(output, candidate);
    else fs.rmSync(output, { force: true });
  }
  return candidate;
}
export function mentionsChanged(log: string, changes: string[]): boolean {
  const normalized = log.toLowerCase().replaceAll("\\", "/");
  return changes.some(
    (f) =>
      normalized.includes(f.toLowerCase().replaceAll("\\", "/")) ||
      normalized.includes(path.basename(f).toLowerCase()) ||
      new RegExp(
        `(?<![\\w$])${escapeRe(path.basename(f, path.extname(f)))}(?![\\w$])`,
        "i",
      ).test(log),
  );
}
export function currentTestFailures(taskDir: string): Json[] | null {
  const manifest = path.join(taskDir, "test-results.json");
  if (!isFile(manifest)) return null;
  const current = readJson(manifest),
    plan = path.resolve(current.plan ?? "");
  if (!within(plan, path.join(taskDir, "test-attempts"))) return [];
  return (current.jobs ?? [])
    .filter((j: Json) => ["FAIL", "BLOCKED"].includes(j.status))
    .map((j: Json) => ({
      ...j,
      evidenceFiles: Object.fromEntries(
        Object.entries({ log: j.log, ...j.artifacts }).filter(
          ([, f]) =>
            typeof f === "string" && within(f, path.dirname(plan)) && isFile(f),
        ),
      ),
    }));
}
export function buildFailureReport(
  taskDir: string,
  task: RefactorTask,
  failed: CommandResult,
  attempt: number,
): Json {
  // Formatting changes the transport step name, not the semantic review round.
  const logicalName = failed.name.replace(/-format$/, ""),
    stage = logicalName.replace(/-retry-\d+$/, "").split("-repair-")[0],
    suffix = logicalName.replace(/^review-agent/, ""),
    reviewFile = path.join(taskDir, `review${suffix}.json`),
    review =
      stage === "review-agent" && isFile(reviewFile)
        ? readJson(reviewFile)
        : {},
    cp = path.join(taskDir, "refactor-changes.json"),
    changes: string[] = isFile(cp)
      ? (readJson(cp).changedProductionFiles ?? [])
      : [];
  let issues: Json[] = review.issues ?? [],
    log =
      failed.output_file && isFile(failed.output_file)
        ? readText(failed.output_file).slice(-12000)
        : "";
  if (stage === "smell" && isFile(path.join(taskDir, "smell-after.json")))
    issues = (
      readJson(path.join(taskDir, "smell-after.json")) as unknown as Json[]
    ).map((i) => {
      const normalized = (i.filePath ?? "").replaceAll("\\", "/"),
        r = [...changes]
          .sort((a, b) => b.length - a.length)
          .find((p) => normalized === p || normalized.endsWith("/" + p));
      return {
        category: "remaining-smell",
        filePath: r ?? i.filePath ?? task.target.file_path,
        line: i.line,
        reason: i.message ?? "目标异味仍存在",
      };
    });
  if (stage === "linter" && isFile(path.join(taskDir, "linter-after.json")))
    issues = (
      readJson(path.join(taskDir, "linter-after.json")) as unknown as Json[]
    ).map((i) => ({
      ...i,
      category: "introduced-linter-defect",
      reason: i.message,
    }));
  if (
    stage === "runtime" &&
    isFile(path.join(taskDir, "runtime-smoke-results.json"))
  ) {
    const current = readJson(
      path.join(taskDir, "runtime-smoke-results.json"),
    ).current;
    if (current?.log && isFile(current.log))
      log = readText(current.log).slice(-12000);
  }
  if (
    stage === "contract" &&
    isFile(path.join(taskDir, "public-contract-results.json"))
  )
    log = JSON.stringify(
      readJson(path.join(taskDir, "public-contract-results.json")),
      null,
      2,
    );
  let attributable = mentionsChanged(log, changes),
    unavailable = false,
    hasCaseEvidence = false;
  const testAttribution: Json[] = [];
  if (stage === "test") {
    const jobs = currentTestFailures(taskDir);
    if (jobs !== null) {
      const cases: Json[] = [];
      for (const job of jobs)
        if (job.evidenceFiles["test_result.txt"])
          for (const c of failedHypiumCases(
            parseHypiumCases(job.evidenceFiles["test_result.txt"]),
          )) {
            const missingId = missingUiId(c.details);
            cases.push({
              ...c,
              missingId,
              uiEvidence: frozenUiFailureEvidence(taskDir, job, c, changes)
                .filter(e => !missingId || e.uiId === missingId),
              targeted:
                job.selectionReason === "target-named-suite" &&
                (job.expectedSuites ?? []).includes(c.suite),
            });
          }
      if (cases.length) {
        hasCaseEvidence = true;
        const formatted = (c: Json) =>
          `class=${c.suite}\ntest=${c.name}\n${c.details}\nresult=${c.result}`;
        log = cases.map(formatted).join("\n\n");
        for (const c of cases)
          if (c.uiEvidence.length) testAttribution.push({ suite: c.suite, caseName: c.name, evidence: c.uiEvidence });
        attributable = cases.every(c => {
          if (c.missingId) return c.uiEvidence.length > 0;
          return (
            c.targeted ||
            c.uiEvidence.length > 0 ||
            mentionsChanged(formatted(c), changes) ||
            changes.some((f) =>
              new RegExp(
                `^class=${escapeRe(path.basename(f, path.extname(f)))}(?:Instrument)?Test\\s*$`,
                "im",
              ).test(formatted(c)),
            ) ||
            (task.target.symbol &&
              formatted(c)
                .toLowerCase()
                .includes(task.target.symbol.toLowerCase()))
          );
        });
        unavailable =
          attributable && cases.every((c) => hostUnavailable(c.details));
      } else {
        log = jobs
          .filter((j) => j.evidenceFiles.log)
          .map((j) => readText(j.evidenceFiles.log))
          .join("\n\n");
        attributable = mentionsChanged(log, changes);
      }
    }
  }
  const repairable =
    ["smell", "contract", "runtime", "linter", "review-agent"].includes(
      stage,
    ) ||
    (stage === "test" && hasCaseEvidence
      ? attributable && !unavailable
      : ["build", "test"].includes(stage) &&
        !unavailable &&
        (attributable ||
          (!!task.target.symbol &&
            log.toLowerCase().includes(task.target.symbol.toLowerCase()))));
  const classes: Record<string, string> = {
    smell: "SMELL_REMAINS_OR_MOVED",
    build: repairable
      ? "INTRODUCED_BUILD_FAILURE"
      : "UNATTRIBUTED_BUILD_FAILURE",
    test: unavailable
      ? "TEST_HOST_UNAVAILABLE"
      : repairable
        ? "RELATED_TEST_FAILURE"
        : "UNATTRIBUTED_TEST_FAILURE",
    linter: "INTRODUCED_LINTER_FAILURE",
    runtime: "INTRODUCED_RUNTIME_INITIALIZATION_FAILURE",
    contract: "PUBLIC_CONTRACT_BREAK",
    "review-agent": "SEMANTIC_REVIEW_FAILURE",
  };
  if (stage === "test" && hasCaseEvidence && attributable && !unavailable) {
    const reactive = collectReactiveEvidence(taskDir, changes);
    writeJson(path.join(taskDir, "reactive-extraction.json"), reactive);
    issues = [...issues, ...reactive.issues];
  }
  return {
    schemaVersion: "1.0",
    attempt,
    stage,
    step: failed.name,
    classification: classes[stage] ?? "UNSUPPORTED_FAILURE",
    repairable,
    summary: unavailable
      ? "目标测试在 beforeAll 找不到测试宿主，未执行生产断言，不能归因于本次修改"
      : (review.summary ?? failed.reason ?? `${stage} 未通过`),
    changedProductionFiles: changes,
    ...(stage === "test" ? { testAttribution } : {}),
    issues,
    logTail: log,
  };
}
export function buildAgentFailureReport(
  taskDir: string,
  failed: CommandResult,
  attempt: number,
): Json {
  const file = agentAttemptFile(taskDir, failed.name),
    blocked = failed.status === "BLOCKED",
    timeout = blocked && (!!failed.timeoutKind || /执行时间超过/.test(failed.reason ?? "")),
    changes = file && !timeout && (!blocked || failed.exit_code === 6) && isFile(file) ? readJson(file) : {},
    conflicts: string[] = changes.conflictingFiles ?? [],
    rejected = blocked ? [] : changes.rejectedFiles ?? [],
    log =
      failed.output_file && isFile(failed.output_file)
        ? readText(failed.output_file).slice(-12000)
        : "",
    noChange = !blocked && (failed.exit_code === 5 ||
      (failed.exit_code == null && log.trimEnd().endsWith("未产生允许的生产代码修改")));
  const base = {
    schemaVersion: "1.0",
    attempt,
    stage: failed.name === "refactor-agent" ? "refactor-agent" : "repair-agent",
    step: failed.name,
    candidateProductionFiles: changes.candidateProductionFiles ?? [],
    candidateProductionResources: changes.candidateProductionResources ?? [],
    rejectedFiles: rejected,
    logTail: log,
  };
  if (conflicts.length) return {
    ...base, classification: "WORKSPACE_CONFLICT", repairable: false,
    summary: "工作区发生并发修改，已阻止整批回写", conflictingFiles: conflicts,
    issues: conflicts.map(filePath => ({ category: "workspace-conflict", filePath, reason: "文件已被其他操作修改" })),
  };
  if (timeout) return {
    ...base, classification: failed.timeoutKind === "idle" ? "AGENT_IDLE_TIMEOUT" : "AGENT_TIMEOUT",
    timeoutKind: failed.timeoutKind, agentProgress: failed.agentProgress, repairable: false,
    summary: failed.reason, issues: [{ category: "timeout", reason: failed.reason }],
  };
  const classification = rejected.length
      ? "MODIFICATION_BOUNDARY_VIOLATION"
      : noChange
        ? "NO_ALLOWED_PRODUCTION_CHANGE"
        : blocked && failed.classification && failed.classification !== "GATE_BLOCKED"
          ? failed.classification : "AGENT_EXECUTION_FAILURE",
    summary = rejected.length
      ? "Agent 修改未授权文件；下一轮在授权范围内重新设计"
      : noChange
        ? "Agent 未完成可同步的生产变更"
        : (failed.reason ?? "Agent 执行失败，未形成可验证生产变更");
  return {
    ...base,
    classification,
    repairable: !!rejected.length || noChange,
    summary,
    issues: rejected.length
      ? rejected.map((p: string) => ({
          category: "unauthorized-file-change",
          filePath: p,
          reason: "不属于允许回写的生产源码、入口或资源",
        }))
      : [
          {
            category: noChange ? "no-change" : "agent-execution",
            reason: summary,
          },
        ],
  };
}
type Progress = (name: string, status: string) => void;
export async function runGates(
  taskDir: string,
  task: RefactorTask,
  config: Config,
  context: Record<string, string>,
  dry: boolean,
  progress?: Progress,
  suffix = "",
  deadline?: number,
): Promise<CommandResult[]> {
  const gates = config.gates ?? {},
    ordered = [
      "smell",
      "build",
      ...("contract" in gates ? ["contract"] : []),
      ...("runtime" in gates ? ["runtime"] : []),
      "test",
      "linter",
    ],
    parallel = [
      "smell",
      "build",
      ...("contract" in gates ? ["contract"] : []),
      "linter",
    ],
    controller = new AbortController(),
    byName: Record<string, CommandResult> = {};
  await Promise.all(
    parallel.map(async (name) => {
      if (name === "linter" && config.linterMode === "skip") {
        byName[name] = result(name + suffix, "SKIPPED", { reason: "按 linterMode=skip 跳过，不参与验收或返修" });
        return;
      }
      const spec = gates[name];
      if (!spec || spec.enabled === false) {
        byName[name] = result(name + suffix, "SKIPPED", {
          reason: "未配置或已禁用",
        });
        return;
      }
      progress?.(name, "开始");
      const current = await runSpec(
        name + suffix,
        spec,
        context,
        task.project_root,
        taskDir,
        dry,
        controller.signal,
        deadline,
      );
      byName[name] = current;
      progress?.(name, current.status);
      if (!dry && ["FAIL", "BLOCKED"].includes(current.status))
        controller.abort();
    }),
  );
  let stopped = parallel.find((n) =>
    ["FAIL", "BLOCKED"].includes(byName[n].status),
  );
  for (const name of ["runtime", "test"].filter((n) => ordered.includes(n))) {
    const spec = gates[name];
    if (stopped) {
      byName[name] = result(name + suffix, "SKIPPED", {
        reason: `${stopped} 未通过，fail-fast 跳过`,
      });
      continue;
    }
    if (!spec || spec.enabled === false) {
      byName[name] = result(name + suffix, "SKIPPED", {
        reason: "未配置或已禁用",
      });
      continue;
    }
    progress?.(name, "开始");
    const current = await runSpec(
      name + suffix,
      spec,
      context,
      task.project_root,
      taskDir,
      dry,
      undefined,
      deadline,
    );
    byName[name] = current;
    progress?.(name, current.status);
    if (!dry && current.status !== "PASS") stopped = name;
  }
  return ordered.map((n) => byName[n]);
}
export function finalResult(
  taskId: string,
  steps: CommandResult[],
  dry = false,
  terminal = steps,
): Json {
  const statuses = terminal.map((s) => s.status),
    verdict = dry
      ? "DRY_RUN"
      : statuses.includes("FAIL")
        ? "FAIL"
        : statuses.includes("BLOCKED")
          ? "BLOCKED"
          : statuses.length > 0 && statuses.every((s) => s === "PASS")
            ? "PASS"
            : "INCOMPLETE";
  const blocked = verdict === "BLOCKED" ? terminal.find(step => step.status === "BLOCKED") : undefined;
  return { schemaVersion: "1.0", taskId, verdict, steps,
    ...(blocked?.classification ? { classification: blocked.classification } : {}) };
}
export async function executePipeline(
  taskDir: string,
  config: Config,
  dry = false,
  progress?: Progress,
  taskStartedAt?: number,
): Promise<Json> {
  taskDir = path.resolve(taskDir);
  const mode = config.linterMode ?? "required";
  if (!["required", "skip"].includes(mode)) throw new Error("linterMode 必须为 required 或 skip");
  const started = taskStartedAt ?? now(),
    timeout = config.taskTimeoutSeconds ?? 1200,
    deadline = dry || timeout <= 0 ? undefined : started + timeout,
    policy = { linterMode: mode },
    task = taskFromJson(readJson(path.join(taskDir, "task.json"))),
    context = contextFor(taskDir, task),
    results: CommandResult[] = [],
    attempts: Json[] = [];
  let gateHistory: FailureHistory | undefined;
  let repairStopReason: string | undefined;
  let reserve = config.validationReserveSeconds ?? Math.min(180, Math.max(0, timeout * 0.15));
  if (!Number.isFinite(reserve) || reserve < 0)
    throw new Error("validationReserveSeconds 必须是非负有限数");
  if (config.maxRepeatedFailures !== undefined &&
      (!Number.isInteger(config.maxRepeatedFailures) || config.maxRepeatedFailures < 0))
    throw new Error("maxRepeatedFailures 必须是非负整数");
  let lastFailure: Json | undefined;
  const finish = (
    terminal: CommandResult[],
    repairs: number,
    retries: number,
  ) => {
    const filtered = terminal.filter(i => !(mode === "skip" && i.name.split("-repair-")[0] === "linter" && i.status === "SKIPPED"));
    const output: Json = {
        ...finalResult(task.task_id, results, dry, filtered),
        validationPolicy: policy,
        agentPolicy: config.agentPolicy,
        repairAttempts: repairs,
        ...(repairStopReason ? { repairStopReason } : {}),
        reviewRetries: retries,
        reviewFormatRetries: formatRetries,
        attempts,
        durationSeconds: round(now() - started),
        timeoutSeconds: timeout,
        timedOut: results.some(
          (s) =>
            s.status === "BLOCKED" && s.reason?.includes("总执行时间超过限制"),
        ),
      };
    if (output.verdict === "PASS") fs.rmSync(path.join(taskDir, "failure-report.json"), { force: true });
    if (lastFailure && terminal.some(s => s.name === lastFailure!.step && s.status === output.verdict))
      output.classification = lastFailure.classification;
    writeJson(path.join(taskDir, "result.json"), output);
    return output;
  };
  let formatRetries = 0;
  const saveFailure = (failure: Json, index: number | string) => {
    lastFailure = failure;
    if (failure.stopReason) repairStopReason = failure.stopReason;
    writeJson(path.join(taskDir, "failure-report.json"), failure);
    writeJson(path.join(taskDir, `failure-report-${index}.json`), failure);
  };
  if (config.refactorAgent) {
    progress?.("重构 Agent", "开始");
    const current = await runSpec(
      "refactor-agent",
      config.refactorAgent,
      context,
      task.project_root,
      taskDir,
      dry,
      undefined,
      deadline,
      0,
      reserve,
    );
    results.push(current);
    progress?.("重构 Agent", current.status);
    if (!dry && current.status !== "PASS") {
      saveFailure(buildAgentFailureReport(taskDir, current, 0), "agent");
      const skipped = [
        "smell",
        "build",
        ...("contract" in (config.gates ?? {}) ? ["contract"] : []),
        ...("runtime" in (config.gates ?? {}) ? ["runtime"] : []),
        "test",
        "linter",
      ].map((n) =>
        result(n, "SKIPPED", { reason: "重构 Agent 未成功，无可验证结果" }),
      );
      writeJson(path.join(taskDir, "gates.json"), {
        schemaVersion: "1.0",
        taskId: task.task_id,
        validationPolicy: policy,
        gates: skipped,
      });
      results.push(
        ...skipped,
        result("review-agent", "SKIPPED", { reason: "重构 Agent 未成功" }),
      );
      return finish(results, 0, 0);
    }
  } else
    results.push(
      result("refactor-agent", "SKIPPED", {
        reason: "config 未配置 refactorAgent",
      }),
    );
  let repairs = 0,
    retries = 0,
    terminal: CommandResult[] = [];
  const maxRepairs = Math.max(0, Math.trunc(config.maxRepairAttempts ?? 3));
  while (true) {
    const validationStarted = now();
    const suffix = repairs ? "-repair-" + repairs : "",
      gates = await runGates(
        taskDir,
        task,
        config,
        context,
        dry,
        progress,
        suffix,
        deadline,
      );
    results.push(...gates);
    writeJson(path.join(taskDir, "gates.json"), {
      schemaVersion: "1.0",
      taskId: task.task_id,
      validationPolicy: policy,
      attempt: repairs,
      gates,
    });
    const gatesPass = gates.filter(s => !(mode === "skip" && s.name === "linter" + suffix)).every(
        (s) => s.status === "PASS" || (dry && s.status === "DRY_RUN"),
      );
    let reviewResult: CommandResult, uncertain: Json | undefined;
    if (gatesPass && config.reviewAgent) {
      const spec = config.reviewAgent,
        maxRetries = dry ? 0 : Math.max(0, spec.maxEnvironmentRetries ?? 0);
      progress?.("评审 Agent", "开始");
      let retrySuffix = "";
      for (let n = 0; ; n++) {
        retrySuffix = n ? "-retry-" + n : "";
        if (n) {
          retries++;
          progress?.(`评审 Agent 环境重试第${n}次`, "开始");
          const remaining =
            deadline === undefined ? Infinity : deadline - now();
          await new Promise((r) =>
            setTimeout(
              r,
              Math.min(
                60,
                spec.retryDelaySeconds ?? 2,
                Math.max(0, remaining),
              ) * 1000,
            ),
          );
        }
        reviewResult = await runSpec(
          "review-agent" + suffix + retrySuffix,
          spec,
          context,
          taskDir,
          taskDir,
          dry,
          undefined,
          deadline,
        );
        // Only a completed reviewer can return a semantic verdict. DevEco can
        // print a full PASS before terminating with EPIPE on the same attempt.
        if (reviewResult.status === "FAIL" || (reviewResult.exit_code != null && reviewResult.exit_code !== 0)) {
          reviewResult.status = "BLOCKED";
          reviewResult.classification ??= "REVIEW_EXECUTION_FAILURE";
          reviewResult.reason ??= `只读评审进程异常退出（code=${reviewResult.exit_code ?? "unknown"}），本轮没有可信的语义结论`;
        }
        if (
          reviewResult.status !== "BLOCKED" ||
          reviewResult.exit_code == null ||
          n >= maxRetries
        )
          break;
        results.push(reviewResult);
      }
      if (!dry && reviewResult!.status === "PASS") {
        let data = extractReviewJson(
            reviewResult!.output_file!,
            path.join(taskDir, `review${suffix}${retrySuffix}.json`),
          );
        if (!data && config.reviewFormatAgent && formatRetries === 0 && (deadline === undefined || now() < deadline)) {
          const original = finalReviewText(reviewResult!.output_file!), prompt = formatRetryPrompt(original);
          if (prompt) {
            formatRetries++;
            reviewResult!.status = "BLOCKED";
            reviewResult!.classification = "REVIEW_OUTPUT_INVALID";
            reviewResult!.reason = "评审 JSON 无效，尝试一次仅格式修复";
            results.push(reviewResult!);
            const promptFile = path.join(taskDir, `review-format-prompt${suffix}.md`);
            writeText(promptFile, prompt);
            reviewResult = await runSpec("review-agent" + suffix + retrySuffix + "-format", config.reviewFormatAgent,
              { ...context, review_format_prompt_file: promptFile }, taskDir, taskDir, false, undefined, deadline);
            if (reviewResult.status === "PASS") {
              const formatted = finalReviewText(reviewResult.output_file!);
              if (preservesReview(original, formatted)) {
                data = parseReview(formatted);
                writeJson(path.join(taskDir, `review${suffix}${retrySuffix}.json`), data);
              } else { reviewResult.status = "BLOCKED"; reviewResult.classification = "REVIEW_OUTPUT_INVALID"; reviewResult.reason = "格式修复改变原评审内容、结论不自洽或仍无效"; }
            } else reviewResult.status = "BLOCKED";
          }
        }
        if (reviewResult!.status === "PASS") {
          const verdict = typeof data?.verdict === "string" ? data.verdict.toUpperCase() : "";
          if (verdict === "PASS" || verdict === "FAIL") reviewResult!.status = verdict;
          else if (data && verdict === "UNCERTAIN") {
            uncertain = data;
            reviewResult!.status = "BLOCKED";
            reviewResult!.classification = missingEvidence(data).length ? "REVIEW_CONTEXT_INCOMPLETE" : "REVIEW_UNCERTAIN";
            reviewResult!.reason = typeof data.summary === "string" && data.summary.trim() ? data.summary : "语义评审结论为 UNCERTAIN";
          } else {
            reviewResult!.status = "BLOCKED";
            reviewResult!.classification = "REVIEW_OUTPUT_INVALID";
            reviewResult!.reason = "评审输出缺少有效 verdict JSON";
          }
        }
      }
      progress?.("评审 Agent", reviewResult!.status);
    } else
      reviewResult = result("review-agent" + suffix, "SKIPPED", {
        reason: gatesPass
          ? "config 未配置 reviewAgent"
          : "本次必需门禁未全部通过，Review 不执行",
      });
    results.push(reviewResult!);
    terminal = [...gates, reviewResult!];
    attempts.push({ attempt: repairs, steps: terminal });
    const failed =
      terminal.find((s) => s.status === "BLOCKED") ??
      terminal.find((s) => s.status === "FAIL");
    if (dry || !failed) break;
    if (failed.status === "BLOCKED") {
      const failure = blockedFailure(failed, repairs + 1, uncertain);
      failed.classification = failure.classification;
      saveFailure(failure, repairs + 1);
      break;
    }
    const gateFailure = buildFailureReport(taskDir, task, failed, repairs + 1);
    if (config.validationReserveSeconds === undefined && deadline !== undefined)
      reserve = Math.max(reserve, now() - validationStarted);
    if (config.repairAgent && maxRepairs > 0)
      gateHistory = recordFailure(gateFailure, gateHistory, config.maxRepeatedFailures);
    let failure = gateFailure;
    saveFailure(failure, repairs + 1);
    if (!failure.repairable || repairs >= maxRepairs || !config.repairAgent) break;
    let repaired = false;
    let editHistory: FailureHistory | undefined;
    while (failure.repairable && repairs < maxRepairs) {
      if (deadline !== undefined && deadline - now() <= reserve) {
        failure.repairable = false;
        failure.stopReason = "VALIDATION_BUDGET_RESERVED";
        failure.validationReserveSeconds = round(reserve);
        failure.summary += `。剩余时间不足以返修并预留 ${round(reserve)} 秒复测，停止自动返修`;
        saveFailure(failure, repairs + 1);
        break;
      }
      repairs++;
      const prompt = path.join(taskDir, `repair-prompt-${repairs}.md`);
      writeText(
        prompt,
        buildRepairPrompt(
          task,
          readJson(path.join(taskDir, "risk-report.json")),
          failure,
          repairs,
          mode,
        ),
      );
      context.repair_prompt_file = prompt;
      progress?.(`修复 Agent 第${repairs}轮`, "开始");
      const current = await runSpec(
        "repair-agent-" + repairs,
        config.repairAgent,
        context,
        task.project_root,
        taskDir,
        false,
        undefined,
        deadline,
        reserve,
      );
      results.push(current);
      progress?.(`修复 Agent 第${repairs}轮`, current.status);
      if (current.status === "PASS") {
        repaired = true;
        break;
      }
      terminal = [current];
      attempts.push({ attempt: repairs, steps: terminal });
      failure = buildAgentFailureReport(taskDir, current, repairs + 1);
      if (current.timeoutKind === "validation-reserve") {
        failure.stopReason = "VALIDATION_BUDGET_RESERVED";
        failure.validationReserveSeconds = round(reserve);
      }
      editHistory = recordFailure(failure, editHistory, config.maxRepeatedFailures);
      // A rejected edit never reached validation. Keep the last actual gate
      // diagnosis separate from the reason this attempt could not sync.
      failure.unresolvedGate = gateFailure;
      saveFailure(failure, repairs + 1);
      if (current.status === "BLOCKED" || !failure.repairable) break;
    }
    if (!repaired) break;
  }
  return finish(terminal, repairs, retries);
}
