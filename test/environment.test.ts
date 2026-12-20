// Tests for system-environment / toolchain detection, tool recognition
// (bat, tokei, compilers, ...) and passing mentions in replies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findExecutableOnPath, detectTool, detectTools, detectEnvironment,
  describeEnvironment, describeTool, toolQuestion, passingToolMention,
  countLinesByLanguage, describeLineStats, TOOL_CATALOG, NOTABLE_TOOLS,
} from '../src/environment.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

const run = (s: string, opts: any = {}) => parseIntent(normalizeText(s), opts);

/** Create a temp directory containing dummy executables for PATH. */
function fakeBinDir(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-bin-'));
  for (const name of names) {
    const file = process.platform === 'win32' ? join(dir, `${name}.cmd`) : join(dir, name);
    writeFileSync(file, process.platform === 'win32' ? '@echo off\n' : '#!/bin/sh\n');
  }
  return dir;
}

function withPath<T>(value: string, fn: () => T): T {
  const previous = process.env.PATH;
  process.env.PATH = value;
  try {
    return fn();
  } finally {
    process.env.PATH = previous;
  }
}

test('tool catalog recognizes bat, tokei, compilers and runtimes', () => {
  const names = new Set(TOOL_CATALOG.map((t) => t.name));
  for (const expected of ['bat', 'tokei', 'rustc', 'gcc', 'clang', 'javac', 'tsc', 'go', 'node', 'python', 'git', 'rg', 'fd', 'jq']) {
    assert.ok(names.has(expected), `catalog should include ${expected}`);
  }
  assert.ok(NOTABLE_TOOLS.includes('bat'));
  assert.ok(NOTABLE_TOOLS.includes('tokei'));
});

test('PATH detection works without executing anything', () => {
  const bin = fakeBinDir(['bat', 'tokei', 'gcc']);
  assert.ok(findExecutableOnPath('bat', bin, process.platform));
  assert.equal(findExecutableOnPath('tokei', bin, process.platform) !== null, true);
  assert.equal(findExecutableOnPath('rustc', bin, process.platform), null);

  const bat = detectTool('bat', { pathEnv: bin });
  assert.equal(bat.available, true);
  assert.ok(bat.path);

  const missing = detectTool('rustc', { pathEnv: bin });
  assert.equal(missing.available, false);
  assert.equal(missing.path, null);

  const all = detectTools({ pathEnv: bin });
  assert.equal(all.find((t) => t.name === 'bat')!.available, true);
  assert.equal(all.find((t) => t.name === 'tokei')!.available, true);
  assert.equal(all.find((t) => t.name === 'gcc')!.available, true);
  assert.equal(all.find((t) => t.name === 'javac')!.available, false);
});

test('environment summary reports system facts, toolchains and notable tools', () => {
  const bin = fakeBinDir(['bat', 'tokei', 'gcc', 'rustc']);
  const env = detectEnvironment({ pathEnv: bin });
  assert.ok(env.cpus >= 1);
  assert.ok(env.memoryGb > 0);
  assert.match(env.nodeVersion, /^v\d+/);
  assert.equal(env.tools.find((t) => t.name === 'bat')!.available, true);
  const text = describeEnvironment(env);
  assert.match(text, /^System: /);
  assert.match(text, /Compilers: .*gcc.*rustc|Compilers: .*rustc.*gcc/);
  assert.match(text, /Notable tools: .*bat.*tokei/);
  assert.match(text, /Ask `is <tool> installed\?`/);
});

