// MCP stdio server: exposes the deterministic core as MCP tools so Thaum can be
// used from Claude Desktop, opencode, or any other MCP client.
//
// Newline-delimited JSON-RPC 2.0 on stdin/stdout. Nothing is logged on stdout
// except protocol frames; diagnostics go to stderr. The process exits when
// stdin closes, so `npx thaum-mcp` does not hang in a pipeline.

import { pathToFileURL } from 'node:url';
import { resolve, relative, isAbsolute } from 'node:path';
import { normalizeText } from './normalize.js';
import { parseAny } from './diff-parser.js';
import { planCalls, canonicalPatch, DEFAULT_TOOLS } from './tool-adapter.js';
import { reviewOps, reviewText } from './review.js';
import { auditOps } from './safety.js';
import { verifyOps, candidateTexts } from './anchors.js';
import { reverseOps } from './reverse.js';

import { applyOpsToDisk } from './apply.js';
import {
  resolveUnresolved, applySelections, selectFromPicks, describeQuestions, unresolvedOps,
} from './resolve.js';
import { lastConfirmed, undoTargets } from './history.js';
import { config } from './config.js';
import { packageVersion } from './paths.js';
import { answerCodeQuestion, codeAnswerJson } from './code-intel.js';

export const VERSION = packageVersion();

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'apply_diff',
    description: 'Parse a pasted diff (unified/git, *** Begin Patch, SEARCH/REPLACE) and return the harness tool calls that apply it. Set write=true to apply it under root (reviewed first, dryRun supported).',
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'the diff to apply' },
        path: { type: 'string', description: 'fallback path when the diff has no filename' },
        prefer: { type: 'string', enum: ['auto', 'patch', 'edit', 'bash'], description: 'tool-call rendering strategy' },
        write: { type: 'boolean', description: 'apply the changes to disk under root (default false)' },
        dryRun: { type: 'boolean', description: 'with write=true, validate without touching files' },
        force: { type: 'boolean', description: 'with write=true, allow overwriting existing files' },
        root: { type: 'string', description: 'repository root for write=true' },
        pick: {
          type: 'array',
          items: { type: 'string' },
          description: 'answer the "which file/occurrence?" question: a path, "path:line" or "all"',
        },
        resolve: {
          type: 'boolean',
          description: 'locate a diff pasted without paths by its content (default true)',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'normalize_diff',
    description: 'Strip chat/email artifacts (fences, quote gutters, line numbers, indentation) and return the normalized diff.',
    annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'review_diff',
    description: 'Deterministically lint a diff: context-free hunks, oversized oldString, whitespace-only changes, overlaps, unbalanced brackets/quotes.',
    annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'verify_diff',
    description: 'Check a diff against file contents supplied by the client (read-backs): newString present exactly once, oldString gone.',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          },
        },
      },
      required: ['text', 'files'],
    },
  },
  {
    name: 'undo',
    description: 'Return the inverse of the last confirmed patch (and optionally apply it under root).',
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: 'write the inverse to disk under root' },
        root: { type: 'string' },
      },
    },
  },
  {
    name: 'explain',
    description: 'Show every normalization decision and per-hunk parse trace for a diff.',
    annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'ask_codebase',
    description: 'Answer an objectively verifiable codebase fact question from the symbolic index (definitions, constant values, types, references, callers/callees, call graph reachability, call resolution, duplicate declarations, imports/exports, data flow, change impact, static test mapping, dead-code candidates) with natural-language explanation and source evidence.',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'the codebase question, e.g. "Where is function parseIntent defined?" or "What is the value of constant TIMEOUT?"' },
        root: { type: 'string', description: 'project root to index (contained within the configured root)' },
        file: { type: 'string', description: 'optional file context, or file:line for call/enclosing questions' },
        line: { type: 'number', description: 'optional line context' },
        column: { type: 'number', description: 'optional column context' },
        symbol: { type: 'string', description: 'optional symbol context' },
      },
      required: ['question'],
    },
  },
];

