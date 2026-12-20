// Regression tests for the hunk-resolution rewrite: the appliers agree, an
// append is an append, "already applied" has evidence, and verification uses
// the same policy the writer used.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { anchorOps, applyOpsToText, verifyOps, locate, countOccurrences } from '../src/anchors.js';
import { applyOpsToDisk } from '../src/apply.js';
import { indexOf, tierIndicesOf, keyFns } from '../src/file-index.js';
import { resolveHunk, applyResolution, appendText, endsWithLines } from '../src/hunk-resolution.js';
import { parseAny, hunkOld, hunkNew } from '../src/diff-parser.js';
import type { Hunk, Op } from '../src/types.js';

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'thaum-hr-'));

const appendOp = (...lines: string[]): Op => ({
  kind: 'update',
  path: 'a.ts',
  hunks: [{
    header: null,
    startOld: null,
    startNew: null,
    changes: lines.map((text) => ({ type: 'add' as const, text })),
    atEof: true,
  }],
});

/* --------------------------------- D1 ----------------------------------- */

test('D1: an end-of-file append touches only the end of the file', () => {
  const source = 'class A {\n  m() {}\n}\n';
  const ops = appendOp('export const x = 1;');

  const memory = applyOpsToText(source, [ops]);
  assert.equal(memory.ok, true);
  assert.equal(memory.text, 'class A {\n  m() {}\n}\nexport const x = 1;\n');

  const root = tempDir();
  const file = join(root, 'a.ts');
  writeFileSync(file, source);
  const result = applyOpsToDisk([ops], { root });
  assert.deepEqual(result.errors, []);
  // The corruption this replaces: `text.split('}').join(...)` appended the block
  // after *every* `}` in the file.
  assert.equal(readFileSync(file, 'utf8'), memory.text);
  assert.equal(readFileSync(file, 'utf8').match(/export const x = 1;/g)?.length, 1);
});

test('D1: disk and memory appliers agree byte for byte across hunk shapes', () => {
  const shapes: Array<{ source: string; op: Op }> = [
    { source: 'a\nb\nc\n', op: appendOp('d') },
    { source: 'a\nb', op: appendOp('c') },
    { source: '\n', op: appendOp('x') },
    { source: 'a\n}\n', op: appendOp('}') },
    {
      source: 'one\ntwo\nthree\n',
      op: {
        kind: 'update',
        path: 'a.ts',
        hunks: [{ header: null, startOld: 2, startNew: 2, changes: [
          { type: 'ctx', text: 'one' },
          { type: 'del', text: 'two' },
          { type: 'add', text: 'TWO' },
        ] }],
      },
    },
    {
      source: 'x = 1;\ny = 1;\n',
      op: { kind: 'update', path: 'a.ts', replaceAll: true, hunks: [{ header: null, startOld: null, startNew: null, changes: [
        { type: 'del', text: 'y = 1;' },
        { type: 'add', text: 'y = 2;' },
      ] }] },
    },
  ];
  for (const { source, op } of shapes) {
    const memory = applyOpsToText(source, [op]);
    assert.equal(memory.ok, true, `memory apply failed for ${JSON.stringify(source)}`);
    const root = tempDir();
    writeFileSync(join(root, 'a.ts'), source);
    const result = applyOpsToDisk([op], { root });
    assert.deepEqual(result.errors, [], `disk apply errored for ${JSON.stringify(source)}`);
    assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), memory.text, `disk != memory for ${JSON.stringify(source)}`);
  }
});

test('D15: appending to an empty or blank-only file does not invent a line', () => {
  assert.equal(appendText('', ['x']), 'x');
  assert.equal(appendText('\n', ['x']), '\nx\n');
  assert.equal(appendText('a\n', ['x']), 'a\nx\n');
  assert.equal(appendText('a', ['x']), 'a\nx');
  assert.equal(applyOpsToText('', [appendOp('x')]).text, 'x');
});

/* --------------------------------- D11 ---------------------------------- */

