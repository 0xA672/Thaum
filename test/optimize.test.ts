// Tests for low-intrusion deterministic patch optimization suggestions.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseAny } from '../src/diff-parser.js';
import { applyOpsToText } from '../src/anchors.js';
import {
  analyzeOptimizations, buildOptimizeQuestion, describeOptimizations,
} from '../src/optimize.js';
import { decide } from '../src/respond.js';
import { resetPending } from '../src/pending.js';
import { requestPhaseOf } from '../src/turn-phase.js';

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-opt-'));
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

function askCall(id: string, name: string, args: unknown): Record<string, unknown> {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

const BEFORE = [
  'export function hasId(items: string[], id: string): boolean {',
  '  return items.indexOf(id) >= 0;',
  '}',
  '',
].join('\n');

const DIFF = [
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' export function hasId(items: string[], id: string): boolean {',
  '-  return items.indexOf(id) >= 0;',
  '+  const found = items.indexOf(id) !== -1;',
  '+  return found;',
  ' }',
].join('\n');

test('optimization rules suggest .includes(), object spread, compound assignment and chained comparison', () => {
  const includesOps = parseAny(DIFF).ops;
  const includes = analyzeOptimizations(includesOps);
  assert.equal(includes.findings.length, 1);
  assert.equal(includes.findings[0]!.rule, 'use-includes');
  assert.equal(includes.findings[0]!.file, 'src/a.ts');
  assert.equal(includes.findings[0]!.line, 2);
  assert.equal(includes.findings[0]!.after, 'items.includes(id)');
  assert.ok(includes.optimizedOps);
  const rewritten = applyOpsToText(BEFORE, includes.optimizedOps!, {});
  assert.equal(rewritten.ok, true);
  assert.match(rewritten.text, /items\.includes\(id\)/);
  assert.doesNotMatch(rewritten.text, /indexOf/);

  const spreadDiff = [
    '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1 +1 @@',
    '-const merged = { ...defaults, ...overrides };',
    '+const merged = Object.assign({}, defaults, overrides);',
  ].join('\n');
  const spread = analyzeOptimizations(parseAny(spreadDiff).ops);
  assert.equal(spread.findings[0]?.rule, 'use-object-spread');
  assert.equal(spread.findings[0]?.after, '({ ...defaults, ...overrides })');

  const compoundDiff = [
    '--- a/src/c.ts', '+++ b/src/c.ts', '@@ -1 +1 @@',
    '-count += 1;',
    '+count = count + 1;',
  ].join('\n');
  const compound = analyzeOptimizations(parseAny(compoundDiff).ops);
  assert.equal(compound.findings[0]?.rule, 'use-compound-assignment');
  assert.match(compound.findings[0]!.after, /count \+= 1/);

  const pyDiff = [
    '--- a/src/d.py', '+++ b/src/d.py', '@@ -1 +1 @@',
    '-if low < value < high:',
    '+if low < value and value < high:',
  ].join('\n');
  const py = analyzeOptimizations(parseAny(pyDiff).ops);
  assert.equal(py.findings[0]?.rule, 'python-chained-comparison');
  assert.match(py.findings[0]!.after, /low < value < high/);
});

test('optimizer is conservative: skips docs/comments/replace-all, caps suggestions, honors opt-out', () => {
  const docDiff = [
    '--- a/docs/example.ts', '+++ b/docs/example.ts', '@@ -1 +1 @@',
    '-const x = items.indexOf(id) >= 0;',
    '+const x = items.indexOf(id) !== -1;',
  ].join('\n');
  assert.equal(analyzeOptimizations(parseAny(docDiff).ops).findings.length, 0);

  const commentDiff = [
    '--- a/src/c.ts', '+++ b/src/c.ts', '@@ -1 +1 @@',
    '-// old',
    '+// items.indexOf(id) !== -1',
  ].join('\n');
  assert.equal(analyzeOptimizations(parseAny(commentDiff).ops).findings.length, 0);

  const fiveLines = [
    '--- a/src/m.ts', '+++ b/src/m.ts', '@@ -1,0 +1,5 @@',
    '+items.indexOf(a) !== -1;',
    '+items.indexOf(b) !== -1;',
    '+items.indexOf(c) !== -1;',
    '+items.indexOf(d) !== -1;',
    '+items.indexOf(e) !== -1;',
  ].join('\n');
  const capped = analyzeOptimizations(parseAny(fiveLines).ops);
  assert.equal(capped.findings.length, 4);

  const disabled = analyzeOptimizations(parseAny(DIFF).ops, { optimizeSuggestions: false });
  assert.equal(disabled.findings.length, 0);
  assert.equal(disabled.optimizedOps, null);

  assert.equal(describeOptimizations(capped.findings).split('\n').length >= 8, true);
  const q = buildOptimizeQuestion(capped.findings)!;
  assert.deepEqual(q.options.map((o) => o.label), ['Use suggested rewrite', 'Keep my version']);
  assert.equal(q.options[0]!.value?.optimized, true);
  assert.equal(q.options[1]!.value?.apply, true);
  assert.equal(q.options[1]!.value?.optimized, undefined);
  assert.equal(requestPhaseOf('optimization-suggest', 'tools'), 'ask');
});

test('with an ask tool the patch triggers one optional question; accepting applies the rewrite', () => {
  resetPending();
  const root = makeRepo({ 'src/a.ts': BEFORE });
  const tools = [QUESTION_TOOL, EDIT_TOOL];
  const sessionId = 'opt-accept';
  const first = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools,
  }, { root, sessionId });
  assert.equal(first.mode, 'tools');
  assert.equal(first.meta.format, 'optimization-suggest');
  assert.equal(first.toolCalls.length, 1);
  assert.equal(first.toolCalls[0]!.name, 'question');
  const questionItem = (first.toolCalls[0]!.args as any).questions[0];
  assert.match(questionItem.question, /Use `\.includes\(\)`/);
  assert.match(questionItem.question, /items\.indexOf\(id\) !== -1/);
  assert.match(questionItem.question, /items\.includes\(id\)/);
  assert.deepEqual(questionItem.options.map((o: any) => o.label), ['Use suggested rewrite', 'Keep my version']);
  const optMeta = first.meta.optimization as any;
  assert.equal(optMeta.findings.length, 1);
  assert.equal(optMeta.pending, true);
  assert.equal(optMeta.applied, false);

  const answered = decide({
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: DIFF },
      {
        role: 'assistant', content: null,
        tool_calls: [askCall(first.toolCalls[0]!.id, first.toolCalls[0]!.name, first.toolCalls[0]!.args)],
      },
      {
        role: 'tool', tool_call_id: first.toolCalls[0]!.id,
        content: `User has answered your questions: "${questionItem.question}"="Use suggested rewrite"`,
      },
    ],
    tools,
  }, { root, sessionId });
  assert.equal(answered.mode, 'tools');
  assert.equal(answered.meta.format, 'ask-answer');
  assert.equal(answered.toolCalls[0]!.name, 'edit');
  assert.equal((answered.toolCalls[0]!.args as any).filePath, 'src/a.ts');
  assert.match(String((answered.toolCalls[0]!.args as any).newString), /items\.includes\(id\)/);
  assert.doesNotMatch(String((answered.toolCalls[0]!.args as any).newString), /indexOf/);
  assert.ok(answered.meta.warnings.some((w) => /applied suggested optimization rewrite/.test(w)));
  // decide() itself does not touch disk.
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), BEFORE);
});

