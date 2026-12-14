// Short-lived conversation store for the OpenAI Responses API. Codex-style
// clients send `previous_response_id` instead of resending the whole history,
// so we keep the last few turns keyed by the response id we returned.

import { createLru } from './cache.js';

const TTL_MS = 30 * 60 * 1000;
const SESSIONS = createLru<{ messages: unknown[]; at: number }>(32);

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
}

export function sessionCount(): number {
  return SESSIONS.size;
}
