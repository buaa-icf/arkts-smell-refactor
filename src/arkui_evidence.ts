import fs from "node:fs";
import path from "node:path";
import { isFile, readText, within } from "./utils.js";
import { arkUiExpression, delegatedUiSelectors, dialogFacts, directUiSelectors, moduleResourceFacts, type ArkUiSources } from "./analysis/arkui_behavior.js";
import { collectReactiveEvidence } from "./reactive_evidence.js";

interface Site { filePath: string; line: number; text: string }
interface UiIssue {
  category: string;
  severity: "blocking" | "warning";
  filePath: string;
  line: number;
  reason: string;
  requiredFix: string;
  before: Site;
  after: Site;
}

const directNodes = new Set(["Button", "Row", "Column", "Stack", "Text", "Image", "ImageSpan",
  "TextInput", "TextArea", "Checkbox", "Toggle", "Radio", "Flex", "List", "Grid"]);
const textLimit = 500;
const scope = "基于冻结源码的 ArkUI 词法对照，未解析动态调用、任意 Builder 委托或运行时资源。只有具有直接对应证据的变化会阻断，其他线索交给独立评审。";

function site(filePath: string, line: number, text: string): Site {
  return { filePath, line, text: text.slice(0, textLimit) };
}

function issue(category: string, severity: UiIssue["severity"], before: Site, after: Site,
  reason: string, requiredFix: string): UiIssue {
  return { category, severity, filePath: after.filePath, line: after.line, reason, requiredFix, before, after };
}

function uniqueBy<T>(values: T[], key: (value: T) => string): Map<string, T> {
  const result = new Map<string, T>(), seen = new Set<string>();
  for (const item of values) {
    const id = key(item);
    if (seen.has(id)) result.delete(id);
    else result.set(id, item);
    seen.add(id);
  }
  return result;
}

const optionsSlot = (item: { field: string; owner: string }) => JSON.stringify([item.owner, item.field]);
const selectorText = (item: ReturnType<typeof directUiSelectors>[number]) =>
  `${item.node}.id(${JSON.stringify(item.id)})${item.click ? ".onClick(" + item.click + ")" : ""}` +
  (item.clickContainer ? `（外层点击节点 ${item.clickContainer}）` : "");

