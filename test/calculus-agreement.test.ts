// The calculus must agree with the executor (D9), must not claim a reduction it
// cannot mean (D10), and must check every hunk it reasons about (D21).

import test from 'node:test';
import assert from 'node:assert/strict';

import { applicable, compose, commutes } from '../src/calculus.js';
import type { CalculusState } from '../src/calculus.js';
import { applyOpsToText } from '../src/anchors.js';
import type { Hunk, Op } from '../src/types.js';

const update = (path: string, oldLines: string[], newLines: string[], startOld: number | null = null): Op => ({
  kind: 'update',
  path,
  hunks: [{
    header: null,
    startOld,
    startNew: startOld,
    changes: [
      ...oldLines.map((text) => ({ type: 'del' as const, text })),
      ...newLines.map((text) => ({ type: 'add' as const, text })),
    ],
  }],
});

const stateOf = (files: Record<string, string | null>): CalculusState => ({ files });

test('D9: applicability agrees with the applier on every hunk shape', () => {
  const cases: Array<{ name: string; op: Op; file: string }> = [
    { name: 'unique anchor', op: update('a.js', ['three'], ['THREE'], 3), file: 'one\ntwo\nthree\nfour\n' },
    { name: 'anchor that needs context', op: update('a.js', ['x'], ['X'], null), file: 'a\nx\nb\nx\nc\n' },
    { name: 'absent anchor', op: update('a.js', ['nope'], ['Y'], 2), file: 'a\nb\n' },
    {
      name: 'end-of-file append',
      op: { kind: 'update', path: 'a.js', hunks: [{ header: null, startOld: null, startNew: null, atEof: true, changes: [{ type: 'add', text: 'tail' }] }] },
      file: 'a\nb\n',
    },
    {
      name: 'insert without an anchor',
      op: { kind: 'update', path: 'a.js', hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: 'x' }] }] },
      file: 'a\nb\n',
    },
  ];

  for (const c of cases) {
    const claim = applicable(c.op, stateOf({ 'a.js': c.file }));
    const applied = applyOpsToText(c.file, [c.op]);
    const engineSaysYes = applied.ok;
    // `unknown` is always allowed (the calculus may decline to prove), but it
    // must never claim proven for a hunk the engine refuses, nor contradict one
    // the engine applies.
    if (claim.status === 'proven') {
      assert.equal(engineSaysYes, true, `${c.name}: plan proved a hunk the engine refuses (${applied.ok ? '' : applied.reason})`);
    }
    if (claim.status === 'contradicted') {
      assert.equal(engineSaysYes, false, `${c.name}: plan contradicted a hunk the engine applies`);
    }
  }
});

test('D9: a replace-all hunk is applicable even when the anchor repeats', () => {
  const op: Op = { ...update('a.js', ['x'], ['X']), replaceAll: true };
  const file = 'x\nx\nx\n';
  assert.equal(applicable(op, stateOf({ 'a.js': file })).status, 'proven');
  const applied = applyOpsToText(file, [op]);
  assert.equal(applied.text, 'X\nX\nX\n');
});

test('D10: compose refuses a replace chain built from insert-only hunks', () => {
  const insert = (text: string): Op => ({
    kind: 'update',
    path: 'f.txt',
    hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'add', text }] }],
  });
  const result = compose(insert('B'), insert('C'), stateOf({ 'f.txt': 'ab' }));
  assert.notEqual(result.status, 'reduced', 'an insert-only pair is not a reduction');
  assert.notEqual(result.claim.status, 'proven');
});

test('D10: compose still reduces a genuine anchored A->B->C chain', () => {
  const a = update('f.txt', ['alpha'], ['beta'], 1);
  const b = update('f.txt', ['beta'], ['gamma'], 1);
  const result = compose(a, b, stateOf({ 'f.txt': 'alpha\n' }));
  assert.equal(result.status, 'reduced');
  assert.equal(result.claim.status, 'proven');
  const reducedText = applyOpsToText('alpha\n', result.ops);
  const sequential = applyOpsToText(applyOpsToText('alpha\n', [a]).text, [b]);
  assert.equal(reducedText.text, sequential.text, 'the reduction preserves meaning');
});

test('D21: commutes locates every active hunk, not just the last', () => {
  const file = 'one\ntwo\nthree\nfour\nfive\n';
  // Two hunks on one side; the *second* one collides with the other op's hunk.
  const twoHunks: Op = {
    kind: 'update',
    path: 'a.js',
    hunks: [
      { header: null, startOld: 1, startNew: 1, changes: [{ type: 'del', text: 'one' }, { type: 'add', text: 'ONE' }] },
      { header: null, startOld: 4, startNew: 4, changes: [{ type: 'del', text: 'four' }, { type: 'add', text: 'FOUR' }] },
    ],
  };
  const other: Op = update('a.js', ['four'], ['4'], 4);
  const claim = commutes(twoHunks, other, stateOf({ 'a.js': file }));
  assert.notEqual(claim.status, 'proven', 'the second hunk touches the same region');

  // Disjoint in both hunks: proven.
  const otherFar: Op = update('a.js', ['five'], ['5'], 5);
  assert.equal(commutes(twoHunks, otherFar, stateOf({ 'a.js': file })).status, 'proven');
});

test('D21: a hunk without a line prior still blocks the claim', () => {
  const noPrior: Op = update('a.js', ['one'], ['ONE'], null);
  const other: Op = update('a.js', ['five'], ['5'], 5);
  assert.equal(commutes(noPrior, other, stateOf({ 'a.js': 'one\ntwo\nthree\nfour\nfive\n' })).status, 'unknown');
});

test('an insert-only hunk has no fixed span to commute', () => {
  const insertion: Hunk = { header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: 'x' }] };
  const op: Op = { kind: 'update', path: 'a.js', hunks: [insertion] };
  const other: Op = update('a.js', ['b'], ['B'], 2);
  assert.equal(commutes(op, other, stateOf({ 'a.js': 'a\nb\n' })).status, 'unknown');
});
