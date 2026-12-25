import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readVerdict, mutationKind, shellEdit, changeIdentity, classifyFailure,
} from '../src/verdict.js';
import { decide } from '../src/respond.js';
import {
  rememberApplied, confirmLanded, recordLandings, landingFor, clearHistory, lastConfirmed,
} from '../src/history.js';
import { resetMemory, remember, rejectedPaths } from '../src/memory.js';
import { reset, recordVerdicts, readMetrics, flush } from '../src/metrics.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hunk, Op } from '../src/types.js';

/** A hunk that replaces one line with another. */
const hunk = (oldLine: string, newLine: string, at: number): Hunk => ({
  changes: [
    { type: 'del', text: oldLine },
    { type: 'add', text: newLine },
  ],
  header: null,
  startOld: at,
  startNew: at,
});

const fn = (name: string, props: string[], required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: {
    name,
    parameters: { type: 'object', properties: Object.fromEntries(props.map((p: string) => [p, {}])), required },
  },
});

const TOOLS = [
  fn('edit', ['path', 'oldString', 'newString'], ['path', 'oldString', 'newString']),
  fn('write', ['path', 'content'], ['path', 'content']),
  fn('bash', ['command'], ['command']),
  fn('read', ['path'], ['path']),
  fn('grep', ['pattern'], ['pattern']),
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
const req = (messages: any[], extra: Record<string, any> = {}) => ({
  model: 'symbolic-edit', messages, tools: TOOLS, ...extra,
});

const assistantCall = (call: { id: string; args: unknown }, name: string): Record<string, any> => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: call.id, type: 'function', function: { name, arguments: JSON.stringify(call.args) } }],
});

test('a structured flag decides the verdict, whatever the text says', () => {
  const failed = readVerdict({ content: 'all good really', is_error: true }, 'edit', 'c1', 'edit');
  assert.equal(failed.verdict, 'failed');
  assert.equal(failed.source, 'flag');
  // The text travelled with the flag but reads like content, not a reason, so
  // it must not be reported as the harness's explanation.
  assert.equal(failed.message, undefined);

  const ok = readVerdict({ content: 'boom', is_error: false }, 'edit', 'c2', 'edit');
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.source, 'flag');
});

test('a flagged failure keeps the harness\'s own words when it gave a reason', () => {
  const v = readVerdict({ content: 'Error: oldString not found in file', is_error: true }, 'edit', 'c1', 'edit');
  assert.equal(v.verdict, 'failed');
  assert.equal(v.message, 'Error: oldString not found in file');
  assert.equal(v.reason, 'not_found');
});

test('a failed edit is read from its own output', () => {
  const v = readVerdict({ content: 'Error: string to replace not found in file' }, 'edit', 'c1', 'edit');
  assert.equal(v.verdict, 'failed');
  assert.equal(v.source, 'text');
  assert.equal(v.reason, 'not_found');
});

test('a successful edit is read from its own output', () => {
  const v = readVerdict({ content: 'File edited successfully.' }, 'edit', 'c1', 'edit');
  assert.equal(v.verdict, 'ok');
  assert.equal(v.source, 'text');
});

test('edit success covers succeeded, diff output and structured content shapes', () => {
  for (const content of [
    'Edit succeeded.',
    'The edit succeeded',
    'File modified successfully.',
    '--- a/src/hir/query/mod.rs\n+++ b/src/hir/query/mod.rs\n@@ -3,7 +3,7 @@\n-let x = 1;\n+let x = 2;',
    [{ type: 'text', text: 'File edited successfully.' }],
    { type: 'text', text: 'Edit succeeded.' },
  ]) {
    const v = readVerdict({ content }, 'edit', 'c1', 'edit');
    assert.equal(v.verdict, 'ok', JSON.stringify(content));
  }
  // A failure status still wins even when a diff body travels with it.
  const failed = readVerdict({ content: 'Error: could not apply edit\n--- a/x\n+++ b/x\n@@ -1 +1 @@' }, 'edit', 'c1', 'edit');
  assert.equal(failed.verdict, 'failed');
});

test('a succeeded edit tool result reports applied changes, not a no-op', () => {
  for (const result of [
    'Edit succeeded.',
    'The edit succeeded',
    '--- a/src/app.js\n+++ b/src/app.js\n@@ -1,2 +1,2 @@\n-const b = 2;\n+const b = 3;',
    [{ type: 'text', text: 'Edit succeeded.' }],
  ]) {
    const edit = { id: 'call_ok', name: 'edit', args: { path: 'src/app.js', oldString: 'x', newString: 'y' } };
    const decided = decide(req([
      { role: 'user', content: DIFF },
      assistantCall(edit, 'edit'),
      { role: 'tool', tool_call_id: edit.id, content: result },
    ]), cfg);
    assert.equal(decided.mode, 'text', JSON.stringify(result));
    assert.match(decided.text, /Applied 1 change to src\/app\.js/);
    assert.doesNotMatch(decided.text, /No changes were applied/);
  }
});