export function compareArkUiBehavior(before: ArkUiSources, after: ArkUiSources, changedFiles: string[]): UiIssue[] {
  const issues: UiIssue[] = [];
  for (const file of changedFiles) {
    const original = before.get(file), current = after.get(file);
    if (original === undefined || current === undefined || original === current || !file.endsWith(".ets")) continue;
    const selectors = uniqueBy([
      ...directUiSelectors(current).map(item => ({ ...item, siteFile: file, callLine: undefined })),
      ...delegatedUiSelectors({ file, source: current }, after),
    ], item => item.id);
    for (const [id, old] of uniqueBy(directUiSelectors(original), item => item.id)) {
      const next = selectors.get(id);
      if (!next) continue; // The selector may be supplied to an extracted Builder.
      const originalSite = site(file, old.line, selectorText(old)), currentSite = site(next.siteFile, next.line, selectorText(next));
      const callSite = next.callLine ? `调用点 ${file}:L${next.callLine}。` : "";
      if (old.node !== next.node && directNodes.has(old.node) && directNodes.has(next.node)) {
        issues.push(issue("UI_ID_NODE_CHANGED", old.literal && next.literal ? "blocking" : "warning", originalSite, currentSite,
          `同一 UI ID 的 ArkUI 挂载节点由 ${old.node} 改成 ${next.node}，原节点类型和交互语义可能丢失。${callSite}`,
          "让该实例的 ID 继续挂在原类型节点上，保留原修饰符和点击范围。只抽取内层公共实现。"));
      } else if (Boolean(old.click) !== Boolean(next.click) || old.clickContainer !== next.clickContainer) {
        issues.push(issue("UI_CLICK_ATTACHMENT_CHANGED", "warning", originalSite, currentSite,
          "固定 UI ID 附近的直接点击修饰符或可见的外层点击节点发生变化，抽取后需核对实际事件绑定。" + callSite,
          "核对原节点及外层容器触发事件的范围、守卫条件和回调，保留逐实例绑定。"));
      }
    }
    const currentDialogs = uniqueBy(dialogFacts({ file, source: current }, after), optionsSlot);
    for (const [slot, old] of uniqueBy(dialogFacts({ file, source: original }, before), optionsSlot)) {
      const next = currentDialogs.get(slot);
      if (!old.wrapper || !old.builder || !next || next.wrapper === old.wrapper) continue;
      const sameUnwrappedCallback = old.callback && next.bareCallback &&
        arkUiExpression(old.callback) === arkUiExpression(next.bareCallback);
      const originalSite = site(file, old.line, old.builder.text);
      const currentSite = next.builder
        ? site(next.builder.ref.file, next.builder.line, next.builder.text)
        : site(file, next.line, `new CustomDialogController(...)（${next.field}）`);
      issues.push(issue("DIALOG_BUILDER_WRAPPER_CHANGED", sameUnwrappedCallback ? "blocking" : "warning", originalSite, currentSite,
        sameUnwrappedCallback
          ? `${old.field} 的同一内容回调被直接传给 builder，原来的 ${old.wrapper} 包装组件已移除。`
          : `${old.field} 的新 builder 未能直接追踪到原 ${old.wrapper} 包装，需要核对渲染结构。`,
        `保留原 ${old.wrapper} 对内容回调的包装和原宿主绑定。共享其他构造参数时逐项保留配置差异。`));
    }
  }

  const moduleOf = (file: string) => file.includes("/src/main/") ? file.split("/src/main/", 1)[0] : undefined;
  const resources = (sources: ArkUiSources) => changedFiles.flatMap(file => {
    const mod = moduleOf(file);
    return mod === undefined ? [] : moduleResourceFacts(sources.get(file) ?? "")
      .map(fact => ({ ...fact, mod, file }));
  });
  const oldResources = resources(before), newResources = resources(after);
  for (const [key, old] of uniqueBy(oldResources, entry => JSON.stringify([entry.mod, entry.key]))) {
    if (newResources.some(entry => JSON.stringify([entry.mod, entry.key]) === key)) continue;
    const target = newResources.find(entry => entry.key === old.key && entry.mod !== old.mod);
    if (!target) continue;
    issues.push(issue("MODULE_RESOURCE_LOOKUP_MOVED", "warning", site(old.file, old.line, old.key),
      site(target.file, target.line, target.key), "模块资源调用移到了不同模块，需核对原模块的资源解析上下文。",
      "在原模块解析 app 资源或 rawfile，再将解析结果或保持原宿主的回调传入共享实现。"));
  }
  return issues;
}

function snapshotSource(taskDir: string, directory: string, file: string): string | undefined {
  const root = path.resolve(taskDir, directory), target = path.resolve(root, file);
  if (!/\.(ets|ts)$/i.test(file) || !within(target, root) || !isFile(target) ||
      !within(fs.realpathSync(target), fs.realpathSync(root))) return;
  return readText(target);
}

export const arkUiEvidenceFile = "arkui-behavior.json";
export function collectArkUiEvidence(taskDir: string, changes: string[], dependencies: string[]) {
  const before = new Map<string, string>(), after = new Map<string, string>();
  const files = [...new Set(changes.map(file => file.replaceAll("\\", "/")))];
  for (const file of files) {
    const original = snapshotSource(taskDir, "baseline-production", file);
    const current = snapshotSource(taskDir, "current-production", file);
    if (original !== undefined) before.set(file, original);
    if (current !== undefined) after.set(file, current);
  }
  for (const file of dependencies) {
    const current = snapshotSource(taskDir, "review-context-production", file);
    if (current !== undefined && !after.has(file)) after.set(file, current);
  }
  const issues = compareArkUiBehavior(before, after, files);
  const blockingCount = issues.filter(item => item.severity === "blocking").length;
  const state = collectReactiveEvidence(taskDir, files);
  return { scope, checkedFiles: files.filter(file => before.has(file) && after.has(file)),
    blockingCount, issues: [...issues.filter(item => item.severity === "blocking"), ...issues.filter(item => item.severity === "warning")].slice(0, 20),
    omitted: Math.max(0, issues.length - 20), reactiveStateWarnings: state.issues };
}
