import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  classifyEditRule, buildCertificates, certificateHash, certificateDigest,
  verifyCertificate, verifyCertificates,
} from '../src/certificate.js';
import { reanchorHunk, anchorOps } from '../src/anchors.js';
import { parseAny } from '../src/diff-parser.js';
import { decide } from '../src/respond.js';
import { buildThinking } from '../src/thinking.js';
import type { Hunk } from '../src/types.js';

const DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const fn = (name: string, props: string[], required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p: string) => [p, {}])), required } },
});

const TOOLS = [
  fn('edit', ['path', 'oldString', 'newString'], ['path', 'oldString', 'newString']),
  fn('write', ['path', 'content'], ['path', 'content']),
  fn('read', ['path'], ['path']),
];

test('classifyEditRule names the explicit edit rule of a hunk', () => {
  assert.equal(classifyEditRule([{ type: 'add', text: 'x' }]), 'insert');
  assert.equal(classifyEditRule([{ type: 'del', text: 'x' }]), 'delete');
  assert.equal(classifyEditRule([
    { type: 'ctx', text: 'a' },
    { type: 'del', text: 'b' },
    { type: 'add', text: 'B' },
  ]), 'replace');
  // Two change blocks separated by context are a mixed edit, not one replace.
  assert.equal(classifyEditRule([
    { type: 'del', text: 'a' },
    { type: 'add', text: 'A' },
    { type: 'ctx', text: 'keep' },
    { type: 'del', text: 'b' },
    { type: 'add', text: 'B' },
  ]), 'mixed');
  // A deletion and an insertion at separate places are mixed too.
  assert.equal(classifyEditRule([
    { type: 'ctx', text: 'a' },
    { type: 'del', text: 'b' },
    { type: 'ctx', text: 'c' },
    { type: 'add', text: 'd' },
  ]), 'mixed');
  assert.equal(classifyEditRule([{ type: 'ctx', text: 'a' }]), 'noop');
  assert.equal(classifyEditRule([]), 'noop');
});

test('a certificate binds path, rule, text hashes and anchor proof, and its hash verifies', () => {
  const file = ['const a = 1;', 'const b = 2;', 'const c = 3;'].join('\n');
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['src/app.js', [file]]]));
  const certs = buildCertificates(anchored.ops);
  assert.equal(certs.length, 1);
  const cert = certs[0]!;
  assert.equal(cert.path, 'src/app.js');
  assert.equal(cert.kind, 'update');
  assert.deepEqual(cert.rules, ['replace']);
  assert.equal(cert.hunks.length, 1);
  const h = cert.hunks[0]!;
  assert.equal(h.rule, 'replace');
  assert.equal(h.oldLines, 2);
  assert.equal(h.newLines, 2);
  assert.equal(h.oldSha, createHash('sha256').update('const a = 1;\nconst b = 2;').digest('hex'));
  assert.equal(h.newSha, createHash('sha256').update('const a = 1;\nconst b = 3;').digest('hex'));
  assert.deepEqual(h.anchor, { tier: 'exact', unique: true, pad: 0, drift: 0 });
  assert.equal(cert.sha256, certificateHash(cert));
  assert.equal(verifyCertificate(cert).ok, true);
  const report = verifyCertificates(certs);
  assert.equal(report.ok, true);
  assert.equal(report.digest, certificateDigest(certs));
});

test('tampering with any certificate field breaks the proof', () => {
  const { ops } = parseAny(DIFF);
  const cert = buildCertificates(ops)[0]!;
  const touched = (mutate: (c: any) => void): boolean => {
    const copy = JSON.parse(JSON.stringify(cert));
    mutate(copy);
    return verifyCertificate(copy).ok;
  };
  assert.equal(touched((c) => { c.sha256 = c.sha256; }), true, 'unchanged copy verifies');
  assert.equal(touched((c) => { c.path = 'src/other.js'; }), false);
  assert.equal(touched((c) => { c.hunks[0].oldSha = '0'.repeat(64); }), false);
  assert.equal(touched((c) => { c.hunks[0].anchor = { tier: 'exact', unique: true, pad: 0, drift: null }; }), false);
  assert.equal(touched((c) => { c.hunks[0].rule = 'delete'; }), false);
  // A broken certificate fails the whole list and yields no digest.
  const bad = JSON.parse(JSON.stringify(cert));
  bad.path = 'src/other.js';
  const report = verifyCertificates([cert, bad]);
  assert.equal(report.ok, false);
  assert.equal(report.faults.length, 1);
  assert.equal(report.digest, null);
  assert.equal(verifyCertificate(null).ok, false);
  assert.equal(verifyCertificate({ sha256: 'nope' }).ok, false);
});

