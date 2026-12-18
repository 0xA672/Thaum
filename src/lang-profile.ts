// Language profiles as data, not language parsers as dependencies.
//
// The symbolic core is language-agnostic; what differs per language is lexical
// facts: comment delimiters, string delimiters (multiline / interpolation /
// escape rules), bracket pairs, and whether indentation is significant. Those
// live in this table, not in code paths. Detection is extension -> shebang ->
// marker, with explicit overrides (`SYMBOLIC_LANG`, `thaum.json` languages).
//
// `scanSyntax` is a comment- and string-aware bracket scanner. It exists so the
// "truncated paste" lint stops crying wolf on JS regex literals, template
// literals, Rust lifetimes, Python docstrings and Go raw strings.

import type { LangProfile, LangStringRule, Opts, SyntaxScan, Unterminated } from './types.js';

const TOKEN_OPERATORS: string[] = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '->', '<=', '>=', '==', '!=', '&&', '||', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '<<', '>>', '**', '??', '?.', '::', '++', '--',
];

const TOKEN_OPERATORS_BY_FIRST = new Map<string, string[]>();
for (const op of TOKEN_OPERATORS) {
  const first = op[0];
  const list = TOKEN_OPERATORS_BY_FIRST.get(first);
  if (list) list.push(op);
  else TOKEN_OPERATORS_BY_FIRST.set(first, [op]);
}

interface ProfileRules {
  strings: LangStringRule[];
  block: Array<[string, string]>;
  line: string[];
  blockFirst: Set<string>;
  lineFirst: Set<string>;
}

// Profiles are module-level constants with static rule lists. Sorting the string
// rules and indexing comment openers by first character happens once per
// profile instead of on every lexed line / syntax scan.
const RULE_CACHE = new WeakMap<LangProfile, ProfileRules>();

function rulesOf(profile: LangProfile): ProfileRules {
  let cached = RULE_CACHE.get(profile);
  if (cached) return cached;
  const block = profile.blockComments || [];
  const line = profile.lineComments || [];
  cached = {
    strings: (profile.strings || []).slice().sort((a, b) => b.open.length - a.open.length),
    block,
    line,
    blockFirst: new Set(block.map(([open]) => open[0]).filter((c): c is string => !!c)),
    lineFirst: new Set(line.map((c) => c[0]).filter((c): c is string => !!c)),
  };
  RULE_CACHE.set(profile, cached);
  return cached;
}

// ASCII-exact char-code tests for the per-character hot loop; whitespace keeps
// its regex fallback for the non-ASCII spaces that `\s` matches.
const isWsAt = (s: string, i: number): boolean => {
  const c = s.charCodeAt(i);
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12
    || (c > 127 && /\s/.test(s[i]));
};
const isIdentStartCode = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdentPartCode = (c: number): boolean =>
  isIdentStartCode(c) || (c >= 48 && c <= 57);
const isDigitCode = (c: number): boolean => c >= 48 && c <= 57;
const isNumberPartCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46;
const isAlphaCode = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

const BASE: Omit<LangProfile, 'id'> = {
  lineComments: [],
  blockComments: [],
  strings: [],
  brackets: [['{', '}'], ['[', ']'], ['(', ')']] as Array<[string, string]>,
  regexLiterals: false,
  indentSignificant: false,
};

const make = (id: string, overrides: Partial<Omit<LangProfile, 'id'>> = {}): LangProfile =>
  ({ id, ...BASE, ...overrides });

const CLIKE = make('c-like', {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  strings: [{ open: '"', close: '"', escape: true }, { open: "'", close: "'", escape: true }],
});

