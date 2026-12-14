import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { packageRoot } from '../src/paths.js';
import { normalizeText } from '../src/normalize.js';
import { parseAny, cleanPath, mergeHunks, hunkOld, hunkNew } from '../src/diff-parser.js';
import { auditOps } from '../src/safety.js';
import { reviewOps } from '../src/review.js';
import { reverseOps } from '../src/reverse.js';
import { canonicalPatch } from '../src/tool-adapter.js';
import { applyOpsToDisk } from '../src/apply.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

const root = packageRoot();

const CORPUS = [
  '--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-old\n+new',
  'Sure!\n```diff\n  > --- a/x.js   \n  > +++ b/x.js\n  > @@ -1 +1 @@\n  > -old  \n  > +new\n```',
  '*** Begin Patch\n*** Update File: x.js\n@@\n-old\n+new\n*** End Patch',
  'File: x.js\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE',
  '   --- a/x.js\n   +++ b/x.js\n   @@ -1 +1 @@\n   -old\n   +new',
];

test('normalization is idempotent across a messy corpus', () => {
  for (const input of CORPUS) {
    const once = normalizeText(input).text;
    const twice = normalizeText(once).text;
    assert.equal(twice, once, `not idempotent:\n${input}`);
  }
});

test('golden files parse to their documented formats', () => {
  const examples = {
    'messy-diff.txt': 'unified',
    'begin-patch.txt': 'begin-patch',
    'search-replace.txt': 'search-replace',
  };
  for (const [file, format] of Object.entries(examples)) {
    const raw = readFileSync(join(root, 'examples', file), 'utf8');
    const parsed = parseAny(normalizeText(raw), {});
    assert.equal(parsed.format, format, file);
    assert.ok(parsed.ops.length >= 1, file);
  }
});

test('cleanPath normalizes unicode, honours root and refuses escapes', () => {
  assert.equal(cleanPath('/repo/src/x.js', { root: '/repo' }), 'src/x.js');
  assert.equal(cleanPath('/repo/../etc/passwd', { root: '/repo' }), null);
  assert.equal(cleanPath('/other/x.js', { root: '/repo' }), null);
  assert.equal(cleanPath('/abs/x.js', { stripAbsolute: true }), 'abs/x.js');
  assert.equal(cleanPath('cafe\u0301/x.js'), 'caf\u00e9/x.js'.normalize('NFC'));
  assert.equal(cleanPath('../etc/passwd'), null);
});

test('adjacent hunks merge into one edit', () => {
  const ops: Op[] = [{
    kind: 'update',
    path: 'x.js',
    hunks: [
      { header: null, changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'A' }], startOld: 1, startNew: 1 },
      { header: null, changes: [{ type: 'ctx', text: 'b' }, { type: 'del', text: 'c' }, { type: 'add', text: 'C' }], startOld: 2, startNew: 2 },
    ],
  }];
  const merged = mergeHunks(ops);
  assert.equal(hunksOf(merged[0]).length, 1);
  assert.equal(hunksOf(merged[0])[0].changes.length, 5);
});

test('sensitive paths warn, and block when asked', () => {
  const envOp: Op = { kind: 'update', path: '.env', hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: 'KEY=1' }] }] };
  const audit = auditOps([envOp], {});
  assert.ok(audit.warnings.some((w) => /sensitive path/.test(w)));
  const blocked = auditOps([envOp], { blockSensitive: true });
  assert.equal(blocked.blocking.length, 1);
  const secrets: Op = { kind: 'update', path: '.github/workflows/ci.yml', hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: 'run: echo hi' }] }] };
  assert.ok(auditOps([secrets], {}).warnings.some((w) => /CI workflow/.test(w)));
});

test('secret scan masks the credential in its warning', () => {
  const secret = 'AKIAABCDEFGHIJKLMNOP';
  const op: Op = { kind: 'update', path: 'src/config.js', hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: `const key = "${secret}";` }] }] };
  const audit = auditOps([op], {});
  const warning = audit.warnings.find((w) => /AWS access key/.test(w));
  assert.ok(warning);
  assert.equal(warning.includes(secret), false);
  assert.equal(auditOps([op], { blockSecrets: true }).blocking.length, 1);
});