test('choosing Keep my version applies the user hunk exactly; no ask tool never blocks', () => {
  resetPending();
  const root = makeRepo({ 'src/a.ts': BEFORE });
  const tools = [QUESTION_TOOL, EDIT_TOOL];
  const first = decide({
    model: 'symbolic-edit', messages: [{ role: 'user', content: DIFF }], tools,
  }, { root, sessionId: 'opt-keep' });
  const questionItem = (first.toolCalls[0]!.args as any).questions[0];
  const kept = decide({
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: DIFF },
      {
        role: 'assistant', content: null,
        tool_calls: [askCall(first.toolCalls[0]!.id, first.toolCalls[0]!.name, first.toolCalls[0]!.args)],
      },
      {
        role: 'tool', tool_call_id: first.toolCalls[0]!.id,
        content: `User has answered your questions: "${questionItem.question}"="Keep my version"`,
      },
    ],
    tools,
  }, { root, sessionId: 'opt-keep' });
  assert.equal(kept.mode, 'tools');
  assert.equal(kept.toolCalls[0]!.name, 'edit');
  assert.match(String((kept.toolCalls[0]!.args as any).newString), /items\.indexOf\(id\) !== -1/);
  assert.doesNotMatch(String((kept.toolCalls[0]!.args as any).newString), /includes/);

  resetPending();
  const noAskRoot = makeRepo({ 'src/a.ts': BEFORE });
  const noAsk = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: [EDIT_TOOL],
  }, { root: noAskRoot, sessionId: 'opt-no-ask' });
  assert.equal(noAsk.mode, 'tools');
  assert.equal(noAsk.toolCalls[0]!.name, 'edit');
  assert.match(String((noAsk.toolCalls[0]!.args as any).newString), /items\.indexOf\(id\) !== -1/);
  assert.doesNotMatch(String((noAsk.toolCalls[0]!.args as any).newString), /includes/);
  const m = noAsk.meta.optimization as any;
  assert.equal(m.findings.length, 1);
  assert.equal(m.pending, false);
  assert.match(m.reason, /no question tool/);
});

test('already idiomatic hunks and API-breaking diffs are not sidetracked by optimization questions', () => {
  resetPending();
  const root = makeRepo({ 'src/a.ts': BEFORE });
  const idiomatic = [
    '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,3 +1,3 @@',
    ' export function hasId(items: string[], id: string): boolean {',
    '-  return items.indexOf(id) >= 0;',
    '+  return items.includes(id);',
    ' }',
  ].join('\n');
  const tools = [QUESTION_TOOL, EDIT_TOOL];
  const direct = decide({
    model: 'symbolic-edit', messages: [{ role: 'user', content: idiomatic }], tools,
  }, { root, sessionId: 'opt-idiomatic' });
  assert.equal(direct.mode, 'tools');
  assert.equal(direct.toolCalls[0]!.name, 'edit');
  assert.equal(direct.meta.optimization, undefined);

  // API impact has priority over an optional optimization suggestion.
  const sigDiff = [
    '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,3 +1,3 @@',
    '-export function hasId(items: string[], id: string): boolean {',
    '+export function hasId(items: string[], id: string, strict: boolean): boolean {',
    '-  return items.indexOf(id) >= 0;',
    '+  return items.indexOf(id) !== -1;',
    ' }',
  ].join('\n');
  const apiRoot = makeRepo({
    'src/a.ts': BEFORE,
    'src/use.ts': 'import { hasId } from "./a";\nexport const ok = hasId([], "x");\n',
  });
  const api = decide({
    model: 'symbolic-edit', messages: [{ role: 'user', content: sigDiff }], tools,
  }, { root: apiRoot, sessionId: 'opt-api-priority' });
  assert.equal(api.meta.format, 'api-sync');
  assert.equal(api.toolCalls[0]!.name, 'question');
});
