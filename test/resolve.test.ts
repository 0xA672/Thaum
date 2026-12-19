import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import { parseAny, hunkOld, hunkNew } from '../src/diff-parser.js';
import { normalizeText } from '../src/normalize.js';
import { parseIntent } from '../src/intents.js';
import {
  compileIgnore, isIgnored, globToRegex, scanRepo, resolveUnresolved, applySelections,
  selectFromAnswer, selectFromPicks, describeQuestions, probeStrength, needsOccurrenceCheck,
} from '../src/resolve.js';
import { buildAskCalls } from '../src/tool-adapter.js';
import { decide } from '../src/respond.js';
import { resetPending } from '../src/pending.js';

/* --------------------------------- helpers -------------------------------- */

function repo(files: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-resolve-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, String(content));
  }
  return root;
}

const parse = (raw: string, opts: Opts = {}) => parseAny(normalizeText(raw, opts), opts);
/** Only update ops carry hunks; the tests assert on those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);
const opts = (root: string, extra: Opts = {}) => ({ root, repoSearch: true, ...extra });

const PATHLESS = ['@@ -1,3 +1,3 @@', ' const alpha = 1;', '-const shared = 2;', '+const shared = 20;', ' const omega = 3;'].join('\n');

/* -------------------------------- gitignore ------------------------------- */

test('gitignore subset: comments, negation, anchoring, directories', () => {
  const rules = compileIgnore(['# comment', 'dist/', '*.log', '!keep.log', '/root-only.txt', '**/generated/*.js'].join('\n'));
  assert.equal(isIgnored('dist/a/b.js', rules), true);
  assert.equal(isIgnored('pkg/dist/b.js', rules), true);
  assert.equal(isIgnored('debug.log', rules), true);
  assert.equal(isIgnored('keep.log', rules), false, 'a later negation wins');
  assert.equal(isIgnored('root-only.txt', rules), true);
  assert.equal(isIgnored('nested/root-only.txt', rules), false, 'a leading / anchors to the root');
  assert.equal(isIgnored('src/generated/x.js', rules), true);
  assert.equal(isIgnored('src/generated/x.ts', rules), false);
});

test('globToRegex handles ** and single stars', () => {
  assert.match('src/a/b/c.ts', new RegExp(`^${globToRegex('src/**/*.ts')}$`));
  assert.doesNotMatch('src/a/b/c.js', new RegExp(`^${globToRegex('src/**/*.ts')}$`));
  assert.doesNotMatch('src/a/b/c.ts', new RegExp(`^${globToRegex('src/*.ts')}$`), 'a single star does not cross directories');
});

/* ---------------------------------- scan ---------------------------------- */

test('the scan skips vendored, ignored and binary files and stays bounded', () => {
  const root = repo({
    'src/a.js': 'const shared = 2;\n',
    'node_modules/pkg/b.js': 'const shared = 2;\n',
    'dist/c.js': 'const shared = 2;\n',
    'src/logo.png': 'const shared = 2;\0binary',
    '.gitignore': 'dist/\n',
  });
  const scan = scanRepo(['const shared = 2;'], opts(root));
  assert.deepEqual(scan.hits.get('const shared = 2;')!.map((c) => c.path), ['src/a.js']);
  assert.equal(scan.truncated, false);

  const bounded = scanRepo(['const shared = 2;'], opts(root, { repoSearchMaxFiles: 0 }));
  assert.equal(bounded.files, 0);
  assert.equal(bounded.truncated, true, 'the walk stops at its file budget instead of running long');
});

test('a probe needs enough substance to identify a file', () => {
  assert.equal(probeStrength('}').ok, false);
  assert.equal(probeStrength('  return x;').ok, true);
});

/* ------------------------------- resolution ------------------------------- */

test('a pathless hunk with one match is bound to that file', () => {
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'unrelated();\n',
  });
  const parsed = parse(PATHLESS);
  assert.equal(parsed.ops.length, 1);
  assert.equal(parsed.ops[0]!.path, null);
  assert.equal(parsed.ops[0]!.unresolved, true);

  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.equal(res.ops.length, 1);
  assert.equal(res.ops[0]!.path, 'src/a.js');
  assert.equal(res.ops[0]!.unresolved, undefined);
  assert.equal(res.ops[0]!.resolved!.source, 'repo');
  assert.ok(res.texts.get('src/a.js')!.includes('const shared = 2;'), 'the bytes are kept for anchoring');
});

