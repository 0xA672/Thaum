import test from 'node:test';
import assert from 'node:assert/strict';
import {
  responsesToChat, chatToResponses, responsesToolChoice,
  anthropicToChat, chatToAnthropic, responsesSseFrames, anthropicSseFrames,
} from '../src/interop.js';
import { decide } from '../src/respond.js';
import { rememberSession, recallSession } from '../src/sessions.js';

const DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const editTool = {
  type: 'function',
  name: 'edit',
  parameters: {
    type: 'object',
    properties: { path: {}, oldString: {}, newString: {} },
    required: ['path', 'oldString', 'newString'],
  },
};

test('responsesToChat maps instructions, messages, function calls and outputs', () => {
  const chat = responsesToChat({
    model: 'symbolic-edit',
    instructions: 'be deterministic',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: DIFF }] },
      { type: 'function_call', call_id: 'call_1', name: 'edit', arguments: '{"path":"a.js"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ],
    tools: [editTool],
    tool_choice: { type: 'function', name: 'edit' },
  });
  assert.equal(chat.messages[0].role, 'system');
  assert.equal(chat.messages[1].role, 'user');
  assert.equal(chat.messages[2].tool_calls[0].id, 'call_1');
  assert.equal(chat.messages[3].role, 'tool');
  assert.equal(chat.messages[3].tool_call_id, 'call_1');
  assert.equal(chat.tools[0].function.name, 'edit');
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'edit' } });
});

test('responsesToolChoice maps the Responses dialect', () => {
  assert.equal(responsesToolChoice('auto'), 'auto');
  assert.equal((responsesToolChoice({ type: 'function', name: 'bash' }) as any).function.name, 'bash');
});

test('chatToResponses renders function_call items and usage', () => {
  const result = {
    mode: 'tools',
    text: '',
    toolCalls: [{ id: 'call_1', name: 'edit', args: { path: 'a.js' } }],
    meta: { inTokens: 10, outTokens: 5 },
  };
  const out = chatToResponses(result as unknown as Decision, { model: 'symbolic-edit' }, {});
  assert.equal(out.object, 'response');
  assert.equal(out.status, 'completed');
  assert.equal(out.output[0].type, 'function_call');
  assert.equal(out.output[0].call_id, 'call_1');
  assert.equal(JSON.parse(out.output[0].arguments).path, 'a.js');
  assert.equal(out.usage.total_tokens, 15);
  assert.equal(out.usage.input_tokens_details.cached_tokens, 0);
});

test('responses end to end: diff in, function_call out', () => {
  const chat = responsesToChat({
    model: 'symbolic-edit',
    input: [{ role: 'user', content: DIFF }],
    tools: [editTool],
  });
  const result = decide(chat, { prefer: 'auto', defaultPath: '' });
  const out = chatToResponses(result, { model: 'symbolic-edit' }, {});
  assert.equal(out.output[0].type, 'function_call');
  assert.equal(out.output[0].name, 'edit');
  assert.equal(JSON.parse(out.output[0].arguments).path, 'src/app.js');
});

test('anthropicToChat maps tool_use and tool_result blocks', () => {
  const chat = anthropicToChat({
    model: 'claude-x',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: DIFF }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'edit', input: { path: 'a.js' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    ],
    tools: [{ name: 'edit', input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'tool', name: 'edit' },
  });
  assert.equal(chat.messages[0].role, 'system');
  assert.equal(chat.messages[2].tool_calls[0].id, 'toolu_1');
  assert.equal(chat.messages[3].role, 'tool');
  assert.equal(chat.tools[0].function.name, 'edit');
  assert.equal(chat.tool_choice.function.name, 'edit');
});

test('anthropic end to end: diff in, tool_use out', () => {
  const chat = anthropicToChat({
    model: 'claude-x',
    messages: [{ role: 'user', content: [{ type: 'text', text: DIFF }] }],
    tools: [{ name: 'edit', input_schema: { type: 'object', properties: {} } }],
  });
  const result = decide(chat, { prefer: 'auto', defaultPath: '' });
  const out = chatToAnthropic(result, { model: 'claude-x' }, {});
  assert.equal(out.type, 'message');
  assert.equal(out.stop_reason, 'tool_use');
  assert.equal(out.content[0].type, 'tool_use');
  assert.equal(out.content[0].name, 'edit');
});

