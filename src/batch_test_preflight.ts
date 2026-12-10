import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { PluginConfig } from "./client/config.js";
import { devecoBuildGate, devecoTestGate } from "./gate.js";
import { taskForScannedIssue } from "./ide/candidates.js";
import { configureEnvironment } from "./ide/common.js";
import { normalizeIssues } from "./ide/scan.js";
import { installCancellationHandlers } from "./process.js";
import { freezeTestPlan } from "./test_plan.js";
import { hash, isFile, readJson, within, writeJson } from "./utils.js";

interface Sample {
  ordinal: number;
  testKind: "local-test" | "instrument-test";
  scanFiles: string[];
}

interface ProjectSpec {
  project: string;
  samples: Sample[];
}

function caseDir(dir: string, sample: Sample): string {
  return path.join(dir, String(sample.ordinal).padStart(3, "0"));
}

/** Internal, model-free checks. Each project owns one build and runs its test plans serially. */
export async function runBatchPreflight(
  config: PluginConfig, file: string, stage: string,
): Promise<number> {
  if (!["build", "test"].includes(stage)) throw new Error("批测预检阶段无效");
  installCancellationHandlers();
  const specFile = fs.realpathSync(file), dir = path.dirname(specFile);
  const spec = readJson(specFile) as ProjectSpec;
  const source = fs.realpathSync(config.projectRoot);
  if (within(dir, source) || source !== spec.project || !Array.isArray(spec.samples) ||
      !spec.samples.length || new Set(spec.samples.map((sample) => sample.ordinal)).size !== spec.samples.length ||
      spec.samples.some((sample) => !Number.isSafeInteger(sample.ordinal) || sample.ordinal < 1 ||
        !["local-test", "instrument-test"].includes(sample.testKind) || !Array.isArray(sample.scanFiles) ||
        !sample.scanFiles.length || sample.scanFiles.some((file) => typeof file !== "string" ||
          !path.isAbsolute(file) || !within(file, source))))
    throw new Error("预检工程或样例规格无效");
  configureEnvironment(config);
  const buildDir = path.join(dir, "build");
  if (stage === "build") {
    let instrument = false;
    for (const sample of spec.samples) {
      const taskDir = caseDir(dir, sample);
      const { report, proof } = readJson(path.join(taskDir, "selection.json"));
      const issues = normalizeIssues(report, source);
      const issue = issues[0];
      const files = [{ ...issue, filePath: issue?.absolutePath }, ...(issue?.relatedTargets ?? [])];
      if (issues.length !== 1 || !issue.supported || proof?.method !== "dataset-source-fragments" ||
          createHash("sha256").update(JSON.stringify(report)).digest("hex") !== proof.reportSha256 ||
          !Array.isArray(proof.files) || proof.files.length !== files.length ||
          files.some((file, i) => {
            const verified = proof.files[i];
            return !verified || !within(file.filePath, source) || !isFile(file.filePath) ||
              file.filePath !== verified.filePath || file.sourceSha256 !== verified.sourceSha256 ||
              file.startLine < verified.start || file.endLine > verified.end || hash(file.filePath) !== file.sourceSha256;
          }))
        throw new Error("预检源码或异味标注与片段回执不一致");
      const task = taskForScannedIssue({ ...issue, rawMessage: { ...issue.rawMessage, testKind: sample.testKind } },
        source, source, path.join(taskDir, "input.json"));
      writeJson(path.join(taskDir, "task.json"), task);
      freezeTestPlan(taskDir, source);
      const frozen = readJson(path.join(taskDir, "baseline-test-plan.json"));
      instrument ||= sample.testKind === "instrument-test" ||
        !!frozen.plan?.jobs.some((job: { kind: string }) => job.kind === "instrument");
    }
    writeJson(path.join(buildDir, "task.json"), { raw: { testKind: instrument ? "instrument-test" : "local-test" } });
    return devecoBuildGate(buildDir, source, config.deveco, true);
  }
  let exit = 0;
  for (const sample of spec.samples) {
    const status = await devecoTestGate(caseDir(dir, sample), source, config.deveco, buildDir);
    if (status !== 0) exit = 3;
  }
  return exit;
}
