// Deterministic, local-only usage evidence.
//
// Every response already contains a verdict about the paste (which anchoring
// tier fired, whether it was stale, which dialect and language spoke, which
// normalization rules ran). This module keeps those verdicts as counts and
// quantized tags so the service can notice how it is used without profiling
// anyone:
//
//   * tags are a fixed vocabulary; unknown keys are dropped;
//   * values are short lowercase tokens, never paths or file contents;
//   * durations/tokens go into fixed histograms, not raw values;
//   * the ring buffer is flushed to `.thaum/metrics.jsonl` as a hash chain
//     (same scheme as the apply journal), so `thaum audit` verifies both;
//   * nothing leaves the machine.

import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Decision, Opts } from './types.js';

const BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const MAX_PENDING = 200;
const RING_MAX = 2000;

// Fixed tag vocabulary. Anything else is dropped, so a caller cannot smuggle a
// path or a line of source into the ledger.
const TAG_KEYS = new Set([
  'tier', 'outcome', 'format', 'strategy', 'intent', 'dialect', 'lang',
  'cached', 'warnings', 'ok', 'action', 'code', 'le',
  'verdict', 'reason', 'kind',
]);

const SAFE = /^[a-z0-9_:.+-]{1,40}$/;

/** One recorded event, as it sits in the pending buffer and the recent ring. */
interface MetricRow {
  seq: number;
  at: string;
  name: string;
  tags: Record<string, string>;
}

interface CounterCell {
  name: string;
  tags: Record<string, string>;
  count: number;
}

interface HistogramCell {
  name: string;
  tags: Record<string, string>;
  buckets: Record<string, number>;
  count: number;
  sum: number;
}

let seq = 0;
let pending: MetricRow[] = [];
let droppedPending = 0;
const counters = new Map<string, CounterCell>();
const histograms = new Map<string, HistogramCell>();
let ring: MetricRow[] = [];
let ringHead = 0;
const MAX_COUNTED = 8192;

function pushRing(row: MetricRow): void {
  if (ring.length < RING_MAX) { ring.push(row); return; }
  ring[ringHead] = row;
  ringHead = (ringHead + 1) % RING_MAX;
}

function recentRing(n: number): MetricRow[] {
  if (ring.length < RING_MAX) return ring.slice(-n);
  const ordered: MetricRow[] = [];
  for (let i = 0; i < ring.length; i += 1) ordered.push(ring[(ringHead + i) % RING_MAX]);
  return ordered.slice(-n);
}

/**
 * The calls whose verdict has already been counted.
 *
 * A rejected edit stays in the conversation, so every later turn would see it
 * again and count it again. The ledger must count an event once, not once per
 * turn that mentions it, so the ids are remembered for the life of the
 * process. The ids are random per call, so this cannot collide.
 */
const countedCalls = new Set<string>();

function canonical(tags: Record<string, unknown>): string {
  return Object.keys(tags || {}).sort().map((k) => `${k}=${tags[k]}`).join(',');
}

function sanitizeTags(tags: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags || {})) {
    if (!TAG_KEYS.has(k) || v == null) continue;
    const s = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
    if (SAFE.test(s)) out[k] = s;
  }
  return out;
}

function pushRow(name: string, tags: Record<string, string>): void {
  const row: MetricRow = { seq: seq++, at: new Date().toISOString(), name, tags };
  pending.push(row);
  if (pending.length > MAX_PENDING) {
    pending.shift();
    droppedPending += 1;
  }
  pushRing(row);
}

/**
 * Explicit state of the pending ledger buffer. `dropped` is the number of rows
 * evicted before a flush could persist them; once non-zero, shouldFlush() is
 * true and the next flush records the batch (the honest count of what survived).
 */
export interface LedgerState {
  pending: number;
  dropped: number;
  ring: number;
  counted: number;
}

export function ledgerState(): LedgerState {
  return {
    pending: pending.length,
    dropped: droppedPending,
    ring: ring.length,
    counted: countedCalls.size,
  };
}

/** True when the buffer is full or overflowed and should be flushed. */
export function shouldFlush(): boolean {
  return pending.length >= MAX_PENDING || droppedPending > 0;
}

/** Take every pending row for a flush, resetting the overflow counter. */
export function takePending(): MetricRow[] {
  const rows = pending;
  pending = [];
  droppedPending = 0;
  return rows;
}

/** Count one event. Tags are quantized against the fixed vocabulary. */
export function record(name: string, tags: Record<string, unknown> = {}): void {
  const t = sanitizeTags(tags);
  const key = `${name}|${canonical(t)}`;
  const hit = counters.get(key);
  if (hit) hit.count += 1;
  else counters.set(key, { name, tags: t, count: 1 });
  pushRow(name, t);
}

