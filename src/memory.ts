// Session memory, and the compaction that keeps it useful.
//
// The engine is stateless by design: a turn is rebuilt from the message list.
// What is *not* in that list is what we concluded locally — which file a
// pathless hunk was bound to, which occurrence the user picked, which verb they
// used for a command. Undo needs that, and so does a follow-up like "do the
// same in the other file".
//
// So memory is deliberately small and typed: a bounded ring of entries per
// session, each one either a durable conclusion (`fact`, `choice`) or a one-off
// (`edit`, `note`) that will not matter after the next few turns. Compaction is
// a deterministic sweep, not a summary: it drops expired one-offs, collapses
// duplicates, keeps the newest value for a key, and caps the ring. Nothing is
// invented and nothing is sent anywhere.

import { createLru } from './cache.js';

export type MemoryKind = 'edit' | 'choice' | 'note' | 'fact';

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  /** Stable identity for "the latest X"; duplicates with one key collapse. */
  key: string;
  text: string;
  path?: string;
  at: number;
  /** How many times this entry was recalled; higher survives longer. */
  uses: number;
  /** One-off entries expire; conclusions do not. */
  oneShot: boolean;
}

export interface CompactionReport {
  removed: MemoryEntry[];
  kept: number;
  /** Plain-language summary, suitable for the terminal reply. */
  text: string;
}

export const MAX_ENTRIES = 32;
export const ONE_SHOT_TTL_MS = 10 * 60 * 1000;

let seq = 0;
const MAX_SESSIONS = 128;
const sessions = createLru<MemoryEntry[]>(MAX_SESSIONS);

const makeId = (): string => {
  seq += 1;
  return `mem_${seq.toString(36)}`;
};

/** Which conversation this turn belongs to. */
export function sessionKey(source: {
  headers?: Record<string, unknown>;
  body?: Record<string, unknown>;
} = {}): string {
  const headers = source.headers ?? {};
  const body = source.body ?? {};
  const raw = headers['x-session-id'] ?? headers['x-symbolic-session'] ?? body.session_id ?? body.sessionId;
  const key = typeof raw === 'string' ? raw.trim() : '';
  return key || 'default';
}

function bucket(session: string): MemoryEntry[] {
  let list = sessions.get(session);
  if (!list) {
    list = [];
    sessions.set(session, list);
  }
  return list;
}

/** Read access that never creates a session entry. */
function peek(session: string): MemoryEntry[] {
  return sessions.get(session) || [];
}

export interface RememberInput {
  kind: MemoryKind;
  text: string;
  key?: string;
  path?: string;
  oneShot?: boolean;
  session?: string;
  now?: number;
}

/**
 * Add an entry. A `note`/`edit` is one-shot by default (it describes a turn),
 * a `fact`/`choice` is not (it describes the project or the user's decision).
 */
export function remember(input: RememberInput): MemoryEntry {
  const session = input.session ?? 'default';
  const now = input.now ?? Date.now();
  const kind = input.kind;
  const entry: MemoryEntry = {
    id: makeId(),
    kind,
    key: input.key ?? `${kind}:${input.text}`,
    text: String(input.text ?? '').slice(0, 400),
    path: input.path,
    at: now,
    uses: 0,
    oneShot: input.oneShot ?? (kind === 'edit' || kind === 'note'),
  };
  const list = bucket(session);
  // A repeat of the same key replaces the old value: only the latest matters.
  const duplicate = list.findIndex((e) => e.key === entry.key && !e.oneShot);
  if (duplicate >= 0) {
    entry.uses = list[duplicate]?.uses ?? 0;
    list.splice(duplicate, 1);
  }
  list.push(entry);
  if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES);
  return entry;
}

/** Everything remembered for a session, newest last. */
export function recall(session = 'default', query?: string): MemoryEntry[] {
  const list = [...peek(session)];
  if (!query) return list;
  const needle = String(query).toLowerCase();
  return list.filter((e) => e.text.toLowerCase().includes(needle) || (e.path ?? '').toLowerCase().includes(needle));
}

/** Mark an entry as used, so compaction keeps it. */
export function touch(id: string, session = 'default'): void {
  const hit = peek(session).find((e) => e.id === id);
  if (hit) hit.uses += 1;
}