test('add and delete certificates hash their content or path', () => {
  const ops: any[] = [
    { kind: 'add', path: 'src/new.js', content: 'hello\n' },
    { kind: 'delete', path: 'src/old.js' },
    { kind: 'move', from: 'src/a.js', to: 'src/b.js' },
  ];
  const certs = buildCertificates(ops);
  assert.deepEqual(certs.map((c) => c.rules), [['insert'], ['delete'], []]);
  assert.equal(certs[0]!.contentSha, createHash('sha256').update('hello\n').digest('hex'));
  assert.equal(certs[2]!.path, 'src/a.js -> src/b.js');
  assert.equal(verifyCertificates(certs).ok, true);
  // Changing the content invalidates the hash.
  const copy = JSON.parse(JSON.stringify(certs[0]));
  copy.contentSha = '0'.repeat(64);
  assert.equal(verifyCertificate(copy).ok, false);
});

test('decide attaches verifiable certificates and the thinking block narrates them', () => {
  const req = { model: 'symbolic-edit', messages: [{ role: 'user', content: DIFF }], tools: TOOLS };
  const turn = decide(req, { prefer: 'auto', defaultPath: '', keepTrailingWs: false });
  assert.equal(turn.mode, 'tools');
  const certs = turn.meta.certificates as any[] | undefined;
  assert.ok(Array.isArray(certs) && certs.length === 1);
  assert.equal(verifyCertificates(certs).ok, true);
  assert.equal(turn.meta.certificateDigest, certificateDigest(certs as any));
  assert.equal(certs![0].rules[0], 'replace');

  const thinking = buildThinking(turn, { variant: 'medium' });
  assert.ok(thinking);
  assert.match(thinking, /Each planned edit carries a certificate \(replace ×1\)/);
  assert.match(thinking, /plan digest is [0-9a-f]{12}/);
});

test('scope-aware context growth disambiguates via the enclosing declaration', () => {
  const FILE = [
    'function first() {',
    '  init();',
    '  const a = 0;',
    '  const b = 1;',
    '  target();',
    '  log();',
    '  done();',
    '}',
    'function second() {',
    '  init();',
    '  const a = 0;',
    '  const b = 1;',
    '  target();',
    '  log();',
    '  done();',
    '}',
  ].join('\n');
  const hunk: Hunk = {
    changes: [{ type: 'del', text: '  target();' }, { type: 'add', text: '  TARGET();' }],
    header: null,
    startOld: null,
    startNew: null,
  };
  // Uniform padding capped at 2 lines cannot reach either function header, so
  // both blocks stay ambiguous; the scope phase includes the declaration.
  const re = reanchorHunk(FILE, hunk, { maxContext: 2 });
  assert.ok(re);
  assert.equal(re.expanded, true);
  assert.match(re.old, /^function first\(\) \{/);
  assert.equal(re.pad, 4);
  assertEqualCount(FILE, re.old, 1);
});

test('scope-aware growth still refuses when the enclosing scopes are identical', () => {
  const FILE = [
    'function same() {',
    '  init();',
    '  const a = 0;',
    '  const b = 1;',
    '  target();',
    '  log();',
    '  done();',
    '}',
    'function same() {',
    '  init();',
    '  const a = 0;',
    '  const b = 1;',
    '  target();',
    '  log();',
    '  done();',
    '}',
  ].join('\n');
  const hunk: Hunk = {
    changes: [{ type: 'del', text: '  target();' }, { type: 'add', text: '  TARGET();' }],
    header: null,
    startOld: null,
    startNew: null,
  };
  assert.equal(reanchorHunk(FILE, hunk, { maxContext: 2 }), null);
});

test('scope-aware growth is bounded and falls back to null for top-level matches', () => {
  const FILE = ['a();', 'a();'].join('\n');
  const hunk: Hunk = {
    changes: [{ type: 'del', text: 'a();' }, { type: 'add', text: 'b();' }],
    header: null,
    startOld: null,
    startNew: null,
  };
  // No enclosing declaration at top level: padding cannot make it unique and
  // there is no scope header to include, so the hunk stays ambiguous.
  assert.equal(reanchorHunk(FILE, hunk, { maxContext: 0 }), null);
});

function assertEqualCount(text: string, needle: string, expected: number): void {
  let count = 0;
  let i = 0;
  while ((i = text.indexOf(needle, i)) !== -1) { count += 1; i += needle.length; }
  assert.equal(count, expected);
}
