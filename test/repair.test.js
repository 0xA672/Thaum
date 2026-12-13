import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, classifyFailure } from '../src/respond.js';
import {
  clearHistory, rememberApplied, confirmAllPending, recallApplied,
} from '../src/history.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyOpsToDisk } from '../src/apply.js';

const fn = (name, props, required = []) => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, {}])), required } },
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

const cfg = { prefer: 'auto', defaultPath: '', keepTrailingWs: false };
const req = (messages, extra = {}) => ({ model: 'symbolic-edit', messages, tools: TOOLS, ...extra });

const assistantCall = (call, name) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: call.id, type: 'function', function: { name, arguments: JSON.stringify(call.args) } }],
});

test('classifyFailure separates repairable failures from permission problems', () => {
  assert.equal(classifyFailure('Error: oldString not found in file'), 'not_found');
  assert.equal(classifyFailure('string to replace not unique'), 'not_found');
  assert.equal(classifyFailure('oldString matches multiple regions'), 'ambiguous');
  assert.equal(classifyFailure('permission denied'), 'permission');
  assert.equal(classifyFailure('ENOENT: no such file'), 'missing_file');
  assert.equal(classifyFailure('something odd'), 'unknown');
});

test('failed edit -> repair read -> rebuilt edit -> terminate', async () => {
  const turn1 = await decide(req([{ role: 'user', content: DIFF }]), cfg);
  assert.equal(turn1.mode, 'tools');
  assert.equal(turn1.toolCalls[0].name, 'edit');
  const edit = turn1.toolCalls[0];
  const editMessage = assistantCall(edit, 'edit');

  const messages2 = [
    { role: 'user', content: DIFF },
    editMessage,
    { role: 'tool', tool_call_id: edit.id, content: 'Error: oldString not found in file' },
  ];
  const turn2 = await decide(req(messages2), cfg);
  assert.equal(turn2.mode, 'tools');
  assert.equal(turn2.toolCalls[0].name, 'read');
  assert.match(turn2.toolCalls[0].id, /^sym_repair_read_/);

  const read = turn2.toolCalls[0];
  const messages3 = [
    ...messages2,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: '1: \tconst a = 1;\n2: \tconst b = 2;' },
  ];
  const turn3 = await decide(req(messages3), cfg);
  assert.equal(turn3.mode, 'tools');
  assert.equal(turn3.toolCalls[0].name, 'edit');
  assert.match(turn3.toolCalls[0].id, /^sym_repair_/);
  assert.equal(turn3.toolCalls[0].args.oldString, '\tconst a = 1;\n\tconst b = 2;');
  assert.equal(turn3.toolCalls[0].args.newString, '\tconst a = 1;\n\tconst b = 3;');

  const fix = turn3.toolCalls[0];
  const messages4 = [
    ...messages3,
    assistantCall(fix, 'edit'),
    { role: 'tool', tool_call_id: fix.id, content: 'File edited successfully.' },
  ];
  const turn4 = await decide(req(messages4), cfg);
  assert.equal(turn4.mode, 'text');
  assert.match(turn4.text, /Applied 1 change/);
  assert.doesNotMatch(turn4.text, /reported an error/);
});

test('a permission failure is not "repaired", it is reported', async () => {
  const edit = { id: 'call_perm', name: 'edit', args: { path: 'src/app.js', oldString: 'x', newString: 'y' } };
  const messages = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'Error: permission denied' },
  ];
  const result = await decide(req(messages), cfg);
  assert.equal(result.mode, 'text');
  assert.match(result.text, /permission/);
});

test('a read result that merely mentions "error" does not count as a failure', async () => {
  const read = { id: 'call_read', name: 'read', args: { path: 'logs/app.log' } };
  const messages = [
    { role: 'user', content: 'read the log' },
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: 'error: boom\nstack trace follows' },
  ];
  const result = await decide(req(messages), cfg);
  assert.equal(result.mode, 'text');
  assert.doesNotMatch(result.text, /reported/i);
});

test('structured is_error marks a mutating result as failed', async () => {
  const edit = { id: 'call_s', name: 'edit', args: { path: 'src/app.js', oldString: 'x', newString: 'y' } };
  const messages = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'all good really', is_error: true },
  ];
  const result = await decide(req(messages), cfg);
  assert.match(result.text, /reported/);
});