test('a pathless hunk in two files becomes a question, not a guess', () => {
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
  });
  const parsed = parse(PATHLESS);
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.ops.length, 0, 'nothing is emitted while the answer is open');
  assert.equal(res.questions.length, 1);
  const q = res.questions[0];
  assert.equal(q.kind, 'file');
  assert.deepEqual(q.options.map((o) => o.value!.path), ['src/a.js', 'src/b.js']);
  assert.equal(q.multiple, true);
  assert.ok(q.options.every((o) => o.label === o.value!.path), 'the label is the path the answer comes back as');
  assert.match(describeQuestions(res.questions), /1\. src\/a\.js/);

  const applied = applySelections(parsed.ops, res.questions, new Map([[0, [1]]]));
  assert.equal(applied.ops.length, 1);
  assert.equal(applied.ops[0]!.path, 'src/b.js');
});

test('a hunk that matches nothing is reported, never guessed', () => {
  const root = repo({ 'src/a.js': 'nothing like it here\n' });
  const parsed = parse(PATHLESS);
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.equal(res.ops.length, 0);
  assert.equal(res.unresolved.length, 1);
  assert.match(res.unresolved[0].reason, /no file/);
});

test('a probe too short to identify a file is refused with advice', () => {
  const root = repo({ 'src/a.js': '}\n' });
  const parsed = parse(['@@ -1 +1 @@', '-}', '+{'].join('\n'));
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.match(res.unresolved[0].reason, /too short/);
});

test('the @@ header is not needed: siblings narrow a shared candidate', () => {
  // Hunk 1 exists in both files, hunk 2 only in src/b.js -> both belong to b.
  const diff = [
    '@@ -1,2 +1,2 @@',
    ' const onlyB = 1;',
    '-const shared = 2;',
    '+const shared = 9;',
    '@@ -8,2 +8,2 @@',
    ' const unique = 8;',
    '-const tail = 3;',
    '+const tail = 4;',
  ].join('\n');
  const root = repo({
    'src/a.js': 'const shared = 2;\n',
    'src/b.js': 'const onlyB = 1;\nconst shared = 2;\nconst unique = 8;\nconst tail = 3;\n',
  });
  const parsed = parse(diff);
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.equal(res.ops.length, 1);
  assert.equal(res.ops[0]!.path, 'src/b.js');
  assert.equal(hunksOf(res.ops[0]).length, 2);
});

/* ---------------------------- named-file repeats --------------------------- */

test('a named file with repeated text asks which occurrence', () => {
  const root = repo({ 'lib/repeat.js': 'log(1);\nkeep();\ndrop();\nkeep();\ndrop();\n' });
  const intent = parseIntent(normalizeText('replace "drop();" with "throw new Error();" in lib/repeat.js'));
  const op = intent.ops[0];
  assert.equal(needsOccurrenceCheck(op), true);

  const res = resolveUnresolved([op], { opts: opts(root) });
  assert.equal(res.questions.length, 1);
  const q = res.questions[0];
  assert.equal(q.kind, 'occurrence');
  assert.deepEqual(q.options.slice(0, 2).map((o) => o.value!.line), [3, 5]);
  assert.equal(q.options[q.options.length - 1]!.value!.all, true);

  // Choosing one occurrence sets the @@ prior so anchoring can grow context.
  const one = applySelections([op], res.questions, new Map([[0, [1]]]));
  assert.equal(one.ops[0]!.path, 'lib/repeat.js');
  assert.equal(hunksOf(one.ops[0])[0].startOld, 5);
  assert.notEqual(one.ops[0]!.replaceAll, true, 'one occurrence is not a replaceAll');

  // "All occurrences" turns the op into a replaceAll.
  const all = applySelections([op], res.questions, new Map([[0, [2]]]));
  assert.equal(all.ops[0]!.replaceAll, true);
});

