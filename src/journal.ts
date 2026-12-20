// The provenance journal: an append-only, hash-chained JSONL log of every
// transaction the applier ever committed, plus a content-addressed backup per
// pre-image.
//
// Three properties matter, in this order:
//
//   1. **It never fails open.** A journal that cannot be read is not an empty
//      journal. `readJournal` reports every unparsable line it found and keeps
//      the good ones; `auditJournal` fails on a read error instead of cheerfully
//      reporting `ok` for zero entries. A crash-truncated *final* line is the one
//      tolerated case, and it is reported as a tail rather than as corruption.
//
//   2. **Appending is O(1) in the journal's length.** The log only ever grows, so
//      re-reading and re-parsing all of it on every transaction made the cost of
//      an edit quadratic over a project's life. The active file rotates into
//      `segments/` at a fixed row count, `head.json` carries the chain head and
//      the active row count, and `idem.jsonl` is a small side index so the
//      idempotency check does not have to parse every historical op payload.
//
//   3. **Durability before acknowledgement.** Rows are fsync'd before the commit
//      reports success, and the head is replaced atomically. The log must be on
//      disk before the data it describes is.

import {
  readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, readdirSync,
  openSync, fsyncSync, closeSync, statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { config } from './config.js';

/** The directory holding the journal, backups and index for one repo root. */
export function journalDir(root: string): string {
  return config.journalDir ? resolve(root, config.journalDir) : join(root, '.thaum');
}

/**
 * One journal row. Deliberately `any`-valued: rows are JSON read back from disk,
 * and their fields have changed shape across releases (a row written by 1.4 has
 * no `ops`, a 1.5 row has `inputHash`), so readers must tolerate both rather than
 * pretend the on-disk format is a closed type.
 */
export type JournalRow = Record<string, any>;

export interface JournalRead {
  entries: JournalRow[];
  /** Lines that could not be parsed, with their origin. Never silently dropped. */
  errors: Array<{ file: string; line: number; reason: string }>;
  /** The active file's last line was cut off mid-write: a crash tail, not damage. */
  truncatedTail: boolean;
  /** Files that contributed entries, oldest first. */
  files: string[];
}

export interface JournalHead {
  version: 1;
  /** Rows in the active file. */
  active: number;
  /** Total rows across sealed segments + active. */
  entries: number;
  /** The chain head after the last append. */
  hash: string;
}

/** Rows per active file before it is sealed into `segments/`. */
const DEFAULT_SEGMENT_ROWS = 5000;

/** Read at use, so a test (or a very small repo) can pick the rotation point. */
function segmentRows(): number {
  const raw = Number(config.journalSegmentRows);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_SEGMENT_ROWS;
}

const ACTIVE = 'journal.jsonl';
const SEGMENTS = 'segments';
const HEAD = 'head.json';
const IDEM = 'idem.jsonl';

function segmentsDir(root: string): string {
  return join(journalDir(root), SEGMENTS);
}

/** Sealed segment files, oldest first (they are named with a zero-padded index). */
function segmentFiles(root: string): string[] {
  const dir = segmentsDir(root);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((f) => /^\d+\.jsonl$/.test(f))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** Write bytes and fsync them: a rename over un-fsynced data can land empty. */
function writeDurable(file: string, data: string | Buffer): void {
  const fd = openSync(file, 'w');
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Append a line and fsync the file it went into. */
function appendDurable(file: string, line: string): void {
  const fd = openSync(file, 'a');
  try {
    writeFileSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read one JSONL file, reporting every bad line instead of collapsing to []. */
function readLines(
  file: string,
  out: JournalRow[],
  errors: JournalRead['errors'],
  opts: { tailMayBeTruncated: boolean },
): boolean {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    errors.push({ file, line: 0, reason: `cannot read (${(err as NodeJS.ErrnoException).code || 'error'})` });
    return false;
  }
  const lines = raw.split('\n');
  // A trailing newline produces one empty last element; that is not a row.
  const last = lines.length - 1;
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ file, line: i + 1, reason: 'not a journal object' });
        continue;
      }
      out.push(parsed as JournalRow);
    } catch (err) {
      // A last line with no terminating newline is what a crash mid-append looks
      // like. Tolerate it, but say so — silently ignoring a torn write is how a
      // journal stops being evidence.
      if (i === last && !raw.endsWith('\n') && opts.tailMayBeTruncated) {
        truncated = true;
        continue;
      }
      errors.push({ file, line: i + 1, reason: (err as Error).message });
    }
  }
  return truncated;
}

/**
 * Read the whole journal: sealed segments oldest first, then the active file.
 * Bad lines are collected in `errors` and the rest are returned.
 */
export function readJournal(root: string): JournalRead {
  const entries: JournalRow[] = [];
  const errors: JournalRead['errors'] = [];
  const files: string[] = [];
  let truncatedTail = false;
  for (const file of [...segmentFiles(root), join(journalDir(root), ACTIVE)]) {
    if (!existsSync(file)) continue;
    files.push(file);
    const isActive = file.endsWith(ACTIVE) && !file.includes(SEGMENTS);
    const tail = readLines(file, entries, errors, { tailMayBeTruncated: isActive });
    if (tail) truncatedTail = true;
  }
  return { entries, errors, truncatedTail, files };
}

/** Backwards-compatible accessor: the rows, as before. */
export function journalEntries(root: string): JournalRow[] {
  return readJournal(root).entries;
}

export function readHead(root: string): JournalHead | null {
  const file = join(journalDir(root), HEAD);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      version: 1,
      active: Number(raw.active) || 0,
      entries: Number(raw.entries) || 0,
      hash: String(raw.hash ?? ''),
    };
  } catch {
    return null;
  }
}

