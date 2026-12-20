// Regression tests for the journal's failure modes and for the file metadata a
// write has to preserve: an unreadable journal, a recovery that would clobber
// newer work, permission bits, symlinks and unreadable targets.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, writeFileSync, readFileSync, appendFileSync, chmodSync, statSync,
  mkdirSync, symlinkSync, lstatSync, existsSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyOpsToDisk, recoverLast, auditJournal, replayJournal, journalEntries, journalDir, modeNumber,
} from '../src/apply.js';
import { config } from '../src/config.js';
import type { Op } from '../src/types.js';

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'thaum-jr-'));

const replace = (path: string, from: string, to: string): Op => ({
  kind: 'update',
  path,
  hunks: [{ header: null, startOld: 1, startNew: 1, changes: [
    { type: 'del', text: from },
    { type: 'add', text: to },
  ] }],
});

/* ---------------------------------- D3 ---------------------------------- */

test('D3: one corrupt journal line does not turn the journal into an empty one', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.js'), 'a\n');
  applyOpsToDisk([{ kind: 'write', path: 'a.js', content: 'b\n' }], { root });

  const journal = join(journalDir(root), 'journal.jsonl');
  appendFileSync(journal, '{"txn": "broken", oops\n');
  appendFileSync(journal, '{"txn": "later"}\n');

  const audit = auditJournal(root);
  assert.equal(audit.ok, false, 'audit must not report a clean journal');
  assert.equal(audit.entries, 2, 'the readable rows are still reported');
  assert.equal(audit.errors?.length, 1);
  assert.equal(audit.errors?.[0].line, 2);

  // Applying on top of a journal that does not verify would fork provenance.
  const applied = applyOpsToDisk([{ kind: 'write', path: 'a.js', content: 'c\n' }], { root });
  assert.equal(applied.blocked, true);
  assert.match(applied.errors.join('\n'), /could not be read/);
  assert.equal(readFileSync(join(root, 'a.js'), 'utf8'), 'b\n', 'nothing was written');

  // Recovering from a log with holes is not safe either.
  const recovered = recoverLast(root);
  assert.equal(recovered.restored, 0);
  assert.match(recovered.errors.join('\n'), /could not be read/);
});

test('D3: a crash-truncated final line is tolerated and reported', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.js'), 'a\n');
  applyOpsToDisk([{ kind: 'write', path: 'a.js', content: 'b\n' }], { root });
  appendFileSync(join(journalDir(root), 'journal.jsonl'), '{"txn":"tor');

  const audit = auditJournal(root);
  assert.equal(audit.ok, true, 'a torn tail is a crash, not tampering');
  assert.equal(audit.truncatedTail, true);
  assert.equal(audit.entries, 1);

  const replay = replayJournal(root);
  assert.deepEqual(replay.errors, []);
  assert.equal(replay.chain, true);
});

/* ---------------------------------- D5 ---------------------------------- */

test('D5: recover refuses to overwrite work made after the transaction', () => {
  const root = tempDir();
  const file = join(root, 'a.js');
  writeFileSync(file, 'one\n');
  assert.deepEqual(applyOpsToDisk([{ kind: 'write', path: 'a.js', content: 'two\n' }], { root }).errors, []);

  writeFileSync(file, 'three\n'); // someone edited the file afterwards

  const refused = recoverLast(root);
  assert.equal(refused.restored, 0);
  assert.equal(refused.drift.length, 1);
  assert.match(refused.errors.join('\n'), /changed since that transaction/);
  assert.equal(readFileSync(file, 'utf8'), 'three\n', 'the newer work survives');

  const forced = recoverLast(root, { force: true });
  assert.equal(forced.restored, 1);
  assert.equal(forced.forced, true);
  assert.equal(readFileSync(file, 'utf8'), 'one\n', 'a forced rollback still works');
});

test('D5: recover still restores an untouched transaction', () => {
  const root = tempDir();
  const file = join(root, 'a.js');
  writeFileSync(file, 'one\n');
  applyOpsToDisk([replace('a.js', 'one', 'two')], { root });
  const recovered = recoverLast(root);
  assert.equal(recovered.restored, 1);
  assert.equal(readFileSync(file, 'utf8'), 'one\n');
});

/* ---------------------------------- D4 ---------------------------------- */

