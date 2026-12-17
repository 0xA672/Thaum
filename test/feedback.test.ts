import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../src/respond.js';
import { analyzeFailure } from '../src/feedback.js';
import { buildThinking } from '../src/thinking.js';
import { resetPending } from '../src/pending.js';
import { clearHistory } from '../src/history.js';

const fn = (name: string, props: string[], required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p: string) => [p, {}])), required } },
});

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

const TOOLS = [
  fn('edit', ['path', 'oldString', 'newString', 'replaceAll'], ['path', 'oldString', 'newString']),
  fn('write', ['path', 'content'], ['path', 'content']),
  fn('bash', ['command'], ['command']),
  fn('read', ['path'], ['path']),
];

const TOOLS_WITH_ASK = [...TOOLS, OPENCODE_QUESTION];

const DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const cfg = { prefer: 'auto', defaultPath: '', keepTrailingWs: false };
const req = (messages: any[], extra: Record<string, any> = {}) => ({ model: 'symbolic-edit', messages, tools: TOOLS, ...extra });

const assistantCall = (call: { id: string; args: unknown }, name: string): Record<string, any> => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: call.id, type: 'function', function: { name, arguments: JSON.stringify(call.args) } }],
});

const failedMessages = (content: string, extra: Record<string, any> = {}): any[] => {
  const edit = { id: 'call_fail', name: 'edit', args: { path: 'src/app.js', oldString: 'const a = 1;\nconst b = 2;', newString: 'const a = 1;\nconst b = 3;' } };
  return [
    { role: 'user', content: DIFF },
    assistantCall(edit, 'edit'),
    { role: 'tool', tool_call_id: edit.id, content, ...extra },
  ];
};

/* ----------------------------- pure diagnosis ----------------------------- */

test('each kind of harness guidance maps to the recovery it actually allows', () => {
  const notFound = analyzeFailure({ reason: 'not_found', content: 'Error: oldString not found in file', path: 'src/app.js' });
  assert.equal(notFound.action, 'reread');
  assert.match(notFound.rationale, /removed lines are not in the file/);
  assert.equal(notFound.path, 'src/app.js');

  const readFirst = analyzeFailure({ reason: 'unknown', content: 'File has not been read yet. Read it first before writing to it.' });
  assert.equal(readFirst.action, 'reread');
  assert.match(readFirst.rationale, /fresh read/);

  const modified = analyzeFailure({ reason: 'conflict', content: 'File has been modified since read. Read it again before writing.' });
  assert.equal(modified.action, 'reread');
  assert.match(modified.rationale, /changed since it was read/);

  const ambiguous = analyzeFailure({ reason: 'ambiguous', content: 'Error: oldString appears 3 times in the file' }, { canAsk: true });
  assert.equal(ambiguous.action, 'ask');
  assert.equal(ambiguous.count, 3);
  assert.match(ambiguous.rationale, /occurs 3 times/);
  assert.match(ambiguous.rationale, /ask which occurrence/);

  const replaceAll = analyzeFailure({ reason: 'ambiguous', content: 'Error: oldString appears 3 times in the file' }, { replaceAll: true, canAsk: true });
  assert.equal(replaceAll.action, 'replace-all');
  assert.match(replaceAll.rationale, /replace-all/);

  const noAsk = analyzeFailure({ reason: 'ambiguous', content: 'Error: multiple matches for oldString' });
  assert.equal(noAsk.action, 'reread');
  assert.match(noAsk.rationale, /widen the context/);

  const suggested = analyzeFailure({ reason: 'missing_file', content: "ENOENT: no such file or directory, open 'src/ap.js'. Did you mean src/apps.js?" });
  assert.equal(suggested.action, 'fix-path');
  assert.equal(suggested.suggestedPath, 'src/apps.js');
  assert.match(suggested.rationale, /src\/apps\.js/);

  const missing = analyzeFailure({ reason: 'missing_file', content: 'ENOENT: no such file or directory' });
  assert.equal(missing.action, 'none');
  assert.match(missing.rationale, /does not exist/);
});

