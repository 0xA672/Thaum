import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../src/respond.js';
import { parseIntent, repeatStreak, repeatInputNote } from '../src/intents.js';
import { resetHistory } from '../src/history.js';
import { resetDialogue } from '../src/dialogue.js';

const CALC = '1+1=2';
const CALC_REPLY = '1 + 1 = 2 ✓ (claimed 2, matches)';
const NOTE_1 = 'Same input as the previous turn; same result.';
const NOTE_2 = 'Same input again; same result.';
const NOTE_3 = 'Same input and result; send a different request when you are ready.';

const calcTurn = (n: number) => ({ role: 'user', content: `${CALC}\n\n@${n}@` });
const assistantTurn = (content: string) => ({ role: 'assistant', content });

const req = (messages: any[], extra: Record<string, any> = {}) => ({
  model: 'symbolic-edit',
  messages,
  tools: [],
  ...extra,
});

test('repeatStreak counts identical prior user turns across assistant and tool messages', () => {
  assert.equal(repeatStreak([]), 0);
  assert.equal(repeatStreak([calcTurn(1)]), 0);
  assert.equal(repeatStreak([calcTurn(1), assistantTurn(CALC_REPLY), calcTurn(2)]), 1);
  assert.equal(repeatStreak([
    calcTurn(1),
    assistantTurn(CALC_REPLY),
    calcTurn(2),
    assistantTurn(CALC_REPLY),
    calcTurn(3),
  ]), 2);
  assert.equal(repeatStreak([
    calcTurn(1),
    assistantTurn(CALC_REPLY),
    { role: 'user', content: 'help\n\n@2@' },
    assistantTurn('help text'),
    { role: 'user', content: 'help\n\n@3@' },
  ]), 1);
  // Non-user turns between repeated user messages are ignored.
  assert.equal(repeatStreak([
    calcTurn(1),
    assistantTurn(CALC_REPLY),
    { role: 'tool', tool_call_id: 'x', content: 'tool output' },
    calcTurn(2),
  ]), 1);
  // A different earlier user turn resets the streak.
  assert.equal(repeatStreak([
    { role: 'user', content: 'help\n\n@1@' },
    assistantTurn('help text'),
    calcTurn(2),
    assistantTurn(CALC_REPLY),
    calcTurn(3),
  ]), 1);
  assert.equal(repeatStreak([
    { role: 'user', content: 'help\n\n@1@' },
    assistantTurn('help text'),
    calcTurn(2),
  ]), 0);
});

test('repeatInputNote is neutral, capped, and empty for non-repeats', () => {
  assert.equal(repeatInputNote(undefined), '');
  assert.equal(repeatInputNote(0), '');
  assert.equal(repeatInputNote(-1), '');
  assert.equal(repeatInputNote(Number.NaN), '');
  assert.equal(repeatInputNote(1), NOTE_1);
  assert.equal(repeatInputNote(2), NOTE_2);
  assert.equal(repeatInputNote(3), NOTE_3);
  assert.equal(repeatInputNote(99), NOTE_3);
  assert.doesNotMatch(NOTE_3, /mental|health|diagnos|therapy|issue|problem/i);
});

test('parseIntent appends the repeat note to side-effect-free answers only', () => {
  const first = parseIntent(calcTurn(1).content);
  assert.equal(first.reply, CALC_REPLY);

  const second = parseIntent(calcTurn(2).content, { repeatStreak: 1 });
  assert.equal(second.reply, `${CALC_REPLY}\n\n${NOTE_1}`);

  const third = parseIntent(calcTurn(3).content, { repeatStreak: 2 });
  assert.equal(third.reply, `${CALC_REPLY}\n\n${NOTE_2}`);

  const fourth = parseIntent(calcTurn(4).content, { repeatStreak: 3 });
  assert.equal(fourth.reply, `${CALC_REPLY}\n\n${NOTE_3}`);

  const help = parseIntent('help\n\n@4@', { repeatStreak: 2 });
  assert.match(help.reply!, /create file/);
  assert.ok(help.reply!.endsWith(`\n\n${NOTE_2}`));

  for (const input of ['undo', 'compact memory']) {
    const result = parseIntent(input, { repeatStreak: 3 });
    assert.doesNotMatch(result.reply || '', /Same input/);
  }
  const run = parseIntent('run npm test', { repeatStreak: 3 });
  assert.equal(run.intent, 'run-command');
  assert.equal(run.reply, null);
  assert.ok(run.directTool);
  const replace = parseIntent('replace "a" with "b" in src/x.ts', { repeatStreak: 3 });
  assert.equal(replace.intent, 'replace-text');
  assert.equal(replace.reply, null);
  assert.ok(replace.ops.length > 0);
});

