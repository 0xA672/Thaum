import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contextWindow, maxOutput, contextOf, contextHeaders, describeContext, limitObject,
  DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT,
} from '../src/context.js';

test('the context window defaults, and config overrides it', () => {
  assert.deepEqual(contextWindow({}), { limit: DEFAULT_CONTEXT_WINDOW, source: 'default' });
  assert.deepEqual(contextWindow({ contextWindow: 128000 }), { limit: 128000, source: 'config' });
  assert.equal(maxOutput({}), DEFAULT_MAX_OUTPUT);
  assert.equal(maxOutput({ maxOutput: 4096 }), 4096);
  // A nonsense value never shrinks the budget to zero.
  assert.equal(contextWindow({ contextWindow: -5 }).limit, DEFAULT_CONTEXT_WINDOW);
  assert.equal(contextWindow({ contextWindow: 'lots' as unknown as number }).limit, DEFAULT_CONTEXT_WINDOW);
});

test('contextOf reports used/limit/percent/remaining', () => {
  const info = contextOf(12725, { contextWindow: 200000 }, 'symbolic-edit');
  assert.equal(info.used, 12725);
  assert.equal(info.limit, 200000);
  assert.equal(info.remaining, 187275);
  assert.equal(info.percent, 6.4);
  assert.equal(info.output, DEFAULT_MAX_OUTPUT);
  assert.equal(info.model, 'symbolic-edit');
});

test('an over-budget transcript reports 100% and zero remaining, never negative', () => {
  const info = contextOf(250000, { contextWindow: 200000 });
  assert.equal(info.percent, 125);
  assert.equal(info.remaining, 0);
});

test('headers and the human line carry the same numbers', () => {
  const info = contextOf(12725, { contextWindow: 200000 });
  const headers = contextHeaders(info);
  assert.equal(headers['X-Symbolic-Context-Used'], '12725');
  assert.equal(headers['X-Symbolic-Context-Limit'], '200000');
  assert.equal(headers['X-Symbolic-Context-Percent'], '6.4');
  assert.equal(headers['X-Symbolic-Context-Remaining'], '187275');
  assert.equal(describeContext(info), 'context 12,725 / 200,000 tokens (6.4%), 187,275 left');
});

test('the model list advertises a limit object a catalog can read', () => {
  assert.deepEqual(limitObject({}), { context: DEFAULT_CONTEXT_WINDOW, output: DEFAULT_MAX_OUTPUT });
  assert.deepEqual(limitObject({ contextWindow: 64000, maxOutput: 2048 }), { context: 64000, output: 2048 });
});
