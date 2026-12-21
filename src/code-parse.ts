// Deterministic source parsers for the codebase fact engine.
//
// This is NOT a compiler front-end. It is a token-based, scope-aware extractor
// that records exactly what it can prove from source syntax:
//   * declarations with precise offsets/line/column and declaration kind;
//   * lexical scopes so name resolution respects shadowing and module scope;
//   * imports/exports so cross-file binding resolution can follow them;
//   * initializer expressions (as a small value AST) so literal values can be
//     extracted and simple expressions evaluated without guessing;
//   * parameter and return annotations for signature questions;
//   * identifier references classified as usage, call, type, property, etc.
//
// TypeScript/JavaScript and Python are analysed structurally. Anything the
// parser cannot prove is recorded as a warning or an `opaque` expression; it is
// never guessed.

import { createHash } from 'node:crypto';

export type LanguageId = 'typescript' | 'javascript' | 'python';

export type SymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'enum-member'
  | 'namespace'
  | 'variable'
  | 'constant'
  | 'parameter'
  | 'method'
  | 'property'
  | 'constructor'
  | 'import'
  | 'type-parameter'
  | 'module';

export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

export interface ParamInfo {
  name: string;
  type?: string;
  optional?: boolean;
  rest?: boolean;
  hasDefault?: boolean;
  defaultText?: string;
  line: number;
  column: number;
}

export interface Signature {
  params: ParamInfo[];
  returnType?: string;
  typeParams?: string;
  async?: boolean;
  generator?: boolean;
  hasBody: boolean;
  accessor?: 'get' | 'set';
  /** True until the index links overload signatures to an implementation. */
  signatureOnly?: boolean;
}

export type LiteralKind = 'number' | 'string' | 'boolean' | 'null' | 'bigint';

export type ValueExpr =
  | { kind: 'literal'; lit: LiteralKind; value: number | string | boolean | null | bigint; raw: string }
  | { kind: 'ident'; name: string; raw: string }
  | { kind: 'member'; object: ValueExpr; property: string; raw: string }
  | { kind: 'template'; quasis: string[]; exprs: ValueExpr[]; raw: string }
  | { kind: 'unary'; op: string; arg: ValueExpr; raw: string }
  | { kind: 'binary'; op: string; left: ValueExpr; right: ValueExpr; raw: string }
  | { kind: 'array'; items: ValueExpr[]; raw: string }
  | { kind: 'object'; properties: Array<{ key: string; value: ValueExpr }>; raw: string }
  | { kind: 'conditional'; test: ValueExpr; consequent: ValueExpr; alternate: ValueExpr; raw: string }
  | { kind: 'call'; callee: ValueExpr; args: ValueExpr[]; raw: string }
  | { kind: 'new'; callee: ValueExpr; args: ValueExpr[]; raw: string }
  | { kind: 'opaque'; raw: string; reason: string };

export type ValueStatus = 'literal' | 'derived' | 'depends' | 'not-a-value' | 'unknown';

export interface ValueInfo {
  status: ValueStatus;
  kind?: LiteralKind | 'array' | 'object';
  value?: unknown;
  text?: string;
  raw?: string;
  reason?: string;
  derivation?: string[];
}

export interface SymbolDef {
  id: string;
  name: string;
  kind: SymbolKind;
  file: string;
  lang: LanguageId;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  nameStart: number;
  nameEnd: number;
  start: number;
  end: number;
  /** Offset used to determine the declaring lexical scope (see parser note). */
  scopeAnchor: number;
  exported: boolean;
  defaultExport?: boolean;
  exportedNames?: string[];
  visibility?: 'public' | 'private' | 'protected' | 'module' | 'local';
  isConst?: boolean;
  isStatic?: boolean;
  isAbstract?: boolean;
  isReadonly?: boolean;
  isAsync?: boolean;
  isGenerator?: boolean;
  isArrow?: boolean;
  isOverload?: boolean;
  hasBody?: boolean;
  isVar?: boolean;
  signature?: Signature;
  declaredType?: string;
  initializer?: string;
  initExpr?: ValueExpr;
  decorators?: string[];
  sourceLine: string;
  extendsNames?: string[];
  implementsNames?: string[];
  /** Parser-time link to the owning class/namespace symbol id. */
  ownerClassId?: string;
  ownerNamespaceId?: string;
  /** Import binding metadata. */
  importSpecifier?: string;
  importName?: string;
  isNamespaceImport?: boolean;
  importTypeOnly?: boolean;
  /** Enum member auto-increment ordinal / owner. */
  enumIndex?: number;
  ownerEnumId?: string;
  /** Whether this declaration was a destructured binding. */
  destructured?: boolean;
  /** Whether the symbol is declared inside an expression (function/class expression). */
  expressionBinding?: boolean;
  /** Python: class attribute assignment / assignment count tracked by index. */
  pythonAssignmentCount?: number;
  /** Parser-level warning attached to this declaration. */
  note?: string;
  /** Lexical scope filled by the parser after all scopes are known. */
  scopeId?: string;
  /** Enclosing container symbol id filled by the index. */
  containerId?: string;
  parent?: string;
  qualifiedName?: string;
}

export type RefKind =
  | 'reference'
  | 'call'
  | 'type'
  | 'property'
  | 'shorthand'
  | 'declaration'
  | 'import-binding'
  | 'export';

export type ResolutionStatus = 'resolved' | 'unresolved' | 'ambiguous' | 'external' | 'declaration' | 'property';

export interface MemberInfo {
  /** Base chain, e.g. ['a','b'] for `a.b.c`; ['this'] / ['self'] included. */
  chain: string[];
  objectText: string;
  property: string;
}

export interface RefRecord {
  name: string;
  file: string;
  lang: LanguageId;
  line: number;
  column: number;
  start: number;
  end: number;
  kind: RefKind;
  isCall?: boolean;
  isNew?: boolean;
  isWrite?: boolean;
  isType?: boolean;
  member?: MemberInfo;
  callArgsText?: string;
  /** True for references inside import/export clauses that were parsed separately. */
  inClause?: boolean;
  // Resolution fields (filled by the index; parser leaves them absent).
  scopeId?: string;
  enclosingId?: string;
  targetId?: string | null;
  targetIds?: string[];
  resolution?: ResolutionStatus;
  reason?: string;
}

export interface ImportBinding {
  local: string;
  imported: string;
  kind: 'named' | 'default' | 'namespace';
  typeOnly?: boolean;
  localStart: number;
  localEnd: number;
  localLine: number;
  localColumn: number;
  symbolId?: string;
}

export interface ImportRecord {
  file: string;
  specifier: string;
  line: number;
  column: number;
  bindings: ImportBinding[];
  source: 'esm' | 'cjs' | 'python';
  typeOnly?: boolean;
}

export interface ExportSpec {
  file: string;
  exportedName: string;
  localName?: string;
  fromSpecifier?: string;
  importedName?: string;
  isStar?: boolean;
  isNamespace?: boolean;
  /** Raw default-export expression when it is not a named declaration. */
  expression?: string;
  /** Local symbol id for direct exported declarations. */
  symbolId?: string;
  line: number;
  column: number;
  typeOnly?: boolean;
  /** For CommonJS exports we may record a virtual name. */
  cjs?: boolean;
}

export interface AssignmentRecord {
  name: string;
  file: string;
  line: number;
  column: number;
  offset: number;
  operator: string;
}

export interface ScopeNode {
  id: string;
  kind: 'module' | 'function' | 'block' | 'class' | 'namespace' | 'type' | 'enum' | 'interface' | 'for' | 'catch';
  start: number;
  end: number;
  /** Filled by the parser/index: containment parent scope id. */
  parentId?: string | null;
  /** Filled by index: symbols declared directly in this scope. */
  symbolIds?: string[];
}

export interface FileAnalysis {
  path: string;
  lang: LanguageId;
  text: string;
  lineStarts: number[];
  symbols: SymbolDef[];
  refs: RefRecord[];
  scopes: ScopeNode[];
  imports: ImportRecord[];
  exports: ExportSpec[];
  assignments: AssignmentRecord[];
  warnings: string[];
  digest: string;
}

/* ------------------------------- line helpers ------------------------------ */

export function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function lineColAt(starts: readonly number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo]! + 1 };
}

export function lineTextAt(text: string, starts: readonly number[], line: number): string {
  const idx = Math.max(0, Math.min(starts.length - 1, line - 1));
  const start = starts[idx]!;
  const end = idx + 1 < starts.length ? starts[idx + 1]! - 1 : text.length;
  return text.slice(start, end).replace(/\r$/, '');
}

export function languageForPath(path: string): LanguageId | null {
  const lower = path.toLowerCase();
  if (/\.(?:ts|tsx|mts|cts)$/.test(lower)) return 'typescript';
  if (/\.(?:js|jsx|mjs|cjs)$/.test(lower)) return 'javascript';
  if (/\.(?:py|pyi)$/.test(lower)) return 'python';
  return null;
}

function makeId(file: string, name: string, start: number, kind: SymbolKind): string {
  return `${file}#${start}:${name}:${kind}`;
}

/* ------------------------------ JS/TS tokenizer ---------------------------- */

interface JsToken {
  kind: 'ident' | 'number' | 'string' | 'template' | 'regex' | 'punct';
  raw: string;
  text: string;
  value?: string | number | boolean | null | bigint;
  start: number;
  end: number;
  line: number;
  column: number;
  templateQuasis?: string[];
  templateExprs?: JsToken[][];
  templateHasInterpolation?: boolean;
  unterminated?: boolean;
}

const JS_PUNCT3 = ['===', '!==', '>>>', '...', '**=', '<<=', '>>=', '&&=', '||=', '??='];
const JS_PUNCT2 = [
  '=>', '&&', '||', '??', '?.', '==', '!=', '<=', '>=', '++', '--', '+=', '-=',
  '*=', '/=', '%=', '<<', '>>', '**', '&=', '|=', '^=',
];
const REGEX_PREFIX_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '%', '+', '-', '*', '/',
  '<', '>', '=>', '&&', '||', '??', '==', '===', '!=', '!==', '+=', '-=', '*=', '/=', '%=',
]);
const REGEX_PREFIX_WORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'await', 'yield', 'else', 'do',
]);

const JS_KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'let', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield', 'async', 'await', 'of', 'as', 'from',
  'interface', 'type', 'namespace', 'module', 'declare', 'abstract', 'readonly', 'public', 'private',
  'protected', 'static', 'get', 'set', 'implements', 'satisfies', 'keyof', 'infer', 'is', 'constructor',
  'undefined', 'never', 'unknown', 'any', 'object', 'symbol', 'bigint', 'boolean', 'number', 'string',
]);

/** Words that can never be a variable reference on their own. */
const TS_NON_REF_WORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'let', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield', 'await', 'async', 'of', 'as', 'from',
  'interface', 'type', 'namespace', 'module', 'declare', 'abstract', 'readonly', 'public', 'private',
  'protected', 'static', 'get', 'set', 'implements', 'satisfies', 'keyof', 'infer', 'is', 'constructor',
]);

function decodeJsString(raw: string): string | undefined {
  // raw includes surrounding quotes.
  const quote = raw[0];
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
  const body = raw.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (c !== '\\') { out += c; continue; }
    i += 1;
    if (i >= body.length) return undefined;
    const e = body[i]!;
    const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
    if (simple[e] !== undefined) { out += simple[e]; continue; }
    if (e === '\n') continue;
    if (e === '\r') { if (body[i + 1] === '\n') i += 1; continue; }
    if (e === 'x') {
      const hex = body.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 2; continue; }
      return undefined;
    }
    if (e === 'u') {
      if (body[i + 1] === '{') {
        const close = body.indexOf('}', i + 2);
        if (close < 0) return undefined;
        const hex = body.slice(i + 2, close);
        if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined;
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp > 0x10ffff) return undefined;
        out += String.fromCodePoint(cp);
        i = close;
        continue;
      }
      const hex = body.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; continue; }
      return undefined;
    }
    out += e;
  }
  return out;
}

function parseNumberToken(raw: string): number | bigint | undefined {
  const clean = raw.replace(/_/g, '');
  if (!clean) return undefined;
  try {
    if (/^0[xX][0-9a-fA-F]+$/.test(clean)) return parseInt(clean.slice(2), 16);
    if (/^0[bB][01]+$/.test(clean)) return parseInt(clean.slice(2), 2);
    if (/^0[oO][0-7]+$/.test(clean)) return parseInt(clean.slice(2), 8);
    if (/^[0-9]+n$/.test(clean)) return BigInt(clean.slice(0, -1));
    if (/^0[xX][0-9a-fA-F]+n$/.test(clean)) return BigInt(clean.slice(0, -1));
    if (/^0[bB][01]+n$/.test(clean)) return BigInt(clean.slice(0, -1));
    if (/^0[oO][0-7]+n$/.test(clean)) return BigInt(clean.slice(0, -1));
    if (/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(clean)) {
      const n = Number(clean);
      if (Number.isFinite(n)) return n;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function jsIsIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch) || (ch.charCodeAt(0) > 127 && /[\p{ID_Start}]/u.test(ch));
}
function jsIsIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch) || (ch.charCodeAt(0) > 127 && /[\p{ID_Continue}]/u.test(ch));
}

function tokenizeJsRange(
  text: string,
  starts: readonly number[],
  from: number,
  to: number,
  initialRegexAllowed: boolean,
): { tokens: JsToken[]; warnings: string[] } {
  const tokens: JsToken[] = [];
  const warnings: string[] = [];
  const n = Math.min(to, text.length);
  let i = Math.max(0, from);
  let prev: JsToken | null = null;
  if (!initialRegexAllowed) prev = { kind: 'punct', raw: '', text: '', start: from, end: from, line: 1, column: 1 };

  const regexAllowed = (): boolean => {
    if (!prev) return true;
    if (prev.kind === 'punct') return REGEX_PREFIX_PUNCT.has(prev.text);
    if (prev.kind === 'ident') return REGEX_PREFIX_WORDS.has(prev.text);
    return false;
  };
  const push = (tok: JsToken) => {
    tokens.push(tok);
    prev = tok;
  };

  if (i === 0 && text.startsWith('#!', i)) {
    const nl = text.indexOf('\n', i);
    i = nl < 0 ? n : nl;
  }

  while (i < n) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      i = nl < 0 ? n : Math.min(n, nl);
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0 || close >= n) {
        warnings.push(`unterminated block comment at line ${lineColAt(starts, i).line}`);
        i = n;
      } else i = close + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '\\') { i += 2; continue; }
        if (c === quote) { i += 1; closed = true; break; }
        if (c === '\n') break;
        i += 1;
      }
      const raw = text.slice(start, i);
      const value = closed ? decodeJsString(raw) : undefined;
      const lc = lineColAt(starts, start);
      if (!closed) warnings.push(`unterminated string literal at line ${lc.line}`);
      push({ kind: 'string', raw, text: value ?? raw, ...(value !== undefined ? { value } : {}), start, end: i, line: lc.line, column: lc.column, unterminated: !closed });
      continue;
    }
    if (ch === '`') {
      const start = i;
      i += 1;
      let closed = false;
      const quasis: string[] = [];
      const exprTokens: JsToken[][] = [];
      let chunkStart = i;
      let hasInterp = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '\\') { i += 2; continue; }
        if (c === '`') {
          quasis.push(text.slice(chunkStart, i));
          i += 1;
          closed = true;
          break;
        }
        if (c === '$' && text[i + 1] === '{') {
          hasInterp = true;
          quasis.push(text.slice(chunkStart, i));
          const exprStart = i + 2;
          let depth = 1;
          let j = exprStart;
          while (j < n && depth > 0) {
            const d = text[j]!;
            if (d === '\\') { j += 2; continue; }
            if (d === "'" || d === '"') {
              const q = d; j += 1;
              while (j < n && text[j] !== q) { if (text[j] === '\\') j += 1; j += 1; }
              j += 1;
              continue;
            }
            if (d === '`') {
              // nested template: skip it conservatively
              j += 1;
              let nestedDepth = 0;
              while (j < n) {
                if (text[j] === '\\') { j += 2; continue; }
                if (text[j] === '`' && nestedDepth === 0) { j += 1; break; }
                if (text[j] === '$' && text[j + 1] === '{') { nestedDepth += 1; j += 2; continue; }
                if (text[j] === '}' && nestedDepth > 0) { nestedDepth -= 1; j += 1; continue; }
                j += 1;
              }
              continue;
            }
            if (d === '{') depth += 1;
            else if (d === '}') depth -= 1;
            j += 1;
          }
          const exprEnd = depth === 0 ? j - 1 : j;
          exprTokens.push(tokenizeJsRange(text, starts, exprStart, exprEnd, true).tokens);
          i = j;
          chunkStart = i;
          continue;
        }
        i += 1;
      }
      if (!closed) warnings.push(`unterminated template literal at line ${lineColAt(starts, start).line}`);
      else if (hasInterp) quasis.push(text.slice(chunkStart, i - 1));
      const raw = text.slice(start, i);
      const lc = lineColAt(starts, start);
      const cooked = !hasInterp && closed ? decodeJsString(raw) : undefined;
      push({
        kind: 'template', raw, text: raw, ...(cooked !== undefined ? { value: cooked } : {}),
        start, end: i, line: lc.line, column: lc.column,
        ...(hasInterp ? { templateQuasis: quasis, templateExprs: exprTokens, templateHasInterpolation: true } : {}),
        unterminated: !closed,
      });
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      const start = i;
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '\\') { i += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i += 1; closed = true; break; }
        else if (c === '\n') break;
        i += 1;
      }
      while (i < n && /[a-z]/i.test(text[i]!)) i += 1;
      const lc = lineColAt(starts, start);
      if (!closed) warnings.push(`unterminated regular expression at line ${lc.line}`);
      push({ kind: 'regex', raw: text.slice(start, i), text: text.slice(start, i), start, end: i, line: lc.line, column: lc.column, unterminated: !closed });
      continue;
    }
    if (jsIsIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && jsIsIdentPart(text[i]!)) i += 1;
      const lc = lineColAt(starts, start);
      const raw = text.slice(start, i);
      push({ kind: 'ident', raw, text: raw, start, end: i, line: lc.line, column: lc.column });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      const start = i;
      i += 1;
      while (i < n && /[0-9A-Za-z_.]/.test(text[i]!)) {
        if ((text[i] === 'e' || text[i] === 'E') && (text[i + 1] === '+' || text[i + 1] === '-')) i += 2;
        else i += 1;
      }
      const lc = lineColAt(starts, start);
      const raw = text.slice(start, i);
      const value = parseNumberToken(raw);
      push({ kind: 'number', raw, text: raw, ...(value !== undefined ? { value } : {}), start, end: i, line: lc.line, column: lc.column });
      continue;
    }
    const three = text.slice(i, i + 3);
    const two = text.slice(i, i + 2);
    const lc = lineColAt(starts, i);
    if (JS_PUNCT3.includes(three)) {
      push({ kind: 'punct', raw: three, text: three, start: i, end: i + 3, line: lc.line, column: lc.column });
      i += 3;
      continue;
    }
    if (JS_PUNCT2.includes(two)) {
      push({ kind: 'punct', raw: two, text: two, start: i, end: i + 2, line: lc.line, column: lc.column });
      i += 2;
      continue;
    }
    push({ kind: 'punct', raw: ch, text: ch, start: i, end: i + 1, line: lc.line, column: lc.column });
    i += 1;
  }
  return { tokens, warnings };
}

function tokenizeJs(text: string, starts: readonly number[]): { tokens: JsToken[]; warnings: string[] } {
  return tokenizeJsRange(text, starts, 0, text.length, false);
}

/* ---------------------------- value expression AST ------------------------- */

const BIN_PREC: Record<string, number> = {
  '??': 1, '||': 2, '&&': 3, '|': 4, '^': 5, '&': 6,
  '==': 7, '!=': 7, '===': 7, '!==': 7,
  '<': 8, '>': 8, '<=': 8, '>=': 8, 'instanceof': 8, 'in': 8,
  '<<': 9, '>>': 9, '>>>': 9,
  '+': 10, '-': 10,
  '*': 11, '/': 11, '%': 11,
  '**': 12,
};
const ASSIGN_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
]);

function rawBetween(text: string, startOffset: number, endOffset: number): string {
  return text.slice(startOffset, endOffset).trim();
}

class TsExprParser {
  private pos = 0;
  constructor(
    private readonly tokens: JsToken[],
    private readonly from: number,
    private readonly to: number,
    private readonly text: string,
  ) {}

  parse(): ValueExpr {
    if (this.from >= this.to) return this.opaque('empty initializer', 'there is no initializer expression');
    this.pos = this.from;
    const expr = this.parseConditional();
    if (this.pos < this.to) {
      const rest = this.tokens[this.pos]!;
      return this.opaque(this.raw(), `expression contains unsupported token "${rest.raw}"`);
    }
    return expr;
  }

  private raw(): string {
    const startTok = this.tokens[this.from];
    const endTok = this.tokens[Math.max(this.from, this.to - 1)];
    if (!startTok || !endTok) return '';
    return rawBetween(this.text, startTok.start, endTok.end);
  }

  private opaque(raw: string, reason: string): ValueExpr {
    return { kind: 'opaque', raw, reason };
  }

  private peek(offset = 0): JsToken | undefined {
    const idx = this.pos + offset;
    return idx >= this.from && idx < this.to ? this.tokens[idx] : undefined;
  }

  private isPunct(tok: JsToken | undefined, text: string): boolean {
    return !!tok && tok.kind === 'punct' && tok.text === text;
  }

  private isWord(tok: JsToken | undefined, text: string): boolean {
    return !!tok && tok.kind === 'ident' && tok.text === text;
  }

  private parseConditional(): ValueExpr {
    const test = this.parseBinary(1);
    if (this.isPunct(this.peek(), '?')) {
      this.pos += 1;
      const consequent = this.parseConditional();
      if (this.isPunct(this.peek(), ':')) {
        this.pos += 1;
        const alternate = this.parseConditional();
        return {
          kind: 'conditional', test, consequent, alternate,
          raw: this.text.slice(this.startOf(test), this.endOf(alternate)),
        };
      }
      return this.opaque(rawBetween(this.text, this.startOf(test), this.tokens[Math.max(0, this.pos - 1)]?.end ?? 0), 'conditional expression is incomplete');
    }
    return test;
  }

  private startOf(expr: ValueExpr): number {
    return this.tokenOffsetStart(expr);
  }
  private endOf(expr: ValueExpr): number {
    return this.tokenOffsetEnd(expr);
  }
  // We track offsets by re-finding impossible for composite; use a WeakMap instead.
  private readonly spans = new WeakMap<ValueExpr, { start: number; end: number }>();
  private tokenOffsetStart(e: ValueExpr): number {
    return this.spans.get(e)?.start ?? 0;
  }
  private tokenOffsetEnd(e: ValueExpr): number {
    return this.spans.get(e)?.end ?? 0;
  }

  private parseBinary(minPrec: number): ValueExpr {
    let left = this.parseUnary();
    for (;;) {
      const tok = this.peek();
      if (!tok) break;
      const op = tok.kind === 'punct' || tok.kind === 'ident' ? tok.text : '';
      const prec = BIN_PREC[op];
      if (prec === undefined || prec < minPrec) break;
      const startIdx = this.pos;
      this.pos += 1;
      const rightMin = op === '**' ? prec : prec + 1;
      const right = this.parseBinary(rightMin);
      const startOffset = this.spans.get(left)?.start ?? tok.start;
      const endOffset = this.spans.get(right)?.end ?? tok.end;
      left = {
        kind: 'binary', op, left, right,
        raw: rawBetween(this.text, startOffset, endOffset),
      };
      this.spans.set(left, { start: startOffset, end: endOffset });
      void startIdx;
    }
    return left;
  }

  private parseUnary(): ValueExpr {
    const tok = this.peek();
    if (!tok) return this.opaque('', 'expression is incomplete');
    if ((tok.kind === 'punct' && ['!', '~', '+', '-', '++', '--'].includes(tok.text))
      || (tok.kind === 'ident' && ['typeof', 'void', 'delete', 'await', 'yield', 'new'].includes(tok.text))) {
      const startIdx = this.pos;
      this.pos += 1;
      if (tok.text === 'new') {
        // `new Foo(...)`: parse the constructor chain without consuming its
        // argument list as a normal call, so the AST keeps `callee` separate
        // from `args`.
        const callee = this.parseNewCallee();
        let args: ValueExpr[] = [];
        let endIdx = this.pos;
        if (this.isPunct(this.peek(), '(')) {
          const parsed = this.parseArgs();
          args = parsed.args;
          endIdx = this.pos;
        }
        const startOffset = tok.start;
        const endOffset = this.tokens[Math.max(startIdx, endIdx - 1)]?.end ?? startOffset;
        const expr: ValueExpr = { kind: 'new', callee, args, raw: rawBetween(this.text, startOffset, endOffset) };
        this.spans.set(expr, { start: startOffset, end: endOffset });
        return this.parsePostfix(expr);
      }
      const arg = this.parseUnary();
      const so = tok.start;
      const eo = this.spans.get(arg)?.end ?? tok.end;
      const expr: ValueExpr = { kind: 'unary', op: tok.text, arg, raw: rawBetween(this.text, so, eo) };
      this.spans.set(expr, { start: so, end: eo });
      if (tok.text === 'await' || tok.text === 'yield' || tok.text === 'delete') {
        return { kind: 'opaque', raw: expr.raw, reason: `\`${tok.text}\` requires runtime evaluation` };
      }
      return expr;
    }
    return this.parsePostfix(this.parsePrimary());
  }

  private parseNewCallee(): ValueExpr {
    let expr = this.parsePrimary();
    while (this.isPunct(this.peek(), '.')) {
      this.pos += 1;
      const prop = this.peek();
      if (!prop) break;
      this.pos += 1;
      const so = this.spans.get(expr)?.start ?? prop.start;
      const eo = prop.end;
      const next: ValueExpr = {
        kind: 'member', object: expr, property: prop.kind === 'string' ? prop.text : prop.raw,
        raw: rawBetween(this.text, so, eo),
      };
      this.spans.set(next, { start: so, end: eo });
      expr = next;
    }
    return expr;
  }

