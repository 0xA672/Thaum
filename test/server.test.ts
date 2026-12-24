import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.js';

// A clean repository root: a path containing non-ASCII characters cannot be
// sent in an HTTP header, and the developer checkout lives under one. Every
// root-dependent test in this file points at this directory instead of
// process.cwd().
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-server-root-'));
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\n');
  return dir;
}
const TEST_ROOT = makeRoot();
import { canonicalPongReply, GREETING_LADDER } from '../src/intents.js';
import { resetPending } from '../src/pending.js';
import { resetHistory } from '../src/history.js';
import { resetSessions } from '../src/sessions.js';

const fn = (name: string, props: string[], required: string[] = []): Record<string, any> => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p: string) => [p, {}])), required } },
});

const TOOLS = [
  fn('edit', ['path', 'oldString', 'newString', 'replaceAll'], ['path', 'oldString', 'newString']),
  fn('write', ['path', 'content'], ['path', 'content']),
  fn('bash', ['command'], ['command']),
  fn('read', ['path'], ['path']),
];

const DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

let server: import('node:http').Server;
let base: string;

before(async () => {
  server = createAppServer({ log: false, port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  return fetch(base + path, {
    method: 'POST',
    // The service never falls back to its own cwd: path-dependent requests
    // state their project root, as a client in a project directory would.
    headers: { 'content-type': 'application/json', 'x-symbolic-root': TEST_ROOT, ...headers },
    body: JSON.stringify(body),
  });
}

/** GET + JSON in one step; the body shape is asserted per test. */
async function get(path: string): Promise<any> {
  return (await fetch(base + path)).json();
}

test('POST /semantic returns a semantic frame and dialogue state', async () => {
  const body = await (await post('/semantic', {
    text: 'replace all "foo" with "bar"',
    session_id: 'http-semantic',
  })).json();
  assert.equal(body.frame.version, 1);
  assert.equal(body.frame.intent, 'replace-text');
  assert.ok(body.frame.constraints.some((c: any) => c.kind === 'replaceAll'));
  assert.equal(body.dialogue.session, 'http-semantic');
  assert.equal(typeof body.dialogue.turn, 'number');
});

test('GET /health and /v1/models', async () => {
  const health = await get('/health');
  assert.equal(health.ok, true);
  const models = await get('/v1/models');
  assert.deepEqual(models.data.map((m: any) => m.id).sort(), ['symbolic-echo', 'symbolic-edit', 'symbolic-review']);
});

test('non-streaming chat completion returns harness tool_calls', async () => {
  const res = await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    // Simulate a real harness context: system prompt + earlier file reads.
    messages: [
      { role: 'system', content: 'project context '.repeat(300) },
      { role: 'user', content: DIFF },
    ],
    tools: TOOLS,
    tool_choice: 'auto',
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const msg = body.choices[0].message;
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.tool_calls.length, 1);
  const call = msg.tool_calls[0];
  assert.equal(call.type, 'function');
  assert.equal(call.function.name, 'edit');
  const args = JSON.parse(call.function.arguments);
  assert.equal(args.path, 'src/app.js');
  assert.equal(args.oldString, 'const a = 1;\nconst b = 2;');
  assert.equal(args.newString, 'const a = 1;\nconst b = 3;');
  // The response is tiny compared to the request context.
  assert.ok(Number(res.headers.get('x-symbolic-out-tokens')) < Number(res.headers.get('x-symbolic-in-tokens')));
});

test('a path-dependent turn without a project directory fails closed', async () => {
  const body = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
  }, { 'x-symbolic-root': '' })).json();
  const msg = body.choices[0].message;
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.match(msg.content, /can't determine the current project directory/);
  assert.equal(msg.tool_calls, undefined);
});

test('header-less chat requests fall back to the server project root', async () => {
  const dir = makeRoot();
  writeFileSync(join(dir, 'lib.ts'), 'export function greet(name: string): string { return name; }\n');
  const fallback = createAppServer({ log: false, port: 0, host: '127.0.0.1', root: dir });
  await new Promise<void>((resolve) => fallback.listen(0, '127.0.0.1', () => resolve()));
  const fallbackBase = `http://127.0.0.1:${(fallback.address() as import('node:net').AddressInfo).port}`;
  try {
    const res = await fetch(`${fallbackBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'symbolic-edit',
        tools: [],
        messages: [{ role: 'user', content: 'Where is function greet defined?' }],
      }),
    });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    const content = body.choices[0].message.content;
    assert.match(content, /lib\.ts/);
    assert.doesNotMatch(content, /can't determine the current project directory/);

    // An explicit empty root header still means "no project" and fails closed.
    const scoped: any = await (await fetch(`${fallbackBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-symbolic-root': '' },
      body: JSON.stringify({
        model: 'symbolic-edit',
        tools: [],
        messages: [{ role: 'user', content: 'Where is function greet defined?' }],
      }),
    })).json();
    assert.match(scoped.choices[0].message.content, /can't determine the current project directory/);
  } finally {
    await new Promise<void>((resolve) => fallback.close(() => resolve()));
  }
});

