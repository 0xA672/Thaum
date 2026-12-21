// Deterministic working-tree change summaries ("what changed?").

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  isChangesQuestion, collectWorkingChanges, describeWorkingChanges,
} from '../src/changes.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

const GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

test('changes detection matches summaries and rejects diffs/edits', () => {
  for (const s of [
    'what changed?', "what's changed", 'what did I change', 'show uncommitted changes',
    'show working tree changes', 'git diff summary', 'diff summary', '改了什么', '工作区有什么变更',
  ]) {
    assert.equal(isChangesQuestion(s), true, s);
  }
  for (const s of [
    'apply this diff', 'replace "a" with "b"', 'read src/a.ts', 'what is the value of CONST?',
    'where is parseIntent defined?', 'how do I release a new version?',
  ]) {
    assert.equal(isChangesQuestion(s), false, s);
  }
});

test('no VCS repository gets an honest no-changes answer without writing', () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-changes-none-'));
  const snap = collectWorkingChanges(root);
  assert.equal(snap.kind, 'none');
  assert.equal(snap.files.length, 0);
  const en = describeWorkingChanges(root);
  assert.match(en, /No git or jj repository/);
  const zh = describeWorkingChanges(root, {}, '改了什么');
  assert.match(zh, /没有检测到 git 或 jj 仓库/);
  const intent = parseIntent(normalizeText('what changed?'), { root });
  assert.equal(intent.intent, 'working-changes');
  assert.equal(intent.ops.length, 0);
  assert.match(intent.reply!, /No git or jj repository/);
});

test('git working-tree summary reports staged, unstaged, untracked and line counts', { skip: !GIT }, () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-changes-git-'));
  const git = (...args: string[]) => {
    const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  const clean = collectWorkingChanges(root);
  assert.equal(clean.kind, 'git');
  assert.equal(clean.clean, true);
  assert.match(describeWorkingChanges(root), /Working tree is clean/);
  const cleanIntent = parseIntent(normalizeText("what's changed?"), { root });
  assert.equal(cleanIntent.intent, 'working-changes');
  assert.match(cleanIntent.reply!, /Working tree is clean/);

  writeFileSync(join(root, 'a.txt'), 'one\nchanged\n');
  writeFileSync(join(root, 'b.txt'), 'staged\n');
  git('add', 'b.txt');
  writeFileSync(join(root, 'c.txt'), 'untracked\n');

  const snap = collectWorkingChanges(root);
  assert.equal(snap.clean, false);
  assert.deepEqual(snap.files.map((f) => f.path), ['a.txt', 'b.txt', 'c.txt']);
  const a = snap.files.find((f) => f.path === 'a.txt')!;
  const b = snap.files.find((f) => f.path === 'b.txt')!;
  const c = snap.files.find((f) => f.path === 'c.txt')!;
  assert.equal(a.unstaged, true);
  assert.equal(a.added, 1);
  assert.equal(a.deleted, 1);
  assert.equal(b.staged, true);
  assert.equal(b.added, 1);
  assert.equal(c.untracked, true);
  assert.equal(snap.staged, 1);
  assert.equal(snap.unstaged, 1);
  assert.equal(snap.untracked, 1);
  assert.equal(snap.additions, 2);
  assert.equal(snap.deletions, 1);

  const en = describeWorkingChanges(root);
  assert.match(en, /changed paths?/);
  assert.match(en, /a\.txt \(\+1 -1\) \[modified\]/);
  assert.match(en, /b\.txt \(\+1 -0\) \[added\]/);
  assert.match(en, /c\.txt \[untracked\]/);
  assert.match(en, /read-only summary; nothing was staged, committed or modified/);

  const zhIntent = parseIntent(normalizeText('改了什么'), { root });
  assert.equal(zhIntent.intent, 'working-changes');
  assert.match(zhIntent.reply!, /a\.txt/);
  assert.match(zhIntent.reply!, /只读摘要/);

  // The summary itself is read-only.
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\nchanged\n');
  assert.match(git('status', '--porcelain=v1'), /^ M a\.txt/m);
});
