import path from "node:path";
import type { Json, RefactorTask } from "../models.js";
import { mask, symbolRegion } from "./source.js";
import { isFile, readText, within } from "../utils.js";
import fs from "node:fs";

// Derive advice from the failed candidate, not stale coordinates in the dataset.
export function movedAccesses(task: RefactorTask, findings: Json[]): string[] {
  if (task.smell_type !== "feature-envy") return [];
  const rows: string[] = [];
  for (const hit of findings.slice(0, 4)) {
    const method = /(?:Method|Function) '([\w$.]+)' is (?:feature-envious toward|highly coupled to)/.exec(hit.message)?.[1];
    if (!method || typeof hit.filePath !== "string" || hit.rule !== task.rule) continue;
    const file = path.resolve(task.project_root, hit.filePath);
    if (!within(file, task.project_root) || !isFile(file) ||
        !within(fs.realpathSync(file), fs.realpathSync(task.project_root))) continue;
    const region = symbolRegion(readText(file), method, { line: hit.line });
    if (!region.located) continue;
    const receivers = new Map<string, Set<string>>();
    for (const m of mask(region.text).matchAll(/\b((?:this\??\.)?[\w$]+)\??\.([\w$]+)/g)) {
      const fields = receivers.get(m[1]) ?? new Set<string>();
      fields.add(m[2]);
      receivers.set(m[1], fields);
    }
    for (const [receiver, members] of [...receivers].sort((a,b) => b[1].size - a[1].size).slice(0, 3)) {
      if (members.size < 2) continue;
      rows.push(method + " 对 " + receiver + " 的集中访问 [" + [...members].slice(0, 16).join(", ") + "]");
    }
  }
  return rows;
}

export function cloneChecklist(evidence: Json): string[] {
  const contexts: Json[] = evidence.contexts ?? [];
  const files = new Set(contexts.map(c => c.filePath));
  if (files.size < 2) return [];
  const code = mask(contexts.map(c => c.source ?? "").join("\n"));
  const notes = ["跨文件实例共 " + contexts.length + " 处。逐对检查入口到共享实现之间仍重复的声明、初始化、分支及尾部处理。只改名或平移代码仍会命中克隆。"];
  if (/@(?:Builder|Component|State|Local)|\b(?:Button|Row|Column|Text)\s*\(/.test(code))
    notes.push("分别核对原组件节点类型、修饰符链、文案及回调。事件中的动态值保留点击时读取，不能提前捕获布尔快照。");
  if (/\b(?:class|constructor|static|getInstance)\b/.test(code))
    notes.push("逐项比对两个类的构造、单例和重置路径。共享流程时保留独立实例、实例类型与可见性，避免把同一流程复制到两个新包装类。");
  return notes;
}