test('D4: an edit preserves the file mode', () => {
  const root = tempDir();
  const script = join(root, 'run.sh');
  writeFileSync(script, '#!/bin/sh\necho hi\n');
  chmodSync(script, 0o755);

  const private_ = join(root, 'key.pem');
  writeFileSync(private_, 'secret\n');
  chmodSync(private_, 0o600);

  assert.deepEqual(applyOpsToDisk([replace('run.sh', 'echo hi', 'echo bye')], { root }).errors, []);
  assert.deepEqual(applyOpsToDisk([{ kind: 'update', path: 'key.pem', hunks: [{ header: null, startOld: 1, startNew: 1, changes: [
    { type: 'del', text: 'secret' }, { type: 'add', text: 'rotated' },
  ] }] }], { root }).errors, []);

  assert.equal(statSync(script).mode & 0o7777, 0o755, 'the executable bit survives');
  assert.equal(statSync(private_).mode & 0o7777, 0o600, 'a private file stays private');
});

/* ---------------------------------- D16 --------------------------------- */

test('D16: modeNumber reads masks, stat modes and octal spellings', () => {
  assert.equal(modeNumber(0o755), 0o755);
  assert.equal(modeNumber(0o100644), 0o644, 'a full stat mode keeps the permission bits');
  assert.equal(modeNumber(33188), 0o644, 'the old parser read 33188 as 0o310');
  assert.equal(modeNumber('755'), 0o755);
  assert.equal(modeNumber('0755'), 0o755);
  assert.equal(modeNumber('100644'), 0o644);
  assert.equal(modeNumber('rwxr-xr-x'), null);
  assert.equal(modeNumber(null), null);
});

/* ------------------------------- D12 / D13 ------------------------------ */

test('D12: an unreadable target is an error, not a crash', () => {
  const root = tempDir();
  mkdirSync(join(root, 'adir'));
  const result = applyOpsToDisk([{
    kind: 'update', path: 'adir', hunks: [{ header: null, startOld: 1, startNew: 1, changes: [
      { type: 'del', text: 'x' }, { type: 'add', text: 'y' },
    ] }],
  }], { root });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /cannot read adir/);
});

test('D13: writing through a symlink keeps the link', () => {
  const root = tempDir();
  const target = join(root, 'real.js');
  const link = join(root, 'link.js');
  writeFileSync(target, 'one\n');
  symlinkSync('real.js', link);

  const result = applyOpsToDisk([replace('link.js', 'one', 'two')], { root });
  assert.deepEqual(result.errors, []);
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'the link is still a link');
  assert.equal(readFileSync(target, 'utf8'), 'two\n', 'the target was updated');
});

/* ---------------------------------- P2 ---------------------------------- */

test('P2: the journal rotates into segments and still audits as one chain', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.js'), 'a\n');
  const previous = config.journalSegmentRows;
  config.journalSegmentRows = 2;
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = applyOpsToDisk([{ kind: 'write', path: 'a.js', content: `v${i}\n` }], { root });
      assert.deepEqual(res.errors, []);
    }
  } finally {
    config.journalSegmentRows = previous;
  }

  const segments = readdirSync(join(journalDir(root), 'segments'));
  assert.ok(segments.length >= 2, `expected sealed segments, saw ${segments.join(',')}`);

  const rows = journalEntries(root);
  assert.equal(rows.length, 5, 'rows from sealed segments and the active file are all read');

  const audit = auditJournal(root);
  assert.equal(audit.ok, true, 'the chain spans the rotation');
  assert.equal(audit.entries, 5);

  // The chain link across a segment boundary is the thing rotation could break.
  const prevs = rows.map((r) => String(r.prev ?? ''));
  assert.equal(prevs[0], '');
  for (let i = 1; i < rows.length; i += 1) assert.equal(prevs[i], String(rows[i - 1].hash));
});

test('P2: the idempotency index makes a retried patch a replay, not a new transaction', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.js'), 'one\n');
  const ops: Op[] = [{ kind: 'write', path: 'a.js', content: 'two\n' }];
  assert.equal(applyOpsToDisk(ops, { root }).idempotent, undefined);
  const rows = journalEntries(root).length;
  const again = applyOpsToDisk(ops, { root });
  assert.equal(again.idempotent, true);
  assert.equal(journalEntries(root).length, rows);
  assert.equal(existsSync(join(journalDir(root), 'idem.jsonl')), true);
});
