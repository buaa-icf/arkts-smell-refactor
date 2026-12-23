import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./process.js";
import { readJson5, isFile, writeText } from "./utils.js";
import { identifyEmulator } from "./emulator_unsigned.js";

type Probe = (args: string[]) => Promise<string | undefined>;
const abiPattern = /^(arm64-v8a|armeabi-v7a|x86_64|x86|riscv64)$/;
const faultRoot = "/data/log/faultlog/faultlogger";

export function deviceProbe(hdc: string, cwd: string, env: NodeJS.ProcessEnv): Probe {
  return async args => {
    try {
      const r = await runCommand([hdc, ...args], { cwd, env, timeoutSeconds: 4 });
      return r.code === 0 ? r.output.trim() : undefined;
    } catch { return undefined; }
  };
}

// Prefer packaged native outputs. Installed HARs are hints only: a transitive
// library can be unused. Never delete libraries or change the selected tests.
export function nativeRequirements(root: string, modules: string[]): Record<string, string[]> {
  const libraries = new Map<string, Set<string>>();
  function visit(dir: string): void {
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) visit(path.join(dir, ent.name));
      const abi = path.basename(dir);
      if (!ent.isFile() || !ent.name.endsWith(".so") || !abiPattern.test(abi)) continue;
      const key = path.join(path.dirname(dir), ent.name);
      if (!libraries.has(key)) libraries.set(key, new Set());
      libraries.get(key)!.add(abi);
    }
  }
  for (const name of modules) {
    const relative = path.relative(root, path.resolve(root, name));
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    visit(path.join(root, relative, "build", "default", "intermediates", "libs"));
    visit(path.join(root, relative, "libs"));
  }
  if (!libraries.size) visit(path.join(root, "oh_modules", ".ohpm"));
  return Object.fromEntries([...libraries].map(([k, v]) => [path.relative(root, k), [...v].sort()]));
}

export function matchingAbi(libraries: Record<string, string[]>, supported: string[]): string | undefined {
  return supported.find(abi => abiPattern.test(abi) && Object.values(libraries).every(set => set.includes(abi)));
}

// Only opt-in, isolated HDC servers with one target. No global connect/disconnect.
// The selected port stays in the test process tree for the baseline comparison too.
export async function selectTestEndpoint(hdc: string, root: string, env: NodeJS.ProcessEnv,
  modules: string[], unsigned: boolean, query = deviceProbe, confirm = identifyEmulator) {
  const libraries = nativeRequirements(root, modules);
  if (!Object.keys(libraries).length || !hdc || !isFile(hdc)) return;
  const ports = [...new Set((env.ARKTS_TEST_HDC_PORTS ?? "").split(",").map(v => v.trim())
    .filter(p => /^\d{1,5}$/.test(p) && +p > 0 && +p <= 65535))];
  const probes = [];
  for (const port of [undefined, ...ports]) {
    const local = port ? { ...env, OHOS_HDC_SERVER_PORT: port } : env;
    const probe = query(hdc, root, local);
    const target = await probe(["list", "targets"]);
    if (!target || !/^[\w.:-]+$/.test(target) || /^empty$/i.test(target)) continue;
    const abi = await probe(["-t", target, "shell", "param", "get", "const.product.cpu.abilist"]);
    const supported = (abi ?? "").split(/[,\s]+/).filter(k => abiPattern.test(k));
    probes.push({ target, port: local.OHOS_HDC_SERVER_PORT, supported });
    const matched = matchingAbi(libraries, supported);
    if (!matched || (unsigned && await confirm(hdc, root, local) !== target)) continue;
    return { libraries, probes, matched, target, port };
  }
  return { libraries, probes };
}

export function appBundle(workspace: string): string | undefined {
  try {
    const name = readJson5(path.join(workspace, "AppScope/app.json5")).app?.bundleName;
    if (typeof name === "string" && /^[\w.]+$/.test(name)) return name;
  } catch { /* A missing id must never broaden log collection. */ }
}

export async function crashInventory(probe: Probe, target: string, bundle: string) {
  if (!/^[\w.:-]+$/.test(target) || !/^[\w.]+$/.test(bundle)) return;
  const listing = await probe(["-t", target, "shell", "ls", "-1", faultRoot]);
  if (listing === undefined) return;
  return listing.split(/\s+/).filter(name =>
    /^(?:jscrash|cppcrash)-[\w.]+(?::[\w.]+)?-\d+-\d+\.log$/.test(name) &&
    name.split("-")[1].split(":")[0] === bundle);
}

export async function captureCrash(probe: Probe, target: string, bundle: string, previous: string[] | undefined,
  directory: string, redact: (s: string) => string) {
  if (!previous) return { status: "unavailable" };
  for (let i = 0; i < 2; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, 350));
    const current = await crashInventory(probe, target, bundle);
    if (!current) return { status: "unavailable" };
    const fresh = current.filter(name => !previous.includes(name));
    if (fresh.length > 1) return { status: "ambiguous" };
    if (!fresh.length) continue;
    const raw = await probe(["-t", target, "shell", "head", "-c", "65536", faultRoot + "/" + fresh[0]]);
    if (!raw) continue;
    const stack = raw.split(/\r?\n/).filter(l =>
      /^\s*(?:Reason:|Error (?:name|message):|Stacktrace:|Fatal signal|at\s+|#\d+\s+)/i.test(l))
      .slice(0, 80).join("\n");
    if (!stack) continue;
    const file = path.join(directory, "application-crash.log");
    const summary = redact(stack).slice(0, 16000);
    writeText(file, summary);
    return { status: "captured", file, summary: summary.slice(0, 2400) };
  }
  return { status: "no-fresh-stack" };
}
