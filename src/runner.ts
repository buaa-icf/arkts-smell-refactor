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
  copyFile,
  copyTree,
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
import { interruptTestResults } from "./test_progress.js";
import { buildRepairPrompt } from "./prompts.js";
import { frozenUiFailureEvidence } from "./test_ui.js";
import { collectReactiveEvidence } from "./reactive_evidence.js";
import { arkUiEvidenceFile, collectArkUiEvidence } from "./arkui_evidence.js";
import { movedAccesses } from "./analysis/repair_evidence.js";
import { residualCloneEvidence } from "./smell.js";
import { completedPipeReview, finalReviewText, parseReview, formatRetryPrompt, preservesReview } from "./review_output.js";
import {
  failedHypiumCases,
  hostUnavailable,
  missingTestSelector,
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
export async function runSpec(
  name: string,
  spec: CommandSpec,
  context: Record<string, string>,
  defaultCwd: string,
  taskDir: string,
  dry = false,
  signal?: AbortSignal,
  taskDeadline?: number,
): Promise<CommandResult> {
  if (!spec.command) return result(name, "SKIPPED", { reason: "缺少 command" });
  const command = Array.isArray(spec.command)
      ? spec.command.map((s) => render(String(s), context))
      : render(spec.command, context),
    display = displayCommand(command),
    cwd = render(spec.cwd ?? defaultCwd, context);
  if (dry)
    return result(name, "DRY_RUN", { command: display, reason: "cwd=" + cwd });
  if (!isDir(cwd))
    return result(name, "BLOCKED", {
      command: display,
      reason: "工作目录不存在：" + cwd,
    });
  if (taskDeadline !== undefined && now() >= taskDeadline)
    return result(name, "BLOCKED", {
      command: display,
      reason: "单条异味总执行时间超过限制",
    });
  const started = now(),
    wallStarted = Date.now(),
    timeout = spec.timeoutSeconds ?? 1800,
    seconds = Math.min(
      timeout,
      taskDeadline === undefined ? Infinity : taskDeadline - started,
    );
  const log = path.join(taskDir, name + ".log"),
    isTest = /^test(?:-repair-\d+)?$/.test(name);
  if (isTest) {
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(log, "", "utf8");
  }
  const run = await runCommand(command, {
    cwd,
    signal,
    timeoutSeconds: seconds,
    onOutput: isTest ? (text) => fs.appendFileSync(log, text, "utf8") : undefined,
  });
  const ending = run.timedOut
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
  };
  if (run.cancelled && !run.timedOut) {
    interruptTest("同组门禁未通过，已由 fail-fast 终止", "TEST_GATE_CANCELLED");
    return result(name, "SKIPPED", {
      ...fields,
      reason: "同组门禁未通过，已由 fail-fast 终止",
    });
  }
  if (run.timedOut) {
    const reason =
      taskDeadline !== undefined && now() >= taskDeadline
        ? "单条异味总执行时间超过限制"
        : `步骤执行时间超过 ${timeout} 秒`;
    interruptTest(reason, "TEST_GATE_TIMEOUT");
    return result(name, "BLOCKED", { ...fields, reason });
  }
  if (run.error) {
    interruptTest(run.error, "TEST_GATE_INTERRUPTED");
    return result(name, "BLOCKED", { ...fields, reason: run.error });
  }
  const manifest = path.join(taskDir, "test-results.json");
  if (isTest && isFile(manifest) && readJson(manifest).status === "RUNNING") {
    const reason = `测试进程已退出（code=${run.code}），未保存最终测试状态`;
    interruptTest(reason, "TEST_GATE_INTERRUPTED");
    return result(name, "BLOCKED", { ...fields, exit_code: run.code, reason });
  }
  let passed = run.code === 0;
  if (spec.successOutputRegex)
    passed ||= new RegExp(spec.successOutputRegex, "i").test(run.output);
  // Fresh structured test evidence is more specific than a regex hit in noisy
  // previewer output (for example TLS timing statistics preceding a timeout).
  if (!passed && isTest && isFile(manifest) && fs.statSync(manifest).mtimeMs >= wallStarted) {
    const evidence = readJson(manifest);
    // A blocker in the baseline replay log does not change the candidate's assertion result.
    if (run.code === 1 && evidence.status === "FAIL" && evidence.classification &&
        evidence.classification === evidence.jobs?.at(-1)?.baselineComparison?.classification)
      return result(name, "FAIL", { ...fields, exit_code: run.code, reason: evidence.reason ?? null });
    if (evidence.status === "BLOCKED") {
      const job = evidence.jobs?.find((j: Json) => j.status === "BLOCKED");
      const reason = evidence.reason ?? job?.reason;
      if (reason) return result(name, "BLOCKED", { ...fields, exit_code: run.code, reason });
    }
  }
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
    manifest = isFile(cp) ? readJson(cp) : {},
    changes: string[] = manifest.changedProductionFiles ?? [];
  let issues: Json[] = review.issues ?? [],
    log =
      failed.output_file && isFile(failed.output_file)
        ? readText(failed.output_file).slice(-12000)
        : "";
  if (stage === "ui-behavior" && isFile(path.join(taskDir, arkUiEvidenceFile))) {
    const evidence = readJson(path.join(taskDir, arkUiEvidenceFile));
    const issues = (evidence.issues ?? []).filter((item: Json) => item.severity === "blocking");
    return { schemaVersion: "1.0", attempt, stage, classification: "ARKUI_BEHAVIOR_CHANGED",
      repairable: issues.length > 0, summary: failed.reason, changedProductionFiles: changes, issues };
  }
  if (stage === "build" && isFile(path.join(taskDir, "build-evidence.json"))) {
    const evidence = readJson(path.join(taskDir, "build-evidence.json"));
    if (evidence.engine === "devecocli") {
      const newFiles = new Set(manifest.newProductionFiles ?? []);
      const newSourceErrors = evidence.classification === "NEW_SOURCE_BUILD_ERRORS" &&
        Array.isArray(evidence.introducedErrors) && evidence.introducedErrors.length > 0 &&
        evidence.introducedErrors.every((issue: Json) => newFiles.has(issue.filePath) && changes.includes(issue.filePath));
      const additional = evidence.classification === "ADDITIONAL_BUILD_ERRORS" &&
        evidence.baseline?.status === "FAIL" && Array.isArray(evidence.introducedErrors) &&
        evidence.introducedErrors.length > 0;
      const introduced =
        typeof evidence.runId === "string" &&
        evidence.runId.length > 0 &&
        evidence.status === "FAIL" &&
        (newSourceErrors || (evidence.baseline?.runId === evidence.runId &&
          ((evidence.classification === "INTRODUCED_BUILD_FAILURE" && evidence.baseline?.status === "PASS") || additional)));
      return {
        schemaVersion: "1.0",
        attempt,
        stage,
        classification: introduced
          ? evidence.classification
          : (evidence.classification ?? "BUILD_ATTRIBUTION_UNAVAILABLE"),
        repairable: introduced,
        summary: newSourceErrors && introduced
          ? "编译诊断位于本轮新增的生产源码，修复后重新运行完整构建"
          : additional && introduced
          ? "基线构建已失败，仅修复本次补丁新增的编译诊断，修复后重新验证基线阻塞"
          : introduced
          ? "相同模块参数下：重构前基线通过，重构后失败，允许定向修复"
          : (evidence.reason ??
            "没有可证明本次引入构建失败的基线证据，不进入代码修复"),
        changedProductionFiles: changes,
        issues: (additional || newSourceErrors) && introduced ? evidence.introducedErrors : [],
        logTail: log,
        buildEvidence: evidence,
      };
    }
  }
  let cloneEvidence: Json[] = [], receiverEvidence: string[] = [];
  if (stage === "smell" && isFile(path.join(taskDir, "smell-after.json"))) {
    const findings = readJson(path.join(taskDir, "smell-after.json")) as unknown as Json[];
    cloneEvidence = residualCloneEvidence(task, findings);
    receiverEvidence = movedAccesses(task, findings);
    issues = findings.map((i) => {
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
  }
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
  let testBaseline: Json | undefined;
  const testAttribution: Json[] = [];
  if (stage === "test") {
    const jobs = currentTestFailures(taskDir);
    if (jobs !== null) {
      testBaseline = jobs.at(-1)?.baselineComparison;
      const cases: Json[] = [];
      for (const job of jobs)
        if (job.evidenceFiles["test_result.txt"])
          for (const c of failedHypiumCases(
            parseHypiumCases(job.evidenceFiles["test_result.txt"]),
          )) {
            const missingId = missingTestSelector(c.details);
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
        attributable = cases.every(
          (c) => missingTestSelector(c.details) ? c.uiEvidence.length > 0 : (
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
                .includes(task.target.symbol.toLowerCase()))),
        );
        unavailable =
          attributable && cases.every((c) => hostUnavailable(c.details));
      } else {
        log = jobs
          .filter((j) => j.evidenceFiles.log)
          .map((j) => readText(j.evidenceFiles.log))
          .join("\n\n");
        const diagnosticLocations = [...log.replaceAll("\\", "/").matchAll(/\bError Message:[^\r\n]*?\s+At File:\s*([^\r\n]+?\.(?:ets|ts)):\d+:\d+/gi)];
        attributable = diagnosticLocations.length > 0 && diagnosticLocations.every(([, file]) =>
          changes.some((change) => file.trim() === change || file.trim().endsWith("/" + change.replaceAll("\\", "/"))));
      }
      if (testBaseline) attributable = testBaseline.classification === "INTRODUCED_TEST_FAILURE";
      for (const job of jobs) {
        if (job.crash?.status === "captured" && typeof job.crash.summary === "string")
          log += "\n设备崩溃栈（本轮应用）\n" + job.crash.summary.slice(0, 2400);
      }
    }
  }
  const repairable =
    ["smell", "contract", "runtime", "linter", "review-agent"].includes(
      stage,
    ) ||
    (stage === "test" ? attributable && !unavailable
      : stage === "build" &&
        !unavailable &&
        (attributable ||
          (!!task.target.symbol &&
            log.toLowerCase().includes(task.target.symbol.toLowerCase()))));
  const classes: Record<string, string> = {
    smell: "SMELL_REMAINS_OR_MOVED",
    build: repairable
      ? "INTRODUCED_BUILD_FAILURE"
      : "UNATTRIBUTED_BUILD_FAILURE",
    test: testBaseline?.classification ?? (unavailable
      ? "TEST_HOST_UNAVAILABLE"
      : repairable
        ? "RELATED_TEST_FAILURE"
        : "UNATTRIBUTED_TEST_FAILURE"),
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
    classification: classes[stage] ?? "UNSUPPORTED_FAILURE",
    repairable,
    summary: unavailable
      ? "目标测试在 beforeAll 找不到测试宿主，未执行生产断言，不能归因于本次修改"
      : (review.summary ?? failed.reason ?? `${stage} 未通过`),
    changedProductionFiles: changes,
    ...(cloneEvidence.length ? { cloneEvidence } : {}),
    ...(receiverEvidence.length ? { receiverEvidence } : {}),
    ...(stage === "test" ? { testAttribution, ...(testBaseline ? {testBaseline} : {}) } : {}),
    issues,
    logTail: log,
  };
}
export function buildAgentFailureReport(
  taskDir: string,
  failed: CommandResult,
  attempt: number,
): Json {
  const files = fs
      .readdirSync(taskDir)
      .map((name) => path.join(taskDir, name))
      .filter(
        (p) =>
          path.dirname(p) === taskDir &&
          /^agent-change-attempt-.*\.json$/.test(path.basename(p)),
      )
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs),
    changes = files.length ? readJson(files[0]) : {},
    rejected = changes.rejectedFiles ?? [],
    log =
      failed.output_file && isFile(failed.output_file)
        ? readText(failed.output_file).slice(-12000)
        : "",
    noChange =
      log.includes("未产生允许的生产代码修改") || failed.exit_code === 5;
  const classification = rejected.length
      ? "MODIFICATION_BOUNDARY_VIOLATION"
      : noChange
        ? "NO_ALLOWED_PRODUCTION_CHANGE"
        : "AGENT_EXECUTION_FAILURE",
    summary = rejected.length
      ? "Agent 修改未授权文件；下一轮在授权范围内重新设计"
      : noChange
        ? "Agent 未完成可同步的生产变更"
        : (failed.reason ?? "Agent 执行失败，未形成可验证生产变更");
  return {
    schemaVersion: "1.0",
    attempt,
    stage: "repair-agent",
    classification,
    repairable: !!rejected.length || noChange,
    summary,
    candidateProductionFiles: changes.candidateProductionFiles ?? [],
    candidateProductionResources: changes.candidateProductionResources ?? [],
    rejectedFiles: rejected,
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
    logTail: log,
  };
}
type Progress = (name: string, status: string) => void;
type ReviewGatesReady = (completed: CommandResult[], pending: string[]) => (() => boolean) | void;
const reviewFailureSkip = "独立评审已定位候选的语义变化，返修后再执行";
export async function runGates(
  taskDir: string,
  task: RefactorTask,
  config: Config,
  context: Record<string, string>,
  dry: boolean,
  progress?: Progress,
  suffix = "",
  deadline?: number,
  onReviewGatesReady?: ReviewGatesReady,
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
  const changeFile = path.join(taskDir, "refactor-changes.json");
  if (!dry && task.smell_type === "code-clone" && isFile(changeFile)) {
    const manifest = readJson(changeFile), reviewContext = path.join(taskDir, "review-context.json");
    const dependencies = isFile(reviewContext) ? readJson(reviewContext).productionDependencies ?? [] : [];
    const started = now();
    const evidence = collectArkUiEvidence(taskDir, manifest.changedProductionFiles ?? [], dependencies);
    writeJson(path.join(taskDir, arkUiEvidenceFile), evidence);
    const status = evidence.blockingCount ? "FAIL" : "PASS";
    const current = result("ui-behavior" + suffix, status, { duration_seconds: round(now() - started),
      reason: evidence.blockingCount ? `发现 ${evidence.blockingCount} 处有前后证据的 ArkUI 行为变化` : "ArkUI 静态对照未发现可直接阻断的变化" });
    progress?.("ArkUI 行为对照", status);
    if (status === "FAIL") return [current, ...ordered.map(name =>
      result(name + suffix, "SKIPPED", { reason: "ArkUI 行为对照未通过，返修后重新验收" }))];
    ordered.unshift("ui-behavior");
    byName["ui-behavior"] = current;
  }
  const running = new Map(parallel.map(name => [name, (async () => {
      if (name === "linter" && config.linterMode === "skip") {
        byName[name] = result(name + suffix, "SKIPPED", {
          reason: "按 linterMode=skip 跳过，不参与验收或返修",
        });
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
  })()]));
  const reviewPrerequisites = parallel.filter(name => name === "smell" || name === "contract");
  const reviewStart = onReviewGatesReady && Promise.all(reviewPrerequisites.map(name => running.get(name))).then(() => {
    if (controller.signal.aborted || !reviewPrerequisites.every(name => byName[name].status === "PASS")) return;
    return onReviewGatesReady(ordered.flatMap(name => byName[name] ? [byName[name]] : []),
      ordered.filter(name => !byName[name]));
  });
  await Promise.all([...running.values(), reviewStart]);
  const reviewFailed = await reviewStart;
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
    if (reviewFailed?.()) {
      byName[name] = result(name + suffix, "SKIPPED", { reason: reviewFailureSkip });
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

async function reviewAlongsideGates(
  taskDir: string, task: RefactorTask, spec: CommandSpec, evidence: Json,
  name: string, signal: AbortSignal, deadline?: number,
): Promise<{ step: CommandResult; verdict: Json } | undefined> {
  // Give the reviewer immutable copies of its inputs and no access through this
  // workspace to half-written build/test reports. The completed gates are joined later.
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(taskDir, "overlap-review-"));
    for (const file of ["task.json", "review-prompt.md", "review-risk.json", "refactor-changes.json",
      "review-diff.patch", "review-context.json", "smell-after.json", "linter-after.json", "public-contract-results.json", arkUiEvidenceFile]) {
      const source = path.join(taskDir, file);
      if (isFile(source) && fs.lstatSync(source).isFile()) copyFile(source, path.join(dir, file));
    }
    for (const folder of ["baseline-production", "current-production", "review-context-production"]) {
      const source = path.join(taskDir, folder);
      if (isDir(source) && fs.lstatSync(source).isDirectory()) copyTree(source, path.join(dir, folder));
    }
    writeJson(path.join(dir, "gates.json"), evidence);
    const step = await runSpec(name, spec, contextFor(dir, task), dir, dir, false, signal, deadline);
    const verdict = step.status === "PASS" && step.output_file ? extractReviewJson(step.output_file) : null;
    if (verdict?.verdict === "PASS") return { step, verdict };
    const manifest = path.join(dir, "refactor-changes.json");
    if (verdict?.verdict === "FAIL" && isFile(manifest)) {
      const changed = new Set<string>(readJson(manifest).changedProductionFiles ?? []);
      const blocking = verdict.issues.filter((issue: Json) => issue.severity === "blocking");
      // Pending tests cannot supply evidence to the concurrent reviewer. Use a FAIL
      // early only when it identifies concrete changes in the frozen production diff.
      if (blocking.length && blocking.every((issue: Json) =>
        typeof issue.filePath === "string" && changed.has(issue.filePath.replaceAll("\\", "/")) &&
        Number.isSafeInteger(issue.line) && issue.line > 0 &&
        typeof issue.reason === "string" && issue.reason.trim() &&
        typeof issue.requiredFix === "string" && issue.requiredFix.trim())) {
        return { step: { ...step, status: "FAIL" }, verdict };
      }
    }
  } catch (error) {
    if (dir) {
      try { writeText(path.join(dir, "overlap-error.log"), (error as Error).message); }
      catch { /* Full review still runs after the gates. */ }
    }
  }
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
  return { schemaVersion: "1.0", taskId, verdict, steps };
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
  if (!["required", "skip"].includes(mode))
    throw new Error("linterMode 必须为 required 或 skip");
  const started = taskStartedAt ?? now(),
    timeout = config.taskTimeoutSeconds ?? 1200,
    deadline = dry || timeout <= 0 ? undefined : started + timeout,
    policy = { linterMode: mode },
    task = taskFromJson(readJson(path.join(taskDir, "task.json"))),
    context = contextFor(taskDir, task),
    results: CommandResult[] = [],
    attempts: Json[] = [];
  const finish = (
    terminal: CommandResult[],
    repairs: number,
    retries: number,
  ) => {
    const filtered = terminal.filter(
      (i) =>
        !(
          mode === "skip" &&
          i.name.split("-repair-")[0] === "linter" &&
          i.status === "SKIPPED"
        ),
    );

    const finalFailure = filtered.find(s => s.status === "BLOCKED") ??
      filtered.find(s => s.status === "FAIL" || s.status === "INCOMPLETE");
    const output = {
      ...finalResult(task.task_id, results, dry, filtered),
      validationPolicy: policy,
      agentPolicy: config.agentPolicy,
      repairAttempts: repairs,
      reviewRetries: retries,
      reviewFormatRetries: formatRetries,
      firstFailureStage: results.find(s => ["FAIL", "BLOCKED", "INCOMPLETE"].includes(s.status))?.name ?? null,
      finalFailureStage: finalFailure?.name ?? null,
      attempts,
      durationSeconds: round(now() - started),
      timeoutSeconds: timeout,
      timedOut: results.some(
        (s) =>
          s.status === "BLOCKED" &&
          s.reason?.includes("总执行时间超过限制"),
      ),
    };

    writeJson(path.join(taskDir, "result.json"), output);
    return output;
  };
  let formatRetries = 0;
  const saveFailure = (failure: Json, index: number | string) => {
    writeJson(path.join(taskDir, "failure-report.json"), failure);
    writeJson(path.join(taskDir, `failure-report-${index}.json`), failure);
  };
  if (config.refactorAgent) {
    const recheckFile = path.join(taskDir, "original-target-recheck.json");
    if (!dry) fs.rmSync(recheckFile, { force: true });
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
    );
    results.push(current);
    if (!dry && current.status !== "PASS") {
      const failure = buildAgentFailureReport(taskDir, current, 0);
      failure.stage = "refactor-agent";
      if (current.exit_code === 5 && failure.classification === "NO_ALLOWED_PRODUCTION_CHANGE" && isFile(recheckFile)) {
        const recheck = readJson(recheckFile);
        if (recheck.taskId === task.task_id) {
          failure.originalTarget = recheck;
          if (recheck.status === "NOT_REPRODUCED") {
            current.status = "INCOMPLETE";
            failure.classification = "ORIGINAL_TARGET_NOT_REPRODUCED";
            failure.summary = "原始源码复扫未复现该目标，本轮没有重构候选";
          } else if (recheck.status === "UNAVAILABLE") {
            current.status = "BLOCKED";
            failure.classification = "ORIGINAL_TARGET_RECHECK_UNAVAILABLE";
            failure.summary = "原始目标复核未完成：" + recheck.reason;
          } else if (recheck.status === "DETECTED") {
            failure.summary = "原始目标仍被 HomeCheck 命中，Agent 未完成生产变更";
          }
          current.reason = failure.summary;
          failure.repairable = false;
          failure.issues = [{ category: failure.classification, reason: failure.summary }];
        }
      }
      progress?.("重构 Agent", current.status);
      saveFailure(failure, "agent");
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
    progress?.("重构 Agent", current.status);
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
    const suffix = repairs ? "-repair-" + repairs : "";
    const gatesEvidence = { schemaVersion: "1.0", taskId: task.task_id, validationPolicy: policy, attempt: repairs };
    const overlap = new AbortController();
    let parallelReview: ReturnType<typeof reviewAlongsideGates> | undefined;
    let earlyReview: Awaited<ReturnType<typeof reviewAlongsideGates>>;
    const reviewer = config.reviewAgent;
    let gates: CommandResult[];
    try {
      gates = await runGates(
        taskDir,
        task,
        config,
        context,
        dry,
        progress,
        suffix,
        deadline,
        !dry && config.overlapReview && reviewer ? (completed, pending) => {
          progress?.("并行评审 Agent", "开始");
          parallelReview = reviewAlongsideGates(taskDir, task, reviewer, { ...gatesEvidence, gates: completed, pending },
            "review-agent" + suffix, overlap.signal, deadline).then(review => earlyReview = review);
          return () => earlyReview?.step.status === "FAIL";
        } : undefined,
      );
    } catch (error) {
      overlap.abort();
      await parallelReview;
      throw error;
    }
    results.push(...gates);
    const gatesPass = gates
      .filter((s) => !(mode === "skip" && s.name === "linter" + suffix))
      .every((s) => s.status === "PASS" || (dry && s.status === "DRY_RUN"));
    if (!gatesPass) overlap.abort();
    const early = await parallelReview;
    writeJson(path.join(taskDir, "gates.json"), { ...gatesEvidence, gates });
    let reviewResult: CommandResult;
    if (early && (gatesPass || gates.some(gate => gate.reason === reviewFailureSkip))) {
      writeJson(path.join(taskDir, `review${suffix}.json`), early.verdict);
      reviewResult = early.step;
      progress?.("并行评审 Agent", early.step.status);
    } else if (gatesPass && config.reviewAgent) {
      const spec = config.reviewAgent,
        maxRetries = dry ? 0 : Math.max(0, spec.maxEnvironmentRetries ?? 0);
      progress?.("评审 Agent", "开始");
      let retrySuffix = "", recoveredReview: Json | null = null;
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
        if (!dry) fs.rmSync(path.join(taskDir, `review${suffix}${retrySuffix}.json`), { force: true });
        if (reviewResult.status === "FAIL" || (reviewResult.exit_code != null && reviewResult.exit_code !== 0)) {
          if (reviewResult.status !== "BLOCKED" && reviewResult.exit_code === 1 && reviewResult.output_file)
            recoveredReview = completedPipeReview(reviewResult.output_file);
          if (recoveredReview) {
            reviewResult.status = "PASS";
            reviewResult.reason = "评审进程报告 EPIPE，已核实同一会话的完整终止事件和评审结论";
          } else {
            reviewResult.status = "BLOCKED";
            reviewResult.reason ??= `评审进程异常退出（code=${reviewResult.exit_code ?? "unknown"}），缺少可采信的评审结论`;
          }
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
        const reviewFile = path.join(taskDir, `review${suffix}${retrySuffix}.json`);
        let data = recoveredReview ?? extractReviewJson(reviewResult!.output_file!, reviewFile);
        if (recoveredReview) writeJson(reviewFile, recoveredReview);
        if (!data && config.reviewFormatAgent && formatRetries === 0 && (deadline === undefined || now() < deadline)) {
          const original = finalReviewText(reviewResult!.output_file!), prompt = formatRetryPrompt(original);
          if (prompt) {
            formatRetries++;
            reviewResult!.status = "BLOCKED";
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
              } else { reviewResult.status = "BLOCKED"; reviewResult.reason = "格式修复改变原评审内容、结论不自洽或仍无效"; }
            } else reviewResult.status = "BLOCKED";
          }
        }
        const verdict = String(data?.verdict ?? "UNCERTAIN").toUpperCase();
        if (reviewResult!.status === "PASS") reviewResult!.status = ["PASS", "FAIL"].includes(verdict) ? verdict as Status : "BLOCKED";
        if (reviewResult!.status === "BLOCKED")
          reviewResult!.reason = "评审输出为 UNCERTAIN 或缺少有效 verdict JSON";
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
      const stage = failed.name.startsWith("review-agent") ? "review-agent" : failed.name.split("-repair-")[0];
      const blockedJob = stage === "test" ? currentTestFailures(taskDir)?.at(-1) : undefined;
      const failure = stage === "build" && isFile(path.join(taskDir, "build-evidence.json"))
        ? buildFailureReport(taskDir, task, failed, repairs + 1)
        : {
            schemaVersion: "1.0", attempt: repairs + 1, stage,
            classification: stage === "review-agent" ? "REVIEW_RESULT_UNAVAILABLE" :
              (blockedJob?.baselineComparison?.classification ?? blockedJob?.classification ?? "GATE_BLOCKED"),
            summary: failed.reason, exitCode: failed.exit_code, log: failed.output_file, issues: [],
          };
      saveFailure({ ...failure, repairable: false }, repairs + 1);
      break;
    }
    let failure = buildFailureReport(taskDir, task, failed, repairs + 1);
    saveFailure(failure, repairs + 1);
    if (!failure.repairable || repairs >= maxRepairs || !config.repairAgent) break;
    let repaired = false;
    while (failure.repairable && repairs < maxRepairs) {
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
      saveFailure(failure, repairs + 1);
      if (current.status === "BLOCKED" || !failure.repairable) break;
    }
    if (!repaired) break;
  }
  return finish(terminal, repairs, retries);
}
