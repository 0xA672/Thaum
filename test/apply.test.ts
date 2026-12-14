import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, writeFileSync, readFileSync, existsSync, symlinkSync, statSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyOpsToDisk, recoverLast, containedPath, journalEntries, auditJournal, preImages,
} from '../src/apply.js';
import { parseAny } from '../src/diff-parser.js';
import { normalizeText } from '../src/normalize.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'thaum-apply-'));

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
