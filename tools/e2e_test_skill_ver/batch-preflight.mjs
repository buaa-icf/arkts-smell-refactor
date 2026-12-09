import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { matchingFindings } from "./case-evidence.mjs";

const ordinalDir = ordinal => String(ordinal).padStart(3, "0");
const read = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const readIfExists = file => fs.existsSync(file) ? read(file) : null;
function configurationFailure(log) {
  if (!log) return undefined;
  try {
    const last = fs.readFileSync(log, "utf8").trimEnd().split(/\r?\n/).at(-1);
    const receipt = JSON.parse(last);
    if (receipt.command === "batch-preflight" && receipt.ok === false)
      return receipt.result?.missing?.map(item => item.reason).join("；");
  } catch { /* Regular tool logs end in plain text. */ }
}

export function overlaps(a, b) {
  const contains = (parent, child) => {
    const relative = path.relative(parent, child);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  };
  return contains(a, b) || contains(b, a);
}

/** Independent projects run concurrently. Parent and child projects share a mutation boundary. */
export async function runProjectQueue(items, jobs, shouldStop, execute) {
  const pending = [...items], active = new Map();
  let failure;
  while (active.size || (!failure && !shouldStop() && pending.length)) {
    while (!failure && !shouldStop() && active.size < jobs) {
      const available = ({ project }) => ![...active.keys()].some(key => overlaps(key, project));
      const instrumentActive = [...active.values()].some(({ testKind }) => testKind === "instrument-test");
      // A mixed pair keeps one worker off the shared device whenever eligible local work is available.
      const preferred = active.size ? pending.findIndex(item => item.item?.testKind ===
        (instrumentActive ? "local-test" : "instrument-test") && available(item)) : -1;
      const index = preferred < 0 ? pending.findIndex(available) : preferred;
      if (index < 0) break;
      const [item] = pending.splice(index, 1);
      active.set(item.project, { testKind: item.item?.testKind,
        result: Promise.resolve().then(() => execute(item)).then(
          () => ({ project: item.project }),
          error => ({ project: item.project, error }),
        ),
      });
    }
    if (!active.size) break;
    const finished = await Promise.race([...active.values()].map(({ result }) => result));
    active.delete(finished.project);
    failure ??= finished.error;
  }
  if (failure) throw failure;
}

function checkProcess(spec, stage, setup, active, saveMarker) {
  const log = path.join(spec.dir, stage + ".log");
  const fd = fs.openSync(log, "wx");
  const argv = [setup.launcher, "batch-preflight", "--spec", spec.file, "--stage", stage, "--project", spec.project,
    ...(setup.config ? ["--config", setup.config] : [])];
  return new Promise(resolve => {
    let error, journalError;
    let child;
    try {
      active.set(spec.project, { pid: null, project: spec.project, stage, log });
      saveMarker();
      child = spawn(process.execPath, argv, { cwd: spec.dir, env: { ...process.env, ...setup.environment(spec.project) }, windowsHide: true,
        stdio: ["ignore", fd, fd] });
    } catch (err) {
      active.delete(spec.project);
      fs.closeSync(fd);
      resolve({ code: null, log, error: err.message });
      return;
    }
    child.once("error", err => { error = err.message; });
    child.once("close", code => {
      fs.closeSync(fd);
      active.delete(spec.project);
      try { saveMarker(); }
      catch (err) { journalError ??= err.message; }
      resolve({ code, log, error: error ?? journalError });
    });
    if (child.pid) {
      active.set(spec.project, { pid: child.pid, project: spec.project, stage, log });
      try { saveMarker(); }
      catch (err) { journalError = err.message; }
    }
  });
}