function writeHead(root: string, head: JournalHead): void {
  const file = join(journalDir(root), HEAD);
  const tmp = `${file}.tmp`;
  writeDurable(tmp, `${JSON.stringify(head)}\n`);
  renameSync(tmp, file);
  // The rename itself must be durable too, or a crash can lose the pointer while
  // keeping the pointer's temp file.
  try {
    const dirFd = openSync(journalDir(root), 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch { /* directory fsync is best-effort on some platforms */ }
}

/** Seal the active file into `segments/` and start a new one. */
function rotate(root: string): void {
  const dir = segmentsDir(root);
  mkdirSync(dir, { recursive: true });
  const existing = segmentFiles(root).length;
  renameSync(join(journalDir(root), ACTIVE), join(dir, `${String(existing + 1).padStart(4, '0')}.jsonl`));
}

/**
 * Append one row to the hash chain.
 *
 * @param prevHash the chain head before this row
 * @returns the new chain head
 */
export function appendJournal(root: string, entry: Record<string, unknown>, prevHash = ''): string {
  const dir = journalDir(root);
  mkdirSync(dir, { recursive: true });
  const body = { ...entry, prev: prevHash };
  const hash = createHash('sha256').update(prevHash + JSON.stringify(body)).digest('hex');
  appendDurable(join(dir, ACTIVE), `${JSON.stringify({ ...body, hash })}\n`);
  const head = readHead(root) ?? { version: 1 as const, active: 0, entries: 0, hash: '' };
  const next: JournalHead = {
    version: 1,
    active: head.active + 1,
    entries: head.entries + 1,
    hash,
  };
  writeHead(root, next);
  if (next.active >= segmentRows()) {
    rotate(root);
    writeHead(root, { ...next, active: 0 });
  }
  return hash;
}

/** Where the chain stands, from the head file (O(1)). */
export function chainHead(root: string): string {
  return readHead(root)?.hash ?? '';
}

export interface AuditResult {
  ok: boolean;
  entries: number;
  at?: number;
  expected?: string;
  found?: string | null;
  head?: string;
  /** Read errors: the journal exists but parts of it could not be parsed. */
  errors?: Array<{ file: string; line: number; reason: string }>;
  /** The active file's last line was a torn write. */
  truncatedTail?: boolean;
  /** The head file disagreed with the rows themselves. */
  headMismatch?: { recorded: string; actual: string } | null;
}

/** Walk the journal and check every link in the hash chain. */
export function auditJournal(root: string): AuditResult {
  const read = readJournal(root);
  if (read.errors.length) {
    // A journal we cannot fully read is not a journal that verifies. Reporting
    // `ok: true` for the rows that happened to parse is the failure mode this
    // function exists to prevent.
    return {
      ok: false,
      entries: read.entries.length,
      errors: read.errors,
      at: read.errors[0].line ? read.errors[0].line - 1 : undefined,
      truncatedTail: read.truncatedTail,
    };
  }
  let prev = '';
  for (let i = 0; i < read.entries.length; i += 1) {
    const { hash, ...body } = read.entries[i] as Record<string, unknown> & { hash?: string };
    const expect = createHash('sha256').update(prev + JSON.stringify(body)).digest('hex');
    if (hash !== expect) {
      return {
        ok: false,
        entries: read.entries.length,
        at: i,
        expected: expect,
        found: hash || null,
        truncatedTail: read.truncatedTail,
      };
    }
    prev = hash;
  }
  const recorded = readHead(root);
  const headMismatch = recorded && recorded.hash && recorded.hash !== prev
    ? { recorded: recorded.hash, actual: prev }
    : null;
  return {
    ok: !headMismatch,
    entries: read.entries.length,
    head: prev,
    ...(headMismatch ? { headMismatch } : {}),
    ...(read.truncatedTail ? { truncatedTail: true } : {}),
  };
}

/**
 * The transaction that already applied this ops hash, from the small side index.
 *
 * Reading `idem.jsonl` costs a fraction of re-reading every journal row (whose
 * payloads carry whole patches) and is what keeps a retried patch cheap.
 */
export function lookupIdem(root: string, idem: string): { txn: string; seq: number } | null {
  if (!idem) return null;
  const file = join(journalDir(root), IDEM);
  if (!existsSync(file)) return null;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let seq = -1;
  let found: string | null = null;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    seq += 1;
    try {
      const row = JSON.parse(line);
      if (row && row.idem === idem) found = String(row.txn ?? '');
    } catch {
      // A damaged index line only costs a miss; the journal itself is the truth
      // and `replayOf` falls back to scanning it.
    }
  }
  return found == null ? null : { txn: found, seq };
}

/** Record an idem -> txn mapping in the side index. */
export function recordIdem(root: string, idem: string, txn: string): void {
  if (!idem) return;
  const dir = journalDir(root);
  mkdirSync(dir, { recursive: true });
  appendDurable(join(dir, IDEM), `${JSON.stringify({ idem, txn, at: new Date().toISOString() })}\n`);
}

/** Total rows recorded, without parsing them (the head file, else a read). */
export function journalRowCount(root: string): number {
  const head = readHead(root);
  if (head) return head.entries;
  return readJournal(root).entries.length;
}

/** Whether the journal directory exists at all. */
export function journalExists(root: string): boolean {
  return existsSync(join(journalDir(root), ACTIVE)) || segmentFiles(root).length > 0;
}

/** Size of the active journal file in bytes, for diagnostics. */
export function activeJournalBytes(root: string): number {
  try {
    return statSync(join(journalDir(root), ACTIVE)).size;
  } catch {
    return 0;
  }
}
