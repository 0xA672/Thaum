// In-memory (optionally persisted) memory of the patches this process planned,
// so an `undo` turn can emit the inverse tool calls instead of asking for a
// reverse diff.
//
// An entry is `planned` when the tool calls are emitted and `confirmed` once the
// harness reports a successful mutation. Undo only trusts confirmed entries, so
// it can never revert something that never landed. Persistence is opt-in
// (`SYMBOLIC_HISTORY_FILE` or `historyFile` in thaum.json) so importing the
// library never writes to the working directory.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { hashText } from './cache.js';
import { config } from './config.js';
import type { Op } from './types.js';

export const HISTORY_STATES = ['planned', 'confirmed'] as const;
export type PatchStatus = typeof HISTORY_STATES[number];

/** Explicit transition table for the bounded patch ring. */
export const HISTORY_TRANSITIONS = [
  { from: 'absent', event: 'rememberApplied', to: 'planned' },
  { from: 'planned', event: 'confirmApplied|confirmAllPending|confirmLanded', to: 'confirmed' },
  { from: 'planned', event: 'dropApplied|clearHistory|resetHistory', to: 'absent' },
  { from: 'confirmed', event: 'dropApplied|clearHistory|resetHistory', to: 'absent' },
] as const;

/**
 * What actually landed for a confirmed patch.
 *   'all'     — every operation of the patch arrived (landed is undefined)
 *   'partial' — only the operations listed in `landed` arrived
 *   'unknown' — not confirmed, or a legacy record with no outcome recorded
 */
export type LandingOutcome = 'all' | 'partial' | 'unknown';

export interface PatchRecord {
  key: string;
  ops: Op[];
  status: PatchStatus;
  at: number;
  /**
   * The ops each emitted call carries, keyed by the call's id.
   *
   * The plan is the only place where a call and the change it makes are in the
   * same hand, so the plan records that pairing and the harness's verdict is
   * joined back to it by call id. The text of a call cannot serve as the join
   * key: a repair turn re-anchors the hunk against the real file, so the same
   * change is emitted with the file's own indentation and context, and no text
   * match can recognise it as the change it came from.
   */
  landings?: Array<{ id: string; ops: Op[] }>;
  /** Explicit landing outcome; absent on legacy persisted records. */
  landedOutcome?: LandingOutcome;
  /**
   * The changes that actually landed.
   *
   * `undefined` with landedOutcome 'all' means the whole patch landed. A list
   * means only those changes did — which is the case when a patch of three
   * hunks had one of them rejected by the harness. Undo has to reverse exactly
   * what arrived, so this is what keeps it from reversing a change that never
   * happened.
   *
   * The list holds the changes themselves, not references to positions in
   * `ops`. A repair turn re-plans a narrowed list against the real file, so
   * an index would mean one thing in the turn that planned the patch and
   * another in the turn that repaired it.
   */
  landed?: Op[];
}

/**
 * The one place that answers "what may undo reverse for this record?".
 *
 * Every caller — chat intent, CLI, HTTP, MCP — reads the same rule:
 *   - landedOutcome 'partial' → only the landed subset;
 *   - landedOutcome 'all'     → the whole patch;
 *   - legacy records          → `landed` when present, otherwise the whole patch.
 */
export function undoTargets(record: PatchRecord | null | undefined): { ops: Op[]; outcome: LandingOutcome } {
  if (!record) return { ops: [], outcome: 'unknown' };
  if (record.landedOutcome === 'partial') return { ops: record.landed ? record.landed : [], outcome: 'partial' };
  if (record.landedOutcome === 'all') return { ops: record.ops || [], outcome: 'all' };
  if (record.landed) return { ops: record.landed, outcome: 'partial' };
  return { ops: record.ops || [], outcome: record.status === 'confirmed' ? 'all' : 'unknown' };
}

const MAX = 16;
let loaded = false;
let entries: PatchRecord[] = [];

/**
 * The key one patch is stored under.
 *
 * The payload names the patch, so the same payload always finds the same
 * entry — across the plan turn, the repair turn and the turn that confirms
 * what landed.
 */
function entryKey(patchText: unknown, ops: readonly Op[] = []): string {
  const text = String(patchText ?? '');
  return hashText(text || JSON.stringify(ops));
}

/**
 * The ops a call carried, or null when the call's plan is not known here.
 *
 * The plan is the only place where a call and the change it makes are in the
 * same hand, so the plan records that pairing and the harness's verdict is
 * joined back to it by call id. The text of a call cannot serve as the join
 * key: a repair turn re-anchors the hunk against the real file, so the same
 * change is emitted with the file's own indentation and context, and no text
 * match can recognise it as the change it came from.
 */
export function landingFor(patchText: unknown, callId: string): Op[] | null {
  load();
  const hit = entries.find((e) => e.key === entryKey(patchText));
  if (!hit || !hit.landings) return null;
  const found = hit.landings.find((l) => l.id === String(callId ?? ''));
  return found ? found.ops : null;
}

function filePath() {
  return config.historyFile ? resolve(config.historyFile) : '';
}

function load() {
  if (loaded) return;
  loaded = true;
  const file = filePath();
  if (!file) return;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(raw.entries)) entries = raw.entries.slice(-MAX);
  } catch {
    entries = [];
  }
}

function save() {
  const file = filePath();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, entries }, null, 2));
  } catch {
    // History is best-effort; never fail a request because it could not persist.
  }
}

export function rememberApplied(patchText: unknown, ops: Op[]): void {
  load();
  if (!ops || !ops.length) return;
  const key = entryKey(patchText, ops);
  if (entries.some((e) => e.key === key)) return;
  entries.push({ key, ops, status: 'planned', at: Date.now() });
  while (entries.length > MAX) entries.shift();
  save();
}

