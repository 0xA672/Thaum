// OpenAI-compatible endpoint. No model is called: every response is derived
// symbolically from the request. opencode v2 talks to it through
// @opencode/ai/providers/openai-compatible.

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { decide } from './respond.js';
import { normalizeText } from './normalize.js';
import { parseAny } from './diff-parser.js';
import { planCalls } from './tool-adapter.js';
import { config, MODELS } from './config.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

// Used by the /parse debugging endpoint when no tool schema is supplied.
const SAMPLE_TOOLS = [
  { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: {}, oldString: {}, newString: {}, replaceAll: {} }, required: ['path', 'oldString', 'newString'] } } },
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: {}, content: {} }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: {} }, required: ['path'] } } },
  { type: 'function', function: { name: 'glob', parameters: { type: 'object', properties: { pattern: {} }, required: ['pattern'] } } },
];

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

function sendError(res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, { error: { message, type, code: String(status) } });
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error('request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function completionObject(body, result, cfg) {
  const created = Math.floor(Date.now() / 1000);
  const model = body.model || cfg.modelId;
  const message = { role: 'assistant', content: result.mode === 'tools' ? null : result.text };
  if (result.mode === 'tools') {
    message.tool_calls = result.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.args) },
    }));
  }
  const prompt = result.meta.inTokens;
  const completion = result.meta.outTokens;
  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion',
    created,
    model,
    system_fingerprint: 'symbolic-1',
    choices: [{ index: 0, message, finish_reason: result.mode === 'tools' ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

function streamCompletion(res, body, result, cfg, headers) {
  res.writeHead(200, {
    ...CORS,
    ...headers,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const created = Math.floor(Date.now() / 1000);
  const model = body.model || cfg.modelId;
  const base = {
    id: `chatcmpl-${randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion.chunk',
    created,
    model,
    system_fingerprint: 'symbolic-1',
  };
  const write = (delta, finishReason, usage) => {
    const chunk = { ...base, choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason || null }] };
    if (usage) {
      chunk.choices = [];
      chunk.usage = usage;
    }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  write({ role: 'assistant', content: '' });
  if (result.mode === 'tools') {
    result.toolCalls.forEach((tc, i) => {
      write({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } }] });
      const args = JSON.stringify(tc.args);
      for (let p = 0; p < args.length; p += 512) {
        write({ tool_calls: [{ index: i, function: { arguments: args.slice(p, p + 512) } }] });
      }
    });
    write({}, 'tool_calls');
  } else {
    write({ content: result.text });
    write({}, 'stop');
  }
  if (body.stream_options?.include_usage) {
    write({}, null, {
      prompt_tokens: result.meta.inTokens,
      completion_tokens: result.meta.outTokens,
      total_tokens: result.meta.inTokens + result.meta.outTokens,
    });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function modelsResponse() {
  const created = Math.floor(Date.now() / 1000);
  return { object: 'list', data: MODELS.map((m) => ({ id: m.id, object: 'model', created, owned_by: 'symbolic', name: m.name })) };
}

async function handle(req, res, cfg, stats) {
  const url = new URL(req.url || '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  if (cfg.apiKey) {
    const auth = String(req.headers.authorization || '');
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : String(req.headers['x-api-key'] || '');
    if (key !== cfg.apiKey) return sendError(res, 401, 'Invalid API key', 'authentication_error');
  }

  if (req.method === 'GET') {
    if (path === '/health') {
      return sendJson(res, 200, { ok: true, service: 'Thaum', uptime: process.uptime(), models: MODELS.map((m) => m.id) });
    }
    if (path === '/v1/models' || path === '/models') return sendJson(res, 200, modelsResponse());
    if (path === '/stats' || path === '/v1/stats') return sendJson(res, 200, stats);
    if (path === '/' || path === '/v1') {
      return sendJson(res, 200, {
        service: 'Thaum',
        description: 'Deterministic diff -> harness tool_calls proxy. No model inference.',
        endpoints: ['POST /v1/chat/completions', 'POST /parse', 'GET /v1/models', 'GET /health', 'GET /stats'],
        models: MODELS.map((m) => m.id),
      });
    }
    return sendError(res, 404, `Unknown route ${path}`, 'not_found_error');
  }

  if (req.method === 'POST' && (path === '/parse' || path === '/v1/parse')) {
    const raw = await readBody(req, cfg.maxBody);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return sendError(res, 400, 'Invalid JSON body'); }
    const norm = normalizeText(body.text || '');
    const parsed = parseAny(norm, cfg);
    const tools = Array.isArray(body.tools) && body.tools.length ? body.tools : SAMPLE_TOOLS;
    const plan = planCalls(parsed.ops, tools, { prefer: cfg.prefer });
    return sendJson(res, 200, {
      normalized: norm.text,
      format: parsed.format,
      ops: parsed.ops,
      strategy: plan.strategy,
      toolCalls: plan.calls,
      warnings: [...parsed.warnings, ...plan.notes],
    });
  }

  if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
    const raw = await readBody(req, cfg.maxBody);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return sendError(res, 400, 'Invalid JSON body'); }
    const result = decide(body, cfg);

    stats.requests += 1;
    stats.inTokens += result.meta.inTokens;
    stats.outTokens += result.meta.outTokens;
    stats.toolCalls += result.toolCalls.length;
    const format = result.meta.format || 'unknown';
    stats.byFormat[format] = (stats.byFormat[format] || 0) + 1;

    const headers = {
      'X-Symbolic-In-Tokens': String(result.meta.inTokens),
      'X-Symbolic-Out-Tokens': String(result.meta.outTokens),
      'X-Symbolic-Ops': String(result.meta.ops || 0),
      'X-Symbolic-Format': format,
      'X-Symbolic-Strategy': String(result.meta.strategy || '-'),
    };
    if (result.meta.warnings?.length) headers['X-Symbolic-Warnings'] = String(result.meta.warnings.length);

    if (cfg.log) {
      console.log(`[symbolic] ${path} fmt=${format} ops=${result.meta.ops || 0} calls=${result.toolCalls.length} in~${result.meta.inTokens} out~${result.meta.outTokens}`);
      for (const w of result.meta.warnings || []) console.warn(`[symbolic] warn: ${w}`);
    }

    if (body.stream) return streamCompletion(res, body, result, cfg, headers);
    return sendJson(res, 200, completionObject(body, result, cfg), headers);
  }

  return sendError(res, 404, `Unknown route ${path}`, 'not_found_error');
}

export function createAppServer(overrides = {}) {
  const cfg = { ...config, ...overrides };
  const stats = { requests: 0, toolCalls: 0, inTokens: 0, outTokens: 0, byFormat: {} };
  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res, cfg, stats);
    } catch (err) {
      if (!res.headersSent) sendError(res, err?.status || 500, err?.message || 'internal error', 'server_error');
      else res.end();
      if (cfg.log) console.error(`[symbolic] error: ${err?.message}`);
    }
  });
  server.symbolicStats = stats;
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const server = createAppServer();
  server.listen(config.port, config.host, () => {
    console.log(`[symbolic] listening on http://${config.host}:${config.port}/v1 (model: ${config.modelId})`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
