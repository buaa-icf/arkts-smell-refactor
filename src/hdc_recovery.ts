import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "./process.js";

type Probe = (args: string[], timeout: number) => Promise<string | undefined>;
export interface LinkRecovery {
  lock: string;
  held?: boolean;
  probe: Probe;
  localOwner: (target: string) => Promise<boolean>;
  report: (event: string) => void;
}

export function loopbackListener(output: string, target: string): string | undefined {
  const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(row => row.length === 5 && row[0] === "TCP" && row[1] === target &&
      row[2] === "0.0.0.0:0" && /^[1-9]\d*$/.test(row[4]));
  return rows.length === 1 ? rows[0][4] : undefined;
}

export function batchLink(hdc: string, cwd: string, env: NodeJS.ProcessEnv, held = false): LinkRecovery | undefined {
  const lock = env.ARKTS_BATCH_DEVICE_LOCK;
  if (!env.ARKTS_BATCH_RECOVERY_TOKEN || !lock || !path.isAbsolute(lock)) return;
  return localLink(hdc, cwd, env, lock, held);
}

export function localLink(hdc: string, cwd: string, env: NodeJS.ProcessEnv, lock: string, held: boolean): LinkRecovery {
  return {
    lock, held,
    async probe(args, timeoutSeconds) {
      const result = await runCommand([hdc, ...args], { cwd, env, timeoutSeconds });
      return result.code === 0 && !result.timedOut && !result.error ? result.output.trim() : undefined;
    },
    async localOwner(target) {
      if (process.platform !== "win32") return false;
      const system = path.join(process.env.SystemRoot!, "System32");
      const sockets = await runCommand([path.join(system, "netstat.exe"), "-ano", "-p", "TCP"],
        { cwd, env, timeoutSeconds: 3 });
      if (sockets.code !== 0 || sockets.timedOut) return false;
      const pid = loopbackListener(sockets.output, target);
      if (!pid) return false;
      const result = await runCommand([path.join(system, "WindowsPowerShell/v1.0/powershell.exe"),
        "-NoProfile", "-NonInteractive", "-Command",
        "$ProgressPreference='SilentlyContinue'; (Get-Process -Id ([int]$env:ARKTS_LISTENER_PID) -ErrorAction Stop).ProcessName"],
        { cwd, env: { ...env, ARKTS_LISTENER_PID: pid }, timeoutSeconds: 4 });
      return result.code === 0 && !result.timedOut && /^emulator$/i.test(result.output.trim());
    },
    report(event) { console.log("HDC_LINK_RECOVERY " + event); },
  };
}

// The caller observed a failed shell probe. Recheck the exact local listener
// and the transport under the same exclusive lock used by onDeviceTest.
// Never restart the daemon, disrupt a different job or reconnect a USB device.
export async function reconnectStaleLink(link: LinkRecovery, target: string, deadline: number,
  pause: (ms: number) => Promise<void> = delay): Promise<boolean> {
  const match = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(target);
  if (!match || Number(match[1]) > 65535 || deadline - performance.now() < 12_000) return false;
  const left = () => deadline - performance.now();
  const probe = (args: string[], limit = 3) => left() > 0
    ? link.probe(args, Math.min(limit, left() / 1000)) : undefined;
  const single = () => probe(["list", "targets"]);
  const param = (name: string) => probe(["-t", target, "shell", "param", "get", name]);
  let fd: number | undefined;
  try {
    if (!link.held) {
      try { fd = fs.openSync(link.lock, "wx", 0o600); }
      catch { return false; }
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), recovery: "hdc" }));
    }
    if (await single() !== target || !await link.localOwner(target)) return false;
    // A valid reply (including a different product or boot in progress)
    // is not a broken transport. Never disconnect on a single delayed probe.
    if (await param("const.product.name") || await single() !== target || left() < 8000) return false;
    link.report("reconnecting " + target);
    await probe(["tconn", target, "-remove"]);
    const current = await single();
    if (current && current !== target && !/^\[?empty\]?$/i.test(current)) return false;
    await probe(["tconn", target]);
    while (left() > 0) {
      const connected = await single();
      if (connected === target) {
        const product = await param("const.product.name");
        if (product && product !== "emulator") return false;
        if (product === "emulator" && await param("bootevent.boot.completed") === "true" &&
            await single() === target && left() > 0) {
          link.report("ready " + target);
          return true;
        }
      } else if (connected && !/^\[?empty\]?$/i.test(connected)) return false;
      await pause(Math.max(0, Math.min(600, left())));
    }
    return false;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.unlinkSync(link.lock);
    }
  }
}

// A missing host report is never a pass. Only a complete, individually
// successful device transcript can qualify for a fresh full replay.
export function completedDeviceCases(log: string): string[] | undefined {
  const lines = log.split(/\r?\n/).map(l => l.trim());
  const sums = lines.filter(l => l.startsWith("OHOS_REPORT_RESULT: stream=Tests run:"));
  const match = /^OHOS_REPORT_RESULT: stream=Tests run:\s*(\d+),\s*Failure:\s*0,\s*Error:\s*0,\s*Pass:\s*(\d+),\s*Ignore:\s*0$/.exec(sums[0] ?? "");
  if (!match || sums.length !== 1 || +match[1] === 0 || match[1] !== match[2] ||
      lines.filter(l => l.startsWith("TestFinished-ResultCode:")).join() !== "TestFinished-ResultCode: 0" ||
      !lines.includes("OHOS_REPORT_CODE: 0") || /App died/i.test(log)) return;
  let suite = "", name = "", active = "";
  const cases: string[] = [];
  for (const line of lines) {
    if (line.startsWith("OHOS_REPORT_STATUS: class=")) suite = line.split("=")[1];
    if (line.startsWith("OHOS_REPORT_STATUS: test=")) name = line.slice("OHOS_REPORT_STATUS: test=".length);
    if (!line.startsWith("OHOS_REPORT_STATUS_CODE:")) continue;
    if (!name || !suite) return;
    const key = JSON.stringify([suite, name]);
    if (line === "OHOS_REPORT_STATUS_CODE: 1" && !active) active = key;
    else if (line === "OHOS_REPORT_STATUS_CODE: 0" && active === key) {
      cases.push(key);
      active = "";
    } else return;
    suite = name = "";
  }
  if (!active && cases.length === +match[1]) return cases.sort();
}
