import fs from "node:fs";
import path from "node:path";
import type { Json, CommandResult } from "../models.js";
import { taskFromJson } from "../models.js";
import { batchRecoveryOwner } from "../batch_owner.js";
import { acquireOwnedLock } from "../owned_lock.js";
import { copyFile, hash, isTest, readJson, readText, writeJson, writeText } from "../utils.js";
import { freshCopy, isDevEcoToolOutput, syncProductionChanges } from "../workspace.js";
import { normalizeAgentPromptPaths } from "../gate.js";
import { buildFailureReport } from "../runner.js";
import { buildRepairPrompt } from "../prompts.js";
import { recurringEnvyAdvice } from "../analysis/feature_envy.js";
import { longMethodStructure } from "../analysis/long_method_structure.js";
import { assertTaskOpen } from "./lifecycle.js";
import {
  BridgeContext, BridgeError, allowedProduction, configurationDigest,
  copyProject, loadRun, safePath, same, snapshot,
} from "./common.js";
import {
  copyArtifacts, freezeCandidate, pipelineConfig, runPipelineLogged, type PipelineRunner,
} from "./candidates.js";

const MAX_VALIDATIONS = 4; // Initial submission and at most three externally performed repairs.

function unchanged(ctx: BridgeContext, preparedRun: string, prepared: Json): void {
  if (configurationDigest(ctx) !== prepared.configDigest ||
      !same(snapshot(prepared.originalRoot), prepared.baselineFiles))
    throw new BridgeError("BASELINE_CHANGED", "准备后原工程或工具配置变化，请重新检测并准备");
  if (!same(snapshot(path.join(preparedRun, "baseline")), prepared.baselineFiles))
    throw new BridgeError("CANDIDATE_CHANGED", "冻结工程基线已变化");
}

function editPrompt(text: string, taskDir: string, stage: string, edit: string): string {
  return `本次由外层对话安排重构/返修。唯一允许编辑的目录：${edit}\n` +
    "编辑已有文件时原样复用读取成功的完整路径。若目录被拒绝或不存在，先对照上面的目录逐字核对路径，只在该目录内纠正，不能改用其他副本或申请扩大权限。\n" +
    "只修改该目录中的生产源码与本任务必要资源，不编辑原工程、冻结基线、测试或验证材料。完成后交回外层，由外层调用 validate-workspace 验收，不自行再次启动重构流水线。\n\n" +
    normalizeAgentPromptPaths(text, readJson(path.join(taskDir, "task.json")), stage);
}