test('non-recoverable guidance is reported, not retried', () => {
  const perm = analyzeFailure({ reason: 'permission', content: 'Error: permission denied' });
  assert.equal(perm.action, 'none');
  assert.match(perm.rationale, /filesystem refusing/);

  const identical = analyzeFailure({ reason: 'not_found', content: 'Error: oldString and newString are identical' });
  assert.equal(identical.action, 'skip');
  assert.match(identical.rationale, /nothing to write/);

  const invalid = analyzeFailure({ reason: 'invalid', content: 'Error: missing required parameter: oldString' });
  assert.equal(invalid.action, 'none');
  assert.match(invalid.rationale, /same arguments/);

  const silent = analyzeFailure({ reason: 'unknown' });
  assert.equal(silent.action, 'none');
  assert.equal(silent.guidance, null);

  const unknown = analyzeFailure({ reason: 'unknown', content: 'Error: the server is having a bad day' });
  assert.equal(unknown.action, 'none');
  assert.match(unknown.rationale, /does not name anything specific/);
});

test('a retry that was already rejected is never repeated', () => {
  const first = analyzeFailure({ reason: 'not_found', content: 'Error: oldString not found in file' });
  assert.equal(first.action, 'reread');
  const again = analyzeFailure({ reason: 'not_found', content: 'Error: oldString not found in file' }, { attempted: true });
  assert.equal(again.action, 'none');
  assert.equal(again.tried, true);
  assert.match(again.rationale, /already re-read/);
  assert.match(again.rationale, /instead of looping/);
});

/* ------------------------------- decide flow ------------------------------ */

test('a read-first rejection triggers a repair read and says why', () => {
  const messages = failedMessages('File has not been read yet. Read it first before writing to it.');
  const turn = decide(req(messages), cfg);
  assert.equal(turn.mode, 'tools');
  assert.equal(turn.toolCalls[0].name, 'read');
  assert.match(turn.toolCalls[0].id, /^sym_repair_read_/);
  assert.equal((turn.meta.feedback as any[])[0].action, 'reread');
  const thinking = buildThinking(turn, { variant: 'medium' });
  assert.ok(thinking);
  assert.match(thinking, /The harness rejected the edit on src\/app\.js/);
  assert.match(thinking, /File has not been read yet/);
  assert.match(thinking, /fresh read/);
  assert.equal(buildThinking(turn, { variant: 'low' }) !== null, true, 'a rejection is a decision even at low');
});

test('a "did you mean" path is retargeted in the repair turn', () => {
  const messages = failedMessages("ENOENT: no such file or directory, open 'src/app.js'. Did you mean src/apps.js?");
  const turn2 = decide(req(messages), cfg);
  assert.equal(turn2.mode, 'tools');
  const reads = turn2.toolCalls;
  const targets = reads.map((c) => c.args.path).filter(Boolean);
  assert.ok(targets.includes('src/apps.js'), 'reads the path the harness named');

  const withReads = [...messages];
  for (const read of reads) {
    withReads.push(assistantCall(read, 'read'));
    withReads.push({
      role: 'tool', tool_call_id: read.id,
      content: read.args.path === 'src/apps.js' ? '1: \tconst a = 1;\n2: \tconst b = 2;' : 'No such file',
    });
  }
  const turn3 = decide(req(withReads), cfg);
  assert.equal(turn3.mode, 'tools');
  assert.equal(turn3.toolCalls[0].name, 'edit');
  assert.equal(turn3.toolCalls[0].args.path, 'src/apps.js');
  assert.match(turn3.toolCalls[0].id, /^sym_repair_/);
});