/**
 * Record the ops each emitted call carries.
 *
 * The plan is the only place where a call and the change it makes are in the
 * same hand, so the plan records that pairing and the harness's verdict is
 * joined back to it by call id.
 */
export function recordLandings(
  patchText: unknown,
  landings: ReadonlyArray<{ id: string; ops: Op[] }>,
): void {
  load();
  if (!landings || !landings.length) return;
  const key = entryKey(patchText);
  const hit = entries.find((e) => e.key === key);
  if (!hit) return;
  const table = hit.landings || [];
  for (const l of landings) {
    const at = table.findIndex((t) => t.id === l.id);
    if (at >= 0) table[at] = { id: l.id, ops: l.ops.map((o) => o) };
    else table.push({ id: l.id, ops: l.ops.map((o) => o) });
  }
  hit.landings = table;
  save();
}

/**
 * Mark planned patches confirmed after a successful mutating tool result.
 *
 * `paths` narrows the confirmation to entries that touch one of those files. A
 * blanket confirm is how an unrelated planned patch got silently treated as
 * landed and became an undo target, so callers with per-path results pass them.
 */
export function confirmAllPending(paths: Iterable<string> | null = null): void {
  load();
  const wanted: Set<string> | null = paths ? new Set([...paths].filter(Boolean)) : null;
  if (wanted && !wanted.size) return;
  const touches = (entry: PatchRecord): boolean => {
    if (!wanted) return true;
    for (const op of entry.ops || []) {
      if (op.kind === 'move') {
        if (wanted.has(op.from) || wanted.has(op.to)) return true;
        continue;
      }
      if (op.path != null && wanted.has(op.path)) return true;
    }
    return false;
  };
  let changed = false;
  for (const e of entries) {
    if (e.status === 'confirmed' || !touches(e)) continue;
    e.status = 'confirmed';
    changed = true;
  }
  if (changed) save();
}

export function confirmApplied(patchText: unknown): PatchRecord | null {
  load();
  const key = entryKey(patchText);
  const hit = entries.find((e) => e.key === key);
  if (hit && hit.status !== 'confirmed') { hit.status = 'confirmed'; save(); }
  return hit || null;
}

/**
 * Confirm the changes of a patch that the harness said landed.
 *
 * `landed` holds the changes that arrived; `null` means the whole patch
 * arrived. The point of the list is that a patch of three hunks whose second
 * one was rejected is not "not confirmed" — it is confirmed for the two that
 * landed, and undo reverses those two.
 */
export function confirmLanded(patchText: unknown, landed: readonly Op[] | null): PatchRecord | null {
  load();
  const key = entryKey(patchText);
  const hit = entries.find((e) => e.key === key);
  if (!hit) return null;
  if (hit.status !== 'confirmed') hit.status = 'confirmed';
  hit.landedOutcome = landed ? 'partial' : 'all';
  hit.landed = landed ? landed.map((o) => o) : undefined;
  save();
  return hit;
}

export function recallApplied(patchText: unknown): PatchRecord | null {
  load();
  const key = entryKey(patchText);
  return entries.find((e) => e.key === key) || null;
}

/** Most recent planned patch, confirmed or not. */
export function lastApplied(): PatchRecord | null {
  load();
  return entries.length ? entries[entries.length - 1] : null;
}

/** Most recent patch the harness confirmed, which is the only safe undo target. */
export function lastConfirmed(): PatchRecord | null {
  load();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].status === 'confirmed') return entries[i];
  }
  return null;
}

/**
 * The most recent `n` confirmed patches, newest first. `undo the last 3 edits`
 * reverses these in order; each carries its own ops and hash.
 */
export function recentConfirmed(n = 1): PatchRecord[] {
  load();
  const want = Math.max(1, Math.min(50, Number(n) || 1));
  const out: PatchRecord[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < want; i -= 1) {
    if (entries[i].status === 'confirmed') out.push(entries[i]);
  }
  return out;
}

export function dropApplied(patchText: unknown): void {
  load();
  const key = entryKey(patchText);
  const i = entries.findIndex((e) => e.key === key);
  if (i >= 0) { entries.splice(i, 1); save(); }
}

export function clearHistory(): void {
  entries = [];
  loaded = true;
  save();
}

export function historySize(): number {
  load();
  return entries.length;
}

/** Read-only summary of the patch ring for the diagnostic state API/UI. */
export interface PatchSnapshot {
  key: string;
  status: PatchStatus;
  at: number;
  landedOutcome: LandingOutcome;
  ops: number;
  landings: number;
  paths: string[];
}

export function historySnapshot(limit = MAX): PatchSnapshot[] {
  load();
  const shown = entries.slice(-Math.max(1, limit));
  return shown.map((entry) => {
    const paths: string[] = [];
    for (const op of entry.ops || []) {
      if (op.kind === 'move') {
        if (op.from && !paths.includes(op.from)) paths.push(op.from);
        if (op.to && !paths.includes(op.to)) paths.push(op.to);
        continue;
      }
      if (op.path && !paths.includes(op.path)) paths.push(op.path);
    }
    return {
      key: String(entry.key).slice(0, 12),
      status: entry.status,
      at: entry.at,
      landedOutcome: entry.landedOutcome ?? (entry.landed ? 'partial' : entry.status === 'confirmed' ? 'all' : 'unknown'),
      ops: (entry.ops || []).length,
      landings: (entry.landings || []).length,
      paths,
    };
  });
}

/** Test hook: forget the in-memory ring without touching the file. */
export function resetHistory() {
  entries = [];
  loaded = false;
}