export async function runPreflight(selected, setup) {
  const work = path.join(setup.output, "preflight");
  fs.mkdirSync(work);
  const rows = selected.map(({ item, project }) => ({ ordinal: item.ordinal, project }));
  const byOrdinal = new Map(rows.map(row => [row.ordinal, row]));
  const projects = new Map();
  for (const sample of selected) {
    if (!projects.has(sample.project)) {
      const dir = path.join(work, String(projects.size + 1).padStart(3, "0"));
      fs.mkdirSync(dir);
      projects.set(sample.project, { project: sample.project, dir, file: path.join(dir, "spec.json"), samples: [] });
    }
    projects.get(sample.project).samples.push(sample);
  }
  const report = { schemaVersion: 1, stage: "scan", passed: false, samples: rows };
  const resultFile = path.join(setup.output, "preflight.json");
  const save = () => setup.writeJson(resultFile, report);
  const active = new Map();
  const saveMarker = () => setup.writeJson(setup.marker, {
    version: 1, output: setup.output, active: [...active.values()],
  });
  for (const project of projects.values()) {
    for (const { item } of project.samples) fs.mkdirSync(path.join(project.dir, ordinalDir(item.ordinal)));
    setup.writeJson(project.file, { project: project.project, samples: project.samples.map(({ item, scanFiles }) =>
      ({ ordinal: item.ordinal, testKind: item.testKind, scanFiles })) });
  }
  saveMarker();
  try {
    for (const stage of ["scan", "build", "test"]) {
      report.stage = stage;
      save();
      console.log("批量自检阶段：" + ({ scan: "原始异味", build: "原工程编译", test: "重构前测试" })[stage]);
      await runProjectQueue([...projects.values()], setup.jobs, setup.stopping, async project => {
        let result;
        try {
          setup.checkSource(project.project);
          result = await checkProcess(project, stage, setup, active, saveMarker);
          setup.checkSource(project.project);
        } catch (error) {
          result = { code: null, error: error.message };
        }
        const configError = result.code !== 0 ? configurationFailure(result.log) : undefined;
        const build = stage === "build" && result.log
          ? readIfExists(path.join(project.dir, "build", "build-evidence.json")) : null;
        let allTestsPassed = stage === "test";
        for (const sample of project.samples) {
          const row = byOrdinal.get(sample.item.ordinal);
          const dir = path.join(project.dir, ordinalDir(row.ordinal));
          const outcome = { status: "BLOCKED", log: result.log };
          if (result.error || configError || result.code === null) outcome.reason = result.error ?? configError ?? "预检进程未正常结束";
          else if (stage === "scan") {
            const file = path.join(dir, "scan-result.json"), scan = readIfExists(file);
            outcome.evidence = file;
            if (result.code === 0 && Array.isArray(scan?.issues) &&
                sample.scanFiles.every(name => scan.scannedFiles?.includes(name))) {
              const issues = matchingFindings(scan.issues, sample, setup.hashSource(sample.target));
              outcome.detector = scan.detector;
              outcome.scope = scan.scopePath;
              outcome.scannedFileCount = scan.filesInProjectScan;
              if (issues.length === 1) {
                const selection = path.join(dir, "selection.json");
                setup.writeJson(selection, issues[0]);
                outcome.status = "PASS";
                outcome.issueId = issues[0].issueId;
                outcome.selection = selection;
              } else outcome.reason = `原始异味匹配 ${issues.length} 条，需要唯一命中`;
            } else outcome.reason = scan?.reason || "缺少完整现场检测回执";
          } else if (stage === "build") {
            outcome.evidence = path.join(project.dir, "build", "build-evidence.json");
            if (result.code === 0 && build?.status === "PASS" && build.completionEvidence === true)
              outcome.status = "PASS";
            else outcome.reason = build?.reason || "缺少成功编译回执";
          } else {
            const file = path.join(dir, "test-results.json"), test = readIfExists(file);
            outcome.evidence = file;
            if ([0, 3].includes(result.code) && test?.status === "PASS" && Array.isArray(test.jobs) &&
                test.jobs.length && test.jobs.every(job => job.status === "PASS"))
              outcome.status = "PASS";
            else outcome.reason = test?.reason || test?.jobs?.find(job => job.status !== "PASS")?.reason ||
              "缺少所有原始测试实际通过的回执";
          }
          row[stage] = outcome;
          if (outcome.status !== "PASS") allTestsPassed = false;
          if (outcome.status !== "PASS") console.warn(`[${row.ordinal}] ${stage} ${outcome.reason}`);
        }
        if (allTestsPassed && result.code !== 0) {
          for (const sample of project.samples) {
            const row = byOrdinal.get(sample.item.ordinal);
            row.test = { ...row.test, status: "BLOCKED", reason: "测试回执与预检退出码不一致" };
          }
        }
        save();
      });
      if (!rows.every(row => row[stage]?.status === "PASS")) {
        report.stopReason = setup.stopping() ? "操作中断" :
          `${stage} 自检未通过（${rows.filter(row => row[stage]?.status !== "PASS").length}/${rows.length} 条）`;
        save();
        return { file: resultFile, ...report };
      }
    }
    for (const project of projects.values()) setup.checkSource(project.project);
    report.passed = !setup.stopping();
    if (!report.passed) report.stopReason = "操作中断";
    save();
    return { file: resultFile, ...report };
  } finally {
    if (!active.size) fs.unlinkSync(setup.marker);
  }
}
