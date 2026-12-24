// Explicit state-machine contracts: dialogue phases and patch history states
// are exposed through the state snapshot instead of being inferred ad hoc.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIALOGUE_STATES, DIALOGUE_TRANSITIONS, dialoguePhaseOf, foldDialogueState,
} from '../src/dialogue.js';
import {
  HISTORY_STATES, HISTORY_TRANSITIONS, resetHistory, rememberApplied,
  confirmApplied, historySnapshot,
} from '../src/history.js';
import { buildStateSnapshot } from '../src/state.js';
import { SESSION_FLAG_STATES, UNDONE_GREETING_TRANSITIONS } from '../src/sessions.js';
import { resetDialogue } from '../src/dialogue.js';
import { resetPending } from '../src/pending.js';
import { resetMemory } from '../src/memory.js';
import type { Op } from '../src/types.js';

test('dialogue transition table matches the folded phase function', () => {
  assert.deepEqual([...DIALOGUE_STATES], ['idle', 'clarifying', 'editing', 'done', 'blocked']);
  for (const t of DIALOGUE_TRANSITIONS) {
    assert.ok(DIALOGUE_STATES.includes(t.to as any), `target state ${t.to} must be declared`);
  }
  assert.equal(dialoguePhaseOf({ mode: 'tools', ops: 2, outcome: 'ok' }), 'done');
  assert.equal(dialoguePhaseOf({ mode: 'text', ops: 0, outcome: 'ask' }), 'clarifying');
  assert.equal(dialoguePhaseOf({ mode: 'text', ops: 0, outcome: 'blocked' }), 'blocked');
  assert.equal(dialoguePhaseOf({ mode: 'text', ops: 0, outcome: 'error' }), 'idle');
  assert.equal(dialoguePhaseOf({ mode: 'text', ops: 0, outcome: 'unknown' }), 'editing');

  const folded = foldDialogueState([], 'empty');
  assert.equal(folded.phase, 'idle');
  assert.equal(folded.turn, 0);
});

test('history transition table matches planned -> confirmed lifecycle', () => {
  assert.deepEqual([...HISTORY_STATES], ['planned', 'confirmed']);
  assert.ok(HISTORY_TRANSITIONS.some((t) => t.from === 'absent' && t.event === 'rememberApplied' && t.to === 'planned'));
  assert.ok(HISTORY_TRANSITIONS.some((t) => t.from === 'planned' && /confirm/.test(t.event) && t.to === 'confirmed'));
  for (const t of HISTORY_TRANSITIONS) {
    assert.ok(HISTORY_STATES.includes(t.to as any) || t.to === 'absent');
  }

  resetHistory();
  const op: Op = {
    kind: 'update', path: 'src/a.ts',
    hunks: [{ changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'b' }], header: null, startOld: null, startNew: null }],
  };
  rememberApplied('state-machine-patch', [op]);
  assert.equal(historySnapshot()[0]!.status, 'planned');
  confirmApplied('state-machine-patch');
  assert.equal(historySnapshot()[0]!.status, 'confirmed');
  resetHistory();
});

test('state snapshot exposes explicit transitions for dialogue and history', () => {
  resetDialogue();
  resetHistory();
  resetPending();
  resetMemory();
  const snap = buildStateSnapshot({ sessionId: 'explicit-sm' });
  assert.deepEqual([...snap.machines.dialogue.states], [...DIALOGUE_STATES]);
  assert.deepEqual(snap.machines.dialogue.transitions, DIALOGUE_TRANSITIONS);
  assert.deepEqual([...snap.machines.history.states], [...HISTORY_STATES]);
  assert.deepEqual(snap.machines.history.transitions, HISTORY_TRANSITIONS);
  assert.deepEqual([...snap.machines.sessionFlags.states], [...SESSION_FLAG_STATES]);
  assert.deepEqual(snap.machines.sessionFlags.transitions, UNDONE_GREETING_TRANSITIONS);
  assert.equal(snap.machines.sessionFlags.pendingForSession, false);
});
