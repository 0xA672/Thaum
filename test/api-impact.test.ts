import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseAny } from '../src/diff-parser.js';
import { analyzeApiImpact, apiChangesNeedingAttention, buildApiImpactQuestion } from '../src/api-impact.js';
import { decide } from '../src/respond.js';
import { resetPending } from '../src/pending.js';

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-api-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

const fn = (name: string, props: Record<string, unknown>): Record<string, unknown> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: props, required: Object.keys(props) } },
});

const QUESTION_TOOL = fn('question', {
  questions: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        question: {}, header: {},
        options: { type: 'array', items: { type: 'object', properties: { label: {}, description: {} } } },
      },
    },
  },
});
const EDIT_TOOL = fn('edit', { filePath: {}, oldString: {}, newString: {} });

const UTIL = [
  'export function greet(name: string): string {',
  '  return "hi " + name;',
  '}',
  '',
].join('\n');
const APP = [
  'import { greet } from "./util";',
  'export function main() {',
  '  return greet("world");',
  '}',
  '',
].join('\n');

const SIG_DIFF = [
  '--- a/src/util.ts',
  '+++ b/src/util.ts',
  '@@ -1,3 +1,3 @@',
  '-export function greet(name: string): string {',
  '+export function greet(name: string, excited: boolean): string {',
  '   return "hi " + name;',
  ' }',
].join('\n');

function askCall(id: string, name: string, args: unknown): Record<string, unknown> {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

test('API impact detects an added required parameter and repository call sites', () => {
  const root = makeRepo({ 'src/util.ts': UTIL, 'src/app.ts': APP });
  const ops = parseAny(SIG_DIFF).ops;
  const report = analyzeApiImpact(ops, { root });
  assert.equal(report.indexReady, true);
  assert.equal(report.changes.length, 1);
  const change = report.changes[0]!;
  assert.equal(change.kind, 'signature-changed');
  assert.equal(change.symbol, 'greet');
  assert.equal(change.breaking, true);
  assert.deepEqual(change.addedParams, [{ name: 'excited', required: true, type: 'boolean' }]);
  assert.match(change.details.join(' '), /added parameter `excited`/);
  assert.equal(change.callSites.length, 1);
  assert.equal(change.callSites[0]!.file, 'src/app.ts');
  assert.equal(change.callSites[0]!.line, 3);
  assert.equal(apiChangesNeedingAttention(report).length, 1);
  const question = buildApiImpactQuestion(report);
  assert.ok(question);
  assert.match(question.question, /src\/app\.ts:3/);
  assert.match(question.question, /Call sites are not updated automatically/);
  assert.deepEqual(question.options.map((o) => o.label), ['Apply change only', 'Cancel']);
});

test('no API question is built when the changed function has no call sites', () => {
  const root = makeRepo({ 'src/util.ts': UTIL });
  const report = analyzeApiImpact(parseAny(SIG_DIFF).ops, { root });
  assert.equal(report.changes.length, 1);
  assert.equal(report.changes[0]!.callSites.length, 0);
  assert.equal(apiChangesNeedingAttention(report).length, 0);
  assert.equal(buildApiImpactQuestion(report), null);
});

test('renamed and removed callables are reported with their old call sites', () => {
  const root = makeRepo({
    'src/util.ts': 'export function oldName(x: number): number {\n  return x;\n}\n',
    'src/app.ts': 'import { oldName } from "./util";\nexport const y = oldName(1);\n',
  });
  const renamedDiff = [
    '--- a/src/util.ts',
    '+++ b/src/util.ts',
    '@@ -1,3 +1,3 @@',
    '-export function oldName(x: number): number {',
    '+export function newName(x: number): number {',
    '   return x;',
    ' }',
  ].join('\n');
  const renamed = analyzeApiImpact(parseAny(renamedDiff).ops, { root });
  const renameChange = renamed.changes.find((c) => c.kind === 'api-renamed');
  assert.ok(renameChange);
  assert.equal(renameChange.symbol, 'oldName');
  assert.equal(renameChange.newSymbol, 'newName');
  assert.equal(renameChange.callSites.length, 1);

  const removedDiff = [
    '--- a/src/util.ts',
    '+++ b/src/util.ts',
    '@@ -1,3 +1,0 @@',
    '-export function oldName(x: number): number {',
    '-  return x;',
    '-}',
  ].join('\n');
  const removed = analyzeApiImpact(parseAny(removedDiff).ops, { root });
  const removal = removed.changes.find((c) => c.kind === 'api-removed');
  assert.ok(removal);
  assert.equal(removal.symbol, 'oldName');
  assert.equal(removal.callSites.length, 1);
});

test('a signature-changing diff asks through the question tool and applies on answer', () => {
  resetPending();
  const root = makeRepo({ 'src/util.ts': UTIL, 'src/app.ts': APP });
  const sessionId = 'api-apply';
  const tools = [QUESTION_TOOL, EDIT_TOOL];
  const first = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: SIG_DIFF }],
    tools,
  }, { root, sessionId });
  assert.equal(first.mode, 'tools');
  assert.equal(first.meta.format, 'api-sync');
  assert.equal(first.toolCalls[0]!.name, 'question');
  const questionItem = (first.toolCalls[0]!.args as any).questions[0];
  assert.match(questionItem.question, /`greet`/);
  assert.match(questionItem.question, /src\/app\.ts:3/);
  assert.deepEqual(questionItem.options.map((o: any) => o.label), ['Apply change only', 'Cancel']);
  const apiImpact = first.meta.apiImpact as any;
  assert.equal(apiImpact.changes[0].symbol, 'greet');
  assert.equal(apiImpact.callSiteCount, 1);

  const answered = decide({
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: SIG_DIFF },
      { role: 'assistant', content: null, tool_calls: [askCall(first.toolCalls[0]!.id, first.toolCalls[0]!.name, first.toolCalls[0]!.args)] },
      { role: 'tool', tool_call_id: first.toolCalls[0]!.id, content: `User has answered your questions: "${questionItem.question}"="Apply change only"` },
    ],
    tools,
  }, { root, sessionId });
  assert.equal(answered.mode, 'tools');
  assert.equal(answered.meta.format, 'ask-answer');
  const edit = answered.toolCalls[0]!;
  assert.equal(edit.name, 'edit');
  assert.equal((edit.args as any).filePath, 'src/util.ts');
  assert.match(String((edit.args as any).newString), /excited: boolean/);
});

