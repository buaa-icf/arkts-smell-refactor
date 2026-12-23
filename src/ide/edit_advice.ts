import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { instanceEntries } from "../analysis/clone_cross_host.js";
import { shortLiterals } from "../analysis/short_literals.js";
import { mask } from "../analysis/source.js";
import { isTest, readJson, readText, writeJson } from "../utils.js";
import { diffLines } from "diff";
import { safePath, snapshot } from "./common.js";

// Lexical review aids only. They never approve a candidate or consume a submission.
export function surface(source: string) {
  const code = mask(source);
  return {
    methods: instanceEntries(source),
    restricted: [...code.matchAll(/\bObject\s*\.\s*assign\s*\(|\bJSON\s*\.\s*parse\s*\(\s*JSON\s*\.\s*stringify\s*\(|\.\s*attributeModifier\s*\(/g)]
      .map(m => m[0].replace(/\s/g, "")),
    literals: shortLiterals(source).map(l => l.escapedValue),
    wildcards: [...code.matchAll(/\bexport\s*\*\s*from\b/g)].length,
    components: [...code.matchAll(/@Component(?:V2)?\b[^{};]*?\bstruct\s+(\w+)/g)].map(m => m[1]),
    types: [...code.matchAll(/\b(?:any|unknown|Object)\b(?!\s*\.)|:\s*new\s*\(/g)].length,
    untyped: [...code.matchAll(/\b(?:let|const|var)\s+\w+\s*=\s*\{/g)].length,
    params: [...code.matchAll(/^(?!.*@Require).*@Param\s+(?:public\s+)?\w+\s*:[^=\n]+$/gm)].length,
    kits: [...mask(source, false).matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*["'](@(?:kit|ohos)\.[\w.]+)["']/g)]
      .flatMap(m => m[1].split(",").map(n => n.trim().split(/\s+as\s+/)[0]).filter(Boolean).map(n => m[2] + "/" + n)),
  };
}
type Surface = ReturnType<typeof surface>;
type Sources = Record<string, Surface>;

export function callerHints(before: Sources, sources: Iterable<string>): string[] {
  const entries = Object.values(before).flatMap(s => s.methods);
  const calls = new Set<string>();
  if (!entries.length) return [];
  for (const source of sources) {
    if (!entries.some(e => source.includes(e.owner))) continue;
    const code = mask(source);
    const words = new Set(code.match(/[A-Za-z_$][\w$]*/g));
    const used = new Set([...code.matchAll(/\.\s*([\w$]+)\s*(?:\?\.)?\s*\(/g)].map(m => m[1]));
    for (const e of entries) if (words.has(e.owner) && used.has(e.name))
      calls.add(e.owner + "." + e.signature);
  }
  return [...calls].slice(0, 24);
}

export function editWarnings(before: Sources, after: Sources): string[] {
  const notes: string[] = [];
  const right = Object.values(after);
  const values = new Set(right.flatMap(s => s.literals));
  const kits = new Set(Object.values(before).flatMap(s => s.kits));
  const empty = surface("");
  for (const [file, next] of Object.entries(after)) {
    const prev = before[file] ?? empty;
    const add = (note: string) => notes.push(path.basename(file) + " " + note);
    for (const m of prev.methods) {
      if (!next.methods.some(n => n.owner === m.owner && n.name === m.name))
        add(m.owner + "." + m.name + " 原实例入口消失，核对继承、可见性和原调用者，必要时保留转发方法");
    }
    for (const value of new Set(prev.literals)) if (!values.has(value))
      add("原文缺失 " + value + "，按原调用点逐码位保留，不合并不同文案");
    for (const key of new Set(next.restricted)) {
      if (next.restricted.filter(x => x === key).length <= prev.restricted.filter(x => x === key).length) continue;
      if (key.startsWith("Object")) add("Object.assign 可能违反 ArkTS 标准库限制，按具名字段及原顺序赋值");
      else if (key.startsWith("JSON")) add("JSON 序列化往返用于克隆会丢失类型与对象身份，保留原对象并显式更新");
      else add("新增 attributeModifier，核对节点生命周期及框架支持。已有 @Extend 优先沿用相同的样式链机制");
    }
    if (next.wildcards > prev.wildcards) add("新增 export *，改为显式具名导出");
    for (const c of next.components.filter(n => !prev.components.includes(n)))
      add(c + " 是新增组件，若无独立状态或生命周期请用 @Builder，核对事件实时取值");
    if (next.types > prev.types) add("新增宽泛类型或构造签名，优先使用明确类型和具名工厂回调");
    if (next.untyped > prev.untyped) add("新增对象字面量缺少显式类型，使用已声明的类或接口");
    if (next.params > prev.params) add("核对无默认值 @Param 的 @Require 约束");
    for (const k of next.kits) if (!kits.has(k))
      add("原文件未见 " + k + "，核实真实导出，不能猜测 SDK 类型。优先保留原调用处的上下文类型");
  }
  return [...new Set(notes)].slice(0, 24);
}

export function changedLineWarnings(file: string, before: string, after: string): string[] {
  const notes: string[] = [];
  let line = 1;
  for (const part of diffLines(before.replaceAll("\r\n", "\n"), after.replaceAll("\r\n", "\n"))) {
    if (part.removed) continue;
    if (part.added) {
      for (const [offset, value] of part.value.split("\n").entries()) {
        if (value.length > 120 && !/^\s*(?:\/\/|import\b)/.test(value))
          notes.push(file + ":" + (line + offset) + " 新增行长 " + value.length + "，建议按语法边界换行，核对项目 max-len");
        if (notes.length >= 5) return notes;
      }
    }
    line += part.count;
  }
  return notes;
}

// Only compare evidence from the frozen baseline and the verified overlay.
// Never depend on a child agent invoking the optional interactive command.
export function inspectSubmission(baseline: string, incoming: string, changed: string[]) {
  const before: Sources = {}, after: Sources = {}, lines: string[] = [], files: string[] = [];
  for (const name of changed) {
    if (!/\.(ets|ts)$/i.test(name) || isTest(name)) continue;
    const original = safePath(baseline, path.join(baseline, name));
    const left = existsSync(original) ? readText(original) : "";
    const right = readText(safePath(incoming, path.join(incoming, name)));
    files.push(name);
    before[name] = surface(left);
    after[name] = surface(right);
    lines.push(...changedLineWarnings(name, left, right));
  }
  return { files, warnings: [...lines, ...editWarnings(before, after)] };
}

export function prepareAdvice(run: string, stage: string, files: string[], hosts: string[]): string {
  const before: Sources = {};
  for (const name of hosts) {
    if (!files.includes(name) || isTest(name)) continue;
    before[name] = surface(readText(safePath(stage, path.join(stage, name))));
  }
  function* sources() {
    for (const name of files) if (/\.(ets|ts)$/i.test(name) && !hosts.includes(name))
      yield readText(safePath(stage, path.join(stage, name)));
  }
  const calls = callerHints(before, sources());
  writeJson(path.join(run, "prompts", "source-profile.json"), before);
  return calls.length ? "其他源文件或测试中出现同名调用，逐项保留原实例签名及行为（词法线索，含克隆窗口之外的方法）\n" +
    calls.join("\n") + "\n" : "";
}

export function adviceCommand(run: string): string {
  return '平台提交时自动检查新增行、类型、导出和字面量。控制新增行长度，按语法边界换行。编辑中如需提前查看风险可运行只读命令。\nnode "' +
    fileURLToPath(import.meta.url) + '" "' + run + '"\n\n';
}

export function checkEdits(run: string): string[] {
  const root = safePath(run, path.join(run, "edit"));
  const baseline = readJson(safePath(run, path.join(run, "workspace.json"))).editBaseline;
  const before = readJson(safePath(run, path.join(run, "prompts/source-profile.json"))) as Sources;
  const after: Sources = {};
  const lines: string[] = [];
  const taskFile = safePath(run, path.join(run, "backend/task.json"));
  const project = existsSync(taskFile) ? safePath(path.dirname(run), readJson(taskFile).project_root) : undefined;
  for (const [name, digest] of Object.entries(snapshot(root))) {
    if (!/\.(ets|ts)$/i.test(name) || isTest(name)) continue;
    if (digest === baseline[name] && !Object.hasOwn(before, name)) continue;
    const current = readText(safePath(root, path.join(root, name)));
    if (digest !== baseline[name] && project) {
      const prior = baseline[name] ? readText(safePath(project, path.join(project, name))) : "";
      lines.push(...changedLineWarnings(name, prior, current));
      if (baseline[name] && !Object.hasOwn(before, name)) before[name] = surface(prior);
    }
    after[name] = surface(current);
  }
  return [...lines, ...editWarnings(before, after)];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(checkEdits(path.resolve(process.argv[2])).join("\n") || "源码自查无新增提示，仍需完整验收");
