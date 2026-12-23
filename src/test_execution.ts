import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Json } from "./models.js";
import {
  isFile,
  now,
  readText,
  round,
  stamp,
  within,
  writeJson,
} from "./utils.js";
import { runCommand } from "./process.js";
import { appBundle, captureCrash, crashInventory, deviceProbe } from "./device_diagnostics.js";
import { batchLink, completedDeviceCases, reconnectStaleLink } from "./hdc_recovery.js";
import { identifyEmulator } from "./emulator_unsigned.js";
import { uiOperationOverlap, uiSessionEnded, orphanedUiTest, restartLocalEmulator, uiTestConnectionError, type TestEmulator } from "./uitest_recovery.js";
import {
  monitorTestJob,
  saveTestResults,
  testPhaseTimeouts,
  writeTestState,
} from "./test_progress.js";
export const TEST_TOOL_BLOCKERS =
  "\\[Fail\\]\\s*ExecuteCommand\\s+need\\s+connect-key\\b|Connect server failed|\\[Empty\\]|no (?:available |connected )?devices?\\b|device not found|device[^\\r\\n]*(?:offline|not connected)|\\bFailed[^\\r\\n]*@SignHap\\b|Invalid storeFile value|(?:hap/hsp|hap|hsp) package is signed";

function deviceQueueOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function deviceLockSharingError(error: unknown): boolean {
  return process.platform === "win32" &&
    ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
}

export async function acquireBatchDevice(file: string, taskDir: string): Promise<() => void> {
  if (!path.isAbsolute(file)) throw new Error("设备锁路径必须是绝对路径");
  const queue = file + ".queue";
  fs.mkdirSync(queue, { recursive: true });
  const ticket = fs.mkdtempSync(path.join(queue, `${Date.now()}-${process.pid}-`));
  let progressAt = Date.now(), lastActivity = "", claimed = false, accessFailures = 0;
  try {
    for (;;) {
      const head = fs.readdirSync(queue).sort().find(name => {
        const match = /^\d{13}-(\d+)-[\w]+$/.exec(name);
        return match && deviceQueueOwnerAlive(Number(match[1]));
      });
      let accessError: unknown;
      if (head === path.basename(ticket)) {
        let fd: number | undefined;
        try { fd = fs.openSync(file, "wx", 0o600); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            if (!deviceLockSharingError(error)) throw error;
            accessError = error;
          }
        }
        if (fd !== undefined) {
          claimed = true;
          try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, taskDir, acquiredAt: new Date().toISOString() })); }
          finally { fs.closeSync(fd); }
          return () => fs.unlinkSync(file);
        }
      }
      let holder;
      try { holder = fs.statSync(file, { throwIfNoEntry: false }); }
      catch (error) {
        if (!deviceLockSharingError(error)) throw error;
        accessError ??= error;
      }
      // During a Windows lock handoff the previous file may still be pending deletion.
      // Retry at the original place in the queue and retain the error if access never recovers.
      if (accessError) {
        if (++accessFailures >= 9) throw accessError;
        await delay(500);
        continue;
      }
      accessFailures = 0;
      const activity = `${head}:${holder?.mtimeMs}`;
      if (activity !== lastActivity) {
        progressAt = Date.now();
        lastActivity = activity;
      } else if (Date.now() - progressAt >= 600_000) {
        throw new Error("设备队列十分钟没有进展，请检查设备锁持有者");
      }
      await delay(500);
    }
  } catch (error) {
    if (claimed) fs.unlinkSync(file);
    throw error;
  } finally {
    try { fs.rmdirSync(ticket); }
    catch (error) {
      if (claimed && fs.existsSync(file)) fs.unlinkSync(file);
      throw error;
    }
  }
}
export function testToolBlocker(output: string): Json | null {
  if (/\[Fail\]\s*ExecuteCommand\s+need\s+connect-key\b/i.test(output))
    return {
      classification: "TEST_DEVICE_SELECTION_REQUIRED",
      reason: "HDC 要求 connect-key。请核对 hdc list targets 返回的目标设备，再重跑设备测试。",
    };
  if (/Unable to unpack ohosTest HAP\b/i.test(output))
    return {
      classification: "TEST_PACKAGE_UNAVAILABLE",
      reason: "ohosTest HAP 解包失败，设备用例未执行",
    };
  if (/00303312\s+Configuration Error|Cannot find the corresponding SDK version under the specified SDK path|(?:SDK|Java|JDK).*(?:not found|not installed|missing|invalid)|JAVA_HOME.*(?:not set|invalid)/i.test(output))
    return {
      classification: "TEST_SDK_UNAVAILABLE",
      reason: "测试 SDK/Java 工具环境不可用或版本不匹配，测试未执行",
    };
  if (
    /INSTALL_FAILED_NO_MATCHING_ABIS|install parse native so failed|Abi type supported by the device does not match/i.test(
      output,
    )
  )
    return {
      classification: "DEVICE_ABI_MISMATCH",
      reason: "设备与测试包的原生库 ABI 不匹配，安装失败，测试未执行",
    };
  const match = new RegExp(TEST_TOOL_BLOCKERS, "i").exec(output);
  return match
    ? {
        classification: "TEST_TOOL_UNAVAILABLE",
        reason: "测试设备或签名环境不可用：" + match[0],
      }
    : null;
}
export interface HypiumCase {
  suite: string;
  name: string;
  result: string;
  details: string;
}
export function parseHypiumCases(file: string): HypiumCase[] {
  const cases: HypiumCase[] = [];
  let suite = "",
    name = "",
    details: string[] = [];
  for (const line of readText(file).split(/\r?\n/)) {
    if (line.startsWith("class=")) suite = line.slice(6).trim();
    else if (line.startsWith("test=")) {
      name = line.slice(5).trim();
      details = [];
    } else if (line.startsWith("result=") && name) {
      cases.push({
        suite,
        name,
        result: line.slice(7).trim(),
        details: details.join("\n"),
      });
      name = "";
    } else if (name) details.push(line);
  }
  return cases;
}

