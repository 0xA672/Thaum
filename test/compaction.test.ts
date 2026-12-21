import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompactionSummary,
  compactionPromptKind,
  isCompactionPrompt,
} from '../src/compaction.js';
import { parseIntent } from '../src/intents.js';
import { decide } from '../src/respond.js';
import { dialogueState, resetDialogue } from '../src/dialogue.js';

const SUMMARY_PROMPT = `You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.

Return only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.`;

const UPDATE_PROMPT = `Update the existing checkpoint in the conversation above into one consolidated summary.

Newer history always takes precedence over the existing checkpoint. Preserve previous information unless newer history clearly contradicts, supersedes, resolves, or makes it stale.

Return only the updated Markdown sections.`;

const NUDGE_PROMPT = 'The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template.';

const REQUIRED_HEADINGS = [
  '## Objective',
  '## Requirements',
  '## Decisions',
  '## Work State',
  '### Completed',
  '### Active',
  '### Blocked',
  '## Next Move',
  '## Relevant Files',
  '## Important Context',
];

function assertTemplate(text: string): void {
  assert.doesNotMatch(text, /<template>/);
  for (const heading of REQUIRED_HEADINGS) {
    assert.ok(
      text.split(/\r?\n/).some((line) => line.trim() === heading),
      `missing exact heading ${heading}`,
    );
  }
}

const EDIT_TOOL = [{
  type: 'function',
  function: {
    name: 'edit',
    parameters: { type: 'object', properties: { path: {}, oldString: {}, newString: {} } },
  },
}];

test('compaction prompt detection covers summary, update and nudge', () => {
  assert.equal(compactionPromptKind(SUMMARY_PROMPT), 'summary');
  assert.equal(compactionPromptKind(UPDATE_PROMPT), 'update');
  assert.equal(compactionPromptKind(NUDGE_PROMPT), 'nudge');
  assert.equal(compactionPromptKind(`${SUMMARY_PROMPT}\n\n@7@`), 'summary');
  assert.ok(isCompactionPrompt(NUDGE_PROMPT));
  assert.equal(isCompactionPrompt('summarize this file for me'), false);
  assert.equal(isCompactionPrompt('please summarize the conversation above'), false);
});

test('buildCompactionSummary emits every required heading and preserves useful facts', () => {
  const summary = buildCompactionSummary([
    { role: 'system', content: 'You are the build agent. Repository conventions...' },
    { role: 'user', content: 'Fix the parser edge case in src/parser.ts\n\n@1@' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'edit', arguments: JSON.stringify({ path: 'src/parser.ts', oldString: 'a', newString: 'b' }) },
      }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'applied' },
    { role: 'user', content: 'Keep the public API stable and add a regression test.\n\n@2@' },
    { role: 'assistant', content: 'Applied 1 change to src/parser.ts.' },
    { role: 'user', content: SUMMARY_PROMPT },
  ]);
  assertTemplate(summary);
  assert.match(summary, /Fix the parser edge case in src\/parser\.ts/);
  assert.match(summary, /Keep the public API stable/);
  assert.match(summary, /`src\/parser\.ts`/);
  assert.doesNotMatch(summary, /You are the build agent/);
  assert.doesNotMatch(summary, /You MUST summarize/);
});