test('a unique needle in a named file is emitted without asking', () => {
  const root = repo({ 'lib/one.js': 'const a = 1;\nconst b = 2;\n' });
  const op = parseIntent(normalizeText('replace "const b = 2;" with "const b = 3;" in lib/one.js')).ops[0];
  const res = resolveUnresolved([op], { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.equal(res.ops.length, 1);
  assert.equal(res.ops[0]!.path, 'lib/one.js');
});

/* ------------------------------- replace all ------------------------------ */

test('replace all fans out across files and stops to confirm above the threshold', () => {
  const root = repo({
    'src/a.js': 'const shared = 2;\n',
    'src/b.js': 'const shared = 2;\n',
    'src/c.js': 'const shared = 2;\n',
  });
  const op = parseIntent(normalizeText('replace all "const shared = 2;" with "const shared = 7;"')).ops[0];

  const flat = resolveUnresolved([op], { opts: opts(root, { replaceAllConfirmAbove: 10 }) });
  assert.equal(flat.questions.length, 0);
  assert.deepEqual(flat.ops.map((o) => o.path), ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.ok(flat.ops.every((o) => o.replaceAll === true));

  const gated = resolveUnresolved([op], { opts: opts(root, { replaceAllConfirmAbove: 2 }) });
  assert.equal(gated.questions.length, 1);
  assert.equal(gated.questions[0]!.kind, 'confirm');
  assert.equal(gated.questions[0]!.options[0]!.value!.apply, true);

  const yes = applySelections([op], gated.questions, new Map([[0, [0]]]));
  assert.equal(yes.ops.length, 3);
  const no = applySelections([op], gated.questions, new Map([[0, [1]]]));
  assert.equal(no.ops.length, 0);
  assert.match(no.warnings.join(' '), /cancelled/);
});

test('a glob scope narrows the fan-out', () => {
  const root = repo({
    'src/a.ts': 'const shared = 2;\n',
    'src/deep/b.ts': 'const shared = 2;\n',
    'src/c.js': 'const shared = 2;\n',
  });
  const op = parseIntent(normalizeText('replace all "const shared = 2;" with "const shared = 7;" in src/**/*.ts')).ops[0];
  const res = resolveUnresolved([op], { opts: opts(root) });
  assert.deepEqual(res.ops.map((o) => o.path), ['src/a.ts', 'src/deep/b.ts']);
});

/* ------------------------------ answer parsing ---------------------------- */

test("opencode's answer shape is read back to the chosen option", () => {
  const questions: Question[] = [{
    kind: 'file', header: 'Which file',
    question: 'Which file should I edit?',
    options: [
      { label: 'src/a.js', description: '', value: { path: 'src/a.js', hunks: [0] } },
      { label: 'src/b.js', description: '', value: { path: 'src/b.js', hunks: [0] } },
    ],
    multiple: true,
  }];
  const text = 'User has answered your questions: "Which file should I edit?"="src/b.js". You can now continue with the user\'s answers in mind.';
  assert.deepEqual([...selectFromAnswer(text, questions).get(0)!], [1]);
  assert.deepEqual([...selectFromAnswer('2', questions).get(0)!], [1]);
  assert.deepEqual([...selectFromAnswer('src/a.js', questions).get(0)!], [0]);
  assert.deepEqual([...selectFromAnswer('all', questions).get(0)!], [0, 1]);
  assert.equal(selectFromAnswer('The user dismissed this question', questions).size, 0);
});

test('an option label wins over the every-option shortcut', () => {
  const questions: Question[] = [{
    kind: 'occurrence', header: 'Which match', question: 'Which one?',
    options: [
      { label: 'f.js:3', description: '', value: { path: 'f.js', line: 3 } },
      { label: 'All occurrences', description: '', value: { path: 'f.js', all: true } },
    ],
    multiple: true,
  }];
  assert.deepEqual([...selectFromAnswer('All occurrences', questions).get(0)!], [1]);
  assert.deepEqual([...selectFromAnswer('all', questions).get(0)!], [0, 1]);
});

test('non-interactive picks answer files, occurrences and confirmations', () => {
  const files: Question[] = [{
    kind: 'file', header: 'Which file', question: 'q',
    options: [{ label: 'src/a.js', value: { path: 'src/a.js', hunks: [0] } }, { label: 'src/b.js', value: { path: 'src/b.js', hunks: [0] } }],
  }];
  assert.deepEqual([...selectFromPicks(['src/b.js'], files).get(0)!], [1]);
  assert.deepEqual([...selectFromPicks(['all'], files).get(0)!], [0, 1]);

  const occ: Question[] = [{
    kind: 'occurrence', header: 'Which match', question: 'q',
    options: [{ label: 'f.js:3', value: { path: 'f.js', line: 3 } }, { label: 'f.js:9', value: { path: 'f.js', line: 9 } }],
  }];
  assert.deepEqual([...selectFromPicks(['f.js:9'], occ).get(0)!], [1]);
  assert.deepEqual([...selectFromPicks(['3'], occ).get(0)!], [0]);

  const confirm: Question[] = [{ kind: 'confirm', header: 'Apply?', question: 'q', options: [{ label: 'Yes', value: { apply: true } }, { label: 'No', value: { apply: false } }] }];
  assert.deepEqual([...selectFromPicks(['yes'], confirm).get(0)!], [0]);
  assert.deepEqual([...selectFromPicks(['no'], confirm).get(0)!], [1]);
});

/* ------------------------------- ask adapter ------------------------------ */

const OPENCODE_QUESTION = {
  type: 'function',
  function: {
    name: 'question',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              header: { type: 'string' },
              options: {
                type: 'array',
                items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label', 'description'] },
              },
              multiple: { type: 'boolean' },
            },
            required: ['question', 'header', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
};

test("an ask call matches opencode v2's nested `questions` schema", () => {
  const notes: string[] = [];
  const questions: Question[] = [{
    kind: 'file', header: 'Which file',
    question: 'Which file should I edit? 2 files contain that change.',
    options: [{ label: 'src/a.js', description: '1 match · line 1', value: { path: 'src/a.js', hunks: [0] } }],
    multiple: true,
  }];
  const calls = buildAskCalls(questions, [OPENCODE_QUESTION], notes);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'question');
  assert.ok(calls[0].id.startsWith('sym_ask_'));
  const item = (calls[0].args as Record<string, any>).questions[0];
  assert.deepEqual(Object.keys(item).sort(), ['header', 'multiple', 'options', 'question']);
  assert.equal(item.header.length <= 30, true);
  assert.deepEqual(item.options[0], { label: 'src/a.js', description: '1 match · line 1' });
  assert.equal(item.multiple, true);
});

test('without an ask tool the question degrades to a numbered list', () => {
  const notes: string[] = [];
  const questions: Question[] = [{
    kind: 'file', header: 'Which file', question: 'Which file?',
    options: [{ label: 'src/a.js', description: 'line 1', value: { path: 'src/a.js' } }],
  }];
  assert.deepEqual(buildAskCalls(questions, [{ type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: {} } } } }], notes), []);
  assert.match(notes.join(' '), /no ask tool/);
  assert.match(describeQuestions(questions), /1\. src\/a\.js — line 1/);
});

