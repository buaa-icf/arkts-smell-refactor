import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

function waitAddress(child, signal) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const fail = () => finish(new Error("DevEco 本地服务未能启动并公布地址"));
    const cancel = () => finish(signal.reason);
    const timer = setTimeout(fail, 30000);
    function finish(error, address) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      child.off("exit", fail);
      child.off("error", fail);
      lines.close();
      child.stdout.resume();
      if (error) reject(error);
      else resolve(address);
    }
    lines.on("line", line => {
      const address = /^deveco server listening on (http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\s*$/i.exec(line)?.[1];
      if (address && Number(new URL(address).port) <= 65535) finish(null, address);
    });
    child.once("exit", fail);
    child.once("error", fail);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

async function openWindow(command, project, address, sessionId, ordinal, auth, outputDirectory) {
  const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const receipt = path.join(outputDirectory, "host-native-console.pid");
  const attach = "& $env:ARKTS_NATIVE_EXE attach $env:ARKTS_NATIVE_URL --dir $env:ARKTS_NATIVE_DIR " +
    "--session $env:ARKTS_NATIVE_SESSION; exit $LASTEXITCODE";
  const ui = String.raw`
$ErrorActionPreference = 'Stop'
$client = $null
$requested = $false
$attachExit = $null
try {
  $Host.UI.RawUI.WindowTitle = 'DevEco Skill #' + $env:ARKTS_NATIVE_ORDINAL
  if ([IO.File]::Exists($env:ARKTS_NATIVE_STOP)) {
    $requested = $true
  } else {
    $arguments = @('-NoLogo','-NoProfile','-EncodedCommand',$env:ARKTS_NATIVE_ATTACH)
    $client = Start-Process -FilePath $env:ARKTS_NATIVE_POWERSHELL -ArgumentList $arguments -NoNewWindow -PassThru
    [IO.File]::WriteAllText($env:ARKTS_NATIVE_RECEIPT, [string]$PID)
    while (-not $client.WaitForExit(200)) {
      if ([IO.File]::Exists($env:ARKTS_NATIVE_STOP)) {
        $requested = $true
        break
      }
    }
    if ($client.HasExited) { $attachExit = $client.ExitCode }
  }
} finally {
  if ($client -and -not $client.HasExited) {
    & "$env:SystemRoot/System32/taskkill.exe" /PID $client.Id /T /F *> $null
    if (-not $client.WaitForExit(3000)) { throw 'DevEco attach process did not exit.' }
  }
  $report = @{ requested = $requested; attachExitCode = $attachExit } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($env:ARKTS_NATIVE_EXIT, $report)
}
exit 0
`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|PATHEXT|ComSpec|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(key)));
  Object.assign(env, auth, {
    ARKTS_NATIVE_EXE: command, ARKTS_NATIVE_URL: address, ARKTS_NATIVE_SESSION: sessionId,
    ARKTS_NATIVE_DIR: project, ARKTS_NATIVE_ORDINAL: String(ordinal), ARKTS_NATIVE_POWERSHELL: powershell,
    ARKTS_NATIVE_RECEIPT: receipt, ARKTS_NATIVE_STOP: path.join(outputDirectory, "host-native-console.stop"),
    ARKTS_NATIVE_EXIT: path.join(outputDirectory, "host-native-console-exit.json"),
    ARKTS_NATIVE_ATTACH: Buffer.from(attach, "utf16le").toString("base64"),
    ARKTS_NATIVE_COMMAND: Buffer.from(ui, "utf16le").toString("base64"),
  });
  const launch = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $argsForUI=@('-NoLogo','-NoProfile','-EncodedCommand',$env:ARKTS_NATIVE_COMMAND); " +
    "$wt=Get-Command wt.exe -CommandType Application -ErrorAction SilentlyContinue; " +
    "if ($wt) { " +
    "  $quotedPowerShell=[char]34 + $env:ARKTS_NATIVE_POWERSHELL + [char]34; " +
    "  Start-Process -FilePath $wt.Source -ArgumentList (@('-w','new','new-tab','--inheritEnvironment',$quotedPowerShell)+$argsForUI) " +
    "    -WorkingDirectory $env:ARKTS_NATIVE_DIR -WindowStyle Normal; " +
    "} else { " +
    "  Start-Process -FilePath $env:ARKTS_NATIVE_POWERSHELL -ArgumentList $argsForUI " +
    "    -WorkingDirectory $env:ARKTS_NATIVE_DIR -WindowStyle Normal; " +
    "}"], {
    env, windowsHide: true, encoding: "utf8", timeout: 10000,
  });
  if (launch.error || launch.status !== 0) throw new Error("未能打开 DevEco 原生终端");
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const pid = Number(fs.readFileSync(receipt, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (fs.existsSync(env.ARKTS_NATIVE_EXIT)) break;
    await delay(100);
  }
  throw new Error("DevEco 原生终端未确认启动");
}