export const PROFILES: Record<string, LangProfile> = {
  default: CLIKE,
  js: make('js', {
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: [
      { open: '"', close: '"', escape: true },
      { open: "'", close: "'", escape: true },
      { open: '`', close: '`', escape: true, multiline: true, interp: true },
    ],
    regexLiterals: true,
  }),
  py: make('py', {
    lineComments: ['#'],
    strings: [
      { open: '"""', close: '"""', multiline: true, escape: true },
      { open: "'''", close: "'''", multiline: true, escape: true },
      { open: '"', close: '"', escape: true },
      { open: "'", close: "'", escape: true },
    ],
    brackets: [['(', ')'], ['[', ']'], ['{', '}']],
    indentSignificant: true,
  }),
  go: make('go', {
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: [
      { open: '"', close: '"', escape: true },
      { open: '`', close: '`', escape: false, multiline: true },
    ],
  }),
  rs: make('rs', {
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    // Lifetimes and char literals use `'`, so `'` is deliberately not a string.
    strings: [{ open: '"', close: '"', escape: true }],
    brackets: [['(', ')'], ['[', ']'], ['{', '}']],
  }),
  sql: make('sql', {
    lineComments: ['--'],
    blockComments: [['/*', '*/']],
    strings: [
      { open: "'", close: "'", escape: false, escapedQuote: "''" },
      { open: '"', close: '"', escape: false },
    ],
    brackets: [['(', ')']],
  }),
  java: make('java', {
    lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: [{ open: '"', close: '"', escape: true }, { open: "'", close: "'", escape: true }],
  }),
  php: make('php', {
    lineComments: ['//', '#'],
    blockComments: [['/*', '*/']],
    strings: [
      { open: '"', close: '"', escape: true, interp: true },
      { open: "'", close: "'", escape: true },
    ],
  }),
  rb: make('rb', {
    lineComments: ['#'],
    blockComments: [['=begin', '=end']],
    strings: [{ open: '"', close: '"', escape: true }, { open: "'", close: "'", escape: true }],
  }),
  sh: make('sh', {
    lineComments: ['#'],
    strings: [
      { open: '"', close: '"', escape: true },
      { open: "'", close: "'", escape: false },
      { open: '`', close: '`', escape: true, multiline: true },
    ],
    brackets: [['(', ')'], ['[', ']'], ['{', '}']],
  }),
  html: make('html', {
    blockComments: [['<!--', '-->']],
    strings: [{ open: '"', close: '"', escape: false }, { open: "'", close: "'", escape: false }],
    brackets: [],
  }),
  css: make('css', {
    blockComments: [['/*', '*/']],
    strings: [{ open: '"', close: '"', escape: true }, { open: "'", close: "'", escape: true }],
    brackets: [['{', '}'], ['(', ')'], ['[', ']']],
  }),
  md: make('md', { brackets: [], indentSignificant: true }),
  yaml: make('yaml', {
    lineComments: ['#'],
    strings: [{ open: '"', close: '"', escape: true }, { open: "'", close: "'", escape: false }],
    brackets: [],
    indentSignificant: true,
  }),
  json: make('json', {
    strings: [{ open: '"', close: '"', escape: true }],
    brackets: [['{', '}'], ['[', ']']],
  }),
};

// Aliases share the base profile objects (js, java). With PROFILES keyed by
// language id, an alias is another key, so extension lookups never miss.
PROFILES.ts = PROFILES.js;
PROFILES.tsx = PROFILES.js;
PROFILES.jsx = PROFILES.js;
PROFILES.kt = PROFILES.java;
PROFILES.kts = PROFILES.java;
PROFILES.cs = PROFILES.java;
PROFILES.swift = PROFILES.java;
PROFILES.c = PROFILES.java;
PROFILES.h = PROFILES.java;
PROFILES.cpp = PROFILES.java;
PROFILES.cc = PROFILES.java;
PROFILES.hpp = PROFILES.java;

const EXT: Record<string, string> = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'tsx',
  py: 'py', pyw: 'py', go: 'go', rs: 'rs', sql: 'sql',
  java: 'java', kt: 'kt', kts: 'kt', cs: 'cs', php: 'php', rb: 'rb',
  sh: 'sh', bash: 'sh', zsh: 'sh',
  html: 'html', htm: 'html', css: 'css', scss: 'css',
  md: 'md', markdown: 'md', yaml: 'yaml', yml: 'yaml', json: 'json',
  c: 'c', h: 'h', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', swift: 'swift',
};

