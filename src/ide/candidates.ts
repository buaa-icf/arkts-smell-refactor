import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Json, Config, RefactorTask, CommandResult } from "../models.js";
import { taskFromJson } from "../models.js";
import { batchRecoveryOwner } from "../batch_owner.js";
import { loadDatasetTasks } from "../dataset.js";
import { autoConfig, findHarmonyRoot, prepareTask } from "../automatic.js";
import { readRelatedCloneRanges } from "../analysis/clone_ranges.js";
import {
  contextFor,
  executePipeline,
  finalResult,
  runGates,
} from "../runner.js";
import { prepareReviewMaterials } from "../workspace.js";
import { relocateFrozenTestPlan } from "../test_plan.js";
import { readTransaction, withApplicationLock } from "../client/apply.js";
import type { Candidate } from "../client/types.js";
import { candidateScanScope, preparedScanScope } from "./scan_scope.js";
import {
  copyFile,
  hash,
  isDir,
  isFile,
  now,
  readJson,
  readText,
  relative,
  round,
  writeJson,
  writeText,
} from "../utils.js";
import {
  BridgeContext,
  BridgeError,
  RULES,
  allowedProduction,
  configurationDigest,
  copyProject,
  discoverTools,
  inspectEnvironment,
  loadRun,
  safePath,
  same,
  snapshot,
} from "./common.js";

/** Use the selected issue's exact target and peers for preparation and baseline tests. */
export function taskForScannedIssue(
  issue: Json,
  original: string,
  stage: string,
  inputFile: string,
): RefactorTask {
  const targetRelative = relative(issue.absolutePath, original),
    message = { ...issue.rawMessage };
  const related = issue.relatedTargets ?? [];
  for (const r of related) {
    const replacement = `${path.basename(original)}/${relative(r.filePath, original)}`;
    for (const old of [
      r.reportedPath,
      r.filePath,
      String(r.reportedPath ?? "").replaceAll("/", "\\"),
    ].filter(Boolean))
      message.message = message.message.replaceAll(old, replacement);
  }
  message.message = message.message
    .replaceAll(original, stage)
    .replaceAll(original.replaceAll("\\", "/"), stage.replaceAll("\\", "/"));
  writeJson(inputFile, [
    {
      filePath: `${path.basename(original)}/${targetRelative}`,
      sourceProject: path.basename(original),
      commitHash: issue.commitHash ?? "",
      messages: [message],
    },
  ]);
  const task = loadDatasetTasks(
    inputFile,
    path.dirname(stage),
  )[0];
  task.target.related_targets = related.map((r: Json) => ({
    filePath: `${path.basename(original)}/${relative(r.filePath, original)}`,
    range: { startLine: r.startLine, endLine: r.endLine },
  }));
  return task;
}

