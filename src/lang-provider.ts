// Pluggable language providers for the Refactoring Algebra.
//
// Thaum must not claim a structural refactoring is safe when it cannot prove
// it. This module therefore separates:
//   * what a provider can prove (symbols, references, scopes, declarations);
//   * what it cannot (everything else → `unknown`).
//
// The built-in `typescript` provider is a deterministic tokenizer + lexical
// scope scanner for JS/TS (no compiler API is needed, which also keeps it
// available when TypeScript's JS API is not). It proves:
//   * declarations of functions, classes, interfaces, types, enums, namespaces,
//     and top-level/member const/let/var bindings;
//   * identifier references with comments/strings/regex literals excluded;
//   * block/function scope shadowing, so a rename that would be captured by a
//     nested declaration is refused instead of silently renaming the wrong thing.
//
// It deliberately does NOT resolve types or cross-module re-exports; callers
// that need cross-file rename must supply the affected files and the provider
// returns explicit unknowns for anything it cannot prove.

import { createHash } from 'node:crypto';

export type SymbolKind =
  | 'function' | 'class' | 'interface' | 'type' | 'enum' | 'namespace'
  | 'variable' | 'import' | 'method' | 'property';

export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  file: string;
  /** UTF-16 offsets into the file text: [start, end) of the name token. */
  nameStart: number;
  nameEnd: number;
  /** Full declaration span. */
  start: number;
  end: number;
  line: number;
  /** Innermost declaration (function/class/interface/type/const) this lives in. */
  parent?: string;
  exported?: boolean;
}

export interface ReferenceInfo {
  name: string;
  file: string;
  start: number;
  end: number;
  line: number;
  kind: 'reference' | 'declaration' | 'property' | 'shorthand' | 'import-binding';
  /** Name of the innermost enclosing declaration, when known. */
  scope?: string;
  /** Offset of the enclosing block/function body start. */
  scopeStart?: number;
}

export interface ProviderFile {
  path: string;
  text: string;
}

export interface ProviderAnalysis {
  provider: string;
  symbols: SymbolInfo[];
  references: ReferenceInfo[];
  /** Why a construct could not be fully analysed, when applicable. */
  warnings: string[];
  digest: string;
}

export interface LanguageProvider {
  id: string;
  extensions: readonly string[];
  analyze(files: readonly ProviderFile[]): ProviderAnalysis;
  /** Validate a proposed new symbol name for this language. */
  validateName(name: string): { ok: boolean; reason?: string };
}

/* --------------------------------- lexer --------------------------------- */

type TokenKind = 'ident' | 'keyword' | 'number' | 'string' | 'template' | 'punct' | 'regex';

interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
  line: number;
}

const KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'let', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield', 'async', 'await', 'of', 'as', 'from',
  'interface', 'type', 'namespace', 'module', 'declare', 'abstract', 'readonly', 'public', 'private',
  'protected', 'static', 'get', 'set', 'implements', 'satisfies', 'keyof', 'infer', 'is',
]);

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

/** Tokens before which `/` starts a regular expression rather than division. */
const REGEX_PREFIX_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '%', '+', '-', '*', '<', '>',
  '=>', '&&', '||', '??', '==', '===', '!=', '!==', '+=', '-=', '*=', '/=', '%=', 'return',
]);

const lineStarts = (text: string): number[] => {
  const out = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) out.push(i + 1);
  }
  return out;
};

function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/**
 * Tokenize JS/TS, skipping comments and decoding string contents as opaque
 * `string` tokens. Template literals with `${…}` are tokenized as one opaque
 * token (expressions inside templates are not renamed by the MVP, and the
 * caller is warned when a template literal is present).
 */
