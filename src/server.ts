// OpenAI-compatible endpoint. No model is called: every response is derived
// symbolically from the request. opencode v2 talks to it through
// @opencode/ai/providers/openai-compatible; Codex CLI and Claude-style clients
// use the /v1/responses and /v1/messages adapters.

import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isAbsolute, relative, resolve } from 'node:path';
import { decide, countTokens, countMessageTokens } from './respond.js';
import { pickFreePort } from './ports.js';
import { normalizeText } from './normalize.js';
import { parseAny } from './diff-parser.js';
import { parseSemantic } from './semantic.js';
import { dialogueState, discourseContext } from './dialogue.js';
import { planCalls, canonicalPatch } from './tool-adapter.js';
import { config, MODELS, mergeRequestConfig } from './config.js';
import { answerCodeQuestion, codeAnswerCacheStats, codeAnswerJson, codeIndexCacheStats } from './code-intel.js';
import { workingChangesJson } from './changes.js';
import { reviewWorkingChangesJson } from './change-review.js';
import { variantOf, gatesFor } from './variant.js';
import { buildThinking } from './thinking.js';
import { serverErrorReply } from './unexpected.js';
import {
  contextOf, contextHeaders, describeContext, describeBudget, contextBudget,
  limitObject, contextWindow, maxOutput,
} from './context.js';
import { sessionKey, shouldCompact, compact, describeMemory } from './memory.js';
import {
  responsesToChat, chatToResponses, responsesSseFrames,
  anthropicToChat, chatToAnthropic, anthropicSseFrames,
} from './interop.js';
import { reverseOps } from './reverse.js';
import { reviewOps, reviewText } from './review.js';
import { recallSession, rememberSession } from './sessions.js';
import { lastConfirmed, undoTargets } from './history.js';
import {
  recordOutcome, recordFeedback, snapshot as metricsSnapshot,
  prometheus, summary as metricsSummary, flush as flushMetrics,
} from './metrics.js';

import { packageVersion } from './paths.js';
import { buildStateSnapshot } from './state.js';
import { dashboardHtml } from './ui.js';

const VERSION = packageVersion();

/** A request body as it arrives: chat, Responses or Anthropic. */
type WireMessage = Record<string, any>;

/** The in-memory request ledger behind `/stats` and `/metrics`. */
interface StatsLedger {
  startedAt?: string;
  requests?: number;
  toolCalls?: number;
  inTokens?: number;
  outTokens?: number;
  errors?: number;
  warnings?: number;
  cachedTokens?: number;
  cacheHits?: number;
  cacheRequests?: number;
  byFormat?: Record<string, number>;
  byRoute?: Record<string, number>;
  durations?: { count: number; totalMs: number; maxMs: number };
  memoryCompactions?: number;
  [k: string]: any;
}

const rootOf = (cfg: Opts): string => resolve(cfg.root || process.cwd());

/** Per-server mutable state: one instance per createAppServer() call. */
interface ServerRuntime {
  stats: StatsLedger;
  /** Warning count of the most recent completed response, for /feedback. */
  lastWarnings: number;
}

/** A request may tag its own response with X-Symbolic-Feedback: ok|bad. */
function observeFeedback(req: http.IncomingMessage, cfg: Opts, warnings: number): void {
  const value = String(req.headers['x-symbolic-feedback'] || '').toLowerCase();
  if (value === 'ok' || value === 'bad') recordFeedback(value, warnings, rootOf(cfg), cfg);
}

const LOCAL_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

/**
 * A browser cross-origin request needs either a localhost origin or an API key.
 * Without either, any web page the target user visits could drive the local
 * service; non-browser clients send no Origin and are unaffected.
 */
function crossOriginForbidden(req: http.IncomingMessage, cfg: Opts): boolean {
  const origin = String(req.headers.origin || '');
  if (!origin || cfg.apiKey) return false;
  return !LOCAL_ORIGIN.test(origin);
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, X-Symbolic-Prefer, X-Symbolic-Preflight, X-Symbolic-Verify, X-Symbolic-Root, X-Symbolic-Feedback, X-Request-Id',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers': 'X-Symbolic-In-Tokens, X-Symbolic-Out-Tokens, X-Symbolic-Ops, X-Symbolic-Format, X-Symbolic-Phase, X-Symbolic-Strategy, X-Symbolic-Warnings, X-Symbolic-Warning-Details, X-Symbolic-Duration-Ms, X-Symbolic-Receipts, X-Symbolic-Certificates, X-Symbolic-Certificate-Digest, X-Symbolic-Variant, X-Symbolic-Context-Used, X-Symbolic-Context-Limit, X-Symbolic-Context-Percent, X-Symbolic-Context-Remaining, X-Symbolic-Context-Source, X-Symbolic-Context-Accuracy, X-Symbolic-Max-Output, X-Request-Id',
};

// Used by the /parse debugging endpoint when no tool schema is supplied.
const SAMPLE_TOOLS = [
  { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: {}, oldString: {}, newString: {}, replaceAll: {} }, required: ['path', 'oldString', 'newString'] } } },
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: {}, content: {} }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: {} }, required: ['path'] } } },
  { type: 'function', function: { name: 'glob', parameters: { type: 'object', properties: { pattern: {} }, required: ['pattern'] } } },
];