function applicationCrashEvidence(artifacts: string): Json | undefined {
  const report = path.join(artifacts, "test_result.txt");
  const coverage = path.join(artifacts, "coverage.log");
  if (!isFile(report) || !isFile(coverage)) return;
  const log = readText(coverage);
  const finalCode = [...log.matchAll(/TestFinished-ResultCode:\s*(-?\d+)/g)].at(-1)?.[1];
  const finalMessage = [...log.matchAll(/TestFinished-ResultMsg:[ \t]*([^\r\n]+)/g)].at(-1)?.[1];
  if (finalCode !== "-1" || !/^App died\b/.test(finalMessage ?? "")) return;
  let suite = "", activeTest = "";
  for (const line of readText(report).split(/\r?\n/)) {
    if (line.startsWith("class=")) { suite = line.slice(6).trim(); activeTest = ""; }
    else if (line.startsWith("test=")) activeTest = line.slice(5).trim();
    else if (line.startsWith("result=")) activeTest = "";
  }
  if (!suite || !activeTest) return;
  return { status: "FAIL", classification: "TEST_APPLICATION_CRASH",
    reason: `设备报告应用崩溃，用例未完成：${suite}.${activeTest}`,
    failedCases: [{ suite, name: activeTest, result: "ApplicationCrash", details: finalMessage }],
  };
}
export const failedHypiumCases = (cases: HypiumCase[]) =>
  cases.filter(
    (c) =>
      !["success", "ignore", "ignored", "skip", "skipped"].includes(
        c.result.toLowerCase(),
      ),
  );
