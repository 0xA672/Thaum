// Apply parsed ops to the real filesystem. Shared by the CLI and the MCP
// server so both honour the same path containment, re-anchoring and journaling
// rules. This is the only module that writes files.
//
// Guarantees:
//   * validation is done entirely in memory first; a bad op writes nothing;
//   * `add` never clobbers, `write` always overwrites, `move` never lands on
//     an existing target unless `force`;
//   * an ambiguous anchor is re-anchored (grown context), not blindly applied;
//   * the dominant EOL and any BOM are preserved, binary files are refused;
//   * containment is checked through symlinks, not just lexically;
//   * writes are temp-file + rename, with a backup and a journal entry under
//     `.thaum/` so `recover` can undo a crashed run.

import {
  readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync,
  chmodSync, realpathSync, unlinkSync, linkSync,
} from 'node:fs';
import { resolve, dirname, relative, isAbsolute, basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';
import { locate, reanchorHunk, applyOpsToText } from './anchors.js';
import { detectProfile } from './lang-profile.js';
import { reviewOps } from './review.js';
import { config } from './config.js';

const sha1 = (buf: unknown): string => createHash('sha1').update(buf as any).digest('hex');
let txnSeq = 0;

/** sha1 of a file's bytes, or null when it does not exist. */
export function fileHash(abs: string): string | null {
  try {
    return sha1(readFileSync(abs));
  } catch {
    return null;
  }
}

/** The hash a plan recorded for a file it read, or null when it did not exist. */
export function preImageHash(original: Buffer | null): string | null {
  return original ? sha1(original) : null;
}

/**
 * Put already-committed files back to the pre-image they were planned against,
 * newest first. Returns the paths that could not be restored.
 *
 * This is the rollback half of a commit. The journal has already recorded the
 * transaction by the time this runs, so restoring here is idempotent with
 * `recover`: whichever of the two finishes the job, the bytes end up the same.
 */
export function restorePreImages(
  rows: ReadonlyArray<{ abs: string; rel: string; original: Buffer | null }>,
): string[] {
  const failed: string[] = [];
  for (const row of rows) {
    try {
      if (row.original) writeAtomic(row.abs, row.original);
      else if (existsSync(row.abs)) rmSync(row.abs, { force: true });
    } catch {
      failed.push(row.rel);
    }
  }
  return failed;
}

/** A plan that is no longer safe to land: the bytes moved since it was made. */
export interface ApplyConflict {
  path: string;
  /** The pre-image hash the plan was made against, or `absent`. */
  expected: string;
  /** The hash found now, or null when the file is gone. */
  actual: string | null;
  reason: 'changed-since-plan' | 'changed-since-read';
}

/** What `applyOpsToDisk` reports, whether it wrote or refused. */
export interface ApplyResult {
  applied: number;
  dryRun: boolean;
  results: Array<Record<string, unknown>>;
  errors: string[];
  blocked?: boolean;
  journal?: string;
  idempotent?: boolean;
  conflicts?: ApplyConflict[];
}

/**
 * Normalize a caller's pre-image expectations: a `Map` or a plain object of
 * repo-relative path -> sha1 hex. `absent`/`missing`/`none` means "this file
 * must not exist", which is how a create-only plan states its precondition.
 */
function expectationMap(value: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!value) return out;
  const entries: Array<[string, unknown]> = value instanceof Map
    ? [...(value as Map<string, unknown>)]
    : Object.entries(value as Record<string, unknown>);
  for (const [rawPath, rawWant] of entries) {
    if (typeof rawPath !== 'string' || !rawPath) continue;
    const want = String(rawWant ?? '').trim().toLowerCase();
    if (!want) continue;
    const path = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
    out.set(path, want === 'absent' || want === 'missing' || want === 'none' ? 'absent' : want);
  }
  return out;
}

/** Replace exactly one occurrence without interpreting `$` in the replacement. */
function replaceFirst(text: string, needle: string, replacement: string): string {
  const i = text.indexOf(needle);
  if (i < 0) return text;
  return text.slice(0, i) + replacement + text.slice(i + needle.length);
}

