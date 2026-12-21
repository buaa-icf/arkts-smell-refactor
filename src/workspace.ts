import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createPatch, diffLines } from "diff";
import { preserveSourceFormat } from "./source_format.js";
import { collectReviewResources } from "./review_resources.js";
import { disableUnusedSigning } from "./signing.js";
import type { Json } from "./models.js";
import {
  copyFile,
  copyTree,
  hash,
  IGNORED,
  isFile,
  isTest,
  readJson,
  readJson5,
  readText,
  relative,
  removeGenerated,
  stamp,
  unique,
  walk,
  within,
  writeJson,
  writeText,
  parents,
} from "./utils.js";
const GENERATED = new Set(["buildprofile.ets", "oh-package-lock.json5"]);
const DISPOSABLE = new Set([
  "local.properties",
  "hvigorw",
  "hvigorw.bat",
  "hvigorw.js",
  "package-lock.json",
  "pnpm-lock.yaml",
]);
// DevEco splits long tool responses under the workspace root. Only new files
// here are disposable; existing project files still participate in the diff.
export function isDevEcoToolOutput(relativePath: string): boolean {
  return relativePath === ".deveco/.gitignore" ||
    relativePath.startsWith(".deveco/tool-output/");
}
export function productionKind(p: string): "source" | "resource" | null {
  const s = "/" + p.replaceAll("\\", "/").toLowerCase();
  if (isTest(p)) return null;
  if (s.includes("/src/main/resources/")) return "resource";
  if (/\.(ets|ts)$/.test(s) && s.includes("/src/main/")) return "source";
  if (
    path.basename(p).toLowerCase() === "index.ets" &&
    p.split(/[\\/]/).length >= 2
  )
    return "source";
  return null;
}
const editBaselinePath = (mirror: string) =>
  path.join(path.dirname(mirror), `agent-baseline-${path.basename(mirror)}.json`);

