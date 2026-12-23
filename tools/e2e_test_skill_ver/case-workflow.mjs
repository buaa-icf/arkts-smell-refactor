import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { liveScanMatches, matchingFindings, ownedRuns, reproduceFinding } from "./case-evidence.mjs";
import { recordWorkspaceReady, readWorkspaceReady, editBudget } from "./case-timing.mjs";
import { matchesFragmentIssue, verifyFragmentImport } from "./source-fragments.mjs";

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

export async function startCase(spec, invoke) {
  if (spec.fragmentProof) {
    const message = verifyFragmentImport(spec.reportFile, spec.fragmentProof, spec.project);
    const imported = await invoke("import", "--file", spec.reportFile);
    const issues = imported.result.issues;
    if (!Array.isArray(issues) || issues.length !== 1 || !matchesFragmentIssue(issues[0], message, spec.fragmentProof))
      throw new Error("导入的异味与已核验源码片段不一致");
    return openCase(spec, invoke, imported.responseFile, issues[0]);
  }
  const scan = await invoke("scan", "--scope", spec.project);
  const skipped = spec.baselineScan === null;
  if (!liveScanMatches(scan.result, spec.project, spec.baselineScan, spec.scanFiles))
    return { verdict: "INCOMPLETE", stop: true, reason: skipped ? "现场扫描缺少工程范围、检测规则或目标文件证据" :
      "现场扫描范围或规则与预检不一致" };
  let issue;
  if (skipped) {
    const matches = matchingFindings(scan.result.issues, spec.selection, spec.selection.sourceSha256);
    if (matches.length === 1) [issue] = matches;
  } else issue = reproduceFinding(scan.result.issues, spec.baselineIssue);
  if (!issue)
    return { verdict: "INCOMPLETE", stop: true, reason: skipped ? "现场扫描未唯一复现清单指定的异味" :
      "现场扫描未唯一复现预检选定的异味" };
  return openCase(spec, invoke, scan.responseFile, issue);
}

async function openCase(spec, invoke, responseFile, issue) {
  const { taskHandle } = (await invoke("prepare", "--from", responseFile,
    "--issue", issue.issueId, "--test-kind", spec.testKind)).result;
  try {
    const { workspaceId, editDirectory, promptFile, draftFile } = (await invoke("open-workspace", "--task", taskHandle)).result;
    return { verdict: "READY", issueId: issue.issueId, taskHandle, workspaceId, editDirectory, promptFile, draftFile };
  } catch (error) {
    await invoke("finish", "--task", taskHandle);
    throw error;
  }
}

function findWorkspace(state, workspaceId) {
  const rows = ownedRuns(state).filter(row => row.method === "task.openWorkspace" && row.state === "SUCCEEDED");
  if (rows.length !== 1 || rows[0].id !== workspaceId) throw new Error("工作区不属于当前批测会话");
  return read(path.join(rows[0].dir, "workspace.json"));
}

async function closeCase(workspace, invoke) {
  if (workspace.repairEligible) throw new Error("末轮仍可返修，继续编辑并验收后再收尾");
  const { warnings, retained } = (await invoke("finish", "--task", workspace.taskHandle)).result;
  if (workspace.lastVerdict !== "PASS")
    return { verdict: workspace.lastVerdict ?? "INCOMPLETE", warnings, retained, closed: true };
  const candidateId = workspace.lastCandidateId;
  const applied = (await invoke("apply", "--candidate", candidateId, "--confirm", candidateId)).result;
  if (applied.transaction?.state !== "APPLIED")
    throw new Error("应用事务状态异常：" + applied.transaction?.state);
  const validation = (await invoke("validate-applied", "--candidate", candidateId)).result.result;
  return { verdict: validation.verdict, validationMode: validation.validationMode, candidateId, warnings, retained, closed: true };
}

export async function validateCase(workspace, invoke, closeWhenReady) {
  const receipt = await invoke("validate-workspace", "--workspace", workspace.workspaceId);
  const { candidate, result, attempt, repairEligible, repairPromptFile } = receipt.result;
  const outcome = { verdict: result.verdict, reason: result.failureReason ?? result.reason, attempt, repairEligible,
    repairPromptFile, candidateId: candidate.candidateId, changes: candidate.changes.map(change => change.relativePath),
    responseFile: receipt.responseFile };
  if (!closeWhenReady || repairEligible) return outcome;
  if (candidate.taskHandle !== workspace.taskHandle || candidate.verdict !== result.verdict)
    throw new Error("末轮候选和当前工作区记录不一致");
  const closed = await closeCase({ ...workspace, repairEligible, lastVerdict: result.verdict,
    lastCandidateId: candidate.candidateId }, invoke);
  return { ...outcome, ...closed };
}