/**
 * Resolve a repo-relative path and refuse anything that escapes the root,
 * including through a symlinked ancestor.
 */
export function containedPath(root: string, p: string): string | null {
  const base = resolve(root);
  const abs = resolve(base, p);
  const rel = relative(base, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;

  let probe = abs;
  const tail = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tail.unshift(basename(probe));
    probe = parent;
  }
  let realProbe;
  let realBase;
  try {
    realProbe = realpathSync(probe);
    realBase = realpathSync(base);
  } catch {
    return null;
  }
  const realAbs = tail.length ? resolve(realProbe, ...tail) : realProbe;
  const realRel = relative(realBase, realAbs);
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) return null;
  return abs;
}

/** One file read back from disk, before and after an edit. */
export interface ReadText {
  binary: boolean;
  buf: Buffer;
  text?: string;
  bom?: boolean;
  eol?: string;
}

function detectEol(text: string): string {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > 0 && crlf >= lf ? '\r\n' : '\n';
}

function readTextFile(abs: string): ReadText {
  const buf = readFileSync(abs);
  if (buf.includes(0)) return { binary: true, buf };
  let text = buf.toString('utf8');
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  return { binary: false, buf, text: text.replace(/\r\n?/g, '\n'), bom, eol: detectEol(text) };
}

function encodeText(text: unknown, { bom = false, eol = '\n' }: { bom?: boolean; eol?: string } = {}): string {
  return `${bom ? '\uFEFF' : ''}${String(text).replace(/\n/g, eol)}`;
}