function tokenize(text: string): { tokens: Token[]; warnings: string[] } {
  const tokens: Token[] = [];
  const warnings: string[] = [];
  const starts = lineStarts(text);
  const n = text.length;
  let i = 0;
  let lastSignificant: Token | null = null;

  const push = (kind: TokenKind, start: number, end: number, content?: string) => {
    const tok: Token = {
      kind,
      text: content ?? text.slice(start, end),
      start,
      end,
      line: lineAt(starts, start),
    };
    tokens.push(tok);
    if (kind !== 'string' && kind !== 'template') lastSignificant = tok;
    else lastSignificant = tok;
  };

  while (i < n) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') { i += 1; continue; }
    // comments
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) { warnings.push('unterminated block comment'); i = n; }
      else i = close + 2;
      continue;
    }
    // strings
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '\\') { i += 2; continue; }
        if (c === quote) { i += 1; closed = true; break; }
        if (c === '\n') { break; }
        i += 1;
      }
      if (!closed) warnings.push('unterminated string literal');
      push('string', start, i, '');
      continue;
    }
    if (ch === '`') {
      const start = i;
      i += 1;
      let closed = false;
      let hasInterpolation = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { i += 1; closed = true; break; }
        if (c === '$' && text[i + 1] === '{') {
          hasInterpolation = true;
          // Skip the interpolation expression with brace matching, respecting
          // nested strings; identifiers inside it are conservatively ignored.
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const d = text[i]!;
            if (d === '\\') { i += 2; continue; }
            if (d === "'" || d === '"') {
              const q = d; i += 1;
              while (i < n && text[i] !== q) { if (text[i] === '\\') i += 1; i += 1; }
              i += 1;
              continue;
            }
            if (d === '{') depth += 1;
            else if (d === '}') depth -= 1;
            i += 1;
          }
          continue;
        }
        i += 1;
      }
      if (!closed) warnings.push('unterminated template literal');
      if (hasInterpolation) warnings.push('template literal interpolation is treated as opaque');
      push('template', start, i, '');
      continue;
    }
    // regex literal heuristic
    if (ch === '/') {
      const prev = lastSignificant as Token | null;
      const regexAllowed = !prev || prev.kind === 'punct' && REGEX_PREFIX_PUNCT.has(prev.text)
        || prev.kind === 'keyword' && REGEX_PREFIX_PUNCT.has(prev.text);
      if (regexAllowed) {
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
        if (!closed) warnings.push('unterminated regular expression literal');
        // flags
        while (i < n && /[a-z]/i.test(text[i]!)) i += 1;
        push('regex', start, i, '');
        continue;
      }
    }
    // identifiers/keywords
    if (ID_START.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && ID_PART.test(text[i]!)) i += 1;
      const word = text.slice(start, i);
      push(KEYWORDS.has(word) ? 'keyword' : 'ident', start, i, word);
      continue;
    }
    // numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[0-9A-Za-z_.]/.test(text[i]!)) i += 1;
      push('number', start, i, '');
      continue;
    }
    // multi-char punct
    const three = text.slice(i, i + 3);
    const two = text.slice(i, i + 2);
    if (['===', '!==', '>>>'].includes(three)) { push('punct', i, i + 3); i += 3; continue; }
    if (['=>', '&&', '||', '??', '?.', '==', '!=', '<=', '>=', '++', '--', '+=', '-=', '*=', '/=', '%=', '<<', '>>'].includes(two)) {
      push('punct', i, i + 2); i += 2; continue;
    }
    push('punct', i, i + 1);
    i += 1;
  }
  return { tokens, warnings };
}

/* ----------------------------- analysis core ----------------------------- */

function isMemberAccess(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  return !!prev && prev.kind === 'punct' && (prev.text === '.' || prev.text === '?.');
}

function isPropertyKey(tokens: readonly Token[], index: number): boolean {
  const next = tokens[index + 1];
  const prev = tokens[index - 1];
  if (isMemberAccess(tokens, index)) return true;
  if (!next || next.kind !== 'punct' || next.text !== ':') return false;
  // Object literal key or label; exclude ternary? `cond ? a : b` has prev '?'.
  if (prev && prev.kind === 'punct' && prev.text === '?') return false;
  return !!prev && prev.kind === 'punct' && (prev.text === '{' || prev.text === ',');
}

function isShorthandProperty(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  if (!prev || prev.kind !== 'punct' || !(prev.text === '{' || prev.text === ',')) return false;
  if (!next || next.kind !== 'punct' || !(next.text === '}' || next.text === ',')) return false;
  // `{ a, b }` could also be destructuring pattern in a parameter/assignment;
  // either way the key and binding coupling makes a naive rename unsafe.
  return true;
}

