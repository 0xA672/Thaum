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
  chmodSync, realpathSync, unlinkSync, linkSync, lstatSync, openSync, fsyncSync, closeSync,
} from 'node:fs';
import { resolve, dirname, relative, isAbsolute, basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { applyOpsToText } from './anchors.js';
import { indexOf } from './file-index.js';
import {
  resolveHunk, applyResolution, type ResolvePolicy,
} from './hunk-resolution.js';
import { detectProfile } from './lang-profile.js';
import { reviewOps } from './review.js';
import {
  journalDir, journalEntries, auditJournal, readJournal, appendJournal, lookupIdem, recordIdem,
} from './journal.js';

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

/** Layer the file's language profile onto a resolution policy. */
function withProfilePolicy(policy: ResolvePolicy, path: string, text: string, opts: Opts): ResolvePolicy {
  const profile = detectProfile(path, text, opts);
  return profile ? { ...policy, profile } : policy;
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

/**
 * Replace a file's bytes atomically.
 *
 * Three things the naive write-temp-then-rename gets wrong, all fixed here:
 *
 *   * a symlinked target is *replaced by* the rename, so the link's target is
 *     never updated and the link is lost — resolve it first and write the
 *     target, which `containedPath` already validated through `realpath`;
 *   * the new file is created with the process umask, so 0755 or 0600 silently
 *     became 0644 on every edit — carry the original mode across;
 *   * a rename can be durable while the data behind it is not — fsync the temp
 *     before the rename and the directory after it.
 */
function writeAtomic(abs: string, content: string | Buffer, mode?: number | null): void {
  mkdirSync(dirname(abs) || '.', { recursive: true });
  let target = abs;
  let originalMode = mode ?? null;
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) target = realpathSync(abs);
    if (originalMode == null) originalMode = statModeOf(target);
  } catch { /* target does not exist yet: nothing to preserve */ }

  const tmp = `${target}.thaum-${process.pid}-${Date.now()}.tmp`;
  const fd = openSync(tmp, 'w', originalMode == null ? 0o666 : originalMode);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (originalMode != null) {
    try { chmodSync(tmp, originalMode); } catch { /* best effort: ownership */ }
  }
  renameSync(tmp, target);
  try {
    const dirFd = openSync(dirname(target) || '.', 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch { /* directory fsync is best effort on some platforms */ }
}

/**
 * Read a file mode from anything a caller might hand us: a number (either a
 * plain permission mask or a full `fs.Stats.mode` like 33188), an octal string
 * ("0755", "755", "100644"), or an `op.modeChange` payload.
 *
 * The old implementation sliced the last four *decimal* digits and re-parsed
 * them as octal, so a stat mode 33188 became "3188" and parsed as 0o310 — a
 * permission change nobody asked for.
 */
export function modeNumber(mode: unknown): number | null {
  if (mode == null || mode === '') return null;
  if (typeof mode === 'number' && Number.isFinite(mode)) {
    return mode & 0o7777;
  }
  const text = String(mode).trim().replace(/^0o/i, '');
  if (!/^[0-7]+$/.test(text)) return null;
  // A full stat mode in octal ("100644") carries the file-type bits in its
  // leading digit; the permission mask is what we want.
  const n = parseInt(text.length > 4 ? text.slice(-4) : text, 8);
  return Number.isFinite(n) ? n : null;
}

/**
 * Where a write to `abs` must actually land.
 *
 * `rename` replaces a symlink with a regular file, so writing to a linked path
 * used to silently destroy the link and leave its target untouched.
 * `containedPath` has already validated the *resolved* target, so following the
 * link here stays inside the root.
 */
function resolveWriteTarget(abs: string): string {
  try {
    if (lstatSync(abs).isSymbolicLink()) return realpathSync(abs);
  } catch {
    // Does not exist: there is no link to follow.
  }
  return abs;
}

/** Permission bits of an existing path, or null when it cannot be stat'ed. */
function statModeOf(abs: string): number | null {
  try {
    return lstatSync(abs).mode & 0o7777;
  } catch {
    return null;
  }
}

/* --------------------------------- journal -------------------------------- */

export { journalDir, journalEntries, auditJournal };

function backupBuffer(root: string, buf: Buffer): string {
  const dir = join(journalDir(root), 'backups');
  mkdirSync(dir, { recursive: true });
  const h = sha1(buf);
  const file = join(dir, h);
  if (!existsSync(file)) writeFileSync(file, buf, { mode: 0o600 });
  return h;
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
  const out = new Map<string, string>();
  const { entries } = readJournal(root);
  for (let i = entries.length - 1; i >= 0 && out.size < limit; i -= 1) {
    const e = entries[i];
    if (!e.backup || out.has(String(e.path))) continue;
    try {
      const buf = readFileSync(join(journalDir(root), 'backups', String(e.backup)));
      if (buf.includes(0)) continue; // binary files are not merge bases
      out.set(String(e.path), buf.toString('utf8'));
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
  /** Lines of the journal that could not be read. Never silent. */
  errors: Array<{ file: string; line: number; reason: string }>;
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
  const read = readJournal(root);
  const entries = read.entries;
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
    errors: read.errors,
  };
}

/**
 * Restore the most recent apply transaction (all journal rows sharing a txn).
 *
 * Recovery refuses to clobber work it did not write. If a restored file's bytes
 * no longer match the post-image the journal recorded for it, something edited
 * that file *after* the transaction, and restoring would silently discard it —
 * so the row is reported as `drift` and left alone unless `force` is set. This is
 * the same optimistic-concurrency rule `apply` already enforces; running it
 * inconsistently here was a data-loss path disguised as a recovery command.
 */
export function recoverLast(root: string, opts: Opts = {}): {
  txn?: unknown;
  restored: number;
  results: Array<Record<string, unknown>>;
  errors: string[];
  drift: Array<{ path: string; expected: string | null; actual: string | null }>;
  forced: boolean;
} {
  const force = opts.force === true;
  const read = readJournal(root);
  const entries = read.entries;
  const drift: Array<{ path: string; expected: string | null; actual: string | null }> = [];
  // A journal we cannot fully read may not end where we think it ends, so the
  // "last transaction" is not a fact we can act on. Refuse rather than restore a
  // pre-image from a log with holes in it.
  if (read.errors.length && !force) {
    return {
      restored: 0,
      results: [],
      errors: [`the journal could not be read (${read.errors.length} bad line(s), first at line ${read.errors[0].line}); refusing to recover rather than restore from a log with holes in it — run \`thaum audit\`, then re-run with force if you are sure`],
      drift,
      forced: false,
    };
  }
  if (!entries.length) {
    return { restored: 0, results: [], errors: ['no journal entries to recover'], drift, forced: force };
  }
  const txn = entries[entries.length - 1].txn;
  const slice = entries.filter((e) => e.txn === txn).reverse();
  const results: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  for (const e of slice) {
    const abs = containedPath(root, String(e.path));
    if (!abs) { errors.push(`refusing path outside root: ${e.path}`); continue; }
    const recordedAfter = e.after == null ? null : String(e.after);
    const actual = fileHash(abs);
    const moved = recordedAfter === null ? actual != null : actual !== recordedAfter;
    if (moved && !force) {
      drift.push({ path: String(e.path), expected: recordedAfter, actual });
      errors.push(`${e.path} changed since that transaction (expected ${recordedAfter ?? '(absent)'}, found ${actual ?? '(absent)'}); refusing to overwrite newer work — re-run with force to roll it back anyway`);
      continue;
    }
    if (moved) drift.push({ path: String(e.path), expected: recordedAfter, actual });
    if (!e.backup) {
      if (existsSync(abs)) { rmSync(abs, { force: true }); results.push({ path: e.path, action: 'removed' }); }
      continue;
    }
    const file = join(journalDir(root), 'backups', String(e.backup));
    if (!existsSync(file)) { errors.push(`missing backup ${e.backup} for ${e.path}`); continue; }
    mkdirSync(dirname(abs) || '.', { recursive: true });
    const rowMode = modeNumber(e.mode);
    writeAtomic(abs, readFileSync(file), rowMode);
    results.push({ path: e.path, action: 'restored' });
  }
  return { txn, restored: results.length, results, errors, drift, forced: force };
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
function replayOf(root: string, idem: unknown, loaded?: ReadonlyArray<Record<string, any>>): Array<Record<string, unknown>> | null {
  if (!idem) return null;
  // The side index answers this in one small read; the journal scan is only the
  // fallback for a journal written before the index existed.
  const indexed = lookupIdem(root, String(idem));
  const entries = loaded ?? readJournal(root).entries;
  let at = -1;
  if (indexed) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (String(entries[i].txn ?? '') === indexed.txn) { at = i; break; }
    }
  }
  if (at < 0) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i].idem === idem) { at = i; break; }
    }
  }
  if (at < 0) return null;
  const txn = entries[at].txn;
  const results: Array<Record<string, unknown>> = [];
  for (const row of entries.filter((e) => e.txn === txn)) {
    const abs = containedPath(root, String(row.path ?? ''));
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

  // A target we cannot read is an error for that op, not a crash for the whole
  // run: a directory, a permission error or a FIFO used to escape as an
  // exception with a stack trace instead of the documented `errors` contract.
  const getState = (abs: string): FileState | null => {
    if (state.has(abs)) return state.get(abs) as FileState;
    if (existsSync(abs)) {
      let read: ReadText;
      try {
        read = readTextFile(abs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        errors.push(`cannot read ${relative(rootAbs, abs) || abs}: ${code === 'EISDIR' ? 'it is a directory' : code || (err as Error).message}`);
        return null;
      }
      const st: FileState = {
        abs,
        original: read.buf,
        binary: read.binary,
        text: read.text ?? null,
        bom: read.bom ?? false,
        eol: read.eol ?? '\n',
        deleted: false,
        // The bytes are not the only thing a write must preserve: a 0755 script
        // or a 0600 key would come back 0644 because the temp file was created
        // with the process umask.
        mode: statModeOf(abs),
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
      if (!st) continue;
      if (st.binary) { errors.push(`${op.path} is a binary file; refusing to write`); continue; }
      if (op.kind === 'add' && st.original && !force) {
        errors.push(`${op.path} already exists; use force to overwrite an existing file`);
        continue;
      }
      st.text = String(op.content ?? '');
      st.deleted = false;
      const declared = modeNumber(op.mode);
      if (declared != null) st.mode = declared;
      mark(st);
      results.push({ kind: op.kind, path: op.path, action: op.kind === 'add' && !st.original ? 'create' : 'write' });
      continue;
    }

    if (op.kind === 'delete') {
      const st = getState(abs);
      if (!st) continue;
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
      if (!from || !to) continue;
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
      if (!st) continue;
      if (st.binary) { errors.push(`${op.path} is a binary file; refusing to edit`); continue; }
      if (st.original == null) {
        if (dryRun) { results.push({ kind: 'update', path: op.path, action: 'would-edit', missing: true }); continue; }
        errors.push(`cannot update ${op.path}: file does not exist`);
        continue;
      }
      let text = st.text ?? '';
      let changed = 0;
      let already = 0;
      if (op.modeChange?.new) {
        const mode = modeNumber(op.modeChange.new);
        if (mode != null) { st.mode = mode; mark(st); }
      }
      for (const h of op.hunks || []) {
        // One index per hunk application: the text may change under us, and the
        // index is what makes the *next* hunk cost nothing.
        const index = indexOf(text);
        const policy: ResolvePolicy = {
          ...(fuzzy ? { fuzzy: true } : {}),
          ...(Number.isFinite(h.startOld) ? { startOld: Number(h.startOld) } : {}),
          replaceAll: op.replaceAll === true,
        };
        const withProfile = withProfilePolicy(policy, op.path ?? '', text, opts);
        const res = resolveHunk(index, h, withProfile);
        const out = applyResolution(index, res, { replaceAll: op.replaceAll === true });
        if (!out.ok) {
          // The refusal text is part of the error contract; the *decision* is
          // the resolution's, not a re-derivation here.
          if (res.kind === 'ambiguous') {
            errors.push(op.replaceAll === true
              ? `oldString matches ${res.count} regions in ${op.path}`
              : `oldString matches ${res.count} regions in ${op.path}; mark the patch replaceAll to change all of them`);
          } else if (res.kind === 'context-free') {
            errors.push(`cannot apply a context-free insertion to ${op.path} without a patch tool or line numbers`);
          } else if (res.kind === 'eof-append') {
            errors.push(`cannot apply the end-of-file append to ${op.path}`);
          } else {
            errors.push(`oldString not found in ${op.path}`);
          }
          continue;
        }
        if (out.changed) { text = out.text; changed += 1; }
        else {
          already += 1;
          if (res.kind === 'already-applied') {
            results.push({ kind: 'update', path: op.path, action: 'already-applied' });
          }
        }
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
  let journalBlocked: string | null = null;

  withLock(rootAbs, () => {
    // One read of the journal per transaction, not four: the rows are needed for
    // the replay check, for the chain head, and for nothing else. A read error is
    // fatal here — a journal we cannot parse is not a journal that says "nothing
    // was applied yet", and applying on top of it would fork the provenance.
    const read = readJournal(rootAbs);
    if (read.errors.length) {
      const first = read.errors[0];
      journalBlocked = `the journal at ${journalPath} could not be read (${first.file}:${first.line}: ${first.reason}); refusing to apply on top of a journal that does not verify. Run \`thaum audit\` and repair or archive it first`;
      return;
    }
    // The replay check happens under the lock: two concurrent retries of the
    // same patch must not both pass it before either journaled the transaction.
    const replay = replayOf(rootAbs, idem, read.entries);
    if (replay) {
      replayed = {
        applied: 0, dryRun: false, results: replay, errors: [], idempotent: true, journal: journalPath,
      };
      return;
    }
    const existing = read.entries;
    let prevHash = existing.length ? String(existing[existing.length - 1].hash || '') : '';
    // Non-deleted files first, deletions last, so a crash leaves extra files
    // rather than a hole. Every row carries the same txn id.
    const ordered = [...touched].sort(
      (a, b) => Number(state.get(a)?.deleted ?? false) - Number(state.get(b)?.deleted ?? false),
    );

/** One staged file write in a transaction: staged first, then renamed. */
interface PlanRow {
  abs: string;
  /** Where the bytes actually go (the symlink's target when there is one). */
  target: string;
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
      const target = st.original ? resolveWriteTarget(abs) : abs;
      if (st.deleted) { plan.push({ abs, target, rel, st, nextBuf: null }); continue; }
      const nextBuf = Buffer.from(encodeText(st.text ?? '', { bom: st.bom, eol: st.eol }), 'utf8');
      if (st.original && st.original.equals(nextBuf)) continue;
      plan.push({ abs, target, rel, st, nextBuf });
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
        mkdirSync(dirname(p.target) || '.', { recursive: true });
        const tmp = `${p.target}.thaum-${process.pid}-${Date.now()}.tmp`;
        p.tmp = tmp;
        // Stage with the mode the file already had, and fsync before the rename:
        // a rename can be durable while the bytes behind it are not.
        const fd = openSync(tmp, 'w', p.st.mode == null ? 0o666 : p.st.mode);
        try {
          writeFileSync(fd, p.nextBuf);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        if (p.st.mode != null) {
          try { chmodSync(tmp, p.st.mode); } catch { /* best effort: ownership */ }
        }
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
    // The idempotency index is written once per transaction, after the rows it
    // names, so a crash between the two only costs a fallback scan.
    recordIdem(rootAbs, String(idem), txn);
    // The moves themselves are all-or-nothing: if one fails, the ones already
    // done go back to their pre-image. The journal has been written by now, so
    // `thaum recover` can finish any file this could not restore.
    const committed: PlanRow[] = [];
    try {
      for (const p of plan) {
        if (!p.nextBuf) { if (existsSync(p.target)) rmSync(p.target, { force: true }); committed.push(p); continue; }
        if (!p.tmp) throw new Error(`staged write for ${p.rel} has no temp file`);
        renameSync(p.tmp, p.target);
        committed.push(p);
        if (p.st.mode != null) {
          try { chmodSync(p.target, p.st.mode); } catch { /* chmod is best-effort on some filesystems */ }
        }
      }
    } catch (err) {
      const unrestored = restorePreImages(
        [...committed].reverse().map((p) => ({ abs: p.target, rel: p.rel, original: p.st.original })),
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
  if (journalBlocked) {
    return { applied: 0, dryRun: false, results: [], errors: [journalBlocked], blocked: true, journal: journalPath };
  }
  if (conflicts.length) return blocked(conflicts);
  if (commitFailure) {
    return {
      applied: 0, dryRun: false, results: [], errors: [commitFailure], blocked: true, journal: journalPath,
    };
  }

  return { applied, dryRun, results, errors, journal: journalPath };
}

export { detectEol, encodeText };
