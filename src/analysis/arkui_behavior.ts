import path from "node:path";
import { escapeRe } from "../utils.js";
import { arkUiIdFacts } from "./clone_boundaries.js";
import { callArguments, lineAt, mask, matching, ownerAtLine } from "./source.js";

export type ArkUiSources = ReadonlyMap<string, string>;
const ident = /^[A-Za-z_$][\w$]*$/;
const literal = /^(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')$/;
const arrow = /^(?:\([^)]*\)|[\w$]+)\s*=>/s;

/** Ignore formatting and comments while preserving literal bytes. */
export const arkUiExpression = (value: string) => mask(value, false)
  .replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\s+/g, (_match, quoted) => quoted ?? "");

function singleQuotedValue(text: string): string | undefined {
  // Nontrivial escapes and interpolation need language-level evaluation.
  return literal.test(text) && !text.includes("\\") ? text.slice(1, -1) : undefined;
}

function selectorConstants(source: string) {
  const constants = new Map<string, string[]>();
  const code = mask(source);
  for (const match of code.matchAll(/^[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)(?:\s*:\s*string)?\s*=[ \t]*/gm)) {
    const start = match.index! + match[0].length;
    // Strings are masked in code, so locate the initializer in the original line.
    const initializer = source.slice(match.index!, source.indexOf("\n", start) < 0 ? undefined : source.indexOf("\n", start));
    const text = /^[^=]*=\s*((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))\s*;?\s*$/.exec(initializer)?.[1];
    const value = text && singleQuotedValue(text);
    if (value) constants.set(match[1], [...(constants.get(match[1]) ?? []), value]);
  }
  return constants;
}

function selectorValue(expression: string, constants: Map<string, string[]>) {
  const exact = singleQuotedValue(expression), candidates = constants.get(expression);
  const id = exact ?? (candidates?.length === 1 ? candidates[0] : undefined);
  return id ? { id, literal: exact !== undefined } : undefined;
}

export function directUiSelectors(source: string) {
  const constants = selectorConstants(source);
  return arkUiIdFacts(source).flatMap(fact => {
    const selector = selectorValue(fact.id, constants);
    return selector ? [{ ...fact, ...selector }] : [];
  });
}