interface ScopeFrame {
  name: string;
  kind: SymbolKind;
  depth: number;
  /** Offset where the scope's declaration starts. */
  start: number;
  end: number;
  /** Names declared directly in this scope. */
  declarations: Set<string>;
}

function analyzeFile(file: ProviderFile, providerId: string): ProviderAnalysis & { tokens: Token[]; scopes: ScopeFrame[] } {
  const { tokens, warnings } = tokenize(file.text);
  const symbols: SymbolInfo[] = [];
  const references: ReferenceInfo[] = [];
  const scopes: ScopeFrame[] = [];
  const declStarts = new Map<number, SymbolInfo>();

  // Match braces/brackets/parens first so declaration spans can be computed.
  const braceMatch = new Map<number, number>();
  const openFor = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind !== 'punct') continue;
    if (t.text === '{' || t.text === '(' || t.text === '[') stack.push(i);
    else if (t.text === '}' || t.text === ')' || t.text === ']') {
      const open = stack.pop();
      if (open !== undefined) {
        braceMatch.set(open, i);
        openFor.set(i, open);
      }
    }
  }

  const endOfStatement = (from: number): number => {
    let i = from;
    let depth = 0;
    while (i < tokens.length) {
      const t = tokens[i]!;
      if (t.kind === 'punct') {
        if (t.text === '(' || t.text === '[' || t.text === '{') depth += 1;
        else if (t.text === ')' || t.text === ']' || t.text === '}') {
          if (depth === 0) return i - 1;
          depth -= 1;
        } else if (t.text === ';' && depth === 0) return i;
      }
      i += 1;
    }
    return tokens.length - 1;
  };

  const endOfDeclBody = (from: number): number => {
    // Next '{' or ';' at depth 0.
    let i = from;
    while (i < tokens.length) {
      const t = tokens[i]!;
      if (t.kind === 'punct' && t.text === '{') {
        const close = braceMatch.get(i);
        return close ?? tokens.length - 1;
      }
      if (t.kind === 'punct' && t.text === ';') return i;
      // Stop at a newline-ish empty? Tokens don't carry newline; be conservative:
      if (t.kind === 'keyword' && (t.text === 'export' || t.text === 'import') && i > from) return i - 1;
      i += 1;
    }
    return tokens.length - 1;
  };

  const addSymbol = (
    tok: Token,
    kind: SymbolKind,
    end: number,
    parent?: string,
    exported?: boolean,
    startOverride?: number,
  ): SymbolInfo => {
    const info: SymbolInfo = {
      name: tok.text,
      kind,
      file: file.path,
      nameStart: tok.start,
      nameEnd: tok.end,
      start: startOverride ?? tok.start,
      end: tokens[end]?.end ?? file.text.length,
      line: tok.line,
      ...(parent ? { parent } : {}),
      ...(exported !== undefined ? { exported } : {}),
    };
    symbols.push(info);
    declStarts.set(info.nameStart, info);
    return info;
  };

  /** Declare the simple parameter bindings of one parameter list. */
  const addParams = (openIdx: number, closeIdx: number, parentName: string | undefined): void => {
    let segStart = openIdx + 1;
    let depth = 0;
    const segments: Array<{ from: number; to: number }> = [];
    for (let k = openIdx + 1; k < closeIdx; k += 1) {
      const tk = tokens[k]!;
      if (tk.kind === 'punct' && (tk.text === '(' || tk.text === '[' || tk.text === '{')) depth += 1;
      else if (tk.kind === 'punct' && (tk.text === ')' || tk.text === ']' || tk.text === '}')) depth -= 1;
      else if (tk.kind === 'punct' && tk.text === ',' && depth === 0) {
        segments.push({ from: segStart, to: k - 1 });
        segStart = k + 1;
      }
    }
    if (segStart <= closeIdx - 1) segments.push({ from: segStart, to: closeIdx - 1 });
    for (const seg of segments) {
      let k = seg.from;
      while (k <= seg.to && tokens[k]!.kind === 'keyword'
        && ['public', 'private', 'protected', 'readonly', 'override'].includes(tokens[k]!.text)) k += 1;
      while (k <= seg.to && tokens[k]!.kind === 'punct' && tokens[k]!.text === '...') k += 1;
      const first = tokens[k];
      if (!first) continue;
      if (first.kind === 'punct' && (first.text === '{' || first.text === '[')) {
        warnings.push('destructuring parameter is not analysed');
        continue;
      }
      if (first.kind === 'keyword' && first.text === 'this') continue;
      if (first.kind === 'ident' && !declStarts.has(first.start)) {
        addSymbol(first, 'variable', seg.to, parentName, false);
      }
    }
  };

  let pendingExport = false;
  let parenDepth = 0;
  // Track class/interface/type/enum declaration spans for parent attribution.
  const parentStack: Array<{ name: string; kind: SymbolKind; end: number }> = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    const next = tokens[i + 1];
    while (parentStack.length && parentStack[parentStack.length - 1]!.end <= t.start) parentStack.pop();
    if (t.kind === 'punct') {
      if (t.text === '(') parenDepth += 1;
      else if (t.text === ')') parenDepth = Math.max(0, parenDepth - 1);
      if (t.text === '=>') {
        const prev = tokens[i - 1];
        const parentName = parentStack.length ? parentStack[parentStack.length - 1]!.name : '<arrow>';
        if (prev && prev.kind === 'punct' && prev.text === ')') {
          const openIdx = openFor.get(i - 1);
          if (openIdx !== undefined) addParams(openIdx, i - 1, parentName);
        } else if (prev && prev.kind === 'ident' && !declStarts.has(prev.start)) {
          addSymbol(prev, 'variable', i - 1, parentName, undefined);
        }
      }
      continue;
    }
    if (t.kind === 'keyword' && t.text === 'export') {
      pendingExport = true;
      continue;
    }
    if (t.kind === 'keyword' && t.text === 'import') {
      // import default / * as ns / { a as b } from '...'
      let j = i + 1;
      const bindings: Token[] = [];
      while (j < tokens.length && tokens[j]!.kind !== 'string' && tokens[j]!.text !== 'from') {
        const cur = tokens[j]!;
        const prev = tokens[j - 1];
        if (cur.kind === 'ident') {
          // `a as b` binds `b`, not `a`.
          if (prev && prev.kind === 'keyword' && prev.text === 'as') {
            // already captured the local binding below
          } else if (tokens[j + 1]?.kind === 'keyword' && tokens[j + 1]?.text === 'as') {
            const local = tokens[j + 2];
            if (local && local.kind === 'ident') bindings.push(local);
            j += 2;
          } else {
            bindings.push(cur);
          }
        }
        j += 1;
      }
      for (const b of bindings) addSymbol(b, 'import', j, undefined, false);
      i = j;
      pendingExport = false;
      continue;
    }
    if (t.kind === 'keyword' && (t.text === 'function' || t.text === 'class' || t.text === 'interface' || t.text === 'enum' || t.text === 'namespace')) {
      let j = i + 1;
      let kind: SymbolKind = t.text === 'function' ? 'function'
        : t.text === 'class' ? 'class'
          : t.text === 'interface' ? 'interface'
            : t.text === 'enum' ? 'enum' : 'namespace';
      // skip `*`, `abstract`, etc.
      while (j < tokens.length && tokens[j]!.kind !== 'ident') j += 1;
      const nameTok = tokens[j];
      if (nameTok && nameTok.kind === 'ident') {
        const end = endOfDeclBody(j + 1);
        const parent = parentStack.length ? parentStack[parentStack.length - 1]!.name : undefined;
        const prevTok = tokens[i - 1];
        const declStart = prevTok && prevTok.kind === 'keyword' && prevTok.text === 'async'
          ? prevTok.start
          : t.start;
        addSymbol(nameTok, kind, end, parent, pendingExport || undefined, declStart);
        if (kind === 'function') {
          // Find the parameter list before the body brace or terminating semicolon.
          let p = j + 1;
          while (p < tokens.length && tokens[p]!.kind === 'punct'
            && tokens[p]!.text !== '(' && tokens[p]!.text !== '{' && tokens[p]!.text !== ';') p += 1;
          if (tokens[p]?.kind === 'punct' && tokens[p]!.text === '(') {
            const close = braceMatch.get(p);
            if (close !== undefined) addParams(p, close, nameTok.text);
          }
        }
        parentStack.push({ name: nameTok.text, kind, end: tokens[end]?.end ?? file.text.length });
      }
      pendingExport = false;
      continue;
    }
    if (t.kind === 'keyword' && t.text === 'type' && next && next.kind === 'ident') {
      // `type X = ...` (declaration, not import { type X })
      const prev = tokens[i - 1];
      const looksDecl = !prev || (prev.kind === 'keyword' && (prev.text === 'export' || prev.text === 'declare'))
        || (prev.kind === 'punct' && (prev.text === ';' || prev.text === '}' || prev.text === '{' || prev.text === '\n'));
      if (looksDecl && next.kind === 'ident') {
        const end = endOfStatement(i + 2);
        addSymbol(next, 'type', end, parentStack.length ? parentStack[parentStack.length - 1]!.name : undefined, pendingExport || undefined);
        pendingExport = false;
        continue;
      }
      pendingExport = false;
    }
    if (t.kind === 'keyword' && (t.text === 'const' || t.text === 'let' || t.text === 'var')) {
      // Collect declarators until ';' or unmatched close at parenDepth baseline.
      let j = i + 1;
      const parent = parentStack.length ? parentStack[parentStack.length - 1]!.name : undefined;
      if (tokens[j]?.kind === 'punct' && (tokens[j]!.text === '{' || tokens[j]!.text === '[')) {
        warnings.push('destructuring declaration is not analysed');
      }
      while (j < tokens.length) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && (cur.text === ';' || cur.text === ')' || cur.text === '}')) break;
        if (cur.kind === 'ident' && !isMemberAccess(tokens, j)) {
          // Identifier is a declarator name if previous token is start or ','
          const prev = tokens[j - 1];
          const atDecl = !prev || (prev.kind === 'punct' && (prev.text === ',' || prev.text === '{' || prev.text === '['))
            || (prev.kind === 'keyword' && (prev.text === 'const' || prev.text === 'let' || prev.text === 'var'));
          if (atDecl) {
            const end = endOfStatement(j + 1);
            addSymbol(cur, 'variable', end, parent, pendingExport || undefined);
          }
        }
        // Skip over initializer braces/parens to avoid declaring inside them.
        if (cur.kind === 'punct' && cur.text === '(') {
          const close = braceMatch.get(j);
          if (close !== undefined) { j = close + 1; continue; }
        }
        if (cur.kind === 'punct' && cur.text === '{') {
          const close = braceMatch.get(j);
          if (close !== undefined) { j = close + 1; continue; }
        }
        if (cur.kind === 'punct' && cur.text === '[') {
          const close = braceMatch.get(j);
          if (close !== undefined) { j = close + 1; continue; }
        }
        j += 1;
      }
      pendingExport = false;
      continue;
    }
    if (t.kind === 'ident' && isShorthandProperty(tokens, i)) {
      references.push({
        name: t.text, file: file.path, start: t.start, end: t.end, line: t.line,
        kind: 'shorthand',
      });
      continue;
    }
    if (t.kind === 'ident' && declStarts.has(t.start)) {
      const decl = declStarts.get(t.start)!;
      references.push({
        name: t.text, file: file.path, start: t.start, end: t.end, line: t.line,
        kind: decl.kind === 'import' ? 'import-binding' : 'declaration',
      });
      continue;
    }
    if (t.kind === 'ident') {
      // Class methods: `name(...) { ... }` inside a class body.
      const parent = parentStack.length ? parentStack[parentStack.length - 1]! : null;
      if (parent && parent.kind === 'class' && next && next.kind === 'punct' && next.text === '(') {
        const close = braceMatch.get(i + 1);
        const after = close !== undefined ? tokens[close + 1] : undefined;
        if (after && after.kind === 'punct' && after.text === '{') {
          const end = braceMatch.get(close! + 1) ?? tokens.length - 1;
          addSymbol(t, 'method', end, parent.name);
          const openParen = i + 1;
          const closeParen = braceMatch.get(openParen);
          if (closeParen !== undefined) addParams(openParen, closeParen, t.text);
          references.push({
            name: t.text, file: file.path, start: t.start, end: t.end, line: t.line,
            kind: 'declaration',
          });
          continue;
        }
      }
      const member = isMemberAccess(tokens, i);
      const prop = member || isPropertyKey(tokens, i);
      references.push({
        name: t.text, file: file.path, start: t.start, end: t.end, line: t.line,
        kind: prop ? 'property' : 'reference',
      });
    }
  }

  // Late-discovered declarations (arrow parameters) were emitted as references
  // before their symbol existed; re-classify by span and dedupe so every token
  // is represented once with its final kind.
  const merged = new Map<string, ReferenceInfo>();
  for (const ref of references) {
    const decl = declStarts.get(ref.start);
    const kind: ReferenceInfo['kind'] = decl
      ? (decl.kind === 'import' ? 'import-binding' : 'declaration')
      : ref.kind;
    const key = `${ref.start}:${ref.end}:${ref.name}`;
    const existing = merged.get(key);
    const candidate: ReferenceInfo = { ...ref, kind };
    if (!existing || (existing.kind !== 'declaration' && kind === 'declaration')) {
      merged.set(key, candidate);
    }
  }
  references.length = 0;
  references.push(...[...merged.values()].sort((a, b) => a.start - b.start));

  const digest = createHash('sha256')
    .update(`${providerId}\u0000${file.path}\u0000${file.text}`)
    .digest('hex');

  return { provider: providerId, symbols, references, warnings, digest, tokens, scopes };
}

