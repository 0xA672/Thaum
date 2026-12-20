// Tests for the intelligence additions: real prompt-cache accounting, todo
// guidance + tag parsing, programming-language knowledge, and test-after-edit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { decide, countMessageTokensDetailed, classifyTestOutput } from '../src/respond.js';
import { parseIntent } from '../src/intents.js';
import { detectProfile, languageInfoForPath, supportedLanguages } from '../src/lang-profile.js';
import { detectTestCommand, describeTestCommand } from '../src/test-runner.js';
import { requestPhaseOf, CallIdPrefix, callIdKind } from '../src/turn-phase.js';
import { normalizeText } from '../src/normalize.js';

const run = (s: string, opts: any = {}) => parseIntent(normalizeText(s), opts);

const fn = (name: string, props: string[]): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, {}])) } },
});

const TOOLS = [
  fn('edit', ['path', 'oldString', 'newString']),
  fn('bash', ['command']),
  fn('read', ['path']),
];

const DIFF = '--- a/src/app.js\n+++ b/src/app.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/* ------------------------------ cache accounting --------------------------- */

test('prompt cache accounting reports real cached tokens and hit rate', () => {
  const messages = [{ role: 'user', content: `cache probe ${randomUUID()}` }];
  const first = countMessageTokensDetailed(messages);
  assert.equal(first.cached, 0, 'a first-seen transcript is not cached');
  const second = countMessageTokensDetailed(messages);
  assert.equal(second.total, first.total);
  assert.ok(second.cached > 0, 'a repeated message is served from cache');
  assert.ok(second.cached <= second.total);

  const decision = decide({ model: 'symbolic-edit', messages }, { sessionId: 'cache-accounting' });
  assert.equal(decision.meta.cachedTokens, second.cached);
  assert.ok(Number(decision.meta.cacheHitRate) > 0 && Number(decision.meta.cacheHitRate) <= 1);
});

/* --------------------------------- todo ----------------------------------- */

test('todo teaches detailed usage and parses status/priority tags', () => {
  const guide = run('todo');
  assert.equal(guide.intent, 'todo-help');
  assert.match(guide.reply!, /status:/);
  assert.match(guide.reply!, /priority:/);
  assert.match(guide.reply!, /Examples/);
  assert.match(run('todo help').reply!, /todowrite/);
  assert.match(run('怎么用todo').reply!, /status:/);

  const en = run('todo [done] write tests; [~] update docs !high; !low add changelog');
  assert.equal(en.intent, 'todo');
  assert.deepEqual(en.directTool!.values.todos, [
    { content: 'write tests', status: 'completed', priority: 'medium' },
    { content: 'update docs', status: 'in_progress', priority: 'high' },
    { content: 'add changelog', status: 'pending', priority: 'low' },
  ]);

  const zh = run('todo 已完成：写测试；进行中 改文档 ！高；待办 发布 !low');
  assert.deepEqual(zh.directTool!.values.todos, [
    { content: '写测试', status: 'completed', priority: 'medium' },
    { content: '改文档', status: 'in_progress', priority: 'high' },
    { content: '发布', status: 'pending', priority: 'low' },
  ]);

  const numbered = run('todo 1. inspect diff 2. edit app.js !high');
  assert.deepEqual(numbered.directTool!.values.todos, [
    { content: 'inspect diff', status: 'pending', priority: 'medium' },
    { content: 'edit app.js', status: 'pending', priority: 'high' },
  ]);

  // The original shorthand still yields the default shape.
  assert.deepEqual(run('todo write tests; update docs').directTool!.values.todos, [
    { content: 'write tests', status: 'pending', priority: 'medium' },
    { content: 'update docs', status: 'pending', priority: 'medium' },
  ]);
});

/* ------------------------------- languages -------------------------------- */

test('language profiles cover more languages and extensionless files', () => {
  assert.equal(detectProfile('x.lua', '')!.id, 'lua');
  assert.equal(detectProfile('Cargo.toml', '')!.id, 'toml');
  assert.equal(detectProfile('Dockerfile', '')!.id, 'dockerfile');
  assert.equal(detectProfile('Makefile', '')!.id, 'makefile');
  assert.equal(detectProfile('x.dart', '')!.id, 'dart');
  assert.equal(detectProfile('x.ex', '')!.id, 'ex');
  assert.equal(detectProfile('x.hs', '')!.id, 'hs');
  assert.equal(detectProfile('x.scala', '')!.id, 'scala');
  assert.equal(detectProfile('x.clj', '')!.id, 'clj');

  const info = languageInfoForPath('src/app.ts')!;
  assert.equal(info.name, 'TypeScript');
  assert.match(info.testRunner, /npm test/);

  const py = run('what language is src/app.py?');
  assert.equal(py.intent, 'language');
  assert.match(py.reply!, /Python/);
  assert.match(py.reply!, /Indentation is significant/);

  const zh = run('src/app.rs 是什么语言');
  assert.equal(zh.intent, 'language');
  assert.match(zh.reply!, /Rust/);

  assert.ok(supportedLanguages().length >= 20);
  assert.match(run('what languages do you support').reply!, /Python/);
  assert.match(run('what language is this?').reply!, /file path/i);
});

/* ------------------------------ test runner -------------------------------- */