test('verify reads the touched files and then confirms the change', async () => {
  const verifyCfg = { ...cfg, verify: true };
  const turn1 = await decide(req([{ role: 'user', content: DIFF }]), verifyCfg);
  const edit = turn1.toolCalls[0];

  const messages2 = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'File edited successfully.' },
  ];
  const turn2 = await decide(req(messages2), verifyCfg);
  assert.equal(turn2.mode, 'tools');
  assert.equal(turn2.toolCalls[0].name, 'read');
  assert.match(turn2.toolCalls[0].id, /^sym_verify_read_/);

  const read = turn2.toolCalls[0];
  const messages3 = [
    ...messages2,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: '1: const a = 1;\n2: const b = 3;' },
  ];
  const turn3 = await decide(req(messages3), verifyCfg);
  assert.equal(turn3.mode, 'text');
  assert.match(turn3.text, /Verified 1 change/);
});

test('a failed verification emits a corrective edit', async () => {
  const verifyCfg = { ...cfg, verify: true };
  const turn1 = await decide(req([{ role: 'user', content: DIFF }]), verifyCfg);
  const edit = turn1.toolCalls[0];
  const messages2 = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'File edited successfully.' },
  ];
  const turn2 = await decide(req(messages2), verifyCfg);
  const read = turn2.toolCalls[0];
  const messages3 = [
    ...messages2,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: '1: const a = 1;\n2: const b = 2;' },
  ];
  const turn3 = await decide(req(messages3), verifyCfg);
  assert.equal(turn3.mode, 'tools');
  assert.match(turn3.toolCalls[0].id, /^sym_fix/);
});

test('a truncated read-back is refused, never reported as verified', async () => {
  const verifyCfg = { ...cfg, verify: true };
  const edit = (await decide(req([{ role: 'user', content: DIFF }]), verifyCfg)).toolCalls[0];
  const messages2 = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'File edited successfully.' },
  ];
  const read = (await decide(req(messages2), verifyCfg)).toolCalls[0];
  const messages3 = [
    ...messages2,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: '1: const a = 1;\n... [truncated]' },
  ];
  const turn3 = await decide(req(messages3), verifyCfg);
  assert.equal(turn3.mode, 'text');
  assert.equal(turn3.meta.format, 'truncated-read');
  assert.match(turn3.text, /truncated/);
  assert.match(turn3.text, /offset\/limit/);
  assert.doesNotMatch(turn3.text, /Verified/);
});

test('a read-back that merely mentions a truncation marker still verifies', async () => {
  // The bug: markers matched anywhere, so any file containing them — this
  // repo's own src/anchors.js — could never be confirmed or anchored.
  const verifyCfg = { ...cfg, verify: true };
  const edit = (await decide(req([{ role: 'user', content: DIFF }]), verifyCfg)).toolCalls[0];
  const messages2 = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'File edited successfully.' },
  ];
  const read = (await decide(req(messages2), verifyCfg)).toolCalls[0];
  const readBack = [
    '1: const a = 1;',
    '2: const b = 3;',
    '3: // (3 more lines) ... [truncated] <truncated> [...]',
    '4: const c = 4;',
  ].join('\n');
  const messages3 = [
    ...messages2,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: readBack },
  ];
  const turn3 = await decide(req(messages3), verifyCfg);
  assert.equal(turn3.mode, 'text');
  assert.match(turn3.text, /Verified 1 change/);
});

test('an acknowledgement recalls the diff from an earlier turn', async () => {
  const messages = [
    { role: 'user', content: DIFF },
    { role: 'assistant', content: 'Applied to src/app.js.' },
    { role: 'user', content: 'apply' },
  ];
  const result = await decide(req(messages), cfg);
  assert.equal(result.mode, 'tools');
  assert.equal(result.meta.source, 'user-recall');
  assert.equal(result.toolCalls[0].args.path, 'src/app.js');
});

test('an acknowledgement recalls a fenced diff from an assistant message', async () => {
  const messages = [
    { role: 'user', content: 'what would you change?' },
    { role: 'assistant', content: `Here:\n\`\`\`diff\n${DIFF}\n\`\`\`` },
    { role: 'user', content: 'go ahead' },
  ];
  const result = await decide(req(messages), cfg);
  assert.equal(result.mode, 'tools');
  assert.equal(result.meta.source, 'assistant');
  assert.equal(result.toolCalls[0].name, 'edit');
});

test('a fresh diff after older tool results is still applied', async () => {
  const stale = { id: 'call_old', name: 'edit', args: { path: 'src/old.js', oldString: 'x', newString: 'y' } };
  const messages = [
    { role: 'user', content: 'change src/old.js' },
    assistantCall(stale, 'edit'),
    { role: 'tool', tool_call_id: stale.id, content: 'File edited successfully.' },
    { role: 'user', content: DIFF },
  ];
  const result = await decide(req(messages), cfg);
  assert.equal(result.mode, 'tools');
  assert.equal(result.toolCalls[0].args.path, 'src/app.js');
});