/* -------------------------------- responder ------------------------------- */

const EDIT_TOOL = {
  type: 'function',
  function: {
    name: 'edit',
    parameters: {
      type: 'object',
      properties: { path: {}, oldString: {}, newString: {}, replaceAll: {} },
      required: ['path', 'oldString', 'newString'],
    },
  },
};

const askTurn = (messages: unknown[], tools: unknown[], runtime: Opts = {}) => decide({ model: 'symbolic-edit', messages, tools }, runtime);
const callMessage = (call: { id: string; name: string; args: Record<string, unknown> }): Record<string, any> => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }],
});
const answerMessage = (call: { id: string; args: Record<string, any> }, labels: string | readonly string[]) => ({
  role: 'tool',
  tool_call_id: call.id,
  content: `User has answered your questions: "${call.args.questions[0]!.question}"="${Array.isArray(labels) ? labels.join(', ') : labels}". You can now continue with the user's answers in mind.`,
});

test('the responder asks once, then applies the answer', () => {
  resetPending();
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
  });
  const runtime = opts(root);

  const asked = askTurn([{ role: 'user', content: PATHLESS }], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  assert.equal(asked.mode, 'tools');
  assert.equal(asked.meta.format, 'ask');
  const call = asked.toolCalls[0];
  assert.equal(call.name, 'question');

  const applied = askTurn([
    { role: 'user', content: PATHLESS },
    callMessage(call),
    answerMessage(call, 'src/b.js'),
  ], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  assert.equal(applied.mode, 'tools');
  assert.equal(applied.meta.format, 'ask-answer');
  assert.equal(applied.toolCalls.length, 1);
  assert.equal(applied.toolCalls[0].args.path, 'src/b.js');
});

