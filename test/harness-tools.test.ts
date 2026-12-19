import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAny } from '../src/diff-parser.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { planCalls, buildDirectToolCall, indexTools, pickTool } from '../src/tool-adapter.js';

const fn = (name: string, props: Record<string, any>, required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: props, required } },
});

const PI_TOOLS = [
  fn('read', { path: {}, offset: {}, limit: {} }, ['path']),
  fn('bash', { command: {}, timeout: {} }, ['command']),
  fn('edit', {
    path: {},
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: { oldText: {}, newText: {} },
        required: ['oldText', 'newText'],
      },
    },
  }, ['path', 'edits']),
  fn('write', { path: {}, content: {} }, ['path', 'content']),
  fn('find', { pattern: {}, path: {}, limit: {} }, ['pattern']),
  fn('grep', { pattern: {}, path: {}, glob: {} }, ['pattern']),
  fn('ls', { path: {}, limit: {} }, []),
];

const OPENCODE_TOOLS = [
  fn('read', { filePath: {}, offset: {}, limit: {} }, ['filePath']),
  fn('glob', { pattern: {}, path: {} }, ['pattern']),
  fn('grep', { pattern: {}, path: {}, include: {} }, ['pattern']),
  fn('webfetch', { url: {}, format: {}, timeout: {} }, ['url']),
  fn('websearch', { query: {} }, ['query']),
  fn('todowrite', {
    todos: {
      type: 'array',
      items: { type: 'object', properties: { content: {}, status: {}, priority: {} } },
    },
  }, ['todos']),
  fn('question', {
    questions: {
      type: 'array',
      items: { type: 'object', properties: { question: {}, header: {}, options: {} }, required: ['question', 'header', 'options'] },
    },
  }, ['questions']),
  fn('edit', { filePath: {}, oldString: {}, newString: {}, replaceAll: {} }, ['filePath', 'oldString', 'newString']),
];

const updateOp = parseAny([
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n')).ops;

test('Pi edit-array schema maps a replace hunk to edits:[{oldText,newText}]', () => {
  const { calls, notes } = planCalls(updateOp, PI_TOOLS, { prefer: 'edit' });
  assert.equal(calls.length, 1, notes.join('; '));
  assert.equal(calls[0]!.name, 'edit');
  const args = calls[0]!.args as any;
  assert.equal(args.path, 'src/app.js');
  assert.deepEqual(args.edits, [{ oldText: 'const a = 1;\nconst b = 2;', newText: 'const a = 1;\nconst b = 3;' }]);
  assert.ok(!notes.some((n) => /missing required/.test(n)));
});

test('Pi read/find/ls/grep schemas are mapped from direct tool requests', () => {
  const read = buildDirectToolCall({ kind: 'read', values: { path: 'src/a.ts' } }, PI_TOOLS, []);
  assert.equal(read!.name, 'read');
  assert.equal((read!.args as any).path, 'src/a.ts');

  const find = buildDirectToolCall({ kind: 'glob', values: { pattern: 'src/**/*.ts' } }, PI_TOOLS, []);
  assert.equal(find!.name, 'find');
  assert.equal((find!.args as any).pattern, 'src/**/*.ts');

  const ls = buildDirectToolCall({ kind: 'list', values: { path: 'src' } }, PI_TOOLS, []);
  assert.equal(ls!.name, 'ls');
  assert.equal((ls!.args as any).path, 'src');

  const grep = buildDirectToolCall({ kind: 'grep', values: { pattern: 'TODO', include: '*.ts' } }, PI_TOOLS, []);
  assert.equal(grep!.name, 'grep');
  assert.equal((grep!.args as any).pattern, 'TODO');
  assert.equal((grep!.args as any).glob, '*.ts');
});

test('OpenCode webfetch, websearch, todowrite and list directory work from natural language', () => {
  const fetchIntent = parseIntent(normalizeText('fetch https://example.com/docs as markdown'));
  assert.equal(fetchIntent.intent, 'webfetch');
  const fetchCall = buildDirectToolCall(fetchIntent.directTool!, OPENCODE_TOOLS, []);
  assert.equal(fetchCall!.name, 'webfetch');
  assert.deepEqual(fetchCall!.args, { url: 'https://example.com/docs', format: 'markdown' });

  const searchIntent = parseIntent(normalizeText('web search for symbolic diff'));
  assert.equal(searchIntent.intent, 'websearch');
  const searchCall = buildDirectToolCall(searchIntent.directTool!, OPENCODE_TOOLS, []);
  assert.equal(searchCall!.name, 'websearch');
  assert.deepEqual(searchCall!.args, { query: 'symbolic diff' });

  const todoIntent = parseIntent(normalizeText('todo write tests; update docs'));
  assert.equal(todoIntent.intent, 'todo');
  const todoCall = buildDirectToolCall(todoIntent.directTool!, OPENCODE_TOOLS, []);
  assert.equal(todoCall!.name, 'todowrite');
  assert.deepEqual(todoCall!.args.todos, [
    { content: 'write tests', status: 'pending', priority: 'medium' },
    { content: 'update docs', status: 'pending', priority: 'medium' },
  ]);

  const lsIntent = parseIntent(normalizeText('ls src'));
  assert.equal(lsIntent.intent, 'list');
  const lsCall = buildDirectToolCall(lsIntent.directTool!, OPENCODE_TOOLS, []);
  assert.equal(lsCall!.name, 'read', 'OpenCode read falls back for a directory listing when ls is absent');
  assert.equal((lsCall!.args as any).filePath, 'src');
});

test('todowrite is indexed as a todo tool and never selected as write/edit', () => {
  const index = indexTools(OPENCODE_TOOLS);
  assert.equal(pickTool(index, 'todo')!.name, 'todowrite');
  assert.equal(pickTool(index, 'write'), null);
  assert.equal(pickTool(index, 'edit')!.name, 'edit');
});

test('delete asks through the question tool when available, and applies on answer', async () => {
  const { decide } = await import('../src/respond.js');
  const { resetPending } = await import('../src/pending.js');
  const { resetDialogue } = await import('../src/dialogue.js');
  resetPending();
  resetDialogue();
  const sessionId = 'confirm-delete';
  const tools = [...PI_TOOLS, OPENCODE_TOOLS.find((t) => t.function.name === 'question')!];
  const first = decide({
    model: 'symbolic-edit',
    tools,
    messages: [{ role: 'user', content: 'delete file src/old.ts' }],
  }, { sessionId });
  assert.equal(first.mode, 'tools');
  assert.equal(first.toolCalls[0]!.name, 'question');
  const askCall = first.toolCalls[0]!;
  const questions = (askCall.args as any).questions as any[];
  assert.match(questions[0].question, /delete.*src\/old\.ts/);
  assert.deepEqual(questions[0].options.map((o: any) => o.label), ['Apply', 'Cancel']);

  const answer = decide({
    model: 'symbolic-edit',
    tools,
    messages: [
      { role: 'user', content: 'delete file src/old.ts' },
      { role: 'assistant', content: null, tool_calls: [{ id: askCall.id, type: 'function', function: { name: 'question', arguments: JSON.stringify(askCall.args) } }] },
      { role: 'tool', tool_call_id: askCall.id, content: `User has answered your questions: "${questions[0].question}"="Apply"` },
    ],
  }, { sessionId });
  assert.equal(answer.mode, 'tools');
  const call = answer.toolCalls[0]!;
  assert.equal(call.name, 'bash');
  assert.match(String((call.args as any).command), /rm -f -- 'src\/old\.ts'/);
});
