import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectVcs, describeVcs } from '../src/vcs.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('detects a git repository and reads its branch from .git/HEAD', () => {
  const dir = tempDir('thaum-vcs-git-');
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const vcs = detectVcs(dir);
  assert.equal(vcs.kind, 'git');
  assert.equal(vcs.root, dir);
  assert.equal(vcs.displayRoot, '.');
  assert.equal(vcs.branch, 'main');
  assert.match(vcs.summary, /^git repository at \. · branch main · /);
  assert.match(describeVcs(vcs), /^Repository: git repository/);
});

test('detects a jj-managed repository and prefers .jj in a colocated checkout', () => {
  const dir = tempDir('thaum-vcs-jj-');
  mkdirSync(join(dir, '.jj'));
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const vcs = detectVcs(dir);
  assert.equal(vcs.kind, 'jj');
  assert.equal(vcs.root, dir);
  assert.match(vcs.summary, /^jj repository at \./);
  assert.match(describeVcs(vcs), /^Repository: jj repository/);
});

test('reports no VCS when neither marker exists', () => {
  const dir = tempDir('thaum-vcs-none-');
  const vcs = detectVcs(dir);
  assert.equal(vcs.kind, 'none');
  assert.equal(vcs.root, null);
  assert.match(vcs.summary, /no git or jj repository/);
});

test('repository commands adapt their reply to the detected VCS', () => {
  const gitDir = tempDir('thaum-vcs-git-reply-');
  mkdirSync(join(gitDir, '.git'));
  writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/feature\n');
  const git = parseIntent(normalizeText('git status'), { root: gitDir });
  assert.equal(git.intent, 'vcs');
  assert.match(git.reply!, /git repository at \./);
  assert.match(git.reply!, /branch feature/);

  const jjDir = tempDir('thaum-vcs-jj-reply-');
  mkdirSync(join(jjDir, '.jj'));
  const jjAsGit = parseIntent(normalizeText('git status'), { root: jjDir });
  assert.equal(jjAsGit.intent, 'vcs');
  assert.match(jjAsGit.reply!, /jj repository/);
  assert.match(jjAsGit.reply!, /managed by jj/);

  const jj = parseIntent(normalizeText('jj status'), { root: gitDir });
  assert.match(jj.reply!, /git repository/);
  assert.match(jj.reply!, /managed by git/);

  const context = parseIntent(normalizeText('context'), { root: gitDir, inTokens: 100 });
  assert.match(context.reply!, /\nRepository: git repository/);
});
