// The in-process state machines must be bounded: a public server sees a new
// session id on every request, so any per-session store is an unbounded `Map`
// unless something forgets.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  setUndoneGreeting, takeUndoneGreeting, clearUndoneGreeting, undoneGreetingCount,
  rememberSession, recallSession, sessionCount, resetSessions,
} from '../src/sessions.js';
import { rememberPending, peekPending, settlePending, pendingSize, sweepExpired, resetPending } from '../src/pending.js';

test.afterEach(() => {
  resetSessions();
  resetPending();
});

test('S: the undone-greeting flag is bounded, not a map that grows forever', () => {
  for (let i = 0; i < 5000; i += 1) setUndoneGreeting(`session-${i}`);
  const count = undoneGreetingCount();
  assert.ok(count <= 256, `the flag store grew to ${count} sessions`);
  assert.equal(takeUndoneGreeting('session-4999'), true, 'the most recent session is still flagged');
});

test('S: the flag is consumed exactly once', () => {
  setUndoneGreeting('s1');
  assert.equal(takeUndoneGreeting('s1'), true);
  assert.equal(takeUndoneGreeting('s1'), false);
  setUndoneGreeting('s2');
  clearUndoneGreeting('s2');
  assert.equal(takeUndoneGreeting('s2'), false);
});

test('S: the responses session cache is bounded and expires', () => {
  for (let i = 0; i < 500; i += 1) rememberSession(`r-${i}`, [{ role: 'user', content: 'hi' }]);
  assert.ok(sessionCount() <= 32, `session cache grew to ${sessionCount()}`);
  assert.ok(recallSession('r-499'), 'the newest session is still cached');
  assert.equal(recallSession('r-0'), null, 'the oldest was evicted');
  assert.equal(recallSession(''), null);
});

test('S: a settled question cannot be answered twice', () => {
  const record = rememberPending({
    id: 'ask-1',
    ops: [],
    questions: [{ kind: 'direction', header: 'Where?', options: [], question: 'Where?' } as any],
  });
  assert.ok(record);
  assert.equal(peekPending('ask-1')?.id, 'ask-1');
  assert.equal(settlePending('ask-1', 'applied'), true);
  assert.equal(settlePending('ask-1', 'applied'), false, 'the second settle is a no-op');
  assert.equal(peekPending('ask-1'), null, 'a settled question is not peekable');
  assert.equal(pendingSize(), 0);
});

test('S: an expired question is not peekable and is reported as expired, not lost', () => {
  rememberPending({ id: 'ask-2', ops: [], questions: [] });
  const later = Date.now() + 31 * 60 * 1000;
  assert.equal(peekPending('ask-2', later), null, 'TTL applies to reads');
  assert.equal(sweepExpired(later), 1, 'the sweep reports what it expired');
  assert.equal(pendingSize(later), 0);
});

test('S: re-asking the same id keeps one row, not two', () => {
  rememberPending({ id: 'ask-3', ops: [], questions: [] });
  rememberPending({ id: 'ask-3', ops: [], questions: [] });
  assert.equal(pendingSize(), 1);
});
