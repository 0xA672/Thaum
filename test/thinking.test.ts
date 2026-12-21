import test from 'node:test';
import assert from 'node:assert/strict';
import { buildThinking, thinkingSections } from '../src/thinking.js';
import { decide } from '../src/respond.js';
import type { Decision, DecisionMeta } from '../src/types.js';

const DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const editTool = {
  type: 'function',
  name: 'edit',
  parameters: {
    type: 'object',
    properties: { path: {}, oldString: {}, newString: {} },
    required: ['path', 'oldString', 'newString'],
  },
};

/** A decision carrying exactly the evidence a test wants to narrate. */
function decision(meta: Partial<DecisionMeta> = {}, over: Partial<Decision> = {}): Decision {
  return {
    mode: 'tools',
    text: '',
    toolCalls: [{ id: 'call-1', name: 'edit', args: { path: 'src/app.js' } }],
    meta: {
      model: 'symbolic-edit', source: 'messages', format: 'unified', intent: 'apply',
      ops: 1, warnings: [], inTokens: 120, outTokens: 30, variant: 'medium',
      ...meta,
    },
    ...over,
  } as Decision;
}

test('a plain text answer has no thinking block at any level', () => {
  const result = decide({ model: 'symbolic-edit', messages: [{ role: 'user', content: 'hello there' }] });
  assert.equal(buildThinking(result, { variant: 'low' }), null);
  assert.equal(buildThinking(result, { variant: 'medium' }), null);
  assert.equal(buildThinking(result, { variant: 'high' }), null);
});

test('a decision with nothing to report has no thinking block either', () => {
  const bare = decision({ ops: 0, receipts: undefined }, { mode: 'text', text: '', toolCalls: [] });
  assert.equal(buildThinking(bare, { variant: 'high' }), null);
});

test('medium narrates the work in plain language', () => {
  const result = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: [editTool],
  });

  const text = buildThinking(result, { variant: 'medium' });
  assert.ok(text, 'a diff that produces a tool call is worth narrating');
  assert.match(text!, /unified diff/);
  assert.match(text!, /1 hunk/);
  assert.match(text!, /tool call/);
  // Medium does not explain the dial; that is the high variant's job.
  assert.doesNotMatch(text!, /dial is/);
});

test('low speaks only when the engine had to decide something', () => {
  const clean = decision({ receipts: [{ tier: 'exact', path: 'src/app.js', pad: 0, unique: true }] });
  assert.equal(buildThinking(clean, { variant: 'low' }), null, 'a clean anchor is work, not a thought');

  const ambiguous = decision({
    format: 'ask',
    questions: [{ header: 'Which file?', question: 'Two files match', options: ['src/a.js', 'src/b.js'] }],
  });
  const text = buildThinking(ambiguous, { variant: 'low' });
  assert.ok(text, 'an ambiguity is exactly what low should explain');
  assert.match(text!, /ambiguous/i);
  assert.match(text!, /asking/i);

  const repaired = decision({ receipts: [{ tier: 'merge3', path: 'src/app.js', pad: 0, unique: true }] });
  const repairText = buildThinking(repaired, { variant: 'low' });
  assert.ok(repairText);
  assert.match(repairText!, /pre-image/);
});

test('high adds the dial and the budget, and says the most', () => {
  const withBudget = decision({
    variant: 'high',
    receipts: [{ tier: 'exact', path: 'src/app.js', pad: 0, drift: 1, unique: true }],
    context: {
      used: 12000, limit: 128000, remaining: 116000, percent: 9.4, output: 8192,
      model: 'symbolic-edit', source: 'user-config', accuracy: 'estimated',
      advertisedLimit: 120115099, configuredLimit: 128000,
    },
  });

  const medium = buildThinking(withBudget, { variant: 'medium' })!;
  const high = buildThinking(withBudget, { variant: 'high' })!;
  assert.ok(high.length > medium.length, 'high says more than medium');
  assert.match(high, /dial is high/);
  assert.match(high, /12,000 of 128,000 tokens/);
  assert.match(high, /configured window/, 'the budget names its authority');
  assert.match(high, /counted here/, 'and how the input was measured');
  assert.match(high, /None of this is a guess/);
});

test('the narration only claims what the decision records', () => {
  const refused = decision(
    { format: 'truncated-read', ops: 0 },
    {
      mode: 'text',
      text: 'the read result for src/app.js looks truncated; refusing to anchor against a partial file',
      toolCalls: [],
    },
  );
  const text = buildThinking(refused, { variant: 'medium' })!;
  assert.match(text, /stopped instead of guessing/);
  assert.match(text, /truncated/);
  assert.match(text, /Nothing is emitted/);

  // A hunk that was stale and could not be merged says so, without claiming a repair.
  const stale = decision({ receipts: [{ tier: 'stale', path: 'src/app.js', unique: false }] });
  const staleText = buildThinking(stale, { variant: 'medium' })!;
  assert.match(staleText, /stale/);
  assert.doesNotMatch(staleText, /merged cleanly/);
});

test('a verify turn closes the loop in the narration', () => {
  const confirmed = decision({ format: 'verified', strategy: 'verify-read', toolCalls: [] }, { mode: 'text' });
  const text = buildThinking(confirmed, { variant: 'medium' })!;
  assert.match(text, /read-back/);
  assert.match(text, /matches what I said/);
});

test('the off level emits no thinking block, even when it was a hard decision', () => {
  const repaired = decision({ receipts: [{ tier: 'merge3', path: 'src/app.js', pad: 0, unique: true }] });
  assert.equal(buildThinking(repaired, { variant: 'off' }), null);
  // An explicit opt-out works the same way, whatever the level says.
  assert.equal(buildThinking(repaired, { variant: 'high', thinking: false }), null);
});

test('the narration names the file it is about when there is one', () => {
  const one = decision({ receipts: [{ tier: 'exact', path: 'src/app.js', pad: 0, unique: true }] });
  const text = buildThinking(one, { variant: 'medium' })!;
  assert.match(text, /for src\/app\.js/);
  assert.match(text, /The harness runs them/, 'and says who performs the edit');
});

test('thinking exposes reasoning, numbered progress and API impact from recorded facts', () => {
  const result = decision({
    receipts: [{ tier: 'exact', path: 'src/app.js', pad: 0, unique: true }],
    strategy: 'edit',
    apiImpact: {
      changes: [{ kind: 'signature-changed', symbol: 'greet', file: 'src/util.ts', details: ['added parameter `excited`'], callSites: [] }],
      callSiteCount: 2,
    },
  });
  const sections = thinkingSections(result, { variant: 'medium' });
  const kinds = sections.map((s) => s.kind);
  assert.ok(kinds.includes('reasoning'), 'reasoning summary section exists');
  assert.ok(kinds.includes('progress'), 'observable progress section exists');
  assert.ok(kinds.includes('api-impact'), 'API impact section exists');
  const progress = sections.find((s) => s.kind === 'progress')!.text;
  assert.match(progress, /^Progress: \[1\/\d+\]/);
  assert.match(progress, /\[2\/\d+\]/);
  const text = buildThinking(result, { variant: 'medium' })!;
  assert.match(text, /I parsed 1 operation as unified/);
  assert.match(text, /Symbolic API-impact analysis found 1 changed declaration/);
  assert.match(text, /API impact: `greet` in `src\/util\.ts`/);
  assert.match(text, /call site/);
  const high = buildThinking(result, { variant: 'high' })!;
  assert.ok(high.length > text.length, 'high still says more than medium');
  assert.match(high, /dial is high/);
});
