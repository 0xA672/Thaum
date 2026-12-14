import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROFILES, detectProfile, scanSyntax, lexLine,
} from '../src/lang-profile.js';
import { tokenizeLine, tokenMatches } from '../src/unify.js';
import { reviewOps } from '../src/review.js';

test('detection prefers extension, then shebang, then markers, then overrides', () => {
  assert.equal(detectProfile('src/a.py', '')!.id, 'py');
  assert.equal(detectProfile('src/a.ts', '')!.id, 'js');
  assert.equal(detectProfile('src/a.sql', '')!.id, 'sql');
  assert.equal(detectProfile('script', '#!/usr/bin/env node\nconsole.log(1)')!.id, 'js');
  assert.equal(detectProfile('script', '#!/usr/bin/env python3\n')!.id, 'py');
  assert.equal(detectProfile('x', '<?php echo 1;')!.id, 'php');
  assert.equal(detectProfile('x', 'package main\nfunc main() {}')!.id, 'go');
  assert.equal(detectProfile('x', '', { lang: 'go' })!.id, 'go');
  assert.equal(detectProfile('x.foo', '', { languages: { '.foo': 'rs' } })!.id, 'rs');
  assert.equal(detectProfile('a.py', '', { lang: 'off' }), null);
});

test('JS regex literals are not bracket code', () => {
  const r = scanSyntax('const r = /[{]/;', PROFILES.js);
  assert.equal(r.counts['{'], 0);
  assert.equal(r.counts['['], 0);
  assert.equal(r.ok, true);
});

test('JS strings and template literals hide bracket characters', () => {
  assert.equal(scanSyntax('const s = "a { b";', PROFILES.js).counts['{'], 0);
  assert.equal(scanSyntax('const s = `a { b`;', PROFILES.js).counts['{'], 0);
  assert.equal(scanSyntax("const s = 'a ( b';", PROFILES.js).counts['('], 0);
});

test('a real unbalanced JS brace is still counted', () => {
  const r = scanSyntax('if (x) {', PROFILES.js);
  assert.equal(r.counts['{'], 1);
  assert.equal(r.ok, false);
});

test('Rust lifetimes do not open a string', () => {
  const r = scanSyntax("fn f<'a>(x: &'a str) {}", PROFILES.rs);
  assert.deepEqual(r.unterminated, []);
  assert.equal(r.ok, true);
});

test('Python docstrings are skipped as one string', () => {
  const r = scanSyntax('"""a { b"""', PROFILES.py);
  assert.equal(r.counts['{'], 0);
  assert.deepEqual(r.unterminated, []);
});

test('Go raw strings hide braces', () => {
  const r = scanSyntax('s := `a { b`', PROFILES.go);
  assert.equal(r.counts['{'], 0);
  assert.equal(r.ok, true);
});

test('SQL doubled quotes are escapes, not string ends', () => {
  const r = scanSyntax("SELECT 'it''s' FROM t", PROFILES.sql);
  assert.deepEqual(r.unterminated, []);
  assert.equal(r.ok, true);
});

test('shell single quotes do not escape', () => {
  const r = scanSyntax("echo 'a\\'", PROFILES.sh);
  assert.deepEqual(r.unterminated, []);
});

test('lexLine keeps comments and strings whole', () => {
  assert.deepEqual(lexLine('# note', PROFILES.py), ['# note']);
  assert.deepEqual(lexLine("x = 'a b';", PROFILES.js), ['x', '=', "'a b'", ';']);
});

test('profile tokenization keeps a regex literal as one token', () => {
  const tokens = tokenizeLine('const r = /[{]/;', PROFILES.js);
  assert.ok(tokens.includes('/[{]/'));
  assert.equal(tokens.includes('{'), false);
});

test('regex whitespace is significant under a profile', () => {
  assert.equal(tokenMatches(['const r=/a b/;'], ['const r=/a  b/;'], PROFILES.js), false);
  assert.equal(tokenMatches(['const r=/a b/;'], ['const  r = /a b/;'], PROFILES.js), true);
});

test('the review lint ignores regex and docstring brackets', () => {
  const js = reviewOps([{
    kind: 'update',
    path: 'x.js',
    hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'old' }, { type: 'add', text: 'const r = /[{]/;' }] }],
  }]);
  assert.equal(js.issues.some((i) => i.code === 'unbalanced-brackets'), false);

  const py = reviewOps([{
    kind: 'update',
    path: 'x.py',
    hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'old' }, { type: 'add', text: '"""a { b"""' }] }],
  }]);
  assert.equal(py.issues.some((i) => i.code === 'unbalanced-brackets'), false);
});

test('the review lint still catches a truncated JS paste', () => {
  const r = reviewOps([{
    kind: 'update',
    path: 'x.js',
    hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'del', text: 'old' }, { type: 'add', text: 'if (x) {' }] }],
  }]);
  assert.ok(r.issues.some((i) => i.code === 'unbalanced-brackets'));
});
