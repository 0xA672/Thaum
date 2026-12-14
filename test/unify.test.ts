import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenizeLine, tokenKey, tokenMatches, findTokenMatches, renderWithIndent,
} from '../src/unify.js';
import { locate, anchorOps } from '../src/anchors.js';
import { parseAny, hunkOld, hunkNew } from '../src/diff-parser.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

test('tokenizeLine drops whitespace but keeps string literals whole', () => {
  assert.deepEqual(tokenizeLine('const  a = "x y";'), ['const', 'a', '=', '"x y"', ';']);
  assert.deepEqual(tokenizeLine('a===b'), ['a', '===', 'b']);
  assert.deepEqual(tokenizeLine('   '), []);
  assert.equal(tokenKey('a = 1'), tokenKey('a=1'));
});

test('tokenMatches ignores whitespace but not content', () => {
  assert.equal(tokenMatches(['const a=1;'], ['const   a = 1 ;']), true);
  assert.equal(tokenMatches(["x='a b';"], ["x='ab';"]), false);
  assert.equal(tokenMatches(['a', 'b'], ['a']), false);
});

test('findTokenMatches locates a reformatted block', () => {
  const lines = ['function f() {', '  const a=1;', '  return a;', '}'];
  assert.deepEqual(findTokenMatches(lines, ['function f(){', 'const a = 1;', 'return a;', '}']), [0]);
});

test('renderWithIndent transfers captured indentation', () => {
  assert.equal(renderWithIndent('    x', { diffIndent: '  ', indent: '\t' }), '\t  x');
});

test('locate prefers the unified tier over fuzzy', () => {
  assert.equal(locate('const a=1;\nconst b=2;', 'const a = 1;\nconst b = 2;').kind, 'unified');
});

const DIFF = [
  '--- a/x.js',
  '+++ b/x.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

test('anchorOps stamps exact hunks with an exact certificate', () => {
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', ['const a = 1;\nconst b = 2;']]]));
  const receipt = hunksOf(anchored.ops[0])[0].receipt;
  assert.equal(receipt!.tier, 'exact');
  assert.equal(receipt!.unique, true);
  assert.match(String(receipt!.anchorSha), /^[0-9a-f]{16}$/);
});

test('anchorOps re-anchors reformatted code and records the tier and pad', () => {
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', ['const a=1;\nconst b=2;']]]));
  const hunk = hunksOf(anchored.ops[0])[0];
  assert.equal(hunk.receipt!.tier, 'unified');
  assert.equal(hunk.receipt!.unique, true);
  assert.equal(hunk.receipt!.pad, 0);
  assert.equal(hunkOld(hunk), 'const a=1;\nconst b=2;');
  assert.equal(hunkNew(hunk), 'const a=1;\nconst b = 3;');
  assert.ok(anchored.warnings.some((w) => /token-level re-anchor/.test(w)));
});

test('a stale hunk carries a non-unique certificate', () => {
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', ['nothing like the diff']]]));
  assert.equal(hunksOf(anchored.ops[0])[0].receipt!.unique, false);
});