function textContent(text: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: String(text ?? '') }] };
}

function structured(value: unknown): { content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown } {
  return { ...textContent(JSON.stringify(value, null, 2)), structuredContent: value };
}

/** A tool argument may choose a root inside the configured root, never widen it. */
function containedRoot(requested: unknown): string {
  const base = resolve(config.root || process.cwd());
  if (requested == null || requested === '') return base;
  const abs = resolve(base, String(requested));
  const rel = relative(base, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) return base;
  return abs;
}

function callTool(name: string, args: Record<string, any> = {}) {
  if (name === 'ask_codebase' || name === 'code_fact') {
    const root = containedRoot(args.root);
    const question = String(args.question ?? args.query ?? '').trim();
    if (!question) {
      return { isError: true, content: [{ type: 'text', text: 'question is required' }] };
    }
    const answer = answerCodeQuestion(question, {
      ...config,
      root,
      ...(args.file != null && args.file !== '' ? { file: String(args.file) } : {}),
      ...(args.line != null ? { line: Number(args.line) } : {}),
      ...(args.column != null ? { column: Number(args.column) } : {}),
      ...(args.symbol != null && args.symbol !== '' ? { symbol: String(args.symbol) } : {}),
    });
    if (!answer) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'not a recognized codebase fact question (try: where is <symbol> defined? · what is the value of <CONST>? · who calls <fn>? · what does <file> export?)' }],
      };
    }
    return {
      content: [{ type: 'text', text: answer.text }],
      structuredContent: codeAnswerJson(answer),
    };
  }
  if (name === 'normalize_diff') {
    const norm = normalizeText(args.text || '', config);
    return textContent(norm.text);
  }

  if (name === 'review_diff') {
    const parsed = parseAny(normalizeText(args.text || '', config), config);
    const report = reviewOps(parsed.ops, config);
    return structured({ text: reviewText(report), report });
  }

  if (name === 'verify_diff') {
    const parsed = parseAny(normalizeText(args.text || '', config), config);
    const fileTexts = new Map();
    for (const f of Array.isArray(args.files) ? args.files : []) {
      if (!f || !f.path) continue;
      const key = String(f.path).replace(/\\/g, '/');
      fileTexts.set(key, candidateTexts(f.content || ''));
    }
    const result = verifyOps(parsed.ops, fileTexts, { fuzzy: config.fuzzyReanchor });
    return structured({ ...result, ok: result.problems.length === 0 });
  }

  if (name === 'undo') {
    const last = lastConfirmed();
    if (!last) return textContent('No confirmed patch in this process to undo.');
    const reversed = reverseOps(undoTargets(last).ops);
    if (!reversed.ops.length) return textContent(`The last patch cannot be reversed from its diff alone.\n${reversed.warnings.join('\n')}`);
    const payload: Record<string, any> = {
      ops: reversed.ops,
      patch: canonicalPatch(reversed.ops, []),
      warnings: reversed.warnings,
    };
    if (args.apply) {
      payload.applied = applyOpsToDisk(reversed.ops, { root: containedRoot(args.root), force: true });
    }
    return structured(payload);
  }

  if (name === 'explain') {
    const norm = normalizeText(args.text || '', config);
    const parsed = parseAny(norm, { ...config, explain: true });
    return structured({
      normalized: norm.text,
      decisions: parsed.decisions,
      stats: parsed.stats,
      warnings: parsed.warnings,
      format: parsed.format,
      ops: parsed.ops.length,
    });
  }

  if (name === 'apply_diff') {
    const parsed = parseAny(
      normalizeText(args.text || '', { ...config, defaultPath: args.path || config.defaultPath }),
      config,
    );
    const root = containedRoot(args.root);
    let ops = parsed.ops;
    const warnings = [...parsed.warnings];
    let questions = [];
    if (args.resolve !== false && unresolvedOps(ops).length) {
      const res = resolveUnresolved(ops, { opts: { ...config, root } });
      warnings.push(...res.warnings);
      for (const miss of res.unresolved) warnings.push(`could not locate the change target: ${miss.reason}`);
      questions = res.questions;
      if (questions.length) {
        const chosen = selectFromPicks(args.pick || [], questions);
        if (!chosen.size) {
          // Not an error: the client has to answer, then call again with `pick`.
          return structured({
            format: parsed.format,
            ops: 0,
            ambiguous: true,
            needsAnswer: true,
            question: describeQuestions(questions),
            candidates: questions.map((q) => ({
              header: q.header,
              question: q.question,
              options: q.options.map((o) => ({ label: o.label, description: o.description })),
            })),
            warnings,
          });
        }
        const selected = applySelections(ops, questions, chosen);
        warnings.push(...selected.warnings);
        ops = selected.ops;
      } else {
        ops = res.ops;
      }
    }
    const plan = planCalls(ops, DEFAULT_TOOLS, { ...config, prefer: args.prefer || config.prefer });
    const payload: Record<string, any> = {
      format: parsed.format,
      ops: ops.length,
      strategy: plan.strategy,
      toolCalls: plan.calls,
      patch: ops.length ? canonicalPatch(ops, []) : '',
      warnings: [...warnings, ...plan.notes],
    };
    if (!ops.length) {
      return { isError: true, ...structured(payload), content: [{ type: 'text', text: 'no actionable operations found' }] };
    }
    if (args.write) {
      const report = reviewOps(ops, config);
      const audit = auditOps(ops, config);
      payload.review = report;
      if (audit.warnings.length) payload.audit = audit;
      if (!report.ok && args.force !== true) {
        return {
          isError: true,
          ...structured(payload),
          content: [{ type: 'text', text: `refusing to write: ${reviewText(report)}` }],
        };
      }
      if (audit.blocking.length && args.force !== true) {
        return {
          isError: true,
          ...structured(payload),
          content: [{ type: 'text', text: `refusing to write: ${audit.blocking.join('; ')}` }],
        };
      }
      payload.applied = applyOpsToDisk(ops, {
        root,
        dryRun: args.dryRun === true,
        force: args.force === true,
        expectHashes: args.expectHashes,
        actor: args.actor == null ? 'mcp' : String(args.actor),
        request: args.request == null ? null : String(args.request),
      });
      if (payload.applied.errors?.length) {
        return {
          isError: true,
          ...structured(payload),
          content: [{ type: 'text', text: `apply failed: ${payload.applied.errors.join('; ')}` }],
        };
      }
    }
    return structured(payload);
  }

  throw new Error(`unknown tool: ${name}`);
}

function handleMessage(msg: Record<string, any>): Record<string, any> | null {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  if (!method) {
    if (id !== undefined) {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid request: missing method' } };
    }
    return null;
  }
  if (method.startsWith('notifications/')) return null;

  if (method === 'initialize') {
    const asked = String(params?.protocolVersion || '');
    const supported = ['2025-06-18', '2025-03-26', '2024-11-05'];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: supported.includes(asked) ? asked : '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'thaum', version: VERSION },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      return { jsonrpc: '2.0', id, result: callTool(params?.name, params?.arguments || {}) };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: (err as Error).message }] } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
}

export function startMcpServer(input = process.stdin, output = process.stdout) {
  let buffer = '';
  const MAX_BUFFER = 8 * 1024 * 1024;
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_BUFFER) {
      buffer = '';
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'message too large' } })}\n`);
      return;
    }
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
        continue;
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      for (const m of messages) {
        const reply = handleMessage(m);
        if (reply) output.write(`${JSON.stringify(reply)}\n`);
      }
    }
  });
  // Closing stdin ends the session; flush the output before leaving the loop.
  input.on('end', () => {
    const w = output as any;
    if (typeof w.write === 'function') w.write('', () => process.exit(0));
    else process.exit(0);
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) startMcpServer();