test('cancelling the API question applies nothing', () => {
  resetPending();
  const root = makeRepo({ 'src/util.ts': UTIL, 'src/app.ts': APP });
  const sessionId = 'api-cancel';
  const tools = [QUESTION_TOOL, EDIT_TOOL];
  const first = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: SIG_DIFF }],
    tools,
  }, { root, sessionId });
  const call = first.toolCalls[0]!;
  const questionItem = (call.args as any).questions[0];
  const cancelled = decide({
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: SIG_DIFF },
      { role: 'assistant', content: null, tool_calls: [askCall(call.id, call.name, call.args)] },
      { role: 'tool', tool_call_id: call.id, content: `User has answered your questions: "${questionItem.question}"="Cancel"` },
    ],
    tools,
  }, { root, sessionId });
  assert.equal(cancelled.mode, 'text');
  assert.deepEqual(cancelled.toolCalls, []);
  assert.match(cancelled.text || '', /nothing was applied|nothing was written/i);
});

test('without an ask tool the API impact is surfaced as a warning and metadata', () => {
  resetPending();
  const root = makeRepo({ 'src/util.ts': UTIL, 'src/app.ts': APP });
  const result = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: SIG_DIFF }],
    tools: [EDIT_TOOL],
  }, { root, sessionId: 'api-no-ask' });
  assert.equal(result.mode, 'tools');
  assert.equal(result.toolCalls[0]!.name, 'edit');
  assert.ok(result.meta.warnings.some((w) => /API change impact: signature-changed `greet`/.test(w)));
  const apiImpact = result.meta.apiImpact as any;
  assert.equal(apiImpact.changes[0].symbol, 'greet');
  assert.equal(apiImpact.callSiteCount, 1);
});

test('Python signature changes find Python call sites through imports', () => {
  const root = makeRepo({
    'src/util.py': 'def greet(name):\n    return "hi " + name\n',
    'src/app.py': 'from util import greet\n\nprint(greet("world"))\n',
  });
  const diff = [
    '--- a/src/util.py',
    '+++ b/src/util.py',
    '@@ -1,2 +1,2 @@',
    '-def greet(name):',
    '+def greet(name, excited=False):',
    '     return "hi " + name',
  ].join('\n');
  const report = analyzeApiImpact(parseAny(diff).ops, { root });
  assert.equal(report.indexReady, true);
  const change = report.changes.find((c) => c.symbol === 'greet');
  assert.ok(change);
  assert.equal(change.kind, 'signature-changed');
  assert.equal(change.callSites.length, 1);
  assert.equal(change.callSites[0]!.file, 'src/app.py');
  assert.equal(change.callSites[0]!.line, 3);
});
