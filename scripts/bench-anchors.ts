// Anchoring benchmark. Not part of the test suite: it prints timings and heap
// for the two shapes the index was built for, so a change to `file-index.ts`,
// `hunk-resolution.ts` or `anchors.ts` can be measured rather than assumed.
//
//   npm run build && node dist/scripts/bench-anchors.js [lines] [hunks]
//
// Shape 1 — unique hunks that match through a whitespace tier: the path that
// used to re-key every line of the file for every candidate window.
// Shape 2 — genuinely ambiguous hunks that must grow context: the path that must
// prove uniqueness against the file bytes.

import { anchorOps } from '../src/anchors.js';
import type { Hunk, Op } from '../src/types.js';

const lines = Number(process.argv[2] ?? 20000) || 20000;
const hunks = Number(process.argv[3] ?? 200) || 200;

function codeFile(n: number, indent: string): string {
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) out.push(`${indent}const v${i} = ${i};`);
  return `${out.join('\n')}\n`;
}

function run(name: string, text: string, ops: Op[]): void {
  const fileTexts = { 'big.ts': text };
  anchorOps(ops, fileTexts, {}); // warm
  const started = performance.now();
  const result = anchorOps(ops, fileTexts, {});
  const elapsed = performance.now() - started;
  const heap = process.memoryUsage().heapUsed / 1e6;
  const anchored = result.ops.reduce((n, op) => n + (op.kind === 'update' ? op.hunks.length : 0), 0);
  process.stdout.write(
    `${name}: ${elapsed.toFixed(1)} ms, heap ${heap.toFixed(0)} MB, anchored ${anchored}/${hunks}, warnings ${result.warnings.length}\n`,
  );
}

// Unique hunks, tab-indented file, space-indented diff lines: forces the loose
// tier for every hunk.
{
  const text = codeFile(lines, '\t');
  const list: Hunk[] = [];
  for (let i = 0; i < hunks; i += 1) {
    const n = (i * 7) % lines;
    list.push({
      header: null,
      startOld: null,
      startNew: null,
      changes: [
        { type: 'del', text: `  const v${n} = ${n};` },
        { type: 'add', text: `  const v${n} = 999;` },
      ],
    });
  }
  run('loose-tier anchoring', text, [{ kind: 'update', path: 'big.ts', hunks: list }]);
}

// Ambiguous hunks: one anchor line repeated every 500 lines, so the context has
// to grow until the anchor is unique.
{
  const out: string[] = [];
  for (let i = 0; i < lines; i += 1) out.push(i % 500 === 0 ? 'function dup() {' : `  const v${i} = ${i};`);
  const text = `${out.join('\n')}\n`;
  const list: Hunk[] = [];
  for (let i = 0; i < hunks; i += 1) {
    list.push({
      header: null,
      startOld: null,
      startNew: null,
      changes: [
        { type: 'del', text: 'function dup() {' },
        { type: 'add', text: 'function dup2() {' },
      ],
    });
  }
  run('context-growing anchoring', text, [{ kind: 'update', path: 'big.ts', hunks: list }]);
}
