import test from 'node:test';
import assert from 'node:assert/strict';
import { runRules, createSystem, formatDerivation } from '../src/rewrite.js';
import { normalizeText } from '../src/normalize.js';

test('rules run to a fixpoint in priority order', () => {
  const rules = [
    { name: 'lower', priority: 10, match: /x/, rewrite: () => 'X' },
    { name: 'higher', priority: 20, match: /x/, rewrite: () => 'Y' },
  ];
  const result = runRules(['x'], rules, { maxPasses: 4 });
  assert.deepEqual(result.lines, ['X']);
  assert.equal(result.steps[0].rule, 'lower');
});

test('a line rule can delete lines and undefined means keep', () => {
  const rules = [
    { name: 'drop', match: /^remove$/, rewrite: (): null => null },
    { name: 'keep', priority: 200, match: /.*/, rewrite: (): undefined => undefined },
  ];
  const result = runRules(['keep', 'remove', 'other'], rules, { maxPasses: 2 });
  assert.deepEqual(result.lines, ['keep', 'other']);
  assert.equal(result.changed, true);
});

test('a system reports a derivation', () => {
  const system = createSystem([
    { name: 'a', match: /one/, rewrite: () => 'two' },
    { name: 'b', match: /two/, rewrite: () => 'three' },
  ]);
  const run = system.run(['one']);
  assert.deepEqual(run.lines, ['three']);
  assert.match(formatDerivation(run.steps), /a x1/);
  assert.match(formatDerivation(run.steps), /b x1/);
  assert.equal(formatDerivation([]), 'normal form (no rule fired)');
});

test('normalization reports which rewrite rules fired', () => {
  const messy = '  > --- a/x.js   \n  > +++ b/x.js\n  > @@ -1 +1 @@\n  > -old  \n  > +new';
  const { stats, text } = normalizeText(messy);
  assert.match(text, /^--- a\/x\.js$/m);
  const names = stats.rewrites.map((r) => r.rule);
  assert.ok(names.includes('strip-quote-gutter'));
  assert.ok(names.includes('trim-body-whitespace'));
  assert.ok(names.includes('trim-structural-whitespace'));
});

test('custom rewrite rules from thaum.json run after the built-ins', () => {
  const diff = '--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-old\n+new';
  const result = normalizeText(diff, {
    rules: [{ name: 'house-style', match: '^-old$', replace: '-OLD' }],
  });
  assert.match(result.text, /-OLD/);
  assert.ok(result.stats.rewrites.some((r) => r.rule === 'house-style'));
});

test('an invalid custom rule is ignored, not thrown', () => {
  const result = normalizeText('a', { rules: [{ match: '(', replace: 'x' }] });
  assert.equal(result.text, 'a');
});

test('independent custom rules commute', () => {
  const one = normalizeText('foo bar', {
    rules: [
      { name: 'foo', priority: 210, match: 'foo', replace: 'X' },
      { name: 'bar', priority: 200, match: 'bar', replace: 'Y' },
    ],
  });
  const two = normalizeText('foo bar', {
    rules: [
      { name: 'foo', priority: 200, match: 'foo', replace: 'X' },
      { name: 'bar', priority: 210, match: 'bar', replace: 'Y' },
    ],
  });
  assert.equal(one.text, 'X Y');
  assert.equal(two.text, one.text);
});
