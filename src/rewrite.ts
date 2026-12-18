// A tiny, dependency-free term-rewriting engine over arrays of lines.
//
// A system is a priority-ordered list of rules. Rules are applied repeatedly
// until none fires, i.e. until the input reaches a normal form. Every
// application is recorded, so normalization can explain itself as a derivation
// rather than as a pile of passes.
//
// Rule shape:
//   {
//     name,                       // stable id, used in provenance
//     priority = 100,             // lower runs first
//     kind: 'line' | 'lines',
//     precondition?(lines, ctx),  // gate before the rule runs
//     match?: RegExp,             // line rules
//     rewrite?(line, match, ctx)  // string = replace, null = delete, undefined = keep
//     apply?(lines, ctx),         // lines rules: new array, or null when unchanged
//     provenance?: object,
//   }
//
// The engine is deliberately small: no backtracking, no priority search, no
// inference. Determinism is the point; `runRules` is a pure function of
// (lines, rules, opts).

import type { Opts, RewriteContext, RewriteResult, RewriteRule, RewriteStep } from './types.js';

const DELETE: unique symbol = Symbol('delete');

export function compareRules(a: RewriteRule, b: RewriteRule): number {
  return (a.priority ?? 100) - (b.priority ?? 100)
    || String(a.name).localeCompare(String(b.name));
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

const ORDERED_RULE_CACHE = new WeakMap<object, RewriteRule[]>();

function orderedRules(rules: readonly RewriteRule[] | null | undefined): RewriteRule[] {
  if (!Array.isArray(rules)) return [];
  const cached = ORDERED_RULE_CACHE.get(rules);
  if (cached) return cached;
  const ordered = [...rules].sort(compareRules);
  ORDERED_RULE_CACHE.set(rules, ordered);
  return ordered;
}

/**
 * Apply `rules` to `lines` until no rule fires (or `maxPasses` is reached).
 * Pure in (lines, rules, opts): every application is recorded in `steps`.
 */
export function runRules(lines: readonly string[], rules: readonly RewriteRule[], opts: Opts = {}): RewriteResult {
  const ordered = orderedRules(rules);
  const maxPasses = Number.isFinite(opts.maxPasses) ? Number(opts.maxPasses) : 8;
  const state: Record<string, unknown> = opts.state || {};
  const steps: RewriteStep[] = [];
  let current: string[] = [...(lines || [])];
  let exhausted = false;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let fired = false;
    for (const rule of ordered) {
      const ctx: RewriteContext = { opts, state, pass, lines: current };
      if (rule.precondition && !rule.precondition(current, ctx)) continue;

      if (rule.apply) {
        const next = rule.apply(current, ctx);
        if (!next || sameLines(next, current)) continue;
        steps.push({ rule: rule.name, pass, count: 1, provenance: rule.provenance || null });
        current = next;
        fired = true;
        continue;
      }

      if (!rule.match || !rule.rewrite) continue;
      let count = 0;
      const next = current.map((line, index) => {
        (rule.match as RegExp).lastIndex = 0;
        const m = (rule.match as RegExp).exec(line);
        if (!m) return line;
        const out = (rule.rewrite as NonNullable<RewriteRule['rewrite']>)(line, m, { ...ctx, index });
        if (out === undefined || out === line) return line;
        count += 1;
        return out === null ? DELETE : out;
      });
      if (!count) continue;
      current = next.filter((line): line is string => line !== DELETE);
      steps.push({ rule: rule.name, pass, count, provenance: rule.provenance || null });
      fired = true;
    }
    if (!fired) break;
    if (pass === maxPasses - 1) exhausted = true;
  }

  return { lines: current, steps, changed: !sameLines(lines, current), exhausted, state };
}

export interface RewriteSystem {
  rules: RewriteRule[];
  run(lines: readonly string[], opts?: Opts): RewriteResult;
  explain(lines: readonly string[], opts?: Opts): string;
}

export function createSystem(rules: RewriteRule[] = [], defaults: Opts = {}): RewriteSystem {
  const ordered = [...rules].sort(compareRules);
  return {
    rules: ordered,
    run(lines: readonly string[], opts: Opts = {}) {
      return runRules(lines, ordered, { ...defaults, ...opts });
    },
    explain(lines: readonly string[], opts: Opts = {}) {
      const result = runRules(lines, ordered, { ...defaults, ...opts });
      return formatDerivation(result.steps);
    },
  };
}

/** Render a derivation as one line per rule application. */
export function formatDerivation(steps: readonly RewriteStep[]): string {
  if (!steps.length) return 'normal form (no rule fired)';
  return steps
    .map((s) => `pass ${s.pass}: ${s.rule} x${s.count}`)
    .join('\n');
}
