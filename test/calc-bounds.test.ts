// Exact arithmetic: the equation forms of every operator the bare form accepts,
// and a hard bound on the size of a result.

import test from 'node:test';
import assert from 'node:assert/strict';

import { calcExpression, evaluateArithmeticExpr } from '../src/calc.js';
import { compactionPromptKind } from '../src/compaction.js';

const evaluate = (input: string) => {
  const shape = calcExpression(input);
  assert.ok(shape, `${input} did not parse as arithmetic`);
  return evaluateArithmeticExpr(shape!);
};

test('D17: exponent and percent equations parse like their bare forms', () => {
  for (const bare of ['2^3', '50%']) {
    assert.ok(calcExpression(bare), `${bare} should parse`);
  }
  const power = calcExpression('2^3 = 8');
  assert.ok(power, '2^3 = 8 should be an equation, not generic help');
  assert.equal(power!.rhs, '8');
  assert.equal(power!.expr, '2^3');
  assert.equal(evaluate('2^3 = 8').ok, true);

  const percent = calcExpression('50% = 0.5');
  assert.ok(percent);
  assert.equal(evaluate('50% = 0.5').ok, true);

  const wrong = evaluate('2^3 = 9');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, 'equation');
});

test('D18: a power tower is refused quickly instead of built', () => {
  const shape = calcExpression('(9^999)^999');
  assert.ok(shape);
  const started = Date.now();
  const result = evaluateArithmeticExpr(shape!);
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'limit');
  assert.ok(elapsed < 100, `bounded evaluation took ${elapsed}ms`);
});

test('D18: ordinary exact arithmetic is unaffected', () => {
  assert.equal(evaluate('2^10').text.includes('1,024') || evaluate('2^10').text.includes('1024'), true);
  assert.equal(evaluate('9^999').ok, true, 'a large-but-bounded power still evaluates');
  assert.equal(evaluate('1/3 + 1/6').ok, true);
});

test('D18: the budget is a limit, never a wrong answer', () => {
  const result = evaluate('2^100000');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'limit');
});

test('a calc shape does not hijack a compaction prompt', () => {
  assert.equal(compactionPromptKind('2 + 2 ='), null);
});
