// Memory of the question we asked and have not yet resolved.
//
// The answer arrives in a later turn, and this service keeps no session state:
// the turn is rebuilt from the message list. Re-deriving the candidates from the
// same payload is deterministic, which is what makes a replay possible at all —
// but a replay re-scans the repository, and the caller may have moved a file in
// between. So the record is kept here, keyed by the ask call id, and a record
// that is gone (process restart) falls back to the replay.
//
// Entries are bounded and expire: a question nobody answered must not resurrect
// itself a week later and edit the wrong file.

const MAX = 8;
const TTL_MS = 30 * 60 * 1000;

let entries = [];

/** @param {{id:string, ops:Array, questions:Array, payload?:string, source?:string}} record */
export function rememberPending(record) {
  if (!record || !record.id) return null;
  entries = entries.filter((e) => e.id !== record.id);
  entries.push({ ...record, at: Date.now() });
  while (entries.length > MAX) entries.shift();
  return record;
}

export function peekPending(id, now = Date.now()) {
  const hit = entries.find((e) => e.id === id);
  if (!hit) return null;
  if (now - hit.at > TTL_MS) {
    entries = entries.filter((e) => e !== hit);
    return null;
  }
  return hit;
}

/** Most recent unexpired question, used to recognise a plain-text answer. */
export function recentPending(now = Date.now()) {
  entries = entries.filter((e) => now - e.at <= TTL_MS);
  return entries.length ? entries[entries.length - 1] : null;
}

export function pendingSize() {
  return entries.length;
}

export function resetPending() {
  entries = [];
}
