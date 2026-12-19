import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { encodeCl100k, encodeCl100kChunk, encodeCl100kInfo } from '../src/encoder.js';
import { countMessageTokens, decide } from '../src/respond.js';
import { resetDialogue } from '../src/dialogue.js';
import { config as symbolicConfig } from '../src/config.js';
import { createAppServer } from '../src/server.js';

const encoderOn = String(symbolicConfig.tokenizer || 'cl100k_base').toLowerCase() !== 'off';
const encoderTest = { skip: encoderOn ? false : 'cl100k_base tokenizer disabled' };

const SAMPLE_MESSAGES = [
  { role: 'system', content: 'You are a precise coding agent.' },
  { role: 'user', content: 'Fix src/app.ts\n\n@4@' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [{
      id: 'call_1',
      type: 'function',
      function: { name: 'read', arguments: '{"path":"src/app.ts"}' },
    }],
  },
  {
    role: 'tool',
    tool_call_id: 'call_1',
    content: '1: const x = 1;\n2: console.log("hello 🌍 — 日本語");',
  },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{
      id: 'call_2',
      type: 'function',
      function: {
        name: 'edit',
        arguments: JSON.stringify({ path: 'src/app.ts', oldString: 'x = 1', newString: 'x = 2' }),
      },
    }],
  },
  { role: 'user', content: [{ type: 'text', text: 'Second turn: keep tests green.' }] },
];

test('encodeInfo and chunk helpers agree with the full encoder', encoderTest, () => {
  const sample = 'const x = 1;\n'.repeat(12) + 'hello 🌍 日本語 "quoted", punctuation: {}[]!';
  const expected = encodeCl100k(sample);
  assert.equal(encodeCl100k(sample), expected);
  const info = encodeCl100kInfo(sample);
  assert.equal(info.tokens, expected);
  assert.ok(info.chunkCount > 2);
  assert.equal(encodeCl100kChunk(info.firstChunk), info.firstTokens);
  assert.equal(encodeCl100kChunk(info.lastChunk), info.lastTokens);
  assert.deepEqual(encodeCl100kInfo(''), {
    tokens: 0,
    chunkCount: 0,
    firstChunk: '',
    firstTokens: 0,
    lastChunk: '',
    lastTokens: 0,
  });
});

test('countMessageTokens matches full serialization for message arrays', encoderTest, () => {
  for (let end = 1; end <= SAMPLE_MESSAGES.length; end += 1) {
    const messages = SAMPLE_MESSAGES.slice(0, end);
    assert.equal(
      countMessageTokens(messages),
      encodeCl100k(JSON.stringify(messages)),
      `prefix of ${end} message(s)`,
    );
  }

  const fallbackCases: unknown[] = [
    undefined,
    null,
    '',
    'plain text',
    7,
    {},
    [],
    [null],
    ['not an object'],
    [undefined],
    [{ role: 'user', content: 'ok' }, null],
  ];
  for (const input of fallbackCases) {
    assert.equal(
      countMessageTokens(input),
      encodeCl100k(JSON.stringify(input ?? [])),
      `fallback case ${JSON.stringify(input)}`,
    );
  }
});

test('countMessageTokens matches full serialization across randomized payloads', encoderTest, () => {
  let seed = 0x9e3779b9;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const chars = ['a', 'Z', ' ', '"', '{', '}', '[', ']', ',', ':', '\\', '\n', '.', '!', '@', '1', '日', '🌍'];
  const pick = (n: number): string => {
    let out = '';
    for (let i = 0; i < n; i += 1) out += chars[Math.floor(rand() * chars.length)];
    return out;
  };

  for (let caseNo = 0; caseNo < 30; caseNo += 1) {
    const count = 1 + Math.floor(rand() * 5);
    const messages = Array.from({ length: count }, (_, i) => ({
      role: ['system', 'user', 'assistant', 'tool'][i % 4],
      content: pick(Math.floor(rand() * 36)),
      ...(i % 3 === 0
        ? {
            tool_calls: [{
              id: pick(5),
              type: 'function',
              function: {
                name: 'edit',
                arguments: JSON.stringify({ path: `${pick(5)}.ts`, old: pick(8), next: pick(9) }),
              },
            }],
          }
        : {}),
    }));
    assert.equal(
      countMessageTokens(messages),
      encodeCl100k(JSON.stringify(messages)),
      `randomized case ${caseNo}`,
    );
  }
});

test('decide reports exact prompt tokens as messages grow', encoderTest, () => {
  resetDialogue();
  const messages = SAMPLE_MESSAGES.slice(0, 2);
  const first = decide(
    { model: 'symbolic-edit', messages, tools: [] },
    { sessionId: 'token-accounting-test' },
  );
  assert.equal(first.meta.inTokens, encodeCl100k(JSON.stringify(messages)));

  const nextMessages = [
    ...messages,
    { role: 'assistant', content: first.text },
    { role: 'user', content: 'help' },
  ];
  const next = decide(
    { model: 'symbolic-edit', messages: nextMessages, tools: [] },
    { sessionId: 'token-accounting-test' },
  );
  assert.equal(next.meta.inTokens, encodeCl100k(JSON.stringify(nextMessages)));
  resetDialogue();
});

test('/v1/context counts message arrays with the same exact accounting', encoderTest, async () => {
  const server = createAppServer({ log: false, port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/context`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: SAMPLE_MESSAGES }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.used, encodeCl100k(JSON.stringify(SAMPLE_MESSAGES)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