  private parsePostfix(base: ValueExpr): ValueExpr {
    let expr = base;
    for (;;) {
      const tok = this.peek();
      if (!tok) break;
      if (this.isPunct(tok, '.') || this.isPunct(tok, '?.')) {
        this.pos += 1;
        const prop = this.peek();
        if (!prop) break;
        if (prop.kind === 'ident' || prop.kind === 'string' || prop.kind === 'number') {
          this.pos += 1;
          const so = this.spans.get(expr)?.start ?? tok.start;
          const eo = prop.end;
          const next: ValueExpr = {
            kind: 'member', object: expr, property: prop.kind === 'string' ? prop.text : prop.raw,
            raw: rawBetween(this.text, so, eo),
          };
          this.spans.set(next, { start: so, end: eo });
          expr = next;
          continue;
        }
        // computed member / private name: not statically evaluable
        if (this.isPunct(prop, '[')) {
          const close = this.skipBalanced(this.pos, '[', ']');
          const eo = this.tokens[Math.max(0, close - 1)]?.end ?? prop.end;
          const raw = rawBetween(this.text, tok.start, eo);
          expr = { kind: 'opaque', raw, reason: 'computed member access requires runtime evaluation' };
          this.spans.set(expr, { start: tok.start, end: eo });
          this.pos = close;
          continue;
        }
        if (this.isWord(prop, '#') || (prop.kind === 'punct' && prop.text === '#')) {
          this.pos += 1;
          const ident = this.peek();
          if (ident) this.pos += 1;
          expr = this.opaque(rawBetween(this.text, tok.start, ident?.end ?? prop.end), 'private member access');
          continue;
        }
        break;
      }
      if (this.isPunct(tok, '(')) {
        const startOffset = this.spans.get(expr)?.start ?? tok.start;
        const parsed = this.parseArgs();
        const endOffset = this.tokens[Math.max(0, this.pos - 1)]?.end ?? tok.end;
        const next: ValueExpr = {
          kind: 'call', callee: expr, args: parsed.args,
          raw: rawBetween(this.text, startOffset, endOffset),
        };
        this.spans.set(next, { start: startOffset, end: endOffset });
        expr = next;
        continue;
      }
      if (this.isPunct(tok, '?.') && this.isPunct(this.peek(1), '(')) {
        this.pos += 1;
        const startOffset = this.spans.get(expr)?.start ?? tok.start;
        const parsed = this.parseArgs();
        const endOffset = this.tokens[Math.max(0, this.pos - 1)]?.end ?? tok.end;
        const next: ValueExpr = {
          kind: 'call', callee: expr, args: parsed.args,
          raw: rawBetween(this.text, startOffset, endOffset),
        };
        this.spans.set(next, { start: startOffset, end: endOffset });
        expr = next;
        continue;
      }
      if (this.isPunct(tok, '[')) {
        const startOffset = this.spans.get(expr)?.start ?? tok.start;
        const close = this.skipBalanced(this.pos, '[', ']');
        const endOffset = this.tokens[Math.max(0, close - 1)]?.end ?? tok.end;
        expr = { kind: 'opaque', raw: rawBetween(this.text, startOffset, endOffset), reason: 'computed member access requires runtime evaluation' };
        this.pos = close;
        continue;
      }
      if (this.isPunct(tok, '!') && !ASSIGN_OPS.has('!')) {
        // Non-null assertion in TS (`x!`). Only when not followed by `=`.
        const next = this.peek(1);
        if (!this.isPunct(next, '=')) {
          this.pos += 1;
          continue;
        }
      }
      if ((this.isPunct(tok, '++') || this.isPunct(tok, '--'))) {
        const so = this.spans.get(expr)?.start ?? tok.start;
        const eo = tok.end;
        this.pos += 1;
        expr = { kind: 'opaque', raw: rawBetween(this.text, so, eo), reason: 'update expression requires runtime evaluation' };
        this.spans.set(expr, { start: so, end: eo });
        continue;
      }
      if (this.isWord(tok, 'as') || this.isWord(tok, 'satisfies')) {
        this.pos += 1;
        // Skip the asserted type conservatively.
        const skipStart = this.pos;
        let depth = 0;
        while (this.pos < this.to) {
          const t = this.tokens[this.pos]!;
          if (t.kind === 'punct') {
            if (t.text === '<' || t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
            else if (t.text === '>' || t.text === ')' || t.text === ']' || t.text === '}') {
              if (depth === 0) break;
              depth -= 1;
            } else if (depth === 0 && [',', ';', '?', ':', '&&', '||', '+', '-', '*', '/', '%', '==', '===', '!=', '!=='].includes(t.text)) break;
          } else if (depth === 0 && (t.kind === 'ident' && ['as', 'satisfies'].includes(t.text))) {
            break;
          }
          this.pos += 1;
        }
        if (this.pos === skipStart) break;
        continue;
      }
      break;
    }
    return expr;
  }

  private skipBalanced(openIdx: number, open: string, close: string): number {
    let depth = 0;
    for (let i = openIdx; i < this.to; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'punct') continue;
      if (t.text === open) depth += 1;
      else if (t.text === close) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    return this.to;
  }

  private parseArgs(): { args: ValueExpr[] } {
    this.pos += 1; // consume '('
    const args: ValueExpr[] = [];
    if (this.isPunct(this.peek(), ')')) { this.pos += 1; return { args }; }
    let guard = 0;
    while (this.pos < this.to && guard < 10000) {
      guard += 1;
      if (this.isPunct(this.peek(), '...')) {
        // spread: record as opaque arg
        const startIdx = this.pos;
        this.pos += 1;
        const inner = this.parseConditional();
        args.push(this.opaque(rawBetween(this.text, this.tokens[startIdx]!.start, this.spans.get(inner)?.end ?? this.tokens[startIdx]!.end), 'spread argument'));
      } else {
        args.push(this.parseConditional());
      }
      if (this.isPunct(this.peek(), ',')) { this.pos += 1; continue; }
      if (this.isPunct(this.peek(), ')')) { this.pos += 1; break; }
      // Unparseable arg: skip to next comma/')
      if (this.pos < this.to) {
        const bad = this.tokens[this.pos]!;
        if (bad.kind === 'punct' && (bad.text === ')' || bad.text === ',')) continue;
        this.pos += 1;
      } else break;
    }
    return { args };
  }

  private parsePrimary(): ValueExpr {
    const tok = this.peek();
    if (!tok) return this.opaque('', 'expression is incomplete');
    const startIdx = this.pos;
    if (tok.kind === 'number') {
      this.pos += 1;
      const value = tok.value;
      if (value === undefined) {
        const expr: ValueExpr = { kind: 'opaque', raw: tok.raw, reason: 'numeric literal could not be parsed' };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      const expr: ValueExpr = typeof value === 'bigint'
        ? { kind: 'literal', lit: 'bigint', value, raw: tok.raw }
        : { kind: 'literal', lit: 'number', value, raw: tok.raw };
      this.spans.set(expr, { start: tok.start, end: tok.end });
      return expr;
    }
    if (tok.kind === 'string') {
      this.pos += 1;
      if (tok.value === undefined) {
        const expr: ValueExpr = { kind: 'opaque', raw: tok.raw, reason: 'string literal could not be decoded' };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      const expr: ValueExpr = { kind: 'literal', lit: 'string', value: tok.value, raw: tok.raw };
      this.spans.set(expr, { start: tok.start, end: tok.end });
      return expr;
    }
    if (tok.kind === 'template') {
      this.pos += 1;
      if (!tok.templateHasInterpolation) {
        if (tok.value === undefined) {
          const expr: ValueExpr = { kind: 'opaque', raw: tok.raw, reason: 'template literal could not be decoded' };
          this.spans.set(expr, { start: tok.start, end: tok.end });
          return expr;
        }
        const expr: ValueExpr = { kind: 'literal', lit: 'string', value: tok.value, raw: tok.raw };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      const quasis = tok.templateQuasis ?? [];
      const exprs: ValueExpr[] = [];
      for (const inner of (tok.templateExprs ?? [])) {
        if (!inner.length) { exprs.push({ kind: 'opaque', raw: '', reason: 'empty template expression' }); continue; }
        const sub = new TsExprParser(inner, 0, inner.length, this.text);
        exprs.push(sub.parse());
      }
      const expr: ValueExpr = { kind: 'template', quasis, exprs, raw: tok.raw };
      this.spans.set(expr, { start: tok.start, end: tok.end });
      return expr;
    }
    if (tok.kind === 'regex') {
      this.pos += 1;
      const expr: ValueExpr = { kind: 'opaque', raw: tok.raw, reason: 'regular-expression literal' };
      this.spans.set(expr, { start: tok.start, end: tok.end });
      return expr;
    }
    if (tok.kind === 'punct' && tok.text === '(') {
      this.pos += 1;
      // Arrow function or parenthesised expression; an arrow is not a constant.
      if (this.looksLikeArrowFrom(startIdx)) {
        this.pos = startIdx;
        const end = this.skipArrow(startIdx);
        const raw = rawBetween(this.text, tok.start, this.tokens[Math.max(startIdx, end - 1)]?.end ?? tok.end);
        this.pos = end;
        const expr: ValueExpr = { kind: 'opaque', raw, reason: 'arrow function expression' };
        this.spans.set(expr, { start: tok.start, end: this.tokens[Math.max(startIdx, end - 1)]?.end ?? tok.end });
        return expr;
      }
      const inner = this.parseConditional();
      if (this.isPunct(this.peek(), ')')) this.pos += 1;
      this.spans.set(inner, this.spans.get(inner) ?? { start: tok.start, end: tok.end });
      return inner;
    }
    if (tok.kind === 'punct' && tok.text === '[') {
      this.pos += 1;
      const items: ValueExpr[] = [];
      if (this.isPunct(this.peek(), ']')) {
        this.pos += 1;
        const expr: ValueExpr = { kind: 'array', items, raw: '[]' };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      let guard = 0;
      while (this.pos < this.to && guard < 5000) {
        guard += 1;
        if (this.isPunct(this.peek(), ']')) { this.pos += 1; break; }
        if (this.isPunct(this.peek(), ',')) { this.pos += 1; continue; }
        if (this.isPunct(this.peek(), '...')) {
          const spread = this.peek()!;
          this.pos += 1;
          const inner = this.parseConditional();
          items.push(this.opaque(rawBetween(this.text, spread.start, this.spans.get(inner)?.end ?? spread.end), 'spread element'));
        } else {
          items.push(this.parseConditional());
        }
        if (this.isPunct(this.peek(), ',')) this.pos += 1;
        else if (!this.isPunct(this.peek(), ']')) { this.pos += 1; }
      }
      const endOffset = this.tokens[Math.max(startIdx, this.pos - 1)]?.end ?? tok.end;
      const expr: ValueExpr = { kind: 'array', items, raw: rawBetween(this.text, tok.start, endOffset) };
      this.spans.set(expr, { start: tok.start, end: endOffset });
      return expr;
    }
    if (tok.kind === 'punct' && tok.text === '{') {
      this.pos += 1;
      const properties: Array<{ key: string; value: ValueExpr }> = [];
      let opaqueReason: string | null = null;
      let guard = 0;
      while (this.pos < this.to && guard < 5000) {
        guard += 1;
        if (this.isPunct(this.peek(), '}')) { this.pos += 1; break; }
        if (this.isPunct(this.peek(), ',')) { this.pos += 1; continue; }
        if (this.isPunct(this.peek(), '...')) {
          opaqueReason = 'object spread requires runtime evaluation';
          // skip to matching comma/}
          this.pos += 1;
          const inner = this.parseConditional();
          void inner;
          if (this.isPunct(this.peek(), ',')) this.pos += 1;
          continue;
        }
        const keyTok = this.peek();
        if (!keyTok) break;
        if (keyTok.kind !== 'ident' && keyTok.kind !== 'string' && keyTok.kind !== 'number') {
          opaqueReason = `unsupported object key "${keyTok.raw}"`;
          this.pos += 1;
          continue;
        }
        this.pos += 1;
        const key = keyTok.kind === 'string' ? String(keyTok.value ?? keyTok.text) : keyTok.raw;
        if (this.isPunct(this.peek(), ':')) {
          this.pos += 1;
          const value = this.parseConditional();
          properties.push({ key, value });
        } else if (this.isPunct(this.peek(), ',') || this.isPunct(this.peek(), '}')) {
          // Shorthand property `{ foo }`
          const value: ValueExpr = {
            kind: 'ident', name: keyTok.raw, raw: keyTok.raw,
          };
          this.spans.set(value, { start: keyTok.start, end: keyTok.end });
          properties.push({ key, value });
        } else if (this.isPunct(this.peek(), '(')) {
          opaqueReason = 'object method requires runtime evaluation';
          this.pos = this.skipBalanced(this.pos, '(', ')');
          if (this.isPunct(this.peek(), '{')) {
            this.pos = this.skipBalanced(this.pos, '{', '}');
          }
        } else {
          opaqueReason = 'unsupported object literal entry';
          this.pos += 1;
        }
        if (this.isPunct(this.peek(), ',')) this.pos += 1;
      }
      const endOffset = this.tokens[Math.max(startIdx, this.pos - 1)]?.end ?? tok.end;
      const raw = rawBetween(this.text, tok.start, endOffset);
      if (opaqueReason) {
        const expr: ValueExpr = { kind: 'opaque', raw, reason: opaqueReason };
        this.spans.set(expr, { start: tok.start, end: endOffset });
        return expr;
      }
      const expr: ValueExpr = { kind: 'object', properties, raw };
      this.spans.set(expr, { start: tok.start, end: endOffset });
      return expr;
    }
    if (tok.kind === 'ident') {
      if (tok.text === 'true' || tok.text === 'false') {
        this.pos += 1;
        const expr: ValueExpr = { kind: 'literal', lit: 'boolean', value: tok.text === 'true', raw: tok.text };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      if (tok.text === 'null') {
        this.pos += 1;
        const expr: ValueExpr = { kind: 'literal', lit: 'null', value: null, raw: 'null' };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      if (tok.text === 'function' || tok.text === 'class') {
        // function/class expression: not a constant value
        const end = this.skipExpressionAtom(startIdx);
        const raw = rawBetween(this.text, tok.start, this.tokens[Math.max(startIdx, end - 1)]?.end ?? tok.end);
        this.pos = end;
        const expr: ValueExpr = { kind: 'opaque', raw, reason: `${tok.text} expression` };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      if (tok.text === 'async' && (this.isWord(this.peek(1), 'function') || this.isPunct(this.peek(1), '('))) {
        const end = this.skipExpressionAtom(startIdx);
        const raw = rawBetween(this.text, tok.start, this.tokens[Math.max(startIdx, end - 1)]?.end ?? tok.end);
        this.pos = end;
        const expr: ValueExpr = { kind: 'opaque', raw, reason: 'async function expression' };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      this.pos += 1;
      // Single-parameter arrow: `x => ...`
      if (this.isPunct(this.peek(), '=>')) {
        const end = this.skipArrow(startIdx);
        const raw = rawBetween(this.text, tok.start, this.tokens[Math.max(startIdx, end - 1)]?.end ?? tok.end);
        this.pos = end;
        const expr: ValueExpr = { kind: 'opaque', raw, reason: 'arrow function expression' };
        this.spans.set(expr, { start: tok.start, end: tok.end });
        return expr;
      }
      const expr: ValueExpr = { kind: 'ident', name: tok.text, raw: tok.text };
      this.spans.set(expr, { start: tok.start, end: tok.end });
      return expr;
    }
    // Anything else: opaque
    this.pos += 1;
    const expr: ValueExpr = { kind: 'opaque', raw: tok.raw, reason: `unsupported expression token "${tok.raw}"` };
    this.spans.set(expr, { start: tok.start, end: tok.end });
    return expr;
  }

  private looksLikeArrowFrom(startIdx: number): boolean {
    const endParen = this.findMatching(startIdx, '(', ')');
    if (endParen < 0) return false;
    const after = this.tokens[endParen + 1];
    if (after && after.kind === 'punct' && after.text === '=>') return true;
    if (after && after.kind === 'punct' && after.text === ':' && this.tokens[startIdx + 1]?.kind !== 'punct') {
      // `(x): Ret => ...`
      let i = endParen + 1;
      let depth = 0;
      while (i < this.to) {
        const t = this.tokens[i]!;
        if (t.kind === 'punct') {
          if (t.text === '<' || t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
          else if (t.text === '>' || t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
          else if (t.text === '=>' && depth === 0) return true;
        }
        i += 1;
      }
    }
    return false;
  }

  private findMatching(openIdx: number, open: string, close: string): number {
    let depth = 0;
    for (let i = openIdx; i < this.to; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'punct') continue;
      if (t.text === open) depth += 1;
      else if (t.text === close) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  private skipArrow(startIdx: number): number {
    // Find the `=>`, then skip a braced body or an expression body.
    let i = startIdx;
    while (i < this.to) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct' && t.text === '=>') break;
      if (t.kind === 'punct' && (t.text === ';' || t.text === ',')) break;
      i += 1;
    }
    if (i >= this.to || this.tokens[i]!.text !== '=>') return this.skipExpressionAtom(startIdx);
    i += 1;
    if (i < this.to && this.tokens[i]!.kind === 'punct' && this.tokens[i]!.text === '{') {
      const close = this.findMatching(i, '{', '}');
      return close < 0 ? this.to : close + 1;
    }
    // Expression body: consume until a delimiter at depth 0.
    let depth = 0;
    while (i < this.to) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') {
          if (depth === 0) return i;
          depth -= 1;
        } else if (depth === 0 && (t.text === ',' || t.text === ';')) return i;
      }
      i += 1;
    }
    return this.to;
  }

  private skipExpressionAtom(startIdx: number): number {
    let i = startIdx;
    let depth = 0;
    while (i < this.to) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') {
          if (depth === 0) return i;
          depth -= 1;
        } else if (depth === 0 && (t.text === ',' || t.text === ';')) return i;
      }
      i += 1;
    }
    return this.to;
  }
}

function parseValueExpr(tokens: readonly JsToken[], from: number, to: number, text: string): ValueExpr {
  return new TsExprParser(tokens as JsToken[], from, to, text).parse();
}

/* ------------------------------ TS/JS parser ------------------------------- */

interface PendingExport {
  default: boolean;
  typeOnly?: boolean;
}

interface ParamParseResult {
  params: ParamInfo[];
  endIdx: number;
}

class TsParser {
  readonly symbols: SymbolDef[] = [];
  readonly imports: ImportRecord[] = [];
  readonly exports: ExportSpec[] = [];
  readonly scopes: ScopeNode[] = [];
  readonly refs: RefRecord[] = [];
  readonly assignments: AssignmentRecord[] = [];
  readonly warnings: string[] = [];
  readonly typeRanges: Array<{ start: number; end: number }> = [];
  readonly skipRefRanges: Array<{ start: number; end: number }> = [];
  readonly specialBraces = new Set<number>();
  readonly handledArrows = new Set<number>();
  readonly bracketMatch = new Map<number, number>();
  readonly scopeIdByStart = new Map<string, string>();
  readonly moduleScopeId: string;
  private readonly symbolByStart = new Map<number, SymbolDef>();
  private readonly declNameOffsets = new Set<number>();
  private readonly pendingDecorators: string[] = [];

  constructor(
    readonly file: string,
    readonly lang: LanguageId,
    readonly text: string,
    readonly starts: readonly number[],
    readonly tokens: JsToken[],
  ) {
    this.moduleScopeId = this.addScope('module', 0, text.length);
  }

  private lc(offset: number): { line: number; column: number } {
    return lineColAt(this.starts, offset);
  }

  private addScope(kind: ScopeNode['kind'], start: number, end: number): string {
    const id = `${this.file}#scope:${kind}:${start}:${end}`;
    if (!this.scopes.some((s) => s.id === id)) {
      this.scopes.push({ id, kind, start, end, parentId: null });
    }
    return id;
  }

  private addSymbol(input: {
    name: string;
    kind: SymbolKind;
    nameStart: number;
    nameEnd: number;
    start?: number;
    end?: number;
    scopeAnchor?: number;
    exported?: boolean;
    defaultExport?: boolean;
    visibility?: SymbolDef['visibility'];
    isConst?: boolean;
    isStatic?: boolean;
    isAbstract?: boolean;
    isReadonly?: boolean;
    isAsync?: boolean;
    isGenerator?: boolean;
    isArrow?: boolean;
    hasBody?: boolean;
    isVar?: boolean;
    signature?: Signature;
    declaredType?: string;
    initializer?: string;
    initExpr?: ValueExpr;
    decorators?: string[];
    extendsNames?: string[];
    implementsNames?: string[];
    ownerClassId?: string;
    ownerNamespaceId?: string;
    importSpecifier?: string;
    importName?: string;
    isNamespaceImport?: boolean;
    importTypeOnly?: boolean;
    enumIndex?: number;
    ownerEnumId?: string;
    destructured?: boolean;
    expressionBinding?: boolean;
    note?: string;
    pythonAssignmentCount?: number;
  }): SymbolDef {
    const lineCol = this.lc(input.nameStart);
    const endLineCol = this.lc(Math.max(input.nameStart, (input.end ?? input.nameEnd) - 1));
    const lineText = lineTextAt(this.text, this.starts, lineCol.line);
    const sym: SymbolDef = {
      id: makeId(this.file, input.name, input.nameStart, input.kind),
      name: input.name,
      kind: input.kind,
      file: this.file,
      lang: this.lang,
      line: lineCol.line,
      column: lineCol.column,
      endLine: endLineCol.line,
      endColumn: endLineCol.column,
      nameStart: input.nameStart,
      nameEnd: input.nameEnd,
      start: input.start ?? input.nameStart,
      end: input.end ?? input.nameEnd,
      scopeAnchor: input.scopeAnchor ?? input.nameStart,
      exported: input.exported ?? false,
      ...(input.defaultExport !== undefined ? { defaultExport: input.defaultExport } : {}),
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.isConst !== undefined ? { isConst: input.isConst } : {}),
      ...(input.isStatic !== undefined ? { isStatic: input.isStatic } : {}),
      ...(input.isAbstract !== undefined ? { isAbstract: input.isAbstract } : {}),
      ...(input.isReadonly !== undefined ? { isReadonly: input.isReadonly } : {}),
      ...(input.isAsync !== undefined ? { isAsync: input.isAsync } : {}),
      ...(input.isGenerator !== undefined ? { isGenerator: input.isGenerator } : {}),
      ...(input.isArrow !== undefined ? { isArrow: input.isArrow } : {}),
      ...(input.hasBody !== undefined ? { hasBody: input.hasBody } : {}),
      ...(input.isVar !== undefined ? { isVar: input.isVar } : {}),
      ...(input.signature ? { signature: input.signature } : {}),
      ...(input.declaredType !== undefined ? { declaredType: input.declaredType } : {}),
      ...(input.initializer !== undefined ? { initializer: input.initializer } : {}),
      ...(input.initExpr ? { initExpr: input.initExpr } : {}),
      ...(input.decorators && input.decorators.length ? { decorators: input.decorators.slice() } : {}),
      ...(input.extendsNames && input.extendsNames.length ? { extendsNames: input.extendsNames } : {}),
      ...(input.implementsNames && input.implementsNames.length ? { implementsNames: input.implementsNames } : {}),
      ...(input.ownerClassId ? { ownerClassId: input.ownerClassId } : {}),
      ...(input.ownerNamespaceId ? { ownerNamespaceId: input.ownerNamespaceId } : {}),
      ...(input.importSpecifier !== undefined ? { importSpecifier: input.importSpecifier } : {}),
      ...(input.importName !== undefined ? { importName: input.importName } : {}),
      ...(input.isNamespaceImport !== undefined ? { isNamespaceImport: input.isNamespaceImport } : {}),
      ...(input.importTypeOnly !== undefined ? { importTypeOnly: input.importTypeOnly } : {}),
      ...(input.enumIndex !== undefined ? { enumIndex: input.enumIndex } : {}),
      ...(input.ownerEnumId ? { ownerEnumId: input.ownerEnumId } : {}),
      ...(input.destructured !== undefined ? { destructured: input.destructured } : {}),
      ...(input.expressionBinding !== undefined ? { expressionBinding: input.expressionBinding } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.pythonAssignmentCount !== undefined ? { pythonAssignmentCount: input.pythonAssignmentCount } : {}),
      sourceLine: lineText,
    };
    this.symbols.push(sym);
    this.symbolByStart.set(sym.nameStart, sym);
    this.declNameOffsets.add(sym.nameStart);
    return sym;
  }

  precomputeBrackets(): void {
    const stack: number[] = [];
    const pairs: Record<string, string> = { '}': '{', ')': '(', ']': '[' };
    for (let i = 0; i < this.tokens.length; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'punct') continue;
      if (t.text === '{' || t.text === '(' || t.text === '[') stack.push(i);
      else if (t.text === '}' || t.text === ')' || t.text === ']') {
        const want = pairs[t.text]!;
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          const open = stack[k]!;
          if (this.tokens[open]!.text === want) {
            this.bracketMatch.set(open, i);
            this.bracketMatch.set(i, open);
            stack.length = k;
            break;
          }
        }
      }
    }
  }

  private closeOf(openIdx: number): number | undefined {
    return this.bracketMatch.get(openIdx);
  }

  private isPunct(idx: number, text: string): boolean {
    const t = this.tokens[idx];
    return !!t && t.kind === 'punct' && t.text === text;
  }

  private isWord(idx: number, text: string): boolean {
    const t = this.tokens[idx];
    return !!t && t.kind === 'ident' && t.text === text;
  }

  private raw(fromIdx: number, toIdx: number): string {
    const a = this.tokens[fromIdx];
    const b = this.tokens[Math.max(fromIdx, toIdx - 1)];
    if (!a || !b) return '';
    return this.text.slice(a.start, b.end);
  }

  private markTypeRange(startOffset: number, endOffset: number): void {
    if (endOffset > startOffset) this.typeRanges.push({ start: startOffset, end: endOffset });
  }

  private isStatementStart(idx: number): boolean {
    const prev = this.tokens[idx - 1];
    if (!prev) return true;
    if (prev.kind === 'punct' && [';', '{', '}'].includes(prev.text)) return true;
    const cur = this.tokens[idx];
    if (cur && prev.line < cur.line) {
      if (prev.kind === 'punct' && ['=', '+', '-', '*', '/', '%', '&&', '||', '??', '?', ':', ',', '.', '?.', '=>', '(', '[', '<', '>', '==', '===', '!=', '!==', '+='].includes(prev.text)) return false;
      if (prev.kind === 'ident' && ['return', 'throw', 'new', 'await', 'yield', 'typeof', 'void', 'delete', 'in', 'of', 'as', 'extends', 'implements', 'from', 'import', 'export', 'default', 'const', 'let', 'var', 'function', 'class', 'interface', 'type', 'enum', 'namespace', 'module', 'public', 'private', 'protected', 'static', 'readonly', 'abstract', 'async', 'get', 'set', 'declare'].includes(prev.text)) return false;
      return true;
    }
    return false;
  }

  /** Find the end token index (inclusive) of a simple statement starting at `from`. */
  private statementEnd(from: number, limit: number): number {
    let depth = 0;
    for (let i = from; i < limit; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') {
          if (depth === 0) return i - 1;
          depth -= 1;
        } else if (t.text === ';' && depth === 0) return i;
      }
      if (depth === 0 && i > from && t.kind === 'punct' && t.text === ';') return i;
    }
    return limit - 1;
  }

  parse(): void {
    this.parseRange(0, this.tokens.length, { importsAllowed: true });
  }