/** Prepare the only editable copy. Tests and frozen evidence remain outside this directory. */
export function openWorkspace(ctx: BridgeContext, params: Json, run: string): Json {
  assertTaskOpen(ctx, params.taskHandle);
  const [preparedRun, prepared] = loadRun(ctx, params.taskHandle, "prepared.json");
  unchanged(ctx, preparedRun, prepared);
  const original = prepared.originalRoot,
    originalStage = safePath(preparedRun, path.join(preparedRun, "staging", path.basename(original))),
    hasPreparedStage = fs.existsSync(originalStage),
    reusePreparedStage = prepared.platformVerification === true && hasPreparedStage,
    stage = reusePreparedStage ? originalStage : path.join(run, "staging", path.basename(original)),
    taskDir = path.join(run, "backend"),
    editDirectory = path.join(run, "edit"),
    promptFile = path.join(run, "prompts", "refactor.md");
  if (hasPreparedStage && !same(snapshot(originalStage), prepared.baselineFiles))
    throw new BridgeError("CANDIDATE_CHANGED", "准备阶段的选测来源已变化");
  if (!reusePreparedStage) copyProject(path.join(preparedRun, "baseline"), stage);
  copyArtifacts(path.join(preparedRun, "backend"), taskDir, path.dirname(originalStage), path.dirname(stage),
    { root: stage, files: prepared.baselineFiles });
  freshCopy(stage, editDirectory, true);
  const editBaseline = snapshot(editDirectory);
  if (Object.keys(editBaseline).some(isTest)) throw new BridgeError("INVALID_INPUT", "编辑副本包含测试文件");
  const prompt = editPrompt(readText(path.join(taskDir, "refactor-prompt.md")), taskDir, stage, editDirectory);
  let draftFile: string | undefined;
  if (prepared.platformVerification && prepared.issue?.smellType === "long-method") {
    const task = taskFromJson(readJson(path.join(taskDir, "task.json")));
    const editTarget = safePath(editDirectory, path.join(editDirectory, prepared.targetRelativePath));
    const { draft, draftKind } = longMethodStructure(task, readText(editTarget), true);
    if (typeof draft === "string") {
      draftFile = path.join(run, "prompts", "refactor-draft.ets");
      writeText(draftFile, draft);
      const focus = draftKind === "builder" ? "调用位置、原始状态读取和完整修饰符链" : "提前返回、参数类型、副作用顺序和异常路径";
      writeText(promptFile, `平台从本轮源码整理了同宿主提取草稿。草稿：${draftFile}\n` +
        `先核对草稿与 ${editTarget} 的差异，确认${focus}保持后，将草稿复制到该编辑副本的目标文件。保留草稿已明确补齐的语句分号，遇到有证据的冲突再定向修改。草稿必须经过本轮全部验收。\n\n` + prompt);
    }
  }
  if (!draftFile) writeText(promptFile, prompt);
  unchanged(ctx, preparedRun, prepared);
  const workspaceId = path.basename(run);
  writeJson(path.join(run, "workspace.json"), {
    schemaVersion: 1, workspaceId, taskHandle: prepared.taskHandle,
    originalRoot: original, configDigest: prepared.configDigest, preparedSha256: hash(path.join(preparedRun, "prepared.json")),
    ...(reusePreparedStage ? { reusePreparedStage } : {}),
    editBaseline, artifactFiles: snapshot(taskDir), validations: 0,
  });
  return { workspaceId, taskHandle: prepared.taskHandle, editDirectory, promptFile, runDirectory: run, ...(draftFile ? { draftFile } : {}),
    scanScope: prepared.scanScope, maxRepairAttempts: MAX_VALIDATIONS - 1 };
}

/** Synchronous submission rejection, before starting a validator or any subprocess. */
export class SubmissionRejected extends BridgeError {}