test('silence is not a verdict', () => {
  const v = readVerdict({ content: '' }, 'edit', 'c1', 'edit');
  assert.equal(v.verdict, 'unknown');
  assert.equal(v.source, 'silent');
});

test('a read that merely mentions an error is not a failed call', () => {
  const v = readVerdict({ content: 'error: boom\nstack trace follows' }, 'read', 'c1', 'read');
  assert.equal(v.verdict, 'unknown');
});

test('a bash command that prints the word error is not a failed call', () => {
  const v = readVerdict({ content: 'error: no matches found' }, 'bash', 'c1', 'bash');
  assert.equal(v.verdict, 'unknown');
});

test('only real edits count as mutations', () => {
  assert.equal(mutationKind('edit', { path: 'a.js' }), 'edit');
  assert.equal(mutationKind('write', { path: 'a.js' }), 'write');
  assert.equal(mutationKind('patch', { patchText: '' }), 'patch');
  assert.equal(mutationKind('read', { path: 'a.js' }), null);
  assert.equal(mutationKind('grep', { pattern: 'x' }), null);
  assert.equal(mutationKind('bash', { command: 'npm test' }), null);
});

test('the engine\'s own shell edit fallback counts as an edit', () => {
  const payload = Buffer.from(JSON.stringify({ op: 'replace', p: 'src/app.js', old: 'a', new: 'b' })).toString('base64');
  const command = `node -e "..." '${payload}'`;
  assert.equal(mutationKind('bash', { command }), 'edit');
  assert.equal(shellEdit(command)?.path, 'src/app.js');
  assert.equal(shellEdit('npm test'), null);
});

test('a change is identified by what it writes, not by where it sits', () => {
  // Re-anchoring changes the indentation of the same change, so the identity
  // must not depend on it — otherwise a repair would look like a new change.
  const plain: Op = {
    kind: 'update',
    path: 'src/app.js',
    hunks: [hunk('const a = 1;', 'const a = 2;', 1)],
  };
  const indented: Op = {
    kind: 'update',
    path: 'src/app.js',
    hunks: [{
      changes: [{ type: 'del', text: '\tconst a = 1;' }, { type: 'add', text: '\tconst a = 2;' }],
      header: null,
      startOld: 1,
      startNew: 1,
    }],
  };
  assert.equal(changeIdentity(plain), changeIdentity(indented));
  // A different change is a different identity.
  const other: Op = {
    kind: 'update',
    path: 'src/app.js',
    hunks: [hunk('const a = 1;', 'const a = 3;', 1)],
  };
  assert.notEqual(changeIdentity(plain), changeIdentity(other));
});

test('the landing table says which change each call carries', () => {
  clearHistory();
  const ops: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [hunk('a', 'b', 1), hunk('c', 'd', 5)],
  }];
  rememberApplied('payload', ops);
  // Two calls, each carrying one hunk.
  const first: Op = { kind: 'update', path: 'src/app.js', hunks: [hunk('a', 'b', 1)] };
  const second: Op = { kind: 'update', path: 'src/app.js', hunks: [hunk('c', 'd', 5)] };
  recordLandings('payload', [
    { id: 'call_1', ops: [first] },
    { id: 'call_2', ops: [second] },
  ]);
  const one = landingFor('payload', 'call_1');
  assert.equal(one?.length, 1);
  assert.equal(one?.[0].kind === 'update' ? one[0].hunks.length : -1, 1);
  const two = landingFor('payload', 'call_2');
  assert.equal(two?.length, 1);
  // A call the plan never emitted has no landing.
  assert.equal(landingFor('payload', 'call_3'), null);
});

test('a failed edit is not counted as a change, and says why', () => {
  const edit = { id: 'call_x', name: 'edit', args: { path: 'src/app.js', oldString: 'x', newString: 'y' } };
  const messages = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'Error: permission denied' },
  ];
  const result = decide(req(messages), cfg);
  assert.equal(result.mode, 'text');
  assert.match(result.text, /Nothing was applied/);
  // The harness's own words are quoted, not paraphrased.
  assert.match(result.text, /permission denied/);
});

test('a rejection the repair flow can act on leads to a read, not a report', () => {
  const edit = { id: 'call_y', name: 'edit', args: { path: 'src/app.js', oldString: 'x', newString: 'y' } };
  const messages = [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content: 'Error: oldString not found in file' },
  ];
  const result = decide(req(messages), cfg);
  assert.equal(result.mode, 'tools');
  assert.equal(result.toolCalls[0].name, 'read');
  assert.equal(result.toolCalls[0].args.path, 'src/app.js');
});