/** Make a header value safe for Node's HTTP layer (ASCII, no CR/LF). */
function sanitizeHeaderValue(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?');
}

/** Sanitize every header in one place before it reaches writeHead. */
function safeHeaders(headers: Record<string, string | number>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = typeof value === 'number' ? value : sanitizeHeaderValue(value);
  }
  return out;
}

/** True when the response can still be written to. */
function canWrite(res: http.ServerResponse): boolean {
  return !res.writableEnded && !res.destroyed;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  obj: unknown,
  extra: Record<string, string | number> = {},
): void {
  if (!canWrite(res)) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, safeHeaders({
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  }));
  res.end(body);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  if (!canWrite(res)) return;
  res.writeHead(status, safeHeaders({
    ...CORS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  }));
  res.end(html);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  message: string,
  type = 'invalid_request_error',
  param: string | null = null,
): void {
  sendJson(res, status, { error: { message, type, param, code: String(status) } });
}

function sendSse(
  res: http.ServerResponse,
  headers: Record<string, string>,
  frames: Array<[string, unknown]>,
  doneMarker?: string,
): void {
  if (!canWrite(res)) return;
  res.writeHead(200, safeHeaders({
    ...CORS,
    ...headers,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  }));
  try {
    for (const [event, data] of frames) {
      if (!canWrite(res)) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    if (doneMarker && canWrite(res)) res.write(`data: ${doneMarker}\n\n`);
  } catch {
    // Client disconnected mid-stream; nothing left to do.
  }
  if (canWrite(res)) res.end();
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = Object.assign(new Error('request aborted'), { status: 400 });
      reject(err);
    };
    const fail = (status: number, message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.resume(); // drain the rest so the client is not left hanging
      reject(Object.assign(new Error(message), { status }));
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(413, 'request body too large');
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    // Reject an oversized declared body before buffering anything.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      fail(413, 'request body too large');
      return;
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/**
 * Read and parse a JSON object body. Every POST endpoint accepts a JSON object
 * only; malformed JSON, arrays, null and primitives are a 400 with a stable
 * message instead of a 500 further down the handler.
 */
async function readJsonBody(req: http.IncomingMessage, limit: number): Promise<Record<string, any>> {
  const raw = await readBody(req, limit);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('JSON body must be an object'), { status: 400 });
  }
  return parsed as Record<string, any>;
}

function isJsonRequest(req: http.IncomingMessage): boolean {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!ct) return true; // be lenient with hand-rolled clients
  return ct === 'application/json' || ct === 'text/json' || ct.endsWith('+json');
}

function keyMatches(given: unknown, expected: unknown): boolean {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Attach the narrated thinking block to a decision and charge its tokens.
 *
 * This is the one place the narration joins the answer, so all three dialects
 * get the same block and the usage numbers agree with what was sent.
 */
function withThinking(result: Decision, cfg: Opts): Decision {
  const thinking = buildThinking(result, cfg);
  result.thinking = thinking;
  if (thinking) result.meta.thinkingTokens = countTokens(thinking);
  return result;
}

function completionObject(body: WireMessage, result: Decision, cfg: Opts): Record<string, any> {
  const created = Math.floor(Date.now() / 1000);
  const model = body.model || cfg.modelId;
  const thinking = result.thinking || '';
  const message: Record<string, any> = {
    role: 'assistant',
    content: result.mode === 'tools' ? null : result.text,
    refusal: null,
    annotations: [],
  };
  // The thinking block, under the key opencode v2 and DeepSeek-style clients
  // read, plus the OpenRouter spelling so either client finds it.
  if (thinking) {
    message.reasoning_content = thinking;
    message.reasoning = thinking;
  }
  if (result.mode === 'tools') {
    message.tool_calls = result.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.args) },
    }));
  }
  const prompt = result.meta.inTokens;
  const cached = Number(result.meta.cachedTokens) || 0;
  const thinkingTokens = Number(result.meta.thinkingTokens) || 0;
  const completion = result.meta.outTokens + thinkingTokens;
  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion',
    created,
    model,
    system_fingerprint: 'symbolic-1',
    service_tier: 'default',
    choices: [{
      index: 0,
      message,
      logprobs: null,
      finish_reason: result.mode === 'tools' ? 'tool_calls' : 'stop',
    }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: cached },
      completion_tokens_details: { reasoning_tokens: thinkingTokens },
    },
  };
}

