import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveHdc } from "./device_tools.js";
import { localLink, reconnectStaleLink } from "./hdc_recovery.js";
import { profile, manageEmulator } from "./managed_emulator.js";
import { isSdkTemplateTest, projectModules, testFiles } from "./test_plan.js";

// The final plan can add modules touched by edits. Use a conservative upper
// bound until then, without changing selection, scope or test order.
export function needsDevice(project: string, testKind: string, plan?: { jobs: { kind: string }[] }) {
  if (testKind !== "local-test") return true;
  if (plan) return plan.jobs.some((job) => job.kind !== "local");
  try {
    return [...projectModules(project).values()].some((root) =>
      testFiles(root, "instrument").some((file) => !isSdkTemplateTest(file)),
    );
  } catch {
    return true;
  }
}

type Probe = (args: string[], seconds: number) => Promise<string | undefined>;
export async function deviceState(probe: Probe, pinned?: string) {
  const list = await probe(["list", "targets"], 4);
  if (list === undefined) return "HDC_ERROR";
  if (!list || /^\[?empty\]?$/i.test(list)) {
    const verbose = await probe(["list", "targets", "-v"], 4);
    if (verbose === undefined) return "HDC_ERROR";
    if (!verbose || /^\[?empty\]?$/i.test(verbose)) return "ABSENT";
    if (verbose.includes("\n") || (pinned && verbose.split(/\s+/)[0] !== pinned)) return "AMBIGUOUS";
    return /\bOffline\b/i.test(verbose) ? "OFFLINE" : "CHANGING";
  }
  if (!/^[\w.:-]+$/.test(list) || (pinned && list !== pinned)) return "AMBIGUOUS";
  const param = (key: string) => probe(["-t", list, "shell", "param", "get", key], 4);
  const product = await param("const.product.name");
  if (!product) return "STALE";
  if (product !== "emulator") return "WRONG_PRODUCT";
  if ((await param("bootevent.boot.completed")) !== "true") return "BOOTING";
  if ((await probe(["-t", list, "shell", "echo", "arkts-ready"], 4)) !== "arkts-ready") return "UNRESPONSIVE";
  return (await probe(["list", "targets"], 4)) === list ? "READY" : "CHANGING";
}

type State = Awaited<ReturnType<typeof deviceState>>;
interface Driver {
  check(): Promise<State>;
  recover(state: State, deadline: number, starts: number): Promise<string>;
  log(event: string): void;
  now(): number;
  wait(ms: number): Promise<void>;
}