export function moduleResourceFacts(source: string) {
  const code = mask(source), facts = [];
  for (const call of code.matchAll(/\$(r|rawfile)\s*\(/g)) {
    const open = call.index! + call[0].length - 1, end = matching(code, open, "(", ")");
    if (end < 0) continue;
    const value = singleQuotedValue(source.slice(open + 1, end).trim());
    if (value && (call[1] === "rawfile" || value.startsWith("app.")))
      facts.push({ key: `$${call[1]}('${value}')`, line: lineAt(source, call.index!) });
  }
  return facts;
}

interface SourceRef { file: string; source: string }
interface Expression { ref: SourceRef; text: string; line: number }
interface DialogFact {
  field: string;
  owner: string;
  line: number;
  builder?: Expression;
  wrapper?: string;
  callback?: string;
  bareCallback?: string;
}

function property(expression: Expression, name: string): Expression | undefined {
  const text = expression.text.trim(), code = mask(text);
  if (!text.startsWith("{") || matching(code, 0) !== text.length - 1) return;
  const parts = callArguments(text, 0, text.length - 1);
  // Spreads or computed keys can override an apparent property value.
  if (parts.some(part => /^(?:\.\.\.|\[)/.test(part))) return;
  const pattern = new RegExp(`^(?:${name}|['"]${name}['"])\\s*:\\s*`);
  const matches = parts.filter(part => pattern.test(part));
  if (matches.length === 1) return { ...expression, text: matches[0].replace(pattern, "") };
}

function call(expression: Expression) {
  const prefix = /^([A-Za-z_$][\w$]*)\s*\(/.exec(expression.text);
  if (!prefix) return;
  const open = prefix[0].length - 1;
  const end = matching(mask(expression.text), open, "(", ")");
  if (end !== expression.text.length - 1) return;
  return { name: prefix[1], args: callArguments(expression.text, open, end) };
}

function namedImports(source: string) {
  const imports = new Map<string, { imported: string; specifier: string }>();
  for (const match of mask(source, false).matchAll(/^[ \t]*import\s*\{([^}]+)\}\s*from\s*(['"])([^'"\r\n]+)\2/gm)) {
    for (const item of match[1].split(",")) {
      const [imported, local] = item.trim().split(/\s+as\s+/);
      if (ident.test(imported) && ident.test(local ?? imported))
        imports.set(local ?? imported, { imported, specifier: match[3] });
    }
  }
  return imports;
}

function localFunction(ref: SourceRef, local: string, sources: ArkUiSources) {
  const binding = namedImports(ref.source).get(local);
  let target = ref, name = local;
  if (binding) {
    if (!/^\.\.?\//.test(binding.specifier)) return;
    name = binding.imported;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(ref.file), binding.specifier));
    const candidates = [base, base + ".ets", base + ".ts"].filter(file => sources.has(file));
    if (candidates.length !== 1) return;
    target = { file: candidates[0], source: sources.get(candidates[0])! };
  }
  const code = mask(target.source);
  const declarations = [...code.matchAll(new RegExp(`^[ \\t]*(?:export\\s+)?function\\s+${escapeRe(name)}\\s*\\(`, "gm"))];
  if (declarations.length !== 1) return;
  const open = declarations[0].index! + declarations[0][0].length - 1;
  const end = matching(code, open, "(", ")");
  if (end < 0) return;
  const body = /^\s*(?::\s*[\w$.]+\s*)?\{/.exec(code.slice(end + 1));
  if (!body) return;
  const bodyStart = end + body[0].length, bodyEnd = matching(code, bodyStart);
  if (bodyEnd < 0) return;
  const params = callArguments(target.source, open, end).map(param => param.split(":")[0].trim());
  if (!params.every(param => ident.test(param)) || new Set(params).size !== params.length) return;
  return { params, target, bodyStart, bodyEnd,
    builder: /(?:^|\n)[ \t]*@Builder\s*$/.test(code.slice(0, declarations[0].index!)) };
}

function dialogBuilder(options: Expression, sources: ArkUiSources): Expression | undefined {
  if (options.text.startsWith("{")) return property(options, "builder");
  const invocation = call(options);
  if (!invocation) return;
  const helper = localFunction(options.ref, invocation.name, sources);
  if (!helper) return;
  const raw = helper.target.source.slice(helper.bodyStart + 1, helper.bodyEnd);
  const code = mask(raw), start = /^\s*return\s+(?=\{)/.exec(code)?.[0].length;
  if (start === undefined) return;
  const end = matching(code, start);
  if (end < 0 || !/^\s*;?\s*$/.test(code.slice(end + 1))) return;
  const builder = property({ ref: helper.target, line: lineAt(helper.target.source, helper.bodyStart + 1 + start),
    text: raw.slice(start, end + 1) }, "builder");
  if (!builder) return;
  const index = helper.params.indexOf(builder.text.trim());
  return index >= 0 && invocation.args[index] ? { ...options, text: invocation.args[index] } : builder;
}

/** Trace a simple positional ID through a named, imported @Builder.
 * Unresolved calls and argument expressions remain outside this check. */
export function delegatedUiSelectors(ref: SourceRef, sources: ArkUiSources) {
  const code = mask(ref.source), constants = selectorConstants(ref.source);
  const imports = namedImports(ref.source);
  const helpers = new Map<string, ReturnType<typeof localFunction>>();
  return [...code.matchAll(/^[ \t]*([A-Za-z_$][\w$]*)\s*\(/gm)].flatMap(match => {
    const name = match[1];
    if (!/^\.\.?\//.test(imports.get(name)?.specifier ?? "")) return [];
    if (!helpers.has(name)) helpers.set(name, localFunction(ref, name, sources));
    const helper = helpers.get(name);
    if (!helper?.builder || helper.target.file === ref.file) return [];
    const open = match.index! + match[0].length - 1, end = matching(code, open, "(", ")");
    if (end < 0) return [];
    const args = callArguments(ref.source, open, end);
    const first = lineAt(helper.target.source, helper.bodyStart + 1) - 1;
    return arkUiIdFacts(helper.target.source.slice(helper.bodyStart + 1, helper.bodyEnd)).flatMap(fact => {
      const index = helper.params.indexOf(fact.id);
      const selected = index >= 0 && args[index] ? selectorValue(args[index], constants) : undefined;
      return selected ? [{ ...fact, ...selected, line: fact.line + first, nodeLine: fact.nodeLine + first,
        siteFile: helper.target.file, callLine: lineAt(ref.source, match.index!) }] : [];
    });
  });
}

export function dialogFacts(ref: SourceRef, sources: ArkUiSources): DialogFact[] {
  const code = mask(ref.source), result: DialogFact[] = [];
  for (const match of code.matchAll(/\bnew\s+CustomDialogController\s*\(/g)) {
    const index = match.index!;
    const field = /(?:^|[\n;{}])[ \t]*(?:(?:private|public|protected|readonly|static)[ \t]+)*(?:this\.)?([A-Za-z_$][\w$]*)(?:\s*:\s*CustomDialogController(?:\s*\|\s*(?:null|undefined))*)?\s*=\s*$/
      .exec(code.slice(Math.max(0, index - 300), index))?.[1];
    const open = index + match[0].length - 1, end = matching(code, open, "(", ")");
    if (!field || end < 0) continue;
    const line = lineAt(ref.source, index), args = callArguments(ref.source, open, end);
    if (args.length !== 1) continue;
    const builder = dialogBuilder({ ref, line, text: args[0] }, sources), owner = ownerAtLine(ref.source, line, "");
    const wrapper = builder && call(builder);
    const binding = wrapper && namedImports(builder!.ref.source).get(wrapper.name);
    const knownWrapper = binding?.specifier === "@kit.ArkUI" && binding.imported === "CustomContentDialog";
    const callback = knownWrapper && wrapper?.args.length === 1
      ? property({ ...builder!, text: wrapper.args[0] }, "contentBuilder")?.text : undefined;
    result.push({ field, owner, line, builder, wrapper: knownWrapper ? binding.imported : undefined,
      callback, bareCallback: builder && arrow.test(builder.text) ? builder.text : undefined });
  }
  return result;
}

export function arkUiBaselineFacts(file: string, source: string, startLine: number, endLine: number) {
  const inside = (line: number) => startLine <= line && line <= endLine;
  const selectors = directUiSelectors(source).filter(item => inside(item.line) || inside(item.nodeLine)).slice(0, 8);
  const resources = moduleResourceFacts(source).filter(item => inside(item.line)).slice(0, 8);
  const dialogs = dialogFacts({ file, source }, new Map()).filter(item => inside(item.line) && item.wrapper)
    .slice(0, 8).map(({ field, line, wrapper }) => ({ field, line, wrapper }));
  return { selectors, resources, dialogs };
}