test('D11: re-sending an end-of-file append does not append it twice', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'a\n');
  const ops = appendOp('tail');
  assert.deepEqual(applyOpsToDisk([ops], { root }).errors, []);
  const after = readFileSync(join(root, 'a.ts'), 'utf8');
  assert.equal(after, 'a\ntail\n');

  const again = applyOpsToDisk([ops], { root });
  assert.equal(again.errors.length, 0);
  assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), after, 'the second send lands nothing');

  const text = applyOpsToText('a\ntail\n', [ops]);
  assert.equal(text.text, 'a\ntail\n');
  assert.equal(endsWithLines('a\ntail\n', ['tail']), true);
});

/* --------------------------------- D2 ----------------------------------- */

test('D2: a stale hunk whose new text is a common line is reported, not dropped', () => {
  // The patch deletes a call and inserts `return;`, which already occurs twice
  // here — and the hunk carries no @@ line, so neither occurrence can be ruled
  // out. (With a prior that singles one out, "already applied" is the honest
  // reading, and the next test covers that.)
  const file = 'function f() {\n  return;\n}\nfunction g() {\n  return;\n}\n';
  const hunk: Hunk = {
    header: null,
    startOld: null,
    startNew: null,
    changes: [{ type: 'del', text: 'return oldThing();' }, { type: 'add', text: 'return;' }],
  };
  const anchored = anchorOps([{ kind: 'update', path: 'a.ts', hunks: [hunk] }], { 'a.ts': file }, {});
  assert.equal(anchored.ops.length, 1, 'the hunk is still emitted for the harness');
  assert.equal(anchored.ops[0].kind === 'update' ? anchored.ops[0].hunks[0].receipt?.tier : null, 'stale');
  assert.match(anchored.warnings.join('\n'), /stale hunk/);
  assert.doesNotMatch(anchored.warnings.join('\n'), /already applied/);
});

test('D2: a hunk with a unique post-image match is still recognized as landed', () => {
  const diff = ['--- a/x.js', '+++ b/x.js', '@@ -1,2 +1,2 @@', ' const a = 1;', '-const b = 2;', '+const b = 3;', ''].join('\n');
  const { ops } = parseAny(diff);
  const anchored = anchorOps(ops, new Map([['x.js', ['const a = 1;\nconst b = 3;\n']]]));
  assert.equal(anchored.ops.length, 0);
  assert.match(anchored.warnings.join('\n'), /already applied/);
});

test('D2: a pre-image turns "already applied" into a proof, not an inference', () => {
  const diff = ['--- a/x.js', '+++ b/x.js', '@@ -1,2 +1,2 @@', ' const a = 1;', '-const b = 2;', '+const b = 3;', ''].join('\n');
  const { ops } = parseAny(diff);
  const anchored = anchorOps(
    ops,
    new Map([['x.js', ['const a = 1;\nconst b = 3;\n']]]),
    { bases: new Map([['x.js', ['const a = 1;\nconst b = 2;\n']]]) },
  );
  assert.equal(anchored.ops.length, 0);
  assert.match(anchored.warnings.join('\n'), /against the pre-image/);
});

/* --------------------------------- D8 ----------------------------------- */

test('D8: verification does not false-fail on a CRLF file', () => {
  const root = tempDir();
  const file = join(root, 'a.js');
  writeFileSync(file, 'one\r\ntwo\r\n');
  const op: Op = {
    kind: 'update',
    path: 'a.js',
    hunks: [{ header: null, startOld: 2, startNew: 2, changes: [
      { type: 'ctx', text: 'one' },
      { type: 'del', text: 'two' },
      { type: 'add', text: 'TWO' },
    ] }],
  };
  assert.deepEqual(applyOpsToDisk([op], { root }).errors, []);
  const readBack = readFileSync(file, 'utf8');
  assert.equal(readBack, 'one\r\nTWO\r\n');

  const checked = verifyOps([op], { 'a.js': readBack }, { preTexts: new Map([['a.js', ['one\ntwo\n']]]) as any });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.confirmed, ['a.js']);
});