  private parseRange(startIdx: number, endIdx: number, ctx: { importsAllowed: boolean; ownerClassId?: string; ownerNamespaceId?: string }): void {
    let i = startIdx;
    let pendingExport: PendingExport | null = null;
    let pendingAsync = false;
    let pendingAbstract = false;
    let pendingTypeOnly = false;
    let pendingExportFrom: string | null = null;
    void pendingExportFrom;

    const resetPending = () => {
      pendingExport = null;
      pendingAsync = false;
      pendingAbstract = false;
      pendingTypeOnly = false;
      this.pendingDecorators.length = 0;
    };

    while (i < endIdx) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct' && t.text === ';') { i += 1; continue; }
      if (t.kind === 'punct' && t.text === '@') {
        // Decorator: record raw expression and skip it.
        const start = i;
        i += 1;
        if (this.tokens[i]?.kind === 'ident') {
          i += 1;
          while (this.isPunct(i, '.') && this.tokens[i + 1]?.kind === 'ident') i += 2;
          if (this.isPunct(i, '(')) {
            const close = this.closeOf(i);
            if (close !== undefined) i = close + 1;
          }
        }
        this.pendingDecorators.push(this.raw(start, i));
        continue;
      }
      if (t.kind === 'ident' && t.text === 'declare' && this.isStatementStart(i)) {
        i += 1;
        continue;
      }
      if (t.kind === 'ident' && t.text === 'async' && this.isWord(i + 1, 'function')) {
        pendingAsync = true;
        i += 1;
        continue;
      }
      if (t.kind === 'ident' && t.text === 'abstract' && this.isWord(i + 1, 'class')) {
        pendingAbstract = true;
        i += 1;
        continue;
      }
      if (t.kind === 'ident' && t.text === 'export' && this.isStatementStart(i)) {
        const next = this.tokens[i + 1];
        if (!next) { i += 1; continue; }
        // `export default ...`
        if (next.kind === 'ident' && next.text === 'default') {
          const after = this.tokens[i + 2];
          if (after && after.kind === 'ident' && ['function', 'class', 'interface', 'enum', 'async', 'abstract', 'declare'].includes(after.text)) {
            pendingExport = { default: true };
            i += 2;
            continue;
          }
          // Default expression.
          const exprStart = i + 2;
          const stmtEnd = this.statementEnd(exprStart, endIdx);
          if (exprStart <= stmtEnd) {
            const exprRaw = this.raw(exprStart, stmtEnd + 1);
            const first = this.tokens[exprStart];
            let localName: string | undefined;
            if (first && first.kind === 'ident' && !TS_NON_REF_WORDS.has(first.text) && exprStart === stmtEnd) {
              localName = first.text;
            }
            const lc = this.lc(next.start);
            this.exports.push({
              file: this.file, exportedName: 'default', expression: exprRaw,
              ...(localName ? { localName } : {}),
              line: lc.line, column: lc.column,
            });
            // Scan the expression for arrows/functions/classes and nested declarations.
            this.scanExpressionRange(exprStart, stmtEnd + 1, ctx);
          }
          i = this.statementEnd(exprStart, endIdx) + 1;
          resetPending();
          continue;
        }
        // `export { ... } [from '...']`
        if (next.kind === 'punct' && next.text === '{') {
          const close = this.closeOf(i + 1);
          if (close !== undefined) {
            let j = close + 1;
            let fromSpec: string | null = null;
            if (this.isWord(j, 'from') && this.tokens[j + 1]?.kind === 'string') {
              fromSpec = String(this.tokens[j + 1]!.value ?? '');
              j += 2;
            }
            this.parseExportSpecifiers(i + 1, close, fromSpec);
            if (this.isPunct(j, ';')) j += 1;
            this.skipRefRanges.push({ start: t.start, end: this.tokens[Math.max(i, j - 1)]?.end ?? t.end });
            i = j;
            resetPending();
            continue;
          }
        }
        // `export * [as ns] from '...'`
        if (next.kind === 'punct' && next.text === '*') {
          let j = i + 2;
          let ns: string | null = null;
          if (this.isWord(j, 'as') && this.tokens[j + 1]?.kind === 'ident') {
            ns = this.tokens[j + 1]!.text;
            j += 2;
          }
          if (this.isWord(j, 'from') && this.tokens[j + 1]?.kind === 'string') {
            const spec = String(this.tokens[j + 1]!.value ?? '');
            const lc = this.lc(t.start);
            this.exports.push({
              file: this.file,
              exportedName: ns ?? '*',
              ...(ns ? { importedName: '*' } : {}),
              fromSpecifier: spec,
              isStar: ns ? undefined : true,
              isNamespace: !!ns,
              line: lc.line, column: lc.column,
            });
            j += 2;
          }
          if (this.isPunct(j, ';')) j += 1;
          this.skipRefRanges.push({ start: t.start, end: this.tokens[Math.max(i, j - 1)]?.end ?? t.end });
          i = j;
          resetPending();
          continue;
        }
        // `export type { ... }` / `export type *`
        if (next.kind === 'ident' && next.text === 'type') {
          const after = this.tokens[i + 2];
          if (after && ((after.kind === 'punct' && after.text === '{') || (after.kind === 'punct' && after.text === '*'))) {
            pendingTypeOnly = true;
            i += 2;
            continue;
          }
        }
        // `export = expr` (TS CommonJS-style)
        if (next.kind === 'punct' && next.text === '=') {
          const exprStart = i + 2;
          const stmtEnd = this.statementEnd(exprStart, endIdx);
          const exprRaw = this.raw(exprStart, stmtEnd + 1);
          const lc = this.lc(t.start);
          const first = this.tokens[exprStart];
          const localName = first && first.kind === 'ident' && exprStart === stmtEnd ? first.text : undefined;
          this.exports.push({
            file: this.file, exportedName: 'default', expression: exprRaw,
            ...(localName ? { localName } : {}),
            line: lc.line, column: lc.column, cjs: true,
          });
          this.scanExpressionRange(exprStart, stmtEnd + 1, ctx);
          i = stmtEnd + 1;
          resetPending();
          continue;
        }
        // Otherwise an exported declaration follows.
        pendingExport = { default: false, ...(pendingTypeOnly ? { typeOnly: true } : {}) };
        i += 1;
        continue;
      }
      if (t.kind === 'ident' && t.text === 'import' && this.isStatementStart(i)) {
        const next = this.tokens[i + 1];
        if (next && next.kind === 'punct' && (next.text === '(' || next.text === '.')) {
          // dynamic import() / import.meta: leave for reference scan
          i += 1;
          continue;
        }
        const nextIdx = this.parseImport(i, endIdx, pendingTypeOnly);
        i = nextIdx;
        resetPending();
        continue;
      }
      if (t.kind === 'ident' && t.text === 'function') {
        const nextIdx = this.parseFunction(i, endIdx, {
          exported: pendingExport?.default === false,
          defaultExport: pendingExport?.default === true,
          typeOnly: pendingExport?.typeOnly === true,
          isAsync: pendingAsync,
          expression: false,
          ownerClassId: ctx.ownerClassId,
          ownerNamespaceId: ctx.ownerNamespaceId,
        });
        i = nextIdx;
        resetPending();
        continue;
      }
      if (t.kind === 'ident' && t.text === 'class') {
        const nextIdx = this.parseClass(i, endIdx, {
          exported: pendingExport?.default === false,
          defaultExport: pendingExport?.default === true,
          typeOnly: pendingExport?.typeOnly === true,
          isAbstract: pendingAbstract,
          expression: false,
          ownerNamespaceId: ctx.ownerNamespaceId,
        });
        i = nextIdx;
        resetPending();
        continue;
      }
      if (t.kind === 'ident' && t.text === 'interface') {
        const nextIdx = this.parseInterface(i, endIdx, {
          exported: pendingExport?.default === false,
          defaultExport: pendingExport?.default === true,
          typeOnly: pendingExport?.typeOnly === true,
        });
        i = nextIdx;
        resetPending();
        continue;
      }
      if (t.kind === 'ident' && t.text === 'type' && this.isStatementStart(i) && this.tokens[i + 1]?.kind === 'ident') {
        const after = this.tokens[i + 2];
        if (after && (after.kind === 'punct' && (after.text === '=' || after.text === '<' || after.text === ';'))) {
          const nextIdx = this.parseTypeAlias(i, endIdx, {
            exported: pendingExport?.default === false,
            defaultExport: pendingExport?.default === true,
            typeOnly: pendingExport?.typeOnly === true,
          });
          i = nextIdx;
          resetPending();
          continue;
        }
      }
      if (t.kind === 'ident' && (t.text === 'const' || t.text === 'let' || t.text === 'var')) {
        if (t.text === 'const' && this.isWord(i + 1, 'enum')) {
          const nextIdx = this.parseEnum(i + 1, endIdx, {
            exported: pendingExport?.default === false,
            defaultExport: pendingExport?.default === true,
            typeOnly: pendingExport?.typeOnly === true,
            isConst: true,
            startIdx: i,
          });
          i = nextIdx;
          resetPending();
          continue;
        }
        const nextIdx = this.parseVariable(i, endIdx, {
          exported: pendingExport?.default === false,
          defaultExport: pendingExport?.default === true,
          typeOnly: pendingExport?.typeOnly === true,
          ownerNamespaceId: ctx.ownerNamespaceId,
          ownerClassId: ctx.ownerClassId,
        });
        i = nextIdx;
        resetPending();
        continue;
      }
      if (t.kind === 'ident' && t.text === 'enum') {
        const nextIdx = this.parseEnum(i, endIdx, {
          exported: pendingExport?.default === false,
          defaultExport: pendingExport?.default === true,
          typeOnly: pendingExport?.typeOnly === true,
          isConst: false,
          startIdx: i,
        });
        i = nextIdx;
        resetPending();
        continue;
      }
      if (t.kind === 'ident' && (t.text === 'namespace' || t.text === 'module') && this.isStatementStart(i) && this.tokens[i + 1]?.kind === 'ident') {
        const after = this.tokens[i + 2];
        if (after && (after.kind === 'punct' && (after.text === '{' || after.text === '.') || (after.kind === 'ident' && after.text === 'exports'))) {
          if (!(t.text === 'module' && after.kind === 'punct' && after.text === '.')) {
            const nextIdx = this.parseNamespace(i, endIdx, {
              exported: pendingExport?.default === false,
              defaultExport: pendingExport?.default === true,
              ownerNamespaceId: ctx.ownerNamespaceId,
            });
            i = nextIdx;
            resetPending();
            continue;
          }
        }
      }
      if (t.kind === 'punct' && t.text === '=>') {
        if (!this.handledArrows.has(i)) {
          this.handleArrowAt(i);
        }
        i += 1;
        continue;
      }
      // `exports.foo = ...` / `module.exports = ...` CommonJS exports
      if (t.kind === 'ident' && t.text === 'exports' && this.isPunct(i + 1, '.') && this.tokens[i + 2]?.kind === 'ident') {
        this.parseCjsExport(i, endIdx, ctx);
        i = this.statementEnd(i, endIdx) + 1;
        continue;
      }
      if (t.kind === 'ident' && t.text === 'module' && this.isPunct(i + 1, '.') && this.isWord(i + 2, 'exports')) {
        this.parseCjsExport(i, endIdx, ctx);
        i = this.statementEnd(i, endIdx) + 1;
        continue;
      }
      // `const x = require('...')` is handled in parseVariable; `require(...)` alone is a reference.
      i += 1;
    }
  }

  private parseImport(startIdx: number, endIdx: number, typeOnlyFlag: boolean): number {
    let i = startIdx + 1;
    let typeOnly = typeOnlyFlag;
    if (this.isWord(i, 'type') && !this.isWord(i + 1, 'from') && !this.isPunct(i + 1, ',')) {
      typeOnly = true;
      i += 1;
    }
    const bindings: ImportBinding[] = [];
    let specifier: string | null = null;
    let specIdx = -1;
    // Side-effect import: `import "mod"`
    if (this.tokens[i]?.kind === 'string') {
      specIdx = i;
      specifier = String(this.tokens[i]!.value ?? this.tokens[i]!.text);
      i += 1;
    } else {
      // Parse default / namespace / named bindings until `from`.
      while (i < endIdx) {
        const t = this.tokens[i]!;
        if (t.kind === 'ident' && t.text === 'from') {
          const s = this.tokens[i + 1];
          if (s && s.kind === 'string') {
            specIdx = i + 1;
            specifier = String(s.value ?? s.text);
            i += 2;
          }
          break;
        }
        if (t.kind === 'punct' && t.text === ';') break;
        if (t.kind === 'punct' && t.text === ',') { i += 1; continue; }
        if (t.kind === 'punct' && t.text === '*') {
          // * as ns
          if (this.isWord(i + 1, 'as') && this.tokens[i + 2]?.kind === 'ident') {
            const localTok = this.tokens[i + 2]!;
            bindings.push({
              local: localTok.text, imported: '*', kind: 'namespace',
              ...(typeOnly ? { typeOnly: true } : {}),
              localStart: localTok.start, localEnd: localTok.end,
              localLine: localTok.line, localColumn: localTok.column,
            });
            i += 3;
            continue;
          }
          i += 1;
          continue;
        }
        if (t.kind === 'punct' && t.text === '{') {
          const close = this.closeOf(i);
          if (close === undefined) { i += 1; continue; }
          let j = i + 1;
          while (j < close) {
            if (this.isPunct(j, ',')) { j += 1; continue; }
            let specTypeOnly = typeOnly;
            if (this.isWord(j, 'type') && this.tokens[j + 1]?.kind === 'ident' && !this.isWord(j + 1, 'as')) {
              specTypeOnly = true;
              j += 1;
            }
            const nameTok = this.tokens[j];
            if (!nameTok || nameTok.kind !== 'ident') { j += 1; continue; }
            let localTok = nameTok;
            let importedName = nameTok.text;
            j += 1;
            if (this.isWord(j, 'as') && this.tokens[j + 1]?.kind === 'ident') {
              localTok = this.tokens[j + 1]!;
              j += 2;
            }
            bindings.push({
              local: localTok.text, imported: importedName, kind: 'named',
              ...(specTypeOnly ? { typeOnly: true } : {}),
              localStart: localTok.start, localEnd: localTok.end,
              localLine: localTok.line, localColumn: localTok.column,
            });
          }
          i = close + 1;
          continue;
        }
        if (t.kind === 'ident' && !JS_KEYWORDS.has(t.text)) {
          // Default binding (unless followed by `=`? not in import).
          const localTok = t;
          bindings.push({
            local: localTok.text, imported: 'default', kind: 'default',
            ...(typeOnly ? { typeOnly: true } : {}),
            localStart: localTok.start, localEnd: localTok.end,
            localLine: localTok.line, localColumn: localTok.column,
          });
          i += 1;
          continue;
        }
        i += 1;
      }
    }
    if (specifier === null || specIdx < 0) {
      return Math.min(endIdx, i);
    }
    const lc = this.lc(this.tokens[startIdx]!.start);
    // Create import binding symbols in module scope.
    const record: ImportRecord = {
      file: this.file,
      specifier,
      line: lc.line,
      column: lc.column,
      bindings,
      source: 'esm',
      ...(typeOnly ? { typeOnly: true } : {}),
    };
    for (const b of bindings) {
      const sym = this.addSymbol({
        name: b.local, kind: 'import',
        nameStart: b.localStart, nameEnd: b.localEnd,
        start: b.localStart, end: b.localEnd,
        scopeAnchor: this.tokens[startIdx]!.start,
        exported: false,
        visibility: 'local',
        importSpecifier: specifier,
        importName: b.imported,
        isNamespaceImport: b.kind === 'namespace',
        importTypeOnly: b.typeOnly === true || typeOnly,
      });
      b.symbolId = sym.id;
    }
    this.imports.push(record);
    let end = i;
    if (this.isPunct(end, ';')) end += 1;
    this.skipRefRanges.push({
      start: this.tokens[startIdx]!.start,
      end: this.tokens[Math.max(startIdx, end - 1)]?.end ?? this.tokens[startIdx]!.end,
    });
    return end;
  }

  private parseExportSpecifiers(openIdx: number, closeIdx: number, fromSpec: string | null): void {
    let j = openIdx + 1;
    let typeOnly = false;
    while (j < closeIdx) {
      if (this.isPunct(j, ',')) { j += 1; continue; }
      if (this.isWord(j, 'type') && this.tokens[j + 1]?.kind === 'ident' && !this.isWord(j + 1, 'as')) {
        typeOnly = true;
        j += 1;
      }
      const first = this.tokens[j];
      if (!first || (first.kind !== 'ident' && first.kind !== 'string')) { j += 1; continue; }
      const localName = first.kind === 'ident' ? first.text : String(first.value ?? first.text);
      let exportedName = localName;
      j += 1;
      if (this.isWord(j, 'as')) {
        const alias = this.tokens[j + 1];
        if (alias && (alias.kind === 'ident' || alias.kind === 'string')) {
          exportedName = alias.kind === 'ident' ? alias.text : String(alias.value ?? alias.text);
          j += 2;
        }
      }
      const lc = this.lc(first.start);
      this.exports.push({
        file: this.file,
        exportedName,
        ...(fromSpec ? { fromSpecifier: fromSpec, importedName: localName } : { localName }),
        line: lc.line, column: lc.column,
        ...(typeOnly ? { typeOnly: true } : {}),
      });
      typeOnly = false;
    }
  }

  private parseCjsExport(startIdx: number, endIdx: number, ctx: { importsAllowed: boolean; ownerClassId?: string; ownerNamespaceId?: string }): void {
    let j = startIdx;
    const lc = this.lc(this.tokens[startIdx]!.start);
    if (this.isWord(j, 'exports') && this.isPunct(j + 1, '.') && this.tokens[j + 2]?.kind === 'ident') {
      const nameTok = this.tokens[j + 2]!;
      j += 3;
      if (this.isPunct(j, '=')) {
        const exprStart = j + 1;
        const stmtEnd = this.statementEnd(exprStart, endIdx);
        const exprRaw = this.raw(exprStart, stmtEnd + 1);
        const first = this.tokens[exprStart];
        const localName = first && first.kind === 'ident' && exprStart === stmtEnd ? first.text : undefined;
        this.exports.push({
          file: this.file, exportedName: nameTok.text, expression: exprRaw,
          ...(localName ? { localName } : {}),
          line: lc.line, column: lc.column, cjs: true,
        });
        this.scanExpressionRange(exprStart, stmtEnd + 1, ctx);
      }
      return;
    }
    // module.exports = ...
    if (this.isWord(j, 'module') && this.isPunct(j + 1, '.') && this.isWord(j + 2, 'exports')) {
      j += 3;
      if (this.isPunct(j, '.')) {
        // module.exports.foo = ...
        const nameTok = this.tokens[j + 1];
        if (nameTok && nameTok.kind === 'ident' && this.isPunct(j + 2, '=')) {
          const exprStart = j + 3;
          const stmtEnd = this.statementEnd(exprStart, endIdx);
          const exprRaw = this.raw(exprStart, stmtEnd + 1);
          const first = this.tokens[exprStart];
          const localName = first && first.kind === 'ident' && exprStart === stmtEnd ? first.text : undefined;
          this.exports.push({
            file: this.file, exportedName: nameTok.text, expression: exprRaw,
            ...(localName ? { localName } : {}),
            line: lc.line, column: lc.column, cjs: true,
          });
          this.scanExpressionRange(exprStart, stmtEnd + 1, ctx);
        }
        return;
      }
      if (!this.isPunct(j, '=')) return;
      const exprStart = j + 1;
      const stmtEnd = this.statementEnd(exprStart, endIdx);
      const first = this.tokens[exprStart];
      if (first && first.kind === 'punct' && first.text === '{') {
        const close = this.closeOf(exprStart);
        if (close !== undefined) {
          let k = exprStart + 1;
          while (k < close) {
            if (this.isPunct(k, ',')) { k += 1; continue; }
            const keyTok = this.tokens[k];
            if (!keyTok) break;
            if (keyTok.kind === 'ident' || keyTok.kind === 'string') {
              const keyName = keyTok.kind === 'ident' ? keyTok.text : String(keyTok.value ?? keyTok.text);
              if (this.isPunct(k + 1, ':')) {
                const valTok = this.tokens[k + 2];
                if (valTok && valTok.kind === 'ident') {
                  this.exports.push({
                    file: this.file, exportedName: keyName, localName: valTok.text,
                    line: lc.line, column: lc.column, cjs: true,
                  });
                } else {
                  const vEnd = this.statementEnd(k + 2, close);
                  this.exports.push({
                    file: this.file, exportedName: keyName, expression: this.raw(k + 2, vEnd + 1),
                    line: lc.line, column: lc.column, cjs: true,
                  });
                }
                k = this.statementEnd(k + 2, close) + 1;
                continue;
              }
              // shorthand `{ foo }`
              this.exports.push({
                file: this.file, exportedName: keyName, localName: keyName,
                line: lc.line, column: lc.column, cjs: true,
              });
            }
            k += 1;
          }
        }
        this.scanExpressionRange(exprStart, stmtEnd + 1, ctx);
      } else {
        const exprRaw = this.raw(exprStart, stmtEnd + 1);
        const localName = first && first.kind === 'ident' && exprStart === stmtEnd ? first.text : undefined;
        this.exports.push({
          file: this.file, exportedName: 'default', expression: exprRaw,
          ...(localName ? { localName } : {}),
          line: lc.line, column: lc.column, cjs: true,
        });
        this.scanExpressionRange(exprStart, stmtEnd + 1, ctx);
      }
    }
  }

  /** Parse a region known to be an expression: catch arrows, function/class expressions and nested declarations. */
  private scanExpressionRange(startIdx: number, endIdx: number, ctx: { importsAllowed: boolean; ownerClassId?: string; ownerNamespaceId?: string }): void {
    let i = startIdx;
    while (i < endIdx) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct' && t.text === '=>') {
        if (!this.handledArrows.has(i)) this.handleArrowAt(i);
        i += 1;
        continue;
      }
      if (t.kind === 'ident' && t.text === 'function') {
        i = this.parseFunction(i, endIdx, { expression: true, ownerNamespaceId: ctx.ownerNamespaceId });
        continue;
      }
      if (t.kind === 'ident' && t.text === 'class') {
        i = this.parseClass(i, endIdx, { expression: true, ownerNamespaceId: ctx.ownerNamespaceId });
        continue;
      }
      if (t.kind === 'ident' && (t.text === 'const' || t.text === 'let' || t.text === 'var')) {
        i = this.parseVariable(i, endIdx, { ownerNamespaceId: ctx.ownerNamespaceId, ownerClassId: ctx.ownerClassId });
        continue;
      }
      i += 1;
    }
  }

  /* ---------------------------- generic type syntax ------------------------ */

  private findAngleClose(openIdx: number, limit: number): number {
    let depth = 0;
    for (let i = openIdx; i < limit; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'punct') continue;
      if (t.text === '<') depth += 1;
      else if (t.text === '>') {
        depth -= 1;
        if (depth <= 0) return i;
      } else if (t.text === '>>') {
        depth -= 2;
        if (depth <= 0) return i;
      } else if (t.text === '>>>') {
        depth -= 3;
        if (depth <= 0) return i;
      } else if (depth === 0 && (t.text === ';' || t.text === '{' || t.text === '}')) {
        return -1;
      }
    }
    return -1;
  }

  private parseTypeParamsAt(openIdx: number, limit: number, ownerHint?: { classId?: string; namespaceId?: string }): { endIdx: number; raw: string; names: Array<{ name: string; start: number; end: number; offset: number }> } {
    const closeIdx = this.findAngleClose(openIdx, limit);
    if (closeIdx < 0) return { endIdx: openIdx, raw: '', names: [] };
    const names: Array<{ name: string; start: number; end: number; offset: number }> = [];
    // Split top-level commas and take the first identifier of each parameter.
    let depth = 0;
    let expectName = true;
    for (let i = openIdx + 1; i < closeIdx; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '<') depth += 1;
        else if (t.text === '>') depth -= 1;
        else if (t.text === '>>') depth -= 2;
        else if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (depth === 0 && t.text === ',') expectName = true;
        continue;
      }
      if (depth === 0 && expectName && t.kind === 'ident') {
        if (['const', 'in', 'out'].includes(t.text)) continue;
        names.push({ name: t.text, start: t.start, end: t.end, offset: t.start });
        expectName = false;
      }
    }
    const firstTok = this.tokens[openIdx]!;
    const lastTok = this.tokens[closeIdx]!;
    this.markTypeRange(firstTok.start, lastTok.end);
    for (const n of names) {
      const lc = this.lc(n.start);
      this.addSymbol({
        name: n.name, kind: 'type-parameter',
        nameStart: n.start, nameEnd: n.end,
        start: n.start, end: n.end,
        scopeAnchor: firstTok.start,
        exported: false,
        visibility: 'local',
        ...(ownerHint?.classId ? { ownerClassId: ownerHint.classId } : {}),
        ...(ownerHint?.namespaceId ? { ownerNamespaceId: ownerHint.namespaceId } : {}),
      });
      void lc;
    }
    return {
      endIdx: closeIdx + 1,
      raw: this.text.slice(firstTok.start, lastTok.end),
      names,
    };
  }

  /** Read a type annotation; returns the last token index consumed (exclusive). */
  private readType(startIdx: number, limit: number, stops: Set<string>): { text: string; endIdx: number } {
    let i = startIdx;
    let depth = 0;
    const startTok = this.tokens[startIdx];
    if (!startTok) return { text: '', endIdx: startIdx };
    let lastIdx = startIdx - 1;
    while (i < limit) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        const isStop = depth === 0 && stops.has(t.text);
        if (isStop) break;
        if (t.text === '<' || t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === '>' || t.text === ')' || t.text === ']' || t.text === '}') {
          if (depth === 0) break;
          depth -= 1;
        } else if (t.text === '>>') {
          if (depth >= 2) depth -= 2;
          else if (depth === 1) { depth = 0; }
          else break;
        }
      }
      // ASI: a type annotation does not usually span a line break at depth 0
      // unless the previous token is an operator.
      if (i > startIdx && depth === 0 && t.line > this.tokens[i - 1]!.line) {
        const prev = this.tokens[i - 1]!;
        const continues = prev.kind === 'punct' && ['|', '&', '<', ',', '(', ':', '?', '=>', '.'].includes(prev.text);
        if (!continues && !(t.kind === 'punct' && ['|', '&', '>', ')', ']', '}'].includes(t.text))) break;
      }
      lastIdx = i;
      i += 1;
    }
    const lastTok = this.tokens[lastIdx];
    if (!lastTok) return { text: '', endIdx: startIdx };
    const text = this.text.slice(startTok.start, lastTok.end).trim();
    this.markTypeRange(startTok.start, lastTok.end);
    return { text, endIdx: lastIdx + 1 };
  }

  /* ------------------------------- parameters ------------------------------ */

  private collectPatternBindings(openIdx: number, closeIdx: number): Array<{ name: string; start: number; end: number }> {
    const out: Array<{ name: string; start: number; end: number }> = [];
    const seen = new Set<string>();
    const isObject = this.tokens[openIdx]!.text === '{';
    let depth = 0;
    for (let i = openIdx + 1; i < closeIdx; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        continue;
      }
      if (t.kind !== 'ident') continue;
      const prev = this.tokens[i - 1];
      const next = this.tokens[i + 1];
      if (t.text === 'const' || t.text === 'let' || t.text === 'var') continue;
      if (depth > 0 && isObject) continue;
      // In an object pattern `{ key: local }` the binding is `local`, and `{ local }` binds `local`.
      const isKey = isObject && next && next.kind === 'punct' && next.text === ':'
        && prev && (prev.kind === 'punct' && (prev.text === '{' || prev.text === ','));
      if (isKey) continue;
      // Default value expressions are not binding names; skip identifiers after `=`.
      let afterEq = false;
      for (let k = i - 1; k > openIdx; k -= 1) {
        const p = this.tokens[k]!;
        if (p.kind === 'punct' && (p.text === ',' || p.text === ';' || p.text === '{' || p.text === '}')) break;
        if (p.kind === 'punct' && p.text === '=') { afterEq = true; break; }
      }
      if (afterEq) continue;
      const key = `${t.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Rest element `...rest`
      out.push({ name: t.text, start: t.start, end: t.end });
    }
    return out;
  }

  private parseParamList(
    openIdx: number,
    closeIdx: number,
    opts: {
      createSymbols: boolean;
      ownerClassId?: string;
      ownerNamespaceId?: string;
      scopeAnchor?: number;
      isConstructor?: boolean;
      visibility?: SymbolDef['visibility'];
    },
  ): ParamParseResult {
    const params: ParamInfo[] = [];
    const segments: Array<{ from: number; to: number }> = [];
    let segStart = openIdx + 1;
    let depth = 0;
    let angle = 0;
    for (let k = openIdx + 1; k < closeIdx; k += 1) {
      const t = this.tokens[k]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (t.text === '<') angle += 1;
        else if (t.text === '>') angle = Math.max(0, angle - 1);
        else if (t.text === '>>') angle = Math.max(0, angle - 2);
        else if (t.text === ',' && depth === 0 && angle === 0) {
          segments.push({ from: segStart, to: k - 1 });
          segStart = k + 1;
        }
      }
    }
    if (segStart <= closeIdx - 1) segments.push({ from: segStart, to: closeIdx - 1 });

    for (const seg of segments) {
      if (seg.from > seg.to) continue;
      let k = seg.from;
      // Skip decorators on parameters.
      while (k <= seg.to && this.isPunct(k, '@')) {
        k += 1;
        if (this.tokens[k]?.kind === 'ident') k += 1;
        while (this.isPunct(k, '.') && this.tokens[k + 1]?.kind === 'ident') k += 2;
        if (this.isPunct(k, '(')) {
          const cl = this.closeOf(k);
          if (cl !== undefined) k = cl + 1;
        }
      }
      let visibility: SymbolDef['visibility'] | undefined = opts.visibility;
      let isReadonly = false;
      let isParamProperty = false;
      for (;;) {
        const t = this.tokens[k];
        if (!t || t.kind !== 'ident') break;
        if (['public', 'private', 'protected'].includes(t.text)) {
          visibility = t.text as SymbolDef['visibility'];
          isParamProperty = true;
          k += 1;
          continue;
        }
        if (t.text === 'readonly') { isReadonly = true; isParamProperty = true; k += 1; continue; }
        if (t.text === 'override') { k += 1; continue; }
        break;
      }
      let rest = false;
      if (this.isPunct(k, '...')) { rest = true; k += 1; }
      const first = this.tokens[k];
      if (!first || k > seg.to) continue;
      if (first.kind === 'ident' && first.text === 'this') {
        // TypeScript `this` parameter: a type annotation only.
        k += 1;
        if (this.isPunct(k, ':')) {
          const rt = this.readType(k + 1, seg.to + 1, new Set());
          void rt;
          k = rt.endIdx;
        }
        continue;
      }
      let paramName = '';
      let bindings: Array<{ name: string; start: number; end: number }> = [];
      if (first.kind === 'ident') {
        paramName = first.text;
        bindings = [{ name: first.text, start: first.start, end: first.end }];
        k += 1;
      } else if (first.kind === 'punct' && (first.text === '{' || first.text === '[')) {
        const close = this.bracketMatch.get(k);
        if (close === undefined || close > seg.to) { k = seg.to + 1; continue; }
        paramName = this.text.slice(first.start, this.tokens[close]!.end);
        bindings = this.collectPatternBindings(k, close);
        k = close + 1;
      } else {
        k += 1;
        continue;
      }
      let optional = false;
      if (this.isPunct(k, '?')) { optional = true; k += 1; }
      let typeText: string | undefined;
      if (this.isPunct(k, ':')) {
        const rt = this.readType(k + 1, seg.to + 1, new Set(['=', ',']));
        typeText = rt.text || undefined;
        k = rt.endIdx;
      }
      let hasDefault = false;
      let defaultText: string | undefined;
      if (this.isPunct(k, '=')) {
        hasDefault = true;
        const exprStart = k + 1;
        const exprRaw = this.raw(exprStart, seg.to + 1);
        defaultText = exprRaw.trim();
        // Scan defaults for nested arrow scopes/function expressions.
        this.scanExpressionRange(exprStart, seg.to + 1, { importsAllowed: false });
        k = seg.to + 1;
      }
      const nameTok = first;
      const lc = this.lc(nameTok.start);
      params.push({
        name: paramName,
        ...(typeText ? { type: typeText } : {}),
        ...(optional ? { optional: true } : {}),
        ...(rest ? { rest: true } : {}),
        ...(hasDefault ? { hasDefault: true, defaultText } : {}),
        line: lc.line,
        column: lc.column,
      });
      if (opts.createSymbols) {
        for (const b of bindings) {
          const paramSym = this.addSymbol({
            name: b.name, kind: 'parameter',
            nameStart: b.start, nameEnd: b.end,
            start: b.start, end: b.end,
            scopeAnchor: opts.scopeAnchor ?? this.tokens[openIdx]!.start,
            exported: false,
            visibility: visibility ?? 'local',
            ...(typeText ? { declaredType: typeText } : {}),
            ...(rest ? { note: 'rest parameter' } : {}),
            ...(bindings.length > 1 ? { destructured: true } : {}),
            ...(opts.isConstructor && isParamProperty ? { ownerClassId: opts.ownerClassId, isReadonly, note: 'constructor parameter property' } : {}),
          });
          void paramSym;
          if (opts.isConstructor && isParamProperty && opts.ownerClassId) {
            this.addSymbol({
              name: b.name, kind: 'property',
              nameStart: b.start, nameEnd: b.end,
              start: b.start, end: b.end,
              scopeAnchor: b.start,
              exported: false,
              visibility: visibility ?? 'public',
              isReadonly,
              declaredType: typeText,
              ownerClassId: opts.ownerClassId,
              note: 'constructor parameter property',
            });
          }
        }
      }
    }
    return { params, endIdx: closeIdx + 1 };
  }

  /* -------------------------------- functions ------------------------------ */

  private findFunctionBodyOrSemi(startIdx: number, limit: number): { bodyOpen: number | null; semiIdx: number; returnType?: string; endHeader: number } {
    // Called after the parameter list; read optional return type then locate `{` or `;`.
    let i = startIdx;
    let returnType: string | undefined;
    if (this.isPunct(i, ':')) {
      const rt = this.readType(i + 1, limit, new Set(['{', ';', '=>']));
      returnType = rt.text || undefined;
      i = rt.endIdx;
    }
    if (this.isPunct(i, '{')) return { bodyOpen: i, semiIdx: -1, ...(returnType ? { returnType } : {}), endHeader: i };
    if (this.isPunct(i, ';')) return { bodyOpen: null, semiIdx: i, ...(returnType ? { returnType } : {}), endHeader: i };
    return { bodyOpen: null, semiIdx: -1, ...(returnType ? { returnType } : {}), endHeader: i };
  }

  private parseFunction(
    startIdx: number,
    endIdx: number,
    opts: {
      exported?: boolean;
      defaultExport?: boolean;
      typeOnly?: boolean;
      isAsync?: boolean;
      expression?: boolean;
      ownerClassId?: string;
      ownerNamespaceId?: string;
      forceName?: string;
    },
  ): number {
    let j = startIdx + 1;
    let generator = false;
    if (this.isPunct(j, '*')) { generator = true; j += 1; }
    let nameTok: JsToken | undefined;
    if (this.tokens[j]?.kind === 'ident' && !JS_KEYWORDS.has(this.tokens[j]!.text)) {
      nameTok = this.tokens[j];
      j += 1;
    }
    const isAsync = opts.isAsync ?? (this.tokens[startIdx - 1]?.kind === 'ident' && this.tokens[startIdx - 1]!.text === 'async');
    const symbolStart = startIdx > 0 && this.tokens[startIdx - 1]?.kind === 'ident' && this.tokens[startIdx - 1]!.text === 'async'
      ? this.tokens[startIdx - 1]!.start
      : this.tokens[startIdx]!.start;
    // Type parameters.
    let typeParamsRaw: string | undefined;
    if (this.isPunct(j, '<')) {
      const tp = this.parseTypeParamsAt(j, endIdx);
      if (tp.raw) typeParamsRaw = tp.raw;
      j = tp.endIdx;
    }
    let params: ParamInfo[] = [];
    let openParen = -1;
    let closeParen = -1;
    if (this.isPunct(j, '(')) {
      const close = this.closeOf(j);
      if (close !== undefined) {
        openParen = j;
        closeParen = close;
        j = close + 1;
      }
    }
    // Determine if a body follows so we know whether to create parameter symbols.
    const headerProbe = this.findFunctionBodyOrSemi(j, endIdx);
    const hasBody = headerProbe.bodyOpen !== null;
    const signatureOnly = !hasBody;
    const returnType = headerProbe.returnType;
    let bodyClose: number | undefined;
    if (headerProbe.bodyOpen !== null) {
      bodyClose = this.closeOf(headerProbe.bodyOpen);
      this.specialBraces.add(headerProbe.bodyOpen);
    }
    const declEndIdx = bodyClose !== undefined ? bodyClose : (headerProbe.semiIdx >= 0 ? headerProbe.semiIdx : Math.max(startIdx, headerProbe.endHeader - 1));
    const declEndOffset = this.tokens[declEndIdx]?.end ?? this.tokens[startIdx]!.end;

    // Scope range: starts after the function name (so the name lives in the
    // parent scope, while type params/params/body live inside this scope).
    const scopeStart = nameTok ? nameTok.end : this.tokens[startIdx]!.start;
    const scopeEnd = hasBody && bodyClose !== undefined ? (this.tokens[bodyClose]?.end ?? declEndOffset) : declEndOffset;
    const scopeId = this.addScope('function', scopeStart, scopeEnd);
    void scopeId;

    if (openParen >= 0 && closeParen >= 0) {
      const parsed = this.parseParamList(openParen, closeParen, {
        createSymbols: hasBody || !!opts.expression,
        ownerClassId: opts.ownerClassId,
        ownerNamespaceId: opts.ownerNamespaceId,
        scopeAnchor: openParen >= 0 ? this.tokens[openParen]!.start : undefined,
      });
      params = parsed.params;
    }
    const signature: Signature = {
      params,
      ...(returnType ? { returnType } : {}),
      ...(typeParamsRaw ? { typeParams: typeParamsRaw } : {}),
      ...(isAsync ? { async: true } : {}),
      ...(generator ? { generator: true } : {}),
      hasBody,
      ...(signatureOnly ? { signatureOnly: true } : {}),
    };

    let symName = nameTok?.text ?? opts.forceName;
    if (!symName && opts.defaultExport) symName = 'default';
    if (symName) {
      const nameStart = nameTok ? nameTok.start : this.tokens[startIdx]!.start;
      const nameEnd = nameTok ? nameTok.end : this.tokens[startIdx]!.end;
      this.addSymbol({
        name: symName, kind: 'function',
        nameStart, nameEnd,
        start: symbolStart, end: declEndOffset,
        scopeAnchor: nameTok ? nameTok.start : symbolStart,
        exported: opts.exported === true,
        ...(opts.defaultExport ? { defaultExport: true } : {}),
        visibility: opts.exported || opts.defaultExport ? 'public' : (opts.ownerClassId || opts.expression ? 'local' : 'module'),
        isAsync,
        isGenerator: generator,
        hasBody,
        ...(signatureOnly ? { isOverload: true } : {}),
        signature,
        ...(opts.expression ? { expressionBinding: true } : {}),
        decorators: this.pendingDecorators.length ? this.pendingDecorators.slice() : undefined,
        ...(opts.ownerClassId ? { ownerClassId: opts.ownerClassId } : {}),
        ...(opts.ownerNamespaceId ? { ownerNamespaceId: opts.ownerNamespaceId } : {}),
      });
    }
    // Recurse into body for nested declarations; this also picks up parameters'
    // default expressions and arrow scopes in the body.
    if (headerProbe.bodyOpen !== null && bodyClose !== undefined) {
      this.parseRange(headerProbe.bodyOpen + 1, bodyClose, {
        importsAllowed: false,
        ownerClassId: opts.ownerClassId,
        ownerNamespaceId: opts.ownerNamespaceId,
      });
      return bodyClose + 1;
    }
    return declEndIdx + 1;
  }

  /* --------------------------------- classes ------------------------------- */

  private parseClass(
    startIdx: number,
    endIdx: number,
    opts: {
      exported?: boolean;
      defaultExport?: boolean;
      typeOnly?: boolean;
      isAbstract?: boolean;
      expression?: boolean;
      ownerNamespaceId?: string;
    },
  ): number {
    let j = startIdx + 1;
    let nameTok: JsToken | undefined;
    if (this.tokens[j]?.kind === 'ident' && !JS_KEYWORDS.has(this.tokens[j]!.text)) {
      nameTok = this.tokens[j];
      j += 1;
    }
    const symbolStart = this.tokens[startIdx]!.start;
    const scopeStart = nameTok ? nameTok.end : symbolStart;
    let typeParamsRaw: string | undefined;
    // We need the class symbol id before parsing members; find the body first.
    let k = j;
    if (this.isPunct(k, '<')) {
      const tp = this.parseTypeParamsAt(k, endIdx);
      if (tp.raw) typeParamsRaw = tp.raw;
      k = tp.endIdx;
    }
    const extendsNames: string[] = [];
    const implementsNames: string[] = [];
    while (k < endIdx && !this.isPunct(k, '{')) {
      if (this.isWord(k, 'extends')) {
        const rt = this.readType(k + 1, endIdx, new Set(['{', 'implements']));
        for (const m of rt.text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) extendsNames.push(m[0]);
        k = rt.endIdx;
        continue;
      }
      if (this.isWord(k, 'implements')) {
        const rt = this.readType(k + 1, endIdx, new Set(['{']));
        for (const m of rt.text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) implementsNames.push(m[0]);
        k = rt.endIdx;
        continue;
      }
      k += 1;
    }
    if (!this.isPunct(k, '{')) {
      // `declare class Foo;` or malformed: still register the class.
      const lc = this.lc(nameTok?.start ?? symbolStart);
      if (nameTok) {
        this.addSymbol({
          name: nameTok.text, kind: 'class',
          nameStart: nameTok.start, nameEnd: nameTok.end,
          start: symbolStart, end: this.tokens[Math.max(startIdx, endIdx - 1)]?.end ?? nameTok.end,
          scopeAnchor: nameTok.start,
          exported: opts.exported === true,
          ...(opts.defaultExport ? { defaultExport: true } : {}),
          isAbstract: opts.isAbstract,
          visibility: opts.exported || opts.defaultExport ? 'public' : (opts.expression ? 'local' : 'module'),
          ...(typeParamsRaw ? { note: `type parameters ${typeParamsRaw}` } : {}),
          ...(extendsNames.length ? { extendsNames } : {}),
          ...(implementsNames.length ? { implementsNames } : {}),
          ...(opts.expression ? { expressionBinding: true } : {}),
        });
      }
      void lc;
      return Math.max(startIdx + 1, endIdx);
    }
    const bodyOpen = k;
    const bodyClose = this.closeOf(bodyOpen);
    if (bodyClose === undefined) return endIdx;
    this.specialBraces.add(bodyOpen);
    const declEndOffset = this.tokens[bodyClose]!.end;
    const scopeEnd = declEndOffset;
    this.addScope('class', scopeStart, scopeEnd);

    // Register the class symbol first so members can reference its id.
    let classSym: SymbolDef | undefined;
    const cName = nameTok?.text ?? (opts.defaultExport ? 'default' : undefined);
    if (cName) {
      classSym = this.addSymbol({
        name: cName, kind: 'class',
        nameStart: nameTok ? nameTok.start : this.tokens[startIdx]!.start,
        nameEnd: nameTok ? nameTok.end : this.tokens[startIdx]!.end,
        start: symbolStart, end: declEndOffset,
        scopeAnchor: nameTok ? nameTok.start : symbolStart,
        exported: opts.exported === true,
        ...(opts.defaultExport ? { defaultExport: true } : {}),
        isAbstract: opts.isAbstract,
        hasBody: true,
        visibility: opts.exported || opts.defaultExport ? 'public' : (opts.expression ? 'local' : 'module'),
        ...(extendsNames.length ? { extendsNames } : {}),
        ...(implementsNames.length ? { implementsNames } : {}),
        ...(opts.expression ? { expressionBinding: true } : {}),
        decorators: this.pendingDecorators.length ? this.pendingDecorators.slice() : undefined,
        ...(opts.ownerNamespaceId ? { ownerNamespaceId: opts.ownerNamespaceId } : {}),
      });
      if (typeParamsRaw) classSym.note = `type parameters ${typeParamsRaw}`;
    }

    let m = bodyOpen + 1;
    while (m < bodyClose) {
      // Skip semicolons and decorators.
      if (this.isPunct(m, ';')) { m += 1; continue; }
      const memberDecorators: string[] = [];
      while (this.isPunct(m, '@')) {
        const dStart = m;
        m += 1;
        if (this.tokens[m]?.kind === 'ident') {
          m += 1;
          while (this.isPunct(m, '.') && this.tokens[m + 1]?.kind === 'ident') m += 2;
          if (this.isPunct(m, '(')) {
            const cl = this.closeOf(m);
            if (cl !== undefined) m = cl + 1;
          }
        }
        memberDecorators.push(this.raw(dStart, m));
      }
      if (m >= bodyClose) break;
      let isStatic = false;
      let visibility: SymbolDef['visibility'] = 'public';
      let isAbstract = false;
      let isReadonly = false;
      let isAsync = false;
      let accessor: 'get' | 'set' | undefined;
      let isOverride = false;
      let isDeclare = false;
      for (;;) {
        const t = this.tokens[m];
        if (!t || t.kind !== 'ident') break;
        if (['public', 'private', 'protected'].includes(t.text)) {
          // `private` could be a field name if followed by `(`/`=`/`:`; only treat as modifier when another token follows.
          const after = this.tokens[m + 1];
          if (after && after.kind === 'ident' && ![':', '=', '(', ';', '<', '?'].includes(after.text)) {
            visibility = t.text as SymbolDef['visibility'];
            m += 1;
            continue;
          }
          if (after && (after.kind === 'ident' || after.kind === 'string')) {
            visibility = t.text as SymbolDef['visibility'];
            m += 1;
            continue;
          }
        }
        if (t.text === 'static') {
          const after = this.tokens[m + 1];
          if (after && (after.kind === 'ident' || after.kind === 'punct' && after.text === '{')) {
            isStatic = true;
            m += 1;
            if (this.isPunct(m, '{')) {
              // static initialization block
              const cl = this.closeOf(m);
              if (cl === undefined) { m = bodyClose; break; }
              this.specialBraces.add(m);
              this.parseRange(m + 1, cl, { importsAllowed: false });
              m = cl + 1;
              isStatic = false;
              continue;
            }
            continue;
          }
        }
        if (t.text === 'readonly') {
          const after = this.tokens[m + 1];
          if (after && (after.kind === 'ident' || after.kind === 'string')) { isReadonly = true; m += 1; continue; }
        }
        if (t.text === 'abstract') {
          const after = this.tokens[m + 1];
          if (after && (after.kind === 'ident' || after.kind === 'string')) { isAbstract = true; m += 1; continue; }
        }
        if (t.text === 'async') {
          const after = this.tokens[m + 1];
          if (after && (after.kind === 'ident' || after.kind === 'string')) { isAsync = true; m += 1; continue; }
        }
        if (t.text === 'override') { isOverride = true; m += 1; continue; }
        if (t.text === 'declare') { isDeclare = true; m += 1; continue; }
        if (t.text === 'get' || t.text === 'set') {
          const after = this.tokens[m + 1];
          if (after && (after.kind === 'ident' || after.kind === 'string')) {
            accessor = t.text;
            m += 1;
            continue;
          }
        }
        break;
      }
      void isOverride;
      void isDeclare;
      if (m >= bodyClose) break;
      const nameTokM = this.tokens[m];
      if (!nameTokM) break;
      let memberName = '';
      let nameStart = nameTokM.start;
      let nameEnd = nameTokM.end;
      let computed = false;
      if (nameTokM.kind === 'ident') {
        memberName = nameTokM.text;
        m += 1;
      } else if (nameTokM.kind === 'string') {
        memberName = String(nameTokM.value ?? nameTokM.text);
        m += 1;
      } else if (nameTokM.kind === 'number') {
        memberName = nameTokM.raw;
        m += 1;
      } else if (nameTokM.kind === 'punct' && nameTokM.text === '#') {
        const idTok = this.tokens[m + 1];
        if (idTok && idTok.kind === 'ident') {
          memberName = `#${idTok.text}`;
          nameStart = nameTokM.start;
          nameEnd = idTok.end;
          m += 2;
        } else { m += 1; continue; }
      } else if (nameTokM.kind === 'punct' && nameTokM.text === '[') {
        // Computed member name or index signature: skip the bracket expression.
        const cl = this.closeOf(m);
        if (cl === undefined) break;
        computed = true;
        memberName = this.text.slice(nameTokM.start, this.tokens[cl]!.end);
        nameStart = nameTokM.start;
        nameEnd = this.tokens[cl]!.end;
        m = cl + 1;
        if (this.isPunct(m, ':')) {
          const rt = this.readType(m + 1, bodyClose, new Set([';', ',', '}']));
          m = rt.endIdx;
        }
        if (this.isPunct(m, ';')) m += 1;
        continue;
      } else {
        m += 1;
        continue;
      }
      if (computed) continue;
      // Optional `?` / definite assignment `!`
      let optional = false;
      if (this.isPunct(m, '?') || this.isPunct(m, '!')) { optional = true; m += 1; }
      void optional;
      // Method / constructor / accessor
      let methodTypeParams: string | undefined;
      if (this.isPunct(m, '<')) {
        const tp = this.parseTypeParamsAt(m, bodyClose, { classId: classSym?.id });
        if (tp.raw) methodTypeParams = tp.raw;
        m = tp.endIdx;
      }
      if (this.isPunct(m, '(')) {
        const openParen = m;
        const closeParen = this.closeOf(openParen);
        if (closeParen === undefined) break;
        const isConstructor = memberName === 'constructor' && !isStatic;
        const kind: SymbolKind = isConstructor ? 'constructor' : 'method';
        const headerProbe = this.findFunctionBodyOrSemi(closeParen + 1, bodyClose);
        const hasBody = headerProbe.bodyOpen !== null;
        let methodBodyClose: number | undefined;
        if (headerProbe.bodyOpen !== null) {
          methodBodyClose = this.closeOf(headerProbe.bodyOpen);
          this.specialBraces.add(headerProbe.bodyOpen);
        }
        const declEnd = methodBodyClose !== undefined ? methodBodyClose : (headerProbe.semiIdx >= 0 ? headerProbe.semiIdx : closeParen);
        const declEndOffset = this.tokens[declEnd]?.end ?? nameEnd;
        const scopeStart = nameEnd;
        const scopeEnd = methodBodyClose !== undefined ? (this.tokens[methodBodyClose]?.end ?? declEndOffset) : declEndOffset;
        this.addScope('function', scopeStart, scopeEnd);
        const parsed = this.parseParamList(openParen, closeParen, {
          createSymbols: hasBody,
          isConstructor,
          ownerClassId: classSym?.id,
          scopeAnchor: this.tokens[openParen]!.start,
          visibility: isConstructor ? 'public' : visibility,
        });
        const returnType = headerProbe.returnType;
        const sig: Signature = {
          params: parsed.params,
          ...(returnType ? { returnType } : {}),
          ...(methodTypeParams ? { typeParams: methodTypeParams } : {}),
          ...(isAsync ? { async: true } : {}),
          ...(accessor ? { accessor } : {}),
          hasBody,
          ...(!hasBody ? { signatureOnly: true } : {}),
        };
        this.addSymbol({
          name: memberName, kind,
          nameStart, nameEnd,
          start: this.tokens[startIdx] ? nameStart : nameStart, end: declEndOffset,
          scopeAnchor: nameStart,
          exported: false,
          visibility,
          isStatic,
          isAbstract,
          isReadonly,
          isAsync,
          hasBody,
          ...(isConstructor ? { hasBody: true } : {}),
          signature: sig,
          ...(memberDecorators.length ? { decorators: memberDecorators.slice() } : {}),
          ...(classSym ? { ownerClassId: classSym.id } : {}),
        });
        if (headerProbe.bodyOpen !== null && methodBodyClose !== undefined) {
          this.parseRange(headerProbe.bodyOpen + 1, methodBodyClose, {
            importsAllowed: false,
            ...(classSym ? { ownerClassId: classSym.id } : {}),
          });
          m = methodBodyClose + 1;
        } else {
          m = declEnd + 1;
        }
        continue;
      }
      // Field / property
      let typeText: string | undefined;
      if (this.isPunct(m, ':')) {
        const rt = this.readType(m + 1, bodyClose, new Set(['=', ';', ',', '}']));
        typeText = rt.text || undefined;
        m = rt.endIdx;
      }
      let initStart = -1;
      let initEnd = -1;
      let hasInit = false;
      if (this.isPunct(m, '=')) {
        hasInit = true;
        initStart = m + 1;
        // Scan until `;` or newline at depth 0 or next member start.
        let d = 0;
        let q = initStart;
        while (q < bodyClose) {
          const t = this.tokens[q]!;
          if (t.kind === 'punct') {
            if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') {
              if (d === 0) break;
              d -= 1;
            } else if (t.text === ';' && d === 0) break;
          }
          if (d === 0 && q > initStart && t.line > this.tokens[q - 1]!.line) {
            const prev = this.tokens[q - 1]!;
            const cont = prev.kind === 'punct' && ![')', ']', '}', '++', '--'].includes(prev.text);
            if (!cont) break;
          }
          q += 1;
        }
        initEnd = q;
        m = q;
        if (this.isPunct(m, ';')) m += 1;
      } else if (this.isPunct(m, ';')) {
        m += 1;
      } else if (m < bodyClose) {
        // ASI field without semicolon: advance one token so the loop cannot stall.
        m += 1;
      }
      const initializerRaw = hasInit ? this.raw(initStart, initEnd) : undefined;
      const initExpr = hasInit ? parseValueExpr(this.tokens, initStart, initEnd, this.text) : undefined;
      // Detect arrow/function field: classify as method.
      let fieldKind: SymbolKind = 'property';
      let sig: Signature | undefined;
      if (hasInit && this.looksLikeFunctionInitializer(initStart, initEnd)) {
        fieldKind = 'method';
        sig = this.signatureFromInitializer(initStart, initEnd);
      }
      const propSym = this.addSymbol({
        name: memberName, kind: fieldKind,
        nameStart, nameEnd,
        start: nameStart, end: this.tokens[Math.max(nameStart, m - 1)]?.end ?? nameEnd,
        scopeAnchor: nameStart,
        exported: false,
        visibility,
        isStatic,
        isAbstract,
        isReadonly,
        hasBody: hasInit,
        ...(typeText ? { declaredType: typeText } : {}),
        ...(initializerRaw !== undefined ? { initializer: initializerRaw } : {}),
        ...(initExpr ? { initExpr } : {}),
        ...(sig ? { signature: sig } : {}),
        ...(memberDecorators.length ? { decorators: memberDecorators.slice() } : {}),
        ...(classSym ? { ownerClassId: classSym.id } : {}),
      });
      this.declNameOffsets.add(nameStart);
      void propSym;
      if (hasInit) {
        // Catch arrow/function scopes inside field initializers.
        this.scanExpressionRange(initStart, initEnd, { importsAllowed: false, ownerClassId: classSym?.id });
      }
    }
    return bodyClose + 1;
  }

  private looksLikeFunctionInitializer(from: number, to: number): boolean {
    let i = from;
    if (this.isWord(i, 'async')) i += 1;
    if (this.isWord(i, 'function')) return true;
    if (this.isPunct(i, '<')) {
      const cl = this.findAngleClose(i, to);
      if (cl < 0) return false;
      i = cl + 1;
    }
    if (this.tokens[i]?.kind === 'ident' && this.isPunct(i + 1, '=>')) return true;
    if (this.isPunct(i, '(')) {
      const close = this.closeOf(i);
      if (close === undefined || close >= to) return false;
      let j = close + 1;
      if (this.isPunct(j, ':')) {
        const rt = this.readType(j + 1, to, new Set(['=>']));
        j = rt.endIdx;
      }
      return this.isPunct(j, '=>');
    }
    return false;
  }

  private signatureFromInitializer(from: number, to: number): Signature | undefined {
    let i = from;
    let isAsync = false;
    if (this.isWord(i, 'async')) { isAsync = true; i += 1; }
    if (this.isWord(i, 'function')) {
      i += 1;
      if (this.isPunct(i, '*')) i += 1;
      if (this.tokens[i]?.kind === 'ident' && !JS_KEYWORDS.has(this.tokens[i]!.text)) i += 1;
      if (this.isPunct(i, '<')) {
        const cl = this.findAngleClose(i, to);
        if (cl > 0) i = cl + 1;
      }
      if (!this.isPunct(i, '(')) return undefined;
      const close = this.closeOf(i);
      if (close === undefined) return undefined;
      const parsed = this.parseParamList(i, close, { createSymbols: false });
      let j = close + 1;
      let returnType: string | undefined;
      if (this.isPunct(j, ':')) {
        const rt = this.readType(j + 1, to, new Set(['{', '=>']));
        returnType = rt.text || undefined;
        j = rt.endIdx;
      }
      return { params: parsed.params, ...(returnType ? { returnType } : {}), ...(isAsync ? { async: true } : {}), hasBody: true };
    }
    if (this.isPunct(i, '<')) {
      const cl = this.findAngleClose(i, to);
      if (cl > 0) i = cl + 1;
    }
    let params: ParamInfo[] = [];
    let j = i;
    if (this.isPunct(j, '(')) {
      const close = this.closeOf(j);
      if (close === undefined) return undefined;
      params = this.parseParamList(j, close, { createSymbols: false }).params;
      j = close + 1;
      if (this.isPunct(j, ':')) {
        const rt = this.readType(j + 1, to, new Set(['=>']));
        j = rt.endIdx;
        const returnType = rt.text || undefined;
        if (this.isPunct(j, '=>')) return { params, ...(returnType ? { returnType } : {}), ...(isAsync ? { async: true } : {}), hasBody: true };
        return undefined;
      }
    } else if (this.tokens[j]?.kind === 'ident' && this.isPunct(j + 1, '=>')) {
      const t = this.tokens[j]!;
      const lc = this.lc(t.start);
      params = [{ name: t.text, line: lc.line, column: lc.column }];
      j += 1;
    } else {
      return undefined;
    }
    if (!this.isPunct(j, '=>')) return undefined;
    return { params, ...(isAsync ? { async: true } : {}), hasBody: true };
  }

  private handleArrowAt(arrowIdx: number): void {
    this.handledArrows.add(arrowIdx);
    // Locate the parameter portion before `=>`.
    let paramsStart = arrowIdx - 1;
    let openParen = -1;
    let closeParen = -1;
    if (this.isPunct(paramsStart, ')')) {
      const open = this.bracketMatch.get(paramsStart);
      if (open !== undefined) { openParen = open; closeParen = paramsStart; }
    }
    let singleParamTok: JsToken | undefined;
    if (openParen < 0) {
      const prev = this.tokens[arrowIdx - 1];
      if (prev && prev.kind === 'ident' && !JS_KEYWORDS.has(prev.text)) {
        singleParamTok = prev;
        paramsStart = arrowIdx - 1;
      } else {
        return;
      }
    }
    // Async arrow: `async x =>` / `async (x) =>`
    const beforeParams = this.tokens[paramsStart - 1];
    const isAsync = !!beforeParams && beforeParams.kind === 'ident' && beforeParams.text === 'async';
    let typeParamsRaw: string | undefined;
    let effectiveStart = paramsStart;
    if (openParen > 0 && this.tokens[openParen - 1]?.kind === 'punct' && this.tokens[openParen - 1]!.text === '<') {
      // `<T>(x) => ...` generic arrow: not common in value extraction; ignore the `<T>` for scope start.
    }
    const bodyIdx = arrowIdx + 1;
    let bodyEndOffset = this.tokens[arrowIdx]!.end;
    let scopeEndIdx = arrowIdx;
    if (this.isPunct(bodyIdx, '{')) {
      const close = this.closeOf(bodyIdx);
      if (close !== undefined) {
        this.specialBraces.add(bodyIdx);
        scopeEndIdx = close;
        bodyEndOffset = this.tokens[close]!.end;
      } else {
        bodyEndOffset = this.tokens[this.tokens.length - 1]?.end ?? bodyEndOffset;
      }
    } else {
      // Expression body: stop at comma / semicolon / closing bracket at depth 0.
      let d = 0;
      let q = bodyIdx;
      while (q < this.tokens.length) {
        const t = this.tokens[q]!;
        if (t.kind === 'punct') {
          if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
          else if (t.text === ')' || t.text === ']' || t.text === '}') {
            if (d === 0) break;
            d -= 1;
          } else if (d === 0 && (t.text === ',' || t.text === ';')) break;
        }
        scopeEndIdx = q;
        q += 1;
      }
      bodyEndOffset = this.tokens[scopeEndIdx]?.end ?? this.tokens[arrowIdx]!.end;
    }
    const scopeStartOffset = openParen >= 0 ? this.tokens[openParen]!.start : (singleParamTok?.start ?? this.tokens[arrowIdx]!.start);
    this.addScope('function', scopeStartOffset, bodyEndOffset);
    let params: ParamInfo[] = [];
    if (openParen >= 0 && closeParen > openParen) {
      params = this.parseParamList(openParen, closeParen, {
        createSymbols: true,
        scopeAnchor: scopeStartOffset,
      }).params;
    } else if (singleParamTok) {
      const lc = this.lc(singleParamTok.start);
      params = [{ name: singleParamTok.text, line: lc.line, column: lc.column }];
      this.addSymbol({
        name: singleParamTok.text, kind: 'parameter',
        nameStart: singleParamTok.start, nameEnd: singleParamTok.end,
        start: singleParamTok.start, end: singleParamTok.end,
        scopeAnchor: scopeStartOffset,
        exported: false,
        visibility: 'local',
      });
    }
    void typeParamsRaw;
    void effectiveStart;
    void isAsync;
    void params;
  }

  /* ------------------------------- declarations ---------------------------- */

  private scanInitializerEnd(from: number, limit: number): number {
    let depth = 0;
    let i = from;
    while (i < limit) {
      const t = this.tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') {
          if (depth === 0) return i;
          depth -= 1;
        } else if (depth === 0 && (t.text === ',' || t.text === ';')) return i;
      }
      if (depth === 0 && i > from && t.line > this.tokens[i - 1]!.line) {
        const prev = this.tokens[i - 1]!;
        const prevContinues = prev.kind === 'punct'
          && ![')', ']', '}', '++', '--'].includes(prev.text);
        if (!prevContinues) {
          // A new statement/declaration keyword at line start ends the initializer.
          if (t.kind === 'ident' && ['const', 'let', 'var', 'function', 'class', 'interface', 'type', 'enum', 'namespace', 'export', 'import', 'declare', 'for', 'if', 'return', 'throw'].includes(t.text)) {
            return i;
          }
          if (t.kind === 'punct' && t.text === '}') return i;
        }
      }
      i += 1;
    }
    return limit;
  }

  private requireSpecifier(from: number, to: number): string | null {
    // Matches `require('mod')` (optionally followed by property accesses, which
    // are not treated as module bindings here).
    if (!this.isWord(from, 'require') || !this.isPunct(from + 1, '(')) return null;
    const close = this.closeOf(from + 1);
    if (close === undefined || close >= to) return null;
    if (close !== from + 3) return null; // require( "mod" ) only
    const arg = this.tokens[from + 2];
    if (!arg || arg.kind !== 'string') return null;
    return String(arg.value ?? arg.text);
  }

  private parseObjectPatternBindings(openIdx: number, closeIdx: number): Array<{ local: string; imported: string; start: number; end: number }> {
    const out: Array<{ local: string; imported: string; start: number; end: number }> = [];
    let j = openIdx + 1;
    while (j < closeIdx) {
      if (this.isPunct(j, ',')) { j += 1; continue; }
      const keyTok = this.tokens[j];
      if (!keyTok) break;
      if (keyTok.kind === 'punct' && keyTok.text === '...' && this.tokens[j + 1]?.kind === 'ident') {
        const rest = this.tokens[j + 1]!;
        out.push({ local: rest.text, imported: '*', start: rest.start, end: rest.end });
        j += 2;
        continue;
      }
      if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') { j += 1; continue; }
      const imported = keyTok.kind === 'ident' ? keyTok.text : String(keyTok.value ?? keyTok.text);
      let localTok = keyTok;
      if (this.isPunct(j + 1, ':')) {
        const val = this.tokens[j + 2];
        if (val && val.kind === 'ident') {
          localTok = val;
          j += 3;
        } else {
          // nested pattern or default: skip to next top-level comma
          let d = 0;
          let k = j + 2;
          while (k < closeIdx) {
            const t = this.tokens[k]!;
            if (t.kind === 'punct') {
              if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
              else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
              else if (t.text === ',' && d === 0) break;
            }
            k += 1;
          }
          j = k;
          continue;
        }
      } else {
        j += 1;
      }
      // Skip optional default `= expr` to the next comma.
      let d = 0;
      while (j < closeIdx) {
        const t = this.tokens[j]!;
        if (t.kind === 'punct') {
          if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
          else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
          else if (t.text === ',' && d === 0) break;
        }
        j += 1;
      }
      out.push({ local: localTok.text, imported, start: localTok.start, end: localTok.end });
    }
    return out;
  }

  private parseVariable(
    startIdx: number,
    endIdx: number,
    opts: {
      exported?: boolean;
      defaultExport?: boolean;
      typeOnly?: boolean;
      ownerNamespaceId?: string;
      ownerClassId?: string;
    },
  ): number {
    const kwTok = this.tokens[startIdx]!;
    const isConst = kwTok.text === 'const';
    const isVar = kwTok.text === 'var';
    const declStartOffset = kwTok.start;
    let j = startIdx + 1;
    let lastEnd = startIdx;

    while (j < endIdx) {
      const first = this.tokens[j];
      if (!first) break;
      // Binding pattern.
      let bindings: Array<{ name: string; start: number; end: number }> = [];
      let destructured = false;
      let patternKind: 'ident' | 'object' | 'array' = 'ident';
      let patternOpen = -1;
      let patternClose = -1;
      if (first.kind === 'ident' && !JS_KEYWORDS.has(first.text)) {
        bindings = [{ name: first.text, start: first.start, end: first.end }];
        j += 1;
      } else if (first.kind === 'punct' && (first.text === '{' || first.text === '[')) {
        const close = this.closeOf(j);
        if (close === undefined || close >= endIdx) break;
        destructured = true;
        patternKind = first.text === '{' ? 'object' : 'array';
        patternOpen = j;
        patternClose = close;
        bindings = this.collectPatternBindings(j, close);
        j = close + 1;
      } else {
        j += 1;
        continue;
      }
      // Definite assignment `!` / optional `?` are not part of names.
      if (this.isPunct(j, '!') || this.isPunct(j, '?')) j += 1;
      let typeText: string | undefined;
      if (this.isPunct(j, ':')) {
        const rt = this.readType(j + 1, endIdx, new Set(['=', ',', ';', 'of', 'in', ')']));
        typeText = rt.text || undefined;
        j = rt.endIdx;
      }
      let initStart = -1;
      let initEnd = -1;
      let hasInit = false;
      if (this.isPunct(j, '=')) {
        hasInit = true;
        initStart = j + 1;
        initEnd = this.scanInitializerEnd(initStart, endIdx);
        j = initEnd;
      }
      // `for (const x of arr)` / `for (const x in obj)`
      let isIterationBinding = false;
      if (!hasInit && (this.isWord(j, 'of') || this.isWord(j, 'in'))) {
        isIterationBinding = true;
        // Skip the iterable expression to `)` / `;`.
        let d = 0;
        let q = j + 1;
        while (q < endIdx) {
          const t = this.tokens[q]!;
          if (t.kind === 'punct') {
            if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') {
              if (d === 0) break;
              d -= 1;
            } else if (t.text === ';' && d === 0) break;
          }
          q += 1;
        }
        j = q;
      }
      const declEndIdx = hasInit ? Math.max(initStart, initEnd - 1) : Math.max(startIdx, j - 1);
      const declEndOffset = this.tokens[declEndIdx]?.end ?? kwTok.end;
      const initializerRaw = hasInit ? this.raw(initStart, initEnd) : undefined;
      const initExpr = hasInit ? parseValueExpr(this.tokens, initStart, initEnd, this.text) : undefined;
      const reqSpec = hasInit ? this.requireSpecifier(initStart, initEnd) : null;

      // CommonJS require bindings become import bindings.
      if (reqSpec !== null) {
        let importBindings: ImportBinding[] = [];
        if (destructured && patternKind === 'object' && patternOpen >= 0 && patternClose > patternOpen) {
          const entries = this.parseObjectPatternBindings(patternOpen, patternClose);
          importBindings = entries.map((e) => ({
            local: e.local, imported: e.imported === '*' ? 'default' : e.imported,
            kind: e.imported === '*' ? 'namespace' : 'named',
            localStart: e.start, localEnd: e.end,
            localLine: this.lc(e.start).line, localColumn: this.lc(e.start).column,
          }));
        } else if (!destructured && bindings[0]) {
          importBindings = [{
            local: bindings[0].name, imported: '*', kind: 'namespace',
            localStart: bindings[0].start, localEnd: bindings[0].end,
            localLine: this.lc(bindings[0].start).line, localColumn: this.lc(bindings[0].start).column,
          }];
        }
        if (importBindings.length) {
          const lc = this.lc(kwTok.start);
          const record: ImportRecord = {
            file: this.file, specifier: reqSpec, line: lc.line, column: lc.column,
            bindings: importBindings, source: 'cjs',
          };
          for (const b of importBindings) {
            const sym = this.addSymbol({
              name: b.local, kind: 'import',
              nameStart: b.localStart, nameEnd: b.localEnd,
              start: b.localStart, end: b.localEnd,
              scopeAnchor: declStartOffset,
              exported: false, visibility: 'local',
              importSpecifier: reqSpec, importName: b.kind === 'namespace' ? '*' : b.imported,
              isNamespaceImport: b.kind === 'namespace',
            });
            b.symbolId = sym.id;
          }
          this.imports.push(record);
          // Continue after this declarator.
          if (this.isPunct(j, ',')) { j += 1; continue; }
          break;
        }
      }

      const fnInit = hasInit && this.looksLikeFunctionInitializer(initStart, initEnd);
      const sig = fnInit ? this.signatureFromInitializer(initStart, initEnd) : undefined;
      const isAsync = fnInit && !!this.tokens.slice(initStart, initEnd).some((t, idx) =>
        t.kind === 'ident' && t.text === 'async' && idx === 0);
      const isArrow = fnInit && this.isArrowInitializer(initStart, initEnd);
      const isFunctionKind = fnInit;

      for (const b of bindings) {
        const kind: SymbolKind = isFunctionKind ? 'function' : (isConst ? 'constant' : 'variable');
        const sym = this.addSymbol({
          name: b.name, kind,
          nameStart: b.start, nameEnd: b.end,
          start: isFunctionKind ? (b === bindings[0] ? declStartOffset : b.start) : b.start,
          end: isFunctionKind ? declEndOffset : b.end,
          scopeAnchor: declStartOffset,
          exported: opts.exported === true,
          ...(opts.defaultExport ? { defaultExport: true } : {}),
          visibility: opts.exported || opts.defaultExport ? 'public' : 'module',
          isConst,
          isVar,
          isAsync,
          isArrow,
          hasBody: isFunctionKind ? true : undefined,
          ...(sig ? { signature: sig } : {}),
          ...(typeText ? { declaredType: typeText } : {}),
          ...(initializerRaw !== undefined ? { initializer: initializerRaw } : {}),
          ...(!fnInit && initExpr ? { initExpr } : {}),
          ...(destructured ? { destructured: true } : {}),
          ...(opts.ownerClassId ? { ownerClassId: opts.ownerClassId } : {}),
          ...(opts.ownerNamespaceId ? { ownerNamespaceId: opts.ownerNamespaceId } : {}),
          ...(isIterationBinding ? { note: 'iteration binding' } : {}),
        });
        void sym;
      }
      // Scan initializer for arrow scopes, function/class expressions and nested declarations.
      if (hasInit) {
        this.scanExpressionRange(initStart, initEnd, {
          importsAllowed: false,
          ownerNamespaceId: opts.ownerNamespaceId,
          ownerClassId: opts.ownerClassId,
        });
      }
      lastEnd = Math.max(lastEnd, j - 1);
      if (this.isPunct(j, ',')) { j += 1; continue; }
      break;
    }
    if (this.isPunct(j, ';')) return j + 1;
    return Math.max(startIdx + 1, Math.max(lastEnd + 1, j));
  }

  private isArrowInitializer(from: number, to: number): boolean {
    let i = from;
    if (this.isWord(i, 'async')) i += 1;
    for (; i < to; i += 1) {
      if (this.isPunct(i, '=>')) return true;
      if (this.isWord(i, 'function') || this.isWord(i, 'class')) return false;
    }
    return false;
  }

  private parseInterface(
    startIdx: number,
    endIdx: number,
    opts: { exported?: boolean; defaultExport?: boolean; typeOnly?: boolean },
  ): number {
    const kwTok = this.tokens[startIdx]!;
    let j = startIdx + 1;
    const nameTok = this.tokens[j];
    if (!nameTok || nameTok.kind !== 'ident') return startIdx + 1;
    j += 1;
    const scopeStart = nameTok.end;
    let typeParamsRaw: string | undefined;
    if (this.isPunct(j, '<')) {
      const tp = this.parseTypeParamsAt(j, endIdx);
      if (tp.raw) typeParamsRaw = tp.raw;
      j = tp.endIdx;
    }
    const extendsNames: string[] = [];
    while (j < endIdx && !this.isPunct(j, '{')) {
      if (this.isWord(j, 'extends')) {
        const rt = this.readType(j + 1, endIdx, new Set(['{']));
        for (const m of rt.text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) extendsNames.push(m[0]);
        j = rt.endIdx;
        continue;
      }
      j += 1;
    }
    if (!this.isPunct(j, '{')) return startIdx + 1;
    const bodyOpen = j;
    const bodyClose = this.closeOf(bodyOpen);
    if (bodyClose === undefined) return endIdx;
    this.specialBraces.add(bodyOpen);
    const declEndOffset = this.tokens[bodyClose]!.end;
    this.addScope('interface', scopeStart, declEndOffset);
    const ifaceSym = this.addSymbol({
      name: nameTok.text, kind: 'interface',
      nameStart: nameTok.start, nameEnd: nameTok.end,
      start: kwTok.start, end: declEndOffset,
      scopeAnchor: nameTok.start,
      exported: opts.exported === true,
      ...(opts.defaultExport ? { defaultExport: true } : {}),
      visibility: opts.exported || opts.defaultExport ? 'public' : 'module',
      hasBody: true,
      ...(typeParamsRaw ? { note: `type parameters ${typeParamsRaw}` } : {}),
      ...(extendsNames.length ? { extendsNames } : {}),
    });
    // Parse members for signature queries and duplicate/interface member facts.
    let m = bodyOpen + 1;
    while (m < bodyClose) {
      if (this.isPunct(m, ';') || this.isPunct(m, ',')) { m += 1; continue; }
      let readonly = false;
      if (this.isWord(m, 'readonly')) { readonly = true; m += 1; }
      const nameTokM = this.tokens[m];
      if (!nameTokM) break;
      if (nameTokM.kind === 'punct' && nameTokM.text === '[') {
        // index signature or computed member
        const cl = this.closeOf(m);
        if (cl === undefined) break;
        let k = cl + 1;
        if (this.isPunct(k, ':')) {
          const rt = this.readType(k + 1, bodyClose, new Set([';', ',', '}']));
          k = rt.endIdx;
        }
        m = k + 1;
        continue;
      }
      if (nameTokM.kind !== 'ident' && nameTokM.kind !== 'string') { m += 1; continue; }
      const memberName = nameTokM.kind === 'ident' ? nameTokM.text : String(nameTokM.value ?? nameTokM.text);
      let k = m + 1;
      if (this.isPunct(k, '?')) k += 1;
      if (this.isPunct(k, '(') || this.isPunct(k, '<')) {
        if (this.isPunct(k, '<')) {
          const cl = this.findAngleClose(k, bodyClose);
          if (cl > 0) k = cl + 1;
        }
        const openParen = k;
        const closeParen = this.isPunct(openParen, '(') ? this.closeOf(openParen) : undefined;
        if (closeParen === undefined) { m += 1; continue; }
        const parsed = this.parseParamList(openParen, closeParen, { createSymbols: false });
        let q = closeParen + 1;
        let returnType: string | undefined;
        if (this.isPunct(q, ':')) {
          const rt = this.readType(q + 1, bodyClose, new Set([';', ',' , '}']));
          returnType = rt.text || undefined;
          q = rt.endIdx;
        }
        const sig: Signature = {
          params: parsed.params,
          ...(returnType ? { returnType } : {}),
          hasBody: false,
          signatureOnly: true,
        };
        this.addSymbol({
          name: memberName, kind: 'method',
          nameStart: nameTokM.start, nameEnd: nameTokM.end,
          start: nameTokM.start, end: this.tokens[Math.max(m, q - 1)]?.end ?? nameTokM.end,
          scopeAnchor: nameTokM.start,
          exported: false, visibility: 'public',
          signature: sig,
          ownerClassId: ifaceSym.id,
        });
        m = q + 1;
        continue;
      }
      let typeText: string | undefined;
      if (this.isPunct(k, ':')) {
        const rt = this.readType(k + 1, bodyClose, new Set([';', ',', '}']));
        typeText = rt.text || undefined;
        k = rt.endIdx;
      }
      this.addSymbol({
        name: memberName, kind: 'property',
        nameStart: nameTokM.start, nameEnd: nameTokM.end,
        start: nameTokM.start, end: this.tokens[Math.max(m, k - 1)]?.end ?? nameTokM.end,
        scopeAnchor: nameTokM.start,
        exported: false, visibility: 'public',
        isReadonly: readonly,
        ...(typeText ? { declaredType: typeText } : {}),
        ownerClassId: ifaceSym.id,
      });
      m = k + 1;
    }
    return bodyClose + 1;
  }

  private parseTypeAlias(
    startIdx: number,
    endIdx: number,
    opts: { exported?: boolean; defaultExport?: boolean; typeOnly?: boolean },
  ): number {
    const kwTok = this.tokens[startIdx]!;
    const nameTok = this.tokens[startIdx + 1]!;
    const scopeStart = nameTok.end;
    let j = startIdx + 2;
    let typeParamsRaw: string | undefined;
    if (this.isPunct(j, '<')) {
      const tp = this.parseTypeParamsAt(j, endIdx);
      if (tp.raw) typeParamsRaw = tp.raw;
      j = tp.endIdx;
    }
    let typeText = '';
    let endIdxStmt = j - 1;
    if (this.isPunct(j, '=')) {
      const rt = this.readType(j + 1, endIdx, new Set([';']));
      typeText = rt.text;
      endIdxStmt = Math.max(j, rt.endIdx - 1);
      if (this.isPunct(endIdxStmt + 1, ';')) endIdxStmt += 1;
    } else {
      endIdxStmt = this.statementEnd(j, endIdx);
    }
    const declEndOffset = this.tokens[endIdxStmt]?.end ?? nameTok.end;
    this.addScope('type', scopeStart, declEndOffset);
    this.addSymbol({
      name: nameTok.text, kind: 'type',
      nameStart: nameTok.start, nameEnd: nameTok.end,
      start: kwTok.start, end: declEndOffset,
      scopeAnchor: nameTok.start,
      exported: opts.exported === true,
      ...(opts.defaultExport ? { defaultExport: true } : {}),
      visibility: opts.exported || opts.defaultExport ? 'public' : 'module',
      declaredType: typeText || undefined,
      ...(typeParamsRaw ? { note: `type parameters ${typeParamsRaw}` } : {}),
    });
    return endIdxStmt + 1;
  }

  private parseEnum(
    enumIdx: number,
    endIdx: number,
    opts: { exported?: boolean; defaultExport?: boolean; typeOnly?: boolean; isConst: boolean; startIdx: number },
  ): number {
    const kwTok = this.tokens[opts.startIdx]!;
    let j = enumIdx + 1;
    const nameTok = this.tokens[j];
    if (!nameTok || nameTok.kind !== 'ident') return enumIdx + 1;
    j += 1;
    if (!this.isPunct(j, '{')) return j;
    const bodyOpen = j;
    const bodyClose = this.closeOf(bodyOpen);
    if (bodyClose === undefined) return endIdx;
    this.specialBraces.add(bodyOpen);
    const declEndOffset = this.tokens[bodyClose]!.end;
    this.addScope('enum', nameTok.end, declEndOffset);
    const enumSym = this.addSymbol({
      name: nameTok.text, kind: 'enum',
      nameStart: nameTok.start, nameEnd: nameTok.end,
      start: kwTok.start, end: declEndOffset,
      scopeAnchor: nameTok.start,
      exported: opts.exported === true,
      ...(opts.defaultExport ? { defaultExport: true } : {}),
      visibility: opts.exported || opts.defaultExport ? 'public' : 'module',
      isConst: opts.isConst,
      hasBody: true,
    });
    // Members.
    let m = bodyOpen + 1;
    let autoIndex = 0;
    while (m < bodyClose) {
      if (this.isPunct(m, ',')) { m += 1; continue; }
      const memberTok = this.tokens[m];
      if (!memberTok) break;
      if (memberTok.kind !== 'ident' && memberTok.kind !== 'string') { m += 1; continue; }
      const memberName = memberTok.kind === 'ident' ? memberTok.text : String(memberTok.value ?? memberTok.text);
      let k = m + 1;
      let initExpr: ValueExpr | undefined;
      let initializer: string | undefined;
      if (this.isPunct(k, '=')) {
        const exprStart = k + 1;
        let d = 0;
        let q = exprStart;
        while (q < bodyClose) {
          const t = this.tokens[q]!;
          if (t.kind === 'punct') {
            if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
            else if (d === 0 && t.text === ',') break;
          }
          q += 1;
        }
        initializer = this.raw(exprStart, q);
        initExpr = parseValueExpr(this.tokens, exprStart, q, this.text);
        k = q;
      }
      this.addSymbol({
        name: memberName, kind: 'enum-member',
        nameStart: memberTok.start, nameEnd: memberTok.end,
        start: memberTok.start, end: this.tokens[Math.max(m, k - 1)]?.end ?? memberTok.end,
        scopeAnchor: memberTok.start,
        exported: false,
        visibility: 'public',
        hasBody: false,
        ...(initializer !== undefined ? { initializer } : {}),
        ...(initExpr ? { initExpr } : {}),
        enumIndex: autoIndex,
        ownerEnumId: enumSym.id,
        isConst: opts.isConst,
      });
      autoIndex += 1;
      if (this.isPunct(k, ',')) { m = k + 1; continue; }
      m = k;
    }
    return bodyClose + 1;
  }

  private parseNamespace(
    startIdx: number,
    endIdx: number,
    opts: { exported?: boolean; defaultExport?: boolean; ownerNamespaceId?: string },
  ): number {
    const kwTok = this.tokens[startIdx]!;
    let j = startIdx + 1;
    // Dotted namespace `namespace A.B {}`: record the full dotted name as one namespace.
    const nameParts: JsToken[] = [];
    if (this.tokens[j]?.kind === 'ident') {
      nameParts.push(this.tokens[j]!);
      j += 1;
      while (this.isPunct(j, '.') && this.tokens[j + 1]?.kind === 'ident') {
        nameParts.push(this.tokens[j + 1]!);
        j += 2;
      }
    } else if (this.tokens[j]?.kind === 'string') {
      nameParts.push(this.tokens[j]!);
      j += 1;
    } else {
      return startIdx + 1;
    }
    while (j < endIdx && !this.isPunct(j, '{')) j += 1;
    if (!this.isPunct(j, '{')) return startIdx + 1;
    const bodyOpen = j;
    const bodyClose = this.closeOf(bodyOpen);
    if (bodyClose === undefined) return endIdx;
    this.specialBraces.add(bodyOpen);
    const declEndOffset = this.tokens[bodyClose]!.end;
    const lastName = nameParts[nameParts.length - 1]!;
    const fullName = nameParts.map((t) => (t.kind === 'string' ? String(t.value ?? t.text) : t.text)).join('.');
    this.addScope('namespace', lastName.end, declEndOffset);
    const nsSym = this.addSymbol({
      name: lastName.kind === 'ident' ? fullName : lastName.text, kind: 'namespace',
      nameStart: nameParts[0]!.start, nameEnd: lastName.end,
      start: kwTok.start, end: declEndOffset,
      scopeAnchor: nameParts[0]!.start,
      exported: opts.exported === true,
      ...(opts.defaultExport ? { defaultExport: true } : {}),
      visibility: opts.exported || opts.defaultExport ? 'public' : 'module',
      hasBody: true,
      ...(opts.ownerNamespaceId ? { ownerNamespaceId: opts.ownerNamespaceId } : {}),
    });
    this.parseRange(bodyOpen + 1, bodyClose, {
      importsAllowed: false,
      ownerNamespaceId: nsSym.id,
    });
    return bodyClose + 1;
  }

  /* ------------------------------ scope building --------------------------- */

  private forScopeAt(forIdx: number): { start: number; end: number } | null {
    let j = forIdx + 1;
    // Skip `await` before `for`.
    if (this.isPunct(j, '(')) {
      const close = this.closeOf(j);
      if (close === undefined) return null;
      let bodyIdx = close + 1;
      let endOffset = this.tokens[close]!.end;
      if (this.isPunct(bodyIdx, '{')) {
        const bClose = this.closeOf(bodyIdx);
        if (bClose !== undefined) endOffset = this.tokens[bClose]!.end;
      } else if (this.tokens[bodyIdx]) {
        const stmtEnd = this.statementEnd(bodyIdx, this.tokens.length);
        endOffset = this.tokens[stmtEnd]?.end ?? this.tokens[bodyIdx]!.end;
      }
      return { start: this.tokens[forIdx]!.start, end: endOffset };
    }
    return null;
  }

  private catchScopeAt(catchIdx: number): { start: number; end: number } | null {
    let j = catchIdx + 1;
    let endOffset = this.tokens[catchIdx]!.end;
    if (this.isPunct(j, '(')) {
      const close = this.closeOf(j);
      if (close === undefined) return null;
      j = close + 1;
    }
    if (this.isPunct(j, '{')) {
      const bClose = this.closeOf(j);
      if (bClose !== undefined) endOffset = this.tokens[bClose]!.end;
    }
    return { start: this.tokens[catchIdx]!.start, end: endOffset };
  }

  buildScopes(): ScopeNode[] {
    // `for` and `catch` headers introduce their own lexical scope.
    for (let i = 0; i < this.tokens.length; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'ident') continue;
      if (t.text === 'for') {
        const r = this.forScopeAt(i);
        if (r) this.addScope('for', r.start, r.end);
      } else if (t.text === 'catch') {
        const r = this.catchScopeAt(i);
        if (r) this.addScope('catch', r.start, r.end);
      }
    }
    // Every remaining brace pair is a block scope (object/type/destructuring
    // braces are harmless here because declarations carry a scopeAnchor outside
    // such braces).
    for (let i = 0; i < this.tokens.length; i += 1) {
      if (!this.isPunct(i, '{')) continue;
      if (this.specialBraces.has(i)) continue;
      const close = this.closeOf(i);
      if (close === undefined) continue;
      const openTok = this.tokens[i]!;
      const closeTok = this.tokens[close]!;
      // A brace that is clearly part of an import/export clause needs no scope.
      const prev = this.tokens[i - 1];
      if (prev && prev.kind === 'ident' && (prev.text === 'import' || prev.text === 'export')) continue;
      this.addScope('block', openTok.start, closeTok.end);
    }

    // Compute containment parents with a stack over non-crossing ranges.
    const sorted = [...this.scopes].sort((a, b) => (a.start - b.start) || (b.end - a.end));
    const stack: ScopeNode[] = [];
    for (const s of sorted) {
      while (stack.length && stack[stack.length - 1]!.end <= s.start) stack.pop();
      while (stack.length && stack[stack.length - 1]!.end < s.end) stack.pop();
      const parent = stack.length ? stack[stack.length - 1]! : null;
      s.parentId = parent ? parent.id : null;
      stack.push(s);
    }
    for (const s of this.scopes) s.symbolIds = [];

    // Assign symbols to their innermost containing scope, with `var` hoisted to
    // the nearest function/module/namespace scope.
    for (const sym of this.symbols) {
      let scope = this.scopeAt(sym.scopeAnchor);
      if (sym.isVar && scope) {
        let cur: ScopeNode | undefined = scope;
        while (cur && cur.kind !== 'function' && cur.kind !== 'module' && cur.kind !== 'namespace') {
          cur = cur.parentId ? this.scopes.find((s) => s.id === cur!.parentId) : undefined;
        }
        if (cur) scope = cur;
      }
      sym.scopeId = scope?.id;
    }
    const byId = new Map(this.scopes.map((s) => [s.id, s]));
    for (const sym of this.symbols) {
      if (!sym.scopeId) continue;
      byId.get(sym.scopeId)?.symbolIds?.push(sym.id);
    }
    return this.scopes;
  }

  private scopeAt(offset: number): ScopeNode | undefined {
    let best: ScopeNode | undefined;
    for (const s of this.scopes) {
      if (offset < s.start || offset >= s.end) {
        // Allow a zero-length/token at exact end for module full-file scopes.
        if (!(offset === s.end && s.kind === 'module')) continue;
      }
      if (!best) { best = s; continue; }
      const span = s.end - s.start;
      const bestSpan = best.end - best.start;
      if (span < bestSpan || (span === bestSpan && s.start > best.start)) best = s;
    }
    return best;
  }

  private mergeTypeRanges(): Array<{ start: number; end: number }> {
    const sorted = [...this.typeRanges].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const r of sorted) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else merged.push({ start: r.start, end: r.end });
    }
    return merged;
  }

  private inRanges(ranges: ReadonlyArray<{ start: number; end: number }>, offset: number): boolean {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = ranges[mid]!;
      if (offset < r.start) hi = mid - 1;
      else if (offset >= r.end) lo = mid + 1;
      else return true;
    }
    return false;
  }

  /* ----------------------------- reference scan ---------------------------- */

  collectRefs(): void {
    const typeRanges = this.mergeTypeRanges();
    const skipRanges = [...this.skipRefRanges].sort((a, b) => a.start - b.start);
    const inSkip = (offset: number): boolean => {
      for (const r of skipRanges) {
        if (offset < r.start) break;
        if (offset >= r.start && offset < r.end) return true;
      }
      return false;
    };
    this.collectFromTokens(this.tokens, typeRanges, inSkip, true);
  }

  private collectFromTokens(
    list: JsToken[],
    typeRanges: ReadonlyArray<{ start: number; end: number }>,
    inSkip: (offset: number) => boolean,
    isMain: boolean,
  ): void {
    const isCallAt = (idx: number, arr: JsToken[]): boolean => {
      const next = arr[idx + 1];
      if (next && next.kind === 'punct' && next.text === '(') return true;
      if (next && next.kind === 'punct' && next.text === '?.' && arr[idx + 2]?.kind === 'punct' && arr[idx + 2]!.text === '(') return true;
      return false;
    };
    const prevToken = (idx: number): JsToken | undefined => list[idx - 1];
    const nextToken = (idx: number): JsToken | undefined => list[idx + 1];

    for (let i = 0; i < list.length; i += 1) {
      const t = list[i]!;
      if (t.kind === 'template' && t.templateExprs?.length) {
        for (const inner of t.templateExprs) {
          this.collectFromTokens(inner, typeRanges, () => false, false);
        }
        continue;
      }
      if (t.kind !== 'ident') continue;
      if (isMain && inSkip(t.start)) continue;
      if (isMain && this.declNameOffsets.has(t.start)) continue;
      if (TS_NON_REF_WORDS.has(t.text)) continue;
      if (t.text === 'undefined' && !isCallAt(i, list)) {
        // `undefined` is a runtime global; it is not a repository symbol.
        continue;
      }
      const prev = prevToken(i);
      const next = nextToken(i);
      const isType = this.inRanges(typeRanges, t.start);
      const isMember = !!prev && prev.kind === 'punct' && (prev.text === '.' || prev.text === '?.');
      if (!isMember) {
        // Skip object/type literal property keys: `{ key: value }`.
        const prevOpener = prev && prev.kind === 'punct' && (prev.text === '{' || prev.text === ',' || prev.text === ';');
        const nextColon = next && next.kind === 'punct' && next.text === ':';
        if (prevOpener && nextColon) continue;
        // Skip labels: `label:` at statement start.
        if (nextColon && (!prev || (prev.kind === 'punct' && [';', '{', '}'].includes(prev.text)))) continue;
        // Skip method/function declaration keywords.
        if (next && next.kind === 'punct' && next.text === '(' && prev && prev.kind === 'ident' && ['function', 'class', 'interface'].includes(prev.text)) continue;
        // Private fields `#name`.
        if (prev && prev.kind === 'punct' && prev.text === '#') continue;
      }
      // Determine call/new/write.
      const isCall = isCallAt(i, list);
      const isNew = !!prev && prev.kind === 'ident' && prev.text === 'new' && !isMember;
      const isWrite = (!!next && next.kind === 'punct' && ['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??='].includes(next.text))
        || (!!next && next.kind === 'punct' && ['++', '--'].includes(next.text))
        || (!!prev && prev.kind === 'punct' && ['++', '--'].includes(prev.text));
      if (isMain && isWrite && !isMember) {
        const lc = this.lc(t.start);
        this.assignments.push({
          name: t.text, file: this.file, line: lc.line, column: lc.column,
          offset: t.start, operator: next?.text ?? '=',
        });
      }
      const scope = this.scopeAt(t.start);
      let member: MemberInfo | undefined;
      if (isMember) {
        // Extract `a.b.c` chain end at this token.
        const chain: string[] = [];
        let k = i - 2;
        let ok = true;
        while (k >= 0) {
          const cur = list[k]!;
          if (cur.kind === 'ident') {
            chain.unshift(cur.text);
            const dot = list[k - 1];
            if (dot && dot.kind === 'punct' && (dot.text === '.' || dot.text === '?.')) {
              k -= 2;
              continue;
            }
            break;
          }
          ok = false;
          break;
        }
        if (!ok || !chain.length) {
          // Complex receiver (call result, computed member, etc.).
          member = { chain: [], objectText: '(expression)', property: t.text };
        } else {
          member = { chain, objectText: chain.join('.'), property: t.text };
        }
      }
      // Determine run of tokens for call arguments.
      let callArgsText: string | undefined;
      if (isCall && isMain) {
        let openIdx = i + 1;
        if (list[openIdx]?.kind === 'punct' && list[openIdx]!.text === '?.') openIdx += 1;
        if (list[openIdx]?.kind === 'punct' && list[openIdx]!.text === '(') {
          const close = this.closeOf(openIdx);
          if (close !== undefined) {
            const raw = this.text.slice(list[openIdx]!.end, this.tokens[close]!.start).trim();
            callArgsText = raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
          }
        }
      }
      const kind: RefKind = isMember
        ? (isCall ? 'call' : 'property')
        : (isType ? 'type' : (isCall ? 'call' : ((prev && prev.kind === 'punct' && (prev.text === '{' || prev.text === ',')) && (!next || (next.kind === 'punct' && (next.text === '}' || next.text === ',' || next.text === '='))) ? 'shorthand' : 'reference')));
      const lc = this.lc(t.start);
      this.refs.push({
        name: t.text,
        file: this.file,
        lang: this.lang,
        line: lc.line,
        column: lc.column,
        start: t.start,
        end: t.end,
        kind,
        ...(isCall ? { isCall: true } : {}),
        ...(isNew ? { isNew: true } : {}),
        ...(isWrite ? { isWrite: true } : {}),
        ...(isType ? { isType: true } : {}),
        ...(member ? { member } : {}),
        ...(callArgsText !== undefined ? { callArgsText } : {}),
        ...(scope ? { scopeId: scope.id } : {}),
      });
    }
  }
}

