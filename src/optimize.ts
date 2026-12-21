// Low-intrusion deterministic rewrite suggestions for accepted hunks.
//
// The optimizer inspects only *added* lines of update hunks and applies a
// small set of high-confidence rules. It never edits files itself and never
// guesses semantics: each rule is a localized, syntax-preserving rewrite with
// a clear rationale. respond.ts asks at most one question per patch when the
// harness exposes a question tool; with no question tool the original hunk is
// emitted unchanged and the suggestion is only reported as metadata.

import { languageForPath, type LanguageId } from './code-parse.js';
import type { Change, Hunk, Op, Opts, Question } from './types.js';

export interface OptimizeFinding {
  rule: string;
  file: string;
  opIndex: number;
  hunkIndex: number;
  /** 1-based line number in the post-edit file, when known. */
  line: number | null;
  title: string;
  reason: string;
  before: string;
  after: string;
}

export interface OptimizeReport {
  findings: OptimizeFinding[];
  optimizedOps: Op[] | null;
  warnings: string[];
}

interface RuleRewrite {
  line: string;
  before: string;
  after: string;
}

interface RuleResult {
  rule: string;
  title: string;
  reason: string;
  rewrite: (line: string, lang: LanguageId, file: string) => RuleRewrite | null;
}

const JS_TS = new Set<LanguageId>(['typescript', 'javascript']);
const MAX_SUGGESTIONS = 4;
const NON_CODE_PATH = /(?:^|\/)(?:docs?|examples?|fixtures?|snapshots?|__snapshots__)\//i;

function skipLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('#')) return true;
  return false;
}

/** Simple JS/TS member chain: `items`, `state.items`, `state?.items`. */
const SIMPLE_REF = String.raw`[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*`;
/** Python dotted name (no `$` or `?.`). */
const PY_REF = String.raw`[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*`;
const SIMPLE_ARG = String.raw`(?:${SIMPLE_REF}|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?)`;

const indexOfRule: RuleResult = {
  rule: 'use-includes',
  title: 'Use `.includes()` instead of an `indexOf` sentinel check',
  reason: '`.includes()` expresses membership directly and avoids the `indexOf(...) !== -1` comparison.',
  rewrite: (line, lang) => {
    if (!JS_TS.has(lang)) return null;
    const re = new RegExp(`(${SIMPLE_REF})\\.indexOf\\(\\s*(${SIMPLE_ARG})\\s*\\)\\s*(?:(?:!==?\\s*-1)|(?:>=\\s*0))`, 'g');
    let before = '';
    let after = '';
    const next = line.replace(re, (match, recv: string, arg: string) => {
      if (!before) before = match;
      const replacement = `${recv}.includes(${arg})`;
      if (!after) after = replacement;
      return replacement;
    });
    if (!before || next === line) return null;
    return { line: next, before, after };
  },
};

const objectAssignRule: RuleResult = {
  rule: 'use-object-spread',
  title: 'Use object spread instead of `Object.assign({}, …)`',
  reason: 'Object spread is shorter, creates a fresh object, and is the idiomatic form for shallow merging.',
  rewrite: (line, lang) => {
    if (!JS_TS.has(lang)) return null;
    const re = new RegExp(`Object\\.assign\\(\\s*\\{\\s*\\}\\s*((?:,\\s*${SIMPLE_REF}\\s*)*)\\)`, 'g');
    let before = '';
    let after = '';
    const next = line.replace(re, (match, tail: string) => {
      const args = tail.split(',').map((s) => s.trim()).filter(Boolean);
      if (!args.length) return match;
      const replacement = `({ ${args.map((a) => `...${a}`).join(', ')} })`;
      if (!before) before = match;
      if (!after) after = replacement;
      return replacement;
    });
    if (!before || next === line) return null;
    return { line: next, before, after };
  },
};

const compoundAssignRule: RuleResult = {
  rule: 'use-compound-assignment',
  title: 'Use a compound assignment',
  reason: 'A compound assignment avoids repeating the target and states the update once.',
  rewrite: (line, lang) => {
    if (!JS_TS.has(lang) && lang !== 'python') return null;
    // Keep this to a single simple assignment statement so member access with
    // side effects, destructuring and multi-statement lines are never touched.
    const op = lang === 'python'
      ? String.raw`(?:\*\*|//|<<|>>|[+\-*/%&|^])`
      : String.raw`(?:\*\*|>>>?|&&|\|\||\?\?|[+\-*/%&|^])`;
    const re = new RegExp(`^(\\s*)(${SIMPLE_REF})\\s*=\\s*\\2\\s*(${op})\\s*([^;\\n=]+?)(\\s*;?\\s*)$`);
    const m = re.exec(line);
    if (!m) return null;
    const [, indent, lhs, operator, rhs, tail] = m;
    if (!lhs || !operator || !rhs) return null;
    const replacement = `${indent}${lhs} ${operator}= ${rhs}${tail}`;
    return { line: replacement, before: line.trim(), after: replacement.trim() };
  },
};

const chainedCompareRule: RuleResult = {
  rule: 'python-chained-comparison',
  title: 'Use a chained comparison',
  reason: 'Python chained comparisons read naturally and evaluate the middle operand once.',
  rewrite: (line, lang) => {
    if (lang !== 'python') return null;
    const re = new RegExp(`^(\\s*)(if|elif|while)\\s+(${PY_REF})\\s*<\\s*(${PY_REF})\\s*and\\s*\\4\\s*<\\s*(${PY_REF})\\s*:\\s*$`);
    const m = re.exec(line);
    if (!m) return null;
    const [, indent, keyword, a, b, c] = m;
    const replacement = `${indent}${keyword} ${a} < ${b} < ${c}:`;
    return { line: replacement, before: line.trim(), after: replacement.trim() };
  },
};