export function freshCopy(
  source: string,
  dest: string,
  excludeTests: boolean,
): void {
  if (
    !within(dest, path.dirname(dest)) ||
    path.resolve(source) === path.resolve(dest) ||
    within(source, dest) ||
    within(dest, source)
  )
    throw new Error("非法的隔离工作区路径");
  if (fs.existsSync(dest)) {
    try {
      removeGenerated(dest, path.dirname(dest));
    } catch {
      fs.renameSync(dest, dest + ".stale-" + stamp());
    }
  }
  copyTree(source, dest, excludeTests);
  if (excludeTests) {
    // Internal checks compile without installing. Freeze the sanitized copy
    // so subsequent agent edits to the profile are still rejected.
    const profile = path.join(dest, "build-profile.json5");
    if (isFile(profile)) {
      const config = readJson5(profile);
      if (disableUnusedSigning(config).length) writeJson(profile, config);
    }
    // Freeze the bytes handed to the agent, outside its editable tree.
    const files = Object.fromEntries(
      [...walk(dest)].map(file => [relative(file, dest), hash(file)]),
    );
    writeJson(editBaselinePath(dest), { source: path.resolve(source), files });
  }
}
export function refreshValidationCopy(source: string, workspace: string, taskDir: string): void {
  // An overlay would leave a withdrawn helper in the cached build/test tree.
  const manifest = path.join(taskDir, "refactor-changes.json");
  const withdrawn: string[] = isFile(manifest) ? readJson(manifest).withdrawnProductionFiles ?? [] : [];
  if (!fs.existsSync(workspace) || withdrawn.some(r => isFile(path.join(workspace, r))))
    freshCopy(source, workspace, false);
  else copyTree(source, workspace, false);
}
export function changedCurrentLines(
  baseline: string,
  current: string,
): Set<number> {
  const after = readText(current);
  if (!isFile(baseline))
    return new Set(
      after
        .trimEnd()
        .split("\n")
        .map((_, i) => i + 1),
    );
  const result = new Set<number>();
  let line = 1;
  for (const part of diffLines(
    readText(baseline).replaceAll("\r\n", "\n"),
    after.replaceAll("\r\n", "\n"),
  )) {
    if (part.removed) continue;
    const count =
      part.count ??
      part.value.split("\n").length - (part.value.endsWith("\n") ? 1 : 0);
    if (part.added) for (let i = 0; i < count; i++) result.add(line + i);
    line += count;
  }
  return result;
}
export function firstSource(base: string): string | null {
  return (
    [
      base,
      base + ".ets",
      base + ".ts",
      path.join(base, "Index.ets"),
      path.join(base, "Index.ts"),
      path.join(base, "index.ets"),
    ].find(isFile) ?? null
  );
}
export function resolveDependency(
  current: string,
  specifier: string,
  root: string,
): string | null {
  let result: string | null = null;
  if (specifier.startsWith("."))
    result = firstSource(path.resolve(path.dirname(current), specifier));
  else {
    const pkg = parents(path.dirname(current), root)
      .filter((p) => within(p, root))
      .map((p) => path.join(p, "oh-package.json5"))
      .find(isFile);
    if (!pkg) return null;
    const data = readJson5(pkg),
      aliases = { ...data.dependencies, ...data.devDependencies },
      alias = Object.keys(aliases)
        .sort((a, b) => b.length - a.length)
        .find(
          (k) =>
            (specifier === k || specifier.startsWith(k + "/")) &&
            typeof aliases[k] === "string" &&
            aliases[k].startsWith("file:"),
        );
    if (!alias) return null;
    const pkgRoot = path.resolve(path.dirname(pkg), aliases[alias].slice(5));
    if (!within(pkgRoot, root)) return null;
    const subpath = specifier.slice(alias.length).replace(/^\//, ""),
      meta = path.join(pkgRoot, "oh-package.json5");
    result = firstSource(
      path.resolve(
        pkgRoot,
        subpath ||
          (isFile(meta) ? (readJson5(meta).main ?? "Index.ets") : "Index.ets"),
      ),
    );
  }
  return result && within(result, root) && !isTest(result) ? result : null;
}
export function prepareReviewMaterials(
  taskDir: string,
  source: string,
  changes: string[],
  resources: string[] = [],
): void {
  const current = path.join(taskDir, "current-production"),
    context = path.join(taskDir, "review-context-production");
  for (const dir of [current, context])
    if (fs.existsSync(dir)) removeGenerated(dir, taskDir);
  const patches: string[] = [],
    files: string[] = [];
  for (const r of changes) {
    const before = path.join(taskDir, "baseline-production", r),
      after = path.join(source, r);
    if (!within(after, source)) throw new Error("评审文件越界");
    if (isFile(after)) {
      copyFile(after, path.join(current, r));
      files.push(after);
    }
    patches.push(
      createPatch(
        r,
        isFile(before) ? readText(before) : "",
        isFile(after) ? readText(after) : "",
        "baseline",
        "current",
      ),
    );
  }
  writeText(path.join(taskDir, "review-diff.patch"), patches.join("\n"));
  for (const r of resources) {
    const file = path.join(source, r);
    if (!within(file, source)) throw new Error("评审资源越界");
    if (isFile(file)) copyFile(file, path.join(current, r));
  }
  const processed = new Set<string>(),
    changed = new Set(files.map((p) => path.resolve(p))),
    queue = [...files],
    copied: string[] = [];
  while (queue.length) {
    const file = queue.shift()!;
    if (processed.has(file) || !isFile(file)) continue;
    processed.add(file);
    const text = readText(file);
    for (const m of text.matchAll(
      /^\s*(?:import|export)\s+(.+?)\s+from\s+['"]([^'"]+)['"]/gm,
    )) {
      const dep = resolveDependency(file, m[2], source);
      if (!dep) continue;
      queue.push(dep);
      if (!changed.has(dep)) {
        const r = relative(dep, source);
        copyFile(dep, path.join(context, r));
        copied.push(r);
      }
    }
  }
  const productionDependencies = unique(copied);
  writeJson(path.join(taskDir, "review-resources.json"),
    collectReviewResources(taskDir, source, changes, resources, productionDependencies));
  writeJson(path.join(taskDir, "review-context.json"), {
    productionDependencies, resourceEvidence: "review-resources.json",
  });
}
// Compare against the frozen copy, never infer ownership from the live tree.
// Reject links, including a parent replaced by a junction since checkout.
function matchesSnapshot(root: string, r: string, expected: string | undefined): boolean {
  let p = root;
  const parts = r.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[\\:]/.test(part))) return false;
  for (const [index, part] of parts.entries()) {
    p = path.join(p, part);
    const stat = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!stat) return expected === undefined;
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) return false;
  }
  return expected !== undefined && isFile(p) && hash(p) === expected;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Recheck after staging the new bytes. New paths must never replace a file
