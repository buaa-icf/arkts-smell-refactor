import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { identifyEmulator } from "./emulator_unsigned.js";
import { runCommand } from "./process.js";

export const uiTestConnectionError = /(?:Can\s*not connect to AAMS[^\r\n]*(?:RET_ERR_CONNECTION_EXIST|REGISTER_LISTENER_FAILED)|RET_ERR_CONNECTION_EXIST)/i;

export interface TestEmulator {
  hdc: string;
  target: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function localPort(target: string): number | undefined {
  const raw = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(target)?.[1];
  if (raw && Number(raw) <= 65535) return Number(raw);
}

async function deviceProcesses(device: TestEmulator) {
  const { hdc, target, cwd, env } = device;
  const report = await runCommand([hdc, "-t", target, "shell", "ps -A -o PID,PPID,ARGS"], {
    cwd, env, timeoutSeconds: 10,
  });
  if (report.code !== 0 || !/^\s*PID\s+PPID\s+ARGS\b/m.test(report.output)) return;
  const processes = [...report.output.matchAll(/^\s*(\d+)\s+(\d+)\s+(\S[^\r\n]*)/gm)]
    .map(([, pid, parent, command]) => ({ pid: Number(pid), parent: Number(parent), command }));
  const live = new Set(processes.map(row => row.pid));
  if (!live.has(1)) return;
  return processes.flatMap(({ pid, parent, command }) => {
    const daemon = /^(?:\/\S+\/)?uitest\s+start-daemon(?:\s+(\S+))?/i.exec(command);
    if (!daemon) return [];
    const client = /^[\w.]+@(\d+)@\d+@\d+$/.exec(daemon[1] ?? "");
    return [{ pid, orphaned: parent === 1 && !!client && !live.has(Number(client[1])) }];
  });
}

// Only a Hypium timeout followed by a busy UI driver in setup can be
// attributed to a leaked operation. Never replay a lone timeout or assertion.
export function uiOperationOverlap(failures: { suite: string; details: string; result: string }[],
  summary?: { failures: number; errors: number }): boolean {
  if (failures.length < 2 || summary?.failures !== 0 || summary.errors !== failures.length) return false;
  return failures.every(({ suite, details, result }, i) => result === "Error" && suite === failures[0].suite &&
    (i === 0
      ? /^Error in [^,\r\n]+, execute timeout \d+ms\s*$/im.test(details)
      : /^Error in [^,\r\n]+, uitest-api (?:dose|does) not allow calling concurrently, current processing:\s*[\w.]+, incoming:\s*[\w.]+, error in beforeEach function\s*$/im.test(details)) &&
    !/\b(?:expect|assertion|expected|assert)\b/i.test(details));
}

// Keep the device queue lock until the previous UI session has exited.
// An ambiguous device or a still-live session is never a clean retry site.
export async function uiSessionEnded(device: TestEmulator): Promise<boolean> {
  if (!localPort(device.target)) return false;
  for (let n = 0; n < 3; n++) {
    if (await identifyEmulator(device.hdc, device.cwd, device.env) !== device.target) return false;
    const sessions = await deviceProcesses(device);
    if (!sessions) return false;
    if (!sessions.length) return true;
    if (n < 2) await delay(350);
  }
  return false;
}

export async function orphanedUiTest(device: TestEmulator): Promise<number[] | undefined> {
  if (!localPort(device.target)) return;
  if (await identifyEmulator(device.hdc, device.cwd, device.env) !== device.target) return;
  const sessions = await deviceProcesses(device);
  if (sessions?.length && sessions.every(session => session.orphaned))
    return sessions.map(session => session.pid);
}

// DevEco's Windows VM can fail during a guest reboot. Restart the exact host
// process that owns the emulator port, preserving its existing launch arguments.
const restartWindows = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$port = [int]$env:ARKTS_RECOVERY_LOOPBACK_PORT
$owners = @(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen |
  Select-Object -ExpandProperty OwningProcess -Unique)
if ($owners.Count -ne 1) { throw 'The emulator port has no unique owner.' }
$owner = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $owners[0])
if ($owner.Name -ine 'Emulator.exe' -or -not $owner.ExecutablePath -or
    $owner.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+(.+)$') {
  throw 'The emulator port owner is not a relaunchable DevEco emulator.'
}
$arguments = $Matches[1]
$old = Get-Process -Id $owners[0]
if ($old.Path -ine $owner.ExecutablePath -or -not $old.CloseMainWindow() -or -not $old.WaitForExit(30000)) {
  throw 'The DevEco emulator did not close normally.'
}
$started = Start-Process -FilePath $owner.ExecutablePath -ArgumentList $arguments -WorkingDirectory (Split-Path -Parent $owner.ExecutablePath) -WindowStyle Normal -PassThru
Write-Output ('ARKTS_RECOVERY_EMULATOR_PID=' + $started.Id)
`;

export async function restartLocalEmulator(device: TestEmulator): Promise<void> {
  const { hdc, target, cwd, env } = device;
  const port = localPort(target);
  if (!port || await identifyEmulator(hdc, cwd, env) !== target)
    throw new Error("设备恢复需要唯一的本机测试模拟器");
  const options = { cwd, env, timeoutSeconds: 8 };
  if (process.platform === "win32") {
    const powerShell = path.join(env.SystemRoot ?? process.env.SystemRoot ?? "", "System32/WindowsPowerShell/v1.0/powershell.exe");
    const restart = await runCommand([powerShell, "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(restartWindows, "utf16le").toString("base64")], {
      ...options, timeoutSeconds: 45, env: { ...env, ARKTS_RECOVERY_LOOPBACK_PORT: String(port) },
    });
    if (restart.code !== 0 || !/^ARKTS_RECOVERY_EMULATOR_PID=\d+\s*$/m.test(restart.output))
      throw new Error("无法正常关闭并重新启动此端口对应的 DevEco 模拟器");
  } else {
    if ((await runCommand([hdc, "-t", target, "target", "boot"], options)).code !== 0)
      throw new Error("HDC 无法重新启动测试模拟器");
  }
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const connected = await runCommand([hdc, "list", "targets"], options);
    if (connected.output.trim() !== target)
      await runCommand([hdc, "tconn", target], options);
    else {
      const ready = await runCommand([hdc, "-t", target, "shell", "param", "get", "bootevent.boot.completed"], options);
      if (ready.code === 0 && ready.output.trim() === "true" &&
          await identifyEmulator(hdc, cwd, env) === target) {
        const sessions = await deviceProcesses(device);
        if (sessions?.length === 0) return;
        if (sessions?.length) throw new Error("模拟器重启后仍有 UiTest 会话");
      }
    }
    await delay(2000);
  }
  throw new Error("模拟器重启后未在两分钟内就绪");
}
