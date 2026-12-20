// Requests beyond the symbolic engine recommend switching via `/model` to a
// connectionist model instead of just refusing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent, looksBeyondEngine, beyondEngineReply, MODEL_SWITCH_HINT } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

const run = (s: string) => parseIntent(normalizeText(s));

test('explanation questions mention /model and stay honest', () => {
  const r = run('explain how this parser works');
  assert.equal(r.intent, 'question');
  assert.match(r.reply!, /not a reasoning model/);
  assert.match(r.reply!, /\/model/);
  assert.match(r.reply!, /connectionist model/);
  assert.equal(r.ops.length, 0);
});

test('prose and generation tasks get an out-of-scope reply with /model', () => {
  for (const input of [
    'write a poem about cats',
    'summarize this article for me',
    'translate this paragraph to French',
    'brainstorm names for a startup',
    '翻译这句话',
    '帮我总结一下这篇文档',
  ]) {
    const r = run(input);
    assert.equal(r.intent, 'out-of-scope', input);
    assert.match(r.reply!, /\/model/, input);
    assert.match(r.reply!, /connectionist model/, input);
    assert.match(r.reply!, /beyond this symbolic engine/, input);
    assert.equal(r.ops.length, 0, input);
  }
});

test('general knowledge questions are routed with /model', () => {
  const r = run('what does this function do?');
  assert.equal(r.intent, 'question');
  assert.match(r.reply!, /\/model/);
});

test('capabilities and direct helpers advertise the model switch', () => {
  assert.equal(looksBeyondEngine('write a poem about cats'), true);
  assert.equal(looksBeyondEngine('replace "a" with "b"'), false);
  assert.equal(looksBeyondEngine('run npm test'), false);
  assert.match(MODEL_SWITCH_HINT, /\/model/);
  assert.match(beyondEngineReply(), /\/model/);
  const caps = run('what can you do?');
  assert.equal(caps.intent, 'capabilities');
  assert.match(caps.reply!, /\/model/);
});

test('symbolic commands are not captured by the beyond-engine reply', () => {
  assert.equal(run('write file src/x.js with content: hi').intent, 'create-file');
  assert.equal(run('replace "a" with "b" in src/x.ts').intent, 'replace-text');
  assert.equal(run('help').intent, 'help');
  assert.equal(run('what is 2 + 2?').intent, 'calc');
  assert.equal(run('what language is src/app.ts?').intent, 'language');
});
