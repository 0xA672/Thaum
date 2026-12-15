import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, writeFileSync, readFileSync, existsSync, symlinkSync, statSync, readdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyOpsToDisk, recoverLast, containedPath, journalEntries, auditJournal, preImages,
  fileHash, preImageHash, restorePreImages, replayJournal, journalDir,
} from '../src/apply.js';
import { parseAny } from '../src/diff-parser.js';
import { normalizeText } from '../src/normalize.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'thaum-apply-'));

const sha1Of = (text: string) => createHash('sha1').update(Buffer.from(text, 'utf8')).digest('hex');

const replaceOp = (path: string, oldText: string, newText: string): Op => ({
  kind: 'update',
  path,
  hunks: [{ header: null, changes: [{ type: 'del', text: oldText }, { type: 'add', text: newText }], startOld: null, startNew: null }],
});

test('add refuses to clobber, write overwrites, force allows both', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'original\n');

  const refused = applyOpsToDisk([{ kind: 'add', path: 'x.js', content: 'new\n' }], { root: dir });
  assert.equal(refused.applied, 0);
  assert.ok(refused.errors.some((e) => /already exists/.test(e)));
  assert.equal(readFileSync(file, 'utf8'), 'original\n');

  const forced = applyOpsToDisk([{ kind: 'add', path: 'x.js', content: 'forced\n' }], { root: dir, force: true });
  assert.deepEqual(forced.errors, []);
  assert.equal(readFileSync(file, 'utf8'), 'forced\n');

  const overwritten = applyOpsToDisk([{ kind: 'write', path: 'x.js', content: 'written\n' }], { root: dir });
  assert.deepEqual(overwritten.errors, []);
  assert.equal(readFileSync(file, 'utf8'), 'written\n');
});

test('move refuses to land on an existing target', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'a.js'), 'a\n');
  writeFileSync(join(dir, 'b.js'), 'b\n');
  const result = applyOpsToDisk([{ kind: 'move', from: 'a.js', to: 'b.js' }], { root: dir });
  assert.ok(result.errors.some((e) => /already exists/.test(e)));
  assert.equal(readFileSync(join(dir, 'b.js'), 'utf8'), 'b\n');
});

test('an ambiguous anchor is grown until unique instead of erroring', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'line1\nsame\nlineA\nline2\nsame\nlineB\n');
  const result = applyOpsToDisk([replaceOp('x.js', 'same', 'SAME')], { root: dir });
  assert.deepEqual(result.errors, []);
  assert.equal(readFileSync(file, 'utf8'), 'line1\nSAME\nlineA\nline2\nsame\nlineB\n');
});

test('CRLF and BOM are preserved on edit', () => {
  const dir = tempDir();
  const file = join(dir, 'crlf.js');
  writeFileSync(file, '\uFEFFconst a = 1;\r\nconst b = 2;\r\n');
  const result = applyOpsToDisk([replaceOp('crlf.js', 'const b = 2;', 'const b = 3;')], { root: dir });
  assert.deepEqual(result.errors, []);
  assert.equal(readFileSync(file, 'utf8'), '\uFEFFconst a = 1;\r\nconst b = 3;\r\n');
});

test('binary files are refused', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'b.bin'), Buffer.from([0, 1, 2, 3]));
  const result = applyOpsToDisk([replaceOp('b.bin', 'x', 'y')], { root: dir });
  assert.ok(result.errors.some((e) => /binary/.test(e)));
});

test('containment follows symlinks out of the root', (t) => {
  const dir = tempDir();
  const outside = tempDir();
  writeFileSync(join(outside, 'secret.txt'), 'secret\n');
  try {
    symlinkSync(outside, join(dir, 'link'), 'dir');
  } catch {
    t.skip('symlinks are not available without privileges');
    return;
  }
  assert.equal(containedPath(dir, 'link/secret.txt'), null);
  assert.ok(containedPath(dir, 'normal.js'));
});

test('mode bits from the diff are applied', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir();
  const result = applyOpsToDisk(
    [{ kind: 'add', path: 'run.sh', content: '#!/bin/sh\necho hi\n', mode: '100755' }],
    { root: dir },
  );
  assert.deepEqual(result.errors, []);
  assert.equal(statSync(join(dir, 'run.sh')).mode & 0o777, 0o755);
});