test('undo emits the inverse of the last confirmed patch', async () => {
  clearHistory();
  const first = await decide(req([{ role: 'user', content: DIFF }]), cfg);
  assert.equal(first.mode, 'tools');
  const edit = first.toolCalls[0];
  const confirmed = await decide(req([
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'File edited successfully.' },
  ]), cfg);
  assert.equal(confirmed.mode, 'text');

  const undo = await decide(req([{ role: 'user', content: 'undo' }]), cfg);
  assert.equal(undo.mode, 'tools');
  assert.match(undo.toolCalls[0].id, /^sym_undo_/);
  assert.equal(undo.toolCalls[0].args.oldString, 'const a = 1;\nconst b = 3;');
  assert.equal(undo.toolCalls[0].args.newString, 'const a = 1;\nconst b = 2;');
});

test('undo refuses when the patch was only planned, never confirmed', async () => {
  clearHistory();
  await decide(req([{ role: 'user', content: DIFF }]), cfg);
  const undo = await decide(req([{ role: 'user', content: 'undo' }]), cfg);
  assert.equal(undo.mode, 'text');
  assert.match(undo.text, /No confirmed patch/);
});

test('confirmation is scoped to the paths that actually changed', () => {
  clearHistory();
  rememberApplied('patch-a', [{ kind: 'update', path: 'a.js', hunks: [] }]);
  rememberApplied('patch-b', [{ kind: 'update', path: 'b.js', hunks: [] }]);
  confirmAllPending(new Set(['a.js']));
  assert.equal(recallApplied('patch-a').status, 'confirmed');
  // The unrelated patch never landed, so undo must not treat it as a target.
  assert.equal(recallApplied('patch-b').status, 'planned');
  clearHistory();
});

test('parallel_tool_calls:false emits one call per turn', async () => {
  const twoFiles = [
    '--- a/a.js', '+++ b/a.js', '@@ -1 +1 @@', '-a1', '+a2',
    '--- a/b.js', '+++ b/b.js', '@@ -1 +1 @@', '-b1', '+b2',
  ].join('\n');
  const turn1 = await decide(req([{ role: 'user', content: twoFiles }], { parallel_tool_calls: false }), cfg);
  assert.equal(turn1.mode, 'tools');
  assert.equal(turn1.toolCalls.length, 1);
  assert.equal(turn1.toolCalls[0].args.path, 'a.js');

  const messages = [
    { role: 'user', content: twoFiles },
    assistantCall(turn1.toolCalls[0], 'edit'),
    { role: 'tool', tool_call_id: turn1.toolCalls[0].id, content: 'File edited successfully.' },
  ];
  const turn2 = await decide(req(messages, { parallel_tool_calls: false }), cfg);
  assert.equal(turn2.mode, 'tools');
  assert.equal(turn2.toolCalls[0].args.path, 'b.js');
});

test('a stale paste is repaired from the journal pre-image end to end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-repair-'));
  writeFileSync(join(dir, 'app.js'), 'line1\nline2\nline3\nline4\n');
  // Our earlier write produced the current file; its pre-image is what the paste
  // was written against, so the journal already holds the three-way base.
  applyOpsToDisk(
    [{ kind: 'write', path: 'app.js', content: 'LINE1\nline2\nline3\nline4\n' }],
    { root: dir },
  );

  const stale = [
    '--- a/app.js', '+++ b/app.js', '@@ -1,4 +1,4 @@',
    ' line1', ' line2', '-line3', '+LINE3', ' line4',
  ].join('\n');
  const read = { id: 'call_read_app', name: 'read', args: { path: 'app.js' } };
  const messages = [
    { role: 'user', content: 'look at app.js' },
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: 'LINE1\nline2\nline3\nline4\n' },
    { role: 'user', content: stale },
  ];

  const result = await decide(req(messages), { ...cfg, root: dir });
  assert.equal(result.mode, 'tools');
  assert.equal(result.toolCalls[0].name, 'edit');
  assert.equal(result.toolCalls[0].args.oldString, 'LINE1\nline2\nline3\nline4\n');
  assert.equal(result.toolCalls[0].args.newString, 'LINE1\nline2\nLINE3\nline4\n');
  assert.ok(result.meta.warnings.some((w) => /repaired by a three-way merge/.test(w)));
});