function extensionOf(path: unknown): string {
  const base = String(path || '').split(/[\\/]/).pop() || '';
  const i = base.lastIndexOf('.');
  if (i <= 0) return '';
  return base.slice(i + 1).toLowerCase();
}

/** Resolve a profile for a path and text. `lang: 'off'` disables the layer. */
export function detectProfile(path: unknown, text: unknown, opts: Opts = {}): LangProfile | null {
  const lang = String(opts.lang || 'auto');
  if (lang === 'off') return null;
  if (lang !== 'auto') return PROFILES[lang] || PROFILES.default;

  const ext = extensionOf(path);
  const map = opts.languages && typeof opts.languages === 'object' ? opts.languages : {};
  if (ext) {
    const mapped = map[`.${ext}`] || map[ext];
    if (mapped) return PROFILES[mapped] || PROFILES.default;
    if (EXT[ext]) return PROFILES[EXT[ext]];
  }

  const src = String(text || '');
  const first = src.split('\n', 1)[0];
  if (/^#!.*\bnode\b/.test(first)) return PROFILES.js;
  if (/^#!.*\bpython/.test(first)) return PROFILES.py;
  if (/^#!.*\bruby/.test(first)) return PROFILES.rb;
  if (/^#!.*\b(?:bash|sh|zsh)\b/.test(first)) return PROFILES.sh;
  if (/^#!.*\bphp/.test(first)) return PROFILES.php;
  if (src.includes('<?php') && /^\s*<\?php/.test(src)) return PROFILES.php;
  if (src.includes('<') && /^\s*<!doctype html|<html\b/i.test(src)) return PROFILES.html;
  if (src.includes('package') && src.includes('func')
    && /^\s*package\s+main\b/m.test(src) && /^\s*func\s+/m.test(src)) return PROFILES.go;
  if (src.includes('fn') && src.includes('let')
    && /\bfn\s+main\s*\(/.test(src) && /\blet\s+mut\b/.test(src)) return PROFILES.rs;
  return PROFILES.default;
}

function lineOf(s: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < s.length; i += 1) if (s[i] === '\n') line += 1;
  return line;
}

function regexAllowed(s: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && isWsAt(s, j)) j -= 1;
  if (j < 0) return true;
  if ('=(:,[!&|?{};'.includes(s[j])) return true;
  let k = j;
  while (k >= 0 && isIdentPartCode(s.charCodeAt(k)) && s[k] !== '$' && !isDigitCode(s.charCodeAt(k))) k -= 1;
  const word = s.slice(k + 1, j + 1);
  return /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(word);
}

function skipInterpolation(s: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < s.length && depth > 0) {
    if (s[i] === '\\') { i += 2; continue; }
    if (s[i] === '{') depth += 1;
    else if (s[i] === '}') depth -= 1;
    i += 1;
  }
  return i;
}

function skipString(s: string, start: number, rule: LangStringRule): { end: number; closed: boolean } {
  let j = start + rule.open.length;
  while (j < s.length) {
    if (rule.escape !== false && s[j] === '\\') { j += 2; continue; }
    if (rule.escapedQuote && s.startsWith(rule.escapedQuote, j)) { j += rule.escapedQuote.length; continue; }
    if (rule.interp && s.startsWith('${', j)) { j = skipInterpolation(s, j + 2); continue; }
    if (s.startsWith(rule.close, j)) return { end: j + rule.close.length, closed: true };
    if (!rule.multiline && s[j] === '\n') return { end: j, closed: false };
    j += 1;
  }
  return { end: s.length, closed: false };
}

function skipRegex(s: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i += 1;
      while (i < s.length && isAlphaCode(s.charCodeAt(i))) i += 1;
      return i;
    } else if (ch === '\n') return i;
    i += 1;
  }
  return i;
}

/**
 * Count brackets outside strings and comments.
 * @returns {{counts: object, opens: object, closes: object, unterminated: Array, ok: boolean}}
 */
export function scanSyntax(text: unknown, profile?: LangProfile | null): SyntaxScan {
  const counts: Record<string, number> = {};
  const opens: Record<string, number> = {};
  const closes: Record<string, number> = {};
  const unterminated: Unterminated[] = [];
  if (!profile) return { counts, opens, closes, unterminated, ok: true };

  for (const [open] of profile.brackets) { counts[open] = 0; opens[open] = 0; closes[open] = 0; }
  const s = String(text ?? '');
  const rules = rulesOf(profile);
  let i = 0;

  const finish = () => ({
    counts,
    opens,
    closes,
    unterminated,
    ok: Object.values(counts).every((v) => v === 0) && unterminated.length === 0,
  });

  while (i < s.length) {
    const block = rules.blockFirst.has(s[i])
      ? rules.block.find(([open]) => s.startsWith(open, i))
      : undefined;
    if (block) {
      const end = s.indexOf(block[1], i + block[0].length);
      if (end < 0) { unterminated.push({ open: block[0], at: lineOf(s, i) }); return finish(); }
      i = end + block[1].length;
      continue;
    }

    const lineC = rules.lineFirst.has(s[i])
      ? rules.line.find((c) => s.startsWith(c, i))
      : undefined;
    if (lineC) {
      const nl = s.indexOf('\n', i);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }

    const str = rules.strings.find((rule) => s.startsWith(rule.open, i));
    if (str) {
      const res = skipString(s, i, str);
      if (!res.closed) { unterminated.push({ open: str.open, at: lineOf(s, i) }); return finish(); }
      i = res.end;
      continue;
    }

    if (profile.regexLiterals && s[i] === '/' && regexAllowed(s, i)) {
      i = skipRegex(s, i);
      continue;
    }

    for (const [open, close] of profile.brackets) {
      if (s[i] === open) { opens[open] += 1; counts[open] += 1; break; }
      if (s[i] === close) { closes[open] += 1; counts[open] -= 1; break; }
    }
    i += 1;
  }

  return finish();
}

/** Tokenize one line with its language's lexical rules (null when no profile). */
export function lexLine(line: unknown, profile?: LangProfile | null): string[] | null {
  if (!profile) return null;
  const s = String(line ?? '');
  const rules = rulesOf(profile);
  const tokens = [];
  let i = 0;

  while (i < s.length) {
    const block = rules.blockFirst.has(s[i])
      ? rules.block.find(([open]) => s.startsWith(open, i))
      : undefined;
    if (block) {
      const end = s.indexOf(block[1], i + block[0].length);
      const j = end < 0 ? s.length : end + block[1].length;
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    const lineC = rules.lineFirst.has(s[i])
      ? rules.line.find((c) => s.startsWith(c, i))
      : undefined;
    if (lineC) { tokens.push(s.slice(i)); break; }

    const str = rules.strings.find((rule) => s.startsWith(rule.open, i));
    if (str) {
      const res = skipString(s, i, str);
      const j = Math.max(res.end, i + 1);
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    if (profile.regexLiterals && s[i] === '/' && regexAllowed(s, i)) {
      const j = Math.max(skipRegex(s, i), i + 1);
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    if (isWsAt(s, i)) { i += 1; continue; }
    const code = s.charCodeAt(i);

    if (isIdentStartCode(code)) {
      let j = i + 1;
      while (j < s.length && isIdentPartCode(s.charCodeAt(j))) j += 1;
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    if (isDigitCode(code)) {
      let j = i + 1;
      while (j < s.length && isNumberPartCode(s.charCodeAt(j))) j += 1;
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    let op: string | null = null;
    const candidates = TOKEN_OPERATORS_BY_FIRST.get(s[i]);
    if (candidates) {
      for (const candidate of candidates) {
        if (s.startsWith(candidate, i)) { op = candidate; break; }
      }
    }
    if (op) { tokens.push(op); i += op.length; continue; }

    tokens.push(s[i]);
    i += 1;
  }

  return tokens;
}
