import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { runCommand } from "./process.js";
import { isFile, within } from "./utils.js";

export async function identifyEmulator(hdc: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (!hdc) return;
  const options = { cwd, env, timeoutSeconds: 15 };
  const list = await runCommand([hdc, "list", "targets"], options);
  const target = list.output.trim();
  if (list.code !== 0 || list.error || list.timedOut || list.cancelled ||
      !/^127\.0\.0\.1:\d{1,5}$/.test(target)) return;
  const product = await runCommand(
    [hdc, "-t", target, "shell", "param", "get", "const.product.name"], options,
  );
  if (product.code === 0 && !product.error && !product.timedOut && !product.cancelled &&
      product.output.trim() === "emulator") return target;
}

// The supported Hvigor version always passes -signed paths to its device queue.
// Keep the SDK and output files intact. Only adapt inputs to the instrument job.
const queueHash = "7c1414abd93dd68f64b4602565032c34eb211456ee643d11611a1bf759b3e071";
function verifyQueue(file: string) {
  if (!isFile(file) || createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== queueHash)
    throw Error("当前 Hvigor 设备测试接口未经验证，请使用签名模式");
}

export function unsignedTestEnvironment(
  hvigor: string, hdc: string, target: string, env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const queue = path.resolve(path.dirname(fs.realpathSync(hvigor)), "..",
    "hvigor-ohos-plugin/src/tasks/device-coverage-queue-center.js");
  verifyQueue(queue);
  const preload = new URL(import.meta.url);
  preload.searchParams.set("queue", fs.realpathSync(queue));
  preload.searchParams.set("hdc", hdc);
  preload.searchParams.set("target", target);
  return { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, "--import=" + preload.href].filter(Boolean).join(" ") };
}

export function unsignedArtifact(file: string, root: string): string {
  const unsigned = file.replace(/-signed\.(hap|hsp)$/, "-unsigned.$1");
  if ((unsigned === file && !file.endsWith(".har")) ||
      !isFile(unsigned) || !within(fs.realpathSync(unsigned), fs.realpathSync(root)))
    throw Error("验证副本中缺少对应的未签名 HAP/HSP");
  return unsigned;
}

interface DeviceInputs {
  projectPath: string;
  targetHapPath: string;
  testHapPath: string;
  dependenciesPaths: string[];
}

// Loaded only by --import in the instrument process, after explicit opt-in.
const args = new URL(import.meta.url).searchParams;
const queueFile = args.get("queue");
if (queueFile && process.env.ARKTS_EMULATOR_UNSIGNED === "1") {
  const extensions = createRequire(import.meta.url).extensions;
  const load = extensions[".js"]!;
  extensions[".js"] = (mod, file) => {
    if (file !== queueFile) return load(mod, file);
    verifyQueue(file);
    load(mod, file);
    const queue = mod.exports.deviceCoverageQueueCenter;
    const execute = queue.executeProxy.bind(queue);
    queue.executeProxy = async (input: DeviceInputs, kind?: string) => {
      if (kind === "generateUnitTestResult") return execute(input, kind);
      try {
        const target = await identifyEmulator(args.get("hdc")!, process.cwd(), process.env);
        if (!target || target !== args.get("target")) throw Error("安装前模拟器已断开或发生变化");
        if (fs.realpathSync(input.projectPath) !== fs.realpathSync(process.cwd()))
          throw Error("设备测试工程与验证副本不一致");
        const select = (p: string) => unsignedArtifact(p, input.projectPath);
        input = { ...input, targetHapPath: select(input.targetHapPath),
          testHapPath: select(input.testHapPath), dependenciesPaths: input.dependenciesPaths.map(select) };
      } catch (error) {
        console.error("EMULATOR_GATE_BLOCKED", String(error));
        throw error;
      }
      console.log("EMULATOR_UNSIGNED_OUTPUTS");
      return execute(input, kind);
    };
  };
}