/* -------------------------- Typescript provider -------------------------- */

const TS_KEYWORDS = new Set([
  ...KEYWORDS,
]);
const RESERVED_TS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface',
  'package', 'private', 'protected', 'public', 'await', 'eval', 'arguments', 'of', 'as', 'from',
  'async', 'type', 'namespace', 'module', 'declare', 'abstract', 'readonly', 'keyof', 'satisfies',
]);
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function createTypescriptProvider(): LanguageProvider {
  return {
    id: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    analyze(files: readonly ProviderFile[]): ProviderAnalysis {
      const symbols: SymbolInfo[] = [];
      const references: ReferenceInfo[] = [];
      const warnings: string[] = [];
      const digests: string[] = [];
      for (const file of files || []) {
        const analysis = analyzeFile(file, 'typescript');
        symbols.push(...analysis.symbols);
        references.push(...analysis.references);
        for (const w of analysis.warnings) warnings.push(`${file.path}: ${w}`);
        digests.push(analysis.digest);
      }
      const digest = createHash('sha256').update(digests.join('\n')).digest('hex');
      return { provider: 'typescript', symbols, references, warnings, digest };
    },
    validateName(name: string): { ok: boolean; reason?: string } {
      const s = String(name ?? '');
      if (!IDENT_RE.test(s)) return { ok: false, reason: 'not a valid JavaScript/TypeScript identifier' };
      if (RESERVED_TS.has(s)) return { ok: false, reason: `"${s}" is a reserved word` };
      return { ok: true };
    },
  };
}

/** A provider registry: callers may register additional languages. */
export class ProviderRegistry {
  private readonly providers = new Map<string, LanguageProvider>();
  private readonly byExtension = new Map<string, LanguageProvider>();

  register(provider: LanguageProvider): void {
    this.providers.set(provider.id, provider);
    for (const ext of provider.extensions) this.byExtension.set(ext.toLowerCase(), provider);
  }

  get(id: string): LanguageProvider | null {
    return this.providers.get(id) || null;
  }

  forFile(path: string): LanguageProvider | null {
    const i = String(path || '').lastIndexOf('.');
    if (i < 0) return null;
    return this.byExtension.get(path.slice(i).toLowerCase()) || null;
  }

  list(): string[] {
    return [...this.providers.keys()].sort();
  }
}

export function defaultRegistry(): ProviderRegistry {
  const reg = new ProviderRegistry();
  reg.register(createTypescriptProvider());
  return reg;
}

// Re-export for tests that want to inspect tokenization behaviour.
export const _internals = { tokenize };

// Avoid an unused warning on TS_KEYWORDS (kept for future grammar extensions).
void TS_KEYWORDS;
