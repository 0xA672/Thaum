// Deterministic working-tree review ("review my changes").

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isReviewChangesQuestion, reviewWorkingChanges, reviewWorkingChangesJson,
} from '../src/change-review.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

const GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(ROOT, 'dist', 'src', 'cli.js');

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-review-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function git(root: string, ...args: string[]): string {
  const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

function initGit(root: string): void {
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
}

const BEFORE = [
  'export function hasId(items: string[], id: string): boolean {',
  '  return items.indexOf(id) >= 0;',
  '}',
  '',
].join('\n');

test('working-review detection matches review requests but not file review commands', () => {
  for (const s of [
    'review my changes', 'review my changes?', 'code review my changes', 'check my changes',
    'review uncommitted changes', 'review the working tree diff', 'review working changes',
    '审查我的改动', '检查一下我的变更', 'review 我的改动',
  ]) {
    assert.equal(isReviewChangesQuestion(s), true, s);
  }
  for (const s of ['review src/a.ts', 'review patch.diff', 'what changed?', 'review', 'review the API design']) {
    assert.equal(isReviewChangesQuestion(s), false, s);
  }
});

test('review my changes without a repository is honest and read-only', () => {
  const root = makeRepo({ 'src/a.ts': BEFORE });
  const review = reviewWorkingChanges(root);
  assert.equal(review.kind, 'none');
  assert.equal(review.ok, false);
  assert.match(review.text, /No git or jj repository/);
  const zh = reviewWorkingChanges(root, {}, '审查我的改动');
  assert.match(zh.text, /没有检测到 git 或 jj 仓库/);
  const intent = parseIntent(normalizeText('review my changes'), { root });
  assert.equal(intent.intent, 'working-review');
  assert.equal(intent.ops.length, 0);
  assert.match(intent.reply!, /No git or jj repository/);
});

test('review my changes combines deterministic reviewer, optimizations and untracked notes', { skip: !GIT }, () => {
  const root = makeRepo({
    'src/a.ts': BEFORE,
    'src/use.ts': 'import { hasId } from "./a";\nexport const ok = hasId([], "x");\n',
  });
  initGit(root);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');

  const clean = reviewWorkingChanges(root);
  assert.equal(clean.kind, 'git');
  assert.equal(clean.clean, true);
  assert.equal(clean.ok, true);
  assert.match(clean.text, /Working tree is clean/);
  assert.match(clean.text, /no model was called/);

  writeFileSync(join(root, 'src/a.ts'), [
    'export function hasId(items: string[], id: string): boolean {',
    '  const found = items.indexOf(id) !== -1;',
    '  return found;',
    '}',
    '',
  ].join('\n'));
  writeFileSync(join(root, 'notes.txt'), 'todo\n');

  const review = reviewWorkingChanges(root);
  assert.equal(review.kind, 'git');
  assert.equal(review.clean, false);
  assert.equal(review.ok, true);
  assert.ok(review.ops >= 1);
  assert.ok(review.files >= 2);
  assert.match(review.text, /Working-tree review \(read-only\)/);
  assert.match(review.text, /review: clean/);
  assert.match(review.text, /Optional optimization suggestions \(not applied, 1\)/);
  assert.match(review.text, /Use `\.includes\(\)`/);
  assert.match(review.text, /Untracked file\(s\).*notes\.txt/);
  assert.equal((review.optimizations[0] as any).rule, 'use-includes');
  assert.equal(reviewJson(root).ok, true);

  // Read-only: the working tree still has the user's exact bytes.
  assert.match(readFileSync(join(root, 'src/a.ts'), 'utf8'), /indexOf\(id\) !== -1/);
  assert.match(git(root, 'status', '--porcelain=v1'), /^ M src\/a\.ts/m);

  const intent = parseIntent(normalizeText('review my changes'), { root });
  assert.equal(intent.intent, 'working-review');
  assert.equal(intent.ops.length, 0);
  assert.match(intent.reply!, /Working-tree review/);
  assert.match(intent.reply!, /Use `\.includes\(\)`/);

  const zh = parseIntent(normalizeText('审查一下我的改动'), { root });
  assert.equal(zh.intent, 'working-review');
  assert.match(zh.reply!, /工作区审查（只读）/);
  assert.match(zh.reply!, /只读的确定性审查/);
});

function reviewJson(root: string) {
  return reviewWorkingChangesJson(root);
}

test('review my changes reports API-impact call sites in the working tree', { skip: !GIT }, () => {
  const root = makeRepo({
    'src/util.ts': BEFORE,
    'src/app.ts': 'import { hasId } from "./util";\nexport const ok = hasId([], "x");\n',
  });
  initGit(root);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  writeFileSync(join(root, 'src/util.ts'), [
    'export function hasId(items: string[], id: string, strict: boolean): boolean {',
    '  return items.indexOf(id) >= 0;',
    '}',
    '',
  ].join('\n'));
  const review = reviewWorkingChanges(root);
  assert.ok(review.apiImpact);
  assert.equal(review.apiImpact!.changes.length, 1);
  assert.ok(review.apiImpact!.callSiteCount >= 1);
  assert.match(review.text, /API impact:/);
  assert.match(review.text, /hasId/);
  assert.match(review.text, /src\/app\.ts/);
});

test('thaum review-changes CLI works in text and json modes', { skip: !GIT || !existsSync(CLI) }, () => {
  const root = makeRepo({
    'src/a.ts': BEFORE,
    'src/use.ts': 'import { hasId } from "./a";\nexport const ok = hasId([], "x");\n',
  });
  initGit(root);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  writeFileSync(join(root, 'src/a.ts'), [
    'export function hasId(items: string[], id: string): boolean {',
    '  return items.indexOf(id) !== -1;',
    '}',
    '',
  ].join('\n'));

  const text = spawnSync(process.execPath, [CLI, 'review-changes', '--root', root], { encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Working-tree review/);
  assert.match(text.stdout, /Use `\.includes\(\)`/);

  const json = spawnSync(process.execPath, [CLI, 'review-changes', '--root', root, '--json'], { encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  const data = JSON.parse(json.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.kind, 'git');
  assert.ok(data.ops >= 1);
});
