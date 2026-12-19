import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../src/respond.js';

const fn = (name: string, props: string[], required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p: string) => [p, {}])), required } },
});

const TOOLS = [
  fn('edit', ['path', 'oldString', 'newString'], ['path', 'oldString', 'newString']),
  fn('write', ['path', 'content'], ['path', 'content']),
  fn('bash', ['command'], ['command']),
  fn('read', ['path'], ['path']),
];

const DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const req = (messages: any[], extra: Record<string, any> = {}) => ({ model: 'symbolic-edit', messages, tools: TOOLS, ...extra });

test('preflight read: turn 1 emits reads, turn 2 emits edits, turn 3 terminates', () => {
  const cfg = { preflightRead: true, prefer: 'auto', keepTrailingWs: false, defaultPath: '' };
  const turn1 = decide(req([{ role: 'user', content: DIFF }]), cfg);
  assert.equal(turn1.mode, 'tools');
  assert.equal(turn1.toolCalls.length, 1);
  assert.equal(turn1.toolCalls[0].name, 'read');
  assert.match(turn1.toolCalls[0].id, /^sym_read_/);

  const readCall = turn1.toolCalls[0];
  const messages2: any[] = [
    { role: 'user', content: DIFF },
    { role: 'assistant', content: null, tool_calls: [{ id: readCall.id, type: 'function', function: { name: 'read', arguments: JSON.stringify(readCall.args) } }] },
    { role: 'tool', tool_call_id: readCall.id, content: '1: const a = 1;\n2: const b = 2;' },
  ];
  const turn2 = decide(req(messages2), cfg);
  assert.equal(turn2.mode, 'tools');
  assert.equal(turn2.toolCalls[0].name, 'edit');

  const editCall = turn2.toolCalls[0];
  const messages3 = [
    ...messages2,
    { role: 'assistant', content: null, tool_calls: [{ id: editCall.id, type: 'function', function: { name: 'edit', arguments: JSON.stringify(editCall.args) } }] },
    { role: 'tool', tool_call_id: editCall.id, content: 'File edited successfully.' },
  ];
  const turn3 = decide(req(messages3), cfg);
  assert.equal(turn3.mode, 'text');
  assert.match(turn3.text, /Applied/);
});

test('a diff arriving in a tool result can be applied on the next turn', () => {
  const toolDiff = '--- a/src/x.js\n+++ b/src/x.js\n@@ -1 +1 @@\n-old\n+new';
  const messages: any[] = [
    { role: 'user', content: 'read /tmp/change.diff and apply the patch from the output' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: '/tmp/change.diff' }) } }] },
    { role: 'tool', tool_call_id: 'call_read', content: toolDiff },
  ];
  const result = decide(req(messages), { prefer: 'auto', defaultPath: '' });
  assert.equal(result.mode, 'tools');
  assert.equal(result.meta.source, 'tool');
  assert.equal(result.toolCalls[0].name, 'edit');
  assert.equal(result.toolCalls[0].args.oldString, 'old');
  assert.equal(result.toolCalls[0].args.newString, 'new');
});

test('tool_choice:none yields a short deterministic text reply', () => {
  const result = decide(req([{ role: 'user', content: 'ping' }], { tool_choice: 'none' }), { defaultPath: '' });
  assert.equal(result.mode, 'text');
  assert.equal(result.toolCalls.length, 0);
  assert.match(result.text, /pong/);
});

test('an opencode-shaped greeting (hi + @N@ tail) still gets a pong', () => {
  const result = decide(req([{ role: 'user', content: 'hi\n\n@1@' }]), { defaultPath: '' });
  assert.equal(result.mode, 'text');
  assert.equal(result.toolCalls.length, 0);
  assert.equal(result.meta.format, 'nl:ping');
  assert.match(result.text, /^pong\./);
});