test('an update checkpoint carries forward prior sections and merges new files', () => {
  const checkpoint = `<conversation-checkpoint>
<summary>
## Objective
- Ship the parser fix

## Requirements
- Keep the public API stable

## Decisions
- Reuse the existing resolver

## Work State
### Completed
- Reproduced the failure
### Active
- Editing src/old.ts
### Blocked
- (none)

## Next Move
1. Run the regression test

## Relevant Files
- \`src/old.ts\`: existing parser module

## Important Context
- Tests run with npm test
</summary>
<recent-context>
read src/old.ts
</recent-context>
</conversation-checkpoint>`;

  const summary = buildCompactionSummary([
    { role: 'user', content: checkpoint },
    { role: 'user', content: 'Also update src/new.ts\n\n@8@' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_2',
        type: 'function',
        function: { name: 'edit', arguments: JSON.stringify({ path: 'src/new.ts', oldString: 'x', newString: 'y' }) },
      }],
    },
    { role: 'user', content: UPDATE_PROMPT },
  ], 'update');
  assertTemplate(summary);
  assert.match(summary, /Ship the parser fix/);
  assert.match(summary, /Keep the public API stable/);
  assert.match(summary, /Reuse the existing resolver/);
  assert.match(summary, /Reproduced the failure/);
  assert.match(summary, /Run the regression test/);
  assert.match(summary, /`src\/old\.ts`: existing parser module/);
  assert.match(summary, /`src\/new\.ts`/);
  assert.match(summary, /Tests run with npm test/);
  assert.match(summary, /Also update src\/new\.ts/);
});

test('decide answers opencode compaction with text, never tools or help text', () => {
  resetDialogue();
  const sessionId = 'compaction-request';
  const messages = [
    { role: 'system', content: 'You are opencode build agent. Follow repository conventions.' },
    { role: 'user', content: 'Fix the parser edge case in src/parser.ts\n\n@1@' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'edit', arguments: JSON.stringify({ path: 'src/parser.ts', oldString: 'a', newString: 'b' }) },
      }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'applied' },
    { role: 'user', content: 'Keep the public API stable.\n\n@2@' },
    { role: 'user', content: SUMMARY_PROMPT },
  ];

  const result = decide({ model: 'symbolic-edit', tools: EDIT_TOOL, messages }, { sessionId });
  assert.equal(result.mode, 'text');
  assert.equal(result.toolCalls.length, 0);
  assert.equal(result.meta.format, 'compaction');
  assert.equal(result.meta.intent, 'compaction');
  assertTemplate(result.text);
  assert.match(result.text, /Fix the parser edge case in src\/parser\.ts/);
  assert.match(result.text, /`src\/parser\.ts`/);
  assert.doesNotMatch(result.text, /I didn't understand|Paste a patch or a `calc` expression/);
  // A compaction request is not a normal user turn in the dialogue log.
  assert.equal(dialogueState(sessionId).turn, 0);
  assert.equal((result.meta as any).semantic, undefined);
  resetDialogue();
});

test('a compaction nudge also returns the template', () => {
  const result = decide({
    model: 'symbolic-edit',
    tools: [],
    messages: [
      { role: 'user', content: 'Rename src/a.ts to src/b.ts\n\n@1@' },
      { role: 'assistant', content: 'I did not follow the template.' },
      { role: 'user', content: NUDGE_PROMPT },
    ],
  }, { sessionId: 'compaction-nudge' });
  assert.equal(result.mode, 'text');
  assert.equal(result.meta.intent, 'compaction');
  assertTemplate(result.text);
  assert.match(result.text, /Rename src\/a\.ts to src\/b\.ts/);
  assert.match(result.text, /`src\/a\.ts`/);
  assert.doesNotMatch(result.text, /did not follow the template/);
});

test('parseIntent handles a compaction prompt directly as well', () => {
  const result = parseIntent(`${SUMMARY_PROMPT}\n\n@9@`);
  assert.equal(result.intent, 'compaction');
  assert.ok(result.reply);
  assertTemplate(result.reply);
});

const RICH_CONVERSATION = [
  {
    role: 'user',
    content: '--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-// 中文注释旧\n+// 中文注释新\n\nFix the parser edge case in src/parser.ts',
  },
  {
    role: 'assistant',
    content: 'We decided to reuse the existing resolver instead of duplicating it.',
    tool_calls: [{
      id: 'call_1', type: 'function',
      function: { name: 'edit', arguments: JSON.stringify({ path: 'src/parser.ts', oldString: 'a', newString: 'b' }) },
    }],
  },
  { role: 'tool', tool_call_id: 'call_1', content: 'applied' },
  { role: 'user', content: 'Keep the public API stable. Also add a regression test.' },
  {
    role: 'assistant', content: '',
    tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } }],
  },
  { role: 'tool', tool_call_id: 'call_2', content: '42 passing' },
  {
    role: 'assistant', content: '',
    tool_calls: [{ id: 'call_3', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) } }],
  },
  { role: 'tool', tool_call_id: 'call_3', content: 'ERROR: file not found' },
  { role: 'user', content: SUMMARY_PROMPT },
];

