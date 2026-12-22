import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./process.js";

// Only an operator-supplied dedicated HVD may be started or reclaimed.
// Never infer launch arguments from a dataset, process name or listening port.
export interface ManagedProfile {
  executable: string;
  name: string;
  devices: string;
  images: string;
  target: string;
  startupAffinity?: number[];
}

export function profile(file: string): ManagedProfile {
  if (!path.isAbsolute(file)) throw new Error("需要绝对路径的模拟器配置文件");
  const p: ManagedProfile = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  const port = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(p.target)?.[1];
  if (
    !port ||
    +port > 65535 ||
    typeof p.name !== "string" ||
    !p.name.trim() ||
    /[\x00-\x1f"\\/:*?<>|]/.test(p.name) ||
    /^\.+$/.test(p.name) ||
    (p.startupAffinity !== undefined &&
      (!Array.isArray(p.startupAffinity) || p.startupAffinity.some((n) => !Number.isSafeInteger(n) || n <= 0)))
  )
    throw new Error("无效的本机模拟器配置");
  for (const key of ["executable", "devices", "images"] as const) {
    const value = p[key];
    if (!path.isAbsolute(value) || /["\r\n]/.test(value)) throw new Error("无效的模拟器路径");
    p[key] = fs.realpathSync(value);
  }
  const dir = path.join(p.devices, p.name);
  if (
    path.basename(p.executable).toLowerCase() !== "emulator.exe" ||
    !fs.statSync(p.executable).isFile() ||
    !fs.statSync(p.images).isDirectory() ||
    fs.lstatSync(dir).isSymbolicLink() ||
    !fs.statSync(path.join(dir, "config.ini")).isFile()
  )
    throw new Error("无法核实受管模拟器");
  return p;
}

// Only an explicit, terminal panic counts. Historical messages, boot activity
// after the panic and arbitrary occurrences in normal logs are inconclusive.
export function terminalPanic(tail: string): number | undefined {
  const rows = tail
    .trim()
    .split(/\r?\n/)
    .filter((s) => s.trim());
  const stamp = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})/;
  const last = rows.at(-1)?.trim();
  if (last && last.match(stamp)?.[0] === last) rows.pop();
  const line = rows.at(-1) ?? "";
  const date = stamp.exec(line)?.[1];
  if (date && /---\[ end Kernel panic - not syncing: .*\]---\s*$/.test(line))
    return Date.parse(date.replace(" ", "T"));
}

function panicTime(c: ManagedProfile) {
  const file = path.join(c.devices, c.name, "Log", "kernel.log");
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size,
      buf = Buffer.alloc(Math.min(8192, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return terminalPanic(buf.toString());
  } finally {
    fs.closeSync(fd);
  }
}

// Recheck the executable and complete argument vector on each transition.
// A stale TCP listener alone is never proof of a dead VM. A completed QEMU
// shutdown in this instance, after this process started, is also required.
const manage = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$c = $env:ARKTS_DEVICE_SPEC | ConvertFrom-Json
$argsLine = '-hvd "' + $c.name + '" -path "' + $c.devices + '" -imageRoot "' + $c.images + '"'
$instances = @(Get-CimInstance Win32_Process -Filter "Name='Emulator.exe'")
if ($instances.Count -gt 1) { 'AMBIGUOUS'; exit }
if ($instances.Count -eq 1) {
  $item = $instances[0]
  if ($item.ExecutablePath -ine $c.executable -or
      $item.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+(.+?)\s*$' -or
      $Matches[1].Replace('/','\') -ine $argsLine.Replace('/','\')) { 'UNOWNED'; exit }
  $p = Get-Process -Id $item.ProcessId
  if ($p.Path -ine $c.executable -or [Math]::Abs(($p.StartTime-$item.CreationDate).TotalSeconds) -gt 1) { 'UNOWNED'; exit }
  if ($env:ARKTS_DEVICE_OP -eq 'owner') {
    $owners = @(Get-NetTCPConnection -LocalPort ([int]$c.target.Split(':')[1]) -State Listen -LocalAddress 127.0.0.1)
    if ($owners.Count -eq 1 -and $owners[0].OwningProcess -eq $p.Id) { 'OWNED' } else { 'UNOWNED' }
    exit
  }
  if ($c.panic -and [long]$c.panic -gt ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -and
      [long]$c.panic -lt [DateTimeOffset]::Now.ToUnixTimeMilliseconds() - 2500) {
    $stopper = Start-Process -FilePath $c.executable -ArgumentList ($argsLine -replace '^-hvd ', '-stop ') -WindowStyle Hidden -PassThru
    if (!$stopper.WaitForExit(10000) -or !$p.WaitForExit(30000)) { 'STUCK'; exit }
    'KERNEL_PANIC'; exit
  }
  $log = Join-Path (Join-Path $c.devices $c.name) 'Log\qemu.log'
  if (!(Test-Path -LiteralPath $log)) { 'RUNNING'; exit }
  $last = Get-Content -LiteralPath $log -Tail 100 | Select-String 'Qemu Cleanup end' | Select-Object -Last 1
  if (!$last) { 'RUNNING'; exit }
  $end = [datetime]::ParseExact($last.Line.Substring(0,23),'yyyy-MM-dd HH:mm:ss.fff',[cultureinfo]::InvariantCulture)
  if ($end -le $p.StartTime -or ((Get-Date)-$end).TotalSeconds -lt 15) { 'RUNNING'; exit }
  if (!$p.HasExited) {
    [void]$p.CloseMainWindow()
    if (!$p.WaitForExit(4000)) {
      if ($p.Path -ine $c.executable) { 'UNOWNED'; exit }
      Stop-Process -InputObject $p -Force
      if (!$p.WaitForExit(4000)) { 'STUCK'; exit }
    }
  }
  'RECLAIMED'; exit
}
if ($env:ARKTS_DEVICE_OP -eq 'owner') { 'UNOWNED'; exit }
if ($c.starts -ge 3) { 'BOOT_FAILED'; exit }
if (Get-NetTCPConnection -LocalPort ([int]$c.target.Split(':')[1]) -State Listen -ErrorAction SilentlyContinue) { 'PORT_BUSY'; exit }
$p = Start-Process -FilePath $c.executable -ArgumentList $argsLine -WorkingDirectory (Split-Path -Parent $c.executable) -WindowStyle Hidden -PassThru
if ($c.startupAffinity) {
  $mask = $p.ProcessorAffinity
  try {
    $p.ProcessorAffinity = [IntPtr]$c.startupAffinity
    [void]$p.WaitForExit(12000)
  } finally { if (!$p.HasExited) { $p.ProcessorAffinity = $mask } }
}
if ($p.HasExited) { 'EXITED' } else { 'STARTED' }
`;

export async function manageEmulator(config: ManagedProfile, op: "owner" | "recover", cwd: string, starts = 0) {
  if (process.platform !== "win32") return "UNSUPPORTED";
  const shell = path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const spec = {
    ...config,
    starts,
    startupAffinity: config.startupAffinity?.[starts],
    panic: op === "recover" ? panicTime(config) : undefined,
  };
  const r = await runCommand(
    [shell, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(manage, "utf16le").toString("base64")],
    {
      cwd,
      timeoutSeconds: 52,
      env: { ...process.env, ARKTS_DEVICE_SPEC: JSON.stringify(spec), ARKTS_DEVICE_OP: op },
    },
  );
  const result = r.output.trim();
  if (r.code !== 0 || r.timedOut || !/^[A-Z_]+$/.test(result))
    throw new Error("模拟器管理操作失败 " + op + " " + result.slice(0, 250));
  return result;
}
