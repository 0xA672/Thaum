// Input hygiene for user-pasted diffs, expressed as a term-rewriting system.
//
// Design rule: structural noise (indentation, quote gutters, CRLF, wrappers,
// trailing spaces on header lines) is removed, but the bytes *inside* added,
// removed and context lines are preserved verbatim. Trimming those would make
// oldString stop matching the real file and silently break the edit.
//
// The rules below are applied by rewrite.js in priority order until no rule
// fires. Each application is recorded in `stats.rewrites`, so a normalization
// can be explained as a derivation. Custom per-repo rules can be supplied in
// `opts.rules` (thaum.json `rules`), which run after the built-ins.

import { runRules } from './rewrite.js';
import type {
  CustomRuleInput, NormalizeResult, NormalizeStats, Opts, RewriteRule,
} from './types.js';

const FENCE = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/;
const STRUCTURAL = /^(?:--- |\+\+\+ |@@ |diff |index |\*\*\* |new file mode|deleted file mode|old mode|new mode|rename |similarity |dissimilarity |<<<<<<<|=======|>>>>>>>|Binary files |GIT binary patch|\\ No newline|Index: |=== )/;
const WRAPPER = /^(?:-----+\s*(?:BEGIN|END)\s*(?:PATCH|DIFF)\s*-----+|<\/?(?:diff|patch|changes)>\s*|\[\/?(?:diff|patch)\]\s*)$/i;
const LINE_NUMBER_GUTTER = /^\s*\d+\s*[|│:]\s?/;

// opencode stamps every user turn with its own message reference: a bare `hi`
// arrives as `hi\n\n@1@`, where `@1@` names the message in the harness's
// history, not the user's words. It is harness metadata, not content, so strip
// it during input hygiene before any whole-message check (greetings,
// arithmetic, `?` questions, commands) sees it. Only a reference occupying the
// final line is dropped.
const HARNESS_REF_RE = /(?:^|\r?\n)\s*@\d+@\s*$/;

export function stripHarnessRef(input: unknown): string {
  return String(input ?? '').replace(HARNESS_REF_RE, '');
}

// How "diff-like" a block of lines is. Used to decide whether dedenting or
// stripping a quote gutter is safe rather than mangling a code snippet.
export function diffScore(lines: readonly string[]): number {
  let score = 0;
  for (const line of lines) {
    if (/^(?:--- |\+\+\+ |@@ |diff |index |\*\*\* (?:Begin|End|Add|Update|Delete|Move)|new file mode|deleted file mode|rename (?:from|to)|<<<<<<<|=======|>>>>>>>)/.test(line)) {
      score += 2;
    } else if (line.length > 1 && /^[+\- ]/.test(line)) {
      score += 0.1;
    }
  }
  return score;
}

function replaceLeadingExotic(line: string): string {
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '\u00A0' || c === '\u3000' || c === '\u2007' || c === '\u202F' || c === ' ' || c === '\t') {
      i++;
      continue;
    }
    break;
  }
  if (i === 0) return line;
  return line.slice(0, i).replace(/[\u00A0\u3000\u2007\u202F]/g, ' ') + line.slice(i);
}

function minIndent(lines: readonly string[]): number {
  let m = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const i = line.search(/\S/);
    if (i < m) m = i;
  }
  return Number.isFinite(m) ? m : 0;
}

function dedentIfHelpful(lines: string[]): string[] {
  const n = minIndent(lines);
  if (n <= 0) return lines;
  const candidate = lines.map((l) => (l.length >= n ? l.slice(n) : l));
  const before = diffScore(lines);
  const after = diffScore(candidate);
  if (after > before + 0.5) return candidate;
  // Whole block pasted inside a Markdown list / 4-space code block.
  if (n >= 4 && after >= 2 && before < 2) return candidate;
  return lines;
}

function stripPrefixes(lines: string[], re: RegExp, build: (line: string) => string): string[] {
  const nonEmpty = lines.filter((l) => l.trim()).length || 1;
  const hits = lines.filter((l) => l.trim() && re.test(l)).length;
  if (hits / nonEmpty < 0.55) return lines;
  const candidate = lines.map(build);
  if (diffScore(candidate) > diffScore(lines) + 0.25) return candidate;
  return lines;
}

function stripRule(lines: string[], re: RegExp, build: (line: string) => string): string[] | null {
  const next = stripPrefixes(lines, re, build);
  return next === lines ? null : next;
}

function dedentRule(lines: string[]): string[] | null {
  const next = dedentIfHelpful(lines);
  return next === lines ? null : next;
}