test('test-command detection reads project configuration honestly', () => {
  const npmDir = tempDir('thaum-npm-');
  writeFileSync(join(npmDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.equal(detectTestCommand(npmDir)!.command, 'npm test');

  const pnpmDir = tempDir('thaum-pnpm-');
  writeFileSync(join(pnpmDir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.0.0', scripts: { test: 'vitest run' } }));
  assert.equal(detectTestCommand(pnpmDir)!.command, 'pnpm test');

  const vitestDir = tempDir('thaum-vitest-');
  writeFileSync(join(vitestDir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^1.0.0' } }));
  assert.equal(detectTestCommand(vitestDir)!.command, 'npx vitest run');

  const cargoDir = tempDir('thaum-cargo-');
  writeFileSync(join(cargoDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
  assert.equal(detectTestCommand(cargoDir)!.command, 'cargo test');

  const goDir = tempDir('thaum-go-');
  writeFileSync(join(goDir, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');
  assert.equal(detectTestCommand(goDir)!.command, 'go test ./...');

  const pyDir = tempDir('thaum-py-');
  writeFileSync(join(pyDir, 'requirements.txt'), 'pytest>=8\n');
  assert.equal(detectTestCommand(pyDir)!.command, 'pytest');

  const makeDir = tempDir('thaum-make-');
  writeFileSync(join(makeDir, 'Makefile'), 'test:\n\techo ok\n');
  assert.equal(detectTestCommand(makeDir)!.command, 'make test');

  const emptyDir = tempDir('thaum-empty-');
  assert.equal(detectTestCommand(emptyDir), null);
  assert.match(describeTestCommand(emptyDir), /could not determine a test command/);

  // An explicit override always wins.
  assert.equal(detectTestCommand(npmDir, { testCommand: 'make check' })!.command, 'make check');

  const question = run('what is the test command?', { root: npmDir });
  assert.equal(question.intent, 'test-command');
  assert.match(question.reply!, /npm test/);
  assert.match(question.reply!, /testAfterEdit/);
});

/* ----------------------------- test after edit ----------------------------- */

test('test-after-edit runs the detected command and reports pass or fail', () => {
  const root = tempDir('thaum-testae-');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const cfg = { root, testAfterEdit: true, keepTrailingWs: false, defaultPath: '', prefer: 'auto' };

  const turn1 = decide({ model: 'symbolic-edit', tools: TOOLS, messages: [{ role: 'user', content: DIFF }] }, cfg);
  const editCall = turn1.toolCalls[0]!;
  assert.equal(editCall.name, 'edit');

  const applied = [
    { role: 'user', content: DIFF },
    { role: 'assistant', content: null, tool_calls: [{ id: editCall.id, type: 'function', function: { name: editCall.name, arguments: JSON.stringify(editCall.args) } }] },
    { role: 'tool', tool_call_id: editCall.id, content: 'File edited successfully.' },
  ];
  const turn2 = decide({ model: 'symbolic-edit', tools: TOOLS, messages: applied }, cfg);
  assert.equal(turn2.mode, 'tools');
  assert.equal(turn2.meta.format, 'test-run');
  assert.equal(requestPhaseOf(turn2.meta.format, turn2.mode), 'test');
  const testCall = turn2.toolCalls[0]!;
  assert.equal(testCall.name, 'bash');
  assert.equal((testCall.args as any).command, 'npm test');
  assert.ok(testCall.id.startsWith(CallIdPrefix.testCheck));
  assert.equal(callIdKind(testCall.id), 'testCheck');

  const withResult = (content: string, extra: Record<string, unknown> = {}) => [
    ...applied,
    { role: 'assistant', content: null, tool_calls: [{ id: testCall.id, type: 'function', function: { name: testCall.name, arguments: JSON.stringify(testCall.args) } }] },
    { role: 'tool', tool_call_id: testCall.id, content, ...extra },
  ];

  const passed = decide({ model: 'symbolic-edit', tools: TOOLS, messages: withResult('ok 1 - works\n1 passing') }, cfg);
  assert.equal(passed.mode, 'text');
  assert.match(passed.text, /Applied 1 change/);
  assert.match(passed.text, /Tests passed \(`npm test`\)/);

  const failed = decide({ model: 'symbolic-edit', tools: TOOLS, messages: withResult('not ok 1 - broken\n1 failing') }, cfg);
  assert.match(failed.text, /Tests failed/);

  // Off by default: the same conversation stops at the edit.
  const off = decide({ model: 'symbolic-edit', tools: TOOLS, messages: applied }, { ...cfg, testAfterEdit: false });
  assert.equal(off.mode, 'text');
  assert.match(off.text, /Applied 1 change/);
  assert.doesNotMatch(off.text, /Tests/);
});

test('test output classification is conservative about unknown results', () => {
  assert.equal(classifyTestOutput('ok 1 - passes\n2 passing').status, 'passed');
  assert.equal(classifyTestOutput('1 failed, 2 passed').status, 'failed');
  assert.equal(classifyTestOutput('everything is fine', true).status, 'failed');
  assert.equal(classifyTestOutput('running in quiet mode').status, 'unknown');
  assert.equal(classifyTestOutput('exit code 2').status, 'failed');
});