function writeAtomic(abs: string, content: string | Buffer): void {
  mkdirSync(dirname(abs) || '.', { recursive: true });
  const tmp = `${abs}.thaum-${process.pid}-${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, abs);
}

function modeNumber(mode: unknown): number | null {
  if (mode == null) return null;
  const n = parseInt(String(mode).slice(-4), 8);
  return Number.isFinite(n) ? n : null;
}

/* --------------------------------- journal -------------------------------- */

export function journalDir(root: string): string {
  return config.journalDir ? resolve(root, config.journalDir) : join(root, '.thaum');
}

export function journalEntries(root: string): Array<Record<string, any>> {
  const file = join(journalDir(root), 'journal.jsonl');
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function backupBuffer(root: string, buf: Buffer): string {
  const dir = join(journalDir(root), 'backups');
  mkdirSync(dir, { recursive: true });
  const h = sha1(buf);
  const file = join(dir, h);
  if (!existsSync(file)) writeFileSync(file, buf, { mode: 0o600 });
  return h;
}

function appendJournal(root: string, entry: Record<string, any>, prevHash = ''): string {
  const dir = journalDir(root);
  mkdirSync(dir, { recursive: true });
  const body = { ...entry, prev: prevHash };
  const hash = createHash('sha256').update(prevHash + JSON.stringify(body)).digest('hex');
  writeFileSync(join(dir, 'journal.jsonl'), `${JSON.stringify({ ...body, hash })}\n`, { flag: 'a' });
  return hash;
}

/** Walk the journal and check every link in the hash chain. */
export function auditJournal(root: string): {
  ok: boolean;
  entries: number;
  at?: number;
  expected?: string;
  found?: string | null;
  head?: string;
} {
  const entries = journalEntries(root);
  let prev = '';
  for (let i = 0; i < entries.length; i += 1) {
    const { hash, ...body } = entries[i];
    const expect = createHash('sha256').update(prev + JSON.stringify(body)).digest('hex');
    if (hash !== expect) {
      return { ok: false, entries: entries.length, at: i, expected: expect, found: hash || null };
    }
    prev = hash;
  }
  return { ok: true, entries: entries.length, head: prev };
}

/**
 * Latest pre-image per path, read from the content-addressed backups.
 *
 * A backup is the file exactly as it was before our last write, which is the
 * bytes the harness read when the patch was written. That makes it the base of a
 * three-way merge: base = pre-image, current = the file now, desired = the patch.
 * @returns {Map<string, string>} repo-relative path -> file text
 */
export function preImages(root: string, opts: Opts = {}): Map<string, string> {
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Number(opts.limit) : 16;
  const out = new Map();
  const entries = journalEntries(root);
  for (let i = entries.length - 1; i >= 0 && out.size < limit; i -= 1) {
    const e = entries[i];
    if (!e.backup || out.has(e.path)) continue;
    try {
      const buf = readFileSync(join(journalDir(root), 'backups', e.backup));
      if (buf.includes(0)) continue; // binary files are not merge bases
      out.set(e.path, buf.toString('utf8'));
    } catch {
      // A pruned backup is not an error: the hunk simply stays stale.
    }
  }
  return out;
}

/** One replayed journal row: what was recorded against what the ops re-derive. */
export interface ReplayRow {
  txn: string;
  path: string;
  op: string;
  /** The post-image hash the journal recorded, or `absent` for a delete. */
  expected: string;
  /** The hash the recorded transformation produces from the recorded pre-image. */
  replayed: string | null;
  ok: boolean;
  /** Why the row could not be verified, when it could not be. */
  note?: string;
}

/** The result of replaying the journal against its own backups. */
export interface ReplayReport {
  ok: boolean;
  /** The hash chain still validates. */
  chain: boolean;
  txns: number;
  /** Rows whose transformation was re-derived and compared. */
  checked: number;
  /** Rows that could not be verified (missing backup, binary, no ops recorded). */
  skipped: number;
  rows: ReplayRow[];
  /** Files whose current bytes disagree with the last recorded post-image. */
  drift: Array<{ path: string; expected: string; actual: string | null }>;
}

/**
 * Deterministic replay: re-derive every journaled transaction from its recorded
 * pre-image and the recorded ops, then compare the result with the post-image
 * hash the journal claims. Nothing is written.
 *
 * This proves the journal is internally consistent — the transformation it says
 * it ran, run again, still produces what it says it produced. It also reports
 * drift: files whose current bytes disagree with the journal's last record for
 * them, which is what an edit made outside the journal looks like.
 */
export function replayJournal(root: string): ReplayReport {
  const entries = journalEntries(root);
  const chain = auditJournal(root).ok;
  const rows: ReplayRow[] = [];
  const drift: Array<{ path: string; expected: string; actual: string | null }> = [];

  const groups: Array<{ txn: string; rows: Array<Record<string, any>> }> = [];
  for (const e of entries) {
    const txn = String(e.txn ?? '');
    const last = groups[groups.length - 1];
    if (last && last.txn === txn) last.rows.push(e);
    else groups.push({ txn, rows: [e] });
  }

  let checked = 0;
  let skipped = 0;
  const lastByPath = new Map<string, string>();

  for (const group of groups) {
    const recorded = group.rows.find((r) => Array.isArray(r.ops))?.ops as Op[] | undefined;
    for (const row of group.rows) {
      const path = String(row.path ?? '');
      const op = String(row.op ?? '');
      const expected = String(row.outputHash ?? row.after ?? 'absent');
      lastByPath.set(path, expected);

      const skip = (note: string): void => {
        skipped += 1;
        rows.push({ txn: group.txn, path, op, expected, replayed: null, ok: true, note });
      };

      if (!recorded) { skip('no transformation recorded (journal predates provenance)'); continue; }
      if (op === 'move') { skip('a move is replayed by its source row'); continue; }

      // The pre-image the transaction actually saw, straight from its backup.
      let text: string | null = null;
      let bom = false;
      let eol = '\n';
      if (op !== 'create') {
        const name = String(row.backup ?? row.before ?? '');
        let pre: ReadText;
        try {
          pre = readTextFile(join(journalDir(root), 'backups', name));
        } catch {
          skip('pre-image backup is missing, so this row cannot be verified');
          continue;
        }
        if (pre.binary) { skip('binary file; the journal records only its hash'); continue; }
        text = pre.text ?? '';
        bom = pre.bom === true;
        eol = pre.eol || '\n';
      }

      // Apply the recorded ops for this path, in order, exactly as a write would.
      const pathOps = recorded.filter((o) => (o.kind === 'move' ? o.from === path || o.to === path : o.path === path));
      let failure: string | undefined;
      for (const o of pathOps) {
        if (o.kind === 'write' || o.kind === 'add') {
          text = String(o.content ?? '').replace(/\r\n?/g, '\n');
          continue;
        }
        if (o.kind === 'delete') { text = null; continue; }
        if (o.kind !== 'update') { failure = `cannot replay a ${o.kind} op`; break; }
        if (text == null) { failure = 'an update targets a file with no pre-image'; break; }
        const profile = detectProfile(path, text, {});
        let applied = applyOpsToText(text, [o], profile ? { profile } : {});
        // The writer may have needed fuzzy re-anchoring to land this edit; the
        // replay gets the same allowance before its result is called a mismatch.
        if (!applied.ok) applied = applyOpsToText(text, [o], profile ? { profile, fuzzy: true } : { fuzzy: true });
        if (!applied.ok) { failure = `the recorded edit no longer applies: ${applied.reason}`; break; }
        text = applied.text;
      }
      if (failure) {
        rows.push({ txn: group.txn, path, op, expected, replayed: null, ok: false, note: failure });
        continue;
      }

      const replayed = text == null ? null : sha1(Buffer.from(encodeText(text, { bom, eol }), 'utf8'));
      const ok = expected === 'absent' ? replayed == null : replayed === expected;
      checked += 1;
      rows.push({ txn: group.txn, path, op, expected, replayed, ok });
    }
  }

  // Drift: what the worktree holds now versus the journal's last word on it.
  for (const [path, expected] of lastByPath) {
    const actual = fileHash(join(root, path));
    if (expected === 'absent' ? actual != null : actual !== expected) {
      drift.push({ path, expected, actual });
    }
  }

  return {
    ok: chain && rows.every((r) => r.ok) && drift.length === 0,
    chain,
    txns: groups.length,
    checked,
    skipped,
    rows,
    drift,
  };
}

/** Restore the most recent apply transaction (all journal rows sharing a txn). */
export function recoverLast(root: string): {
  txn?: unknown;
  restored: number;
  results: Array<Record<string, unknown>>;
  errors: string[];
} {
  const entries = journalEntries(root);
  if (!entries.length) return { restored: 0, results: [], errors: ['no journal entries to recover'] };
  const txn = entries[entries.length - 1].txn;
  const slice = entries.filter((e) => e.txn === txn).reverse();
  const results: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  for (const e of slice) {
    const abs = containedPath(root, e.path);
    if (!abs) { errors.push(`refusing path outside root: ${e.path}`); continue; }
    if (!e.backup) {
      if (existsSync(abs)) { rmSync(abs, { force: true }); results.push({ path: e.path, action: 'removed' }); }
      continue;
    }
    const file = join(journalDir(root), 'backups', e.backup);
    if (!existsSync(file)) { errors.push(`missing backup ${e.backup} for ${e.path}`); continue; }
    mkdirSync(dirname(abs) || '.', { recursive: true });
    writeAtomic(abs, readFileSync(file));
    results.push({ path: e.path, action: 'restored' });
  }
  return { txn, restored: results.length, results, errors };
}

/* ----------------------------------- lock --------------------------------- */

function withLock<T>(root: string, fn: () => T): T {
  const dir = journalDir(root);
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Create the lock atomically WITH its pid: write a private temp file, then
    // hard-link it into place. A racing process either sees no lock or sees a
    // complete one, so a half-written lock can no longer be stolen.
    const tmp = `${lock}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      writeFileSync(tmp, String(process.pid));
      try {
        linkSync(tmp, lock);
      } finally {
        try { unlinkSync(tmp); } catch { /* temp already gone */ }
      }
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* temp already gone */ }
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let pid = 0;
      let readable = false;
      try {
        const raw = readFileSync(lock, 'utf8').trim();
        if (/^\d+$/.test(raw)) { pid = Number(raw); readable = true; }
      } catch { readable = false; }
      let alive = false;
      if (readable && pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch (e) {
          alive = (e as NodeJS.ErrnoException).code === 'EPERM';
        }
      }
      // An unreadable or empty lock is treated as held, never stolen.
      if (!readable || alive) {
        throw new Error(`another apply is running in ${root}${readable ? ` (pid ${pid})` : ''}`);
      }
      try { unlinkSync(lock); } catch { /* stale lock already gone */ }
      continue;
    }
    try {
      return fn();
    } finally {
      try { unlinkSync(lock); } catch { /* lock already released */ }
    }
  }
  throw new Error('could not acquire the apply lock');
}