test('compaction is knowledge-oriented: decisions, tool work, files and test results', () => {
  const summary = buildCompactionSummary(RICH_CONVERSATION, 'summary');
  assertTemplate(summary);
  assert.match(summary, /^## Objective\n- Fix the parser edge case in src\/parser\.ts$/m);
  const decisions = summary.split('## Decisions')[1]!.split('## Work State')[0]!;
  assert.match(decisions, /We decided to reuse the existing resolver/);
  assert.doesNotMatch(decisions, /Keep the public API stable/, 'requirements are not duplicated as decisions');
  const completed = summary.split('### Completed')[1]!.split('### Active')[0]!;
  assert.match(completed, /Edited `src\/parser\.ts` via edit/);
  assert.match(completed, /Ran `npm test`/);
  const blocked = summary.split('### Blocked')[1]!.split('## Next Move')[0]!;
  assert.match(blocked, /Tool `read` failed on `README\.md`: ERROR: file not found/);
  const files = summary.split('## Relevant Files')[1]!.split('## Important Context')[0]!;
  assert.match(files, /`src\/parser\.ts`: edited/);
  assert.match(files, /`README\.md`: referenced in the conversation/);
  assert.doesNotMatch(files, /`(?:a|b)\/src\/x\.ts`/, 'diff prefixes do not create bogus file paths');
  const context = summary.split('## Important Context')[1]!;
  assert.match(context, /Tools used: edit ×1, bash ×1, read ×1/);
  assert.match(context, /Test command: `npm test`/);
  assert.match(context, /Test result \(npm test\): 42 passing/);
  assert.match(summary, /Resolve blocker: Tool `read` failed/);
  assert.match(summary, /Continue with: Keep the public API stable/);
});

test('compaction replies default to English; Chinese only for i18n=zhcn or Chinese user prose', () => {
  const english = buildCompactionSummary(RICH_CONVERSATION, 'summary');
  assert.match(english, /Continue with:/);
  assert.doesNotMatch(english, /继续处理|已编辑|测试命令/);
  assert.ok(english.includes('中文注释') === false, 'Chinese diff comments do not leak into knowledge facts');

  const byConfig = buildCompactionSummary(RICH_CONVERSATION, 'summary', { i18n: 'zhcn' });
  assertTemplate(byConfig);
  assert.match(byConfig, /已编辑 `src\/parser\.ts`/);
  assert.match(byConfig, /继续处理:/);
  assert.match(byConfig, /测试命令: `npm test`/);
  assert.match(byConfig, /工具 `read` 在 `README\.md` 失败/);

  const chineseUser = buildCompactionSummary([
    ...RICH_CONVERSATION.slice(0, -1),
    { role: 'user', content: '修复解析器的边界问题并补充回归测试' },
    { role: 'user', content: SUMMARY_PROMPT },
  ], 'summary');
  assertTemplate(chineseUser);
  assert.match(chineseUser, /继续处理: 修复解析器的边界问题/);
  assert.match(chineseUser, /已编辑 `src\/parser\.ts`/);
});

test('decide obeys i18n=zhcn for /compact while keeping exact template headings', () => {
  const result = decide({
    model: 'symbolic-edit',
    tools: EDIT_TOOL,
    messages: RICH_CONVERSATION,
  }, { sessionId: 'compaction-zh', i18n: 'zhcn' });
  assert.equal(result.meta.intent, 'compaction');
  assertTemplate(result.text);
  assert.match(result.text, /继续处理:/);
  assert.match(result.text, /测试结果 \(npm test\): 42 passing/);
});
