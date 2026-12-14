import test from 'node:test';
import assert from 'node:assert/strict';
import { merge3, changesBetween, matchLines } from '../src/merge3.js';

test('changes between two texts are minimal and line aligned', () => {
  assert.deepEqual(changesBetween('a\nb\nc', 'a\nq\nc'), [
    { type: 'ctx', text: 'a' },
    { type: 'del', text: 'b' },
    { type: 'add', text: 'q' },
    { type: 'ctx', text: 'c' },
  ]);
  const m = matchLines(['x', 'y', 'z'], ['x', 'q', 'z']);
  assert.equal(m.get(0), 0);
  assert.equal(m.get(2), 2);
  assert.equal(m.has(1), false);
});

test('a clean merge keeps both sides of an edit that does not overlap', () => {
  const base = 'a\nb\nc\nd\n';
  const ours = 'A\nb\nc\nd\n';      // current file: line 1 changed underneath
  const theirs = 'a\nb\nC\nd\n';    // the patch: line 3 changed
  const merged = merge3(base, ours, theirs);
  assert.equal(merged.ok, true);
  assert.equal(merged.conflicts, 0);
  assert.equal(merged.text, 'A\nb\nC\nd\n');
});

test('an insertion before a stable line is not dropped', () => {
  const merged = merge3('a\nb\nc', 'a\nnew\nb\nc', 'a\nb\nC');
  assert.equal(merged.ok, true);
  assert.equal(merged.text, 'a\nnew\nb\nC');
});

test('the same line changed on both sides conflicts instead of guessing', () => {
  const merged = merge3('a\nb\nc', 'a\nX\nc', 'a\nY\nc');
  assert.equal(merged.ok, false);
  assert.equal(merged.conflicts, 1);
  assert.match(merged.text, /<<<<<<< current\nX\n=======\nY\n>>>>>>> patch/);
});

test('a one-sided change is taken as-is from whichever side moved', () => {
  const oursChanged = merge3('a\nb\n', 'a\nb\nc\n', 'a\nb\n');
  assert.equal(oursChanged.ok, true);
  assert.equal(oursChanged.text, 'a\nb\nc\n');

  const theirsChanged = merge3('a\nb\n', 'a\nb\n', 'a\nB\n');
  assert.equal(theirsChanged.ok, true);
  assert.equal(theirsChanged.text, 'a\nB\n');
});