function parseTsFile(path: string, lang: LanguageId, text: string): FileAnalysis {
  const starts = computeLineStarts(text);
  const tokenized = tokenizeJs(text, starts);
  const parser = new TsParser(path, lang, text, starts, tokenized.tokens);
  parser.precomputeBrackets();
  parser.warnings.push(...tokenized.warnings);
  try {
    parser.parse();
  } catch (err) {
    parser.warnings.push(`parser stopped early: ${(err as Error).message}`);
  }
  const scopes = parser.buildScopes();
  try {
    parser.collectRefs();
  } catch (err) {
    parser.warnings.push(`reference scan stopped early: ${(err as Error).message}`);
  }
  const refs = parser.refs;
  const assignments = parser.assignments;
  const digest = createHash('sha256').update(`${lang}\u0000${path}\u0000${text}`).digest('hex');
  return {
    path, lang, text, lineStarts: starts,
    symbols: parser.symbols,
    refs,
    scopes,
    imports: parser.imports,
    exports: parser.exports,
    assignments,
    warnings: parser.warnings,
    digest,
  };
}

/* ------------------------------ Python tokenizer --------------------------- */

interface PyToken {
  kind: 'ident' | 'keyword' | 'number' | 'string' | 'op' | 'newline' | 'indent' | 'dedent' | 'eof';
  raw: string;
  text: string;
  value?: string | number | boolean | null | bigint;
  start: number;
  end: number;
  line: number;
  column: number;
  opaque?: string;
}

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
  'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  'match', 'case',
]);

