// Server robustness: bounded timeouts, strict JSON-object validation, body
// limits, non-ASCII response-header sanitization, malformed HTTP and client
// disconnects.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.js';

let server: import('node:http').Server;
let port = 0;
let base = '';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'thaum-hard-'));
}

test.before(async () => {
  server = createAppServer({ log: false, port: 0, host: '127.0.0.1', root: tempRoot(), maxBody: 2048 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as import('node:net').AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  chunks: string[] = [],
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

async function postJson(path: string, value: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: value,
  });
  return { status: res.status, json: await res.json() };
}

test('server applies bounded HTTP timeouts', () => {
  assert.equal(server.headersTimeout, 30_000);
  assert.equal(server.requestTimeout, 120_000);
  assert.equal(server.keepAliveTimeout, 5_000);
});

test('non-object JSON bodies are rejected with 400 invalid_request_error', async () => {
  const endpoints = [
    '/parse', '/state', '/semantic', '/feedback', '/undo', '/reverse', '/review',
    '/context', '/v1/chat/completions', '/v1/responses', '/v1/messages',
  ];
  for (const path of endpoints) {
    for (const value of ['null', '[]', '"text"', '42']) {
      const { status, json } = await postJson(path, value);
      assert.equal(status, 400, `${path} ${value}`);
      assert.equal(json.error.type, 'invalid_request_error', `${path} ${value}`);
      assert.match(json.error.message, /must be an object/, `${path} ${value}`);
    }
  }
});

test('malformed JSON gets a typed 400 and valid JSON still works', async () => {
  const bad = await postJson('/parse', '{not json');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.type, 'invalid_request_error');
  assert.match(bad.json.error.message, /Invalid JSON body/);

  const good = await postJson('/parse', JSON.stringify({
    text: '--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b',
  }));
  assert.equal(good.status, 200);
  assert.equal(good.json.ops.length, 1);
});

test('oversized bodies get 413 with invalid_request_error (declared and chunked)', async () => {
  const big = JSON.stringify({ text: 'x'.repeat(4000) });
  const declared = await postJson('/parse', big);
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error.type, 'invalid_request_error');
  assert.match(declared.json.error.message, /too large/);

  const chunked = await rawRequest(
    'POST',
    '/parse',
    { 'content-type': 'application/json' },
    [big.slice(0, 1000), big.slice(1000, 3000), big.slice(3000)],
  );
  assert.equal(chunked.status, 413);
  const parsed = JSON.parse(chunked.body);
  assert.match(parsed.error.message, /too large/);
});

test('non-ASCII response header values are sanitized instead of crashing', async () => {
  const res = await rawRequest('GET', '/state', { 'x-request-id': 'caf\u00e9-\u00ff' });
  assert.equal(res.status, 200);
  const rid = String(res.headers['x-request-id'] || '');
  assert.match(rid, /^[\x20-\x7E]*$/);
  assert.match(rid, /^caf/);
});

test('malformed HTTP requests get a clean 400 and the server stays up', async () => {
  const text = await new Promise<string>((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GARBAGE\r\n\r\n'));
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('end', () => resolve(data));
    socket.on('close', () => resolve(data));
    socket.on('error', () => resolve(data));
    setTimeout(() => { socket.destroy(); resolve(data); }, 500);
  });
  assert.match(text, /400 Bad Request/);
  const health: any = await (await fetch(base + '/health')).json();
  assert.equal(health.ok, true);
});

test('a client disconnecting mid-stream does not break the server', async () => {
  await new Promise<void>((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, (res) => {
      res.once('data', () => {
        res.destroy();
        resolve();
      });
      res.on('error', () => resolve());
    });
    req.on('error', () => resolve());
    req.end(JSON.stringify({ model: 'symbolic-edit', stream: true, messages: [{ role: 'user', content: 'help' }] }));
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const health: any = await (await fetch(base + '/health')).json();
  assert.equal(health.ok, true);
  const chat: any = await (await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'symbolic-edit', messages: [{ role: 'user', content: 'help' }] }),
  })).json();
  assert.equal(chat.choices[0].finish_reason, 'stop');
});

test('unknown methods and routes keep their typed error shapes', async () => {
  const method = await fetch(base + '/health', { method: 'PUT' });
  assert.equal(method.status, 405);
  const methodBody: any = await method.json();
  assert.equal(methodBody.error.type, 'invalid_request_error');

  const route = await fetch(base + '/nope');
  assert.equal(route.status, 404);
  const routeBody: any = await route.json();
  assert.equal(routeBody.error.type, 'not_found_error');
});