test('validation is transactional: a bad op writes nothing', () => {
  const dir = tempDir();
  const file = join(dir, 'ok.js');
  writeFileSync(file, 'a\n');
  const result = applyOpsToDisk([
    { kind: 'write', path: 'ok.js', content: 'b\n' },
    { kind: 'update', path: 'missing.js', hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'x' }, { type: 'add', text: 'y' }] }] },
  ], { root: dir });
  assert.ok(result.errors.length > 0);
  assert.equal(readFileSync(file, 'utf8'), 'a\n');
});

test('journal records an edit and recover restores it', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'one\n');
  const result = applyOpsToDisk([{ kind: 'write', path: 'x.js', content: 'two\n' }], { root: dir });
  assert.ok(result.journal);
  assert.equal(journalEntries(dir).length, 1);
  assert.equal(readFileSync(file, 'utf8'), 'two\n');

  const recovered = recoverLast(dir);
  assert.deepEqual(recovered.errors, []);
  assert.equal(recovered.restored, 1);
  assert.equal(readFileSync(file, 'utf8'), 'one\n');
});

test('recover removes a file that did not exist before', () => {
  const dir = tempDir();
  applyOpsToDisk([{ kind: 'add', path: 'new.js', content: 'n\n' }], { root: dir });
  assert.ok(existsSync(join(dir, 'new.js')));
  const recovered = recoverLast(dir);
  assert.deepEqual(recovered.errors, []);
  assert.equal(existsSync(join(dir, 'new.js')), false);
});

test('already-applied hunks are reported, not failed', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'x.js'), 'const a = 1;\nconst b = 3;\n');
  const result = applyOpsToDisk([replaceOp('x.js', 'const b = 2;', 'const b = 3;')], { root: dir });
  assert.deepEqual(result.errors, []);
  assert.ok(result.results.some((r) => r.action === 'already-applied'));
  assert.equal(readFileSync(join(dir, 'x.js'), 'utf8'), 'const a = 1;\nconst b = 3;\n');
});

test('an end-of-file append works without context', () => {
  const dir = tempDir();
  const file = join(dir, 'tail.js');
  writeFileSync(file, 'first\nlast\n');
  const op: Op = {
    kind: 'update',
    path: 'tail.js',
    hunks: [{ header: null, changes: [{ type: 'add', text: 'appended' }], atEof: true, startOld: null, startNew: null }],
  };
  const result = applyOpsToDisk([op], { root: dir });
  assert.deepEqual(result.errors, []);
  assert.equal(readFileSync(file, 'utf8'), 'first\nlast\nappended\n');
});

test('a parsed patch applies end to end', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  const diff = '--- a/app.js\n+++ b/app.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n';
  const parsed = parseAny(normalizeText(diff), {});
  const result = applyOpsToDisk(parsed.ops, { root: dir });
  assert.deepEqual(result.errors, []);
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const a = 1;\nconst b = 3;\n');
});

test('the journal is a hash chain and audit detects tampering', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'a.js'), 'a\n');
  applyOpsToDisk([{ kind: 'write', path: 'a.js', content: 'b\n' }], { root: dir });
  applyOpsToDisk([{ kind: 'write', path: 'a.js', content: 'c\n' }], { root: dir });

  const ok = auditJournal(dir);
  assert.equal(ok.ok, true);
  assert.equal(ok.entries, 2);
  assert.match(String(ok.head), /^[0-9a-f]{64}$/);

  const file = join(dir, '.thaum', 'journal.jsonl');
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const tampered = JSON.parse(rows[0]);
  tampered.path = 'evil.js';
  rows[0] = JSON.stringify(tampered);
  writeFileSync(file, `${rows.join('\n')}\n`);

  const broken = auditJournal(dir);
  assert.equal(broken.ok, false);
  assert.equal(broken.at, 0);
});

test('pre-images are kept so a stale hunk has a three-way base', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'x.js'), 'one\n');
  applyOpsToDisk([{ kind: 'write', path: 'x.js', content: 'two\n' }], { root: dir });
  const pre = preImages(dir);
  assert.equal(pre.get('x.js'), 'one\n');
});