const PY_NON_REF = new Set([
  ...PY_KEYWORDS,
]);

function decodePyString(body: string): string | undefined {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (c !== '\\') { out += c; continue; }
    i += 1;
    if (i >= body.length) return undefined;
    const e = body[i]!;
    const simple: Record<string, string> = {
      n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', a: '\x07', '0': '\0', '\\': '\\', "'": "'", '"': '"',
    };
    if (simple[e] !== undefined) { out += simple[e]; continue; }
    if (e === '\n') continue;
    if (e === 'x') {
      const hex = body.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 2; continue; }
      return undefined;
    }
    if (e === 'u') {
      const hex = body.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; continue; }
      return undefined;
    }
    if (e === 'U') {
      const hex = body.slice(i + 1, i + 9);
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff) { out += String.fromCodePoint(cp); i += 8; continue; }
      }
      return undefined;
    }
    out += e;
  }
  return out;
}

const PY_OPS = [
  '...', '**=', '//=', '>>=', '<<=', '**', '//', '==', '!=', '<=', '>=', ':=', '->',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '>>', '<<', '@=',
];

function tokenizePython(text: string, starts: readonly number[]): { tokens: PyToken[]; warnings: string[] } {
  const tokens: PyToken[] = [];
  const warnings: string[] = [];
  const n = text.length;
  let i = 0;
  let atLineStart = true;
  let bracket = 0;
  let lineHasCode = false;
  const indents: number[] = [0];

  const lc = (offset: number) => lineColAt(starts, offset);
  const emit = (kind: PyToken['kind'], start: number, end: number, content: string, extra: Partial<PyToken> = {}) => {
    const pos = lc(start);
    tokens.push({
      kind, raw: text.slice(start, end), text: content, start, end,
      line: pos.line, column: pos.column, ...extra,
    });
  };

  while (i < n) {
    // Handle indentation at the start of a logical line.
    if (atLineStart && bracket === 0) {
      let j = i;
      let col = 0;
      while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\f')) {
        if (text[j] === '\t') col = Math.floor(col / 8) * 8 + 8;
        else if (text[j] === '\f') col = 0;
        else col += 1;
        j += 1;
      }
      if (j >= n) { i = j; break; }
      const ch = text[j]!;
      if (ch === '\n' || ch === '\r' || ch === '#') {
        const nl = text.indexOf('\n', j);
        i = nl < 0 ? n : nl + (text[nl] === '\r' ? 0 : 0);
        if (nl >= 0) i = nl + 1;
        atLineStart = true;
        lineHasCode = false;
        continue;
      }
      const top = indents[indents.length - 1]!;
      if (col > top) {
        indents.push(col);
        emit('indent', j, j, '');
      } else if (col < top) {
        while (indents.length > 1 && col < indents[indents.length - 1]!) {
          indents.pop();
          emit('dedent', j, j, '');
        }
        if (col > indents[indents.length - 1]!) {
          warnings.push(`inconsistent indentation at line ${lc(j).line}`);
          indents.push(col);
          emit('indent', j, j, '');
        }
      }
      i = j;
      atLineStart = false;
      continue;
    }
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\f') { i += 1; continue; }
    if (ch === '#') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (ch === '\\') {
      let j = i + 1;
      if (text[j] === '\r') j += 1;
      if (text[j] === '\n') { i = j + 1; continue; }
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') {
        if (bracket === 0) {
          if (lineHasCode) emit('newline', i, i + 2, '');
          lineHasCode = false;
          atLineStart = true;
        }
        i += 2;
        continue;
      }
      if (bracket === 0) {
        if (lineHasCode) emit('newline', i, i + 1, '');
        lineHasCode = false;
        atLineStart = true;
      }
      i += 1;
      continue;
    }
    // String literal (with optional prefix).
    let p = i;
    while (p < n && p - i < 2 && /[rRbBuUfF]/.test(text[p]!)) p += 1;
    let quote = '';
    if (text.startsWith('"""', p) || text.startsWith("'''", p)) quote = text.slice(p, p + 3);
    else if (text[p] === '"' || text[p] === "'") quote = text[p]!;
    if (quote) {
      const prefix = text.slice(i, p);
      // Only treat the prefix as such when it is a valid single prefix token.
      if (prefix === '' || /^(?:[rRbBuUfF]|rb|br|fr|rf|Rb|bR|Br|rB|fR|Rf|b|B|u|U)$/.test(prefix)) {
        const start = i;
        const qStart = p;
        const qLen = quote.length;
        let j = qStart + qLen;
        let closed = false;
        while (j < n) {
          const c = text[j]!;
          if (c === '\\') { j += 2; continue; }
          if (qLen === 3 ? text.startsWith(quote, j) : c === quote) {
            j += qLen;
            closed = true;
            break;
          }
          if (qLen === 1 && (c === '\n' || c === '\r')) break;
          j += 1;
        }
        const body = text.slice(qStart + qLen, closed ? j - qLen : j);
        const lowered = prefix.toLowerCase();
        const rawStr = lowered.includes('r');
        const isBytes = lowered.includes('b');
        const isF = lowered.includes('f');
        let value: string | undefined;
        let opaque: string | undefined;
        if (!closed) {
          warnings.push(`unterminated string literal at line ${lc(start).line}`);
          opaque = 'unterminated string literal';
        } else if (isBytes) {
          opaque = 'bytes literal';
        } else if (isF) {
          // f-strings: literal only when no unescaped braces.
          const stripped = body.replace(/\{\{|\}\}/g, '');
          if (/[{}]/.test(stripped)) opaque = 'f-string literal';
          else value = rawStr ? body.replace(/\{\{/g, '{').replace(/\}\}/g, '}') : decodePyString(body.replace(/\{\{/g, '{').replace(/\}\}/g, '}'));
        } else {
          value = rawStr ? body : decodePyString(body);
          if (value === undefined) opaque = 'string literal could not be decoded';
        }
        emit('string', start, j, value ?? text.slice(start, j), {
          ...(value !== undefined ? { value } : {}),
          ...(opaque ? { opaque } : {}),
        });
        i = j;
        lineHasCode = true;
        if (qLen === 3) {
          // If a triple-quoted string contains newlines, the tokenizer stays on
          // the closing line; indentation handling resumes after the newline.
          const nlCount = text.slice(qStart, j).split('\n').length - 1;
          if (nlCount > 0) {
            // atLineStart only matters if the closing delimiter ends the line.
            const restIdx = text.indexOf('\n', j);
            const restLine = text.slice(j, restIdx < 0 ? n : restIdx);
            if (!restLine.trim() || restLine.trim().startsWith('#')) {
              // Will be handled by normal newline scanning.
            }
          }
        }
        continue;
      }
    }
    // Numbers
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      const rest = text.slice(i);
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)[jJ]?/.exec(rest);
      if (m) {
        const raw = m[0];
        let value: number | bigint | undefined;
        let opaque: string | undefined;
        if (/[jJ]$/.test(raw)) {
          opaque = 'complex number literal';
        } else {
          const clean = raw.replace(/_/g, '');
          if (/^0[xX][0-9a-fA-F]+$/.test(clean)) {
            const big = BigInt(clean);
            value = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
          } else if (/^0[bB][01]+$/.test(clean)) {
            const big = BigInt(clean);
            value = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
          } else if (/^0[oO][0-7]+$/.test(clean)) {
            const big = BigInt(clean);
            value = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
          } else if (/^\d+$/.test(clean)) {
            const big = BigInt(clean);
            value = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
          } else {
            const num = Number(clean);
            if (Number.isFinite(num)) value = num;
            else opaque = 'number literal could not be parsed';
          }
        }
        emit('number', i, i + raw.length, raw, {
          ...(value !== undefined ? { value } : {}),
          ...(opaque ? { opaque } : {}),
        });
        i += raw.length;
        lineHasCode = true;
        continue;
      }
    }
    // Identifiers / keywords
    if (/[A-Za-z_]/.test(ch) || (ch.charCodeAt(0) > 127 && /[\p{ID_Start}]/u.test(ch))) {
      const start = i;
      i += 1;
      while (i < n && (/[A-Za-z0-9_]/.test(text[i]!) || (text[i]!.charCodeAt(0) > 127 && /[\p{ID_Continue}]/u.test(text[i]!)))) i += 1;
      const word = text.slice(start, i);
      const isKw = PY_KEYWORDS.has(word);
      emit(isKw ? 'keyword' : 'ident', start, i, word);
      lineHasCode = true;
      continue;
    }
    // Operators
    const three = text.slice(i, i + 3);
    const two = text.slice(i, i + 2);
    if (PY_OPS.includes(three)) {
      emit('op', i, i + 3, three); i += 3; lineHasCode = true; continue;
    }
    if (PY_OPS.includes(two)) {
      emit('op', i, i + 2, two); i += 2; lineHasCode = true; continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') bracket += 1;
    else if (ch === ')' || ch === ']' || ch === '}') bracket = Math.max(0, bracket - 1);
    emit('op', i, i + 1, ch);
    i += 1;
    lineHasCode = true;
  }
  while (indents.length > 1) {
    indents.pop();
    const pos = n;
    const l = lc(pos);
    tokens.push({ kind: 'dedent', raw: '', text: '', start: pos, end: pos, line: l.line, column: l.column });
  }
  const l = lc(n);
  tokens.push({ kind: 'eof', raw: '', text: '', start: n, end: n, line: l.line, column: l.column });
  return { tokens, warnings };
}

