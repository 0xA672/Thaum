import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVariant, variantOf, gatesFor, atLeast, baseModelId } from '../src/variant.js';

test('variant spellings normalise to the three levels', () => {
  assert.equal(normalizeVariant('high'), 'high');
  assert.equal(normalizeVariant('MAX'), 'high');
  assert.equal(normalizeVariant('deep'), 'high');
  assert.equal(normalizeVariant('low'), 'low');
  assert.equal(normalizeVariant('fast'), 'low');
  assert.equal(normalizeVariant('med'), 'medium');
  assert.equal(normalizeVariant('default'), 'medium');
  assert.equal(normalizeVariant(''), null);
  assert.equal(normalizeVariant(undefined), null);
});

test('an unknown variant ranks high, never low', () => {
  // Losing capability because a harness named its level "turbo" would be a bug.
  assert.equal(normalizeVariant('turbo'), 'high');
  assert.equal(atLeast(normalizeVariant('turbo')!, 'high'), true);
});

test("pi's thinking levels all resolve, and off is not a spelling of low", () => {
  assert.equal(normalizeVariant('off'), 'off');
  assert.equal(normalizeVariant('minimal'), 'low');
  assert.equal(normalizeVariant('xhigh'), 'high');
  assert.equal(normalizeVariant('max'), 'high');
  // off keeps every pass low keeps; what it drops is the thinking block.
  assert.deepEqual(gatesFor('off'), gatesFor('low'));
  assert.equal(atLeast('off', 'low'), false);
});

test('the shapes pi lowers an effort into are all understood', () => {
  // OpenRouter: reasoning.effort
  assert.equal(variantOf({ body: { reasoning: { effort: 'high' } } }), 'high');
  assert.equal(variantOf({ body: { reasoning: 'low' } }), 'low');
  assert.equal(variantOf({ body: { reasoning: { enabled: false } } }), 'off');
  // DeepSeek / z.ai: thinking.type
  assert.equal(variantOf({ body: { thinking: { type: 'disabled' } } }), 'off');
  assert.equal(variantOf({ body: { thinking: { type: 'off' } } }), 'off');
  // "enabled" states that thinking is on, not at which level: the default decides.
  assert.equal(variantOf({ body: { thinking: { type: 'enabled' } }, configured: 'high' }), 'high');
  // Qwen, in both its plain and chat-template forms
  assert.equal(variantOf({ body: { enable_thinking: false } }), 'off');
  assert.equal(variantOf({ body: { chat_template_kwargs: { enable_thinking: false } } }), 'off');
  assert.equal(variantOf({ body: { chat_template_args: { enable_thinking: false } } }), 'off');
  // An explicit level outranks a lower-priority off-flag.
  assert.equal(variantOf({ body: { variant: 'high', reasoning: { enabled: false } } }), 'high');
  assert.equal(variantOf({ body: { reasoning: { effort: 'minimal' } } }), 'low');
});

test('the model suffix wins over header, body, effort and config', () => {
  const all = {
    model: 'symbolic/symbolic-edit#low',
    headers: { 'x-symbolic-variant': 'high' },
    body: { variant: 'high', reasoning_effort: 'high' },
    configured: 'high',
  };
  assert.equal(variantOf(all), 'low');
});

test('resolution falls back header -> body -> reasoning_effort -> config', () => {
  assert.equal(variantOf({ headers: { 'x-symbolic-variant': 'high' }, body: { variant: 'low' } }), 'high');
  assert.equal(variantOf({ body: { variant: 'low' }, configured: 'high' }), 'low');
  assert.equal(variantOf({ body: { reasoning_effort: 'low' } }), 'low');
  assert.equal(variantOf({ configured: 'low' }), 'low');
  assert.equal(variantOf({}), 'medium');
});

test('a low variant keeps every capability and drops only the costly passes', () => {
  const low = gatesFor('low');
  const high = gatesFor('high');
  // Nothing correct is switched off at low.
  assert.equal(low.repoSearch, true);
  assert.equal(low.memory, true);
  // The three extras are high-only / medium+.
  assert.equal(low.bareReadings, false);
  assert.equal(low.verify, false);
  assert.equal(low.compaction, false);
  assert.equal(high.bareReadings, true);
  assert.equal(high.verify, true);
  assert.equal(high.compaction, true);
  // Everything low has, high has too.
  for (const key of Object.keys(low)) {
    if ((low as unknown as Record<string, unknown>)[key]) assert.equal((high as unknown as Record<string, unknown>)[key], true, `high must keep ${key}`);
  }
});

test('medium adds the verify turn but not the speculative passes', () => {
  const medium = gatesFor('medium');
  assert.equal(medium.verify, true);
  assert.equal(medium.bareReadings, false);
  assert.equal(medium.compaction, false);
});

test('atLeast ranks levels, and baseModelId strips the variant suffix', () => {
  assert.equal(atLeast('high', 'low'), true);
  assert.equal(atLeast('low', 'high'), false);
  assert.equal(atLeast('medium', 'medium'), true);
  assert.equal(baseModelId('symbolic/symbolic-edit#high'), 'symbolic/symbolic-edit');
  assert.equal(baseModelId('symbolic-edit'), 'symbolic-edit');
  assert.equal(baseModelId('#high'), '#high');
});