/** The built-in derivation: priority order mirrors the old pass order. */
const BUILTIN_RULES: RewriteRule[] = [
  {
    name: 'unwrap-outer-fence',
    priority: 10,
    apply(lines, ctx) {
      const fenceIdx = lines.map((l, i) => (FENCE.test(l) ? i : -1)).filter((i) => i >= 0);
      const outer = fenceIdx.length >= 2
        && fenceIdx[0] <= 5
        && fenceIdx[fenceIdx.length - 1] >= lines.length - 6;
      if (!outer) return null;
      ctx.state.hadFences = true;
      return lines.filter((_, i) => !fenceIdx.includes(i));
    },
    provenance: { kind: 'structure', note: 'markdown fence unwrapped' },
  },
  {
    name: 'leading-whitespace',
    priority: 20,
    match: /^[\s\u00A0\u3000\u2007\u202F]+/,
    rewrite(line) { return replaceLeadingExotic(line); },
    provenance: { kind: 'bytes', note: 'NBSP / full-width leading spaces made ASCII' },
  },
  {
    name: 'drop-wrapper',
    priority: 30,
    match: WRAPPER,
    rewrite() { return null; },
    provenance: { kind: 'structure', note: 'BEGIN/END PATCH or <diff> wrapper removed' },
  },
  {
    name: 'strip-quote-gutter',
    priority: 40,
    apply(lines, ctx) {
      const next = stripRule(lines, /^\s*>\s?/, (l) => l.replace(/^\s*>\s?/, ''));
      if (next) ctx.state.strippedQuotes = true;
      return next;
    },
    provenance: { kind: 'gutter', note: '"> " quote prefix removed' },
  },
  {
    name: 'strip-pipe-gutter',
    priority: 50,
    apply(lines, ctx) {
      const next = stripRule(lines, /^\s*[│|]\s?/, (l) => l.replace(/^\s*[│|]\s?/, ''));
      if (next) ctx.state.strippedGutters = true;
      return next;
    },
    provenance: { kind: 'gutter', note: '"│ " gutter removed' },
  },
  {
    name: 'dedent-after-gutters',
    priority: 60,
    apply(lines, ctx) {
      const next = dedentRule(lines);
      if (next) ctx.state.dedented = true;
      return next;
    },
    provenance: { kind: 'indent', note: 'uniform extra indentation removed' },
  },
  {
    name: 'strip-line-number-gutter',
    priority: 70,
    precondition: (lines, ctx) => ctx.opts.gutter !== false,
    apply(lines, ctx) {
      const next = stripRule(lines, LINE_NUMBER_GUTTER, (l) => l.replace(LINE_NUMBER_GUTTER, ''));
      if (next) ctx.state.strippedGutters = true;
      return next;
    },
    provenance: { kind: 'gutter', note: '"12 | " line-number gutter removed' },
  },
  {
    name: 'dedent-final',
    priority: 80,
    apply(lines, ctx) {
      const next = dedentRule(lines);
      if (next) ctx.state.dedented = true;
      return next;
    },
    provenance: { kind: 'indent', note: 'uniform extra indentation removed' },
  },
  {
    name: 'trim-structural-whitespace',
    priority: 90,
    match: STRUCTURAL,
    rewrite(line) { return line.replace(/[ \t]+$/, ''); },
    provenance: { kind: 'bytes', note: 'trailing whitespace on a header line' },
  },
  {
    name: 'trim-body-whitespace',
    priority: 100,
    precondition: (lines, ctx) => ctx.opts.keepTrailingWs !== true,
    match: /^[+\- ]/,
    rewrite(line) { return line.replace(/[ \t]+$/, ''); },
    provenance: { kind: 'bytes', note: 'trailing whitespace on a diff body line' },
  },
  {
    name: 'trim-blank-edges',
    priority: 110,
    apply(lines) {
      let start = 0;
      let end = lines.length;
      while (start < end && lines[start].trim() === '') start += 1;
      while (end > start && lines[end - 1].trim() === '') end -= 1;
      if (start === 0 && end === lines.length) return null;
      return lines.slice(start, end);
    },
    provenance: { kind: 'structure', note: 'leading/trailing blank lines removed' },
  },
];

export function builtinRules(_opts: Opts = {}): RewriteRule[] {
  // Rule objects are immutable and read `opts` through the pass context, so the
  // table is built once; callers get a fresh array to sort or extend.
  return BUILTIN_RULES.slice();
}

