import type { Json, RefactorTask } from "../models.js";
import { targetPath } from "../models.js";
import path from "node:path";
import { mask, matching, symbolRegion } from "./source.js";
import { escapeRe, readText } from "../utils.js";
import { resolveDependency } from "../workspace.js";

function typeImport(source: string, name: string): string | undefined {
  for (const entry of mask(source, false).matchAll(/\bimport\s+([^;]*?)\s+from\s*['"]([^'"]+)['"]/g)) {
    const names = entry[1].replace(/[{}]/g, "").split(",").map(s =>
      s.trim().replace(/^type\s+/, "").split(/\s+as\s+/).at(-1));
    if (names.includes(name)) return entry[2];
  }
  return undefined;
}

function fieldReceiverType(receiver: string, source: string, task: RefactorTask, types: Record<string, string>): string {
  const [first, ...tail] = receiver.replace(/^this\./, "").split(".");
  let type = types[first]?.match(/^[\w$]+(?:\s*\|\s*(?:undefined|null))*/)?.[0];
  let file = targetPath(task);
  for (const field of tail) {
    if (!type) return "待解析";
    const owner = type.split(/\s*\|/)[0];
    const specifier = typeImport(source, owner);
    if (specifier) {
      let dependency: string | null;
      try {
        dependency = resolveDependency(file, specifier, task.project_root);
      } catch {
        // A missing or malformed dependency manifest cannot establish type ownership.
        return "待解析";
      }
      if (!dependency) return "待解析";
      file = dependency;
      source = readText(file);
    }
    const code = mask(source);
    const declaration = new RegExp("\\b(?:class|struct|interface)\\s+" + escapeRe(owner) + "\\b[^{]*\\{").exec(code);
    if (!declaration) return "待解析";
    const start = declaration.index + declaration[0].length - 1;
    const body = code.slice(start + 1, matching(code, start));
    type = new RegExp("\\b" + escapeRe(field) + "\\s*:\\s*([\\w$]+(?:\\s*\\|\\s*(?:undefined|null))*)").exec(body)?.[1];
  }
  if (!type) return "待解析";
  const imported = typeImport(source, type.split(/\s*\|/)[0]);
  return type + "（" + path.basename(file) + (imported ? " 导入自 " + imported : " 中声明") + "）";
}

/**
 * Extract a contiguous family of fields (e.g. billingCity, billingZip)
 * from a guarded in-place update. Do not snapshot either receiver: even
 * adjacent assignments may trigger synchronous listeners. The helper is
 * private, called synchronously under the original guard. The non-null
 * assertion carries the caller's narrowing without adding a runtime read.
 */