function streamCompletion(
  res: http.ServerResponse,
  body: WireMessage,
  result: Decision,
  cfg: Opts,
  headers: Record<string, string>,
): void {
  if (!canWrite(res)) return;
  res.writeHead(200, safeHeaders({
    ...CORS,
    ...headers,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  }));

  const created = Math.floor(Date.now() / 1000);
  const model = body.model || cfg.modelId;
  const base = {
    id: `chatcmpl-${randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion.chunk',
    created,
    model,
    system_fingerprint: 'symbolic-1',
  };
  const write = (delta: unknown, finishReason?: string, usage?: unknown) => {
    if (!canWrite(res)) return;
    const chunk: Record<string, any> = { ...base, choices: [{ index: 0, delta: delta || {}, logprobs: null, finish_reason: finishReason || null }] };
    if (usage) {
      chunk.choices = [];
      chunk.usage = usage;
    }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  try {
    // The thinking block streams ahead of the content, which is where opencode v2
    // renders it as the model's reasoning.
    const thinking = result.thinking || '';
    if (thinking) write({ role: 'assistant', content: '', reasoning_content: thinking, reasoning: thinking });
    else write({ role: 'assistant', content: '' });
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
      const thinkingTokens = Number(result.meta.thinkingTokens) || 0;
      const completion = result.meta.outTokens + thinkingTokens;
      const cached = Number(result.meta.cachedTokens) || 0;
      write({}, undefined, {
        prompt_tokens: result.meta.inTokens,
        completion_tokens: completion,
        total_tokens: result.meta.inTokens + completion,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: thinkingTokens },
      });
    }
    if (canWrite(res)) res.write('data: [DONE]\n\n');
  } catch {
    // Client disconnected mid-stream.
  }
  if (canWrite(res)) res.end();
}

/** Compaction is a high-variant pass: it costs a scan and buys tidiness. */
function maybeCompactMemory(cfg: Opts, stats: StatsLedger): void {
  if (cfg.memory === false) return;
  if (!gatesFor(cfg.variant ?? 'medium').compaction) return;
  const session = cfg.sessionId || 'default';
  if (!shouldCompact(session, 24)) return;
  const report = compact({ session });
  if (report.removed.length && cfg.log) console.log(`[symbolic] ${report.text}`);
  stats.memoryCompactions = (stats.memoryCompactions || 0) + 1;
}

function modelObject(id: string, name: string): Record<string, any> {
  const limit = limitObject(config);
  return {
    id,
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: 'symbolic',
    name,
    // opencode reads `limit.context` to draw "N tokens, X% used"; with no
    // catalog entry for a custom provider, this is where the denominator comes
    // from. `capabilities.reasoning.effort` is what makes the TUI offer
    // low/medium/high variants instead of an empty list.
    limit,
    // The same numbers under the names pi's models.json uses, and a flat
    // `reasoning` flag so a harness that reads /v1/models offers its thinking
    // levels instead of hiding them.
    contextWindow: limit.context,
    maxTokens: limit.output,
    reasoning: true,
    capabilities: {
      tools: true,
      input: ['text'],
      output: ['text'],
      reasoning: { supported: true, effort: ['low', 'medium', 'high'] },
    },
  };
}

function modelsResponse(): Record<string, any> {
  return { object: 'list', data: MODELS.map((m) => modelObject(m.id, m.name)) };
}

/* --------------------------------- stats ---------------------------------- */

function freshStats(): StatsLedger {
  return {
    startedAt: new Date().toISOString(),
    requests: 0,
    toolCalls: 0,
    inTokens: 0,
    outTokens: 0,
    errors: 0,
    warnings: 0,
    byFormat: {},
    byRoute: {},
    durations: { count: 0, totalMs: 0, maxMs: 0 },
  };
}

function loadStats(file: string | null | undefined): StatsLedger {
  if (!file) return freshStats();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return { ...freshStats(), ...parsed };
  } catch {
    return freshStats();
  }
}

function persistStats(cfg: Opts, stats: StatsLedger): void {
  if (!cfg.statsFile) return;
  try {
    writeFileSync(cfg.statsFile, JSON.stringify(stats, null, 2));
  } catch (err) {
    if (cfg.log) console.warn(`[symbolic] cannot write stats file ${cfg.statsFile}: ${(err as Error).message}`);
  }
}

function metricsText(stats: StatsLedger): string {
  const lines: string[] = [];
  const counter = (name: string, help: string, value: unknown): void => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${Number(value) || 0}`);
  };
  counter('thaum_requests_total', 'HTTP requests handled', stats.requests);
  counter('thaum_tool_calls_total', 'tool calls emitted', stats.toolCalls);
  counter('thaum_tokens_input_total', 'approximate input tokens (chars/4)', stats.inTokens);
  counter('thaum_tokens_output_total', 'approximate output tokens (chars/4)', stats.outTokens);
  counter('thaum_warnings_total', 'warnings emitted', stats.warnings);
  counter('thaum_errors_total', 'tool results that reported an error', stats.errors);
  counter('thaum_prompt_tokens_cached_total', 'prompt tokens served from the message cache', stats.cachedTokens);
  counter('thaum_cache_hits_total', 'requests whose parsed payload was served from cache', stats.cacheHits);
  counter('thaum_cache_lookups_total', 'requests that consulted the parse cache', stats.cacheRequests);
  const inTokens = Number(stats.inTokens) || 0;
  const cachedTokens = Number(stats.cachedTokens) || 0;
  lines.push('# HELP thaum_cache_hit_ratio Fraction of prompt tokens served from cache', '# TYPE thaum_cache_hit_ratio gauge');
  lines.push(`thaum_cache_hit_ratio ${inTokens > 0 ? (cachedTokens / inTokens).toFixed(6) : '0'}`);
  lines.push('# HELP thaum_format_total Responses by detected diff format', '# TYPE thaum_format_total counter');
  for (const [fmt, n] of Object.entries(stats.byFormat || {})) lines.push(`thaum_format_total{format="${fmt}"} ${n}`);
  lines.push('# HELP thaum_request_duration_ms_total Cumulative handler time', '# TYPE thaum_request_duration_ms_total counter');
  lines.push(`thaum_request_duration_ms_total ${stats.durations?.totalMs || 0}`);
  return `${lines.join('\n')}\n`;
}