test('a bash command that fails is not reported as a failed edit', () => {
  const bash = { id: 'call_b', name: 'bash', args: { command: 'npm test' } };
  const messages = [
    { role: 'user', content: 'run the tests' },
    assistantCall(bash, 'bash'),
    { role: 'tool', tool_call_id: bash.id, content: 'error: 3 tests failed' },
  ];
  const result = decide(req(messages), cfg);
  assert.doesNotMatch(result.text, /reported an error|Nothing was applied/);
});

test('a half-failed patch confirms only the hunks that landed', () => {
  clearHistory();
  const ops: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [hunk('a', 'b', 1), hunk('c', 'd', 5)],
  }];
  rememberApplied('patch text', ops);
  const landed: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [ops[0].kind === 'update' ? ops[0].hunks[0] : hunk('a', 'b', 1)],
  }];
  confirmLanded('patch text', landed);
  const last = lastConfirmed();
  assert.ok(last);
  assert.equal(last?.landed?.length, 1);
  assert.equal(last?.landed?.[0].kind === 'update' ? last.landed[0].hunks.length : -1, 1);
});

test('undo reverses only the hunks that landed', () => {
  clearHistory();
  const ops: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [hunk('a', 'b', 1), hunk('c', 'd', 5)],
  }];
  rememberApplied('patch text', ops);
  const landed: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [ops[0].kind === 'update' ? ops[0].hunks[1] : hunk('c', 'd', 5)],
  }];
  confirmLanded('patch text', landed);
  const last = lastConfirmed();
  assert.equal(last?.landed?.length, 1);
  // The landed change is the second hunk, so the reversed change is the second
  // hunk too — the first one never happened and must not be undone.
  assert.equal(last?.landed?.[0].kind === 'update' ? last.landed[0].hunks.length : -1, 1);
  assert.equal(last?.landed?.[0].kind === 'update' ? last.landed[0].hunks[0].changes[0].text : '', 'c');
});

test('a repaired edit is still reversible after the plan was re-issued', () => {
  // The repair turn re-plans a narrowed list against the real file, so the
  // change it emits is re-anchored and its text differs from the original.
  // Undo must still reverse it, which is why the landing is recorded by the
  // plan rather than recovered from the call's text.
  clearHistory();
  const original: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [hunk('const a = 1;', 'const a = 2;', 1)],
  }];
  rememberApplied('payload', original);
  const repaired: Op[] = [{
    kind: 'update',
    path: 'src/app.js',
    hunks: [{
      changes: [{ type: 'del', text: '\tconst a = 1;' }, { type: 'add', text: '\tconst a = 2;' }],
      header: null,
      startOld: 1,
      startNew: 1,
    }],
  }];
  recordLandings('payload', [{ id: 'sym_repair_1', ops: repaired }]);
  confirmLanded('payload', repaired);
  const last = lastConfirmed();
  assert.equal(last?.landed?.length, 1);
  // It is the same change as the original, despite the re-anchoring.
  assert.equal(changeIdentity(last!.landed![0]), changeIdentity(original[0]));
});

test('every verdict is counted once in the ledger, however often it is quoted', () => {
  reset();
  const dir = mkdtempSync(join(tmpdir(), 'thaum-verdict-'));
  const verdicts = [
    { id: 'call_a', verdict: 'failed', reason: 'not_found', kind: 'edit' },
    { id: 'call_b', verdict: 'ok', kind: 'edit' },
  ];
  recordVerdicts(verdicts);
  recordVerdicts(verdicts);
  flush(dir);
  const rows = readMetrics(dir);
  const verdictRows = rows.filter((r) => r.name === 'tool_verdict');
  assert.equal(verdictRows.length, 2);
  assert.equal(verdictRows[0].tags.verdict, 'failed');
  assert.equal(verdictRows[0].tags.reason, 'not_found');
});

test('a rejection is remembered, and the next turn knows the path', () => {
  resetMemory();
  remember({ kind: 'note', key: 'rejected:src/app.js', text: 'the harness rejected the edit on src/app.js (not_found).', path: 'src/app.js' });
  assert.deepEqual(rejectedPaths('default'), ['src/app.js']);
});

test('a remembered rejection does not leak into an unrelated conversation', () => {
  resetMemory();
  remember({ kind: 'note', key: 'rejected:src/app.js', text: 'rejected', path: 'src/app.js' });
  // A different conversation must not be told to re-read that path.
  const result = decide(req([{ role: 'user', content: DIFF }]), { ...cfg, sessionId: 'other' });
  assert.equal(result.mode, 'tools');
  assert.equal(result.toolCalls[0].name, 'edit');
});

test('a failure reason the repair flow can act on is still classified', () => {
  assert.equal(classifyFailure('permission denied'), 'permission');
  assert.equal(classifyFailure('matches multiple regions'), 'ambiguous');
  assert.equal(classifyFailure('no such file'), 'missing_file');
  assert.equal(classifyFailure('something odd'), 'unknown');
});