/** Observe a numeric value in a fixed histogram (milliseconds, tokens, counts). */
export function observe(name: string, value: number, tags: Record<string, unknown> = {}): void {
  if (!Number.isFinite(value)) return;
  const t = sanitizeTags(tags);
  const key = `${name}|${canonical(t)}`;
  let h = histograms.get(key);
  if (!h) {
    h = { name, tags: t, buckets: {}, count: 0, sum: 0 };
    for (const b of BUCKETS) h.buckets[b] = 0;
    h.buckets.inf = 0;
    histograms.set(key, h);
  }
  h.count += 1;
  h.sum += value;
  const bucket = BUCKETS.find((b) => value <= b) ?? 'inf';
  h.buckets[bucket] += 1;
  pushRow(name, { ...t, le: String(bucket) });
}

/** Snapshot of the in-memory counters, histograms and recent rows. */
export function snapshot() {
  return {
    counters: [...counters.values()].map((c) => ({ ...c })),
    histograms: [...histograms.values()].map((h) => ({ ...h, buckets: { ...h.buckets } })),
    recent: recentRing(50),
    pending: pending.length,
    dropped: droppedPending,
    seq,
  };
}

const metricName = (name: unknown): string => `thaum_${String(name).replace(/[^a-z0-9_]/gi, '_')}`;

function labels(tags: Record<string, unknown>): string {
  const entries = Object.entries(tags || {});
  if (!entries.length) return '';
  return `{${entries.map(([k, v]) => `${k}="${String(v).replace(/["\\]/g, '_')}"`).join(',')}}`;
}

/** Prometheus text exposition for the in-memory snapshot. */
export function prometheus(snap = snapshot()): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const c of snap.counters) {
    const name = `${metricName(c.name)}_total`;
    if (!seen.has(name)) {
      lines.push(`# TYPE ${name} counter`);
      seen.add(name);
    }
    lines.push(`${name}${labels(c.tags)} ${c.count}`);
  }
  for (const h of snap.histograms) {
    const base = metricName(h.name);
    if (!seen.has(base)) {
      lines.push(`# TYPE ${base} histogram`);
      seen.add(base);
    }
    let cumulative = 0;
    for (const b of BUCKETS) {
      cumulative += h.buckets[b] || 0;
      lines.push(`${base}_bucket${labels({ ...h.tags, le: String(b) })} ${cumulative}`);
    }
    cumulative += h.buckets.inf || 0;
    lines.push(`${base}_bucket${labels({ ...h.tags, le: '+Inf' })} ${cumulative}`);
    lines.push(`${base}_sum${labels(h.tags)} ${h.sum}`);
    lines.push(`${base}_count${labels(h.tags)} ${h.count}`);
  }
  return lines.join('\n');
}

function metricsPath(root: string, opts: Opts = {}): string {
  return join(root, opts.journalDir || '.thaum', 'metrics.jsonl');
}

function lastHash(file: string): string {
  if (!existsSync(file)) return '';
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  if (!lines.length) return '';
  try {
    return String(JSON.parse(lines[lines.length - 1]).hash || '');
  } catch {
    return '';
  }
}

/** Append pending rows as a hash chain. Safe to call with an empty buffer. */
export function flush(root: string, opts: Opts = {}): { written: number; file: string | null } {
  if (!pending.length) {
    droppedPending = 0;
    return { written: 0, file: null };
  }
  const dir = join(root, opts.journalDir || '.thaum');
  mkdirSync(dir, { recursive: true });
  const file = metricsPath(root, opts);
  let prev = lastHash(file);
  const lines: string[] = [];
  const rows = takePending();
  for (const row of rows) {
    const body = { seq: row.seq, at: row.at, name: row.name, tags: row.tags, prev };
    const hash = createHash('sha256').update(prev + JSON.stringify(body)).digest('hex');
    lines.push(JSON.stringify({ ...body, hash }));
    prev = hash;
  }
  appendFileSync(file, `${lines.join('\n')}\n`);
  const written = lines.length;
  return { written, file };
}

/** Read the persisted ledger (empty when nothing was flushed yet). */
export function readMetrics(root: string, opts: Opts = {}): Array<Record<string, any>> {
  const file = metricsPath(root, opts);
  if (!existsSync(file)) return [];
  const rows: Array<Record<string, any>> = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A malformed line is left out; audit reports the break as a missing link.
    }
  }
  return rows;
}

/** Verify the metrics hash chain exactly like the apply journal. */
export function auditMetrics(root: string, opts: Opts = {}) {
  const rows = readMetrics(root, opts);
  let prev = '';
  for (let i = 0; i < rows.length; i += 1) {
    const { hash, ...body } = rows[i];
    const expect = createHash('sha256').update(prev + JSON.stringify(body)).digest('hex');
    if (hash !== expect) {
      return { ok: false, entries: rows.length, at: i, expected: expect, found: hash || null };
    }
    prev = hash;
  }
  return { ok: true, entries: rows.length, head: prev };
}