function record(
  stats: StatsLedger,
  { result, format, route, ms }: { result: Decision; format: string; route: string; ms: number },
): void {
  stats.requests = (stats.requests ?? 0) + 1;
  stats.inTokens = (stats.inTokens ?? 0) + (result.meta.inTokens || 0);
  stats.outTokens = (stats.outTokens ?? 0) + (result.meta.outTokens || 0);
  stats.cachedTokens = (stats.cachedTokens ?? 0) + (Number(result.meta.cachedTokens) || 0);
  stats.cacheRequests = (stats.cacheRequests ?? 0) + 1;
  if (result.meta.cache === 'HIT') stats.cacheHits = (stats.cacheHits ?? 0) + 1;
  stats.toolCalls = (stats.toolCalls ?? 0) + result.toolCalls.length;
  stats.warnings = (stats.warnings ?? 0) + (result.meta.warnings?.length || 0);
  if (result.meta.format === 'terminal' && /reported/i.test(result.text || '')) stats.errors = (stats.errors ?? 0) + 1;
  stats.byFormat = stats.byFormat ?? {};
  stats.byRoute = stats.byRoute ?? {};
  stats.byFormat[format] = (stats.byFormat[format] || 0) + 1;
  stats.byRoute[route] = (stats.byRoute[route] || 0) + 1;
  stats.durations = stats.durations ?? { count: 0, totalMs: 0, maxMs: 0 };
  stats.durations.count += 1;
  stats.durations.totalMs += ms;
  stats.durations.maxMs = Math.max(stats.durations.maxMs, ms);
}

function symbolicHeaders(result: Decision, requestId: string, ms: number): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Request-Id': requestId,
    'X-Symbolic-Duration-Ms': String(ms),
    'X-Symbolic-In-Tokens': String(result.meta.inTokens),
    'X-Symbolic-Out-Tokens': String(result.meta.outTokens),
    'X-Symbolic-Ops': String(result.meta.ops || 0),
    'X-Symbolic-Format': String(result.meta.format || 'unknown'),
    'X-Symbolic-Phase': String(result.meta.phase || 'unknown'),
    'X-Symbolic-Strategy': String(result.meta.strategy || '-'),
    'X-Symbolic-Warnings': String(result.meta.warnings?.length || 0),
    'X-Symbolic-Cache': String(result.meta.cache || '-'),
    'X-Symbolic-Cached-Tokens': String(Number(result.meta.cachedTokens) || 0),
    'X-Symbolic-Cache-Hit-Rate': (() => {
      const rate = Number(result.meta.cacheHitRate);
      return Number.isFinite(rate) ? (rate * 100).toFixed(1) : '0.0';
    })(),
    'X-Symbolic-Receipts': String(result.meta.receipts?.length || 0),
    'Server-Timing': `thaum;dur=${ms}`,
  };
  const certificates = result.meta.certificates;
  if (Array.isArray(certificates) && certificates.length) {
    headers['X-Symbolic-Certificates'] = String(certificates.length);
    headers['X-Symbolic-Certificate-Digest'] = String(result.meta.certificateDigest || '');
  }
  const warnings = result.meta.warnings || [];
  if (warnings.length) {
    const encoded = encodeURIComponent(JSON.stringify(warnings.slice(0, 8)).slice(0, 1800));
    headers['X-Symbolic-Warning-Details'] = encoded;
  }
  // The same numbers opencode draws in its footer, plus the effort dial that
  // produced this answer, so a client never has to guess either one.
  if (result.meta.context) Object.assign(headers, contextHeaders(result.meta.context as ContextInfo));
  headers['X-Symbolic-Variant'] = String(result.meta.variant || 'medium');
  if (result.meta.memory !== undefined) headers['X-Symbolic-Memory'] = String(result.meta.memory);
  return headers;
}

function logLine(cfg: Opts, entry: Record<string, any>): void {
  if (!cfg.log) return;
  if (cfg.logFormat === 'json') {
    console.log(JSON.stringify(entry));
    return;
  }
  console.log(`[symbolic] ${entry.route} fmt=${entry.format} ops=${entry.ops} calls=${entry.calls} `
    + `in~${entry.inTokens} out~${entry.outTokens} ${entry.ms}ms`
    + (entry.warningCount ? ` warn=${entry.warningCount}` : ''));
  for (const w of entry.warnings || []) console.warn(`[symbolic] warn: ${w}`);
}