export function guardedTransferDraft(task: RefactorTask, source: string): string | undefined {
  if (task.smell_type !== "feature-envy" || source.length > 500_000) return;
  const region = symbolRegion(source, task.target.symbol, { line: task.target.range.start_line });
  if (!region.located || source.slice(region.end + 1).split("\n", 1)[0].trim()) return;
  const lines = region.text.split(/\r?\n/);
  const header = /^([ \t]+)(?:(?:public|private|protected)\s+)?\w+\(\)\s*(?::\s*void\s*)?\{$/.exec(lines[0]);
  const guard = /^([ \t]+)if\s*\((this(?:\.\w+)+)\)\s*\{$/.exec(lines[1] ?? "");
  if (!header || !guard || lines.at(-1) !== header[1] + "}" || lines.at(-2) !== guard[1] + "}") return;
  const receiver = guard[2], fields: string[] = [];
  let destination = "", indent = "";
  for (const line of lines.slice(2, -2)) {
    const copy = /^([ \t]+)(this(?:\.\w+)+)\.(\w+)\s*=\s*(this(?:\.\w+)+)\.\3;?$/.exec(line);
    if (!copy || copy[4] !== receiver || (destination && destination !== copy[2]) ||
        copy[2] === receiver || fields.includes(copy[3])) return;
    destination = copy[2];
    indent = copy[1];
    fields.push(copy[3]);
  }
  if (fields.length < 4 || fields.length > 32 || !indent.startsWith(guard[1])) return;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const stem = (name: string) => /^[a-z]+(?=[A-Z_])/.exec(name)?.[0];
  const helpers: string[] = [], body = lines.slice(0, 2);
  for (let i = 0; i < fields.length;) {
    const prefix = stem(fields[i]);
    let end = i + 1;
    while (prefix && end < fields.length && stem(fields[end]) === prefix) end++;
    if (!prefix || end === i + 1 || end - i === fields.length) {
      body.push(lines[i++ + 2]);
      continue;
    }
    const helper = "_copy" + prefix[0].toUpperCase() + prefix.slice(1) + "Fields";
    if (source.includes(helper) || helpers.some(h => h.includes(helper))) return;
    body.push(indent + "this." + helper + "();");
    helpers.push(header[1] + "private " + helper + "(): void {",
      ...lines.slice(i + 2, end + 2).map(line =>
        guard[1] + line.trimStart().replace(/(=\s*this(?:\.\w+)+)(\.\w+;?)$/, "$1!$2")),
      header[1] + "}", "");
    i = end;
  }
  if (!helpers.length) return;
  return source.slice(0, region.start) + [...body, ...lines.slice(-2), "", ...helpers.slice(0, -1)].join(eol) +
    source.slice(region.end + 1);
}

/** Check the whole file, not only the original method. Splitting a
 * dependency across private helpers must not count as moving responsibility.
 * The detector and independent review remain mandatory after this filter. */
export function reducesForeignReads(source: string, draft: string, receiver: unknown): boolean {
  if (typeof receiver !== "string" || !/^(?:this\.)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(receiver) ||
      receiver === "this") return false;
  const chain = receiver.split(".").map(escapeRe).join("\\s*[!?]?\\s*\\.\\s*");
  const reference = new RegExp("(?<![\\w$])" + chain + "\\s*[!?]?\\s*\\.\\s*[A-Za-z_$]", "g");
  const count = (text: string) => [...mask(text).matchAll(reference)].length;
  return count(draft) < count(source);
}

// An @Extend modifier chain is framework code, even when it mentions
// ordinary enum constants. Preserve the original extension and call order.
export function extensionDraft(task: RefactorTask, source: string): string | undefined {
  if (task.smell_type !== "feature-envy" || source.length > 500_000) return;
  const region = symbolRegion(source, task.target.symbol, { line: task.target.range.start_line });
  if (!region.located) return;
  const annotation = /(?:^|\n)([ \t]*)@Extend\(([\w$]+)\)[ \t]*\r?\n$/.exec(source.slice(0, region.start));
  const lines = region.text.split(/\r?\n/);
  const header = /^([ \t]*)(?:export\s+)?function\s+([\w$]+)\(\)\s*\{$/.exec(lines[0]);
  if (!annotation || !header || lines.at(-1)?.trim() !== "}" || source.slice(region.end + 1).split("\n")[0].trim()) return;
  const body = lines.slice(1, -1);
  const names: string[] = [];
  for (const [i,line] of body.entries()) {
    const code = mask(line);
    const m = /^\s*\.([\w$]+)\s*\(/.exec(code);
    if (!m || mask(line, false) !== line || matching(code, m[0].length - 1, "(", ")") !==
      code.trimEnd().replace(/;$/, "").length - 1 || (i < body.length - 1 && line.trimEnd().endsWith(";"))) return;
    names.push(m[1]);
  }
  const layout = /^(?:layoutWeight|margin|padding|width|height|alignSelf|constraintSize|position|offset|borderRadius|flexBasis|flexGrow|flexShrink)$/;
  const split = names.findIndex(n => layout.test(n));
  if (split < 2 || names.length - split < 2 || names.slice(split).some(n => !layout.test(n))) return;
  const helper = header[2] + "Layout";
  if (source.includes(helper)) return;
  const call = body[split].match(/^\s*/)![0] + "." + helper + "();";
  const replacement = [
    lines[0], ...body.slice(0, split), call, lines.at(-1)!, "",
    annotation[1] + "@Extend(" + annotation[2] + ")",
    header[1] + "function " + helper + "() {", ...body.slice(split), lines.at(-1)!,
  ].join(source.includes("\r\n") ? "\r\n" : "\n");
  return source.slice(0, region.start) + replacement + source.slice(region.end + 1);
}

export function delegationPlan(analysis: Json): string[] {
  if (analysis.extensionTarget)
    return ["这是 @Extend(" + analysis.extensionTarget + ") 的框架属性链。保留原扩展和参数，在样式与布局等实际职责边界提取同类型扩展，原地串联。保持修饰符顺序，不改节点创建或引入运行时 attributeModifier。"];
  const notes: string[] = [];
  for (const t of (analysis.fieldTransfers ?? []) as Json[]) {
    if (!t.from || !t.to || t.fields?.length < 2 || t.fields.some((f: string) => f.includes("→"))) continue;
    notes.push("字段流 " + t.from + " → " + t.to + "（" + t.fields.join(", ") + "）。" +
      "源端 " + t.sourceType + "，目标端 " + t.destinationType + "。");
    if (t.from.startsWith("this.") && t.to.startsWith("this.")) {
      notes.push("源数据归属 " + t.from.split(".").slice(0,-1).join(".") +
        "。在允许的归属类中封装源端读取，按业务职责提供具名操作；原入口保留守卫与逐项写入目标实例的时序。两个同名类型不保证同源，严禁互传未核对的完整对象。可通过具名标量回调或已有接口交接值，不替换目标引用，不使用序列化克隆。");
    } else {
      notes.push("若为新建的类对象，让目标类工厂负责其构造，实例方法负责自有字段，调用方保留分支、循环和外部副作用。接口数据必须沿用真实类型。");
    }
  }
  for (const path of analysis.accessPaths ?? []) {
    if (path.fields.length > 1)
      notes.push("反复沿 " + path.owner + " 读取 " + path.fields.join(", ") +
        "。把判断和格式化交给对应领域策略，页面保留按序赋值；按真实业务分组，不要让同一个新函数逐字段遍历整条对象链。注意可空传播及重复读取的时机。");
    else if (path.count > 2)
      notes.push(path.owner + "." + path.fields[0] + " 在原方法出现 " + path.count +
        " 次。把重复分支判断、列表处理或默认值规则放在归属对象上，向使用方提供业务操作。仅在证明读取稳定时复用局部值。");
  }
  return notes.slice(0, 6);
}

export function recurringEnvyAdvice(before: Json, after: Json): string {
  if (before.stage !== "smell" || after.stage !== "smell") return "";
  const findings = (r: Json) => (r.issues ?? []).flatMap((issue: Json) => {
    const hit = /(?:Method|Function) '([^']+)' is feature-envious toward '([^']+)' \((ATFD=[^)]+)\)/.exec(issue.reason ?? "");
    return hit ? [{ method: hit[1], target: hit[2], metrics: hit[3] }] : [];
  });
  const previous = findings(before);
  for (const current of findings(after)) {
    const nominal = (name: string) => name.split("|").map(n => n.split(":").at(-1)!.trim())
      .filter(n => !/^(undefined|null)$/.test(n)).sort().join("|");
    const prior = previous.find((f: Json) => nominal(f.target) && nominal(f.target) === nominal(current.target));
    if (prior && prior.metrics !== current.metrics)
      return "\n同一类型线索 " + current.target + " 仍然命中 " + prior.method + " → " + current.method +
        "（" + prior.metrics + " → " + current.metrics + "）。核对声明来源，检查依赖是否从源对象迁移到了同名参数，不能只拆小方法。保留已有效的部分，将剩余行为交给实际拥有这些数据的对象。\n";
    if (prior) return `\n前后两轮 HomeCheck 均命中 ${current.target}（${current.metrics}），上一轮方法 ${prior.method}，本轮方法 ${current.method}。已有委托或 Mapper 未能减少跨对象字段访问；重新核对字段归属、原地写入和参数类型，避免把相同读写再次搬入新 helper。核查隐含的构造、默认值和链式访问。由归属类型负责初始化自有状态，调用端只保留原来的控制流和调用顺序。\n`;
  }
  return "";
}
export function analyzeFeatureEnvy(
  task: RefactorTask,
  source: string,
  declaration: Json = {},
  callers: Json[] = [],
  reactive: string[] = [],
): Json {
  const region = symbolRegion(source, task.target.symbol, {
      line: task.target.range.start_line,
    }),
    // An unresolved/ambiguous target must not acquire other methods' accesses.
    text = region.located ? mask(region.text) : "";
  const code = mask(source);
  const owner = [
    ...code.matchAll(/\b(?:class|struct)\s+([A-Za-z_$][\w$]*)[^{};]*\{/g),
  ]
    .map((m) => ({
      start: m.index!,
      end: matching(code, m.index! + m[0].length - 1),
    }))
    .filter((o) => o.start <= region.start && o.end >= region.end)
    .at(-1);
  const extensionTarget = region.located &&
    /(?:^|\n)\s*@Extend\(([\w$]+)\)\s*$/.exec(mask(source.slice(0, region.start)))?.[1];
  const chains = new Map<string, { fields: Set<string>; count: number }>();
  for (const m of text.matchAll(/\bthis(?:[?!]?\.[A-Za-z_$][\w$]*){2,}/g)) {
    const names = m[0].replace(/[?!]/g, "").split(".");
    const field = names.pop()!, key = names.join(".");
    const row = chains.get(key) ?? { fields: new Set<string>(), count: 0 };
    row.fields.add(field);
    row.count++;
    chains.set(key, row);
  }
  const accessPaths = [...chains].filter(([,v]) => v.count >= 3).sort((a,b) => b[1].count - a[1].count)
    .slice(0, 4).map(([owner,v]) => ({ owner, count: v.count, fields: [...v.fields].slice(0, 16) }));
  const typeScope = owner ? code.slice(owner.start, owner.end + 1) : text;
  const types: Record<string, string> = Object.create(null);
  // A target-local binding takes precedence over names in unrelated methods.
  for (const scope of [typeScope, text]) {
    for (const m of scope.matchAll(
      /\b([A-Za-z_$][\w$]*)[?]?[ \t]*:[ \t]*([A-Za-z_$][\w$.]*(?:\[\])?(?:[ \t]*\|[ \t]*[\w$.]+)*)[ \t]*(?=[=;,\r\n)]|$)/g,
    )) types[m[1]] = m[2];
    for (const m of scope.matchAll(
      /\b([A-Za-z_$][\w$]*)\s*=\s*new\s+([A-Za-z_$][\w$]*)/g,
    )) types[m[1]] = m[2];
    for (const m of scope.matchAll(
      /\b(?:let|const|var)\s+([\w$]+)\s*=\s*(?:this\.)?([\w$]+)\s*\[/g,
    )) {
      const array = types[m[2]];
      if (array?.endsWith("[]")) types[m[1]] = array.slice(0, -2);
    }
  }
  const accesses: Record<string, Record<string, number>> = {},
    writes: Record<string, Record<string, number>> = {};
  for (const m of text.matchAll(
    /\b(this\.[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\??\.([A-Za-z_$][\w$]*)/g,
  )) {
    if (
      m[1] === "this" ||
      [
        "Math",
        "JSON",
        "Array",
        "Object",
        "String",
        "Number",
        "console",
      ].includes(m[1]) ||
      ["length", "toString"].includes(m[2])
    )
      continue;
    const counter = (accesses[m[1]] ??= {});
    counter[m[2]] = (counter[m[2]] ?? 0) + 1;
  }
  for (const m of text.matchAll(
    /\b(this\.[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\??\.([A-Za-z_$][\w$]*)\s*(?:[+\-*/%]?=(?!=|>)|\+\+|--)/g,
  )) {
    const c = (writes[m[1]] ??= {});
    c[m[2]] = (c[m[2]] ?? 0) + 1;
  }
  const total = (obj: Record<string, number> = {}) =>
    Object.values(obj).reduce((a, b) => a + b, 0);
  const transfers = new Map<string, { from: string; to: string; fields: string[] }>();
  for (const m of text.matchAll(/\b([\w$]+(?:\.[\w$]+)*)\.([\w$]+)\s*=\s*([\w$]+(?:\.[\w$]+)*)\.([\w$]+)\s*(?=;|\r?\n|})/g)) {
    const [, to, written, from, read] = m;
    if (from === to) continue;
    const key = from + "→" + to;
    const transfer = transfers.get(key) ?? { from, to, fields: [] };
    transfer.fields.push(read === written ? read : read + "→" + written);
    transfers.set(key, transfer);
  }
  const fieldTransfers = [...transfers.values()].map(t => ({
    ...t, sourceType: fieldReceiverType(t.from, source, task, types),
    destinationType: fieldReceiverType(t.to, source, task, types),
  }));
  const reported =
    /(?:feature-envious toward|highly coupled to)\s+['"]([^'"]+)['"]/i.exec(
      task.message,
    )?.[1] ?? null;
  const ranked = Object.keys(accesses).sort(
    (a, b) => total(accesses[b]) - total(accesses[a]),
  );
  const targets = (reported ?? "").split("|").map(s => s.split(":").at(-1)!.trim())
    .filter(t => /^[\w$]+$/.test(t) && !/^(undefined|null|unknown)$/.test(t));
  const receiver =
    ranked.find(r => {
      const name = r.split(".").at(-1)!;
      return targets.some(t => name.toLowerCase() === t.toLowerCase() ||
        types[name]?.split(/\s*\|\s*/).includes(t));
    }) ??
    ranked[0] ??
    null;
  const type =
      types[receiver?.split(".").at(-1) ?? ""] ?? reported ?? "unknown",
    value = [reported, type].join(" ").toLowerCase();
  const typeNames = new Set(type.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const localType = [
    ...code.matchAll(
      /\b(?:class|struct|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
    ),
  ].some((m) => typeNames.has(m[1]));
  const imports = [
    ...mask(source, false).matchAll(
      /\bimport\s+([^;]*?)\s+from\s*['"]([^'"]+)['"]/g,
    ),
  ];
  const importedFrom = imports
    .filter((m) => {
      const clause = m[1].replace(/[{}]/g, "").trim();
      return clause.split(",").some((entry) => {
        const local = entry
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)
          .at(-1)!
          .trim();
        return typeNames.has(local);
      });
    })
    .map((m) => m[2]);
  const sdkImport = importedFrom.find((p) =>
    /^@(?:ohos\.|hms\.|kit\.|system\.)/.test(p),
  );
  const projectType =
    localType ||
    importedFrom.some((p) => !/^@(?:ohos\.|hms\.|kit\.|system\.)/.test(p));
  const frameworkGlobal = [
    "CanvasRenderingContext2D",
    "OffscreenCanvasRenderingContext2D",
    "Path2D",
    "RenderingContextSettings",
  ].some((name) => typeNames.has(name));
  // Identifier substrings such as RenderHelper, ImageInfo or GuideRouter are
  // not proof of SDK ownership. Local declarations/imports take precedence.
  const ownership = extensionTarget ? "sdk-object" : projectType
    ? "business-data"
    : ["appstorage", "localstorage", "persiststorage", "storagev2"].some((t) =>
          [...typeNames].some((name) => name.toLowerCase() === t),
        )
      ? "global-state"
      : sdkImport || frameworkGlobal
        ? "sdk-object"
        : /service|repository|http/.test(value)
          ? "service-object"
          : "business-data";
  const a = accesses[receiver ?? ""] ?? {},
    w = writes[receiver ?? ""] ?? {};
  const classification =
    ownership === "global-state"
      ? "GLOBAL_STORAGE_ACCESS"
      : ownership === "sdk-object"
        ? "SDK_ORCHESTRATION"
        : Object.keys(w).length || fieldTransfers.length
          ? "STATE_MUTATION"
          : /\.(?:map|forEach|filter|reduce|sort)\s*\(/.test(text)
            ? "COLLECTION_PROCESSING"
            : Object.keys(a).length
              ? "DATA_TRANSFORMATION"
              : "DELEGATION_ORCHESTRATION";
  const feasibility = ["sdk-object", "global-state"].includes(ownership)
    ? "unsafe"
    : "uncertain";
  const reasons =
    ownership === "sdk-object"
      ? ["被依恋对象属于 SDK/框架类型，不能直接加入业务方法"]
      : ownership === "global-state"
        ? ["被依恋对象是全局状态容器，直接 Move Method 会扩大耦合"]
        : /\||interface/i.test(reported ?? type)
          ? ["被依恋类型是联合类型或接口，需要确认真实实现和依赖方向"]
          : [
              "尚未接入跨文件 ArkTS 类型与依赖图，不能自动证明 Move Method 安全",
            ];
  const recommendation =
    ownership === "sdk-object"
      ? [
          "INTRODUCE_ADAPTER_OR_HELPER",
          "dedicated-production-helper",
          "SDK 类型不可修改，适合由专用生产 Helper 封装调用序列",
        ]
      : ownership === "global-state"
        ? [
            "INTRODUCE_DELEGATE",
            "state-service-or-owning-model",
            "全局状态访问应集中到明确的数据归属服务，而不是移动到存储容器",
          ]
        : ["DATA_TRANSFORMATION", "COLLECTION_PROCESSING"].includes(
              classification,
            )
          ? [
              "EXTRACT_MAPPER_OR_BUILDER",
              "owning-model-or-dedicated-builder",
              "逻辑主要读取外部数据并构造结果，适合 Mapper/Builder",
            ]
          : [
              "INTRODUCE_DELEGATE",
              "owning-model-or-dedicated-helper",
              callers.length ||
              declaration.visibility === "public" ||
              declaration.exported
                ? "存在外部调用契约，保留稳定入口后委托更安全"
                : "类型归属仍需确认，先采用最小委托",
            ];
  const preserve: string[] = [];
  for (const t of fieldTransfers) {
    preserve.push(`从 ${t.from} [${t.sourceType}] 读取 ${t.fields.join(", ")}，按原顺序写入 ${t.to} [${t.destinationType}]；保留目标对象身份，跨文件委托前核对声明来源和可空性`);
  }
  if (/\.push\s*\(/.test(text)) preserve.push("数组 push 的累加语义和对象身份");
  if (/\bif\s*\(/.test(text)) preserve.push("条件不满足时不执行的边界");
  if (/\bawait\b/.test(text))
    preserve.push("await 位置、异常传播和异步副作用顺序");
  const used = reactive.filter((n) =>
    new RegExp(`\\bthis\\.${escapeRe(n)}\\b`).test(text),
  );
  if (used.length)
    preserve.push("响应式状态实时读取：" + used.sort().join(", "));
  const indexes = text
    .split("\n")
    .map((line, i) => (receiver && line.includes(receiver) ? i : -1))
    .filter((i) => i >= 0);
  return {
    located: region.located,
    evidenceSource: region.located ? "target-symbol" : "target-file",
    reportedTarget: reported,
    receiver,
    targetType: type,
    ownershipKind: ownership,
    ownershipEvidence: extensionTarget ? "arkui-extension" : projectType
      ? "project-declaration-or-import"
      : sdkImport
        ? `sdk-import:${sdkImport}`
        : frameworkGlobal
          ? "framework-global-type"
          : "unresolved-or-heuristic",
    classification,
    metrics: Object.fromEntries(
      [...task.message.matchAll(/\b(ATFD|LDA|CPFD)\s*=\s*([0-9.]+)/gi)].map(
        (m) => [m[1].toUpperCase(), +m[2]],
      ),
    ),
    readCount: total(a),
    writeCount: total(w),
    fieldTransfers,
    accessedMembers: Object.entries(a)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count, writes: w[name] ?? 0 })),
    receiverCandidates: ranked.slice(0, 8).map((r) => ({
      receiver: r,
      accessCount: total(accesses[r]),
      type: types[r.split(".").at(-1)!] ?? null,
    })),
    moveFeasibility: feasibility,
    moveReasons: reasons,
    ...(extensionTarget ? { extensionTarget } : {}),
    accessPaths,
    recommendedPattern: recommendation[0],
    recommendedDestination: recommendation[1],
    recommendationReason: recommendation[2],
    extractionRegion: indexes.length
      ? {
          startLine: region.startLine + Math.min(...indexes),
          endLine: region.startLine + Math.max(...indexes),
        }
      : null,
    mustPreserve: preserve,
    limitations: [
      ...(!region.located
        ? ["目标符号未能唯一定位，未分析其他方法；需结合所属类型与当前源码确认"]
        : []),
      ...(!projectType && !sdkImport && !frameworkGlobal
        ? ["未解析到类型声明或 SDK 导入，不能仅凭名称断言 SDK 归属"]
        : []),
      "成员访问和写入采用词法级近似，别名、解构、泛型和跨文件类型关系可能无法完整识别",
      "职责归属建议必须由 Refactor Agent 结合实际依赖方向确认",
    ],
  };
}
export function featureEnvyConstraints(
  task: RefactorTask,
  a: Json,
): [Json[], Json[]] {
  const risks: Json[] = [],
    constraints: Json[] = [];
  if (a.moveFeasibility !== "safe")
    risks.push({
      code: "ENVIED_TARGET_MOVE_RISK",
      level: a.moveFeasibility === "unsafe" ? "high" : "medium",
      evidence: a.moveReasons.join("; "),
      affectedFiles: [task.target.file_path],
    });
  if (a.writeCount) {
    risks.push({
      code: "ENVIED_STATE_WRITE",
      level: "high",
      evidence: `目标方法会写入被依恋对象的 ${a.writeCount} 个成员访问`,
      affectedFiles: [task.target.file_path],
    });
    constraints.push({
      code: "PRESERVE_ENVIED_OBJECT_IDENTITY",
      reason: "跨对象写入提取后容易变成创建新对象或替换引用",
      instruction: "保持被依恋对象的身份、字段写入次数、写入顺序和条件边界",
    });
  }
  if (a.mustPreserve.length)
    constraints.push({
      code: "PRESERVE_EXTRACTION_SEMANTICS",
      reason: "目标方法包含移动或提取时容易改变的行为边界",
      instruction: "逐项保持：" + a.mustPreserve.join("；"),
    });
  return [risks, constraints];
}