export interface CompactOptions {
  session?: string;
  now?: number;
  /** Age after which an unused one-off is dropped. */
  ttlMs?: number;
  /** Keep at most this many entries. */
  max?: number;
}

/**
 * Sweep one session's memory. Deterministic and explainable: every removed
 * entry is reported with the rule that removed it.
 */
export function compact(options: CompactOptions = {}): CompactionReport {
  const session = options.session ?? 'default';
  const now = options.now ?? Date.now();
  const ttl = options.ttlMs ?? ONE_SHOT_TTL_MS;
  const max = options.max ?? MAX_ENTRIES;
  const list = peek(session);
  const removed: MemoryEntry[] = [];
  const kept: MemoryEntry[] = [];
  const byKey = new Map<string, MemoryEntry>();

  for (const entry of list) {
    // 1. a one-off nobody used, old enough to be noise.
    if (entry.oneShot && entry.uses === 0 && now - entry.at > ttl) {
      removed.push(entry);
      continue;
    }
    // 2. the same conclusion twice: keep the newer/used one — and make sure the
    //    winner is the entry that stays in the kept list, not just the map.
    const previous = byKey.get(entry.key);
    if (previous) {
      const winner = (!entry.oneShot && (previous.uses < entry.uses
        || (previous.uses === entry.uses && previous.at <= entry.at))) ? entry : previous;
      const loser = winner === entry ? previous : entry;
      removed.push(loser);
      if (winner === entry) {
        const at = kept.indexOf(previous);
        if (at >= 0) kept[at] = entry;
      }
      byKey.set(entry.key, winner);
      continue;
    }
    byKey.set(entry.key, entry);
    kept.push(entry);
  }

  // 3. cap: drop the least-used first (a recalled note outranks an unused fact),
  //    and among equals drop one-offs before durable conclusions, oldest first.
  if (kept.length > max) {
    const ordered = [...kept].sort((a, b) => {
      if (a.uses !== b.uses) return a.uses - b.uses;
      if (a.oneShot !== b.oneShot) return a.oneShot ? -1 : 1;
      return a.at - b.at;
    });
    for (const doomed of ordered.slice(0, kept.length - max)) {
      removed.push(doomed);
      const at = kept.indexOf(doomed);
      if (at >= 0) kept.splice(at, 1);
    }
  }

  if (kept.length || list.length) sessions.set(session, kept);
  const oneShots = removed.filter((e) => e.oneShot).length;
  const dupes = removed.length - oneShots;
  const text = removed.length
    ? `Compacted ${removed.length} memory item(s): ${oneShots} one-off, ${dupes} superseded; ${kept.length} kept.`
    : `Memory already tight: ${kept.length} item(s), nothing to compact.`;
  return { removed, kept: kept.length, text };
}

/** Does this session hold enough to be worth a sweep? */
export function shouldCompact(session = 'default', threshold = MAX_ENTRIES): boolean {
  return peek(session).length >= threshold;
}

/** Plain list, newest last, for a "what do you remember?" answer. */
export function describeMemory(session = 'default', limit = 10): string {
  const list = peek(session);
  if (!list.length) return 'Nothing remembered yet for this conversation.';
  const shown = list.slice(-limit);
  const lines = shown.map((e) => `- [${e.kind}] ${e.text}${e.path ? ` (${e.path})` : ''}`);
  const more = list.length > shown.length ? `\n(+${list.length - shown.length} older item(s))` : '';
  return `${list.length} item(s) remembered:\n${lines.join('\n')}${more}`;
}

export function memorySize(session = 'default'): number {
  return peek(session).length;
}

/**
 * The paths the harness recently rejected, newest first.
 *
 * A rejection is the engine's most expensive fact: the plan was wrong once,
 * and the next turn planning the same edit blind would repeat it. The caller
 * uses this to force a read before re-attempting, the same way a preflight
 * works — but driven by evidence instead of configuration.
 */
export function rejectedPaths(session = 'default', limit = 8): string[] {
  const out: string[] = [];
  for (const entry of [...peek(session)].reverse()) {
    if (entry.kind !== 'note' || !entry.key.startsWith('rejected:')) continue;
    const path = entry.key.slice('rejected:'.length);
    if (path && path !== 'unknown' && !out.includes(path)) out.push(path);
    if (out.length >= limit) break;
  }
  return out;
}

export function resetMemory(): void {
  sessions.clear();
  seq = 0;
}