/* --------------------------------- routing -------------------------------- */

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cfg: Opts,
  runtime: ServerRuntime,
): Promise<void> {
  const stats = runtime.stats;
  const started = Date.now();
  let url: URL;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    return sendError(res, 400, 'Invalid request URL', 'invalid_request_error');
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const requestId = String(req.headers['x-request-id'] || randomUUID().replace(/-/g, '').slice(0, 16));

  if (crossOriginForbidden(req, cfg)) {
    return sendError(res, 403, 'cross-origin requests need an API key or a localhost origin', 'permission_error');
  }

  if (req.method === 'OPTIONS') {
    if (!canWrite(res)) return;
    res.writeHead(204, safeHeaders(CORS));
    res.end();
    return;
  }

  if (cfg.apiKey) {
    const auth = String(req.headers.authorization || '');
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : String(req.headers['x-api-key'] || '');
    if (!keyMatches(key, cfg.apiKey)) return sendError(res, 401, 'Invalid API key', 'authentication_error');
  }

  if (req.method === 'GET') {
    if (path === '/ui' || path === '/ui/' || path === '/dashboard') {
      return sendHtml(res, 200, dashboardHtml(VERSION, MODELS.map((m) => m.id)));
    }
    if (path === '/health') {
      return sendJson(res, 200, { ok: true, service: 'Thaum', version: VERSION, uptime: process.uptime(), models: MODELS.map((m) => m.id) });
    }
    if (path === '/healthz' || path === '/readyz') {
      return sendJson(res, 200, { ok: true, status: 'ready', service: 'Thaum', version: VERSION });
    }
    if (path === '/v1/models' || path === '/models') return sendJson(res, 200, modelsResponse());
    const modelHit = /^\/(?:v1\/)?models\/(.+)$/.exec(path);
    if (modelHit) {
      let id: string;
      try {
        id = decodeURIComponent(modelHit[1]);
      } catch {
        return sendError(res, 404, 'Unknown model', 'not_found_error', 'model');
      }
      const found = MODELS.find((m) => m.id === id);
      if (!found) return sendError(res, 404, `Unknown model ${id}`, 'not_found_error', 'model');
      return sendJson(res, 200, modelObject(found.id, found.name));
    }
    if (path === '/state' || path === '/v1/state') {
      const session = url.searchParams.get('session') || url.searchParams.get('session_id')
        || sessionKey({ headers: req.headers });
      return sendJson(res, 200, buildStateSnapshot({ ...cfg, sessionId: session }), { 'X-Request-Id': requestId });
    }
    if (path === '/changes' || path === '/v1/changes') {
      return sendJson(res, 200, {
        ...workingChangesJson(rootOf(cfg)),
        cache: codeIndexCacheStats(),
      }, { 'X-Request-Id': requestId });
    }
    if (path === '/stats' || path === '/v1/stats') {
      return sendJson(res, 200, {
        ...stats,
        cache: codeIndexCacheStats(),
        answerCache: codeAnswerCacheStats(),
        metrics: metricsSummary(rootOf(cfg), cfg),
        live: metricsSnapshot(),
      });
    }
    if (path === '/metrics') {
      if (!canWrite(res)) return;
      const body = `${metricsText(stats)}\n${prometheus(metricsSnapshot())}\n`;
      res.writeHead(200, safeHeaders({ ...CORS, 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }));
      res.end(body);
      return;
    }
    if (path === '/' || path === '/v1') {
      return sendJson(res, 200, {
        service: 'Thaum',
        version: VERSION,
        description: 'Deterministic diff -> harness tool_calls proxy. No model inference.',
        ui: '/ui',
        state: '/state',
        endpoints: [
          'POST /v1/chat/completions', 'POST /v1/responses', 'POST /v1/messages',
          'POST /parse', 'POST /semantic', 'POST /ask', 'POST /reverse', 'POST /review', 'POST /review-changes', 'POST /undo', 'POST /feedback',
          'GET /v1/models', 'GET /v1/models/{id}', 'GET /health', 'GET /healthz',
          'GET /readyz', 'GET /stats', 'GET /state', 'GET /changes', 'GET /ui', 'GET /metrics',
        ],
        models: MODELS.map((m) => m.id),
      });
    }
    return sendError(res, 404, `Unknown route ${path}`, 'not_found_error');
  }

  if (req.method !== 'POST') return sendError(res, 405, `Method ${req.method} not allowed`, 'invalid_request_error');

  if (!isJsonRequest(req)) {
    req.resume();
    return sendError(res, 415, 'Content-Type must be application/json', 'invalid_request_error');
  }

  const reqCfg = mergeRequestConfig(cfg, req.headers);
  // Header-only resolution first; a body field or `model#variant` refines it
  // once the body is parsed (see applyRequestMeta below).
  reqCfg.variant = variantOf({ headers: req.headers, configured: cfg.variant });
  reqCfg.sessionId = sessionKey({ headers: req.headers });
  const applyRequestMeta = (body: Record<string, any>) => {
    reqCfg.variant = variantOf({ headers: req.headers, body, model: body?.model, configured: cfg.variant });
    reqCfg.sessionId = sessionKey({ headers: req.headers, body });
    return reqCfg;
  };

  /* --------------------------- debug / utility --------------------------- */
  if (path === '/parse' || path === '/v1/parse') {
    const body = await readJsonBody(req, cfg.maxBody);
    const norm = normalizeText(body.text || '', reqCfg);
    const parsed = parseAny(norm, { ...reqCfg, explain: body.explain === true });
    const tools = Array.isArray(body.tools) && body.tools.length ? body.tools : SAMPLE_TOOLS;
    const plan = planCalls(parsed.ops, tools, { ...reqCfg, prefer: reqCfg.prefer });
    const headers = {
      'X-Symbolic-Ops': String(parsed.ops.length),
      'X-Symbolic-Format': String(parsed.format || 'unknown'),
      'X-Symbolic-Strategy': String(plan.strategy || '-'),
      'X-Symbolic-Warnings': String(parsed.warnings.length + plan.notes.length),
      'X-Request-Id': requestId,
      'X-Symbolic-Duration-Ms': String(Date.now() - started),
    };
    return sendJson(res, 200, {
      normalized: norm.text,
      format: parsed.format,
      ops: parsed.ops,
      receipts: parsed.ops.flatMap((op) => (op.kind === 'update' ? op.hunks || [] : [])
        .filter((h) => h.receipt)
        .map((h) => ({ path: op.path, ...h.receipt }))),
      strategy: plan.strategy,
      toolCalls: plan.calls,
      warnings: [...parsed.warnings, ...plan.notes],
      ...(body.explain === true ? { decisions: parsed.decisions, stats: parsed.stats } : {}),
    }, headers);
  }

  if (path === '/review-changes' || path === '/v1/review-changes') {
    const body = await readJsonBody(req, cfg.maxBody);
    applyRequestMeta(body);
    const reviewed = reviewWorkingChangesJson(rootOf(reqCfg), reqCfg, body.text ?? body.question ?? undefined);
    return sendJson(res, 200, reviewed, { 'X-Request-Id': requestId });
  }

  if (path === '/state' || path === '/v1/state') {
    const body = await readJsonBody(req, cfg.maxBody);
    const session = String(body.session_id ?? body.sessionId ?? body.session ?? reqCfg.sessionId ?? 'default');
    return sendJson(res, 200, buildStateSnapshot({ ...reqCfg, sessionId: session }), { 'X-Request-Id': requestId });
  }

  if (path === '/semantic' || path === '/v1/semantic') {
    const body = await readJsonBody(req, cfg.maxBody);
    const session = String(body.session_id ?? body.sessionId ?? reqCfg.sessionId ?? 'default');
    reqCfg.sessionId = session;
    const text = typeof body.text === 'string' ? body.text : '';
    const frame = parseSemantic(text, reqCfg, discourseContext(session));
    return sendJson(res, 200, {
      frame,
      dialogue: dialogueState(session),
    });
  }

  if (path === '/ask' || path === '/v1/ask' || path === '/code-fact' || path === '/v1/code-fact') {
    const body = await readJsonBody(req, cfg.maxBody);
    applyRequestMeta(body);
    const question = String(body.question ?? body.query ?? body.text ?? '').trim();
    if (!question) return sendError(res, 400, 'question is required', 'invalid_request_error', 'question');
    const baseRoot = rootOf(reqCfg);
    let askRoot = baseRoot;
    if (body.root != null && body.root !== '') {
      const requested = resolve(baseRoot, String(body.root));
      const rel = relative(baseRoot, requested);
      askRoot = rel.startsWith('..') || isAbsolute(rel) ? baseRoot : requested;
    }
    const answer = answerCodeQuestion(question, {
      ...reqCfg,
      root: askRoot,
      ...(body.file != null && body.file !== '' ? { file: String(body.file) } : {}),
      ...(body.line != null ? { line: Number(body.line) } : {}),
      ...(body.column != null ? { column: Number(body.column) } : {}),
      ...(body.symbol != null && body.symbol !== '' ? { symbol: String(body.symbol) } : {}),
    });
    if (!answer) {
      return sendError(res, 400, 'not a recognized codebase fact question (try: where is <symbol> defined? · what is the value of <CONST>? · who calls <fn>?)', 'invalid_request_error', 'question');
    }
    return sendJson(res, 200, { object: 'code.fact', ...codeAnswerJson(answer) }, { 'X-Request-Id': requestId });
  }

  if (path === '/feedback' || path === '/v1/feedback') {
    const body = await readJsonBody(req, cfg.maxBody);
    const value = String(body?.ok ?? req.headers['x-symbolic-feedback'] ?? '').toLowerCase();
    if (value !== 'ok' && value !== 'bad') {
      return sendError(res, 400, "feedback must be 'ok' or 'bad'", 'invalid_request_error', 'ok');
    }
    recordFeedback(
      value,
      body.warnings !== undefined && Number.isFinite(Number(body.warnings)) ? Number(body.warnings) : runtime.lastWarnings,
      rootOf(cfg),
      cfg,
    );
    return sendJson(res, 200, { recorded: value }, { 'X-Request-Id': requestId });
  }

  if (path === '/undo' || path === '/v1/undo') {
    await readJsonBody(req, cfg.maxBody);
    const last = lastConfirmed();
    if (!last) {
      return sendJson(res, 200, { ops: [], patch: '', warnings: ['no confirmed patch in this process to undo'] }, { 'X-Request-Id': requestId });
    }
    const reversed = reverseOps(undoTargets(last).ops);
    const patch = reversed.ops.length ? canonicalPatch(reversed.ops, []) : '';
    return sendJson(res, 200, { ops: reversed.ops, patch, warnings: reversed.warnings }, { 'X-Request-Id': requestId });
  }

  if (path === '/reverse' || path === '/v1/reverse') {
    const body = await readJsonBody(req, cfg.maxBody);
    if (body.ops !== undefined && !Array.isArray(body.ops)) {
      return sendError(res, 400, 'ops must be an array', 'invalid_request_error');
    }
    const parsed: { ops: Op[]; warnings: string[]; [k: string]: any } = body.ops
      ? { ops: body.ops, warnings: [] }
      : parseAny(normalizeText(body.text || '', reqCfg), reqCfg);
    const reversed = reverseOps(parsed.ops);
    const patch = reversed.ops.length ? canonicalPatch(reversed.ops, []) : '';
    return sendJson(res, 200, {
      ops: reversed.ops,
      patch,
      warnings: [...(parsed.warnings || []), ...reversed.warnings],
    }, { 'X-Request-Id': requestId });
  }

  if (path === '/review' || path === '/v1/review') {
    const body = await readJsonBody(req, cfg.maxBody);
    if (body.ops !== undefined && !Array.isArray(body.ops)) {
      return sendError(res, 400, 'ops must be an array', 'invalid_request_error');
    }
    const parsed = body.ops ? { ops: body.ops } : parseAny(normalizeText(body.text || '', reqCfg), reqCfg);
    const report = reviewOps(parsed.ops, reqCfg);
    return sendJson(res, 200, { report, text: reviewText(report) }, { 'X-Request-Id': requestId });
  }

  /* ------------------------- context accounting -------------------------- */
  // "How full is this conversation?" answered without a model call: count the
  // transcript with the same tokenizer the responses use, against the same
  // budget GET /v1/models advertises.
  if (path === '/context' || path === '/v1/context') {
    const body = await readJsonBody(req, cfg.maxBody);
    applyRequestMeta(body);
    const transcript = typeof body.text === 'string'
      ? body.text
      : (body.messages || body.input || '');
    const used = body.tokens !== undefined
      ? Number(body.tokens)
      : typeof body.text === 'string'
        ? countTokens(transcript)
        : Array.isArray(transcript)
          ? countMessageTokens(transcript)
          : countTokens(JSON.stringify(transcript));
    // A number the caller supplies is the provider's own count. Otherwise we
    // counted with cl100k_base, which is exact for OpenAI-family tokenizers and
    // an estimate for any other provider — so it is reported as an estimate
    // rather than dressed up as a measurement.
    const contextOpts = {
      ...reqCfg,
      contextAccuracy: body.tokens !== undefined ? 'exact' : 'estimated',
      ...(body.advertisedContext !== undefined
        ? { advertisedContext: Number(body.advertisedContext) }
        : {}),
    };
    const info = contextOf(Number.isFinite(used) ? used : 0, contextOpts, String(body.model || cfg.modelId));
    return sendJson(res, 200, {
      object: 'context',
      ...info,
      budget: contextBudget(contextOpts),
      message: describeContext(info),
      provenance: describeBudget(info),
      memory: cfg.memory === false ? 'off' : describeMemory(reqCfg.sessionId || 'default'),
      window: contextWindow(contextOpts),
      maxOutput: maxOutput(contextOpts),
    });
  }

  /* ------------------------------ chat shape ----------------------------- */
  if (path === '/v1/chat/completions' || path === '/chat/completions') {
    const body = await readJsonBody(req, cfg.maxBody);
    applyRequestMeta(body);
    const result = withThinking(decide(body, reqCfg), reqCfg);
    const ms = Date.now() - started;
    record(stats, { result, format: result.meta.format || 'unknown', route: path, ms });
    persistStats(cfg, stats);
    runtime.lastWarnings = result.meta.warnings?.length || 0;
    recordOutcome(result, { dialect: 'chat', ms, root: rootOf(cfg), cfg });
    maybeCompactMemory(reqCfg, stats);
    observeFeedback(req, cfg, runtime.lastWarnings);
    const headers = symbolicHeaders(result, requestId, ms);
    logLine(cfg, {
      route: path,
      format: result.meta.format,
      ops: result.meta.ops || 0,
      calls: result.toolCalls.length,
      inTokens: result.meta.inTokens,
      outTokens: result.meta.outTokens,
      ms,
      warningCount: result.meta.warnings?.length || 0,
      warnings: result.meta.warnings,
    });
    if (body.stream) return streamCompletion(res, body, result, cfg, headers);
    return sendJson(res, 200, completionObject(body, result, cfg), headers);
  }

  /* --------------------------- OpenAI Responses -------------------------- */
  if (path === '/v1/responses' || path === '/responses') {
    const body = await readJsonBody(req, cfg.maxBody);
    const chat = responsesToChat(body);
    if (body.previous_response_id) {
      const prior = recallSession(body.previous_response_id);
      if (prior) chat.messages = [...prior, ...chat.messages];
    }
    applyRequestMeta(body);
    const result = withThinking(decide(chat, reqCfg), reqCfg);
    const ms = Date.now() - started;
    record(stats, { result, format: result.meta.format || 'unknown', route: path, ms });
    persistStats(cfg, stats);
    runtime.lastWarnings = result.meta.warnings?.length || 0;
    recordOutcome(result, { dialect: 'responses', ms, root: rootOf(cfg), cfg });
    observeFeedback(req, cfg, runtime.lastWarnings);
    const headers = symbolicHeaders(result, requestId, ms);
    const response = chatToResponses(result, body, cfg);
    if (body.store !== false) {
      const assistant: Record<string, any> = result.mode === 'tools'
        ? {
          role: 'assistant',
          content: null,
          tool_calls: result.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          })),
        }
        : { role: 'assistant', content: result.text };
      rememberSession(response.id, [...chat.messages, assistant]);
    }
    if (body.stream) return sendSse(res, headers, responsesSseFrames(response));
    return sendJson(res, 200, response, headers);
  }

  /* -------------------------- Anthropic Messages ------------------------- */
  if (path === '/v1/messages' || path === '/messages') {
    const body = await readJsonBody(req, cfg.maxBody);
    const chat = anthropicToChat(body);
    applyRequestMeta(body);
    const result = withThinking(decide(chat, reqCfg), reqCfg);
    const ms = Date.now() - started;
    record(stats, { result, format: result.meta.format || 'unknown', route: path, ms });
    persistStats(cfg, stats);
    runtime.lastWarnings = result.meta.warnings?.length || 0;
    recordOutcome(result, { dialect: 'anthropic', ms, root: rootOf(cfg), cfg });
    observeFeedback(req, cfg, runtime.lastWarnings);
    const headers = symbolicHeaders(result, requestId, ms);
    const message = chatToAnthropic(result, body, cfg);
    if (body.stream) return sendSse(res, headers, anthropicSseFrames(message));
    return sendJson(res, 200, message, headers);
  }

  return sendError(res, 404, `Unknown route ${path}`, 'not_found_error');
}