test('an ambiguous rejection asks which occurrence instead of resending', () => {
  resetPending();
  const lines: string[] = [];
  for (let i = 0; i < 30; i += 1) lines.push(`${i + 1}: \tconst ${i % 2 === 0 ? 'a = 1;' : 'b = 2;'}`);
  const text = lines.join('\n');
  const messages = failedMessages('Error: oldString appears 15 times in src/app.js');
  const turn2 = decide(req(messages, { tools: TOOLS_WITH_ASK }), { ...cfg, prefer: 'auto' });
  assert.equal(turn2.mode, 'tools');
  assert.equal(turn2.toolCalls[0].name, 'read');
  assert.match(turn2.toolCalls[0].id, /^sym_repair_read_/);

  const read = turn2.toolCalls[0];
  const withRead = [
    ...messages,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: text },
  ];
  const turn3 = decide(req(withRead, { tools: TOOLS_WITH_ASK }), cfg);
  assert.equal(turn3.mode, 'tools');
  assert.equal(turn3.toolCalls[0].name, 'question');
  assert.equal(turn3.meta.format, 'repair-ask');
  const questions = turn3.meta.questions as any[];
  assert.equal(questions.length, 1);
  assert.ok(questions[0].options.includes('All occurrences'));
  assert.match(questions[0].question, /appears 15 times/);

  const ask = turn3.toolCalls[0];
  const withAnswer = [
    ...withRead,
    assistantCall(ask, 'question'),
    { role: 'tool', tool_call_id: ask.id, content: `User has answered your questions: "${questions[0].question}"="All occurrences"` },
  ];
  const turn4 = decide(req(withAnswer, { tools: TOOLS_WITH_ASK }), cfg);
  assert.equal(turn4.mode, 'tools');
  assert.equal(turn4.toolCalls[0].name, 'edit');
  assert.equal(turn4.toolCalls[0].args.replaceAll, true);
  resetPending();
});

test('a hunk still stale after the fresh read is reported, not resent', () => {
  const messages = failedMessages('Error: oldString not found in file');
  const turn2 = decide(req(messages), cfg);
  assert.equal(turn2.mode, 'tools');
  const read = turn2.toolCalls[0];
  assert.equal(read.name, 'read');

  const messages3 = [
    ...messages,
    assistantCall(read, 'read'),
    { role: 'tool', tool_call_id: read.id, content: '1: const x = 1;\n2: const y = 2;' },
  ];
  const turn3 = decide(req(messages3), cfg);
  assert.equal(turn3.mode, 'text');
  assert.equal(turn3.meta.format, 'repair-stale');
  assert.match(turn3.text, /still are not there/);
  assert.match(turn3.text, /older than the file/);
  const thinking = buildThinking(turn3, { variant: 'low' });
  assert.ok(thinking);
  assert.match(thinking, /still not there/);
});

test('an identical-old/new rejection skips the edit and says there is nothing to do', () => {
  const result = decide(req(failedMessages('Error: oldString and newString are identical')), cfg);
  assert.equal(result.mode, 'text');
  assert.match(result.text, /Nothing was applied/);
  assert.match(result.text, /Nothing to do/);
  assert.match(result.text, /the old and new text are the same/);
  assert.equal((result.meta.feedback as any[])[0].action, 'skip');
  const thinking = buildThinking(result, { variant: 'medium' });
  assert.ok(thinking);
  assert.match(thinking, /identical/);
});

test('a permission rejection explains why it is not retried', () => {
  const result = decide(req(failedMessages('Error: permission denied')), cfg);
  assert.equal(result.mode, 'text');
  assert.match(result.text, /Nothing was applied/);
  assert.match(result.text, /Why no retry/);
  assert.match(result.text, /filesystem refusing/);
  assert.equal(result.toolCalls.length, 0, 'no repair read for a refusal');
});

test('a structured error with no guidance still reports the fallback reason', () => {
  const result = decide(req(failedMessages('all good really', { is_error: true })), cfg);
  assert.equal(result.mode, 'text');
  assert.match(result.text, /Nothing was applied/);
  assert.match(result.text, /failed because/);
  assert.match(result.text, /without saying why/);
});

test('history and pending state stay clean across feedback tests', () => {
  clearHistory();
  resetPending();
});