test('retrying the same patch replays instead of journaling it again', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'one\n');
  const ops: Op[] = [{ kind: 'write', path: 'x.js', content: 'two\n' }];

  const first = applyOpsToDisk(ops, { root: dir });
  assert.equal(first.idempotent, undefined);
  const rows = journalEntries(dir).length;

  const again = applyOpsToDisk(ops, { root: dir });
  assert.equal(again.idempotent, true);
  assert.equal(again.applied, 0);
  assert.equal(journalEntries(dir).length, rows);
  assert.ok(again.results.every((r) => r.action === 'already-applied'));

  // Drift under the retry falls through to a real apply, never a replay.
  writeFileSync(file, 'three\n');
  const drifted = applyOpsToDisk(ops, { root: dir });
  assert.equal(drifted.idempotent, undefined);
  assert.equal(readFileSync(file, 'utf8'), 'two\n');
});

test('a transaction leaves no staging files behind', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'a.js'), 'a\n');
  writeFileSync(join(dir, 'b.js'), 'b\n');
  const result = applyOpsToDisk([
    { kind: 'write', path: 'a.js', content: 'A\n' },
    { kind: 'write', path: 'b.js', content: 'B\n' },
  ], { root: dir });
  assert.deepEqual(result.errors, []);
  assert.equal(readFileSync(join(dir, 'a.js'), 'utf8'), 'A\n');
  assert.equal(readFileSync(join(dir, 'b.js'), 'utf8'), 'B\n');
  const staged = [...readdirSync(dir), ...readdirSync(join(dir, '.thaum'))]
    .filter((name) => name.includes('.thaum-') || name.endsWith('.tmp'));
  assert.deepEqual(staged, []);
});

test('a plan whose pre-image no longer matches is refused and writes nothing', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'const a = 1;\n');

  const refused = applyOpsToDisk([replaceOp('x.js', 'const a = 1;', 'const a = 2;')], {
    root: dir,
    // The plan was made against bytes that are no longer there.
    expectHashes: { 'x.js': sha1Of('const a = 1; // edited by someone else\n') },
  });

  assert.equal(refused.applied, 0);
  assert.equal(refused.blocked, true);
  assert.equal(refused.conflicts?.length, 1);
  assert.equal(refused.conflicts?.[0].path, 'x.js');
  assert.equal(refused.conflicts?.[0].reason, 'changed-since-plan');
  assert.equal(refused.conflicts?.[0].actual, sha1Of('const a = 1;\n'));
  assert.ok(refused.errors.some((e) => /CONFLICT x\.js/.test(e)));
  assert.equal(readFileSync(file, 'utf8'), 'const a = 1;\n', 'nothing was written');
  assert.equal(journalEntries(dir).length, 0, 'a refused plan is not journaled');
});

test('matching pre-image hashes let the plan land, as a map or an object', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'const a = 1;\n');

  const landed = applyOpsToDisk([replaceOp('x.js', 'const a = 1;', 'const a = 2;')], {
    root: dir,
    expectHashes: new Map([['x.js', sha1Of('const a = 1;\n')]]),
  });
  assert.deepEqual(landed.errors, []);
  assert.equal(landed.applied, 1);
  assert.equal(readFileSync(file, 'utf8'), 'const a = 2;\n');

  writeFileSync(file, 'const a = 3;\n');
  const viaObject = applyOpsToDisk([replaceOp('x.js', 'const a = 3;', 'const a = 4;')], {
    root: dir,
    expectHashes: { 'x.js': sha1Of('const a = 3;\n') },
  });
  assert.deepEqual(viaObject.errors, []);
  assert.equal(readFileSync(file, 'utf8'), 'const a = 4;\n');
});

