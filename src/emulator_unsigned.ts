import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { runCommand } from "./process.js";

const coverageSourceSha256 = "a947c57166a2a2e78758704368cb5918263a5bf0cbbb32a88b78c5fc7f1a8d44";

function verifiedCoverageSource(file: string): string {
  const code = fs.readFileSync(file, "utf8");
  if (createHash("sha256").update(code).digest("hex") !== coverageSourceSha256)
    throw new Error("本次 Hvigor 版本尚未验证无签名测试产物的路径选择，请使用签名模式");
  return code;
}

export async function identifyEmulator(hdc: string, cwd: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const options = { cwd, env, timeoutSeconds: 15 };
  const targets = await runCommand([hdc, "list", "targets"], options);
  const target = targets.code === 0 ? targets.output.trim() : "";
  if (!/^[\w.:-]+$/.test(target) || /^empty$/i.test(target)) return;
  const product = await runCommand([hdc, "-t", target, "shell", "param", "get", "const.product.name"], options);
  if (product.code === 0 && product.output.trim() === "emulator") return target;
}

export async function confirmedEmulator(hdc: string, cwd: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  return !!await identifyEmulator(hdc, cwd, env);
}

export function unsignedTestEnvironment(hvigor: string, hdc: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const coverage = fs.realpathSync(path.resolve(path.dirname(fs.realpathSync(hvigor)), "..",
    "hvigor-ohos-plugin/src/tasks/generate-device-coverage.js"));
  verifiedCoverageSource(coverage);
  return { ...env, ARKTS_UNSIGNED_HVIGOR_COVERAGE: coverage, ARKTS_UNSIGNED_HDC: hdc,
    NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${import.meta.url}`].filter(Boolean).join(" ") };
}

// This import is passed only to the verified simulator's Hvigor test command.
// Point its coverage task at the real unsigned artifacts without rewriting the
// SDK, renaming packages, or changing the test result and assertion paths.
const coverage = process.env.ARKTS_UNSIGNED_HVIGOR_COVERAGE;
if (coverage) {
  const loader = createRequire(import.meta.url).extensions;
  const original = loader[".js"]!;
  loader[".js"] = (module, file) => {
    if (file !== coverage) return original(module, file);
    let code = verifiedCoverageSource(file);
    for (const argument of ['this.targetName', '""']) {
      const signed = `getModuleTargetOutputFileName(${argument},!0,`;
      if (code.split(signed).length !== 3) throw new Error("Unexpected Hvigor coverage artifact lookup");
      code = code.replaceAll(signed, `getModuleTargetOutputFileName(${argument},!1,`);
    }
    (module as typeof module & { _compile(code: string, file: string): void })._compile(code, file);
    console.log(`EMULATOR_UNSIGNED_OUTPUTS SDK_SHA256=${coverageSourceSha256} pathSelections=4`);
  };
}
