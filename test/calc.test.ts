// Bounded deterministic arithmetic (src/calc.ts), wired through parseIntent.
//
// Trigger model: only a *full-string* arithmetic expression or `calc <expr>`
// evaluates. Diff/patch and command inputs are detected first and never trigger.
// Evaluation is exact BigInt rationals — no floats, no eval().

import test from 'node:test';
import assert from 'node:assert/strict';
import { calcExpression, evaluateArithmeticExpr } from '../src/calc.js';
import { parseIntent, HELP } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

const calc = (s: string): string => {
  const r = parseIntent(normalizeText(s));
  assert.equal(r.ops.length, 0, 'calc must not emit file ops');
  return String(r.reply ?? '');
};

/* ----------------------------- trigger gate ----------------------------- */

test('calc: full-string expression triggers', () => {
  assert.equal(calc('2 + 2'), '2 + 2 = 4');
  assert.equal(calc('calc 2 + 2'), '2 + 2 = 4');
  assert.equal(calc('CALC 2+2'), '2 + 2 = 4');
});

test('calc: strips the opencode @N@ tail from expressions', () => {
  assert.deepEqual(calcExpression('2 + 2\n\n@1@'), {
    expr: '2 + 2',
    rhs: null,
    terminator: null,
    equation: false,
  });
  assert.equal(calc('2 + 2\n\n@1@'), '2 + 2 = 4');
  assert.equal(calc('2 + 2?\n\n@2@'), '2 + 2 = 4');
});

test('calc: operator normalisation × ÷ −', () => {
  assert.equal(calc('2 × 3'), '2 * 3 = 6');
  assert.equal(calc('8 ÷ 4'), '8 / 4 = 2');
  assert.equal(calc('5 − 2'), '5 - 2 = 3');
});

test('calc: trailing = / =? / 等于几 / 等于多少 are stripped', () => {
  assert.equal(calc('1+1='), '1 + 1 = 2');
  assert.deepEqual(calcExpression('1+1='), {
    expr: '1+1',
    rhs: null,
    terminator: '=',
    equation: false,
  });
  assert.equal(calc('1+1=?'), '1 + 1 = 2');
  assert.equal(calc('2+2=?'), '2 + 2 = 4');
  assert.equal(calc('3*3 等于几'), '3 * 3 = 9');
  assert.equal(calc('4/2 等于多少'), '4 / 2 = 2');
});

test('calc: precedence and associativity', () => {
  assert.equal(calc('2 + 3 * 4'), '2 + 3 * 4 = 14');
  assert.equal(calc('2 * 3 * 4'), '2 * 3 * 4 = 24');
  assert.equal(calc('2 + 3 + 4'), '2 + 3 + 4 = 9');
  assert.equal(calc('2 * 3 + 4'), '2 * 3 + 4 = 10');
  // Left-associative subtraction / division.
  assert.equal(calc('10 - 2 - 3'), '10 - 2 - 3 = 5');
  assert.equal(calc('100 / 10 / 2'), '100 / 10 / 2 = 5');
  assert.equal(calc('7 - 2 - 2'), '7 - 2 - 2 = 3');
});

test('calc: parentheses override precedence', () => {
  assert.equal(calc('2 + 3 * (4 - 1)'), '2 + 3 * (4 - 1) = 11');
  assert.equal(calc('(2 + 3) * 4'), '(2 + 3) * 4 = 20');
  assert.equal(calc('((1 + 1)) * 2'), '((1 + 1)) * 2 = 4');
  assert.equal(calc('10 - (2 - 5)'), '10 - (2 - 5) = 13');
});

test('calc: unary + and -', () => {
  assert.equal(calc('-5 + 3'), '-5 + 3 = -2');
  assert.equal(calc('+7'), '+7 = 7');
  assert.equal(calc('--3'), '--3 = 3');
  assert.equal(calc('- -3'), '--3 = 3');
  assert.equal(calc('-(-3)'), '-(-3) = 3');
  assert.equal(calc('-2 + -3'), '-2 + -3 = -5');
  assert.equal(calc('2 * -3'), '2 * -3 = -6');
  assert.equal(calc('-(2 + 3)'), '-(2 + 3) = -5');
  assert.equal(calc('-(-(-1))'), '-(-(-1)) = -1');
});

test('calc: exact decimals', () => {
  assert.equal(calc('0.1 + 0.2'), '0.1 + 0.2 = 3/10 (0.3)');
  assert.equal(calc('1.5 * 2'), '1.5 * 2 = 3');
  assert.equal(calc('2.5 * 2.5'), '2.5 * 2.5 = 25/4 (6.25)');
  assert.equal(calc('.5 + .5'), '0.5 + 0.5 = 1');
  assert.equal(calc('5. / 2.'), '5 / 2 = 5/2 (2.5)');
});

test('calc: fractions reduce, exact decimal shown when terminating', () => {
  assert.equal(calc('10 / 4'), '10 / 4 = 5/2 (2.5)');
  assert.equal(calc('1 / 3'), '1 / 3 = 1/3'); // repeating: no decimal
  assert.equal(calc('1 / 6'), '1 / 6 = 1/6');
  assert.equal(calc('3 / 4'), '3 / 4 = 3/4 (0.75)');
  assert.equal(calc('4 / 2'), '4 / 2 = 2');
});

test('calc: division by zero is a deterministic undefined error', () => {
  const d = calc('1 / 0');
  assert.match(d, /division by zero/);
  const d2 = calc('1 / (2 - 2)');
  assert.match(d2, /division by zero/);
  const d3 = calc('0 / 0');
  assert.match(d3, /division by zero/);
  // The intent marks the error distinctly.
  const r = parseIntent(normalizeText('1 / 0'));
  assert.equal(r.intent, 'calc-error');
});