test('`absent` is a create-only precondition, and force does not override it', () => {
  const dir = tempDir();

  const created = applyOpsToDisk([{ kind: 'add', path: 'new.js', content: 'x\n' }], {
    root: dir,
    expectHashes: { 'new.js': 'absent' },
  });
  assert.deepEqual(created.errors, []);
  assert.equal(readFileSync(join(dir, 'new.js'), 'utf8'), 'x\n');

  // Another agent created it first: the create precondition is gone.
  const refused = applyOpsToDisk([{ kind: 'add', path: 'new.js', content: 'y\n' }], {
    root: dir,
    force: true,
    expectHashes: { 'new.js': 'absent' },
  });
  assert.equal(refused.blocked, true);
  assert.equal(refused.conflicts?.[0].expected, 'absent');
  assert.equal(readFileSync(join(dir, 'new.js'), 'utf8'), 'x\n', 'the existing bytes survive');
});

test('a dry run reports the conflict rather than a plan it would not carry out', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'one\n');

  const preview = applyOpsToDisk([replaceOp('x.js', 'one', 'two')], {
    root: dir,
    dryRun: true,
    expectHashes: { 'x.js': sha1Of('zero\n') },
  });
  assert.equal(preview.blocked, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.conflicts?.length, 1);
  assert.equal(readFileSync(file, 'utf8'), 'one\n');
});

test('the staleness comparison reads absence as a value, not an error', () => {
  const dir = tempDir();
  assert.equal(fileHash(join(dir, 'nope.js')), null);
  assert.equal(preImageHash(null), null);
  writeFileSync(join(dir, 'a.js'), 'hi\n');
  assert.equal(fileHash(join(dir, 'a.js')), sha1Of('hi\n'));
  assert.equal(preImageHash(Buffer.from('hi\n', 'utf8')), sha1Of('hi\n'));
  // The two halves agree exactly when nothing moved: that is the check itself.
  assert.equal(fileHash(join(dir, 'a.js')), preImageHash(Buffer.from('hi\n', 'utf8')));
});

test('rollback restores overwritten files and removes ones the commit created', () => {
  const dir = tempDir();
  const kept = join(dir, 'kept.js');
  const created = join(dir, 'created.js');
  const vanished = join(dir, 'vanished.js');
  writeFileSync(kept, 'original\n');
  writeFileSync(vanished, 'deleted next\n');

  // What a partially-finished commit leaves behind: overwritten and created
  // files on disk, a deleted one gone.
  writeFileSync(kept, 'committed\n');
  writeFileSync(created, 'new file\n');
  rmSyncQuiet(vanished);

  const unrestored = restorePreImages([
    { abs: kept, rel: 'kept.js', original: Buffer.from('original\n', 'utf8') },
    { abs: created, rel: 'created.js', original: null },
    { abs: vanished, rel: 'vanished.js', original: Buffer.from('deleted next\n', 'utf8') },
  ]);

  assert.deepEqual(unrestored, []);
  assert.equal(readFileSync(kept, 'utf8'), 'original\n', 'the pre-image is back');
  assert.equal(existsSync(created), false, 'a created file is removed again');
  assert.equal(readFileSync(vanished, 'utf8'), 'deleted next\n', 'a deleted file is restored');
});

function rmSyncQuiet(path: string): void {
  try { rmSync(path, { force: true }); } catch { /* already gone */ }
}

test('a journal row records who applied it, for which request, on which bytes', () => {
  const dir = tempDir();
  const file = join(dir, 'x.js');
  writeFileSync(file, 'const a = 1;\n');

  const result = applyOpsToDisk([replaceOp('x.js', 'const a = 1;', 'const a = 2;')], {
    root: dir,
    actor: 'agent-7',
    request: 'req-42',
  });
  assert.deepEqual(result.errors, []);

  const rows = journalEntries(dir);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.actor, 'agent-7');
  assert.equal(row.request, 'req-42');
  assert.equal(row.inputHash, sha1Of('const a = 1;\n'));
  assert.equal(row.outputHash, sha1Of('const a = 2;\n'));
  // The transformation is recorded once, so a replay can re-derive it.
  assert.equal(Array.isArray(row.ops), true);
  assert.equal(row.ops.length, 1);
  assert.equal(row.path, 'x.js');
  assert.equal(row.op, 'write');
  // The chain still validates with the new fields in the body.
  assert.equal(auditJournal(dir).ok, true);
});

