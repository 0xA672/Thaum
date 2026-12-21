// Memory of the question we asked and have not yet resolved.
//
// The answer arrives in a later turn, and this service keeps no session state:
// the turn is rebuilt from the message list. Re-deriving the candidates from the
// same payload is deterministic, which is what makes a replay possible at all —
// but a replay re-scans the repository, and the caller may have moved a file in
// between. So the record is kept here, keyed by the ask call id, and a record
// that is gone (process restart) falls back to the replay.
//
// This store is an explicit lifecycle state machine:
//
//   absent  --rememberPending-->            open
//   open    --rememberPending(same id)-->   open (restarts the clock)
//   open    --now - askedAt > TTL-->        expired (on sweep or bounded eviction)
//   open    --settlePending('applied')-->   answered
//   open    --settlePending('dismissed')--> dismissed
//   open    --settlePending('empty')-->     answered (matched, nothing to apply)
//   any     --resetPending-->               absent (test hook)
//
// Only an OPEN, unexpired record can be peeked or returned as the recent
// question, so an answer that was consumed can never be applied twice, and a
// plain-text reply can never resurrect a settled question. Reads are pure: they
// never mutate the store; expiry pruning happens on rememberPending/sweepExpired.

import type { Op, Question } from './types.js';

const MAX = 8;
const TTL_MS = 30 * 60 * 1000;

/** Lifecycle state of one pending question. */
export const PENDING_STATES = ['open', 'answered', 'dismissed', 'expired'] as const;
export type PendingState = typeof PENDING_STATES[number];

/** Explicit transition table for the pending-question state machine. */
export const PENDING_TRANSITIONS = [
  { from: 'absent', event: 'rememberPending', to: 'open' },
  { from: 'open', event: 'rememberPending(same id)', to: 'open' },
  { from: 'open', event: 'settlePending(applied)', to: 'answered' },
  { from: 'open', event: 'settlePending(empty)', to: 'answered' },
  { from: 'open', event: 'settlePending(dismissed)', to: 'dismissed' },
  { from: 'open', event: 'ttl', to: 'expired' },
  { from: 'open', event: 'resetPending', to: 'absent' },
] as const;

/** What happened to a question when it was settled. */
export type PendingOutcome = 'applied' | 'dismissed' | 'empty' | 'expired';

/** The fields a caller supplies when asking a question. */
export interface PendingInput {
  id: string;
  ops: Op[];
  questions: Question[];
  /** Repo-relative path -> file text, captured when the question was asked. */
  texts?: Map<string, string>;
  payload?: string;
  source?: string;
}

/** A question we asked, with its explicit lifecycle state. */
export interface PendingRecord extends PendingInput {
  state: PendingState;
  askedAt: number;
  outcome?: PendingOutcome;
  settledAt?: number;
  /** Legacy alias for askedAt; kept so older callers still read a timestamp. */
  at?: number;
}

let entries: PendingRecord[] = [];

function sweep(now: number): void {
  for (const e of entries) {
    if (e.state === 'open' && now - e.askedAt > TTL_MS) {
      e.state = 'expired';
      e.outcome = 'expired';
      e.settledAt = now;
    }
  }
}

export function rememberPending(input: PendingInput): PendingRecord | null {
  if (!input || !input.id) return null;
  const now = Date.now();
  sweep(now);
  // Drop expired rows first so a dead question never pushes out a live one.
  entries = entries.filter((e) => e.id !== input.id && e.state !== 'expired');
  const record: PendingRecord = {
    ...input,
    state: 'open',
    askedAt: now,
    at: now,
  };
  entries.push(record);
  while (entries.length > MAX) entries.shift();
  return record;
}

/** Look up an open, unexpired question. Pure: no mutation on expiry. */
export function peekPending(id: unknown, now = Date.now()): PendingRecord | null {
  if (!id) return null;
  const hit = entries.find((e) => e.id === id);
  if (!hit || hit.state !== 'open') return null;
  if (now - hit.askedAt > TTL_MS) return null;
  return hit;
}

/** Most recent open, unexpired question, used to recognise a plain-text answer. */
export function recentPending(now = Date.now()): PendingRecord | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (e.state !== 'open') continue;
    if (now - e.askedAt > TTL_MS) continue;
    return e;
  }
  return null;
}

/**
 * Transition an open question to a settled state.
 * @returns true when an open record was settled by this call.
 */
export function settlePending(id: unknown, outcome: Exclude<PendingOutcome, 'expired'>, now = Date.now()): boolean {
  if (!id) return false;
  const hit = entries.find((e) => e.id === id);
  if (!hit || hit.state !== 'open') return false;
  if (now - hit.askedAt > TTL_MS) {
    hit.state = 'expired';
    hit.outcome = 'expired';
    hit.settledAt = now;
    return false;
  }
  hit.state = outcome === 'dismissed' ? 'dismissed' : 'answered';
  hit.outcome = outcome;
  hit.settledAt = now;
  return true;
}

/** Number of open, unexpired questions. */
export function pendingSize(now = Date.now()): number {
  return entries.filter((e) => e.state === 'open' && now - e.askedAt <= TTL_MS).length;
}

/** Explicit expiry sweep; returns how many open records expired. */
export function sweepExpired(now = Date.now()): number {
  const before = entries.filter((e) => e.state === 'open' && now - e.askedAt > TTL_MS).length;
  sweep(now);
  return before;
}

/** All records, for tests and diagnostics (settled rows included). */
export function pendingRecords(): readonly PendingRecord[] {
  return entries;
}

export function resetPending() {
  entries = [];
}