/* ---------------------------------- apply --------------------------------- */

/**
 * Results for a patch that already landed: the same ops hash exists in the
 * journal and every file that transaction wrote still holds exactly those bytes.
 * Anything else (a file changed underneath, a missing row) falls through to a
 * real apply, so a replay can never mask drift.
 */
function replayOf(root: string, idem: unknown): Array<Record<string, unknown>> | null {
  if (!idem) return null;
  const entries = journalEntries(root);
  let at = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].idem === idem) { at = i; break; }
  }
  if (at < 0) return null;
  const txn = entries[at].txn;
  const results: Array<Record<string, unknown>> = [];
  for (const row of entries.filter((e) => e.txn === txn)) {
    const abs = containedPath(root, row.path);
    if (!abs) return null;
    if (row.after == null) {
      if (existsSync(abs)) return null;
    } else {
      try {
        if (sha1(readFileSync(abs)) !== row.after) return null;
      } catch {
        return null;
      }
    }
    results.push({ kind: row.op === 'delete' ? 'delete' : 'update', path: row.path, action: 'already-applied' });
  }
  return results.length ? results : null;
}

/**
 * @returns {{applied:number, dryRun:boolean, results:Array, errors:string[], blocked?:boolean, journal?:string}}
 */
/** One file's state as an apply transaction walks the ops. */
interface FileState {
  abs: string;
  original: Buffer | null;
  binary: boolean;
  text: string | null;
  bom: boolean;
  eol: string;
  deleted: boolean;
  mode: number | null;
  /** Set once a staged temp file exists for this path. */
  tmp?: string;
}

