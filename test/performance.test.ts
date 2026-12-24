// Performance and incremental-correctness tests for the code-intel index cache.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  answerCodeQuestion, buildCodeIndex, codeAnswerCacheStats, codeIndexCacheStats, invalidateCodeIndexCache,
} from '../src/code-intel.js';

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-perf-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

test('code index cache reuses unchanged indexes and invalidates on edits/additions/deletions', () => {
  invalidateCodeIndexCache();
  const root = makeRepo({
    'src/a.ts': 'export function oldFn(x: number): number {\n  return x + 1;\n}\n',
    'src/b.ts': 'import { oldFn } from "./a";\nexport function useIt() {\n  return oldFn(1);\n}\n',
  });

  const first = buildCodeIndex(root);
  const afterFirst = codeIndexCacheStats();
  assert.equal(afterFirst.builds, 1);
  assert.equal(afterFirst.misses, 1);
  assert.equal(afterFirst.hits, 0);

  const second = buildCodeIndex(root);
  const afterSecond = codeIndexCacheStats();
  assert.strictEqual(second, first, 'unchanged repo should reuse the same index object');
  assert.equal(afterSecond.builds, 1, 'warm path must not rebuild');
  assert.equal(afterSecond.hits, 1);
  assert.ok(afterSecond.lastStampMs >= 0);

  // A content change (different size) must invalidate and be visible to answers.
  writeFileSync(join(root, 'src/a.ts'), [
    'export function newFn(x: number): number {',
    '  return x * 2;',
    '}',
    '',
    'export function extra() { return newFn(2); }',
    '',
  ].join('\n'));
  const third = buildCodeIndex(root);
  assert.notStrictEqual(third, first);
  assert.equal(codeIndexCacheStats().builds, 2);
  const found = answerCodeQuestion('where is newFn defined?', { root });
  assert.equal(found?.status, 'confirmed');
  assert.match(found!.text, /src\/a\.ts/);
  const gone = answerCodeQuestion('where is oldFn defined?', { root });
  assert.notEqual(gone?.status, 'confirmed');

  // Additions and deletions change the file set stamp.
  writeFileSync(join(root, 'src/c.ts'), 'export const C = 42;\n');
  const fourth = buildCodeIndex(root);
  assert.notStrictEqual(fourth, third);
  assert.ok(fourth.fileByPath.has('src/c.ts'));

  rmSync(join(root, 'src/c.ts'));
  const fifth = buildCodeIndex(root);
  assert.notStrictEqual(fifth, fourth);
  assert.equal(fifth.fileByPath.has('src/c.ts'), false);
  assert.equal(codeIndexCacheStats().builds, 4);
});

test('index cache is bounded and stats are exposed for observability', () => {
  invalidateCodeIndexCache();
  const roots = Array.from({ length: 10 }, (_, i) => makeRepo({
    'src/x.ts': `export const n${i} = ${i};\n`,
  }));
  for (const root of roots) buildCodeIndex(root);
  const stats = codeIndexCacheStats();
  assert.ok(stats.entries <= stats.maxEntries);
  assert.ok(stats.evictions >= 2);
  assert.equal(stats.builds, 10);
  assert.ok(stats.parseEntries <= stats.maxParseEntries);

  invalidateCodeIndexCache();
  const cleared = codeIndexCacheStats();
  assert.equal(cleared.entries, 0);
  assert.equal(cleared.builds, 0);
  assert.equal(cleared.hits, 0);
});

test('repeated deterministic questions reuse the bounded per-index answer cache', () => {
  invalidateCodeIndexCache();
  const root = makeRepo({
    'src/a.ts': 'export const X = 1;\nexport function f() { return X; }\n',
  });
  const first = answerCodeQuestion('where is f defined?', { root });
  const afterFirst = codeAnswerCacheStats();
  assert.equal(afterFirst.hits, 0);
  assert.ok(afterFirst.misses >= 1);

  const second = answerCodeQuestion('where is f defined?', { root });
  assert.strictEqual(second, first, 'identical question against the same index should reuse the answer');
  const afterSecond = codeAnswerCacheStats();
  assert.ok(afterSecond.hits >= 1);

  answerCodeQuestion('what is the value of X?', { root });
  assert.ok(codeAnswerCacheStats().misses > afterFirst.misses);

  writeFileSync(join(root, 'src/a.ts'), 'export const X = 2;\nexport function g() { return X; }\n');
  const updated = answerCodeQuestion('what is the value of X?', { root });
  assert.match(updated!.text, /2/);
  const gone = answerCodeQuestion('where is f defined?', { root });
  assert.notEqual(gone?.status, 'confirmed');

  invalidateCodeIndexCache();
  const reset = codeAnswerCacheStats();
  assert.equal(reset.hits, 0);
  assert.equal(reset.misses, 0);
});