// created by another writer, and existing files must not be truncated in place.
function replaceIfUnchanged(root: string, r: string, expected: string | undefined, bytes: Buffer | null): boolean {
  const target = path.join(root, r);
  if (!matchesSnapshot(root, r, expected)) return false;
  if (bytes === null) {
    fs.unlinkSync(target);
  } else if (expected === undefined) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { fs.writeFileSync(target, bytes, { flag: "wx" }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  } else {
    const temp = path.join(path.dirname(target), ".arkts-" + stamp() + ".tmp");
    try {
      fs.writeFileSync(temp, bytes, { flag: "wx", mode: fs.statSync(target).mode });
      if (!matchesSnapshot(root, r, expected)) return false;
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return true;
}

export function syncProductionChanges(
  mirror: string,
  source: string,
  output: (text: string) => void = console.log,
  error: (text: string) => void = console.error,
  editBaseline?: Record<string, string>,
): number {
  const baselineFile = editBaseline ? undefined : editBaselinePath(mirror);
  const mirrorHashes = new Map<string, string>();
  if (baselineFile) {
    const saved = isFile(baselineFile) ? readJson(baselineFile) : null;
    if (saved?.source !== path.resolve(source) || !saved.files)
      throw new Error("缺少与当前工程匹配的编辑基线，拒绝回写");
    editBaseline = saved.files as Record<string, string>;
    for (const [r, value] of Object.entries<string>(saved.mirrorHashes ?? {}))
      mirrorHashes.set(r, value);
  }
  const start = new Map(Object.entries(editBaseline!));
  const taskDir = path.dirname(mirror),
    manifest = path.join(taskDir, "refactor-changes.json"),
    previous: Json = isFile(manifest) ? readJson(manifest) : {},
    newFiles = new Set<string>(previous.newProductionFiles ?? []),
    synced = new Map<string, string>(Object.entries(previous.syncedProductionHashes ?? {})),
    withdrawn = new Set<string>(previous.withdrawnProductionFiles ?? []),
    removed = new Set<string>(),
    forbidden: string[] = [],
    discarded: string[] = [],
    allowed: { from: string; to: string; relative: string; kind: string }[] =
      [];
  for (const file of walk(mirror)) {
    const r = relative(file, mirror),
      name = path.basename(file).toLowerCase(),
      to = path.resolve(source, r);
    if (!within(to, source) || !within(file, mirror))
      throw new Error("变更文件越界");
    if (GENERATED.has(name) || (start.has(r) && hash(file) === (mirrorHashes.get(r) ?? start.get(r))))
      continue;
    if (DISPOSABLE.has(name) || (isDevEcoToolOutput(r) && !start.has(r))) {
      discarded.push(r);
      continue;
    }
    const kind = productionKind(r);
    if (!kind) forbidden.push(r);
    else allowed.push({ from: file, to, relative: r, kind });
  }
  for (const r of start.keys()) {
    const name = path.basename(r).toLowerCase();
    if (isTest(r) || GENERATED.has(name) || DISPOSABLE.has(name) || isFile(path.join(mirror, r))) continue;
    if (previous.sourceRoot === path.resolve(source) && newFiles.has(r) && synced.has(r) && productionKind(r) &&
        !fs.existsSync(path.join(taskDir, "baseline-production", r)) &&
        !fs.existsSync(path.join(mirror, r))) {
      removed.add(r);
    } else forbidden.push(r + " (deleted)");
  }
  // Plan the entire batch before writing anything. A previous round's outputs
  // must also still match what this task wrote, even across a fresh repair copy.
  const checked = new Set([...synced.keys(), ...allowed.map(a => a.relative), ...removed]);
  const conflictingFiles = [...checked].filter(r =>
    (synced.has(r) && synced.get(r) !== start.get(r)) ||
    !matchesSnapshot(source, r, start.get(r)));
  const recordAttempt = () => writeJson(
    path.join(taskDir, `agent-change-attempt-${path.basename(mirror)}.json`), {
      candidateProductionFiles: allowed
        .filter((a) => a.kind === "source")
        .map((a) => a.relative),
      candidateProductionResources: allowed
        .filter((a) => a.kind === "resource")
        .map((a) => a.relative),
      discardedValidationFiles: discarded,
      candidateWithdrawals: [...removed],
      conflictingFiles,
      rejectedFiles: forbidden,
    },
  );
  recordAttempt();
  if (conflictingFiles.length) {
    error("工作区发生并发修改，已阻止整批回写：" + conflictingFiles.join(", "));
    return 6;
  }
  if (forbidden.length) {
    error(
      "Refactor Agent 尝试修改非生产代码或删除文件：" + forbidden.join(", "),
    );
    return 4;
  }
  if (!allowed.length && !removed.size) {
    error("Refactor Agent 未产生允许的生产代码修改");
    return 5;
  }
  const resources: Json[] = [];
  const edits = new Map<string, Buffer | null>();
  for (const a of allowed) {
    const existed = start.has(a.relative),
      baseline = path.join(taskDir, "baseline-production", a.relative);
    if (existed && !isFile(baseline) && !newFiles.has(a.relative))
      copyFile(a.to, baseline);
    if (!existed) newFiles.add(a.relative);
    withdrawn.delete(a.relative);
    const edited = fs.readFileSync(a.from);
    const payload = existed && a.kind === "source" ? preserveSourceFormat(fs.readFileSync(a.to), edited) : edited;
    edits.set(a.relative, payload);
    synced.set(a.relative, digest(payload));
    if (edited.equals(payload)) mirrorHashes.delete(a.relative);
    else mirrorHashes.set(a.relative, digest(edited));
    if (a.kind === "resource")
      resources.push({
        filePath: a.relative,
        size: payload.length,
        sha256: synced.get(a.relative),
        changeType: newFiles.has(a.relative) ? "added" : "modified",
      });
  }
  for (const r of removed) {
    edits.set(r, null);
    newFiles.delete(r);
    synced.delete(r);
    mirrorHashes.delete(r);
    withdrawn.add(r);
  }
  // If another editor saves partway through a batch, only roll back bytes
  // that still belong to this attempt. Never undo a subsequent user edit.
  const applied: { file: string; before: Buffer | null }[] = [];
  try {
    for (const [file, bytes] of edits) {
      const expected = start.get(file);
      if (!matchesSnapshot(source, file, expected)) {
        conflictingFiles.push(file);
        break;
      }
      const before = expected === undefined ? null : fs.readFileSync(path.join(source, file));
      if ((before && digest(before) !== expected) || !replaceIfUnchanged(source, file, expected, bytes)) {
        conflictingFiles.push(file);
        break;
      }
      applied.push({ file, before });
    }
  } finally {
    if (applied.length !== edits.size) {
      for (const { file, before } of applied.reverse()) {
        if (!replaceIfUnchanged(source, file, synced.get(file), before)) conflictingFiles.push(file);
      }
      recordAttempt();
    }
  }
  if (conflictingFiles.length) {
    error("回写期间文件发生变化，保留并发编辑：" + conflictingFiles.join(", "));
    return 6;
  }
  const combined = unique([
    ...(previous.changedProductionFiles ?? []),
    ...allowed.filter((a) => a.kind === "source").map((a) => a.relative),
  ]).filter(r => !removed.has(r));
  const combinedResources = unique([
    ...(previous.changedProductionResources ?? []),
    ...allowed.filter(a => a.kind === "resource").map(a => a.relative),
  ]).filter(r => !removed.has(r));
  writeJson(manifest, {
    sourceRoot: path.resolve(source),
    changedProductionFiles: combined,
    changedProductionResources: combinedResources,
    productionResourceManifest: [
      ...(previous.productionResourceManifest ?? []).filter(
        (r: Json) => !removed.has(r.filePath) && !resources.some((n) => n.filePath === r.filePath),
      ),
      ...resources,
    ],
    newProductionFiles: [...newFiles],
    syncedProductionHashes: Object.fromEntries(synced),
    withdrawnProductionFiles: [...withdrawn],
    discardedValidationFiles: discarded,
    rejectedFiles: [],
  });
  if (baselineFile) {
    // Advance only our committed paths. A reused mirror can differ from disk
    // when preserveSourceFormat restores the original BOM or line endings.
    for (const [r, bytes] of edits) {
      if (bytes === null) start.delete(r);
      else start.set(r, synced.get(r)!);
    }
    writeJson(baselineFile, {
      source: path.resolve(source), files: Object.fromEntries(start),
      mirrorHashes: Object.fromEntries(mirrorHashes),
    });
  }
  prepareReviewMaterials(taskDir, source, combined, combinedResources);
  if (removed.size) output("已撤销本任务新增文件：" + [...removed].join(", "));
  output(
    "已同步生产代码修改：" + allowed.map((a) => a.relative).join(", "),
  );
  return 0;
}