export function applyOpsToDisk(ops: readonly Op[], opts: Opts = {}): ApplyResult {
  const {
    root = process.cwd(), dryRun = false, force = false, review = false, fuzzy = false,
  } = opts;
  // Provenance: who asked for this transaction, which request it came from, and
  // (for an undo) which earlier transaction this one is the inverse of.
  const actor = String(opts.actor ?? 'unknown');
  const request = opts.request == null ? null : String(opts.request);
  const parents: string[] = Array.isArray(opts.parents) ? opts.parents.map((p: unknown) => String(p)) : [];
  const rootAbs = resolve(root);
  const results: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  const state = new Map<string, FileState>();
  const touched: string[] = [];

  const getState = (abs: string): FileState => {
    if (state.has(abs)) return state.get(abs) as FileState;
    if (existsSync(abs)) {
      const read = readTextFile(abs);
      const st: FileState = {
        abs,
        original: read.buf,
        binary: read.binary,
        text: read.text ?? null,
        bom: read.bom ?? false,
        eol: read.eol ?? '\n',
        deleted: false,
        mode: null,
      };
      state.set(abs, st);
      return st;
    }
    const st: FileState = {
      abs, original: null, binary: false, text: null, bom: false, eol: '\n', deleted: false, mode: null,
    };
    state.set(abs, st);
    return st;
  };

  const mark = (st: FileState): void => {
    if (!touched.includes(st.abs)) touched.push(st.abs);
  };

  // Optimistic concurrency control. A plan is only allowed to land if the file
  // still holds the bytes the plan was made against: another agent, an editor or
  // a second `thaum apply` may have moved the file since, and silently
  // overwriting that is the one failure a journal cannot repair.
  const conflicts: ApplyConflict[] = [];
  const blocked = (list: ApplyConflict[]): ApplyResult => ({
    applied: 0,
    dryRun,
    results: [],
    errors: list.map((c) => `CONFLICT ${c.path}: expected ${c.expected}, found ${c.actual ?? '(absent)'}; nothing was written`),
    blocked: true,
    conflicts: list,
  });

  for (const [rel, expected] of expectationMap(opts.expectHashes)) {
    const abs = containedPath(rootAbs, rel);
    const actual = abs ? fileHash(abs) : null;
    const stale = expected === 'absent' ? actual != null : actual !== expected;
    if (stale) conflicts.push({ path: rel, expected, actual, reason: 'changed-since-plan' });
  }
  if (conflicts.length) return blocked(conflicts);

  if (review) {
    const report = reviewOps(ops, {});
    if (!report.ok) {
      return {
        applied: 0,
        dryRun,
        results: [],
        errors: report.issues.filter((i) => i.level === 'error').map((i) => i.message),
        blocked: true,
      };
    }
  }

  for (const op of ops || []) {
    const primary = op.kind === 'move' ? op.from : op.path;
    if (!primary) { errors.push(`operation ${op.kind} has no path`); continue; }
    const abs = containedPath(rootAbs, primary);
    if (!abs) { errors.push(`refusing path outside root: ${primary}`); continue; }

    if (op.kind === 'add' || op.kind === 'write') {
      const st = getState(abs);
      if (st.binary) { errors.push(`${op.path} is a binary file; refusing to write`); continue; }
      if (op.kind === 'add' && st.original && !force) {
        errors.push(`${op.path} already exists; use force to overwrite an existing file`);
        continue;
      }
      st.text = String(op.content ?? '');
      st.deleted = false;
      st.mode = modeNumber(op.mode);
      mark(st);
      results.push({ kind: op.kind, path: op.path, action: op.kind === 'add' && !st.original ? 'create' : 'write' });
      continue;
    }

    if (op.kind === 'delete') {
      const st = getState(abs);
      if (st.original == null) { errors.push(`cannot delete ${op.path}: file does not exist`); continue; }
      st.text = null;
      st.deleted = true;
      mark(st);
      results.push({ kind: 'delete', path: op.path, action: 'delete' });
      continue;
    }

    if (op.kind === 'move') {
      const toAbs = containedPath(rootAbs, op.to);
      if (!toAbs) { errors.push(`refusing move target outside root: ${op.to}`); continue; }
      const from = getState(abs);
      const to = getState(toAbs);
      if (from.original == null) { errors.push(`cannot move ${primary}: file does not exist`); continue; }
      if (to.original && !force) { errors.push(`move target ${op.to} already exists; use force to overwrite`); continue; }
      to.text = from.text;
      to.deleted = false;
      to.bom = from.bom;
      to.eol = from.eol;
      to.mode = from.mode;
      from.text = null;
      from.deleted = true;
      mark(from);
      mark(to);
      results.push({ kind: 'move', from: primary, to: op.to, action: 'rename' });
      continue;
    }

    if (op.kind === 'update') {
      const st = getState(abs);
      if (st.binary) { errors.push(`${op.path} is a binary file; refusing to edit`); continue; }
      if (st.original == null) {
        if (dryRun) { results.push({ kind: 'update', path: op.path, action: 'would-edit', missing: true }); continue; }
        errors.push(`cannot update ${op.path}: file does not exist`);
        continue;
      }
      let text = st.text ?? '';
      let changed = 0;
      let already = 0;
      const profile = detectProfile(op.path, text, opts);
      const anchorOpts = profile ? { fuzzy, profile } : { fuzzy };
      if (op.modeChange?.new) {
        const mode = modeNumber(op.modeChange.new);
        if (mode != null) { st.mode = mode; mark(st); }
      }
      for (const h of op.hunks || []) {
        const old = hunkOld(h);
        const want = hunkNew(h);
        if (old === want && !h.atEof) continue;

        if (!old && h.atEof) {
          const re = reanchorHunk(text, h, anchorOpts);
          if (!re) { errors.push(`cannot apply the end-of-file append to ${op.path}`); continue; }
          const rebuilt = { ...h, changes: re.changes };
          const a = hunkOld(rebuilt);
          const b = hunkNew(rebuilt);
          if (a === b) { already += 1; continue; }
          text = text.split(a).join(b);
          changed += 1;
          continue;
        }
        if (!old) { errors.push(`cannot apply a context-free insertion to ${op.path} without a patch tool or line numbers`); continue; }

        const loc = locate(text, old, anchorOpts);
        if (loc.count === 0) {
          if (want && locate(text, want, anchorOpts).count >= 1) {
            already += 1;
            results.push({ kind: 'update', path: op.path, action: 'already-applied' });
            continue;
          }
          const re = reanchorHunk(text, h, anchorOpts);
          if (!re) { errors.push(`oldString not found in ${op.path}`); continue; }
          const rebuilt = { ...h, changes: re.changes };
          const a = hunkOld(rebuilt);
          const b = hunkNew(rebuilt);
          if (a === b) { already += 1; continue; }
          text = text.split(a).join(b);
          changed += 1;
          continue;
        }
        if (loc.count > 1 && op.replaceAll !== true) {
          const re = reanchorHunk(text, h, anchorOpts);
          if (!re) {
            errors.push(`oldString matches ${loc.count} regions in ${op.path}; mark the patch replaceAll to change all of them`);
            continue;
          }
          const rebuilt = { ...h, changes: re.changes };
          const a = hunkOld(rebuilt);
          const b = hunkNew(rebuilt);
          if (a === b) { already += 1; continue; }
          text = text.split(a).join(b);
          changed += 1;
          continue;
        }
        const before = text;
        text = op.replaceAll === true ? text.split(old).join(want) : replaceFirst(text, old, want);
        if (text === before) { already += 1; continue; }
        changed += 1;
      }
      if (changed) {
        st.text = text;
        mark(st);
        results.push({ kind: 'update', path: op.path, action: 'edit', hunks: changed });
      } else if (already && !results.some((r) => r.path === op.path && r.action === 'already-applied')) {
        results.push({ kind: 'update', path: op.path, action: 'already-applied' });
      }
      continue;
    }

    errors.push(`unknown operation kind: ${(op as Op).kind}`);
  }

  const applied = results.filter((r) => r.action !== 'already-applied' && r.action !== 'would-edit').length;
  if (errors.length || dryRun) return { applied, dryRun, results, errors };

  const journalPath = join(journalDir(rootAbs), 'journal.jsonl');
  // Hash of the ops themselves: an agent that retries the same patch is
  // recognized as already applied at the transaction level, instead of writing a
  // duplicate transaction (and a duplicate backup) on every retry.
  const idem = sha1(JSON.stringify(ops || []));
  const txn = `${Date.now().toString(36)}-${process.pid}-${(++txnSeq).toString(36)}`;
  let commitFailure: string | null = null;
  let replayed: ApplyResult | null = null;

  withLock(rootAbs, () => {
    // The replay check happens under the lock: two concurrent retries of the
    // same patch must not both pass it before either journaled the transaction.
    const replay = replayOf(rootAbs, idem);
    if (replay) {
      replayed = {
        applied: 0, dryRun: false, results: replay, errors: [], idempotent: true, journal: journalPath,
      };
      return;
    }
    const existing = journalEntries(rootAbs);
    let prevHash = existing.length ? String(existing[existing.length - 1].hash || '') : '';
    // Non-deleted files first, deletions last, so a crash leaves extra files
    // rather than a hole. Every row carries the same txn id.
    const ordered = [...touched].sort(
      (a, b) => Number(state.get(a)?.deleted ?? false) - Number(state.get(b)?.deleted ?? false),
    );

/** One staged file write in a transaction: staged first, then renamed. */
interface PlanRow {
  abs: string;
  rel: string;
  st: FileState;
  nextBuf: Buffer | null;
  tmp?: string;
}

    const plan: PlanRow[] = [];
    for (const abs of ordered) {
      const st = state.get(abs);
      if (!st) continue;
      const rel = relative(rootAbs, abs).replace(/\\/g, '/');
      if (st.deleted) { plan.push({ abs, rel, st, nextBuf: null }); continue; }
      const nextBuf = Buffer.from(encodeText(st.text ?? '', { bom: st.bom, eol: st.eol }), 'utf8');
      if (st.original && st.original.equals(nextBuf)) continue;
      plan.push({ abs, rel, st, nextBuf });
    }

    // The read that produced the plan happened before this lock was taken; that
    // window is exactly where a concurrent writer hides. Compare what is on disk
    // now with the bytes the plan was computed from, and refuse the whole
    // transaction if anything moved. Nothing is staged or journaled yet.
    for (const p of plan) {
      const current = fileHash(p.abs);
      const recorded = preImageHash(p.st.original);
      if (current !== recorded) {
        conflicts.push({ path: p.rel, expected: recorded ?? 'absent', actual: current, reason: 'changed-since-read' });
      }
    }
    if (conflicts.length) return;

    // Phase 1: stage every new body next to its target. Nothing in the worktree
    // changes until all of them are staged, so a failure here (disk full, a
    // permission, a name collision) leaves the tree exactly as it was instead of
    // half-applied.
    const staged = [];
    try {
      for (const p of plan) {
        if (!p.nextBuf) continue;
        mkdirSync(dirname(p.abs) || '.', { recursive: true });
        const tmp = `${p.abs}.thaum-${process.pid}-${Date.now()}.tmp`;
        p.tmp = tmp;
        writeFileSync(tmp, p.nextBuf);
        staged.push(p);
      }
    } catch (err) {
      for (const s of staged) {
        if (s.tmp) { try { rmSync(s.tmp, { force: true }); } catch { /* temp already gone */ } }
      }
      throw err;
    }

    // Phase 2: journal the whole transaction, then move everything into place.
    // Every row of one transaction shares a timestamp, an actor and a request,
    // and states the content hash on both sides of the change: `before`/`backup`
    // already carry the pre-image hash, `inputHash`/`outputHash` say so under the
    // names a reader of the provenance looks for.
    const at = new Date().toISOString();
    let firstRow = true;
    for (const p of plan) {
      const backup = p.st.original ? backupBuffer(rootAbs, p.st.original) : null;
      const after = p.nextBuf ? sha1(p.nextBuf) : null;
      prevHash = appendJournal(rootAbs, {
        txn,
        idem,
        at,
        op: p.nextBuf ? (p.st.original ? 'write' : 'create') : 'delete',
        path: p.rel,
        before: backup,
        after,
        backup,
        mode: p.st.mode,
        actor,
        request,
        inputHash: backup ?? 'absent',
        outputHash: after ?? 'absent',
        ...(parents.length ? { parents } : {}),
        // The transformation itself, recorded once per transaction so a replay
        // can re-derive the post-image instead of merely trusting it.
        ...(firstRow ? { ops: ops || [] } : {}),
      }, prevHash);
      firstRow = false;
    }
    // The moves themselves are all-or-nothing: if one fails, the ones already
    // done go back to their pre-image. The journal has been written by now, so
    // `thaum recover` can finish any file this could not restore.
    const committed: PlanRow[] = [];
    try {
      for (const p of plan) {
        if (!p.nextBuf) { if (existsSync(p.abs)) rmSync(p.abs, { force: true }); committed.push(p); continue; }
        if (!p.tmp) throw new Error(`staged write for ${p.rel} has no temp file`);
        renameSync(p.tmp, p.abs);
        committed.push(p);
        if (p.st.mode != null) {
          try { chmodSync(p.abs, p.st.mode); } catch { /* chmod is best-effort on some filesystems */ }
        }
      }
    } catch (err) {
      const unrestored = restorePreImages(
        [...committed].reverse().map((p) => ({ abs: p.abs, rel: p.rel, original: p.st.original })),
      );
      for (const p of plan) {
        if (p.tmp && !committed.includes(p)) { try { rmSync(p.tmp, { force: true }); } catch { /* already gone */ } }
      }
      commitFailure = unrestored.length
        ? `${(err as Error).message}; could not restore ${unrestored.join(', ')} — run \`thaum recover\` to restore from the journal`
        : `${(err as Error).message}; rolled back ${committed.length} file(s), nothing was left half-applied`;
    }
  });

  if (replayed) return replayed;
  if (conflicts.length) return blocked(conflicts);
  if (commitFailure) {
    return {
      applied: 0, dryRun: false, results: [], errors: [commitFailure], blocked: true, journal: journalPath,
    };
  }

  return { applied, dryRun, results, errors, journal: journalPath };
}

export { detectEol, encodeText };
