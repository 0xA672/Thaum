import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { hunkOld, hunkNew } from '../src/diff-parser.js';

const run = (s) => parseIntent(normalizeText(s));

test('create file with inline content', () => {
  const r = run('create file src/x.js with content: export const a = 1;');
  assert.equal(r.intent, 'create-file');
  assert.equal(r.ops[0].kind, 'add');
  assert.equal(r.ops[0].path, 'src/x.js');
  assert.equal(r.ops[0].content, 'export const a = 1;\n');
});

test('create file with content on following lines', () => {
  const r = run('create file src/x.js with content:\nline one\nline two');
  assert.equal(r.ops[0].content, 'line one\nline two\n');
});

test('delete / rename / replace', () => {
  assert.equal(run('delete file src/x.js').ops[0].kind, 'delete');
  const mv = run('rename src/a.js to src/b.js');
  assert.equal(mv.ops[0].kind, 'move');
  assert.equal(mv.ops[0].to, 'src/b.js');

  const rep = run('replace "timeout: 60" with "timeout: 30" in src/config.ts');
  assert.equal(rep.intent, 'replace-text');
  assert.equal(rep.ops[0].path, 'src/config.ts');
  assert.equal(hunkOld(rep.ops[0].hunks[0]), 'timeout: 60');
  assert.equal(hunkNew(rep.ops[0].hunks[0]), 'timeout: 30');
});

test('read / run / bare command / list', () => {
  assert.equal(run('read src/app.js').directTool.kind, 'read');
  assert.equal(run('run npm test').directTool.values.command, 'npm test');
  assert.equal(run('git status').directTool.kind, 'bash');
  assert.equal(run('list src/**/*.ts').directTool.kind, 'glob');
  assert.equal(run('grep for TODO').directTool.kind, 'grep');
});

test('questions get an honest non-reasoning reply, not invented prose', () => {
  const r = run('explain how this parser works');
  assert.equal(r.intent, 'question');
  assert.match(r.reply, /not a reasoning model/);
  assert.equal(r.ops.length, 0);
});

test('ping and help', () => {
  assert.match(run('ping').reply, /pong/);
  assert.match(run('help').reply, /create file/);
});
