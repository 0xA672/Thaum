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

const MAX = 16;
let loaded = false;
let entries = [];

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

export function rememberApplied(patchText, ops) {
  load();
  if (!ops || !ops.length) return;
  const key = hashText(patchText || JSON.stringify(ops));
  if (entries.some((e) => e.key === key)) return;
  entries.push({ key, ops, status: 'planned', at: Date.now() });
  while (entries.length > MAX) entries.shift();
  save();
}

/**
 * Mark planned patches confirmed after a successful mutating tool result.
 *
 * `paths` narrows the confirmation to entries that touch one of those files. A
 * blanket confirm is how an unrelated planned patch got silently treated as
 * landed and became an undo target, so callers with per-path results pass them.
 */
export function confirmAllPending(paths = null) {
  load();
  const wanted = paths ? new Set([...paths].filter(Boolean)) : null;
  if (wanted && !wanted.size) return;
  const touches = (entry) => {
    if (!wanted) return true;
    for (const op of entry.ops || []) {
      if (op.kind === 'move') {
        if (wanted.has(op.from) || wanted.has(op.to)) return true;
        continue;
      }
      if (wanted.has(op.path)) return true;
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

export function confirmApplied(patchText) {
  load();
  const key = hashText(patchText || '');
  const hit = entries.find((e) => e.key === key);
  if (hit && hit.status !== 'confirmed') { hit.status = 'confirmed'; save(); }
  return hit || null;
}

export function recallApplied(patchText) {
  load();
  const key = hashText(patchText || '');
  return entries.find((e) => e.key === key) || null;
}

/** Most recent planned patch, confirmed or not. */
export function lastApplied() {
  load();
  return entries.length ? entries[entries.length - 1] : null;
}

/** Most recent patch the harness confirmed, which is the only safe undo target. */
export function lastConfirmed() {
  load();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].status === 'confirmed') return entries[i];
  }
  return null;
}

export function dropApplied(patchText) {
  load();
  const key = hashText(patchText || '');
  const i = entries.findIndex((e) => e.key === key);
  if (i >= 0) { entries.splice(i, 1); save(); }
}

export function clearHistory() {
  entries = [];
  loaded = true;
  save();
}

export function historySize() {
  load();
  return entries.length;
}

/** Test hook: forget the in-memory ring without touching the file. */
export function resetHistory() {
  entries = [];
  loaded = false;
}