// One controller per batch. The same lock is used by device tests and by
// per-case transport recovery. Monitoring itself never resets a case clock.
export function deviceGuard(lock: string, driver: Driver, signal: AbortSignal) {
  let running: Promise<boolean> | undefined;
  let failed = "",
    stopped = false,
    last = "";
  let timer: NodeJS.Timeout | undefined;
  const cancelled = () => stopped || signal.aborted;
  function event(value: string) {
    if (value !== last) driver.log(value);
    last = value;
  }
  function fail(reason: string) {
    if (!cancelled()) {
      failed = "设备不可用，已暂停派发 " + reason;
      event(failed);
    }
    return false;
  }
  async function ensure() {
    const deadline = driver.now() + 180_000;
    let nextAction = 0,
      starts = 0,
      reconnects = 0;
    while (!cancelled() && driver.now() < deadline) {
      const state = await driver.check();
      if (cancelled()) return false;
      event(state);
      if (state === "READY") return true;
      if (state === "AMBIGUOUS" || state === "WRONG_PRODUCT") return fail(state);
      if (["ABSENT", "OFFLINE", "STALE"].includes(state) && driver.now() >= nextAction) {
        let fd: number | undefined;
        try {
          try {
            fd = fs.openSync(lock, "wx", 0o600);
          } catch (e) {
            if (!["EEXIST", "EACCES", "EPERM", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
          }
          if (fd !== undefined) {
            fs.writeFileSync(
              fd,
              JSON.stringify({ pid: process.pid, recovery: "batch", acquiredAt: new Date().toISOString() }),
            );
            if ((await driver.check()) !== state) {
              nextAction = driver.now() + 1500;
              continue;
            }
            if (cancelled()) return false;
            if (reconnects >= 3) {
              nextAction = deadline;
              continue;
            }
            const action = await driver.recover(state, deadline, starts);
            if (cancelled()) return false;
            event(action);
            if (["STARTED", "EXITED"].includes(action)) starts++;
            else if (action === "RECONNECT") reconnects++;
            else if (!["RUNNING", "KERNEL_PANIC", "RECLAIMED", "WAIT"].includes(action)) return fail(action);
            nextAction = driver.now() + (["STARTED", "KERNEL_PANIC", "RECLAIMED"].includes(action) ? 0 : 8000);
          }
        } finally {
          if (fd !== undefined) {
            fs.closeSync(fd);
            fs.unlinkSync(lock);
          }
        }
      }
      if (starts >= 3 && (last === "EXITED" || last === "KERNEL_PANIC")) return fail("BOOT_FAILED");
      await driver.wait(1500);
    }
    return fail("恢复超时 " + last);
  }
  function ready() {
    if (failed || cancelled()) return Promise.resolve(false);
    return (running ??= ensure()
      .catch((err) => fail(String(err)))
      .finally(() => {
        running = undefined;
      }));
  }
  return {
    ready,
    get reason() {
      return failed;
    },
    monitor(interval = 12_000) {
      if (!timer)
        timer = setInterval(() => {
          if (!failed && !cancelled()) void ready();
        }, interval).unref();
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

export function batchDevice(output: string, signal: AbortSignal, hvigor?: string, studio?: string) {
  const file = process.env.ARKTS_BATCH_EMULATOR_CONFIG;
  const config = file ? profile(file) : undefined;
  const lock = path.join(output, "device.lock");
  const hdc = resolveHdc({
    hvigor,
    env: studio ? { ...process.env, DEVECO_HOME: studio, DEVECO_SDK_HOME: path.join(studio, "sdk") } : process.env,
  });
  if (!hdc) throw new Error("HDC_MISSING 请检查 SDK 与 PATH");
  const log = (event: string) => {
    fs.appendFileSync(
      path.join(output, "device.jsonl"),
      JSON.stringify({ time: new Date().toISOString(), event }) + "\n",
    );
    console.log("[device] " + event);
  };
  const link = localLink(hdc, output, process.env, lock, true);
  let checkedOwner = false,
    offlineAttempted = false;
  return deviceGuard(
    lock,
    {
      log,
      now: () => performance.now(),
      wait: (ms) => delay(ms, undefined, { signal }).catch(() => {}),
      async check() {
        const state = await deviceState(link.probe, config?.target);
        if (state !== "READY") checkedOwner = false;
        else {
          offlineAttempted = false;
          if (config && !checkedOwner) {
            if ((await manageEmulator(config, "owner", output)) !== "OWNED") return "AMBIGUOUS";
            checkedOwner = true;
          }
        }
        return state;
      },
      async recover(state, deadline, starts) {
        if (!config) {
          // A dedicated profile is required to manage a process, but an existing
          // single verified local transport can still use the scoped reconnect.
          if (state !== "STALE" || offlineAttempted) return "WAIT";
          const current = await link.probe(["list", "targets"], 4);
          if (!current || signal.aborted) return "WAIT";
          offlineAttempted = true;
          await reconnectStaleLink(
            { ...link, report: log },
            current,
            Math.min(deadline, performance.now() + 24_000),
          );
          return "RECONNECT";
        }
        const target = config.target;
        if (!offlineAttempted && (await link.localOwner(target))) {
          if (signal.aborted || (await manageEmulator(config, "owner", output)) !== "OWNED") return "UNOWNED";
          if (signal.aborted) return "WAIT";
          offlineAttempted = true;
          if (state === "STALE") {
            await reconnectStaleLink(
              { ...link, report: log },
              target,
              Math.min(deadline, performance.now() + 24_000),
            );
          } else await link.probe(["tconn", target], 6);
          return "RECONNECT";
        }
        if (signal.aborted) return "WAIT";
        const result = await manageEmulator(config, "recover", output, starts);
        if (result === "STARTED") offlineAttempted = false;
        return result;
      },
    },
    signal,
  );
}