test('an undo records the transaction it reverses as its parent', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'x.js'), 'one\n');
  applyOpsToDisk([replaceOp('x.js', 'one', 'two')], { root: dir, actor: 'cli' });
  const firstTxn = String(journalEntries(dir)[0].txn);

  applyOpsToDisk([replaceOp('x.js', 'two', 'one')], {
    root: dir,
    actor: 'cli',
    parents: [firstTxn],
  });

  const rows = journalEntries(dir);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[1].txn, rows[0].txn);
  assert.deepEqual(rows[1].parents, [firstTxn]);
  // A transaction without parents does not claim any.
  assert.equal(rows[0].parents, undefined);
});

test('one transaction stamps every row with the same time and actor', () => {
  const dir = tempDir();
  applyOpsToDisk([
    { kind: 'write', path: 'a.js', content: 'A\n' },
    { kind: 'write', path: 'b.js', content: 'B\n' },
  ], { root: dir, actor: 'batch', request: 'two-files' });

  const rows = journalEntries(dir);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].txn, rows[1].txn);
  assert.equal(rows[0].at, rows[1].at);
  assert.equal(rows[0].actor, 'batch');
  assert.equal(rows[1].actor, 'batch');
  // The ops are recorded once per transaction, not once per file.
  assert.equal(Array.isArray(rows[0].ops), true);
  assert.equal(rows[1].ops, undefined);
});

test('replay re-derives a journaled edit from its backup and matches the record', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'x.js'), 'const a = 1;\n');
  applyOpsToDisk([replaceOp('x.js', 'const a = 1;', 'const a = 2;')], { root: dir, actor: 'cli' });

  const report = replayJournal(dir);
  assert.equal(report.chain, true);
  assert.equal(report.ok, true);
  assert.equal(report.txns, 1);
  assert.equal(report.checked, 1);
  assert.equal(report.skipped, 0);
  assert.deepEqual(report.drift, []);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].ok, true);
  assert.equal(report.rows[0].expected, sha1Of('const a = 2;\n'));
  assert.equal(report.rows[0].replayed, sha1Of('const a = 2;\n'));
});

test('an edit outside the journal is reported as drift, not as a replay failure', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'x.js'), 'one\n');
  applyOpsToDisk([replaceOp('x.js', 'one', 'two')], { root: dir, actor: 'cli' });

  // Someone edits the file behind the journal's back.
  writeFileSync(join(dir, 'x.js'), 'hand edited\n');

  const report = replayJournal(dir);
  assert.equal(report.ok, false, 'the tree no longer matches the journal');
  assert.equal(report.chain, true, 'the chain itself is intact');
  assert.equal(report.rows[0].ok, true, 'the recorded transformation still re-derives');
  assert.equal(report.drift.length, 1);
  assert.equal(report.drift[0].path, 'x.js');
  assert.equal(report.drift[0].expected, sha1Of('two\n'));
  assert.equal(report.drift[0].actual, sha1Of('hand edited\n'));
});

test('a tampered backup makes the replay disagree with the record', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'x.js'), 'one\n');
  applyOpsToDisk([replaceOp('x.js', 'one', 'two')], { root: dir, actor: 'cli' });

  // Rewrite the stored pre-image: the chain still validates, because backups are
  // named by hash rather than covered by it — which is exactly why replay exists.
  const backups = readdirSync(join(journalDir(dir), 'backups'));
  assert.equal(backups.length, 1);
  writeFileSync(join(journalDir(dir), 'backups', backups[0]), 'something else\n');

  const report = replayJournal(dir);
  assert.equal(report.chain, true);
  assert.equal(report.rows[0].ok, false);
  assert.equal(report.rows[0].expected, sha1Of('two\n'));
  assert.notEqual(report.rows[0].replayed, report.rows[0].expected);
  assert.equal(report.ok, false);
});

test('an empty journal replay is vacuously ok', () => {
  const dir = tempDir();
  const report = replayJournal(dir);
  assert.equal(report.ok, true);
  assert.equal(report.txns, 0);
  assert.equal(report.checked, 0);
  assert.deepEqual(report.rows, []);
  assert.deepEqual(report.drift, []);
});