export function createAppServer(overrides: Opts = {}) {
  const cfg: Opts = { ...config, ...overrides };
  // Header-less, environment-less local requests fall back to the directory the
  // server was started from (or an explicit override), never to a random root.
  cfg.serverRoot = String(overrides.serverRoot ?? process.cwd());
  const runtime: ServerRuntime = { stats: loadStats(cfg.statsFile), lastWarnings: 0 };
  const server = http.createServer(async (req, res) => {
    // A client that disconnects mid-response emits ECONNRESET/EPIPE on the
    // socket; swallow it so one aborted stream cannot take the process down.
    res.on('error', () => {});
    req.on('error', () => {});
    try {
      await handle(req, res, cfg, runtime);
    } catch (err) {
      const e = err as { status?: number; message?: string };
      if (!res.headersSent && canWrite(res)) {
        const status = Number(e.status) || 500;
        const message = status >= 500 ? serverErrorReply(err, cfg) : (e.message || 'invalid request');
        sendError(res, status, message, status >= 500 ? 'server_error' : 'invalid_request_error');
      } else if (canWrite(res)) {
        try { res.end(); } catch { /* socket already gone */ }
      }
      if (cfg.log) console.error(`[symbolic] error: ${e.message}`);
    }
  });
  // Bounded timeouts: a stuck client or a half-sent request must not pin a
  // socket forever, while normal tool-call turns still have plenty of room.
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5_000;
  // Malformed HTTP (bad request line, oversized headers) gets a clean 400 and
  // the connection closes instead of leaking a socket.
  server.on('clientError', (_err, socket) => {
    if ((socket as any).writable && !(socket as any).destroyed) {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 11\r\n\r\nBad Request');
      } catch { /* already closed */ }
    }
  });
  const rootAbs = rootOf(cfg);
  server.on('close', () => flushMetrics(rootAbs, cfg));
  (server as any).symbolicStats = runtime.stats;
  (server as any).symbolicConfig = cfg;
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const server = createAppServer();
  void (async (): Promise<void> => {
    // The ambient config port (SYMBOLIC_PORT / thaum.json) is a preference, so a
    // collision walks the candidate list: 44088, 8787, then a random private
    // port. Only an explicit env `SYMBOLIC_PORT` is a promise — a single-entry
    // candidate list that hard-fails on EADDRINUSE.
    const candidates = process.env.SYMBOLIC_PORT
      ? [config.port]
      : [44088, 8787, null];
    const bound = await pickFreePort(candidates, String(config.host));
    if (bound == null) {
      console.error(`[symbolic] no candidate port is free under ${config.host}; set SYMBOLIC_PORT`);
      process.exit(1);
      return;
    }
    server.listen(bound, String(config.host), () => {
      console.log(`[symbolic] Thaum ${VERSION} listening on http://${config.host}:${bound}/v1 (model: ${config.modelId})`);
    });
  })();
  const shutdown = (): void => { server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