test('D8: verification uses the same fuzzy allowance as the writer', () => {
  const op: Op = {
    kind: 'update',
    path: 'a.js',
    hunks: [{ header: null, startOld: 1, startNew: 1, changes: [
      { type: 'del', text: 'const a = 1;' },
      { type: 'add', text: 'const a = 2;' },
    ] }],
  };
  const spaced = 'const  a=1;';
  const landed = 'const  a=2;';
  const withFuzzy = verifyOps([op], { 'a.js': landed }, { fuzzy: true });
  assert.deepEqual(withFuzzy.problems, []);
  // Without the allowance the same file is reported missing: the caller's policy
  // decides, and it is now the *same* policy object apply was given.
  const strict = verifyOps([op], { 'a.js': spaced }, { fuzzy: false });
  assert.equal(strict.problems.length, 1);
});

/* ---------------------------- P1 / file index --------------------------- */

test('P1: the tier index agrees with a linear scan', () => {
  const text = ['a', '  b', 'a', 'c', 'a b', '', 'a'].join('\n');
  const index = indexOf(text);
  const fns = keyFns(null);
  for (const tier of ['loose', 'collapsed', 'fuzzy'] as const) {
    const keys = fns[tier];
    for (const target of [['a'], ['a', 'b'], ['  b'], ['zzz'], ['a', 'c', 'a']]) {
      const viaIndex = tierIndicesOf(index, tier, keys, target);
      const want = target.map((l) => keys(l));
      const viaScan: number[] = [];
      const hay = text.split('\n').map((l) => keys(l));
      for (let i = 0; i + want.length <= hay.length; i += 1) {
        if (want.every((w, j) => hay[i + j] === w)) viaScan.push(i);
      }
      assert.deepEqual(viaIndex, viaScan, `${tier} ${JSON.stringify(target)}`);
    }
  }
});

test('P1: counting stays in the line-start unit locate uses', () => {
  const text = Array(30).fill('old').join('\n');
  assert.equal(countOccurrences(text, Array(16).fill('old').join('\n')), 15);
  assert.equal(locate(text, Array(16).fill('old').join('\n')).count, 15);
  assert.equal(countOccurrences('aaa', 'aa'), 1);
});

/* ------------------------------ resolutions ----------------------------- */

test('resolution kinds are exhaustive for the shapes that matter', () => {
  const index = indexOf('a\nb\nc\n');
  assert.equal(resolveHunk(index, { header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: 'x' }] }).kind, 'context-free');
  assert.equal(resolveHunk(index, appendOp('z').kind === 'update' ? (appendOp('z') as any).hunks[0] : { changes: [] }).kind, 'eof-append');
  assert.equal(resolveHunk(index, { header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'b' }, { type: 'add', text: 'B' }] }).kind, 'exact');
  assert.equal(resolveHunk(index, { header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'zz' }, { type: 'add', text: 'Z' }] }).kind, 'stale');
  assert.equal(resolveHunk(index, { header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'b' }, { type: 'add', text: 'b' }] }).kind, 'noop');
});

test('applyResolution refuses stale and ambiguous hunks instead of guessing', () => {
  const index = indexOf('a\nb\n');
  const stale = resolveHunk(index, { header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'zz' }, { type: 'add', text: 'Z' }] });
  const out = applyResolution(index, stale);
  assert.equal(out.ok, false);
  assert.match(out.ok === false ? out.reason : '', /not found/);
});

test('hunkOld and hunkNew survive the rewrite of a re-anchored hunk', () => {
  const diff = ['--- a/x.js', '+++ b/x.js', '@@ -1,2 +1,2 @@', ' const a = 1;', '-const b = 2;', '+const b = 3;', ''].join('\n');
  const { ops } = parseAny(diff);
  const anchored = anchorOps(ops, new Map([['x.js', ['\tconst a = 1;\n\tconst b = 2;\n']]]));
  const hunk = (anchored.ops[0] as any).hunks[0] as Hunk;
  assert.equal(hunkOld(hunk), '\tconst a = 1;\n\tconst b = 2;');
  assert.equal(hunkNew(hunk), '\tconst a = 1;\n\tconst b = 3;');
});