/* --------------------------- malformed / limits ------------------------- */

test('calc: malformed input fails closed', () => {
  const bad = [
    '2 +',        // dangling operator
    '2 **',       // dangling exponent operator
    '2 ^',        // dangling power
    '(2 + 3',     // unbalanced
    '2 + 3)',     // extra close
    '2 @ 3',      // unknown char
    '',           // empty
    '()',         // empty parens
  ];
  for (const b of bad) {
    const expr = calcExpression(b);
    const r = expr === null
      ? { ok: false as const, text: '' }
      : evaluateArithmeticExpr(expr);
    assert.ok(!r.ok, `expected failure for ${JSON.stringify(b)}`);
  }
});

test('calc: limits are enforced', () => {
  // Depth limit: more than 100 nested parens.
  const deep = '('.repeat(150) + '1' + ')'.repeat(150) + ' + 2';
  const de = calcExpression(deep);
  assert.ok(de !== null && de !== undefined, 'charset passes');
  const dr = evaluateArithmeticExpr(de!);
  assert.equal(dr.ok, false, 'depth exceeded');
  if (!dr.ok) assert.equal(dr.reason, 'limit');

  // Operator-count limit (kept under the 4096-char input cap).
  const many = Array.from({ length: 2001 }, () => '1+').join('') + '1';
  const me = calcExpression(many);
  assert.ok(me !== null);
  const mr = evaluateArithmeticExpr(me!);
  assert.equal(mr.ok, false, 'too many operators');
  if (!mr.ok) assert.equal(mr.reason, 'limit');

  // Input-length limit.
  const longExpr = '1 + '.repeat(5000) + '1';
  assert.equal(calcExpression(longExpr), null, 'over the input length cap is not triggered');
});

/* --------------------------- non-triggering ----------------------------- */

test('calc: date-like input does not trigger', () => {
  assert.equal(calcExpression('2024-01-15'), null);
  assert.equal(calcExpression('2024/01/15'), null);
  assert.equal(calcExpression('15-01-2024'), null);
  assert.equal(calcExpression('01/15/2024'), null);
  assert.equal(calcExpression('2024-01-15 10:00'), null);
  // But a genuine 4-digit-first arithmetic that is not a date pattern still works.
  assert.equal(calc('2024 + 1'), '2024 + 1 = 2025');
  // A short "1-2-3" is not date-like and evaluates.
  assert.equal(calc('1 - 2 - 3'), '1 - 2 - 3 = -4');
});

test('calc: command, diff and prose inputs do not trigger', () => {
  assert.equal(calcExpression('read src/a.js'), null);
  assert.equal(calcExpression('run npm test'), null);
  assert.equal(calcExpression('git status'), null);
  assert.equal(calcExpression('help'), null);
  assert.equal(calcExpression('1 + 1 is the answer'), null);
  assert.equal(calcExpression('--- a/x.js\n+++ b/x.js'), null);
  assert.equal(calcExpression('*** Begin Patch'), null);
  // A lone number with no operator does not trigger.
  assert.equal(calcExpression('42'), null);
  assert.equal(calcExpression('3.14'), null);
});

test('calc: commands still win over arithmetic when prefixed', () => {
  // `run` command detection happens before calc, so `run 2+2` is a shell cmd.
  const r = parseIntent(normalizeText('run 2+2'));
  assert.notEqual(r.intent, 'calc');
});

test('calc: natural-language wrappers are understood', () => {
  assert.equal(calc('what is 2 + 2?'), '2 + 2 = 4');
  assert.equal(calc("what's 3 * 4"), '3 * 4 = 12');
  assert.equal(calc('calculate (10 + 2) / 3'), '(10 + 2) / 3 = 4');
  assert.equal(calc('how much is 1 / 3'), '1 / 3 = 1/3');
  assert.equal(calc('please compute 7 - 2'), '7 - 2 = 5');
  assert.equal(calc('计算 6 * 7'), '6 * 7 = 42');
});

test('calc: percentages are exact', () => {
  assert.equal(calc("what's 15% of 200?"), '15% * 200 = 30');
  assert.equal(calc('15 percent of 200'), '15% * 200 = 30');
  assert.equal(calc('200 * 15%'), '200 * 15% = 30');
  assert.equal(calc('200的15%'), '200 * 15% = 30');
});

test('calc: integer powers are exact and bounded', () => {
  assert.equal(calc('2 ^ 10'), '2 ^ 10 = 1024');
  assert.equal(calc('2 ** 3'), '2 ^ 3 = 8');
  assert.equal(calc('2^3^2'), '2 ^ 3 ^ 2 = 512');
  assert.equal(calc('-2^2'), '-2 ^ 2 = -4');
  assert.equal(calc('2^-2'), '2 ^ -2 = 1/4 (0.25)');
  const nonInt = evaluateArithmeticExpr(calcExpression('2^0.5')!);
  assert.equal(nonInt.ok, false);
  if (!nonInt.ok) assert.equal(nonInt.reason, 'unsupported');
});

/* ------------------------------ help text ------------------------------ */

test('calc: help and self-description mention deterministic arithmetic', () => {
  assert.match(HELP, /Arithmetic/);
  assert.match(HELP, /calc/);
  const r = parseIntent(normalizeText('help'));
  assert.match(r.reply!, /Arithmetic/);
});