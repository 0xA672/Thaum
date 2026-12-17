import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reset, record, observe, flush, readMetrics, auditMetrics,
  snapshot, prometheus, hashTag, recordFeedback, recordVerdicts,
} from '../src/metrics.js';
import { propose, accept, readConfig } from '../src/learn.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { parseAny } from '../src/diff-parser.js';
import { anchorOps } from '../src/anchors.js';
import { rememberApplied, confirmAllPending } from '../src/history.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

const tempDir = () => mkdtempSync(join(tmpdir(), 'thaum-metrics-'));
const run = (s: string) => parseIntent(normalizeText(s));

test('the metrics ledger is a hash chain and drops unknown tags', () => {
  reset();
  const dir = tempDir();
  record('response', { format: 'unified', intent: 'apply', path: 'secret/x.js', warnings: 2 });
  observe('response_ms', 12);
  const out = flush(dir);
  assert.equal(out.written, 2);

  const rows = readMetrics(dir);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tags.path, undefined);
  assert.equal(rows[0].tags.format, 'unified');
  assert.equal(auditMetrics(dir).ok, true);
  assert.equal(auditMetrics(dir).entries, 2);
});

test('tampering with the metrics ledger is detected', () => {
  reset();
  const dir = tempDir();
  record('response', { format: 'unified' });
  record('response', { format: 'unified' });
  flush(dir);
  const file = join(dir, '.thaum', 'metrics.jsonl');
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const row = JSON.parse(lines[0]);
  row.name = 'evil';
  lines[0] = JSON.stringify(row);
  writeFileSync(file, `${lines.join('\n')}\n`);
  const audit = auditMetrics(dir);
  assert.equal(audit.ok, false);
  assert.equal(audit.at, 0);
});

test('snapshot and prometheus expose quantized counters', () => {
  reset();
  record('response', { format: 'unified' });
  record('response', { format: 'unified' });
  const snap = snapshot();
  assert.equal(snap.counters[0].count, 2);
  assert.match(prometheus(snap), /thaum_response_total\{format="unified"\} 2/);
});

test('histograms bucket values', () => {
  reset();
  observe('response_ms', 12);
  observe('response_ms', 300);
  const h = snapshot().histograms[0];
  assert.equal(h.count, 2);
  assert.equal(h.buckets[25], 1);
  assert.equal(h.buckets[500], 1);
});

test('hashTag is stable per root', () => {
  const dir = tempDir();
  const a = hashTag(dir, 'aplpy the diff');
  assert.equal(a, hashTag(dir, 'aplpy the diff'));
  assert.match(a, /^[0-9a-f]{12}$/);
});

test('learn proposes verify and preflightRead, and accept signs them', () => {
  reset();
  const dir = tempDir();
  record('feedback', { ok: 'bad', warnings: 0 });
  record('feedback', { ok: 'bad', warnings: 0 });
  record('anchor', { tier: 'stale' });
  record('anchor', { tier: 'stale' });
  flush(dir);

  const proposals = propose(dir);
  assert.deepEqual(proposals.map((p) => p.key).sort(), ['preflightRead', 'verify']);

  const verify = proposals.find((p) => p.key === 'verify');
  accept(dir, verify!.id);
  assert.equal(readConfig(dir).verify, true);

  const again = propose(dir);
  assert.equal(again.some((p) => p.key === 'verify'), false);
});

test('learn ignores evidence below the threshold', () => {
  reset();
  const dir = tempDir();
  record('feedback', { ok: 'bad', warnings: 0 });
  flush(dir);
  assert.deepEqual(propose(dir, { minEvidence: 2 }), []);
  assert.equal(propose(dir, { minEvidence: 1 })[0].key, 'verify');
});

test('the harness\'s failed edits become proposals of their own', () => {
  reset();
  const dir = tempDir();
  // Two edits the harness refused because the removed lines were not in the
  // file, and one that landed. The refusal is the evidence.
  recordVerdicts([
    { id: 'call_a', verdict: 'failed', reason: 'not_found', kind: 'edit' },
    { id: 'call_b', verdict: 'failed', reason: 'not_found', kind: 'edit' },
    { id: 'call_c', verdict: 'ok', kind: 'edit' },
  ]);
  flush(dir);
  const proposals = propose(dir, { minEvidence: 2 });
  const preflight = proposals.find((p) => p.key === 'preflightRead');
  assert.ok(preflight, 'the rejected edits should propose reading the file first');
  assert.equal(preflight?.value, true);
  assert.equal(preflight?.evidence, 2);
});

test('a rejected edit is counted once, however many turns quote it', () => {
  reset();
  const dir = tempDir();
  const verdicts = [{ id: 'call_x', verdict: 'failed', reason: 'not_found', kind: 'edit' }];
  recordVerdicts(verdicts);
  recordVerdicts(verdicts);
  flush(dir);
  const rows = readMetrics(dir).filter((r) => r.name === 'tool_verdict');
  assert.equal(rows.length, 1);
});

test('recordFeedback persists immediately', () => {
  reset();
  const dir = tempDir();
  recordFeedback('bad', 2, dir);
  const rows = readMetrics(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tags.ok, 'bad');
  assert.equal(rows[0].tags.warnings, '2');
});

test('an unknown intent suggests the closest command', () => {
  const r = run('aplpy the diff');
  assert.equal(r.intent, 'unknown');
  assert.match(r.reply!, /Closest known command: apply/);
});

test('undo emits the inverse of the last confirmed patch', () => {
  const ops: Op[] = [{
    kind: 'update',
    path: 'a.js',
    hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'b' }] }],
  }];
  rememberApplied('-a\n+b', ops);
  confirmAllPending();
  const r = run('undo');
  assert.equal(r.intent, 'undo');
  assert.equal(r.reply!, null);
  assert.equal(r.ops.length, 1);
  const changes = hunksOf(r.ops[0])[0].changes.map((c: any) => `${c.type}:${c.text}`);
  assert.deepEqual(changes, ['add:a', 'del:b']);
});

const DIFF = '--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-old\n+new\n';

test('the failure lexicon tells the user what to do next', () => {
  const { ops } = parseAny(DIFF);

  const stale = anchorOps(ops, new Map([['x.js', ['nothing like it']]]));
  assert.match(stale.warnings.join('\n'), /Re-paste with more context/);

  const applied = anchorOps(ops, new Map([['x.js', ['new']]]));
  assert.match(applied.warnings.join('\n'), /nothing to do/);

  // Without a usable @@ header there is no prior, so true ambiguity still warns.
  const noHeader = ops.map((op) => (op.kind === 'update' ? { ...op, hunks: op.hunks.map((h: Hunk): Hunk => ({ ...h, startOld: null })) } : op));
  const ambiguous = anchorOps(noHeader, new Map([['x.js', ['old\nold\nold']]]), { maxContext: 0 });
  assert.match(ambiguous.warnings.join('\n'), /replace all/);

  const truncated = anchorOps(ops, new Map([['x.js', ['old\n... [truncated]']]]));
  assert.match(truncated.warnings.join('\n'), /read with offset\/limit/);
});