test('streaming emits OpenAI SSE tool_call chunks and [DONE]', async () => {
  const res = await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
  });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const raw = await res.text();
  assert.match(raw, /data: \[DONE\]/);
  const chunks = raw.split('\n')
    .filter((l: string) => l.startsWith('data: {'))
    .map((l: string) => JSON.parse(l.slice(6)));
  assert.ok(chunks.some((c: any) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === 'edit'));
  assert.ok(chunks.some((c: any) => c.choices?.[0]?.finish_reason === 'tool_calls'));
  assert.ok(chunks.some((c: any) => c.usage?.total_tokens > 0));
  const argsParts = chunks.flatMap((c: any) => (c.choices?.[0]?.delta?.tool_calls || [])
    .map((t: any) => t.function?.arguments || '')).join('');
  assert.equal(JSON.parse(argsParts).path, 'src/app.js');
});

test('after tool results the loop terminates instead of re-emitting edits', async () => {
  const res = await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: DIFF },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ path: 'src/app.js', oldString: 'x', newString: 'y' }) } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'File edited successfully.' },
    ],
    tools: TOOLS,
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.equal(body.choices[0].message.tool_calls, undefined);
  assert.match(body.choices[0].message.content, /Applied/);
});

test('no tools / echo model never emits tool_calls', async () => {
  const noTools = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
  })).json();
  assert.equal(noTools.choices[0].finish_reason, 'stop');
  assert.match(noTools.choices[0].message.content, /\*\*\* Begin Patch/);
  assert.equal(noTools.choices[0].message.tool_calls, undefined);

  const echo = await (await post('/v1/chat/completions', {
    model: 'symbolic-echo',
    messages: [{ role: 'user', content: 'hello there' }],
    tools: TOOLS,
  })).json();
  assert.equal(echo.choices[0].message.tool_calls, undefined);
  assert.match(echo.choices[0].message.content, /hello there/);
});

test('simple natural-language request becomes a write tool call', async () => {
  const body = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: 'create file src/notes.md with content: hello symbolic' }],
    tools: TOOLS,
  })).json();
  const call = body.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, 'write');
  assert.equal(JSON.parse(call.function.arguments).content, 'hello symbolic\n');
});

test('/parse debug endpoint exposes ops and planned tool calls', async () => {
  const body = await (await post('/parse', { text: DIFF })).json();
  assert.equal(body.format, 'unified');
  assert.equal(body.ops.length, 1);
  assert.equal(body.toolCalls[0].name, 'edit');
});

test('optional API key protects the endpoint', async () => {
  const guarded = createAppServer({ log: false, port: 0, host: '127.0.0.1', apiKey: 'secret' });
  await new Promise((resolve) => guarded.listen(0, '127.0.0.1', () => resolve(undefined)));
  const url = `http://127.0.0.1:${(guarded.address() as any).port}/v1/chat/completions`;
  const denied = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [] }) });
  assert.equal(denied.status, 401);
  const allowed = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ model: 'symbolic-edit', messages: [{ role: 'user', content: 'ping' }], tools: TOOLS }),
  });
  assert.equal(allowed.status, 200);
  await new Promise((resolve) => guarded.close(resolve));
});