function withBudget(dir, spec, outcome) {
  if (!spec.refactorLimitMs || !(outcome.verdict === "READY" || outcome.repairEligible)) return outcome;
  const history = fs.readFileSync(path.join(dir, "case-workflow-timing.jsonl"), "utf8")
    .trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const budget = editBudget(spec.refactorLimitMs, readWorkspaceReady(dir), history);
  if (!budget) return outcome;
  const seconds = ms => Math.floor(ms / 1000);
  const budgetNote = "计分剩余约 " + seconds(budget.remainingMs) + " 秒，预留完整验收约 " +
    seconds(budget.reserveMs) + " 秒。" +
    (seconds(budget.editMs) > 0 ? "本轮建议在 " + seconds(budget.editMs) + " 秒内完成修改。" :
      "已无额外规划时间，继续完成必要修改和完整验收。") +
    (budget.urgent ? "时间紧，立即围绕已知阻断项做最小完整修复，不重复规划。" :
      "先定位关键差异，选择一个能保留行为的方案并直接编辑，避免反复比较替代方案。") +
    "完成后简短交回，仍须正式验收。";
  return { ...outcome, budget, budgetNote };
}

async function run(command, workspaceId) {
  const specPath = process.env.ARKTS_BATCH_WORKFLOW_SPEC;
  const project = process.env.ARKTS_BATCH_PROJECT_ROOT;
  const runs = process.env.ARKTS_BATCH_RUNS_ROOT;
  const recoveryToken = process.env.ARKTS_BATCH_RECOVERY_TOKEN;
  if (!specPath || !project || !runs || !recoveryToken || !path.isAbsolute(runs) ||
      path.relative(path.dirname(runs), path.dirname(specPath)) !== "" ||
      path.basename(specPath) !== "case-workflow.json" || !fs.lstatSync(specPath).isFile())
    throw new Error("批测流程缺少宿主固定的样例环境");
  const spec = read(specPath), dir = path.dirname(runs);
  if (path.relative(project, spec.project) !== "" || !["local-test", "instrument-test"].includes(spec.testKind))
    throw new Error("批测流程的工程或测试类型无效");
  const runtimeRoot = new URL("../../runtime/", import.meta.url);
  const settings = new URL("../../settings.json", import.meta.url);
  const { runPortableSkill } = await import(new URL("dist/portable_skill.js", runtimeRoot));
  const { inspectSkillEnvironment } = await import(new URL("dist/skill_preflight.js", runtimeRoot));
  let checkedConfig, inspection;
  const inspect = config => {
    const key = JSON.stringify(config);
    if (key !== checkedConfig) {
      checkedConfig = key;
      inspection = inspectSkillEnvironment(config);
    }
    return inspection;
  };
  async function invoke(action, ...args) {
    const begin = performance.now();
    let receipt;
    try {
      await runPortableSkill([action, ...args], {
        runtimeRoot: fs.realpathSync(runtimeRoot), directory: project,
        ...(fs.existsSync(settings) ? { settingsFile: fs.realpathSync(settings) } : {}),
        inspect,
        stdout: line => { receipt = JSON.parse(line); },
      });
      if (!receipt?.ok || receipt.result?.stop) {
        const message = receipt?.error?.message ?? receipt?.result?.missing?.map(item => item.reason).join("；");
        throw new Error(message || `${action} 未返回成功回执`);
      }
      return receipt;
    } finally {
      fs.appendFileSync(path.join(dir, "case-workflow-timing.jsonl"), JSON.stringify({ action,
        durationMs: Math.round(performance.now() - begin), responseFile: receipt?.responseFile }) + "\n");
    }
  }

  if (command === "start" && !workspaceId) {
    if (spec.fragmentProof && (typeof spec.reportFile !== "string" ||
        path.relative(path.join(dir, "input.json"), spec.reportFile) !== "" ||
        !fs.lstatSync(spec.reportFile).isFile()))
      throw new Error("批测标注文件不属于当前样例");
    const outcome = await startCase(spec, invoke);
    if (outcome.verdict === "READY") recordWorkspaceReady(dir, outcome.workspaceId);
    return withBudget(dir, spec, outcome);
  }
  if (!["validate", "submit", "close"].includes(command) || !workspaceId)
    throw new Error("需要 start，或 submit/validate/close 加工作区 ID");
  const workspace = findWorkspace({ dir, runs, project, recoveryToken }, workspaceId);
  return command === "close" ? closeCase(workspace, invoke) :
    withBudget(dir, spec, await validateCase(workspace, invoke, command === "submit"));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await run(...process.argv.slice(2))));
  } catch (error) {
    console.log(JSON.stringify({ verdict: "BLOCKED", stop: true, reason: error.message }));
    process.exitCode = 3;
  }
}
