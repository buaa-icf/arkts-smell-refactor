import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { lineAt, mask } from "./analysis/source.js";
import type { Json } from "./models.js";
import { hash, isFile, isTest, readJson5, readText, relative, walk, within } from "./utils.js";

type Side = "baseline" | "current" | "dependency";
type Reference = { side: Side; file: string; line: number; key: string | null };
type Candidate = {
  file: string; side: "baseline" | "current" | "unchanged";
  qualifier: string; entry?: Json; bytes?: number; sha256?: string;
};

// Match a complete first argument only. Never use a resource name as a filesystem path.
function* references(root: string, file: string, side: Side): Generator<Reference> {
  const absolute = path.resolve(root, file);
  if (!within(absolute, root) || isTest(file) || !isFile(absolute) ||
      !within(fs.realpathSync(absolute), fs.realpathSync(root))) return;
  const text = readText(absolute);
  if (!text.includes("$r")) return;
  const clean = mask(text, false);
  for (const call of mask(text).matchAll(/(?<![\w$])\$(r|rawfile)\s*\(/g)) {
    const arg = /^\s*("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')\s*[,)]/.exec(clean.slice(call.index + call[0].length));
    let key = null;
    if (arg) {
      try {
        const literal = JSON5.parse(arg[1]);
        key = call[1] === "rawfile" ? "rawfile:" + literal : literal;
      } catch { /* A non-decodable expression is unresolved. */ }
    }
    yield { side, file, line: lineAt(text, call.index), key };
  }
}

/** Candidate evidence, never a simulated resource linker. Keep all module and locale variants. */
export function collectReviewResources(
  taskDir: string, source: string, changes: string[], resources: string[], dependencies: string[],
): Json {
  const baseline = path.join(taskDir, "baseline-production"), current = path.join(taskDir, "current-production");
  const refs: Reference[] = [], incomplete: string[] = [], keys = new Set<string>();
  const index = new Map<string, Candidate[]>(), changed = new Set(resources);
  for (const [root, files, side] of [
    [baseline, changes, "baseline"], [current, changes, "current"],
    [path.join(taskDir, "review-context-production"), dependencies, "dependency"],
  ] as const) {
    for (const file of files) {
      for (const ref of references(root, file, side)) {
        if (refs.length >= 2000) break;
        refs.push(ref);
        if (ref.key) keys.add(ref.key);
      }
      if (refs.length >= 2000) break;
    }
  }
  if (refs.length >= 2000) incomplete.push("reference-limit");
  const add = (key: string, candidate: Candidate) => {
    const list = index.get(key) ?? [];
    list.push(candidate);
    index.set(key, list);
  };
  const scan = (file: string, absolute: string, side: Candidate["side"]) => {
    if (isTest(file)) return;
    const match = /^(?:AppScope|(?:.*\/)?src\/main)\/resources\/([^/]+)\/(.+)$/.exec(file);
    if (!match) return;
    const [, qualifier, item] = match, info = { file, side, qualifier };
    if (qualifier === "rawfile") return add("rawfile:" + item, info);
    const [kind, name] = item.split("/");
    if (!name || item !== kind + "/" + name) return;
    if (kind !== "element") {
      add("app." + kind + "." + path.parse(name).name, info);
      return;
    }
    if (!/\.json5?$/i.test(name)) return;
    try {
      if (fs.statSync(absolute).size > 2_000_000) throw new Error();
      for (const [type, entries] of Object.entries(readJson5(absolute))) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries)
          if (typeof entry?.name === "string") add("app." + type + "." + entry.name, { ...info, entry });
      }
    } catch { incomplete.push(file); }
  };
  if ([...keys].some(key => key.startsWith("app.") || key.startsWith("rawfile:"))) {
    for (const absolute of walk(source)) {
      const file = relative(absolute, source);
      if (!changed.has(file)) scan(file, absolute, "unchanged");
    }
    // Edited resources may be added or removed. Never infer the old value from the new file.
    for (const [root, side] of [[baseline, "baseline"], [current, "current"]] as const)
      for (const absolute of walk(root)) {
        const file = relative(absolute, root);
        if (changed.has(file)) scan(file, absolute, side);
      }
  }
  const definitions: Json[] = [], unresolved: string[] = [], system: string[] = [];
  let remaining = 1_000_000;
  // Iterating the set also visits newly discovered aliases, once per key even on cycles.
  for (const key of keys) {
    if (key.startsWith("sys.")) { system.push(key); continue; }
    const candidates = index.get(key) ?? [];
    if (!candidates.length) unresolved.push(key);
    for (const candidate of candidates) {
      const { entry, side, file } = candidate;
      if (entry) {
        const encoded = JSON.stringify(entry);
        remaining -= encoded.length;
        if (remaining < 0) { incomplete.push("entry-size-limit"); break; }
        for (const alias of encoded.matchAll(/"\$([\w-]+):([\w.-]+)"/g))
          keys.add("app." + alias[1] + "." + alias[2]);
      } else {
        const absolute = path.join(side === "baseline" ? baseline : side === "current" ? current : source, file);
        try {
          candidate.bytes = fs.statSync(absolute).size;
          if (candidate.bytes <= 16_000_000) candidate.sha256 = hash(absolute);
          else incomplete.push(file);
        } catch { incomplete.push(file); }
      }
      definitions.push({ key, ...candidate });
      if (definitions.length >= 2000) { incomplete.push("definition-limit"); break; }
    }
    if (remaining < 0 || definitions.length >= 2000) break;
  }
  return { references: refs, definitions, system, unresolved, incomplete };
}