/** All deterministic rules, in priority order. */
export const OPTIMIZE_RULES: readonly RuleResult[] = [
  indexOfRule,
  objectAssignRule,
  compoundAssignRule,
  chainedCompareRule,
];

/**
 * Analyze update ops for localized, high-confidence optimization suggestions.
 * Pure: returns findings and, when there are findings, a cloned ops array with
 * only the suggested added lines rewritten.
 */
export function analyzeOptimizations(ops: readonly Op[], opts: Opts = {}): OptimizeReport {
  const findings: OptimizeFinding[] = [];
  const warnings: string[] = [];
  if (opts.optimizeSuggestions === false) {
    return { findings, optimizedOps: null, warnings };
  }

  const cloned: Op[] = [];
  let anyChange = false;

  for (let opIndex = 0; opIndex < ops.length; opIndex += 1) {
    const op = ops[opIndex]!;
    if (op.kind !== 'update' || !op.path || !(op.hunks || []).length || op.replaceAll === true) {
      cloned.push(op);
      continue;
    }
    const file = String(op.path).replace(/\\/g, '/');
    if (NON_CODE_PATH.test(file)) {
      cloned.push(op);
      continue;
    }
    const lang = languageForPath(file);
    if (!lang) {
      cloned.push(op);
      continue;
    }

    const nextHunks: Hunk[] = [];
    for (let hunkIndex = 0; hunkIndex < (op.hunks || []).length; hunkIndex += 1) {
      const hunk = op.hunks[hunkIndex]!;
      let newLine: number | null = hunk.startNew ?? hunk.startOld ?? null;
      let hunkChanged = false;
      const changes: Change[] = hunk.changes.map((change) => {
        if (change.type === 'add') {
          const lineNo = newLine;
          if (newLine != null) newLine += 1;
          if (skipLine(change.text)) return change;
          for (const rule of OPTIMIZE_RULES) {
            const hit = rule.rewrite(change.text, lang, file);
            if (!hit || hit.line === change.text) continue;
            if (findings.length >= MAX_SUGGESTIONS) break;
            findings.push({
              rule: rule.rule, file, opIndex, hunkIndex, line: lineNo,
              title: rule.title, reason: rule.reason,
              before: hit.before, after: hit.after,
            });
            hunkChanged = true;
            anyChange = true;
            return { ...change, text: hit.line };
          }
          return change;
        }
        if (change.type === 'ctx' && newLine != null) newLine += 1;
        return change;
      });
      nextHunks.push(hunkChanged ? { ...hunk, changes } : hunk);
    }
    cloned.push(nextHunks.some((h, i) => h !== op.hunks[i]) ? { ...op, hunks: nextHunks } : op);
  }

  if (!findings.length || !anyChange) return { findings: [], optimizedOps: null, warnings };
  if (cloned.length !== ops.length) {
    warnings.push('optimization suggestion could not be mapped back to the patch ops; original patch kept');
    return { findings: [], optimizedOps: null, warnings };
  }
  return { findings, optimizedOps: cloned, warnings };
}

/** Human-readable summary used in questions and metadata. */
export function describeOptimizations(findings: readonly OptimizeFinding[]): string {
  const lines: string[] = [];
  for (const f of findings.slice(0, 4)) {
    lines.push(`- ${f.file}${f.line ? `:${f.line}` : ''}: ${f.title} — ${f.reason}`);
    lines.push(`  before: ${f.before}`);
    lines.push(`  after:  ${f.after}`);
  }
  if (findings.length > 4) lines.push(`- …and ${findings.length - 4} more optional suggestion(s)`);
  return lines.join('\n');
}

/**
 * Build one non-intrusive confirm question. Accepting applies the suggested
 * rewrite; keeping the original applies the user's exact hunk. Both options
 * have `apply: true`, so the confirm machinery never cancels the edit and the
 * choice only switches the op variant.
 */
export function buildOptimizeQuestion(findings: readonly OptimizeFinding[]): Question | null {
  if (!findings.length) return null;
  const count = findings.length;
  const question = [
    `I noticed ${count === 1 ? 'a simpler/idiomatic form for 1 added line' : `${count} simpler/idiomatic forms for added lines`} in this patch:`,
    describeOptimizations(findings),
    '',
    'Use the suggested rewrite(s), or keep your exact hunk? Your choice is optional and applies only to these added lines.',
  ].join('\n');
  return {
    kind: 'confirm',
    header: 'Optimization suggestion',
    question,
    options: [
      {
        label: 'Use suggested rewrite',
        description: 'apply the hunk with the suggested added-line rewrite(s)',
        value: { apply: true, optimized: true },
      },
      {
        label: 'Keep my version',
        description: 'apply the hunk exactly as written',
        value: { apply: true },
      },
    ],
    multiple: false,
  };
}

/** Serializable metadata for Decision.meta. */
export function optimizeMeta(findings: readonly OptimizeFinding[]): Array<Record<string, unknown>> {
  return findings.map((f) => ({
    rule: f.rule, file: f.file, line: f.line,
    title: f.title, reason: f.reason, before: f.before, after: f.after,
  }));
}