test('parseIntent does not add the repeat note to a greeting (it has its own ladder)', () => {
  const result = parseIntent('hi\n\n@2@', { repeatStreak: 2, greetingStreak: 0 });
  assert.equal(result.intent, 'ping');
  assert.doesNotMatch(result.reply!, /Same input/);
});

test('decide adds the neutral note on repeated calc turns and caps it', () => {
  resetDialogue();
  resetHistory();
  const second = decide(req([calcTurn(1), assistantTurn(CALC_REPLY), calcTurn(2)]), { sessionId: 'repeat-calc' });
  assert.equal(second.mode, 'text');
  assert.equal(second.meta.intent, 'calc');
  assert.equal(second.text, `${CALC_REPLY}\n\n${NOTE_1}`);

  const third = decide(req([
    calcTurn(1), assistantTurn(CALC_REPLY),
    calcTurn(2), assistantTurn(second.text),
    calcTurn(3),
  ]), { sessionId: 'repeat-calc' });
  assert.equal(third.text, `${CALC_REPLY}\n\n${NOTE_2}`);

  const fourth = decide(req([
    calcTurn(1), assistantTurn(CALC_REPLY),
    calcTurn(2), assistantTurn(second.text),
    calcTurn(3), assistantTurn(third.text),
    calcTurn(4),
  ]), { sessionId: 'repeat-calc' });
  assert.equal(fourth.text, `${CALC_REPLY}\n\n${NOTE_3}`);

  const fifth = decide(req([
    calcTurn(1), assistantTurn(CALC_REPLY),
    calcTurn(2), assistantTurn(second.text),
    calcTurn(3), assistantTurn(third.text),
    calcTurn(4), assistantTurn(fourth.text),
    calcTurn(5),
  ]), { sessionId: 'repeat-calc' });
  assert.equal(fifth.text, `${CALC_REPLY}\n\n${NOTE_3}`);
  resetDialogue();
});

test('decide resets the note after different input and leaves undo untouched', () => {
  resetDialogue();
  resetHistory();
  const different = decide(req([
    calcTurn(1), assistantTurn(CALC_REPLY),
    calcTurn(2), assistantTurn(`${CALC_REPLY}\n\n${NOTE_1}`),
    { role: 'user', content: 'help\n\n@3@' },
  ]), { sessionId: 'repeat-reset' });
  assert.match(different.text, /create file/);
  assert.doesNotMatch(different.text, /Same input/);

  const undo1 = decide(req([{ role: 'user', content: 'undo\n\n@1@' }]), { sessionId: 'repeat-undo' });
  const undo2 = decide(req([
    { role: 'user', content: 'undo\n\n@1@' },
    { role: 'assistant', content: undo1.text },
    { role: 'user', content: 'undo\n\n@2@' },
  ]), { sessionId: 'repeat-undo' });
  assert.doesNotMatch(undo1.text, /Same input/);
  assert.doesNotMatch(undo2.text, /Same input/);
  resetDialogue();
});

test('decide tool_choice:none path carries the repeat note too', () => {
  resetDialogue();
  const result = decide(req([
    { role: 'user', content: 'help\n\n@1@' },
    assistantTurn('help text'),
    { role: 'user', content: 'help\n\n@2@' },
  ], { tool_choice: 'none' }), { sessionId: 'repeat-emit' });
  assert.equal(result.mode, 'text');
  assert.equal(result.meta.intent, 'help');
  assert.match(result.text, /create file/);
  assert.ok(result.text.endsWith(`\n\n${NOTE_1}`));
  resetDialogue();
});