test('review flags context-free hunks and whitespace-only changes', () => {
  const insertion = parseAny(normalizeText('--- a/x.js\n+++ b/x.js\n@@ -0,0 +1,1 @@\n+const extra = 1;\n'), {});
  const report = reviewOps(insertion.ops, {});
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === 'no-context'));

  const ws = parseAny(normalizeText('--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-const a = 1;   \n+const a = 1;\n'), {});
  assert.ok(ws.warnings.some((w) => /whitespace-only/.test(w)));
});

test('reverseOps swaps added and removed lines', () => {
  const parsed = parseAny(normalizeText('--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-old\n+new\n'), {});
  const { ops, warnings } = reverseOps(parsed.ops);
  assert.deepEqual(warnings, []);
  assert.equal(ops[0].kind, 'update');
  const patch = canonicalPatch(ops, []);
  assert.match(patch, /\+old/);
  assert.match(patch, /-new/);
});

test('our applier agrees with git apply', (t) => {
  const probe = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip('git is not installed');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'thaum-git-'));
  const original = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
  const diff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    ' const c = 3;',
    '',
  ].join('\n');
  writeFileSync(join(dir, 'a.js'), original);
  writeFileSync(join(dir, 'p.diff'), diff);
  spawnSync('git', ['init', '-q'], { cwd: dir });

  const check = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--check', 'p.diff'], { cwd: dir, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);

  const parsed = parseAny(normalizeText(diff), {});
  const applied = applyOpsToDisk(parsed.ops, { root: dir });
  assert.deepEqual(applied.errors, []);
  const ours = readFileSync(join(dir, 'a.js'), 'utf8');

  writeFileSync(join(dir, 'a.js'), original);
  const gitApply = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', 'p.diff'], { cwd: dir, encoding: 'utf8' });
  assert.equal(gitApply.status, 0, gitApply.stderr);
  const theirs = readFileSync(join(dir, 'a.js'), 'utf8');

  assert.equal(ours, theirs);
});

test('parse -> canonicalPatch -> parse is stable', () => {
  const diff = '--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n';
  const first = parseAny(normalizeText(diff), {});
  const patch = canonicalPatch(first.ops, []);
  const second = parseAny(normalizeText(patch), {});
  assert.equal(second.format, 'begin-patch');
  assert.equal(second.ops.length, first.ops.length);
  assert.equal(hunkOld(hunksOf(second.ops[0])[0]), hunkOld(hunksOf(first.ops[0])[0]));
  assert.equal(hunkNew(hunksOf(second.ops[0])[0]), hunkNew(hunksOf(first.ops[0])[0]));
});

test('reversing twice restores the original hunks', () => {
  const parsed = parseAny(normalizeText('--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n'), {});
  const once = reverseOps(parsed.ops);
  const twice = reverseOps(once.ops);
  assert.equal(hunkOld(hunksOf(twice.ops[0])[0]), hunkOld(hunksOf(parsed.ops[0])[0]));
  assert.equal(hunkNew(hunksOf(twice.ops[0])[0]), hunkNew(hunksOf(parsed.ops[0])[0]));
});

test('review flags a bracket-unbalanced context-free hunk', () => {
  const op: Op = {
    kind: 'update',
    path: 'x.js',
    hunks: [{ header: null, changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'if (x) {' }], startOld: 1, startNew: 1 }],
  };
  const report = reviewOps([op], {});
  assert.ok(report.issues.some((i) => i.code === 'unbalanced-brackets'));
});

test('review flags an odd number of quotes on added lines', () => {
  const op: Op = {
    kind: 'update',
    path: 'x.js',
    hunks: [{ header: null, changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'const s = "oops;' }], startOld: 1, startNew: 1 }],
  };
  const report = reviewOps([op], {});
  assert.ok(report.issues.some((i) => i.code === 'unbalanced-quotes'));
});