export const missingTestSelector = (details: string): string | undefined =>
  /\b(?:component not found|unable to find id)(?:[ \t]*:[ \t]*|[ \t]+)['"]?([\w.$:-]+)/i.exec(details)?.[1];
export const hostUnavailable = (details: string) =>
  !!missingTestSelector(details) &&
  /error in beforeAll function/i.test(details);
export function resultEvidence(file: string, expected: string[]): Json {
  if (!isFile(file))
    return { status: "BLOCKED", reason: "missing fresh test_result.txt" };
  const text = readText(file),
    m = [
      ...text.matchAll(
        /Tests run:\s*(\d+),\s*Failure:\s*(\d+),\s*Error:\s*(\d+),\s*Pass:\s*(\d+)/g,
      ),
    ].at(-1),
    summary = m
      ? { tests: +m[1], failures: +m[2], errors: +m[3], passed: +m[4] }
      : null,
    successes: Record<string, number> = {},
    cases = parseHypiumCases(file),
    failures = failedHypiumCases(cases);
  for (const c of cases)
    if (c.result === "Success")
      successes[c.suite] = (successes[c.suite] ?? 0) + 1;
  const evidence = {
    summary,
    suitePassCounts: successes,
    failedCases: failures,
  };
  if (
    failures.length &&
    summary?.tests === failures.length &&
    summary.passed === 0 &&
    failures.every((c) => hostUnavailable(c.details))
  )
    return {
      ...evidence,
      status: "BLOCKED",
      classification: "TEST_HOST_UNAVAILABLE",
      reason:
        "test host unavailable in beforeAll; production assertions did not execute",
    };
  if (failures.length || (summary && (summary.failures || summary.errors)))
    return { ...evidence, status: "FAIL", reason: "Hypium test cases failed" };
  if (!summary || summary.tests <= 0 || summary.passed !== summary.tests)
    return {
      ...evidence,
      status: "BLOCKED",
      reason: "missing, empty or incomplete Hypium summary",
    };
  const missing = expected.filter((s) => !successes[s]);
  if (missing.length)
    return {
      ...evidence,
      status: "BLOCKED",
      reason: "expected suites did not execute: " + missing.join(", "),
    };
  if (Object.values(successes).reduce((a, b) => a + b, 0) !== summary.passed)
    return {
      ...evidence,
      status: "BLOCKED",
      reason: "case results do not match Hypium summary",
    };
  return { ...evidence, status: "PASS", reason: "fresh Hypium cases passed" };
}
export async function runTestPlan(
  taskDir: string,
  workspace: string,
  plan: Json,
  launcher: string[],
  env = process.env,
  redactOutput: (text: string) => string = (text) => text,
  instrumentEnv?: NodeJS.ProcessEnv,
  restartEmulator = restartLocalEmulator,
  connectLink = batchLink,
): Promise<number> {
  if (!plan.jobs?.length) {
    writeTestState(path.join(taskDir, "test-results.json"), {
      status: "BLOCKED",
      reason: "empty test plan",
      jobs: [],
    });
    console.error("TEST_GATE_BLOCKED: empty test plan");
    return 3;
  }
  const attempt = path.join(taskDir, "test-attempts", stamp());
  writeJson(path.join(attempt, "plan.json"), plan);
  const timeouts = testPhaseTimeouts(env);
  const results: Json = {
    schemaVersion: "1.0",
    plan: path.join(attempt, "plan.json"),
    status: "RUNNING",
    jobs: [],
    pendingJobs: plan.jobs,
  };
  const save = () => saveTestResults(taskDir, results);
  save();
  for (const module of plan.additionalModulesWithoutBusinessTests ?? [])
    console.log(
      `TEST_COVERAGE_NOTE module=${module} only SDK template tests found; no independent business suite; target tests remain required`,
    );
  for (const [i, job] of (plan.jobs as Json[]).entries()) {
    const evidenceDir = path.join(
        attempt,
        `${String(i + 1).padStart(2, "0")}-${job.kind}`,
      ),
      artifacts = path.resolve(
        workspace,
        job.modulePath,
        ".test/default/intermediates",
        job.kind === "instrument" ? "ohosTest" : "test",
        "coverage_data",
      );
    if (!within(artifacts, workspace))
      throw new Error("Test artifacts escape validation workspace");
    const selector =
        job.module + (job.kind === "instrument" ? "@ohosTest" : ""),
      command = [
        ...launcher,
        "--no-daemon",
        job.task,
        "-p",
        `module=${selector}`,
        "-p",
        "coverage=true",
      ];
    if (job.scope) command.push("-p", `scope=${job.scope}`);
    if (plan.product) command.push("-p", `product=${plan.product}`);
    if (job.kind === "instrument") command.push("-p", "ohos-debug-asan=true");
    console.log(
      `TEST_SELECTION kind=${job.kind} module=${selector} scope=${job.scope ?? "*"} reason=${job.reason}`,
    );
    const jobReceipt = (directory: string): Json => ({
      ...job,
      selectionReason: job.reason,
      status: "RUNNING",
      startedAt: new Date().toISOString(),
      command,
      log: path.join(directory, "hvigor.log"),
      progressFile: path.join(directory, "progress.json"),
    });
    let current = jobReceipt(evidenceDir);
    results.jobs.push(current);
    results.pendingJobs = plan.jobs.slice(i + 1);
    const jobEnv = job.kind === "instrument" ? (instrumentEnv ?? env) : env;
    const lock = job.kind === "instrument" ? jobEnv.ARKTS_BATCH_DEVICE_LOCK : undefined;
    const queuedAt = Date.now();
    let release: (() => void) | undefined;
    let emulator: TestEmulator | undefined;
    try {
      if (lock) {
        current.status = "WAITING_FOR_DEVICE";
        save();
        release = await acquireBatchDevice(lock, taskDir);
        current.deviceWaitMs = Date.now() - queuedAt;
      }
      if (job.kind === "instrument" && jobEnv.ARKTS_TEST_DEVICE && jobEnv.ARKTS_TEST_HDC) {
        const target = await deviceProbe(jobEnv.ARKTS_TEST_HDC, workspace, env)(["list", "targets"]);
        if (target !== jobEnv.ARKTS_TEST_DEVICE) throw new Error("ABI 选定的设备已变化");
      }
      if (job.kind === "instrument" && jobEnv.ARKTS_UNSIGNED_HDC) {
        const hdc = jobEnv.ARKTS_UNSIGNED_HDC;
        let target = await identifyEmulator(hdc, workspace, env);
        if (!target && lock && release) {
          const link = connectLink(hdc, workspace, jobEnv, true);
          const endpoint = await link?.probe(["list", "targets"], 3);
          if (link && endpoint && /^127\.0\.0\.1:\d+$/.test(endpoint) && (!jobEnv.ARKTS_TEST_DEVICE || endpoint === jobEnv.ARKTS_TEST_DEVICE) &&
              !await link.probe(["-t", endpoint, "shell", "param", "get", "const.product.name"], 3) &&
              await reconnectStaleLink(link, endpoint, performance.now() + 25_000))
            target = endpoint;
        }
        if (!target || (jobEnv.ARKTS_TEST_DEVICE && target !== jobEnv.ARKTS_TEST_DEVICE)) throw new Error("无签名测试启动前无法确认唯一模拟器");
        if (lock) emulator = { hdc, target, cwd: workspace, env };
      }
    } catch (error) {
      release?.();
      Object.assign(current, { status: "BLOCKED", reason: String(error), deviceWaitMs: Date.now() - queuedAt });
      results.status = "BLOCKED";
      results.classification = "TEST_DEVICE_UNAVAILABLE";
      save();
      return 3;
    }
    let interruptedCases: string[] | undefined;
    async function execute(current: Json, directory: string) {
      const started = now();
      for (const name of ["test_result.txt", "coverage.log", "js_coverage.json"])
        fs.rmSync(path.join(artifacts, name), { force: true });
      current.status = "RUNNING";
      const hdc = job.kind === "instrument" && (jobEnv.ARKTS_TEST_HDC || jobEnv.ARKTS_UNSIGNED_HDC);
      const bundle = hdc && appBundle(workspace);
      const probe = hdc && deviceProbe(hdc, workspace, env);
      const target = probe && bundle && (emulator?.target ?? await probe(["list", "targets"]));
      const prior = probe && bundle && target ? await crashInventory(probe, target, bundle) : undefined;
      current.executionStartedAt = new Date().toISOString();
      save();
      const monitor = monitorTestJob(
        current, directory, artifacts, timeouts, redactOutput, save,
      );
      let run;
      try {
        run = await runCommand(command, {
          cwd: workspace,
          env: jobEnv,
          signal: monitor.signal,
          onStdoutLine: monitor.onLine,
          onStderrLine: monitor.onLine,
        });
      } finally {
        monitor.stop();
      }
      let evidence = resultEvidence(
        path.join(artifacts, "test_result.txt"),
        job.expectedSuites,
      );
      if (monitor.signal.aborted)
        evidence = {
          ...evidence,
          status: "BLOCKED",
          classification: current.classification,
          reason: current.reason,
        };
      else if (run.error)
        evidence = {
          status: "BLOCKED",
          reason: "cannot launch Hvigor: " + run.error,
        };
      else if (run.code !== 0) {
        // Fresh assertion failures take precedence over error-like text printed by a test.
        const blocker = evidence.failedCases?.length
          ? null
          : testToolBlocker(run.output);
        const diagnostics = [...run.output.replace(/\x1b\[[\d;]*m/g, "").replaceAll("\\", "/")
          .matchAll(/Error Message:\s*([^\r\n]+?)\s+At File:\s*([^\r\n]+?\.(?:ets|ts)):(\d+):(\d+)/gi)]
          .map(([, message, file, line, column]) => ({
            message, file: path.isAbsolute(file) ? path.relative(workspace, file).replaceAll("\\", "/") : file,
            line: Number(line), column: Number(column),
          }));
        const testCompileFailure = !blocker && !evidence.failedCases?.length && diagnostics.length > 0 &&
          diagnostics.every((d) => /(?:^|\/)src\/(?:test|ohosTest)\//i.test(d.file));
        evidence = {
          ...evidence,
          status:
            blocker || evidence.classification === "TEST_HOST_UNAVAILABLE"
              ? "BLOCKED"
              : "FAIL",
          ...(blocker ?? {}),
          ...(testCompileFailure ? { classification: "TEST_SOURCE_COMPILE_FAILURE", diagnostics } : {}),
          reason: `Hvigor exited with code ${run.code}; ${blocker?.reason ?? (testCompileFailure ? diagnostics[0].message : evidence.reason)}`,
        };
      }
      if (job.kind === "instrument" && evidence.status === "BLOCKED" &&
          !monitor.signal.aborted && !run.error && run.code === 0) {
        const crash = applicationCrashEvidence(artifacts);
        if (crash) evidence = { ...evidence, ...crash };
      }
      if (job.kind === "instrument" && evidence.status === "PASS") {
        const log = path.join(artifacts, "coverage.log"),
          text = isFile(log) ? readText(log) : "";
        if (
          !text.includes("OHOS_REPORT_RESULT:") ||
          !text.includes("TestFinished-ResultCode: 0")
        )
          evidence = {
            ...evidence,
            status: "BLOCKED",
            reason: "missing fresh device execution completion evidence",
          };
      }
      const coverage = path.join(artifacts, "coverage.log");
      const canRecover = !!emulator && !monitor.signal.aborted && !run.error && evidence.status !== "PASS";
      const deviceLog = job.kind === "instrument" && evidence.status !== "PASS" && isFile(coverage)
        ? readText(coverage) : "";
      const failures: HypiumCase[] = evidence.failedCases ?? [];
      const connectionError = canRecover &&
        (failures.length ? failures.every(item => uiTestConnectionError.test(item.details))
          : uiTestConnectionError.test(deviceLog));
      const appDied = /TestFinished-ResultCode:\s*-1\b/.test(deviceLog) &&
        /TestFinished-ResultMsg:\s*App died\b/.test(deviceLog);
      if ((appDied || evidence.classification === "TEST_APPLICATION_CRASH") && probe && bundle && target) {
        current.crash = await captureCrash(probe, target, bundle, prior, directory, redactOutput)
          .catch(() => ({ status: "unavailable" }));
      }
      if (canRecover && !appDied && run.code === 0 && evidence.status === "FAIL" &&
          uiOperationOverlap(failures, evidence.summary)) {
        const cases = parseHypiumCases(path.join(artifacts, "test_result.txt"));
        if (cases.length === evidence.summary.tests && cases.every(c => c.suite && c.name)) {
          evidence.classification = "TEST_UITEST_OPERATION_OVERLAP";
          interruptedCases = cases.map(c => JSON.stringify([c.suite, c.name])).sort();
        }
      } else if (interruptedCases && evidence.status === "PASS") {
        const cases = parseHypiumCases(path.join(artifacts, "test_result.txt"));
        const replay = cases.map(c => JSON.stringify([c.suite, c.name])).sort();
        if (cases.some(c => c.result !== "Success") || evidence.summary.passed !== interruptedCases.length ||
            JSON.stringify(replay) !== JSON.stringify(interruptedCases)) {
          evidence = { ...evidence, status: "BLOCKED", classification: "TEST_UITEST_REPLAY_MISMATCH",
            reason: "恢复后的设备测试没有覆盖全部原始用例" };
        }
      }
      if (canRecover && emulator && !interruptedCases && failures.some(f => /execute timeout \d+ms/i.test(f.details)))
        current.uiSessionEnded = await uiSessionEnded(emulator);
      if (connectionError) evidence = {
        ...evidence, status: "BLOCKED", classification: "TEST_UITEST_CONNECTION_BUSY",
        reason: "模拟器 UiTest 无法建立 AAMS 连接",
      };
      evidence = JSON.parse(
        JSON.stringify(evidence, (_key, value) =>
          typeof value === "string" ? redactOutput(value) : value,
        ),
      );
      if (evidence.status !== "PASS")
        for (const saved of Object.values(current.artifacts) as string[])
          console.log(readText(saved).slice(-12000));
      Object.assign(current, {
        ...evidence,
        exitCode: run.code,
        durationSeconds: round(now() - started),
        endedAt: new Date().toISOString(),
      });
      writeTestState(current.progressFile, current);
      return connectionError || appDied || evidence.classification === "TEST_UITEST_OPERATION_OVERLAP";
    }

    try {
      const uiRecovery = await execute(current, evidenceDir);
      if (emulator && current.classification === "TEST_PHASE_TIMEOUT" && current.phase === "collecting-results" &&
          !current.failedCases?.length && !current.summary?.failures && !current.summary?.errors && current.artifacts?.["coverage.log"]) {
        const link = connectLink(emulator.hdc, workspace, jobEnv, true);
        const covered = completedDeviceCases(readText(current.artifacts["coverage.log"]));
        if (covered && link && !await link.probe(["-t", emulator.target, "shell", "param", "get", "const.product.name"], 3) &&
            await reconnectStaleLink(link, emulator.target, performance.now() + 25_000)) {
          interruptedCases = covered;
          const retry = evidenceDir + "-reconnected";
          current = { ...jobReceipt(retry), deviceWaitMs: current.deviceWaitMs,
            deviceRecovery: { status: "HDC_RECONNECTED", firstAttempt: current.progressFile } };
          results.jobs[i] = current;
          await execute(current, retry);
        }
      } else if (uiRecovery && emulator) {
        const overlap = current.classification === "TEST_UITEST_OPERATION_OVERLAP";
        const clean = overlap && await uiSessionEnded(emulator);
        const orphans = clean ? undefined : await orphanedUiTest(emulator);
        if (clean || orphans) {
          const recovery: Json = {
            status: "RECOVERING", orphanPids: orphans ?? [], firstAttempt: current.progressFile,
            reason: clean ? "超时后的 UI 操作与后续用例冲突，旧会话已退出" : "测试进程已退出，UiTest 守护进程仍占用模拟器",
          };
          current.deviceRecovery = recovery;
          save();
          if (clean) recovery.status = "SESSION_ENDED";
          else try {
            console.log(`TEST_DEVICE_RECOVERY module=${selector} orphanPids=${orphans!.join(",")} status=RESTARTING`);
            await restartEmulator(emulator);
            recovery.status = "RESTARTED";
          } catch (err) {
            recovery.status = "FAILED";
            recovery.error = redactOutput(err instanceof Error ? err.message : String(err));
            Object.assign(current, {
              status: "BLOCKED", classification: "TEST_UITEST_RECOVERY_FAILED", reason: recovery.error,
            });
          }
          if (recovery.status === "RESTARTED" || recovery.status === "SESSION_ENDED") {
            const retryDirectory = evidenceDir + "-retry";
            current = { ...jobReceipt(retryDirectory), deviceWaitMs: current.deviceWaitMs, deviceRecovery: recovery };
            results.jobs[i] = current;
            await execute(current, retryDirectory);
          }
        }
      }
    } finally {
      release?.();
    }
    results.status =
      current.status !== "PASS"
        ? current.status
        : i === plan.jobs.length - 1
          ? "PASS"
          : "RUNNING";
    save();
    console.log(
      `TEST_RESULT kind=${job.kind} module=${selector} status=${current.status} ${current.reason}`,
    );
    if (current.status !== "PASS") {
      if (current.status === "BLOCKED")
        console.error("TEST_GATE_BLOCKED: " + current.reason);
      return current.status === "BLOCKED" ? 3 : 1;
    }
  }
  return 0;
}