export function prepareCandidate(
  ctx: BridgeContext,
  params: Json,
  run: string,
): Json {
  const issue = params.issue;
  if (!issue || !(issue.rule in RULES))
    throw new BridgeError("UNSUPPORTED_RULE", "插件仅开放四条已联调规则");
  const target = safePath(ctx.root, issue.absolutePath);
  if (!isFile(target) || hash(target) !== issue.sourceSha256)
    throw new BridgeError(
      "BASELINE_CHANGED",
      "检测后目标代码已变化，请重新检测",
    );
  const original = findHarmonyRoot(target, ctx.root);
  if (!original)
    throw new BridgeError("INVALID_INPUT", "目标不属于可构建的 Harmony 工程");
  if (!allowedProduction(relative(target, original)))
    throw new BridgeError("INVALID_INPUT", "目标不属于允许重构的生产源码");
  const related = issue.relatedTargets ?? [];
  for (const r of related) {
    const p = safePath(original, r.filePath);
    if (
      !isFile(p) ||
      !allowedProduction(relative(p, original)) ||
      findHarmonyRoot(p, ctx.root) !== original
    )
      throw new BridgeError(
        "INVALID_INPUT",
        "关联片段必须属于同一 Harmony 工程",
      );
    if (hash(p) !== r.sourceSha256)
      throw new BridgeError("BASELINE_CHANGED", "检测后关联片段已变化");
  }
  const instructions = String(params.instructions ?? "");
  const scanScope = preparedScanScope(ctx, {
    issue,
    ...(params.scanScope !== undefined ? { scanScope: params.scanScope } : {}),
  });
  if (instructions.length > 8000)
    throw new BridgeError("INVALID_INPUT", "业务说明最多 8000 字符");
  const baseline = snapshot(original);
  ctx.emit("workflow.changed", { status: "冻结工程基线并分析风险…" });
  const saved = path.join(run, "baseline");
  copyProject(original, saved);
  if (!same(snapshot(saved), baseline) || !same(snapshot(original), baseline))
    throw new BridgeError("BASELINE_CHANGED", "创建快照期间工程已变化");
  const stage = path.join(run, "staging", path.basename(original));
  copyProject(saved, stage);
  const targetRelative = relative(target, original);
  const task = taskForScannedIssue(issue, original, stage, path.join(run, "input.json"));
  const cloneRanges = readRelatedCloneRanges(params.cloneRanges);
  if (task.smell_type === "code-clone" && cloneRanges.length && related.length === 1)
    task.raw = { ...task.raw, relatedCloneRanges: cloneRanges };
  const platformVerification = !!(batchRecoveryOwner() && process.env.ARKTS_BATCH_WORKFLOW_SPEC);
  const taskDir = path.join(run, "backend"),
    { risk } = prepareTask(task, taskDir, ctx.config.linterMode ?? "required", platformVerification ? "platform" : "agent");
  if (instructions.trim())
    fs.appendFileSync(
      path.join(taskDir, "refactor-prompt.md"),
      "\n\n用户业务说明（不得改变平台约束和门禁）：\n" + instructions,
      "utf8",
    );
  const prepared = {
    taskHandle: path.basename(run),
    taskId: task.task_id,
    scanScope,
    originalRoot: original,
    targetRelativePath: targetRelative,
    issue,
    baselineFiles: baseline,
    configDigest: configurationDigest(ctx),
    risk,
    runDirectory: run,
    instructions,
    ...(platformVerification ? { platformVerification } : {}),
  };
  writeJson(path.join(run, "prepared.json"), prepared);
  return prepared;
}
export function pipelineConfig(
  ctx: BridgeContext,
  taskDir: string,
  mode: "execute" | "validate" = "execute",
  baseline?: string,
): Config {
  const task = taskFromJson(readJson(path.join(taskDir, "task.json"))),
    config = autoConfig(
      task,
      taskDir,
      discoverTools(ctx.config),
      readJson(path.join(taskDir, "runtime-smoke-plan.json")),
      readJson(path.join(taskDir, "public-contract-plan.json")),
      ctx.config.linterMode ?? "required",
      // Validation never edits code. Keep unused editing-agent construction independent
      // of legacy refactor environment settings; only the reviewer model is relevant.
      mode === "validate"
        ? { refactor: { model: "", variant: "" } }
        : {},
    ),
    settings = path.join(taskDir, "bridge-settings.json");
  if (mode === "validate") {
    delete config.refactorAgent;
    delete config.repairAgent;
    delete config.agentPolicy?.refactor;
    config.maxRepairAttempts = 0;
  }
  writeJson(settings, ctx.config);
  // All candidate/apply checks use the plugin's direct HomeCheck entry rather than the benchmark/CLOC script.
  if (ctx.config.homecheck)
    config.gates!.smell.command = [
      process.execPath,
      fileURLToPath(new URL("../ide_bridge.js", import.meta.url)),
      "--gate",
      "smell",
      "--task-dir",
      taskDir,
      "--settings",
      settings,
      "--source-root",
      task.project_root,
      "--scanner",
      ctx.scanner,
      ...(baseline && task.smell_type === "code-clone" ? ["--baseline-project", baseline] : []),
    ];
  return config;
}
export async function runPipelineLogged(
  ctx: BridgeContext,
  taskDir: string,
  config: Config,
): Promise<Json> {
  const logged = new Map<string, number>();
  const flushLogs = () => {
    for (const file of fs
      .readdirSync(taskDir)
      .filter((n) => n.endsWith(".log"))) {
      const p = path.join(taskDir, file),
        text = readText(p),
        offset = logged.get(p) ?? 0;
      if (text.length > offset) ctx.log(`\n[${file}]\n` + text.slice(offset));
      logged.set(p, text.length);
    }
  };
  const result = await executePipeline(
    taskDir,
    config,
    false,
    (name, status) => {
      ctx.emit("step.updated", { stepId: name, status });
      ctx.emit("workflow.changed", { status: `${name}: ${status}` });
      // Completed step logs can be delivered without reading the original project or leaking stdout into JSONL.
      flushLogs();
    },
  );
  flushLogs();
  return result;
}
export function summarizeFailure(taskDir: string, result: Json): void {
  for (const step of result.steps ?? []) {
    if (!["FAIL", "BLOCKED", "INCOMPLETE"].includes(step.status)) continue;
    let reason = step.reason ?? "";
    if (
      step.name.startsWith("smell") &&
      step.status === "FAIL" &&
      isFile(path.join(taskDir, "smell-after.json"))
    ) {
      const issues = readJson(path.join(taskDir, "smell-after.json"));
      if (issues.length)
        reason =
          `候选仍有 ${issues.length} 条目标或变更异味：` +
          String(issues[0].message).slice(0, 350);
    }
    if (step.output_file) {
      const p = safePath(taskDir, step.output_file);
      if (isFile(p)) {
        const text = readText(p).slice(-12000);
        if (text.includes("SMELL_GATE_BLOCKED:"))
          reason = text
            .split("SMELL_GATE_BLOCKED:")
            .at(-1)!
            .split("\n")[0]
            .slice(0, 500);
        if (!reason)
          reason =
            /(?:^|\n)\s*(?:error:|Error:)\s*(.+)/
              .exec(text)?.[1]
              ?.slice(0, 500) ??
            `进程退出码 ${step.exit_code}；请查看 ${path.basename(p)}`;
        step.logPath = p;
      }
    }
    if (reason) {
      step.reason = reason;
      if (result.verdict !== "PASS")
        result.failureReason = `${step.name}：${reason}`;
    }
  }
}
export function copyArtifacts(
  source: string,
  destination: string,
  oldStage: string,
  newStage: string,
  verifiedSource?: { root: string; files: Record<string, string> },
): void {
  fs.mkdirSync(destination, { recursive: true });
  const names = [
    "task.json",
    "risk-report.json",
    "review-risk.json",
    "refactor-prompt.md",
    "review-prompt.md",
    "public-contract-before.json",
    "public-contract-plan.json",
    "runtime-smoke-plan.json",
  ];
  for (const name of names) {
    const p = path.join(source, name);
    if (!isFile(p)) continue;
    const text = readText(p)
      .replaceAll(
        JSON.stringify(oldStage).slice(1, -1),
        JSON.stringify(newStage).slice(1, -1),
      )
      .replaceAll(oldStage, newStage)
      .replaceAll(
        oldStage.replaceAll("\\", "/"),
        newStage.replaceAll("\\", "/"),
      );
    writeText(path.join(destination, name), text);
  }
  for (const dir of ["baseline-production", "runtime-smoke-baseline"])
    if (isDir(path.join(source, dir)))
      copyProject(path.join(source, dir), path.join(destination, dir));
  // Legacy runs may not have a frozen plan. Preserve it whenever available,
  // including candidate revalidation and post-application validation.
  if (isFile(path.join(source, "baseline-test-plan.json"))) {
    const sourceRoot = taskFromJson(
      readJson(path.join(source, "task.json")),
    ).project_root;
    // Completed runs may discard staging, but never their frozen test selection.
    // Reuse a fully verified reconstruction without recreating the old cache.
    let snapshotRoot: string | undefined,
      sourceMissing = false;
    try {
      fs.lstatSync(sourceRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      sourceMissing = true;
    }
    if (sourceMissing && verifiedSource) {
      if (!same(snapshot(verifiedSource.root), verifiedSource.files))
        throw new BridgeError("CANDIDATE_CHANGED", "重建工程与冻结清单不同");
      snapshotRoot = verifiedSource.root;
    }
    relocateFrozenTestPlan(
      source,
      destination,
      sourceRoot,
      taskFromJson(readJson(path.join(destination, "task.json"))).project_root,
      snapshotRoot,
    );
  }
}
export function freezeCandidate(
  ctx: BridgeContext,
  run: string,
  stage: string,
  original: string,
  preparedRun: string,
  prepared: Json,
  result: Json,
  digest: string,
  verifiedSubmission?: Record<string, string>,
): Json {
  if (configurationDigest(ctx) !== digest)
    throw new BridgeError(
      "BASELINE_CHANGED",
      "验证期间工具或配置变化，请重新验证",
    );
  const taskDir = path.join(run, "backend");
  summarizeFailure(taskDir, result);
  const before = prepared.baselineFiles,
    after = snapshot(stage),
    deleted = Object.keys(before).filter((p) => !(p in after)),
    changed = Object.keys(after).filter((p) => before[p] !== after[p]);
  if (verifiedSubmission && !same(after, verifiedSubmission))
    throw new BridgeError("WORKSPACE_CHANGED", "验收期间源码变化，本轮结果不能封存，请停止编辑后重试");
  if (deleted.length || changed.some((p) => !allowedProduction(p)))
    throw new BridgeError(
      "INVALID_INPUT",
      "候选包含删除、重命名或非生产修改，整项拒绝应用",
    );
  if (!same(snapshot(original), before))
    throw new BridgeError("BASELINE_CHANGED", "原工程已变化，候选失效");
  const changes = changed.map((name) => {
    const dest = path.join(run, "content/after", name);
    copyFile(path.join(stage, name), dest);
    if (name in before)
      copyFile(
        path.join(preparedRun, "baseline", name),
        path.join(run, "content/before", name),
      );
    if (hash(dest) !== after[name] || (name in before &&
        hash(path.join(run, "content/before", name)) !== before[name]))
      throw new BridgeError("CANDIDATE_CHANGED", "封存期间候选或基线内容变化");
    return {
      relativePath: name,
      kind: ("/" + name).includes("/src/main/resources/")
        ? "resource"
        : "source",
      changeType: name in before ? "modified" : "added",
      beforeSha256: before[name] ?? null,
      afterSha256: after[name],
      size: fs.statSync(dest).size,
    };
  });
  if (!changes.length && result.verdict === "PASS") {
    result.verdict = "FAIL";
    result.reason = result.failureReason = "候选没有最终生产修改";
  }
  writeJson(path.join(taskDir, "result.json"), result);
  const manifest = {
    candidateId: path.basename(run),
    taskHandle: path.basename(preparedRun),
    taskId: prepared.taskId,
    scanScope: preparedScanScope(ctx, prepared),
    originalRoot: original,
    baselineFiles: before,
    afterFiles: after,
    configDigest: digest,
    changes,
    verdict: result.verdict,
    runDirectory: run,
    result,
  };
  writeJson(path.join(run, "candidate.json"), manifest);
  return { candidate: manifest, result, runDirectory: run };
}
export type PipelineRunner = (
  ctx: BridgeContext,
  taskDir: string,
  config: Config,
) => Promise<Json>;
export async function executeCandidate(
  ctx: BridgeContext,
  params: Json,
  run: string,
  runner: PipelineRunner = runPipelineLogged,
): Promise<Json> {
  const [preparedRun, prepared] = loadRun(
      ctx,
      params.taskHandle,
      "prepared.json",
    ),
    original = prepared.originalRoot;
  if (
    !same(snapshot(original), prepared.baselineFiles) ||
    configurationDigest(ctx) !== prepared.configDigest
  )
    throw new BridgeError(
      "BASELINE_CHANGED",
      "准备后工程或工具配置变化，请重新分析",
    );
  if (!inspectEnvironment(ctx.config).canRefactor)
    throw new BridgeError("TOOL_UNAVAILABLE", "重构环境不完整，请先检查环境");
  if (
    !same(snapshot(path.join(preparedRun, "baseline")), prepared.baselineFiles)
  )
    throw new BridgeError("CANDIDATE_CHANGED", "冻结工程基线已变化");
  const stage = path.join(run, "staging", path.basename(original));
  copyProject(path.join(preparedRun, "baseline"), stage);
  const taskDir = path.join(run, "backend");
  copyArtifacts(
    path.join(preparedRun, "backend"),
    taskDir,
    path.join(preparedRun, "staging"),
    path.dirname(stage),
    { root: stage, files: prepared.baselineFiles },
  );
  const result = await runner(ctx, taskDir, pipelineConfig(ctx, taskDir, "execute", path.join(preparedRun, "baseline")));
  return freezeCandidate(
    ctx,
    run,
    stage,
    original,
    preparedRun,
    prepared,
    result,
    prepared.configDigest,
  );
}
export function loadCandidateForValidation(
  ctx: BridgeContext,
  id: string,
): [string, Json, string, Json] {
  const [run, candidate] = loadRun(ctx, id, "candidate.json"),
    original = candidate.originalRoot;
  if (!same(snapshot(original), candidate.baselineFiles))
    throw new BridgeError(
      "BASELINE_CHANGED",
      "原工程已变化或候选已应用，请重新检测",
    );
  const [preparedRun, prepared] = loadRun(
    ctx,
    candidate.taskHandle,
    "prepared.json",
  );
  if (
    prepared.originalRoot !== original ||
    !same(prepared.baselineFiles, candidate.baselineFiles) ||
    !same(snapshot(path.join(preparedRun, "baseline")), candidate.baselineFiles)
  )
    throw new BridgeError("CANDIDATE_CHANGED", "冻结基线已变化");
  verifyCandidateContents(run, candidate);
  return [run, candidate, preparedRun, prepared];
}

function verifyCandidateContents(run: string, candidate: Json): void {
  if (!candidate.changes?.length)
    throw new BridgeError("INVALID_INPUT", "此记录没有生产代码候选变更");
  const names = new Set<string>();
  for (const item of candidate.changes) {
    const name = item.relativePath;
    if (
      typeof name !== "string" ||
      !allowedProduction(name) ||
      names.has(name.toLowerCase())
    )
      throw new BridgeError("CANDIDATE_CHANGED", "候选文件路径不合法");
    names.add(name.toLowerCase());
    for (const phase of ["before", "after"]) {
      const expected = item[phase + "Sha256"] ?? null,
        manifest =
          candidate[phase === "before" ? "baselineFiles" : "afterFiles"];
      if (expected !== (manifest[name] ?? null))
        throw new BridgeError("CANDIDATE_CHANGED", "候选哈希与清单不一致");
      if (expected !== null) {
        const file = safePath(run, path.join(run, "content", phase, name));
        if (!isFile(file) || hash(file) !== expected)
          throw new BridgeError("CANDIDATE_CHANGED", "冻结候选内容已变化");
      }
    }
  }
  const deleted = Object.keys(candidate.baselineFiles).some(
      (p) => !(p in candidate.afterFiles),
    ),
    changed = Object.keys(candidate.afterFiles).filter(
      (p) => candidate.afterFiles[p] !== candidate.baselineFiles[p],
    );
  if (
    deleted ||
    changed.length !== names.size ||
    changed.some((p) => !names.has(p.toLowerCase()))
  )
    throw new BridgeError("CANDIDATE_CHANGED", "候选变更清单与前后工程不一致");
}
export function checkCandidate(ctx: BridgeContext, id: string): Json {
  const [, candidate] = loadCandidateForValidation(ctx, id);
  if (
    candidate.verdict !== "PASS" ||
    configurationDigest(ctx) !== candidate.configDigest
  )
    throw new BridgeError(
      "BASELINE_CHANGED",
      "工程、工具配置或候选验证结论不满足应用条件",
    );
  return candidate;
}
export async function validateCandidate(
  ctx: BridgeContext,
  params: Json,
  run: string,
  runner: PipelineRunner = runPipelineLogged,
): Promise<Json> {
  const [oldRun, candidate, preparedRun, prepared] = loadCandidateForValidation(
      ctx,
      params.candidateId,
    ),
    digest = configurationDigest(ctx),
    original = candidate.originalRoot,
    stage = path.join(run, "staging", path.basename(original));
  copyProject(path.join(preparedRun, "baseline"), stage);
  for (const item of candidate.changes)
    copyFile(
      path.join(oldRun, "content/after", item.relativePath),
      safePath(stage, path.join(stage, item.relativePath)),
    );
  if (!same(snapshot(stage), candidate.afterFiles))
    throw new BridgeError("CANDIDATE_CHANGED", "重建候选与冻结清单不同");
  const taskDir = path.join(run, "backend");
  copyArtifacts(
    path.join(oldRun, "backend"),
    taskDir,
    path.join(oldRun, "staging"),
    path.dirname(stage),
    { root: stage, files: candidate.afterFiles },
  );
  for (const item of candidate.changes)
    if (item.beforeSha256)
      copyFile(
        path.join(oldRun, "content/before", item.relativePath),
        path.join(taskDir, "baseline-production", item.relativePath),
      );
  writeJson(path.join(taskDir, "refactor-changes.json"), {
    changedProductionFiles: candidate.changes
      .filter((i: Json) => i.kind === "source")
      .map((i: Json) => i.relativePath),
    changedProductionResources: candidate.changes
      .filter((i: Json) => i.kind === "resource")
      .map((i: Json) => i.relativePath),
  });
  const task = taskFromJson(readJson(path.join(taskDir, "task.json")));
  prepareReviewMaterials(
    taskDir,
    task.project_root,
    readJson(path.join(taskDir, "refactor-changes.json"))
      .changedProductionFiles,
  );
  const plan = pipelineConfig(ctx, taskDir, "validate", path.join(preparedRun, "baseline"));
  ctx.emit("workflow.changed", {
    status: "正在重新验证冻结候选：执行门禁与评审…",
  });
  const result = await runner(ctx, taskDir, plan);
  result.refactorEvidenceFrom = oldRun;
  for (const step of result.steps ?? [])
    if (step.name === "refactor-agent" && step.status === "SKIPPED")
      step.reason = "使用已有冻结候选，不再次执行重构 Agent";
  if (!same(snapshot(stage), candidate.afterFiles))
    throw new BridgeError("CANDIDATE_CHANGED", "验证期间候选源码已变化");
  const response = freezeCandidate(
    ctx,
    run,
    stage,
    original,
    preparedRun,
    prepared,
    result,
    digest,
  );
  response.candidate.revalidatedFrom = candidate.candidateId;
  writeJson(path.join(run, "candidate.json"), response.candidate);
  return response;
}
function verifyCandidatePass(run: string, candidate: Json, linterMode: string) {
  const evidence = (file: string) => readJson(safePath(run, path.join(run, "backend", file)));
  const result = evidence("result.json"), gates = evidence("gates.json");
  const final = Array.isArray(result.attempts) ? result.attempts.at(-1) : undefined;
  const steps = Array.isArray(final?.steps) ? final.steps : [], review = steps.at(-1);
  if (result.verdict !== "PASS" || !same(result, candidate.result) ||
      result.taskId !== candidate.taskId || gates.taskId !== candidate.taskId ||
      result.validationPolicy?.linterMode !== linterMode || !same(gates.validationPolicy, result.validationPolicy) ||
      !Number.isSafeInteger(final?.attempt) || final.attempt < 0 || gates.attempt !== final.attempt ||
      !Array.isArray(gates.gates) || !same(gates.gates, steps.slice(0, -1)))
    throw new BridgeError("CANDIDATE_CHANGED", "候选最终验收记录与当前任务或门禁不一致");
  const suffix = final.attempt ? `-repair-${final.attempt}` : "";
  const required = ["smell", "build", "test", "linter"];
  if (required.some((name) => !gates.gates.some((step: Json) => step.name === name + suffix)) ||
      !gates.gates.every((step: Json) => step.status === "PASS" ||
        (step.name === "linter" + suffix && linterMode === "skip" && step.status === "SKIPPED")) ||
      review?.status !== "PASS" || !new RegExp(`^review-agent${suffix}(?:-retry-[1-9][0-9]*)?(?:-format)?$`).test(review.name))
    throw new BridgeError("CANDIDATE_CHANGED", "候选缺少本轮门禁及独立评审通过的证据");
  const reviewFile = review.name.replace(/^review-agent/, "review").replace(/-format$/, "") + ".json";
  if (String(evidence(reviewFile).verdict).toUpperCase() !== "PASS")
    throw new BridgeError("CANDIDATE_CHANGED", "候选独立评审结果已变化");
}

export async function validateApplied(
  ctx: BridgeContext,
  params: Json,
  run: string,
  runAppliedGates: typeof runGates = runGates,
): Promise<Json> {
  const [oldRun, candidate] = loadRun(
      ctx,
      params.candidateId,
      "candidate.json",
    ),
    original = candidate.originalRoot;
  const scanScope = candidateScanScope(ctx, candidate);
  if (params.reuseIfIdentical === true) {
    const location = { runs: ctx.config.runs!, projectRoot: ctx.root };
    return withApplicationLock(location, async () => {
      const started = now();
      const transaction = await readTransaction(location, candidate as Candidate);
      const paths: string[] = candidate.changes.map((item: Json) => item.relativePath).sort();
      if (candidate.candidateId !== params.candidateId || transaction?.state !== "APPLIED" ||
          !same(transaction.conflicts, []) || !same([...transaction.attempted].sort(), paths))
        throw new BridgeError("INVALID_INPUT", "缺少此候选全部文件成功写入的事务证据");
      const [, prepared] = loadRun(ctx, candidate.taskHandle, "prepared.json");
      if (prepared.taskId !== candidate.taskId || prepared.originalRoot !== original ||
          !same(prepared.baselineFiles, candidate.baselineFiles))
        throw new BridgeError("CANDIDATE_CHANGED", "候选和准备阶段的基线不一致");
      if (candidate.verdict !== "PASS" || !same(snapshot(original), candidate.afterFiles) ||
          configurationDigest(ctx) !== candidate.configDigest)
        throw new BridgeError("BASELINE_CHANGED", "已应用内容或工具配置与候选不一致");
      verifyCandidateContents(oldRun, candidate);
      const linterMode = ctx.config.linterMode ?? "required";
      verifyCandidatePass(oldRun, candidate, linterMode);
      const reason = "实际写入内容和工具配置已核验，复用同一候选的门禁及评审结果";
      const result = finalResult(candidate.taskId, [{
        name: "applied-content", status: "PASS", duration_seconds: round(now() - started), reason,
      }]);
      Object.assign(result, { validationMode: "REUSED_CANDIDATE", candidateId: candidate.candidateId,
        candidateEvidenceFrom: oldRun, validationPolicy: { linterMode }, reason });
      writeJson(path.join(run, "backend/result.json"), result);
      return { result, runDirectory: run, scanScope };
    });
  }
  if (
    candidate.verdict !== "PASS" ||
    !same(snapshot(original), candidate.afterFiles) ||
    configurationDigest(ctx) !== candidate.configDigest
  )
    throw new BridgeError(
      "BASELINE_CHANGED",
      "已应用内容或工具配置与候选不同，请重新检测",
    );
  const stage = path.join(run, "staging", path.basename(original));
  copyProject(original, stage);
  const taskDir = path.join(run, "backend");
  copyArtifacts(
    path.join(oldRun, "backend"),
    taskDir,
    path.join(oldRun, "staging"),
    path.dirname(stage),
    { root: stage, files: candidate.afterFiles },
  );
  const changes = readJson(path.join(oldRun, "backend/refactor-changes.json"));
  writeJson(path.join(taskDir, "refactor-changes.json"), changes);
  const task = taskFromJson(readJson(path.join(taskDir, "task.json")));
  let baseline: string | undefined;
  if (task.smell_type === "code-clone") {
    const [preparedRun, prepared] = loadRun(ctx, candidate.taskHandle, "prepared.json");
    baseline = path.join(preparedRun, "baseline");
    if (!same(prepared.baselineFiles, candidate.baselineFiles) || !same(snapshot(baseline), candidate.baselineFiles))
      throw new BridgeError("CANDIDATE_CHANGED", "冻结工程基线已变化");
  }
  const plan = pipelineConfig(ctx, taskDir, "validate", baseline),
    started = now();
  const steps = await runAppliedGates(
    taskDir,
    task,
    plan,
    contextFor(taskDir, task),
    false,
    (stepId, status) => ctx.emit("step.updated", { stepId, status }),
    "",
    started + 1200,
  );
  const required = steps.filter(
    (s) =>
      !(
        s.name === "linter" &&
        ctx.config.linterMode === "skip" &&
        s.status === "SKIPPED"
      ),
  );
  required.push({
    name: "review-agent",
    status: "PASS",
    duration_seconds: 0,
    reason: "复用完全相同源码、依赖和策略的候选 PASS 评审",
  });
  const result = finalResult(task.task_id, required);
  result.validationMode = "FULL";
  result.validationPolicy = { linterMode: ctx.config.linterMode ?? "required" };
  result.reviewEvidenceFrom = oldRun;
  result.durationSeconds = round(now() - started);
  result.timeoutSeconds = 1200;
  result.timedOut = steps.some((s) => s.reason?.includes("总执行时间超过限制"));
  summarizeFailure(taskDir, result);
  if (
    !same(snapshot(original), candidate.afterFiles) ||
    !same(snapshot(stage), candidate.afterFiles) ||
    configurationDigest(ctx) !== candidate.configDigest
  )
    throw new BridgeError(
      "BASELINE_CHANGED",
      "应用后验证期间工程或配置变化，结果失效",
    );
  writeJson(path.join(taskDir, "gates.json"), {
    schemaVersion: "1.0",
    taskId: task.task_id,
    validationPolicy: result.validationPolicy,
    gates: steps,
  });
  writeJson(path.join(taskDir, "result.json"), result);
  return { result, runDirectory: run, scanScope };
}