/** Snapshot external edits, run the existing gates/reviewer, and freeze a regular shared candidate. */
export async function validateWorkspace(
  ctx: BridgeContext, params: Json, run: string, runner: PipelineRunner = runPipelineLogged,
): Promise<Json> {
  const started = performance.now();
  const [workspaceRun, workspace] = loadRun(ctx, params.workspaceId, "workspace.json");
  if (workspace.lifecycle === "FINISHED")
    throw new BridgeError("TASK_FINISHED", "工作区已收尾，请复验已封存候选或重新准备任务");
  if (workspace.schemaVersion !== 1 || workspace.workspaceId !== params.workspaceId ||
      !Number.isInteger(workspace.validations) || workspace.validations < 0)
    throw new BridgeError("INVALID_INPUT", "工作区记录无效");
  const lockPath = safePath(workspaceRun, path.join(workspaceRun, ".validate.lock"));
  let release: () => void;
  try { release = acquireOwnedLock(lockPath, { ...(batchRecoveryOwner() ?? { pid: process.pid }), runDirectory: run }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new BridgeError("WORKSPACE_BUSY", "工作区正在验收或有中断遗留锁，请先检查已有运行记录");
    throw error;
  }
  try {
    // Reload under the lock so two processes cannot consume the same attempt.
    const current = readJson(path.join(workspaceRun, "workspace.json"));
    if (!same(current, workspace)) throw new BridgeError("WORKSPACE_CHANGED", "工作区状态已变化，请重新读取");
    if (workspace.validations >= MAX_VALIDATIONS)
      throw new BridgeError("REPAIR_LIMIT", "已完成初次验收和最多 3 次返修验收，请查看最后一轮结果");
    const [preparedRun, prepared] = loadRun(ctx, workspace.taskHandle, "prepared.json");
    if (prepared.originalRoot !== workspace.originalRoot || prepared.configDigest !== workspace.configDigest ||
        hash(path.join(preparedRun, "prepared.json")) !== workspace.preparedSha256)
      throw new BridgeError("CANDIDATE_CHANGED", "工作区所关联的准备记录已变化");
    unchanged(ctx, preparedRun, prepared);
    const original = prepared.originalRoot,
      stageOwner = workspace.reusePreparedStage === true && prepared.platformVerification === true ? preparedRun : workspaceRun,
      workspaceStage = safePath(stageOwner, path.join(stageOwner, "staging", path.basename(original))),
      edit = safePath(workspaceRun, path.join(workspaceRun, "edit")),
      workspaceTask = safePath(workspaceRun, path.join(workspaceRun, "backend")),
      stage = path.join(run, "staging", path.basename(original)),
      taskDir = path.join(run, "backend"),
      incoming = path.join(taskDir, "external-edits");
    if (fs.lstatSync(path.join(workspaceRun, "edit")).isSymbolicLink())
      throw new BridgeError("PATH_OUTSIDE_ROOT", "编辑目录不可替换为链接或 junction");
    if (!same(snapshot(workspaceStage), prepared.baselineFiles) ||
        !same(snapshot(workspaceTask), workspace.artifactFiles))
      throw new BridgeError("CANDIDATE_CHANGED", "工作区的冻结基线或选测/风险材料已变化");
    const submitted = snapshot(edit),
      deleted = Object.keys(workspace.editBaseline).filter(name => !(name in submitted)),
      changed = Object.keys(submitted).filter(name => submitted[name] !== workspace.editBaseline[name] &&
        (Object.hasOwn(workspace.editBaseline, name) || !isDevEcoToolOutput(name)));
    if (deleted.length || changed.some(name => !allowedProduction(name)))
      throw new SubmissionRejected("INVALID_INPUT", "编辑副本包含测试、配置、删除或其他非生产修改，未执行验收");
    if (!changed.length) throw new SubmissionRejected("NO_CHANGES", "编辑副本没有生产修改，未执行验收");
    const overlay = Object.fromEntries(changed.map(name => [name, submitted[name]]));
    for (const name of changed) copyFile(safePath(edit, path.join(edit, name)), path.join(incoming, name));
    if (!same(snapshot(incoming), overlay) || !same(snapshot(edit), submitted))
      throw new BridgeError("WORKSPACE_CHANGED", "复制期间编辑内容变化，请停止编辑后重新验收");
    copyProject(path.join(preparedRun, "baseline"), stage);
    if (!fs.existsSync(path.join(workspaceTask, "baseline-test-plan.json")))
      throw new BridgeError("CANDIDATE_CHANGED", "工作区缺少冻结选测计划");
    copyArtifacts(workspaceTask, taskDir, path.dirname(workspaceStage), path.dirname(stage));
    // This writes only to this attempt's full validation copy, never the original project.
    const log = (text: string) => ctx.log(text + "\n");
    const synced = syncProductionChanges(incoming, stage, log, log, "verified-overlay");
    if (synced !== 0) throw new BridgeError("INVALID_INPUT", "无法接收外部生产修改（code=" + synced + "）");
    const frozenSource = snapshot(stage), attempt = workspace.validations;
    if (Object.entries(prepared.baselineFiles).some(([name, digest]) => !Object.hasOwn(overlay, name) && frozenSource[name] !== digest) ||
        Object.keys(frozenSource).some(name => !Object.hasOwn(overlay, name) && !Object.hasOwn(prepared.baselineFiles, name)))
      throw new BridgeError("CANDIDATE_CHANGED", "验收副本在外层编辑范围之外发生变化");
    if (same(frozenSource, prepared.baselineFiles))
      throw new SubmissionRejected("NO_CHANGES", "保留原源码格式后没有生产修改，未执行验收");
    const plan = pipelineConfig(ctx, taskDir, "validate", path.join(preparedRun, "baseline"));
    plan.overlapReview = prepared.platformVerification === true;
    plan.agentPolicy = { ...plan.agentPolicy, editingOwner: "external", externalAttempt: attempt };
    workspace.validations++;
    workspace.lastRunDirectory = run;
    writeJson(path.join(workspaceRun, "workspace.json"), workspace);
    writeJson(path.join(run, "external-submission.json"), { workspaceId: workspace.workspaceId, attempt, submitted });
    const protectedEvidence = snapshot(taskDir);
    ctx.emit("workflow.changed", { status: "外部修改已冻结，正在执行门禁与独立评审…" });
    const frozen = performance.now();
    const result = await runner(ctx, taskDir, plan);
    const validated = performance.now();
    result.externalWorkspaceId = workspace.workspaceId;
    result.externalAttempt = attempt;
    for (const step of result.steps ?? [])
      if (step.name === "refactor-agent" && step.status === "SKIPPED")
        step.reason = "本轮生产修改由外层 Agent 提供，后端未启动重构或返修 Agent";
    const evidenceAfter = snapshot(taskDir);
    if (Object.entries(protectedEvidence).some(([name, digest]) => evidenceAfter[name] !== digest))
      throw new BridgeError("CANDIDATE_CHANGED", "验收期间冻结任务、选测或修改证据已变化，本轮结果不能封存");
    if (!same(snapshot(edit), submitted))
      throw new BridgeError("WORKSPACE_CHANGED", "验收期间源码或编辑副本变化，本轮结果不能封存，请停止编辑后重试");
    // freezeCandidate performs the final full stage, original and configuration
    // checks together. Keep the independent frozen baseline verification here.
    if (!same(snapshot(path.join(preparedRun, "baseline")), prepared.baselineFiles))
      throw new BridgeError("CANDIDATE_CHANGED", "冻结工程基线已变化");
    const task = taskFromJson(readJson(path.join(taskDir, "task.json"))),
      terminal: CommandResult[] = result.attempts?.at(-1)?.steps ?? result.steps ?? [],
      failed = terminal.find(step => step.status === "FAIL");
    let repairEligible = false, repairPromptFile: string | undefined;
    if (result.verdict === "FAIL" && failed && !terminal.some(step => step.status === "BLOCKED")) {
      const failure = buildFailureReport(taskDir, task, failed, attempt + 1);
      writeJson(path.join(taskDir, "failure-report.json"), failure);
      repairEligible = !!failure.repairable && workspace.validations < MAX_VALIDATIONS;
      if (repairEligible) {
        repairPromptFile = path.join(workspaceRun, "prompts", `repair-${attempt + 1}.md`);
        const recurrence = task.smell_type === "feature-envy"
          ? recurringEnvyAdvice(workspace.previousSmell ?? {}, failure) : "";
        if (failure.stage === "smell") workspace.previousSmell = {
          stage: failure.stage, issues: failure.issues.slice(0, 8).map((row: Json) => ({ reason: row.reason })),
        };
        writeText(repairPromptFile, editPrompt(buildRepairPrompt(task, readJson(path.join(taskDir, "risk-report.json")),
          failure, attempt + 1, ctx.config.linterMode ?? "required", prepared.platformVerification ? "platform" : "agent") + recurrence, taskDir, stage, edit));
      }
    }
    const response = freezeCandidate(ctx, run, stage, original, preparedRun, prepared, result, prepared.configDigest, frozenSource);
    Object.assign(response, { workspaceId: workspace.workspaceId, attempt, repairEligible,
      ...(repairPromptFile ? { repairPromptFile } : {}) });
    workspace.lastCandidateId = response.candidate.candidateId;
    workspace.lastVerdict = response.result.verdict;
    workspace.repairEligible = repairEligible;
    writeJson(path.join(workspaceRun, "workspace.json"), workspace);
    writeJson(path.join(run, "external-timing.json"), {
      freezeMs: Math.round(frozen - started), validationMs: Math.round(validated - frozen),
      finalizeMs: Math.round(performance.now() - validated),
    });
    return response;
  } finally {
    release();
  }
}
