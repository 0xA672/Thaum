import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contextWindow, maxOutput, contextOf, contextHeaders, describeContext, describeBudget,
  contextBudget, limitObject, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT,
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
  const info = contextOf(12725, { contextWindow: 120115099 }, 'symbolic-edit');
  assert.equal(info.used, 12725);
  assert.equal(info.limit, 120115099);
  assert.equal(info.remaining, 120102374);
  assert.equal(info.percent, 0);
  assert.equal(info.output, DEFAULT_MAX_OUTPUT);
  assert.equal(info.model, 'symbolic-edit');
});

test('an over-budget transcript reports 100% and zero remaining, never negative', () => {
  const info = contextOf(120115099, { contextWindow: 120115099 });
  assert.equal(info.percent, 100);
  assert.equal(info.remaining, 0);
});

test('headers and the human line carry the same numbers', () => {
  const info = contextOf(12725, { contextWindow: 120115099 });
  const headers = contextHeaders(info);
  assert.equal(headers['X-Symbolic-Context-Used'], '12725');
  assert.equal(headers['X-Symbolic-Context-Limit'], '120115099');
  assert.equal(headers['X-Symbolic-Context-Percent'], '0');
  assert.equal(headers['X-Symbolic-Context-Remaining'], '120102374');
  assert.equal(describeContext(info), 'context 12,725 / 120,115,099 tokens (0%), 120,102,374 left');
});

test('the model list advertises a limit object a catalog can read', () => {
  assert.deepEqual(limitObject({}), { context: DEFAULT_CONTEXT_WINDOW, output: DEFAULT_MAX_OUTPUT });
  assert.deepEqual(limitObject({ contextWindow: 64000, maxOutput: 2048 }), { context: 64000, output: 2048 });
});

test('the budget records which authority produced the denominator', () => {
  // Nothing configured: a fallback, never reported as a user choice.
  assert.deepEqual(contextBudget({}), {
    advertised: null, configured: null, limit: DEFAULT_CONTEXT_WINDOW, source: 'fallback', accuracy: 'estimated',
  });
  // An explicit setting is an authority.
  assert.deepEqual(contextBudget({ contextWindow: 128000 }), {
    advertised: null, configured: 128000, limit: 128000, source: 'user-config', accuracy: 'estimated',
  });
  // The ambient config always carries the default; the flag says it was not chosen.
  assert.equal(contextBudget({ contextWindow: 120115099, contextWindowExplicit: false }).source, 'fallback');
  // A provider-advertised number is used when the user said nothing, and kept
  // separate from what a user would have configured.
  assert.deepEqual(contextBudget({ advertisedContext: 128000 }), {
    advertised: 128000, configured: null, limit: 128000, source: 'provider-metadata', accuracy: 'estimated',
  });
  // An explicit user setting overrides the provider, and the report still says
  // what the provider claimed.
  const both = contextBudget({ contextWindow: 64000, advertisedContext: 128000 });
  assert.equal(both.limit, 64000);
  assert.equal(both.source, 'user-config');
  assert.equal(both.advertised, 128000);
});

test('a supplied count is exact, a counted one is an estimate, and neither is silent', () => {
  assert.equal(contextOf(10, { contextAccuracy: 'exact' }).accuracy, 'exact');
  assert.equal(contextOf(10, {}).accuracy, 'estimated');
  assert.equal(contextOf(10, { contextAccuracy: 'unknown' }).accuracy, 'unknown');
  // Nonsense falls back to an estimate rather than to a false claim.
  assert.equal(contextOf(10, { contextAccuracy: 'certain' }).accuracy, 'estimated');
});

test('contextOf carries the provenance through to the report', () => {
  const info = contextOf(12725, { contextWindow: 128000, advertisedContext: 120115099, contextAccuracy: 'exact' });
  assert.equal(info.limit, 128000);
  assert.equal(info.source, 'user-config');
  assert.equal(info.accuracy, 'exact');
  assert.equal(info.advertisedLimit, 120115099);
  assert.equal(info.configuredLimit, 128000);
  const fallback = contextOf(0, {});
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.advertisedLimit, null);
  assert.equal(fallback.configuredLimit, null);
});

test('headers carry the provenance, and only advertise what was advertised', () => {
  const headers = contextHeaders(contextOf(12725, { contextWindow: 128000, contextAccuracy: 'exact' }));
  assert.equal(headers['X-Symbolic-Context-Source'], 'user-config');
  assert.equal(headers['X-Symbolic-Context-Accuracy'], 'exact');
  assert.equal(headers['X-Symbolic-Context-Advertised'], undefined);
  const advertised = contextHeaders(contextOf(10, { advertisedContext: 128000 }));
  assert.equal(advertised['X-Symbolic-Context-Advertised'], '128000');
  assert.equal(advertised['X-Symbolic-Context-Source'], 'provider-metadata');
});

test('the human provenance line names the authority and the measurement', () => {
  const configured = contextOf(12725, { contextWindow: 128000 });
  assert.equal(
    describeBudget(configured),
    'budget 128,000 set by config; input 12,725 counted by Thaum (estimate)',
  );
  const fallback = contextOf(0, { contextAccuracy: 'exact' });
  assert.equal(describeBudget(fallback), 'budget 120,115,099 default (nothing configured); input 0 reported by the provider');
  // A provider number that disagrees with the chosen limit is worth stating.
  const disagreeing = contextOf(1, { contextWindow: 64000, advertisedContext: 128000 });
  assert.match(describeBudget(disagreeing), /provider advertises 128,000/);
});