test('POST /v1/responses returns a Responses object with function_call output', async () => {
  const res = await post('/v1/responses', {
    model: 'symbolic-edit',
    input: [{ role: 'user', content: [{ type: 'input_text', text: DIFF }] }],
    tools: [{
      type: 'function',
      name: 'edit',
      parameters: {
        type: 'object',
        properties: { path: {}, oldString: {}, newString: {} },
        required: ['path', 'oldString', 'newString'],
      },
    }],
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, 'response');
  // The thinking block comes first: a reasoning item, then the function call.
  assert.equal(body.output[0].type, 'reasoning');
  assert.equal(typeof body.output[0].summary[0].text, 'string');
  assert.equal(body.output[1].type, 'function_call');
  assert.equal(body.output[1].name, 'edit');
  assert.equal(JSON.parse(body.output[1].arguments).path, 'src/app.js');
});

test('POST /v1/messages returns Anthropic tool_use', async () => {
  const body = await (await post('/v1/messages', {
    model: 'claude-x',
    max_tokens: 100,
    messages: [{ role: 'user', content: [{ type: 'text', text: DIFF }] }],
    tools: [{
      name: 'edit',
      input_schema: {
        type: 'object',
        properties: { path: {}, oldString: {}, newString: {} },
        required: ['path', 'oldString', 'newString'],
      },
    }],
  })).json();
  assert.equal(body.type, 'message');
  assert.equal(body.stop_reason, 'tool_use');
  assert.equal(body.content[0].type, 'thinking');
  assert.equal(body.content[1].type, 'tool_use');
});

test('the chat dialect returns the thinking block as reasoning_content', async () => {
  const body = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
  }, { 'x-symbolic-variant': 'medium' })).json();

  const message = body.choices[0].message;
  assert.equal(typeof message.reasoning_content, 'string');
  assert.ok(message.reasoning_content.length > 0);
  assert.match(message.reasoning_content, /unified diff/);
  // The same text under the OpenRouter spelling, and charged as reasoning tokens.
  assert.equal(message.reasoning, message.reasoning_content);
  assert.ok(body.usage.completion_tokens_details.reasoning_tokens > 0);
  assert.ok(body.usage.completion_tokens >= body.usage.completion_tokens_details.reasoning_tokens);
});

test('a high variant says more than a medium one, and a trivial turn says nothing', async () => {
  const high = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
  }, { 'x-symbolic-variant': 'high' })).json();
  const medium = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
  }, { 'x-symbolic-variant': 'medium' })).json();

  assert.match(high.choices[0].message.reasoning_content, /dial is high/);
  assert.ok(
    high.choices[0].message.reasoning_content.length > medium.choices[0].message.reasoning_content.length,
    'high renders more thinking than medium',
  );

  // Nothing happened, so there is nothing to think about.
  const trivial = await (await post('/v1/chat/completions', {
    model: 'symbolic-echo',
    messages: [{ role: 'user', content: 'hello there' }],
  })).json();
  assert.equal(trivial.choices[0].message.reasoning_content, undefined);
  assert.equal(trivial.usage.completion_tokens_details.reasoning_tokens, 0);
});

test('the streaming chat dialect sends the thinking block before the content', async () => {
  const res = await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
    stream: true,
  });
  assert.match(String(res.headers.get('content-type')), /text\/event-stream/);
  const text = await res.text();
  const chunks = text.split('\n\n').filter((c: string) => c.startsWith('data: {'));
  const first = JSON.parse(chunks[0].slice('data: '.length));
  assert.equal(typeof first.choices[0].delta.reasoning_content, 'string');
  assert.match(first.choices[0].delta.reasoning_content, /unified diff/);
});

test('POST /v1/responses streams the reasoning summary when asked to stream', async () => {
  const res = await post('/v1/responses', {
    model: 'symbolic-edit',
    input: [{ role: 'user', content: [{ type: 'input_text', text: DIFF }] }],
    tools: [{
      type: 'function',
      name: 'edit',
      parameters: {
        type: 'object',
        properties: { path: {}, oldString: {}, newString: {} },
        required: ['path', 'oldString', 'newString'],
      },
    }],
    stream: true,
  });
  const text = await res.text();
  assert.match(text, /response\.reasoning_summary_text\.delta/);
  assert.match(text, /response\.reasoning_summary_text\.done/);
});

test('GET /v1/models/:id, /metrics and unknown model', async () => {
  const one = await get('/v1/models/symbolic-edit');
  assert.equal(one.id, 'symbolic-edit');
  const missing = await fetch(base + '/v1/models/nope');
  assert.equal(missing.status, 404);
  const metrics = await (await fetch(base + '/metrics')).text();
  assert.match(metrics, /thaum_requests_total/);
});

test('a non-JSON content type is rejected with 415', async () => {
  const res = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'hello',
  });
  assert.equal(res.status, 415);
});

test('warnings are exposed as a count and as details', async () => {
  const messy = '--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-x   \n+y\n';
  const res = await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: messy }],
    tools: TOOLS,
  });
  assert.equal(res.status, 200);
  assert.ok(Number(res.headers.get('x-symbolic-warnings')) >= 1);
  assert.ok(res.headers.get('x-symbolic-warning-details'));
  assert.ok(res.headers.get('x-symbolic-duration-ms'));
  assert.ok(res.headers.get('x-request-id'));
});

test('/reverse and /review endpoints', async () => {
  const rev = await (await post('/reverse', { text: DIFF })).json();
  assert.match(rev.patch, /\*\*\* Begin Patch/);
  assert.match(rev.patch, /\+const b = 2;/);
  assert.match(rev.patch, /-const b = 3;/);

  const review = await (await post('/review', { text: DIFF })).json();
  assert.equal(review.report.ok, true);
});

