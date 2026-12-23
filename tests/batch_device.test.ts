import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { deviceGuard, deviceState, needsDevice } from "../src/batch_device.js";
import { terminalPanic, profile } from "../src/managed_emulator.js";

function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "device-monitor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("probe distinguishes absence, offline, ambiguous target, broken transport, boot and real shell", async () => {
  const endpoint = "127.0.0.1:9091";
  async function probe(...responses: (string | undefined)[]) {
    return deviceState(async () => responses.shift(), endpoint);
  }
  assert.equal(await probe(undefined), "HDC_ERROR");
  assert.equal(await probe("[Empty]", "[Empty]"), "ABSENT");
  assert.equal(await probe("", endpoint + " TCP Offline localhost hdc"), "OFFLINE");
  assert.equal(await probe("", "usb TCP Offline"), "AMBIGUOUS");
  assert.equal(await probe(endpoint + "\nusb"), "AMBIGUOUS");
  assert.equal(await probe(endpoint, ""), "STALE");
  assert.equal(await probe(endpoint, "phone"), "WRONG_PRODUCT");
  assert.equal(await probe(endpoint, "emulator", "false"), "BOOTING");
  assert.equal(await probe(endpoint, "emulator", "true", "error"), "UNRESPONSIVE");
  assert.equal(await probe(endpoint, "emulator", "true", "arkts-ready", "other"), "CHANGING");
  assert.equal(await probe(endpoint, "emulator", "true", "arkts-ready", endpoint), "READY");
});

test("device-free local suites remain independent, mixed or unknown plans require admission", (t) => {
  const root = scratch(t);
  assert.ok(needsDevice(root, "local-test"));
  fs.writeFileSync(path.join(root, "build-profile.json5"), "{modules:[{name:'x',srcPath:'./x'}]}");
  const tests = path.join(root, "x/src/ohosTest");
  fs.mkdirSync(tests, { recursive: true });
  assert.equal(needsDevice(root, "local-test"), false);
  assert.ok(needsDevice(root, "instrument-test"));
  fs.writeFileSync(path.join(tests, "Camera.test.ets"), "it('capture',0,()=>{});");
  assert.ok(needsDevice(root, "local-test"));
  assert.ok(needsDevice(root, "local-test", { jobs: [{ kind: "local" }, { kind: "instrument" }] }));
});

type Driver = Parameters<typeof deviceGuard>[1];
function fixture(t: TestContext, custom: Partial<Driver> = {}) {
  const lock = path.join(scratch(t), "device.lock");
  let time = 0;
  const events: string[] = [],
    controller = new AbortController();
  const guard = deviceGuard(
    lock,
    {
      log: (s) => events.push(s),
      now: () => time,
      wait: async (ms) => {
        time += ms;
      },
      check: async () => "OFFLINE",
      recover: async () => "WAIT",
      ...custom,
    },
    controller.signal,
  );
  t.after(() => guard.close());
  return { guard, lock, events, controller };
}

test("two workers and a monitor share recovery under the device lock; cold boot must be verified", async (t) => {
  const actions = ["RECONNECT", "RECLAIMED", "STARTED"];
  const { guard, lock, events } = fixture(t, {
    check: async () => (actions.length ? "OFFLINE" : "READY"),
    recover: async () => {
      assert.ok(fs.existsSync(lock));
      return actions.shift()!;
    },
  });
  assert.deepEqual(await Promise.all([guard.ready(), guard.ready(), guard.ready()]), [true, true, true]);
  assert.deepEqual(
    events.filter((s) => s !== "OFFLINE"),
    ["RECONNECT", "RECLAIMED", "STARTED", "READY"],
  );
  assert.equal(fs.existsSync(lock), false);
});

test("busy device is never interrupted, failure stays latched, a fresh controller may try again", async (t) => {
  let calls = 0;
  const { guard, lock } = fixture(t, {
    recover: async () => {
      calls++;
      return "STARTED";
    },
  });
  fs.writeFileSync(lock, "test");
  assert.equal(await guard.ready(), false);
  assert.equal(fs.readFileSync(lock, "utf8"), "test");
  fs.unlinkSync(lock);
  assert.equal(await guard.ready(), false);
  assert.match(guard.reason, /恢复超时/);
  assert.equal(calls, 0);
});

test("no destructive operation after target changes, cancellation or multiple devices", async (t) => {
  let polls = 0;
  const { guard, lock } = fixture(t, {
    check: async () => (++polls === 1 ? "OFFLINE" : "AMBIGUOUS"),
    recover: async () => {
      throw Error("unsafe");
    },
  });
  assert.equal(await guard.ready(), false);
  assert.match(guard.reason, /AMBIGUOUS/);
  assert.ok(!fs.existsSync(lock));
  let repairs = 0;
  const other = fixture(t, {
    check: async () => {
      other.controller.abort();
      return "ABSENT";
    },
    recover: async () => {
      repairs++;
      return "STARTED";
    },
  });
  assert.equal(await other.guard.ready(), false);
  assert.equal(repairs, 0);
});

test("monitor runs without dispatch and stops on close", async (t) => {
  let n = 0;
  const { guard } = fixture(t, {
    check: async () => {
      n++;
      return "READY";
    },
  });
  guard.monitor(5);
  for (let i = 0; !n && i < 40; i++) await delay(10);
  assert.ok(n);
  await guard.close();
  const final = n;
  await delay(25);
  assert.equal(n, final);
});

test("failed launches are bounded and ownership failure trips the circuit immediately", async (t) => {
  let calls = 0;
  const { guard } = fixture(t, {
    recover: async () => {
      calls++;
      return "EXITED";
    },
  });
  assert.equal(await guard.ready(), false);
  assert.equal(calls, 3);
  assert.match(guard.reason, /BOOT_FAILED/);
  const other = fixture(t, { recover: async () => "UNOWNED" });
  assert.equal(await other.guard.ready(), false);
  assert.match(other.guard.reason, /UNOWNED/);
});

test("after a failed cold boot the controller waits for the next real shell before admission", async (t) => {
  const actions = ["STARTED", "KERNEL_PANIC", "STARTED", "RECONNECT"];
  const launches: number[] = [];
  const { guard } = fixture(t, {
    check: async () => (actions.length ? "OFFLINE" : "READY"),
    recover: async (_state, _deadline, starts) => {
      launches.push(starts);
      return actions.shift()!;
    },
  });
  assert.ok(await guard.ready());
  assert.deepEqual(launches, [0, 1, 1, 2]);
});

test("a lock is released even if a recovery tool fails and the failure remains visible", async (t) => {
  const { guard, lock } = fixture(t, {
    recover: async () => {
      throw new Error("lost tool");
    },
  });
  assert.equal(await guard.ready(), false);
  assert.match(guard.reason, /lost tool/);
  assert.ok(!fs.existsSync(lock));
});

test("only a timestamped terminal kernel panic authorizes graceful startup recovery", (t) => {
  const d = "2025-02-01 21:06:49.388";
  const s = d + " [0.01] ---[ end Kernel panic - not syncing: fatal ]---\r\r\n" + d + " ";
  assert.equal(terminalPanic(s), Date.parse(d.replace(" ", "T")));
  assert.equal(terminalPanic(s + "more output"), undefined);
  assert.equal(terminalPanic(d + " Kernel panic"), undefined);
  const file = path.join(scratch(t), "config.json");
  for (const spec of [
    { name: "../outside", target: "127.0.0.1:77" },
    { name: "a", target: "10.0.0.1:77" },
  ]) {
    fs.writeFileSync(file, JSON.stringify(spec));
    assert.throws(() => profile(file), /无效/);
  }
});
