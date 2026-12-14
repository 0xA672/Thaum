import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAny } from '../src/diff-parser.js';
import { planCalls, buildDirectToolCall, canonicalPatch, indexTools, pickTool } from '../src/tool-adapter.js';

const fn = (name: string, props: string[], required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p: string) => [p, {}])), required } },
});

const OPENCODE_TOOLS = [
  fn('edit', ['path', 'oldString', 'newString', 'replaceAll'], ['path', 'oldString', 'newString']),
  fn('write', ['path', 'content'], ['path', 'content']),
  fn('bash', ['command'], ['command']),
  fn('read', ['path'], ['path']),
];

const updateOp = parseAny([
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n')).ops;

test('maps an update hunk to opencode edit(path, oldString, newString)', () => {
  const { calls, notes } = planCalls(updateOp, OPENCODE_TOOLS);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'edit');
  assert.equal(calls[0].args.path, 'src/app.js');
  assert.equal(calls[0].args.oldString, 'const a = 1;\nconst b = 2;');
  assert.equal(calls[0].args.newString, 'const a = 1;\nconst b = 3;');
  assert.match(calls[0].id, /^call_/);
  assert.deepEqual(notes, []);
});

test('adapts to renamed parameters (filePath / old_string / new_string)', () => {
  const tools = [fn('edit', ['filePath', 'old_string', 'new_string'], ['filePath', 'old_string', 'new_string'])];
  const { calls } = planCalls(updateOp, tools);
  assert.equal(calls[0].name, 'edit');
  assert.equal(calls[0].args.filePath, 'src/app.js');
  assert.equal(calls[0].args.old_string, 'const a = 1;\nconst b = 2;');
  assert.equal(calls[0].args.new_string, 'const a = 1;\nconst b = 3;');
});

test('uses the patch tool for deletes and multi-file work', () => {
  const tools = [...OPENCODE_TOOLS, fn('patch', ['patchText'], ['patchText'])];
  const ops: Op[] = [
    { kind: 'delete', path: 'src/old.js' },
    ...updateOp,
  ];
  const { calls, strategy } = planCalls(ops, tools);
  assert.equal(strategy, 'patch');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'patch');
  assert.match(String(calls[0].args.patchText), /\*\*\* Begin Patch/);
  assert.match(String(calls[0].args.patchText), /\*\*\* Delete File: src\/old\.js/);
  assert.match(String(calls[0].args.patchText), /\*\*\* End Patch/);
});

test('pure insertion without context falls back to a line-number shell script', () => {
  const ops: Op[] = [{
    kind: 'update',
    path: 'src/x.js',
    hunks: [{ changes: [{ type: 'add', text: 'const extra = 1;' }], header: '@@ -0,0 +1,1 @@', startOld: 0, startNew: 1 }],
  }];
  const { calls, notes } = planCalls(ops, OPENCODE_TOOLS);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'bash');
  assert.match(String(calls[0].args.command), /^(?:node -e|python3 -c)/);
  assert.ok(notes.some((n) => /no context/.test(n)));
});

test('direct NL tool requests are schema-mapped too', () => {
  const call = buildDirectToolCall({ kind: 'bash', values: { command: 'npm test' } }, OPENCODE_TOOLS, []);
  assert.equal(call!.name, 'bash');
  assert.equal((call!.args as any).command, 'npm test');
  const read = buildDirectToolCall({ kind: 'read', values: { path: 'src/a.js' } }, OPENCODE_TOOLS, []);
  assert.equal(read!.name, 'read');
  assert.equal((read!.args as any).path, 'src/a.js');
});

test('canonical patch excludes unified numeric hunk headers', () => {
  const text = canonicalPatch(updateOp, []);
  assert.match(text, /\*\*\* Update File: src\/app\.js/);
  assert.doesNotMatch(text, /@@ -1,3/);
  assert.match(text, /-const b = 2;/);
  assert.match(text, /\+const b = 3;/);
});

test('tool index ignores todo/task/parallel tools as edit/write candidates', () => {
  const index = indexTools([fn('todowrite', ['content']), fn('edit', ['path'])]);
  const t = pickTool(index, 'write');
  assert.equal(t, null);
  assert.equal(pickTool(index, 'edit')!.name, 'edit');
});