test('the responder locates a pathless hunk without asking when it is unique', () => {
  resetPending();
  const root = repo({ 'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n' });
  const res = askTurn([{ role: 'user', content: PATHLESS }], [OPENCODE_QUESTION, EDIT_TOOL], opts(root));
  assert.equal(res.mode, 'tools');
  assert.equal(res.toolCalls[0].name, 'edit');
  assert.equal(res.toolCalls[0].args.path, 'src/a.js');
  assert.match(String(res.toolCalls[0].args.oldString), /const shared = 2;/);
});

test('a dismissed question applies nothing', () => {
  resetPending();
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
  });
  const runtime = opts(root);
  const asked = askTurn([{ role: 'user', content: PATHLESS }], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  const call = asked.toolCalls[0];
  const result = askTurn([
    { role: 'user', content: PATHLESS },
    callMessage(call),
    answerMessage(call, 'The user dismissed this question'),
  ], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  assert.equal(result.mode, 'text');
  assert.equal(result.meta.format, 'ask-dismissed');
  assert.match(result.text, /nothing was applied/i);
});

test('an ask clarification echoes the answer without the opencode @N@ tail', () => {
  resetPending();
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
  });
  const runtime = opts(root);
  const asked = askTurn([{ role: 'user', content: PATHLESS }], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  const call = asked.toolCalls[0];
  const result = askTurn([
    { role: 'user', content: PATHLESS },
    callMessage(call),
    { role: 'user', content: 'no idea\n\n@9@' },
  ], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  assert.equal(result.mode, 'text');
  assert.equal(result.meta.format, 'ask-clarify');
  assert.match(result.text, /I could not read a choice out of "no idea"/);
  assert.doesNotMatch(result.text, /@\d+@/);
});

test('an ask tool result never counts as a landed change', () => {
  resetPending();
  // Two identical files, so turn 1 really does ask rather than edit.
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
  });
  const runtime = opts(root);
  const asked = askTurn([{ role: 'user', content: PATHLESS }], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  assert.equal(asked.toolCalls[0].name, 'question');
  const call = asked.toolCalls[0];
  // A harness that reports the question as done must not also report an edit.
  const result = askTurn([
    { role: 'user', content: PATHLESS },
    callMessage(call),
    { role: 'tool', tool_call_id: call.id, content: 'Asked 1 question' },
  ], [OPENCODE_QUESTION, EDIT_TOOL], runtime);
  assert.doesNotMatch(result.text || '', /Applied \d+ change/);
  assert.equal(result.meta.format, 'ask-clarify');
});

test('repo search can be turned off, and says so', () => {
  const root = repo({ 'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n' });
  const parsed = parse(PATHLESS);
  const res = resolveUnresolved(parsed.ops, { opts: { root, repoSearch: false } });
  assert.equal(res.questions.length, 0);
  assert.match(res.unresolved[0].reason, /repo search is disabled/);
});

/* ------------------------------- bare bodies ------------------------------ */

const BARE_INTERLEAVED = ['-const a = 1;', '+const a = 10;', '-const b = 2;', '+const b = 20;'].join('\n');