function saltFor(root: string): string {
  const dir = join(root, '.thaum');
  const file = join(dir, 'salt');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  mkdirSync(dir, { recursive: true });
  const salt = randomBytes(16).toString('hex');
  try {
    writeFileSync(file, salt, { flag: 'wx' });
    return salt;
  } catch {
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : salt;
  }
}

/** One-way tag for text that must not be stored (unknown intent lines). */
export function hashTag(root: string, value: unknown): string {
  return createHash('sha256').update(saltFor(root) + String(value)).digest('hex').slice(0, 12);
}

/** Record the verdicts already computed for a response. */
export function recordOutcome(result: Decision, extra: Record<string, any> = {}): void {
  const meta = result?.meta || ({} as Decision['meta']);
  const tags = {
    format: meta.format,
    strategy: meta.strategy,
    intent: meta.intent,
    dialect: extra.dialect,
    cached: meta.cache,
    warnings: (meta.warnings || []).length,
  };
  record('response', tags);
  // The harness's verdicts for the calls this turn made. Each call is counted
  // once, however many later turns quote it.
  const verdicts = (meta.verdicts as Array<{ id?: string; verdict?: string; reason?: string; kind?: string }> | undefined) || [];
  recordVerdicts(verdicts);
  for (const r of meta.receipts || []) {
    record('anchor', { tier: r.tier, outcome: r.unique ? 'unique' : 'not-unique' });
    // How far the anchor sat from where the paste said it belonged, and how much
    // context had to be grown to make it unique. These are the per-hunk signals
    // `thaum learn` proposes per-repo settings from.
    if (typeof r.drift === 'number' && Number.isFinite(r.drift)) observe('anchor_drift', r.drift, { tier: r.tier });
    if (typeof r.pad === 'number' && Number.isFinite(r.pad)) observe('anchor_pad', r.pad, { tier: r.tier });
  }
  if (Number.isFinite(extra.ms)) observe('response_ms', extra.ms, { dialect: extra.dialect });
  if (Number.isFinite(meta.inTokens)) observe('in_tokens', meta.inTokens);
  if (Number.isFinite(meta.outTokens)) observe('out_tokens', meta.outTokens);
  if (extra.root && shouldFlush()) flush(extra.root, extra.cfg || {});
}

/** Record explicit satisfaction and flush immediately (rare, valuable). */
export function recordFeedback(ok: unknown, warnings: unknown, root: string | null, opts: Opts = {}): void {
  record('feedback', { ok: ok === 'bad' ? 'bad' : 'ok', warnings: Number(warnings) || 0 });
  if (root) flush(root, opts);
}

/**
 * Record what the harness said about each tool call.
 *
 * This is the evidence the whole feedback loop rests on: the harness's own
 * verdict for each call, kept as counts. A rejected edit is the one piece of
 * ground truth about whether the engine's plan was right, so it is worth
 * keeping — and a call is counted once, no matter how many later turns quote
 * it.
 */
export function recordVerdicts(
  verdicts: readonly { id?: string; verdict?: string; reason?: string; kind?: string }[] | null | undefined,
  root: string | null = null,
  opts: Opts = {},
): void {
  if (!verdicts || !verdicts.length) return;
  for (const v of verdicts) {
    const rawId = String(v?.id ?? '');
    const id = rawId.length > 128 ? createHash('sha1').update(rawId).digest('hex') : rawId;
    if (!id || countedCalls.has(id)) continue;
    countedCalls.add(id);
    if (countedCalls.size > MAX_COUNTED) {
      const oldest = countedCalls.values().next().value;
      if (oldest !== undefined) countedCalls.delete(oldest);
    }
    const verdict = v?.verdict === 'ok' ? 'ok' : v?.verdict === 'failed' ? 'failed' : 'unknown';
    const tags: Record<string, unknown> = { verdict, kind: String(v?.kind ?? '') };
    if (v?.reason) tags.reason = v.reason;
    record('tool_verdict', tags);
  }
  if (root) flush(root, opts);
}

/** Aggregated counts for `thaum stats` / `GET /stats`. */
export function summary(root: string, opts: Opts = {}): {
  entries: number;
  counts: Array<{ key: string; count: number }>;
} {
  const counts = new Map<string, number>();
  for (const row of readMetrics(root, opts)) {
    const key = `${row.name} ${canonical(row.tags)}`.trim();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return {
    entries: [...counts.values()].reduce((a, b) => a + b, 0),
    counts: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count })),
  };
}

/** Test helper: drop all in-memory state. */
export function reset(): void {
  seq = 0;
  pending = [];
  droppedPending = 0;
  counters.clear();
  histograms.clear();
  ring = [];
  ringHead = 0;
  countedCalls.clear();
}
