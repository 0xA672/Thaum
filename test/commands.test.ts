// The natural-language command surface: undo (including the last N and a named
// path), memory, compaction and context. Everything here is deterministic — the
// point of the service — so every reply is asserted verbatim.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent, HELP } from '../src/intents.js';
import { clearHistory, rememberApplied, confirmApplied } from '../src/history.js';
import { resetMemory, remember } from '../src/memory.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

const editOp = (path: string, from: string, to: string): Op => ({
  kind: 'update',
  path,
  hunks: [{ changes: [{ type: 'del', text: from }, { type: 'add', text: to }], header: null, startOld: null, startNew: null }],
});

function seed(patches: Array<[string, Op[]]>): void {
  clearHistory();
  for (const [patchText, ops] of patches) {
    rememberApplied(patchText, ops);
    confirmApplied(patchText);
  }
}

test('help is grouped and short enough to scan', () => {
  assert.match(HELP, /Paste a diff and I turn it into edits/);
  assert.match(HELP, /replace all "old" with "new"/);
  assert.match(HELP, /undo the last 3 edits/);
  assert.match(HELP, /memory · compact memory · context/);
  // No environment-variable noise in the help panel.
  assert.doesNotMatch(HELP, /SYMBOLIC_/);
  assert.ok(HELP.split('\n').length <= 30, 'help should fit one screen');
});

test('undo reverses the last confirmed patch', () => {
  seed([['patch-a', [editOp('src/a.js', 'const a = 1;', 'const a = 2;')]]]);
  const intent = parseIntent('undo');
  assert.equal(intent.intent, 'undo');
  assert.equal(intent.reply!, null);
  assert.equal(intent.ops.length, 1);
  const changes = hunksOf(intent.ops[0])[0].changes;
  // The inverse deletes what the patch added and re-adds what it removed.
  assert.ok(changes.some((c) => c.type === 'del' && c.text === 'const a = 2;'));
  assert.ok(changes.some((c) => c.type === 'add' && c.text === 'const a = 1;'));
});

test('undo the last 2 edits reverses both, newest first', () => {
  seed([
    ['patch-a', [editOp('src/a.js', 'a1', 'a2')]],
    ['patch-b', [editOp('src/b.js', 'b1', 'b2')]],
  ]);
  const intent = parseIntent('undo the last 2 edits');
  assert.equal(intent.intent, 'undo');
  assert.equal(intent.ops.length, 2);
  assert.equal(intent.ops[0]!.path, 'src/b.js');
  assert.equal(intent.ops[1]!.path, 'src/a.js');
});

test('revert a named path only reverses patches that touched it', () => {
  seed([
    ['patch-a', [editOp('src/a.js', 'a1', 'a2')]],
    ['patch-b', [editOp('src/b.js', 'b1', 'b2')]],
  ]);
  const intent = parseIntent('revert src/a.js');
  assert.equal(intent.intent, 'undo');
  assert.equal(intent.ops.length, 1);
  assert.equal(intent.ops[0]!.path, 'src/a.js');
});

test('undo with no history explains itself instead of guessing', () => {
  clearHistory();
  const intent = parseIntent('undo');
  assert.equal(intent.intent, 'undo');
  assert.match(intent.reply!, /No confirmed patch is available to undo/);
});

test('revert of an untouched path says so', () => {
  seed([['patch-a', [editOp('src/a.js', 'a1', 'a2')]]]);
  const intent = parseIntent('revert src/never.js');
  assert.equal(intent.reply && intent.ops.length, 0);
  assert.match(intent.reply!, /No confirmed patch touched/);
});

test('memory, compact and context answer from the session', () => {
  resetMemory();
  assert.match(parseIntent('memory').reply!, /Nothing remembered yet/);

  remember({ kind: 'choice', key: 'target', text: 'picked src/b.js', session: 's1' });
  assert.match(parseIntent('what do you remember', { sessionId: 's1' }).reply!, /picked src\/b\.js/);
  assert.match(parseIntent('memory', { sessionId: 's1' }).reply!, /1 item\(s\) remembered/);

  const compacted = parseIntent('compact memory', { sessionId: 's1' });
  assert.equal(compacted.intent, 'compact');
  assert.match(compacted.reply!, /Memory already tight: 1 item/);

  const ctx = parseIntent('context', { inTokens: 12725, contextWindow: 120115099 });
  assert.equal(ctx.intent, 'context');
  const [line, provenance, repoLine] = ctx.reply!.split('\n');
  assert.equal(line, 'context 12,725 / 120,115,099 tokens (0%), 120,102,374 left');
  // The second line states which authority set the budget and that the count is
  // Thaum's own estimate rather than a provider measurement.
  assert.equal(provenance, 'budget 120,115,099 set by config; input 12,725 counted by Thaum (estimate)');
  assert.match(repoLine!, /^Repository: /);
});
