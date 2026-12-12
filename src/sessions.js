// Short-lived conversation store for the OpenAI Responses API. Codex-style
// clients send `previous_response_id` instead of resending the whole history,
// so we keep the last few turns keyed by the response id we returned.

import { createLru } from './cache.js';

const TTL_MS = 30 * 60 * 1000;
const SESSIONS = createLru(32);

export function rememberSession(id, messages) {
  if (!id) return;
  SESSIONS.set(String(id), { messages, at: Date.now() });
}

export function recallSession(id) {
  if (!id) return null;
  const hit = SESSIONS.get(String(id));
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) return null;
  return hit.messages;
}

export function clearSessions() {
  SESSIONS.clear();
}

export function sessionCount() {
  return SESSIONS.size;
}