test('a bare body becomes two edits when the file has the lines apart', () => {
  const root = repo({ 'src/x.js': 'const a = 1;\nconst middle = 0;\nconst b = 2;\n' });
  const parsed = parse(BARE_INTERLEAVED);
  assert.equal(parsed.ops[0]!.bare, true);

  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.equal(res.ops.length, 1);
  assert.equal(res.ops[0]!.path, 'src/x.js');
  assert.equal(hunksOf(res.ops[0]).length, 2, 'the joined block does not exist, so the split reading wins');
  assert.equal(hunkOld(hunksOf(res.ops[0])[0]), 'const a = 1;');
  assert.equal(hunkNew(hunksOf(res.ops[0])[0]), 'const a = 10;');
  assert.equal(hunkOld(hunksOf(res.ops[0])[1]), 'const b = 2;');
  assert.equal(hunkNew(hunksOf(res.ops[0])[1]), 'const b = 20;');
});

test('the same bare body stays one edit when the lines are adjacent', () => {
  const root = repo({ 'src/y.js': 'const a = 1;\nconst b = 2;\n' });
  const parsed = parse(BARE_INTERLEAVED);
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 0);
  assert.equal(hunksOf(res.ops[0]).length, 1, 'a contiguous block is the literal reading');
  assert.equal(hunkOld(hunksOf(res.ops[0])[0]), 'const a = 1;\nconst b = 2;');
  assert.match(res.warnings.join(' '), /reads either as one edit or as 2 separate edits/);
});

test('a bare body keeps context lines in the probe and in the edit', () => {
  const root = repo({ 'src/z.js': 'keep();\nconst a = 1;\ntail();\n' });
  const parsed = parse([' keep();', '-const a = 1;', '+const a = 10;', ' tail();'].join('\n'));
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.ops[0]!.path, 'src/z.js');
  assert.equal(hunkOld(hunksOf(res.ops[0])[0]), 'keep();\nconst a = 1;\ntail();');
  assert.equal(hunkNew(hunksOf(res.ops[0])[0]), 'keep();\nconst a = 10;\ntail();');
});

test('a bare deletion body resolves to a delete-these-lines edit', () => {
  const root = repo({ 'src/d.js': 'const a = 1;\nconst b = 2;\n' });
  const parsed = parse(['-const a = 1;', '-const b = 2;'].join('\n'));
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.ops[0]!.path, 'src/d.js');
  assert.equal(hunkNew(hunksOf(res.ops[0])[0]), '');
});

test('a bare body in two files asks which one, then resolves', () => {
  const root = repo({ 'src/p.js': 'const a = 1;\n', 'src/q.js': 'const a = 1;\n' });
  const parsed = parse(['-const a = 1;', '+const a = 10;'].join('\n'));
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.questions.length, 1);
  assert.deepEqual(res.questions[0]!.options.map((o) => o.value!.path), ['src/p.js', 'src/q.js']);

  const applied = applySelections(parsed.ops, res.questions, new Map([[0, [1]]]));
  assert.equal(applied.ops[0]!.path, 'src/q.js');
  assert.equal((applied.ops[0]!.kind === "update" ? applied.ops[0]!.hunks.length : 0), 1);
});

test('a bare body that matches nothing is reported', () => {
  const root = repo({ 'src/other.js': 'unrelated();\n' });
  const parsed = parse(['-const zzz = 1;', '+const zzz = 2;'].join('\n'));
  const res = resolveUnresolved(parsed.ops, { opts: opts(root) });
  assert.equal(res.ops.length, 0);
  assert.match(res.unresolved[0].reason, /no file/);
});

test('the responder applies a bare body without a header', () => {
  resetPending();
  const root = repo({ 'src/only.js': 'const a = 1;\nconst tail = 0;\n' });
  const body = ['-const a = 1;', '+const a = 99;'].join('\n');
  const result = askTurn([{ role: 'user', content: body }], [OPENCODE_QUESTION, EDIT_TOOL], opts(root));
  assert.equal(result.mode, 'tools');
  const call = result.toolCalls[0];
  assert.equal(call.name, 'edit');
  assert.equal(call.args.path, 'src/only.js');
  assert.equal(call.args.oldString, 'const a = 1;');
  assert.equal(call.args.newString, 'const a = 99;');
});