test('describeTool explains known tools, install hints and unknown names', () => {
  const bin = fakeBinDir(['bat']);
  const installed = describeTool('bat', { pathEnv: bin });
  assert.match(installed, /bat is installed/);
  assert.match(installed, /syntax highlighting/);

  const missing = describeTool('tokei', { pathEnv: bin });
  assert.match(missing, /tokei is not on PATH/);
  assert.match(missing, /line counter/);
  assert.match(missing, /cargo install tokei/);

  const unknown = describeTool('mysterytool', { pathEnv: bin });
  assert.match(unknown, /don't recognize "mysterytool"/);
  assert.match(unknown, /not on PATH/);
});

test('toolQuestion recognizes availability questions and rejects prose', () => {
  assert.deepEqual(toolQuestion('is bat installed?'), { name: 'bat' });
  assert.deepEqual(toolQuestion('do I have rustc?'), { name: 'rustc' });
  assert.deepEqual(toolQuestion('tokei 装了吗'), { name: 'tokei' });
  assert.deepEqual(toolQuestion('有没有 bat'), { name: 'bat' });
  assert.deepEqual(toolQuestion('is some-unknown-tool installed?'), { name: 'some-unknown-tool' });
  assert.equal(toolQuestion('which file should I edit'), null);
  assert.equal(toolQuestion('replace "a" with "b"'), null);
});

test('environment and tool questions route through parseIntent', () => {
  const env = run('system info');
  assert.equal(env.intent, 'environment');
  assert.match(env.reply!, /System: /);

  assert.equal(run('which compilers are installed?').intent, 'environment');
  assert.equal(run('系统环境').intent, 'environment');

  const bat = run('is bat installed?');
  assert.equal(bat.intent, 'tool');
  assert.match(bat.reply!, /bat/);

  const unknown = run('is definitely-not-real-tool installed?');
  assert.equal(unknown.intent, 'tool');
  assert.match(unknown.reply!, /don't recognize/);
});

test('bat command uses bash when installed and falls back to read when missing', () => {
  const withBat = withPath(fakeBinDir(['bat']), () => run('bat src/app.ts'));
  assert.equal(withBat.intent, 'bat-view');
  assert.equal(withBat.directTool!.kind, 'bash');
  assert.equal(withBat.directTool!.values.command, 'bat src/app.ts');

  const zh = withPath(fakeBinDir(['bat']), () => run('用bat查看 src/app.ts'));
  assert.equal(zh.intent, 'bat-view');

  const missing = withPath(fakeBinDir([]), () => run('bat src/app.ts'));
  assert.equal(missing.intent, 'read-file');
  assert.equal(missing.directTool!.kind, 'read');
  assert.equal(missing.directTool!.values.path, 'src/app.ts');
  assert.match(missing.warnings![0]!, /bat is not installed/);
});

test('tokei intent answers with deterministic local line counts', () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-loc-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.py'), '# comment\nx = 1\n\ny = 2\n');
  writeFileSync(join(root, 'src', 'b.ts'), '// note\nconst a = 1;\n');

  const stats = countLinesByLanguage(join(root, 'src'));
  assert.equal(stats.files, 2);
  assert.equal(stats.code, 3);
  assert.equal(stats.comments, 2);
  assert.equal(stats.blanks, 1);
  assert.equal(stats.total, 6);
  const table = describeLineStats(stats);
  assert.match(table, /Python/);
  assert.match(table, /TypeScript/);
  assert.match(table, /Total/);

  const withTools = withPath(fakeBinDir(['tokei']), () => {
    const r = run('tokei', { root: join(root, 'src') });
    assert.equal(r.intent, 'tokei');
    assert.match(r.reply!, /Python/);
    assert.match(r.reply!, /tokei is installed/);
    const phrased = run('count lines of code in src', { root });
    assert.equal(phrased.intent, 'tokei');
    assert.match(phrased.reply!, /Line count for src/);
    return r;
  });
  assert.match(withTools.reply!, /Total/);

  const outside = run('tokei ../outside', { root });
  assert.equal(outside.intent, 'blocked');
  assert.match(outside.reply!, /outside the project root/);
});

test('passing mentions name installed tools in relevant replies', () => {
  const bin = fakeBinDir(['bat', 'tokei']);
  assert.match(passingToolMention('view', { pathEnv: bin }), /bat is installed/);
  assert.match(passingToolMention('stats', { pathEnv: bin }), /tokei is installed/);

  withPath(bin, () => {
    const caps = run('what can you do?');
    assert.match(caps.reply!, /bat and tokei are installed/);
    const ctx = run('context', { root: process.cwd(), inTokens: 100 });
    assert.match(ctx.reply!, /bat is installed/);
  });

  // Without any notable tools there is nothing to mention.
  assert.equal(passingToolMention('general', { pathEnv: fakeBinDir([]) }), '');
});