const CUSTOM_RULE_CACHE = new WeakMap<object, RewriteRule[]>();
const COMBINED_RULE_CACHE = new WeakMap<object, RewriteRule[]>();

/** Compile declarative `rules` from thaum.json into line rules. */
export function customRules(rules: unknown = []): RewriteRule[] {
  if (!Array.isArray(rules)) return [];
  const cached = CUSTOM_RULE_CACHE.get(rules);
  if (cached) return cached.slice();
  const out: RewriteRule[] = [];
  const list = rules as CustomRuleInput[];
  list.forEach((r, i) => {
    if (!r || typeof r.match !== 'string' || typeof r.replace !== 'string') return;
    let re: RegExp;
    try {
      re = new RegExp(r.match, r.flags || '');
    } catch {
      return;
    }
    const replace = r.replace;
    out.push({
      name: r.name || `custom-${i}`,
      priority: Number.isFinite(Number(r.priority)) ? Number(r.priority) : 200,
      match: re,
      rewrite(line) { return line.replace(re, replace); },
      provenance: { kind: 'custom', note: r.description || 'project rewrite rule' },
    });
  });
  CUSTOM_RULE_CACHE.set(rules, out);
  return out.slice();
}

/** Built-ins plus a project's custom rules, cached per rules-array identity. */
function rulesFor(opts: Opts): readonly RewriteRule[] {
  const input = opts.rules;
  if (!Array.isArray(input) || !input.length) return BUILTIN_RULES;
  const cached = COMBINED_RULE_CACHE.get(input);
  if (cached) return cached;
  const combined = [...BUILTIN_RULES, ...customRules(input)];
  COMBINED_RULE_CACHE.set(input, combined);
  return combined;
}

/**
 * @returns {{text: string, lines: string[], hadFences: boolean, warnings: string[], stats: object}}
 */
export function normalizeText(input: unknown, opts: Opts = {}): NormalizeResult {
  let text = String(input ?? '');
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  text = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  text = stripHarnessRef(text);

  const warnings: string[] = [];
  const inputLines = text.split('\n');
  const stats: NormalizeStats = {
    hadFences: false,
    dedented: false,
    strippedGutters: false,
    strippedQuotes: false,
    trimmedLines: [],
    rewrites: [],
  };

  // Report trailing-whitespace removals in *input* coordinates: the line the
  // user pasted, not a post-dedent index that no longer maps to their editor.
  if (opts.keepTrailingWs !== true) {
    inputLines.forEach((line, i) => {
      if (/^[+\- ]/.test(line) && /[ \t]+$/.test(line)) stats.trimmedLines.push(i + 1);
    });
  }

  const rules = rulesFor(opts);
  const result = runRules(inputLines, rules, opts);
  const lines = result.lines;

  stats.hadFences = !!result.state.hadFences;
  stats.dedented = !!result.state.dedented;
  stats.strippedGutters = !!result.state.strippedGutters;
  stats.strippedQuotes = !!result.state.strippedQuotes;
  stats.rewrites = result.steps.map((s) => ({ rule: s.rule, count: s.count, pass: s.pass }));
  if (result.exhausted) warnings.push('normalization stopped at the pass limit; the result may not be a normal form');

  if (stats.trimmedLines.length) {
    const shown = stats.trimmedLines.slice(0, 5).join(', ');
    const more = stats.trimmedLines.length > 5 ? ` and ${stats.trimmedLines.length - 5} more` : '';
    warnings.push(
      `trimmed trailing spaces on ${stats.trimmedLines.length} pasted line(s) (input line ${shown}${more}) — `
      + 'harmless for matching; SYMBOLIC_KEEP_TRAILING_WS=1 keeps them byte-exact',
    );
  }

  return { text: lines.join('\n'), lines, hadFences: stats.hadFences, warnings, stats };
}

export function isDiffLike(input: unknown): boolean {
  const norm = typeof input === 'string' ? normalizeText(input) : (input as Partial<NormalizeResult> | null | undefined);
  const lines = norm?.lines || [];
  return diffScore(lines) >= 2 || /^\*\*\* Begin Patch/m.test(norm?.text || '');
}

/** Extract the first fenced block from a message that looks like a diff. */
export function firstFencedDiff(input: unknown): string | null {
  const text = String(input ?? '');
  for (const m of text.matchAll(/(`{3,}|~{3,})[A-Za-z0-9_+-]*\n([\s\S]*?)\1/g)) {
    const body = m[2];
    if (isDiffLike(normalizeText(body))) return body;
  }
  return null;
}
