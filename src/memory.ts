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
const normSession = (s?: string): string => (s && s.trim() ? s : 'default');

function peek(session: string): MemoryEntry[] {
  return sessions.get(normSession(session)) || [];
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
  const session = normSession(input.session);
  const now = input.now ?? Date.now();
  const kind = input.kind;
  const text = String(input.text ?? '').slice(0, 400);
  const oneShot = input.oneShot ?? (kind === 'edit' || kind === 'note');
  const key = input.key ?? `${kind}:${text}`;

  const entry: MemoryEntry = {
    id: makeId(),
    kind,
    key,
    text,
    path: input.path,
    at: now,
    uses: 0,
    oneShot,
  };

  const list = bucket(session);

  // Durable entries collapse on write so the ring never holds two durable
  // values for one key; one-shots are left to coexist (even under the same
  // key) so compaction can let a newer one-shot, or a durable re-statement,
  // supersede them with full context.
  if (!oneShot) {
    const duplicate = list.findIndex((e) => e.key === key && !e.oneShot);
    if (duplicate >= 0) {
      entry.uses = Math.max(entry.uses, list[duplicate]?.uses ?? 0);
      list.splice(duplicate, 1);
    }
  }

  list.push(entry);
  if (list.length > MAX_ENTRIES) {
    // Same priority rules as compaction's cap: least-used first, one-offs
    // before conclusions, oldest first. The entry we just pushed is excluded
    // — it can't be evicted by the push that created it, so we pick from
    // the remaining N slots.
    const existing = list.slice(0, -1);
    const doomed = [...existing]
      .sort((a, b) => {
        if (a.uses !== b.uses) return a.uses - b.uses;
        if (a.oneShot !== b.oneShot) return a.oneShot ? -1 : 1;
        return a.at - b.at;
      })
      .slice(0, list.length - MAX_ENTRIES);
    for (const e of doomed) {
      const at = list.indexOf(e);
      if (at >= 0) list.splice(at, 1);
    }
  }

  return entry;
}

/** Everything remembered for a session, newest last. */
export function recall(session?: string, query?: string): MemoryEntry[] {
  const entries = peek(normSession(session));
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [...entries];

  return entries.filter(
    (e) =>
      e.text.toLowerCase().includes(needle) ||
      (e.path ?? '').toLowerCase().includes(needle),
  );
}
/** Mark an entry as used, so compaction keeps it. */
export function touch(id: string, session?: string): void {
  const hit = peek(normSession(session)).find((e) => e.id === id);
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
 * Sweep one session's memory. Deterministic and explainable: removal is
 * reported as expired / superseded / evicted counts, and the surviving list
 * is written back newest-last. The session is dropped from the ring entirely
 * when nothing survives.
 */
export function compact(options: CompactOptions = {}): CompactionReport {
  const session = normSession(options.session);
  const now = options.now ?? Date.now();
  const ttl = options.ttlMs ?? ONE_SHOT_TTL_MS;
  const max = options.max ?? MAX_ENTRIES;
  const list = peek(session);
  const removed: MemoryEntry[] = [];
  const kept: MemoryEntry[] = [];
  const byKey = new Map<string, MemoryEntry>();
  let expired = 0;
  let superseded = 0;
  let evicted = 0;

  for (const entry of list) {
    // 1. a one-off nobody used, old enough to be noise.
    if (entry.oneShot && entry.uses === 0 && now - entry.at > ttl) {
      removed.push(entry);
      expired += 1;
      continue;
    }
    // 2. the same key twice: a durable re-statement always beats a one-off
    //    (a fact about the project outranks a note about a turn); otherwise
    //    the newest value wins. The winner keeps the higher recall weight so
    //    a collapsed key does not forget how often it was consulted. The
    //    winner stays newest-last in `kept`: drop the loser's slot, push the
    //    new one.
    const previous = byKey.get(entry.key);
    if (previous) {
      const entryWins =
        (!entry.oneShot && previous.oneShot) ||
        (entry.oneShot === previous.oneShot && entry.at >= previous.at);
      const winner = entryWins ? entry : previous;
      const loser = entryWins ? previous : entry;
      winner.uses = Math.max(previous.uses, entry.uses);
      removed.push(loser);
      superseded += 1;
      if (entryWins) {
        const at = kept.indexOf(previous);
        if (at >= 0) kept.splice(at, 1);
        kept.push(entry);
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
      evicted += 1;
      const at = kept.indexOf(doomed);
      if (at >= 0) kept.splice(at, 1);
    }
  }

  // A fully-expired session drops out of the ring instead of pinning an empty
  // bucket in the LRU.
  if (kept.length) sessions.set(session, kept);
  else sessions.delete?.(session);
  const text = removed.length
    ? `Compacted ${removed.length} memory item(s): ${expired} expired, ${superseded} superseded, ${evicted} evicted; ${kept.length} kept.`
    : `Memory already tight: ${kept.length} item(s), nothing to compact.`;
  return { removed, kept: kept.length, text };
}

/** Does this session hold enough to be worth a sweep? */
export function shouldCompact(session?: string, threshold = MAX_ENTRIES): boolean {
  return peek(normSession(session)).length >= threshold;
}

/** Plain list, newest last, for a "what do you remember?" answer. */
export function describeMemory(session?: string, limit = 10): string {
  const list = peek(normSession(session));
  if (!list.length || limit <= 0) return 'Nothing remembered yet for this conversation.';
  const shown = list.slice(-limit);
  const lines = shown.map((e) => `- [${e.kind}] ${e.text}${e.path ? ` (${e.path})` : ''}`);
  const more = list.length > shown.length ? `\n(+${list.length - shown.length} older item(s))` : '';
  return `${list.length} item(s) remembered:\n${lines.join('\n')}${more}`;
}

export function memorySize(session?: string): number {
  return peek(normSession(session)).length;
}

/**
 * The paths the harness recently rejected, newest first.
 *
 * A rejection is the engine's most expensive fact: the plan was wrong once,
 * and the next turn planning the same edit blind would repeat it. The caller
 * uses this to force a read before re-attempting, the same way a preflight
 * works — but driven by evidence instead of configuration.
 */
export function rejectedPaths(session?: string, limit = 8): string[] {
  if (limit <= 0) return [];
  const out: string[] = [];
  for (const entry of [...peek(normSession(session))].reverse()) {
    if (entry.kind !== 'note' || !entry.key.startsWith('rejected:')) continue;
    const path = entry.key.slice('rejected:'.length);
    if (!path || path === 'unknown' || out.includes(path)) continue;
    out.push(path);
    if (out.length >= limit) break;
  }
  return out;
}

export function resetMemory(): void {
  sessions.clear();
  seq = 0;
}
