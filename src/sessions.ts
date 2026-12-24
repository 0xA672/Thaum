// Short-lived conversation store for the OpenAI Responses API. Codex-style
// clients send `previous_response_id` instead of resending the whole history,
// so we keep the last few turns keyed by the response id we returned.

import { createLru } from './cache.js';
const TTL_MS = 30 * 60 * 1000;
const SESSIONS = createLru<{ messages: unknown[]; at: number }>(32);
/**
 * The undone-greeting flag is keyed by session, and a public server sees session
 * ids it has never seen before on every request. An unbounded `Map` here grew
 * for the life of the process; the flag is worth one boolean and one turn, so
 * the coldest sessions are forgotten instead.
 */
const MAX_FLAGGED_SESSIONS = 256;

/**
 * Session-scoped "an undone greeting is pending" flag.
 *
 * A single boolean per session key: when an explicit user undo removes a
 * greeting turn (and no non-greeting turn), it is set. The next greeting in
 * the same session consumes it and returns the easter-egg line. Any other
 * input, or a session clear/reset, erases it. It is intentionally not a
 * counter, not a list, and not a general memory of deleted content.
 */
const UNDONE_GREETING = createLru<boolean>(MAX_FLAGGED_SESSIONS);

/** Explicit lifecycle for the session-scoped undone-greeting flag. */
export const SESSION_FLAG_STATES = ['idle', 'pending'] as const;
export const UNDONE_GREETING_TRANSITIONS = [
  { from: 'idle', event: 'undo-greeting', to: 'pending' },
  { from: 'pending', event: 'greeting', to: 'idle' },
  { from: 'pending', event: 'any-other-input', to: 'idle' },
  { from: 'pending', event: 'session-clear-or-reset', to: 'idle' },
] as const;

/** Read the flag without consuming it (state snapshot/diagnostics). */
export function undoneGreetingPending(session: string): boolean {
  return !!session && UNDONE_GREETING.get(session) === true;
}

export function rememberSession(id: unknown, messages: unknown[]): void {
  if (!id) return;
  SESSIONS.set(String(id), { messages, at: Date.now() });
}

export function recallSession(id: unknown): unknown[] | null {
  if (!id) return null;
  const hit = SESSIONS.get(String(id));
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) return null;
  return hit.messages;
}

export function clearSessions(): void {
  SESSIONS.clear();
  UNDONE_GREETING.clear();
}

export function sessionCount(): number {
  return SESSIONS.size;
}

// ---------------------------------------------------------------------------
// Undone-greeting flag
// ---------------------------------------------------------------------------

/** Set the flag for this session. Call only from an explicit user undo. */
export function setUndoneGreeting(session: string): void {
  if (session) UNDONE_GREETING.set(session, true);
}

/**
 * Check and consume the flag. Returns true exactly once; a second call in the
 * same session (or after any intervening non-greeting input cleared it)
 * returns false.
 */
export function takeUndoneGreeting(session: string): boolean {
  if (!session) return false;
  const hit = UNDONE_GREETING.get(session);
  if (hit) {
    UNDONE_GREETING.delete(session);
    return true;
  }
  return false;
}

/** How many sessions currently carry the flag (diagnostics and tests). */
export function undoneGreetingCount(): number {
  return UNDONE_GREETING.size;
}

/** Clear the flag without consuming it (non-greeting input, clear, reset). */
export function clearUndoneGreeting(session: string): void {
  if (session) UNDONE_GREETING.delete(session);
}

/** Test hook: forget everything, including the undone-greeting flags. */
export function resetSessions(): void {
  SESSIONS.clear();
  UNDONE_GREETING.clear();
}