test('POST /undo, /healthz and /readyz', async () => {
  const undo = await (await post('/undo', {})).json();
  assert.ok(Array.isArray(undo.ops));
  assert.equal(typeof undo.patch, 'string');
  assert.ok(Array.isArray(undo.warnings));

  const hz = await get('/healthz');
  assert.equal(hz.ok, true);
  const rz = await get('/readyz');
  assert.equal(rz.status, 'ready');
});

test('cache status and server timing are exposed', async () => {
  const body = {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: DIFF }],
    tools: TOOLS,
  };
  const first = await post('/v1/chat/completions', body);
  const second = await post('/v1/chat/completions', body);
  assert.ok(['HIT', 'MISS'].includes(first.headers.get('x-symbolic-cache')));
  assert.equal(second.headers.get('x-symbolic-cache'), 'HIT');
  assert.match(second.headers.get('server-timing') || '', /thaum;dur=/);
});

const QUESTION_TOOL = {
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
              question: {},
              header: {},
              options: { type: 'array', items: { type: 'object', properties: { label: {}, description: {} } } },
              multiple: {},
            },
            required: ['question', 'header', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
};

const PATHLESS = [
  '@@ -1,3 +1,3 @@',
  ' const alpha = 1;',
  '-const shared = 2;',
  '+const shared = 20;',
  ' const omega = 3;',
].join('\n');

test('a pathless hunk is located over HTTP, and ambiguity asks with the question tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-http-'));
  const file = 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n';
  writeFileSync(join(dir, 'a.js'), file);
  writeFileSync(join(dir, 'b.js'), file);
  const headers = { 'x-symbolic-root': dir.replace(/\\/g, '/') };
  const tools = [...TOOLS, QUESTION_TOOL];

  const asked = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: PATHLESS }],
    tools,
  }, headers)).json();
  const call = asked.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, 'question');
  assert.equal(asked.choices[0].finish_reason, 'tool_calls');
  const args = JSON.parse(call.function.arguments);
  assert.equal(args.questions.length, 1);
  assert.equal(args.questions[0]!.header, 'Which file');
  assert.deepEqual(args.questions[0]!.options.map((o: any) => o.label), ['a.js', 'b.js']);
  assert.ok(args.questions[0]!.header.length <= 30);

  const answered = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: PATHLESS },
      { role: 'assistant', content: null, tool_calls: [call] },
      {
        role: 'tool',
        tool_call_id: call.id,
        content: `User has answered your questions: "${args.questions[0]!.question}"="b.js". You can now continue with the user's answers in mind.`,
      },
    ],
    tools,
  }, headers)).json();
  const edit = answered.choices[0].message.tool_calls[0];
  assert.equal(edit.function.name, 'edit');
  const editArgs = JSON.parse(edit.function.arguments);
  assert.equal(editArgs.path, 'b.js');
  assert.match(editArgs.oldString, /const shared = 2;/);
  assert.match(editArgs.newString, /const shared = 20;/);
});

test('sequential greetings over HTTP with growing history climb the ladder', async () => {
  resetPending();
  resetHistory();
  resetSessions();
  const messages: Record<string, any>[] = [];
  const replies: string[] = [];
  for (let turn = 0; turn < 4; turn += 1) {
    messages.push({ role: 'user', content: 'hi' });
    const body = await (await post('/v1/chat/completions', {
      model: 'symbolic-edit',
      messages: [...messages],
      tools: TOOLS,
    })).json();
    const content = body.choices[0].message.content;
    replies.push(content);
    messages.push({ role: 'assistant', content });
  }
  // First greeting stays byte-for-byte canonical and carries no marker.
  assert.equal(replies[0], canonicalPongReply());
  assert.equal(replies[0], 'pong. nothing open, no patches in history. slide a diff in when you are ready.');
  // Second greeting ladders, third and fourth advance; all replies are plain
  // user-visible text with no internal state marker.
  assert.equal(replies[1], GREETING_LADDER[1]);
  assert.equal(replies[2], GREETING_LADDER[2]);
  assert.equal(replies[3], GREETING_LADDER[3]);
  for (const reply of replies) assert.ok(!reply.includes('[fp:'), `marker leaked: ${reply}`);
  assert.equal(messages.length, 8);
});

test('a unique pathless hunk resolves to an edit with no question', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-http-'));
  writeFileSync(join(dir, 'only.js'), 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n');
  const body = await (await post('/v1/chat/completions', {
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: PATHLESS }],
    tools: [...TOOLS, QUESTION_TOOL],
  }, { 'x-symbolic-root': dir.replace(/\\/g, '/') })).json();
  const call = body.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, 'edit');
  assert.equal(JSON.parse(call.function.arguments).path, 'only.js');
});
