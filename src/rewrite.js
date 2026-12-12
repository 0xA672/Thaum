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

const DELETE = Symbol('delete');

export function compareRules(a, b) {
  return (a.priority ?? 100) - (b.priority ?? 100)
    || String(a.name).localeCompare(String(b.name));
}

function sameLines(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * @returns {{lines:string[], steps:Array, changed:boolean, exhausted:boolean, state:object}}
 */
export function runRules(lines, rules, opts = {}) {
  const ordered = [...(rules || [])].sort(compareRules);
  const maxPasses = Number.isFinite(opts.maxPasses) ? opts.maxPasses : 8;
  const state = opts.state || {};
  const steps = [];
  let current = [...(lines || [])];
  let exhausted = false;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let fired = false;
    for (const rule of ordered) {
      const ctx = { opts, state, pass, lines: current };
      if (rule.precondition && !rule.precondition(current, ctx)) continue;

      if (rule.apply) {
        const next = rule.apply(current, ctx);
        if (!next || sameLines(next, current)) continue;
        steps.push({ rule: rule.name, pass, count: 1, provenance: rule.provenance || null });
        current = next;
        fired = true;
        continue;
      }

      if (!rule.match) continue;
      let count = 0;
      const next = current.map((line, index) => {
        rule.match.lastIndex = 0;
        const m = rule.match.exec(line);
        if (!m) return line;
        const out = rule.rewrite(line, m, { ...ctx, index });
        if (out === undefined || out === line) return line;
        count += 1;
        return out === null ? DELETE : out;
      });
      if (!count) continue;
      current = next.filter((line) => line !== DELETE);
      steps.push({ rule: rule.name, pass, count, provenance: rule.provenance || null });
      fired = true;
    }
    if (!fired) break;
    if (pass === maxPasses - 1) exhausted = true;
  }

  return { lines: current, steps, changed: !sameLines(lines, current), exhausted, state };
}

export function createSystem(rules = [], defaults = {}) {
  const ordered = [...rules].sort(compareRules);
  return {
    rules: ordered,
    run(lines, opts = {}) {
      return runRules(lines, ordered, { ...defaults, ...opts });
    },
    explain(lines, opts = {}) {
      const result = runRules(lines, ordered, { ...defaults, ...opts });
      return formatDerivation(result.steps);
    },
  };
}

/** Render a derivation as one line per rule application. */
export function formatDerivation(steps) {
  if (!steps.length) return 'normal form (no rule fired)';
  return steps
    .map((s) => `pass ${s.pass}: ${s.rule} x${s.count}`)
    .join('\n');
}