test('stream frame builders produce named SSE events', () => {
  const res = chatToResponses({
    mode: 'text', text: 'hello', toolCalls: [], meta: { inTokens: 1, outTokens: 1 },
  } as unknown as Decision, { model: 'symbolic-edit' }, {});
  const frames = responsesSseFrames(res);
  assert.equal(frames[0][0], 'response.created');
  assert.equal(frames[frames.length - 1][0], 'response.completed');

  const msg = chatToAnthropic({
    mode: 'text', text: 'hello', toolCalls: [], meta: { inTokens: 1, outTokens: 1 },
  } as unknown as Decision, { model: 'claude-x' }, {});
  const aFrames = anthropicSseFrames(msg);
  assert.equal(aFrames[0][0], 'message_start');
  assert.equal(aFrames[aFrames.length - 1][0], 'message_stop');
});

test('Anthropic tool_choice "any" becomes "required"', () => {
  const chat = anthropicToChat({ model: 'm', messages: [], tools: [], tool_choice: { type: 'any' } });
  assert.equal(chat.tool_choice, 'required');
  const none = anthropicToChat({ model: 'm', messages: [], tools: [], tool_choice: { type: 'none' } });
  assert.equal(none.tool_choice, 'none');
});

test('Responses sessions replay prior turns by id', () => {
  rememberSession('resp_test', [{ role: 'user', content: 'first' }]);
  assert.deepEqual(recallSession('resp_test'), [{ role: 'user', content: 'first' }]);
  assert.equal(recallSession('resp_missing'), null);
});

test('a thinking block rides the Responses dialect as a reasoning item', () => {
  const result = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: [editTool],
  });
  result.thinking = 'A unified diff arrived with one hunk, and one tool call goes out.';
  result.meta.thinkingTokens = 14;

  const response = chatToResponses(result, { model: 'symbolic-edit' }, {});
  assert.equal(response.output[0].type, 'reasoning');
  assert.equal(response.output[0].summary[0].type, 'summary_text');
  assert.equal(response.output[0].summary[0].text, result.thinking);
  // The answer still follows the reasoning, in order.
  assert.equal(response.output[1].type, 'function_call');
  assert.equal(response.reasoning.summary, 'auto');
  assert.equal(response.reasoning.effort, 'medium');
  assert.equal(response.usage.output_tokens_details.reasoning_tokens, 14);
  assert.equal(response.usage.output_tokens, result.meta.outTokens + 14);

  const frames = responsesSseFrames(response) as Array<[string, any]>;
  const names = frames.map(([name]) => name);
  assert.ok(names.includes('response.reasoning_summary_text.delta'));
  assert.ok(names.includes('response.reasoning_summary_text.done'));
  const delta = frames.find(([name]) => name === 'response.reasoning_summary_text.delta')![1];
  assert.equal(delta.delta, result.thinking);
});

test('a thinking block rides the Anthropic dialect as a thinking content block', () => {
  const result = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: [editTool],
  });
  result.thinking = 'A unified diff arrived with one hunk.';

  const message = chatToAnthropic(result, { model: 'claude-x' }, {});
  assert.equal(message.content[0].type, 'thinking');
  assert.equal(message.content[0].thinking, result.thinking);
  // No signature is invented: this is not a signed extended-thinking turn.
  assert.equal(message.content[0].signature, undefined);
  assert.equal(message.content[1].type, 'tool_use');
  assert.equal(message.stop_reason, 'tool_use');

  const frames = anthropicSseFrames(message) as Array<[string, any]>;
  const start = frames.find(([name]) => name === 'content_block_start')![1];
  assert.equal(start.content_block.type, 'thinking');
  const delta = frames.find(([name]) => name === 'content_block_delta')![1];
  assert.equal(delta.delta.type, 'thinking_delta');
  assert.equal(delta.delta.thinking, result.thinking);
});

test('no thinking block means no reasoning item and no thinking content block', () => {
  const result = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: [editTool],
  });
  // decide() leaves this unset; only the server narrates.
  assert.equal(result.thinking, undefined);

  const response = chatToResponses(result, {}, {});
  assert.equal(response.output.every((item: any) => item.type !== 'reasoning'), true);
  assert.equal(response.reasoning.summary, null);
  assert.equal(response.usage.output_tokens_details.reasoning_tokens, 0);

  const message = chatToAnthropic(result, {}, {});
  assert.equal(message.content.every((block: any) => block.type !== 'thinking'), true);
});