/* --------------------------- Python value expressions ---------------------- */

interface PyTemplateParseResult {
  kind: 'template';
  quasis: string[];
  exprs: ValueExpr[];
}

function parsePyFStringTemplate(raw: string): PyTemplateParseResult | null {
  const m = /^([rRbBuUfF]*)(?:("""|'''|"|'))([\s\S]*)\2$/.exec(raw);
  if (!m) return null;
  const prefix = (m[1] ?? '').toLowerCase();
  const body = m[3] ?? '';
  if (!prefix.includes('f')) return null;
  const quasis: string[] = [];
  const exprs: ValueExpr[] = [];
  let literal = '';
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c === '{' && body[i + 1] === '{') { literal += '{'; i += 2; continue; }
    if (c === '}' && body[i + 1] === '}') { literal += '}'; i += 2; continue; }
    if (c === '{') {
      quasis.push(literal);
      literal = '';
      let depth = 1;
      let q = i + 1;
      let quote: string | null = null;
      while (q < body.length && depth > 0) {
        const ch = body[q]!;
        if (quote) {
          if (ch === '\\') { q += 2; continue; }
          if (ch === quote) quote = null;
          q += 1;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; q += 1; continue; }
        if (ch === '{' || ch === '(' || ch === '[') { q += 1; continue; }
        if (ch === '}' || ch === ')' || ch === ']') {
          if (ch === '}') depth -= 1;
          if (depth === 0) break;
          q += 1;
          continue;
        }
        q += 1;
      }
      if (depth !== 0) return null;
      let inner = body.slice(i + 1, q).trim();
      // Conversion (`!r`) and format specs (`:...`) require knowing runtime
      // representation rules; refuse them honestly instead of guessing.
      let d = 0;
      let conv = false;
      for (let k = 0; k < inner.length; k += 1) {
        const ch = inner[k]!;
        if (ch === '(' || ch === '[' || ch === '{') d += 1;
        else if (ch === ')' || ch === ']' || ch === '}') d -= 1;
        else if (d === 0 && (ch === ':' || (ch === '!' && inner[k + 1] !== '='))) { conv = true; break; }
      }
      if (conv) return null;
      if (!inner) return null;
      const starts = computeLineStarts(inner);
      const innerTokens = tokenizePython(inner, starts).tokens
        .filter((t) => t.kind !== 'eof' && t.kind !== 'newline' && t.kind !== 'indent' && t.kind !== 'dedent');
      if (!innerTokens.length) return null;
      const expr = new PyExprParser(innerTokens, 0, innerTokens.length, inner).parse();
      exprs.push(expr);
      i = q + 1;
      continue;
    }
    literal += c;
    i += 1;
  }
  quasis.push(literal);
  if (exprs.length === 0) return null;
  return { kind: 'template', quasis, exprs };
}

class PyExprParser {
  private pos = 0;
  private readonly spans = new WeakMap<ValueExpr, { start: number; end: number }>();
  constructor(
    private readonly tokens: PyToken[],
    private readonly from: number,
    private readonly to: number,
    private readonly text: string,
  ) {}

  parse(): ValueExpr {
    if (this.from >= this.to) return this.opaque('', 'there is no initializer expression');
    this.pos = this.from;
    const expr = this.parseTernary();
    if (this.pos < this.to) {
      const rest = this.tokens[this.pos]!;
      return this.opaque(this.rawRange(this.from, this.to), `expression contains unsupported token "${rest.raw}"`);
    }
    return expr;
  }

  private rawRange(from: number, to: number): string {
    const a = this.tokens[from];
    const b = this.tokens[Math.max(from, to - 1)];
    if (!a || !b) return '';
    return this.text.slice(a.start, b.end).trim();
  }

  private opaque(raw: string, reason: string): ValueExpr {
    return { kind: 'opaque', raw, reason };
  }

  private setSpan<T extends ValueExpr>(expr: T, startIdx: number, endIdx: number): T {
    this.spans.set(expr, {
      start: this.tokens[startIdx]?.start ?? 0,
      end: this.tokens[Math.max(startIdx, endIdx - 1)]?.end ?? 0,
    });
    return expr;
  }

  private peek(off = 0): PyToken | undefined {
    const idx = this.pos + off;
    return idx >= this.from && idx < this.to ? this.tokens[idx] : undefined;
  }

  private isOp(tok: PyToken | undefined, text: string): boolean {
    return !!tok && (tok.kind === 'op' || tok.kind === 'keyword') && tok.text === text;
  }

  private parseTernary(): ValueExpr {
    const value = this.parseOr();
    if (this.isOp(this.peek(), 'if')) {
      this.pos += 1;
      const test = this.parseOr();
      if (this.isOp(this.peek(), 'else')) {
        this.pos += 1;
        const alt = this.parseTernary();
        const s = this.spans.get(value)?.start ?? 0;
        const e = this.spans.get(alt)?.end ?? 0;
        const expr: ValueExpr = { kind: 'conditional', test, consequent: value, alternate: alt, raw: rawBetween(this.text, s, e) };
        return this.setSpan(expr, this.from, this.pos);
      }
    }
    return value;
  }

  private parseOr(): ValueExpr { return this.parseBinaryLevel(['or']); }
  private parseAnd(): ValueExpr { return this.parseBinaryLevel(['and']); }

  private parseBinaryLevel(ops: string[]): ValueExpr {
    if (ops[0] === 'and') {
      let left = this.parseNot();
      while (this.isOp(this.peek(), 'and')) {
        const tok = this.peek()!;
        this.pos += 1;
        const right = this.parseNot();
        const s = this.spans.get(left)?.start ?? tok.start;
        const e = this.spans.get(right)?.end ?? tok.end;
        left = { kind: 'binary', op: 'and', left, right, raw: rawBetween(this.text, s, e) };
        this.spans.set(left, { start: s, end: e });
      }
      return left;
    }
    let left = this.parseAnd();
    while (this.isOp(this.peek(), 'or')) {
      const tok = this.peek()!;
      this.pos += 1;
      const right = this.parseAnd();
      const s = this.spans.get(left)?.start ?? tok.start;
      const e = this.spans.get(right)?.end ?? tok.end;
      left = { kind: 'binary', op: 'or', left, right, raw: rawBetween(this.text, s, e) };
      this.spans.set(left, { start: s, end: e });
    }
    return left;
  }

  private parseNot(): ValueExpr {
    if (this.isOp(this.peek(), 'not')) {
      const tok = this.peek()!;
      this.pos += 1;
      const arg = this.parseNot();
      const s = tok.start;
      const e = this.spans.get(arg)?.end ?? tok.end;
      const expr: ValueExpr = { kind: 'unary', op: 'not', arg, raw: rawBetween(this.text, s, e) };
      this.spans.set(expr, { start: s, end: e });
      return expr;
    }
    return this.parseComparison();
  }

  private parseComparison(): ValueExpr {
    let left = this.parseBitOr();
    for (;;) {
      const tok = this.peek();
      if (!tok) break;
      const isCmp = (tok.kind === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(tok.text))
        || (tok.kind === 'keyword' && ['in', 'is'].includes(tok.text));
      if (!isCmp) break;
      let op = tok.text;
      this.pos += 1;
      if (op === 'is' && this.isOp(this.peek(), 'not')) { op = 'is not'; this.pos += 1; }
      if (op === 'in' || (op === 'is' && false)) {
        // `not in` is parsed from the `not` keyword if present.
      }
      if (tok.text === 'not' && this.isOp(this.peek(), 'in')) { op = 'not in'; }
      const right = this.parseBitOr();
      const s = this.spans.get(left)?.start ?? tok.start;
      const e = this.spans.get(right)?.end ?? tok.end;
      left = { kind: 'binary', op, left, right, raw: rawBetween(this.text, s, e) };
      this.spans.set(left, { start: s, end: e });
    }
    // `not in` appears as `not` keyword after left operand; handle it here.
    if (this.isOp(this.peek(), 'not') && this.isOp(this.peek(1), 'in')) {
      const tok = this.peek()!;
      this.pos += 2;
      const right = this.parseBitOr();
      const s = this.spans.get(left)?.start ?? tok.start;
      const e = this.spans.get(right)?.end ?? tok.end;
      left = { kind: 'binary', op: 'not in', left, right, raw: rawBetween(this.text, s, e) };
      this.spans.set(left, { start: s, end: e });
    }
    return left;
  }

  private parseBitOr(): ValueExpr { return this.parseBinaryOps(['|'], () => this.parseBitXor()); }
  private parseBitXor(): ValueExpr { return this.parseBinaryOps(['^'], () => this.parseBitAnd()); }
  private parseBitAnd(): ValueExpr { return this.parseBinaryOps(['&'], () => this.parseShift()); }
  private parseShift(): ValueExpr { return this.parseBinaryOps(['<<', '>>'], () => this.parseArith()); }
  private parseArith(): ValueExpr { return this.parseBinaryOps(['+', '-'], () => this.parseTerm()); }
  private parseTerm(): ValueExpr { return this.parseBinaryOps(['*', '/', '//', '%', '@'], () => this.parseUnary()); }

  private parseBinaryOps(ops: string[], next: () => ValueExpr): ValueExpr {
    let left = next();
    while (true) {
      const tok = this.peek();
      if (!tok || tok.kind !== 'op' || !ops.includes(tok.text)) break;
      this.pos += 1;
      const right = next();
      const s = this.spans.get(left)?.start ?? tok.start;
      const e = this.spans.get(right)?.end ?? tok.end;
      left = { kind: 'binary', op: tok.text, left, right, raw: rawBetween(this.text, s, e) };
      this.spans.set(left, { start: s, end: e });
    }
    return left;
  }

  private parseUnary(): ValueExpr {
    const tok = this.peek();
    if (tok && ((tok.kind === 'op' && ['+', '-', '~'].includes(tok.text)) || (tok.kind === 'keyword' && tok.text === 'not'))) {
      this.pos += 1;
      const arg = this.parseUnary();
      const s = tok.start;
      const e = this.spans.get(arg)?.end ?? tok.end;
      const expr: ValueExpr = { kind: 'unary', op: tok.text, arg, raw: rawBetween(this.text, s, e) };
      this.spans.set(expr, { start: s, end: e });
      return expr;
    }
    if (tok && tok.kind === 'keyword' && tok.text === 'await') {
      this.pos += 1;
      const arg = this.parseUnary();
      return this.opaque(rawBetween(this.text, tok.start, this.spans.get(arg)?.end ?? tok.end), 'await requires runtime evaluation');
    }
    return this.parsePower();
  }

  private parsePower(): ValueExpr {
    let base = this.parsePostfix();
    if (this.isOp(this.peek(), '**')) {
      const tok = this.peek()!;
      this.pos += 1;
      const exp = this.parseUnary();
      const s = this.spans.get(base)?.start ?? tok.start;
      const e = this.spans.get(exp)?.end ?? tok.end;
      base = { kind: 'binary', op: '**', left: base, right: exp, raw: rawBetween(this.text, s, e) };
      this.spans.set(base, { start: s, end: e });
    }
    return base;
  }

  private parsePostfix(): ValueExpr {
    let expr = this.parsePrimary();
    for (;;) {
      const tok = this.peek();
      if (!tok) break;
      if (this.isOp(tok, '.')) {
        this.pos += 1;
        const prop = this.peek();
        if (!prop) break;
        this.pos += 1;
        const s = this.spans.get(expr)?.start ?? tok.start;
        const e = prop.end;
        const next: ValueExpr = {
          kind: 'member', object: expr, property: prop.text, raw: rawBetween(this.text, s, e),
        };
        this.spans.set(next, { start: s, end: e });
        expr = next;
        continue;
      }
      if (this.isOp(tok, '(')) {
        const s = this.spans.get(expr)?.start ?? tok.start;
        const close = this.findClose(this.pos, '(', ')');
        const args: ValueExpr[] = [];
        // Parse call arguments if simple (for call classification and nested AST).
        let q = this.pos + 1;
        let argStart = q;
        let depth = 0;
        while (q < close) {
          const t = this.tokens[q]!;
          if (t.kind === 'op') {
            if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
            else if (t.text === ',' && depth === 0) {
              if (argStart < q) args.push(new PyExprParser(this.tokens, argStart, q, this.text).parse());
              argStart = q + 1;
            }
          }
          q += 1;
        }
        if (argStart < close) args.push(new PyExprParser(this.tokens, argStart, close, this.text).parse());
        const endTok = this.tokens[close] ?? this.tokens[this.pos]!;
        const next: ValueExpr = { kind: 'call', callee: expr, args, raw: rawBetween(this.text, s, endTok.end) };
        this.spans.set(next, { start: s, end: endTok.end });
        this.pos = close + 1;
        expr = next;
        continue;
      }
      if (this.isOp(tok, '[')) {
        const s = this.spans.get(expr)?.start ?? tok.start;
        const close = this.findClose(this.pos, '[', ']');
        const endTok = this.tokens[close] ?? tok;
        const next = this.opaque(rawBetween(this.text, s, endTok.end), 'subscript requires runtime evaluation');
        this.spans.set(next, { start: s, end: endTok.end });
        this.pos = close + 1;
        expr = next;
        continue;
      }
      break;
    }
    return expr;
  }

  private findClose(openIdx: number, open: string, close: string): number {
    let depth = 0;
    for (let i = openIdx; i < this.to; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'op') continue;
      if (t.text === open) depth += 1;
      else if (t.text === close) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return this.to - 1;
  }

  private parsePrimary(): ValueExpr {
    const tok = this.peek();
    if (!tok) return this.opaque('', 'expression is incomplete');
    const startIdx = this.pos;
    if (tok.kind === 'number') {
      this.pos += 1;
      if (tok.value === undefined) {
        return this.setSpan(this.opaque(tok.raw, tok.opaque ?? 'number literal could not be parsed'), startIdx, this.pos);
      }
      const expr: ValueExpr = typeof tok.value === 'bigint'
        ? { kind: 'literal', lit: 'bigint', value: tok.value, raw: tok.raw }
        : { kind: 'literal', lit: 'number', value: tok.value, raw: tok.raw };
      return this.setSpan(expr, startIdx, this.pos);
    }
    if (tok.kind === 'string') {
      this.pos += 1;
      if (tok.opaque === 'f-string literal') {
        const raw = this.text.slice(tok.start, tok.end);
        const tpl = parsePyFStringTemplate(raw);
        if (tpl) return this.setSpan({ ...tpl, raw }, startIdx, this.pos);
        return this.setSpan(this.opaque(tok.raw, 'f-string could not be parsed statically'), startIdx, this.pos);
      }
      if (tok.value === undefined || tok.opaque) {
        return this.setSpan(this.opaque(tok.raw, tok.opaque ?? 'string literal could not be decoded'), startIdx, this.pos);
      }
      const expr: ValueExpr = { kind: 'literal', lit: 'string', value: tok.value, raw: tok.raw };
      return this.setSpan(expr, startIdx, this.pos);
    }
    if (tok.kind === 'keyword' && (tok.text === 'True' || tok.text === 'False' || tok.text === 'None')) {
      this.pos += 1;
      const lit: LiteralKind = tok.text === 'None' ? 'null' : 'boolean';
      const value = tok.text === 'None' ? null : (tok.text === 'True');
      return this.setSpan({ kind: 'literal', lit, value, raw: tok.text }, startIdx, this.pos);
    }
    if (tok.kind === 'keyword' && tok.text === 'lambda') {
      this.pos = this.to;
      return this.setSpan(this.opaque(this.rawRange(startIdx, this.to), 'lambda expression'), startIdx, this.to);
    }
    if (this.isOp(tok, '(')) {
      const close = this.findClose(this.pos, '(', ')');
      const hasComma = this.tokens.slice(this.pos + 1, close).some((t, idx, arr) => {
        if (t.kind !== 'op' || t.text !== ',') return false;
        let depth = 0;
        for (let k = 0; k < idx; k += 1) {
          const x = arr[k]!;
          if (x.kind === 'op' && ['(', '[', '{'].includes(x.text)) depth += 1;
          else if (x.kind === 'op' && [')', ']', '}'].includes(x.text)) depth -= 1;
        }
        return depth === 0;
      });
      if (hasComma) {
        const items = this.splitItems(this.pos + 1, close);
        this.pos = close + 1;
        return this.setSpan({ kind: 'array', items, raw: this.rawRange(startIdx, this.pos) }, startIdx, this.pos);
      }
      const inner = new PyExprParser(this.tokens, this.pos + 1, close, this.text).parse();
      this.pos = close + 1;
      this.spans.set(inner, this.spans.get(inner) ?? { start: tok.start, end: this.tokens[close]?.end ?? tok.end });
      return inner;
    }
    if (this.isOp(tok, '[')) {
      const close = this.findClose(this.pos, '[', ']');
      const items = this.splitItems(this.pos + 1, close);
      this.pos = close + 1;
      return this.setSpan({ kind: 'array', items, raw: this.rawRange(startIdx, this.pos) }, startIdx, this.pos);
    }
    if (this.isOp(tok, '{')) {
      const close = this.findClose(this.pos, '{', '}');
      // Dict/set literal: only evaluate simple `key: value` dicts.
      const parts = this.splitItems(this.pos + 1, close);
      const properties: Array<{ key: string; value: ValueExpr }> = [];
      let opaqueReason: string | null = null;
      let q = this.pos + 1;
      while (q < close) {
        let d = 0;
        let colon = -1;
        let end = q;
        for (; end < close; end += 1) {
          const t = this.tokens[end]!;
          if (t.kind === 'op') {
            if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
            else if (t.text === ',' && d === 0) break;
            else if (t.text === ':' && d === 0 && colon < 0) colon = end;
          }
        }
        if (colon > q) {
          const kTok = this.tokens[q];
          if (kTok && kTok.kind === 'string' && kTok.value !== undefined) {
            properties.push({
              key: String(kTok.value),
              value: new PyExprParser(this.tokens, colon + 1, end, this.text).parse(),
            });
          } else if (kTok && (kTok.kind === 'ident' || kTok.kind === 'number')) {
            properties.push({
              key: kTok.text,
              value: new PyExprParser(this.tokens, colon + 1, end, this.text).parse(),
            });
          } else {
            opaqueReason = 'dict key is not a literal';
          }
        } else {
          opaqueReason = 'set literal';
        }
        q = end + 1;
      }
      this.pos = close + 1;
      if (opaqueReason) return this.setSpan(this.opaque(this.rawRange(startIdx, this.pos), opaqueReason), startIdx, this.pos);
      void parts;
      return this.setSpan({ kind: 'object', properties, raw: this.rawRange(startIdx, this.pos) }, startIdx, this.pos);
    }
    if (tok.kind === 'ident') {
      this.pos += 1;
      return this.setSpan({ kind: 'ident', name: tok.text, raw: tok.text }, startIdx, this.pos);
    }
    // Unknown token
    this.pos += 1;
    return this.setSpan(this.opaque(tok.raw, `unsupported expression token "${tok.raw}"`), startIdx, this.pos);
  }

  private splitItems(from: number, to: number): ValueExpr[] {
    const items: ValueExpr[] = [];
    let start = from;
    let depth = 0;
    for (let i = from; i <= to; i += 1) {
      const t = i < to ? this.tokens[i] : undefined;
      if (t && t.kind === 'op') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (t.text === ',' && depth === 0) {
          if (start < i) items.push(new PyExprParser(this.tokens, start, i, this.text).parse());
          start = i + 1;
        }
      }
    }
    if (start < to) items.push(new PyExprParser(this.tokens, start, to, this.text).parse());
    return items;
  }
}

function parsePyValueExpr(tokens: readonly PyToken[], from: number, to: number, text: string): ValueExpr {
  return new PyExprParser(tokens as PyToken[], from, to, text).parse();
}

/* ------------------------------- Python parser ----------------------------- */

interface PyCtx {
  ownerClassId?: string;
  names: Set<string>;
  ownerFunctionId?: string;
  isClassBody?: boolean;
}

class PyParser {
  readonly symbols: SymbolDef[] = [];
  readonly refs: RefRecord[] = [];
  readonly scopes: ScopeNode[] = [];
  readonly imports: ImportRecord[] = [];
  readonly exports: ExportSpec[] = [];
  readonly assignments: AssignmentRecord[] = [];
  readonly warnings: string[] = [];
  readonly typeRanges: Array<{ start: number; end: number }> = [];
  private readonly declNameOffsets = new Set<number>();
  private readonly skipRefRanges: Array<{ start: number; end: number }> = [];
  private readonly scopeNodesById = new Map<string, ScopeNode>();
  private readonly symbolById = new Map<string, SymbolDef>();
  private readonly classNames = new Map<string, Set<string>>();
  private readonly bracketMatch = new Map<number, number>();
  private readonly pendingDecorators: string[] = [];
  private pos = 0;

  constructor(
    readonly file: string,
    readonly lang: LanguageId,
    readonly text: string,
    readonly starts: readonly number[],
    readonly tokens: PyToken[],
  ) {
    this.addScope('module', 0, text.length);
  }

  private lc(offset: number): { line: number; column: number } {
    return lineColAt(this.starts, offset);
  }

  private addScope(kind: ScopeNode['kind'], start: number, end: number): string {
    const id = `${this.file}#scope:${kind}:${start}:${end}`;
    if (!this.scopeNodesById.has(id)) {
      const node: ScopeNode = { id, kind, start, end, parentId: null, symbolIds: [] };
      this.scopes.push(node);
      this.scopeNodesById.set(id, node);
    }
    return id;
  }

  private addSymbol(input: {
    name: string; kind: SymbolKind;
    nameStart: number; nameEnd: number;
    start?: number; end?: number;
    scopeAnchor?: number;
    exported?: boolean;
    visibility?: SymbolDef['visibility'];
    isConst?: boolean;
    isAsync?: boolean;
    hasBody?: boolean;
    signature?: Signature;
    declaredType?: string;
    initializer?: string;
    initExpr?: ValueExpr;
    decorators?: string[];
    extendsNames?: string[];
    ownerClassId?: string;
    importSpecifier?: string;
    importName?: string;
    isNamespaceImport?: boolean;
    destructured?: boolean;
    note?: string;
  }): SymbolDef {
    const lcPos = this.lc(input.nameStart);
    const endPos = this.lc(Math.max(input.nameStart, (input.end ?? input.nameEnd) - 1));
    const sym: SymbolDef = {
      id: makeId(this.file, input.name, input.nameStart, input.kind),
      name: input.name, kind: input.kind,
      file: this.file, lang: this.lang,
      line: lcPos.line, column: lcPos.column,
      endLine: endPos.line, endColumn: endPos.column,
      nameStart: input.nameStart, nameEnd: input.nameEnd,
      start: input.start ?? input.nameStart,
      end: input.end ?? input.nameEnd,
      scopeAnchor: input.scopeAnchor ?? input.nameStart,
      exported: input.exported ?? false,
      ...(input.visibility ? { visibility: input.visibility } : {}),
      ...(input.isConst !== undefined ? { isConst: input.isConst } : {}),
      ...(input.isAsync !== undefined ? { isAsync: input.isAsync } : {}),
      ...(input.hasBody !== undefined ? { hasBody: input.hasBody } : {}),
      ...(input.signature ? { signature: input.signature } : {}),
      ...(input.declaredType !== undefined ? { declaredType: input.declaredType } : {}),
      ...(input.initializer !== undefined ? { initializer: input.initializer } : {}),
      ...(input.initExpr ? { initExpr: input.initExpr } : {}),
      ...(input.decorators && input.decorators.length ? { decorators: input.decorators.slice() } : {}),
      ...(input.extendsNames && input.extendsNames.length ? { extendsNames: input.extendsNames } : {}),
      ...(input.ownerClassId ? { ownerClassId: input.ownerClassId } : {}),
      ...(input.importSpecifier !== undefined ? { importSpecifier: input.importSpecifier } : {}),
      ...(input.importName !== undefined ? { importName: input.importName } : {}),
      ...(input.isNamespaceImport !== undefined ? { isNamespaceImport: input.isNamespaceImport } : {}),
      ...(input.destructured !== undefined ? { destructured: input.destructured } : {}),
      ...(input.note ? { note: input.note } : {}),
      sourceLine: lineTextAt(this.text, this.starts, lcPos.line),
    };
    this.symbols.push(sym);
    this.symbolById.set(sym.id, sym);
    this.declNameOffsets.add(sym.nameStart);
    return sym;
  }

  precomputeBrackets(): void {
    const stack: number[] = [];
    const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
    for (let i = 0; i < this.tokens.length; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'op') continue;
      if (t.text === '(' || t.text === '[' || t.text === '{') stack.push(i);
      else if (t.text === ')' || t.text === ']' || t.text === '}') {
        const want = pairs[t.text]!;
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          const open = stack[k]!;
          if (this.tokens[open]!.text === want) {
            this.bracketMatch.set(open, i);
            this.bracketMatch.set(i, open);
            stack.length = k;
            break;
          }
        }
      }
    }
  }

  private peek(off = 0): PyToken | undefined {
    return this.tokens[this.pos + off];
  }

  private isOp(idx: number, text: string): boolean {
    const t = this.tokens[idx];
    return !!t && (t.kind === 'op' || t.kind === 'keyword') && t.text === text;
  }

  private isWord(idx: number, text: string): boolean {
    const t = this.tokens[idx];
    return !!t && t.kind === 'ident' && t.text === text;
  }

  private raw(fromIdx: number, toIdx: number): string {
    const a = this.tokens[fromIdx];
    const b = this.tokens[Math.max(fromIdx, toIdx - 1)];
    if (!a || !b) return '';
    return this.text.slice(a.start, b.end);
  }

  parse(): void {
    const ctx: PyCtx = { names: new Set() };
    this.parseStatements(ctx);
  }

  private skipNewlines(): void {
    while (this.peek()?.kind === 'newline') this.pos += 1;
  }

  private parseStatements(ctx: PyCtx): void {
    for (;;) {
      this.skipNewlines();
      const t = this.peek();
      if (!t || t.kind === 'dedent' || t.kind === 'eof') return;
      if (t.kind === 'indent') { this.pos += 1; continue; }
      if (t.kind === 'op' && t.text === '@') {
        const dStart = this.pos;
        const lineEnd = this.lineEndIdx(this.pos);
        this.pendingDecorators.push(this.raw(dStart, lineEnd));
        this.pos = lineEnd;
        continue;
      }
      this.parseStatement(ctx);
    }
  }

  private lineEndIdx(from: number): number {
    let i = from;
    while (i < this.tokens.length) {
      const k = this.tokens[i]!.kind;
      if (k === 'newline' || k === 'dedent' || k === 'eof') return i;
      i += 1;
    }
    return i;
  }

  private parseStatement(ctx: PyCtx): void {
    this.skipNewlines();
    const t = this.peek();
    if (!t) return;
    const isKw = (x: PyToken | undefined, word: string): boolean =>
      !!x && (x.kind === 'keyword' || x.kind === 'ident') && x.text === word;
    if (isKw(t, 'async') && isKw(this.tokens[this.pos + 1], 'def')) {
      this.pos += 1;
      this.parseDef(ctx, true);
      return;
    }
    if (isKw(t, 'def')) {
      this.parseDef(ctx, false);
      return;
    }
    if (isKw(t, 'class')) {
      this.parseClass(ctx);
      return;
    }
    if (isKw(t, 'import') || isKw(t, 'from')) {
      this.parseImport(ctx);
      return;
    }
    if (t.kind === 'keyword' && ['if', 'elif', 'else', 'while', 'for', 'try', 'except', 'finally', 'with', 'match', 'case'].includes(t.text)) {
      this.parseCompound(ctx);
      return;
    }
    // Simple statement(s) up to newline/dedent/eof, possibly separated by `;`.
    const lineEnd = this.lineEndIdx(this.pos);
    let segStart = this.pos;
    for (let i = this.pos; i < lineEnd; i += 1) {
      const tok = this.tokens[i]!;
      if (tok.kind === 'op' && tok.text === ';') {
        if (i > segStart) this.parseSimpleStatement(segStart, i, ctx);
        segStart = i + 1;
      }
    }
    if (lineEnd > segStart) this.parseSimpleStatement(segStart, lineEnd, ctx);
    this.pos = lineEnd;
    if (this.peek()?.kind === 'newline') this.pos += 1;
    this.pendingDecorators.length = 0;
  }

  private topLevelIndex(tokens: PyToken[], from: number, to: number, pred: (t: PyToken, idx: number) => boolean): number {
    let depth = 0;
    for (let i = from; i < to; i += 1) {
      const t = tokens[i]!;
      if (t.kind === 'op') {
        if (t.text === '(' || t.text === '[' || t.text === '{') { depth += 1; continue; }
        if (t.text === ')' || t.text === ']' || t.text === '}') { depth -= 1; continue; }
      }
      if (depth === 0 && pred(t, i)) return i;
    }
    return -1;
  }

  private parseCompound(ctx: PyCtx): void {
    const start = this.pos;
    const lineEnd = this.lineEndIdx(start);
    // Locate the header colon at depth 0.
    let colon = -1;
    let depth = 0;
    for (let i = start; i < lineEnd; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'op') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (t.text === ':' && depth === 0) { colon = i; break; }
      }
    }
    if (colon < 0) {
      // Not a compound header (e.g. `match` used as a name): treat as simple.
      this.parseSimpleStatement(start, lineEnd, ctx);
      this.pos = lineEnd + (this.peek()?.kind === 'newline' ? 1 : 0);
      return;
    }
    // Loop variable declaration: `for x in ...:` / `with ... as x:`
    const kw = this.tokens[start]!;
    if (kw.text === 'for') {
      const inIdx = this.topLevelIndex(this.tokens, start + 1, colon, (x) => x.kind === 'keyword' && x.text === 'in');
      if (inIdx > start + 1) {
        this.declareTargets(start + 1, inIdx, ctx, { kind: 'variable', isConst: false, note: 'loop target' });
      }
    } else if (kw.text === 'with' || kw.text === 'except') {
      let d = 0;
      for (let i = start + 1; i < colon; i += 1) {
        const x = this.tokens[i]!;
        if (x.kind === 'op') {
          if (x.text === '(' || x.text === '[' || x.text === '{') d += 1;
          else if (x.text === ')' || x.text === ']' || x.text === '}') d -= 1;
        } else if (d === 0 && x.kind === 'keyword' && x.text === 'as') {
          const target = this.tokens[i + 1];
          if (target && target.kind === 'ident') {
            this.declareTargets(i + 1, i + 2, ctx, { kind: 'variable', isConst: false, note: 'context binding' });
          }
        }
      }
    }
    // Parse the suite after the colon.
    this.pos = colon + 1;
    this.parseSuite(ctx);
  }

  private parseSuite(ctx: PyCtx): { endOffset: number } {
    // Single-line suite: tokens until newline.
    if (this.peek()?.kind !== 'newline') {
      const lineEnd = this.lineEndIdx(this.pos);
      const start = this.pos;
      if (lineEnd > start) {
        // Simple statement(s) on the same line.
        let segStart = start;
        for (let i = start; i < lineEnd; i += 1) {
          const t = this.tokens[i]!;
          if (t.kind === 'op' && t.text === ';') {
            if (i > segStart) this.parseSimpleStatement(segStart, i, ctx);
            segStart = i + 1;
          }
        }
        if (lineEnd > segStart) this.parseSimpleStatement(segStart, lineEnd, ctx);
      }
      const end = this.tokens[Math.max(start, lineEnd - 1)]?.end ?? this.tokens[lineEnd]?.start ?? 0;
      this.pos = lineEnd;
      if (this.peek()?.kind === 'newline') this.pos += 1;
      return { endOffset: end };
    }
    // Indented block.
    this.pos += 1; // newline
    while (this.peek()?.kind === 'newline') this.pos += 1;
    if (this.peek()?.kind !== 'indent') {
      // Empty suite (invalid Python): report and return at the colon line end.
      const prev = this.tokens[this.pos - 1];
      this.warnings.push(`expected an indented block at line ${prev?.line ?? 0}`);
      // Still parse following statements at this level to recover.
      return { endOffset: prev?.end ?? 0 };
    }
    this.pos += 1; // indent
    this.parseStatements(ctx);
    // consume the matching dedent if present
    let endOffset = this.tokens[this.pos]?.start ?? this.tokens[this.tokens.length - 1]?.end ?? 0;
    if (this.peek()?.kind === 'dedent') {
      endOffset = this.peek()!.start;
      this.pos += 1;
    }
    while (this.peek()?.kind === 'newline') this.pos += 1;
    return { endOffset };
  }

  private parseParams(openIdx: number, closeIdx: number, opts: { createSymbols: boolean; scopeAnchor?: number; ownerClassId?: string }): ParamInfo[] {
    const params: ParamInfo[] = [];
    const segments: Array<{ from: number; to: number }> = [];
    let segStart = openIdx + 1;
    let depth = 0;
    for (let i = openIdx + 1; i < closeIdx; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'op') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (t.text === ',' && depth === 0) {
          segments.push({ from: segStart, to: i });
          segStart = i + 1;
        }
      }
    }
    if (segStart < closeIdx) segments.push({ from: segStart, to: closeIdx });
    for (const seg of segments) {
      if (seg.from >= seg.to) continue;
      let k = seg.from;
      const first = this.tokens[k]!;
      if (first.kind === 'op' && first.text === '/') continue; // positional-only marker
      if (first.kind === 'op' && first.text === '*') {
        if (k + 1 >= seg.to) continue; // bare `*` keyword-only marker
      }
      let rest = false;
      let keywordRest = false;
      if (this.isOp(k, '*')) {
        rest = true;
        k += 1;
        if (this.isOp(k, '*')) { keywordRest = true; k += 1; }
      }
      const nameTok = this.tokens[k];
      if (!nameTok || nameTok.kind !== 'ident') continue;
      k += 1;
      let optional = false;
      let typeText: string | undefined;
      let hasDefault = false;
      let defaultText: string | undefined;
      if (this.isOp(k, ':')) {
        // Annotation ends at `=` or segment end.
        let d = 0;
        let q = k + 1;
        let begin = q;
        while (q < seg.to) {
          const t = this.tokens[q]!;
          if (t.kind === 'op') {
            if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
            else if (t.text === '=' && d === 0) break;
          }
          q += 1;
        }
        typeText = this.raw(begin, q).trim() || undefined;
        if (begin < q) {
          const a = this.tokens[begin]!;
          const b = this.tokens[q - 1]!;
          this.typeRanges.push({ start: a.start, end: b.end });
        }
        k = q;
      }
      if (this.isOp(k, '=')) {
        hasDefault = true;
        defaultText = this.raw(k + 1, seg.to).trim();
        optional = true;
        k = seg.to;
      }
      const lcPos = this.lc(nameTok.start);
      params.push({
        name: keywordRest ? `**${nameTok.text}` : (rest ? `*${nameTok.text}` : nameTok.text),
        ...(typeText ? { type: typeText } : {}),
        ...(optional ? { optional: true } : {}),
        ...(rest ? { rest: true } : {}),
        ...(hasDefault ? { hasDefault: true, defaultText } : {}),
        line: lcPos.line, column: lcPos.column,
      });
      if (opts.createSymbols) {
        this.addSymbol({
          name: nameTok.text, kind: 'parameter',
          nameStart: nameTok.start, nameEnd: nameTok.end,
          start: nameTok.start, end: nameTok.end,
          scopeAnchor: opts.scopeAnchor ?? this.tokens[openIdx]!.start,
          exported: false, visibility: 'local',
          ...(typeText ? { declaredType: typeText } : {}),
          ...(rest ? { note: keywordRest ? '**kwargs parameter' : '*args parameter' } : {}),
          ...(opts.ownerClassId ? { ownerClassId: opts.ownerClassId } : {}),
        });
      }
    }
    return params;
  }

  private parseDef(ctx: PyCtx, isAsync: boolean): void {
    const defIdx = this.pos;
    const defTok = this.tokens[defIdx]!;
    this.pos += 1;
    const nameTok = this.peek();
    if (!nameTok || nameTok.kind !== 'ident') { this.pos = this.lineEndIdx(this.pos); return; }
    this.pos += 1;
    // Optional PEP 695 type parameters `[T]`.
    let typeParamsRaw: string | undefined;
    if (this.isOp(this.pos, '[')) {
      const close = this.bracketMatch.get(this.pos);
      if (close !== undefined) {
        typeParamsRaw = this.raw(this.pos, close + 1);
        const opens = this.pos;
        // Register type parameters in the method/function scope later.
        const names: Array<{ name: string; start: number; end: number }> = [];
        for (let i = opens + 1; i < close; i += 1) {
          const t = this.tokens[i]!;
          if (t.kind === 'ident' && (i === opens + 1 || this.isOp(i - 1, ','))) names.push({ name: t.text, start: t.start, end: t.end });
        }
        this.pos = close + 1;
        for (const n of names) {
          this.addSymbol({
            name: n.name, kind: 'type-parameter',
            nameStart: n.start, nameEnd: n.end, start: n.start, end: n.end,
            scopeAnchor: this.tokens[opens]!.start, exported: false, visibility: 'local',
          });
        }
      }
    }
    let openParen = -1;
    let closeParen = -1;
    if (this.isOp(this.pos, '(')) {
      openParen = this.pos;
      const close = this.bracketMatch.get(openParen);
      if (close !== undefined) {
        closeParen = close;
        this.pos = close + 1;
      }
    }
    let returnType: string | undefined;
    if (this.isOp(this.pos, '->')) {
      const start = this.pos + 1;
      let q = start;
      let d = 0;
      while (q < this.tokens.length) {
        const t = this.tokens[q]!;
        if (t.kind === 'op') {
          if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
          else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
          else if (t.text === ':' && d === 0) break;
        } else if (t.kind === 'newline' || t.kind === 'dedent' || t.kind === 'eof') break;
        q += 1;
      }
      returnType = this.raw(start, q).trim() || undefined;
      if (start < q) this.typeRanges.push({ start: this.tokens[start]!.start, end: this.tokens[q - 1]!.end });
      this.pos = q;
    }
    if (!this.isOp(this.pos, ':')) {
      // Not a valid def header; recover to line end.
      this.pos = this.lineEndIdx(this.pos);
      return;
    }
    this.pos += 1; // colon
    const isMethod = !!ctx.ownerClassId;
    const kind: SymbolKind = isMethod ? 'method' : 'function';
    const sig: Signature = {
      params: [],
      ...(returnType ? { returnType } : {}),
      ...(typeParamsRaw ? { typeParams: typeParamsRaw } : {}),
      ...(isAsync ? { async: true } : {}),
      hasBody: true,
    };
    const sym = this.addSymbol({
      name: nameTok.text, kind,
      nameStart: nameTok.start, nameEnd: nameTok.end,
      start: defTok.start, end: defTok.end,
      scopeAnchor: nameTok.start,
      exported: !isMethod,
      visibility: isMethod ? 'public' : 'public',
      isAsync,
      hasBody: true,
      signature: sig,
      ...(this.pendingDecorators.length ? { decorators: this.pendingDecorators.slice() } : {}),
      ...(ctx.ownerClassId ? { ownerClassId: ctx.ownerClassId } : {}),
      ...(typeParamsRaw ? { note: `type parameters ${typeParamsRaw}` } : {}),
    });
    this.pendingDecorators.length = 0;
    const scopeStart = nameTok.end;
    const bodyCtx: PyCtx = {
      names: new Set(),
      ...(ctx.ownerClassId ? { ownerClassId: ctx.ownerClassId } : {}),
      ...(isMethod && ctx.ownerClassId ? { isClassBody: false } : {}),
      ownerFunctionId: sym.id,
    };
    // Parse params with symbols now that we know it has a body.
    if (openParen >= 0 && closeParen > openParen) {
      sig.params = this.parseParams(openParen, closeParen, {
        createSymbols: true,
        scopeAnchor: this.tokens[openParen]!.start,
        ...(ctx.ownerClassId ? { ownerClassId: ctx.ownerClassId } : {}),
      });
    }
    const suite = this.parseSuite(bodyCtx);
    const endOffset = suite.endOffset;
    sym.end = Math.max(endOffset, sym.end);
    const endPos = this.lc(Math.max(sym.nameStart, sym.end - 1));
    sym.endLine = endPos.line;
    sym.endColumn = endPos.column;
    this.addScope(isMethod ? 'function' : 'function', scopeStart, endOffset);
  }

  private parseClass(ctx: PyCtx): void {
    const classIdx = this.pos;
    const classTok = this.tokens[classIdx]!;
    this.pos += 1;
    const nameTok = this.peek();
    if (!nameTok || nameTok.kind !== 'ident') { this.pos = this.lineEndIdx(this.pos); return; }
    this.pos += 1;
    let typeParamsRaw: string | undefined;
    if (this.isOp(this.pos, '[')) {
      const close = this.bracketMatch.get(this.pos);
      if (close !== undefined) {
        typeParamsRaw = this.raw(this.pos, close + 1);
        const opens = this.pos;
        const names: Array<{ name: string; start: number; end: number }> = [];
        for (let i = opens + 1; i < close; i += 1) {
          const t = this.tokens[i]!;
          if (t.kind === 'ident' && (i === opens + 1 || this.isOp(i - 1, ','))) names.push({ name: t.text, start: t.start, end: t.end });
        }
        this.pos = close + 1;
        for (const n of names) {
          this.addSymbol({
            name: n.name, kind: 'type-parameter',
            nameStart: n.start, nameEnd: n.end, start: n.start, end: n.end,
            scopeAnchor: this.tokens[opens]!.start, exported: false, visibility: 'local',
          });
        }
      }
    }
    const extendsNames: string[] = [];
    if (this.isOp(this.pos, '(')) {
      const open = this.pos;
      const close = this.bracketMatch.get(open);
      if (close !== undefined) {
        // Bases: names / calls (metaclass=...); collect leading identifiers.
        const rawBases = this.raw(open + 1, close);
        for (const part of rawBases.split(',')) {
          const m = /^\s*([A-Za-z_][A-Za-z0-9_.]*)/.exec(part);
          if (m && m[1] && m[1] !== 'metaclass') extendsNames.push(m[1]);
        }
        if (close > open + 1) {
          this.typeRanges.push({ start: this.tokens[open + 1]!.start, end: this.tokens[close - 1]!.end });
        }
        this.pos = close + 1;
      }
    }
    if (!this.isOp(this.pos, ':')) {
      this.pos = this.lineEndIdx(this.pos);
      return;
    }
    this.pos += 1;
    const sym = this.addSymbol({
      name: nameTok.text, kind: 'class',
      nameStart: nameTok.start, nameEnd: nameTok.end,
      start: classTok.start, end: classTok.end,
      scopeAnchor: nameTok.start,
      exported: !ctx.ownerClassId || true,
      visibility: 'public',
      hasBody: true,
      ...(extendsNames.length ? { extendsNames } : {}),
      ...(this.pendingDecorators.length ? { decorators: this.pendingDecorators.slice() } : {}),
      ...(ctx.ownerClassId ? { ownerClassId: ctx.ownerClassId } : {}),
      ...(typeParamsRaw ? { note: `type parameters ${typeParamsRaw}` } : {}),
    });
    this.pendingDecorators.length = 0;
    this.classNames.set(sym.id, new Set());
    const bodyCtx: PyCtx = { names: new Set(), ownerClassId: sym.id, isClassBody: true };
    const suite = this.parseSuite(bodyCtx);
    const endOffset = suite.endOffset;
    sym.end = Math.max(endOffset, sym.end);
    const endPos = this.lc(Math.max(sym.nameStart, sym.end - 1));
    sym.endLine = endPos.line;
    sym.endColumn = endPos.column;
    this.addScope('class', nameTok.end, endOffset);
  }

  private splitTopLevel(from: number, to: number, sep: string): Array<{ from: number; to: number }> {
    const out: Array<{ from: number; to: number }> = [];
    let depth = 0;
    let segStart = from;
    for (let i = from; i < to; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'op') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (t.text === sep && depth === 0) {
          out.push({ from: segStart, to: i });
          segStart = i + 1;
        }
      }
    }
    out.push({ from: segStart, to });
    return out;
  }

  private collectTargetNames(from: number, to: number): Array<{ name: string; start: number; end: number }> {
    const out: Array<{ name: string; start: number; end: number }> = [];
    const seen = new Set<number>();
    // Strip enclosing parentheses/brackets.
    let a = from;
    let b = to;
    while (a < b && this.tokens[a]!.kind === 'op' && ['(', '['].includes(this.tokens[a]!.text)) {
      const close = this.bracketMatch.get(a);
      if (close === b - 1) { a += 1; b -= 1; } else break;
    }
    for (let i = a; i < b; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'ident') continue;
      const prev = this.tokens[i - 1];
      const next = this.tokens[i + 1];
      if (prev && prev.kind === 'op' && (prev.text === '.' || prev.text === ':')) continue;
      if (next && next.kind === 'op' && next.text === '.') continue; // `obj.attr` target
      // Skip identifiers inside default values after `=` in tuple patterns.
      let afterEq = false;
      for (let k = i - 1; k >= a; k -= 1) {
        const p = this.tokens[k]!;
        if (p.kind === 'op' && (p.text === ',' || p.text === '(' || p.text === '[' || p.text === '{')) break;
        if (p.kind === 'op' && p.text === '=') { afterEq = true; break; }
      }
      if (afterEq) continue;
      if (seen.has(t.start)) continue;
      seen.add(t.start);
      out.push({ name: t.text, start: t.start, end: t.end });
    }
    return out;
  }

  private declareTargets(from: number, to: number, ctx: PyCtx, opts: { kind: SymbolKind; isConst: boolean; note?: string; declaredType?: string; initializer?: string; initExpr?: ValueExpr; end?: number }): Array<{ name: string; start: number; end: number }> {
    const targets = this.collectTargetNames(from, to);
    for (let idx = 0; idx < targets.length; idx += 1) {
      const t = targets[idx]!;
      if (ctx.names.has(t.name)) {
        const lcPos = this.lc(t.start);
        this.assignments.push({
          name: t.name, file: this.file, line: lcPos.line, column: lcPos.column,
          offset: t.start, operator: '=',
        });
        continue;
      }
      ctx.names.add(t.name);
      const isLast = idx === targets.length - 1;
      this.addSymbol({
        name: t.name, kind: opts.kind,
        nameStart: t.start, nameEnd: t.end,
        start: t.start, end: opts.end ?? t.end,
        scopeAnchor: t.start,
        exported: !ctx.ownerClassId || true,
        visibility: ctx.ownerClassId ? 'public' : 'public',
        isConst: opts.isConst,
        ...(opts.declaredType && targets.length === 1 ? { declaredType: opts.declaredType } : {}),
        ...(isLast && targets.length === 1 && opts.initializer !== undefined ? { initializer: opts.initializer } : {}),
        ...(isLast && targets.length === 1 && opts.initExpr ? { initExpr: opts.initExpr } : {}),
        ...(targets.length > 1 ? { destructured: true } : {}),
        ...(ctx.ownerClassId ? { ownerClassId: ctx.ownerClassId } : {}),
        ...(opts.note ? { note: opts.note } : {}),
      });
      const lcPos = this.lc(t.start);
      this.assignments.push({
        name: t.name, file: this.file, line: lcPos.line, column: lcPos.column,
        offset: t.start, operator: '=',
      });
    }
    return targets;
  }

  private parseSimpleStatement(from: number, to: number, ctx: PyCtx): void {
    // Handle `self.attr = ...` inside class methods.
    if (from >= to) return;
    const first = this.tokens[from]!;
    // Assignment with `=` / augmented assignment / annotated assignment.
    let eqIdx = -1;
    let augOp: string | null = null;
    let colonIdx = -1;
    let depth = 0;
    for (let i = from; i < to; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'op') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth -= 1;
        else if (depth === 0) {
          if (t.text === '=' && eqIdx < 0) { eqIdx = i; }
          else if (['+=', '-=', '*=', '/=', '//=', '%=', '**=', '&=', '|=', '^=', '>>=', '<<=', '@='].includes(t.text) && eqIdx < 0 && augOp === null) {
            augOp = t.text;
            eqIdx = i;
          } else if (t.text === ':' && colonIdx < 0 && eqIdx < 0) colonIdx = i;
        }
      }
    }
    // `self.attr = ...` or `cls.attr = ...`
    if (eqIdx >= 0 && first.kind === 'ident' && (first.text === 'self' || first.text === 'cls')
      && this.isOp(from + 1, '.') && this.tokens[from + 2]?.kind === 'ident' && ctx.ownerClassId) {
      const attrTok = this.tokens[from + 2]!;
      const names = this.classNames.get(ctx.ownerClassId);
      if (names && !names.has(attrTok.text)) {
        names.add(attrTok.text);
        const valueStart = eqIdx + 1;
        const initExpr = valueStart < to ? parsePyValueExpr(this.tokens, valueStart, to, this.text) : undefined;
        const initializer = valueStart < to ? this.raw(valueStart, to) : undefined;
        this.addSymbol({
          name: attrTok.text, kind: 'property',
          nameStart: attrTok.start, nameEnd: attrTok.end,
          start: attrTok.start, end: this.tokens[to - 1]?.end ?? attrTok.end,
          scopeAnchor: attrTok.start,
          exported: false, visibility: 'public',
          ...(initializer !== undefined ? { initializer } : {}),
          ...(initExpr ? { initExpr } : {}),
          ownerClassId: ctx.ownerClassId,
        });
      }
      return;
    }
    // `__all__ = [...]` is an export declaration, not a normal symbol.
    if (first.kind === 'ident' && first.text === '__all__' && eqIdx >= 0) {
      // Keep as a normal variable symbol too, but record its string values as exports.
      const valueTokens = this.tokens.slice(eqIdx + 1, to);
      for (const t of valueTokens) {
        if (t.kind === 'string' && t.value !== undefined) {
          const lcPos = this.lc(t.start);
          this.exports.push({
            file: this.file, exportedName: String(t.value), localName: String(t.value),
            line: lcPos.line, column: lcPos.column,
          });
        }
      }
    }
    if (eqIdx >= 0) {
      const isAug = augOp !== null;
      const targetEnd = eqIdx;
      const valueStart = eqIdx + 1;
      const initializer = valueStart < to ? this.raw(valueStart, to) : undefined;
      const initExpr = valueStart < to ? parsePyValueExpr(this.tokens, valueStart, to, this.text) : undefined;
      let declaredType: string | undefined;
      let targetsFrom = from;
      let targetsTo = targetEnd;
      // Annotated assignment `x: Type = value`
      let colonInTarget = -1;
      {
        let d = 0;
        for (let i = from; i < targetEnd; i += 1) {
          const t = this.tokens[i]!;
          if (t.kind === 'op') {
            if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
            else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
            else if (t.text === ':' && d === 0) { colonInTarget = i; break; }
          }
        }
      }
      if (colonInTarget > from) {
        declaredType = this.raw(colonInTarget + 1, targetEnd).trim() || undefined;
        if (colonInTarget + 1 < targetEnd) {
          this.typeRanges.push({ start: this.tokens[colonInTarget + 1]!.start, end: this.tokens[targetEnd - 1]!.end });
        }
        targetsTo = colonInTarget;
      }
      // Chained assignment `a = b = value`
      const chainTargets: Array<{ from: number; to: number }> = [];
      let segFrom = targetsFrom;
      let d = 0;
      for (let i = targetsFrom; i < targetsTo; i += 1) {
        const t = this.tokens[i]!;
        if (t.kind === 'op') {
          if (t.text === '(' || t.text === '[' || t.text === '{') d += 1;
          else if (t.text === ')' || t.text === ']' || t.text === '}') d -= 1;
          else if (t.text === '=' && d === 0) {
            chainTargets.push({ from: segFrom, to: i });
            segFrom = i + 1;
          }
        }
      }
      chainTargets.push({ from: segFrom, to: targetsTo });
      for (let ci = 0; ci < chainTargets.length; ci += 1) {
        const seg = chainTargets[ci]!;
        const isLastTarget = ci === chainTargets.length - 1;
        const isAugTarget = isAug && isLastTarget;
        if (isAugTarget) {
          // Augmented assignment is a reassignment/usage, not a declaration.
          const names = this.collectTargetNames(seg.from, seg.to);
          for (const n of names) {
            const lcPos = this.lc(n.start);
            this.assignments.push({
              name: n.name, file: this.file, line: lcPos.line, column: lcPos.column,
              offset: n.start, operator: augOp ?? '=',
            });
          }
          continue;
        }
        // Uppercase module/class-level names are conventionally constants;
        // keep `kind: variable` unless the value is an immutable literal?
        // Python has no const keyword, so the symbol stays a variable and the
        // index reports it as "assigned once" rather than pretending `const`.
        const kind: SymbolKind = 'variable';
        this.declareTargets(seg.from, seg.to, ctx, {
          kind,
          isConst: false,
          ...(isLastTarget ? { declaredType, initializer, initExpr, end: this.tokens[to - 1]?.end } : {}),
        });
      }
      return;
    }
    if (colonIdx > from) {
      // Annotation-only declaration `x: Type`.
      const declaredType = this.raw(colonIdx + 1, to).trim() || undefined;
      if (colonIdx + 1 < to) this.typeRanges.push({ start: this.tokens[colonIdx + 1]!.start, end: this.tokens[to - 1]!.end });
      this.declareTargets(from, colonIdx, ctx, { kind: 'variable', isConst: false, declaredType, end: this.tokens[to - 1]?.end });
      return;
    }
    // Not an assignment: nothing to declare; references are collected later.
  }

  private parseImport(ctx: PyCtx): void {
    const startIdx = this.pos;
    const lineEnd = this.lineEndIdx(startIdx);
    const at = this.tokens[startIdx]!;
    const lcPos = this.lc(at.start);
    const bindings: ImportBinding[] = [];
    const fromTok = (at.kind === 'ident' || at.kind === 'keyword') && at.text === 'from';
    let specifier = '';
    if (!fromTok) {
      // import a.b as c, d
      for (const seg of this.splitTopLevel(startIdx + 1, lineEnd, ',')) {
        if (seg.from >= seg.to) continue;
        let q = seg.from;
        const parts: string[] = [];
        while (q < seg.to && (this.tokens[q]!.kind === 'ident' || this.isOp(q, '.'))) {
          if (this.tokens[q]!.kind === 'ident') parts.push(this.tokens[q]!.text);
          q += 1;
        }
        if (!parts.length) continue;
        const full = parts.join('.');
        let local = parts[0]!;
        let imported = '*';
        if (q < seg.to && this.tokens[q]!.kind === 'keyword' && this.tokens[q]!.text === 'as') {
          const alias = this.tokens[q + 1];
          if (alias && alias.kind === 'ident') {
            local = alias.text;
            imported = full;
            specifier = full;
          }
        }
        const localTok = q < seg.to && this.isWord(q, 'as') && this.tokens[q + 1]?.kind === 'ident'
          ? this.tokens[q + 1]!
          : this.tokens[seg.from + (local === parts[0] ? 0 : 0)]!;
        if (!imported || imported === '*') specifier = full;
        const lcL = this.lc(localTok.start);
        bindings.push({
          local, imported, kind: imported === '*' ? 'namespace' : 'namespace',
          localStart: localTok.start, localEnd: localTok.end,
          localLine: lcL.line, localColumn: lcL.column,
        });
        // Each imported module gets its own ImportRecord? Use one per module spec
        // so resolution can target it; push here to preserve module path.
        const rec: ImportRecord = {
          file: this.file, specifier: full, line: lcPos.line, column: lcPos.column,
          bindings: [bindings[bindings.length - 1]!], source: 'python',
        };
        const sym = this.addSymbol({
          name: local, kind: 'import',
          nameStart: localTok.start, nameEnd: localTok.end,
          start: localTok.start, end: localTok.end,
          scopeAnchor: at.start,
          exported: !ctx.ownerClassId || true,
          visibility: 'local',
          importSpecifier: full,
          importName: imported,
          isNamespaceImport: true,
        });
        rec.bindings[0]!.symbolId = sym.id;
        this.imports.push(rec);
        ctx.names.add(local);
      }
    } else {
      // from .mod import a as b, c
      let q = startIdx + 1;
      let dots = '';
      while (q < lineEnd && this.isOp(q, '.')) { dots += '.'; q += 1; }
      const modParts: string[] = [];
      while (q < lineEnd && (this.tokens[q]!.kind === 'ident' || this.isOp(q, '.'))) {
        if (this.tokens[q]!.kind === 'ident') modParts.push(this.tokens[q]!.text);
        q += 1;
      }
      specifier = dots + modParts.join('.');
      if (q < lineEnd && this.tokens[q]!.kind === 'keyword' && this.tokens[q]!.text === 'import') q += 1;
      // Optional parentheses around names.
      let end = lineEnd;
      if (q < lineEnd && this.isOp(q, '(')) {
        const close = this.bracketMatch.get(q);
        if (close !== undefined && close < lineEnd) { q += 1; end = close; }
      }
      for (const seg of this.splitTopLevel(q, end, ',')) {
        if (seg.from >= seg.to) continue;
        const firstTok = this.tokens[seg.from]!;
        if (firstTok.kind !== 'ident') continue;
        let localTok = firstTok;
        let imported = firstTok.text;
        if (this.tokens[seg.from + 1]?.kind === 'keyword' && this.tokens[seg.from + 1]!.text === 'as') {
          const alias = this.tokens[seg.from + 2];
          if (alias && alias.kind === 'ident') localTok = alias;
        }
        const lcL = this.lc(localTok.start);
        const binding: ImportBinding = {
          local: localTok.text, imported,
          kind: imported === '*' ? 'namespace' : 'named',
          localStart: localTok.start, localEnd: localTok.end,
          localLine: lcL.line, localColumn: lcL.column,
        };
        bindings.push(binding);
      }
      if (bindings.length) {
        const rec: ImportRecord = {
          file: this.file, specifier, line: lcPos.line, column: lcPos.column,
          bindings, source: 'python',
        };
        for (const b of bindings) {
          const sym = this.addSymbol({
            name: b.local, kind: 'import',
            nameStart: b.localStart, nameEnd: b.localEnd,
            start: b.localStart, end: b.localEnd,
            scopeAnchor: at.start,
            exported: !ctx.ownerClassId || true,
            visibility: 'local',
            importSpecifier: specifier,
            importName: b.imported,
            isNamespaceImport: b.kind === 'namespace',
          });
          b.symbolId = sym.id;
          ctx.names.add(b.local);
        }
        this.imports.push(rec);
      }
    }
    if (bindings.length || specifier) {
      this.skipRefRanges.push({
        start: at.start,
        end: this.tokens[Math.max(startIdx, lineEnd - 1)]?.end ?? at.end,
      });
    }
    this.pos = lineEnd;
    if (this.peek()?.kind === 'newline') this.pos += 1;
    this.pendingDecorators.length = 0;
  }

  /* ------------------------------ scopes / refs ---------------------------- */

  private scopeAt(offset: number): ScopeNode | undefined {
    let best: ScopeNode | undefined;
    for (const s of this.scopes) {
      if (offset < s.start || offset >= s.end) {
        if (!(offset === s.end && s.kind === 'module')) continue;
      }
      if (!best) { best = s; continue; }
      const span = s.end - s.start;
      const bestSpan = best.end - best.start;
      if (span < bestSpan || (span === bestSpan && s.start > best.start)) best = s;
    }
    return best;
  }

  private mergeTypeRanges(): Array<{ start: number; end: number }> {
    const sorted = [...this.typeRanges].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const r of sorted) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else merged.push({ start: r.start, end: r.end });
    }
    return merged;
  }

  private inRanges(ranges: ReadonlyArray<{ start: number; end: number }>, offset: number): boolean {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = ranges[mid]!;
      if (offset < r.start) hi = mid - 1;
      else if (offset >= r.end) lo = mid + 1;
      else return true;
    }
    return false;
  }

  buildScopes(): void {
    // Parent scope by containment.
    const sorted = [...this.scopes].sort((a, b) => (a.start - b.start) || (b.end - a.end));
    const stack: ScopeNode[] = [];
    for (const s of sorted) {
      while (stack.length && stack[stack.length - 1]!.end <= s.start) stack.pop();
      while (stack.length && stack[stack.length - 1]!.end < s.end) stack.pop();
      const parent = stack.length ? stack[stack.length - 1]! : null;
      s.parentId = parent ? parent.id : null;
      stack.push(s);
    }
    for (const s of this.scopes) s.symbolIds = [];
    for (const sym of this.symbols) {
      const scope = this.scopeAt(sym.scopeAnchor);
      sym.scopeId = scope?.id;
    }
    for (const sym of this.symbols) {
      if (!sym.scopeId) continue;
      this.scopeNodesById.get(sym.scopeId)?.symbolIds?.push(sym.id);
    }
  }

  collectRefs(): void {
    const typeRanges = this.mergeTypeRanges();
    const skips = [...this.skipRefRanges].sort((a, b) => a.start - b.start);
    const inSkip = (offset: number): boolean => {
      for (const r of skips) {
        if (offset < r.start) break;
        if (offset >= r.start && offset < r.end) return true;
      }
      return false;
    };
    const list = this.tokens;
    const isCallAt = (idx: number): boolean => {
      const next = list[idx + 1];
      return !!next && next.kind === 'op' && next.text === '(';
    };
    for (let i = 0; i < list.length; i += 1) {
      const t = list[i]!;
      if (t.kind !== 'ident') continue;
      if (inSkip(t.start)) continue;
      if (this.declNameOffsets.has(t.start)) continue;
      if (PY_NON_REF.has(t.text)) continue;
      const prev = list[i - 1];
      const next = list[i + 1];
      const isType = this.inRanges(typeRanges, t.start);
      const isMember = !!prev && prev.kind === 'op' && prev.text === '.';
      const isCall = isCallAt(i);
      // Skip keyword argument names `f(name=value)` at call sites.
      if (next && next.kind === 'op' && next.text === '=') {
        // Could be assignment; handled globally as ref/write; keep as reference.
      }
      let member: MemberInfo | undefined;
      if (isMember) {
        const chain: string[] = [];
        let k = i - 2;
        while (k >= 0) {
          const cur = list[k]!;
          if (cur.kind === 'ident') {
            chain.unshift(cur.text);
            const dot = list[k - 1];
            if (dot && dot.kind === 'op' && dot.text === '.') { k -= 2; continue; }
            break;
          }
          break;
        }
        member = { chain, objectText: chain.join('.') || '(expression)', property: t.text };
      }
      const isWrite = !!next && next.kind === 'op' && ['=', '+=', '-=', '*=', '/=', '//=', '%=', '**=', '&=', '|=', '^=', '>>=', '<<=', '@='].includes(next.text);
      if (isWrite && !isMember) {
        const lcW = this.lc(t.start);
        this.assignments.push({
          name: t.text, file: this.file, line: lcW.line, column: lcW.column,
          offset: t.start, operator: next!.text,
        });
      }
      const kind: RefKind = isMember
        ? (isCall ? 'call' : (isType ? 'type' : 'property'))
        : (isType ? 'type' : (isCall ? 'call' : 'reference'));
      let callArgsText: string | undefined;
      if (isCall && next && next.kind === 'op' && next.text === '(') {
        const open = i + 1;
        const close = this.bracketMatch.get(open);
        if (close !== undefined) {
          const raw = this.text.slice(list[open]!.end, list[close]!.start).trim();
          callArgsText = raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
        }
      }
      const scope = this.scopeAt(t.start);
      const lcR = this.lc(t.start);
      this.refs.push({
        name: t.text, file: this.file, lang: this.lang,
        line: lcR.line, column: lcR.column,
        start: t.start, end: t.end,
        kind,
        ...(isCall ? { isCall: true } : {}),
        ...(isWrite ? { isWrite: true } : {}),
        ...(isType ? { isType: true } : {}),
        ...(member ? { member } : {}),
        ...(callArgsText !== undefined ? { callArgsText } : {}),
        ...(scope ? { scopeId: scope.id } : {}),
      });
    }
  }
}

function parsePyFile(path: string, text: string): FileAnalysis {
  const starts = computeLineStarts(text);
  const tokenized = tokenizePython(text, starts);
  const parser = new PyParser(path, 'python', text, starts, tokenized.tokens);
  parser.precomputeBrackets();
  parser.warnings.push(...tokenized.warnings);
  try {
    parser.parse();
  } catch (err) {
    parser.warnings.push(`parser stopped early: ${(err as Error).message}`);
  }
  try {
    parser.buildScopes();
  } catch (err) {
    parser.warnings.push(`scope analysis stopped early: ${(err as Error).message}`);
  }
  try {
    parser.collectRefs();
  } catch (err) {
    parser.warnings.push(`reference scan stopped early: ${(err as Error).message}`);
  }
  // Python module exports are the top-level symbols (including re-exported
  // imports); `__all__` is also recorded when present.
  for (const sym of parser.symbols) {
    if (sym.kind === 'import') continue;
    if (sym.ownerClassId) continue;
    if (sym.scopeId !== parser.symbols.find((s) => s.id === sym.id)?.scopeId) continue;
    const moduleScope = parser.scopes.find((s) => s.kind === 'module');
    if (moduleScope && sym.scopeId === moduleScope.id) {
      parser.exports.push({
        file: path, exportedName: sym.name, symbolId: sym.id,
        line: sym.line, column: sym.column,
      });
    }
  }
  const digest = createHash('sha256').update(`python\u0000${path}\u0000${text}`).digest('hex');
  return {
    path, lang: 'python', text, lineStarts: starts,
    symbols: parser.symbols,
    refs: parser.refs,
    scopes: parser.scopes,
    imports: parser.imports,
    exports: parser.exports,
    assignments: parser.assignments,
    warnings: parser.warnings,
    digest,
  };
}

/** Parse one source file into the common analysis structure. */
export function parseSourceFile(path: string, text: string): FileAnalysis | null {
  const lang = languageForPath(path);
  if (!lang) return null;
  if (lang === 'python') return parsePyFile(path, text);
  return parseTsFile(path, lang, text);
}