async function closeWindow(directory, pid) {
  fs.closeSync(fs.openSync(path.join(directory, "host-native-console.stop"), "a"));
  if (!pid) return true;
  const receipt = path.join(directory, "host-native-console-exit.json");
  for (let attempt = 0; attempt < 60; attempt++) {
    if (fs.existsSync(receipt)) return true;
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return true; }
    await delay(100);
  }
  return false;
}

export function startNativeHost({ spawn, command, project, env, signal, ordinal, stderr, outputDirectory }) {
  if (process.platform !== "win32") throw new Error("自动打开 DevEco 原生界面目前支持 Windows");
  const auth = { DEVECO_SERVER_USERNAME: "deveco", DEVECO_SERVER_PASSWORD: randomBytes(24).toString("hex") };
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv))
    if (Object.hasOwn(auth, key.toUpperCase())) delete childEnv[key];
  Object.assign(childEnv, auth);
  const child = spawn(command, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: project, env: childEnv, windowsHide: true, stdio: ["ignore", "pipe", stderr],
  });
  const addressReady = waitAddress(child, signal);
  addressReady.catch(() => {}); // The recovery journal can fail before ready() is called.
  const authorization = "Basic " + Buffer.from(auth.DEVECO_SERVER_USERNAME + ":" + auth.DEVECO_SERVER_PASSWORD).toString("base64");
  let address, sessionId;
  async function request(route, body) {
    const headers = { Authorization: authorization, "Content-Type": "application/json" };
    const timeout = AbortSignal.timeout(60000);
    const response = await fetch(address + route, {
      headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error",
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error("DevEco 会话服务请求失败（HTTP " + response.status + "）");
    return response.json();
  }
  return {
    child,
    env: childEnv,
    get sessionId() { return sessionId; },
    async ready() {
      address = await addressReady;
      const session = await request("/session", { title: "ArkTS Skill E2E " + ordinal });
      if (!/^ses_[a-z0-9_-]+$/i.test(session?.id ?? "")) throw new Error("DevEco 返回了无效的会话 ID");
      sessionId = session.id;
      return address;
    },
    openWindow() { return openWindow(command, project, address, sessionId, ordinal, auth, outputDirectory); },
    closeWindow(pid) { return closeWindow(outputDirectory, pid); },
    async *events() {
      const messages = await request("/session/" + sessionId + "/message");
      if (!Array.isArray(messages)) throw new Error("DevEco 会话历史格式无效");
      const types = { "step-start": "step_start", "step-finish": "step_finish", tool: "tool_use", text: "text" };
      for (const { info, parts } of messages) {
        if (info?.sessionID !== sessionId || info.role !== "assistant") continue;
        for (const part of parts) {
          const type = Object.hasOwn(types, part.type) && types[part.type];
          if (part.sessionID === sessionId && type) yield { type, sessionID: sessionId, part };
        }
        if (info.error) yield { type: "error", sessionID: sessionId, error: info.error };
      }
    },
  };
}
