// Decides what an "LLM" would do for this turn: either emit tool_calls, or a
// short terminal text reply. Keeps the agentic loop finite.

import { normalizeText, isDiffLike } from './normalize.js';
import { parseAny, sanitizeOps } from './diff-parser.js';
import { parseIntent } from './intents.js';
import { planCalls, buildReadCalls, buildDirectToolCall, canonicalPatch } from './tool-adapter.js';

const approxTokens = (s) => Math.ceil(String(s ?? '').length / 4);

function textOf(m) {
  const c = m && m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : String(p?.text ?? p?.content ?? ''))).filter(Boolean).join('\n');
  }
  if (c && typeof c === 'object') return String(c.text ?? c.content ?? '');
  return '';
}

function toolName(tc) {
  return String(tc?.function?.name ?? tc?.name ?? '');
}

function toolArgs(tc) {
  try {
    return JSON.parse(tc?.function?.arguments ?? tc?.arguments ?? '{}') || {};
  } catch {
    return {};
  }
}

function analyzeHistory(messages) {
  let lastUserIdx = -1;
  messages.forEach((m, i) => { if (m?.role === 'user') lastUserIdx = i; });

  const readPaths = new Set();
  const preflightIds = [];
  let preflightAssistantIdx = -1;
  let symbolicEditsAfterPreflight = false;
  let editsAfterUser = false;
  let toolResults = false;
  let errored = false;
  let lastToolCallCount = 0;

  messages.forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    const content = textOf(m);
    if (m.role === 'tool') {
      toolResults = true;
      if (/\b(?:error|failed|not found|no such file|does not exist|invalid)\b/i.test(content)) errored = true;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      lastToolCallCount = m.tool_calls.length;
      const nonRead = m.tool_calls.some((tc) => !/read|view|cat/i.test(toolName(tc)));
      if (i > lastUserIdx && nonRead) editsAfterUser = true;
      if (preflightAssistantIdx >= 0 && i > preflightAssistantIdx && nonRead) symbolicEditsAfterPreflight = true;
      for (const tc of m.tool_calls) {
        const id = String(tc?.id ?? '');
        const name = toolName(tc);
        const args = toolArgs(tc);
        const p = args.path ?? args.filePath ?? args.file_path ?? args.file;
        if (/read|view|cat/i.test(name) && p) {
          readPaths.add(String(p).replace(/\\/g, '/'));
          if (id.startsWith('sym_read_')) {
            preflightIds.push(id);
            preflightAssistantIdx = i;
          }
        }
      }
    }
  });

  const preflightResults = preflightIds.length > 0 && preflightIds.every(
    (id) => messages.some((m) => m?.role === 'tool' && m?.tool_call_id === id),
  );
  const preflightPending = !!(preflightIds.length && preflightResults && !symbolicEditsAfterPreflight);

  return { lastUserIdx, readPaths, preflightPending, editsAfterUser, toolResults, errored, lastToolCallCount };
}

function pickPayload(messages, hist) {
  const lastUserIdx = hist.lastUserIdx;
  const lastUserText = lastUserIdx >= 0
    ? textOf(messages[lastUserIdx])
    : (messages.length ? textOf(messages[messages.length - 1]) : '');

  const toolAfterUser = messages.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool');
  const trimmed = lastUserText.trim();
  const wantsToolPayload = /^(?:apply|use|run|execute|patch|read)\b/i.test(trimmed)
    && /\b(?:above|this|it|patch|diff|output|result|file|content)\b/i.test(trimmed)
    && !isDiffLike(normalizeText(lastUserText));

  if (wantsToolPayload && toolAfterUser.length) {
    for (let i = toolAfterUser.length - 1; i >= 0; i--) {
      const raw = textOf(toolAfterUser[i]);
      if (isDiffLike(normalizeText(raw))) return { payload: raw, source: 'tool' };
    }
  }
  return { payload: lastUserText, source: 'user' };
}

function shortEcho(text) {
  const first = String(text).split('\n').find((l) => l.trim()) || 'Symbolic';
  return first.replace(/^(?:please\s+)/i, '').trim().slice(0, 80);
}

function terminalText(hist) {
  if (hist.errored) return 'A tool reported an error. Send a corrected diff.';
  return `Applied ${Math.max(1, hist.lastToolCallCount)} change(s).`;
}

function textResult(text, meta, inTokens) {
  return { mode: 'text', text, toolCalls: [], meta: { ...meta, inTokens, outTokens: approxTokens(text) } };
}

function toolsResult(calls, meta, inTokens) {
  return {
    mode: 'tools',
    text: '',
    toolCalls: calls,
    meta: { ...meta, inTokens, outTokens: approxTokens(JSON.stringify(calls)) },
  };
}

/**
 * @param {object} body OpenAI chat-completions request
 * @param {object} opts runtime config
 */
export function decide(body, opts = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const model = String(body.model || opts.modelId || 'symbolic-edit');

  const hist = analyzeHistory(messages);
  const { payload, source } = pickPayload(messages, hist);
  const norm = normalizeText(payload, opts);
  const warnings = [];
  const inTokens = approxTokens(JSON.stringify(messages));
  const meta = { model, source, format: 'unknown', ops: 0, warnings, inTokens };

  // Once the harness has returned tool results, stop the loop. Exceptions:
  // a pending preflight read, or a diff that just arrived inside a tool result.
  const waitingForToolPayload = source === 'tool' && !hist.editsAfterUser;
  const lastMsg = messages[messages.length - 1];
  const awaitingToolResults = !!lastMsg
    && lastMsg.role === 'assistant'
    && Array.isArray(lastMsg.tool_calls)
    && lastMsg.tool_calls.length > 0
    && hist.lastUserIdx < messages.length - 1;
  if ((hist.toolResults || awaitingToolResults) && !hist.preflightPending && !waitingForToolPayload) {
    return textResult(terminalText(hist), { ...meta, format: 'terminal' }, inTokens);
  }

  // No tools (title/summary calls, tool_choice:none, echo model): never emit
  // tool_calls. For diff payloads, return the canonical patch as plain text.
  if (body.tool_choice === 'none' || model.includes('echo') || tools.length === 0) {
    const parsed = parseAny(norm, opts);
    warnings.push(...parsed.warnings);
    let text;
    if (parsed.ops.length) {
      text = canonicalPatch(parsed.ops, warnings);
    } else if (model.includes('echo')) {
      text = shortEcho(norm.text);
    } else {
      // Reuse deterministic short replies, but keep title/summary calls terse.
      const ir = parseIntent(norm);
      text = ir.intent === 'unknown' ? shortEcho(norm.text) : ir.reply;
      meta.format = `nl:${ir.intent}`;
    }
    return textResult(text, { ...meta, ops: parsed.ops.length }, inTokens);
  }

  const parsed = parseAny(norm, opts);
  warnings.push(...parsed.warnings);
  let ops = parsed.ops;
  let intentResult = null;
  if (!ops.length) {
    intentResult = parseIntent(norm);
    ops = sanitizeOps(intentResult.ops || [], warnings);
  }
  meta.format = parsed.ops.length ? parsed.format : (intentResult ? `nl:${intentResult.intent}` : 'unknown');
  meta.ops = ops.length;

  if (!ops.length && !intentResult?.directTool) {
    return textResult(intentResult?.reply || 'No actionable diff found.', meta, inTokens);
  }

  // Optional two-turn preflight: some opencode builds require a read first.
  if (opts.preflightRead && !hist.preflightPending && ops.length) {
    const targets = [...new Set(ops.map((o) => o.path || o.from).filter(Boolean))];
    const missing = targets.filter((p) => !hist.readPaths.has(p));
    if (missing.length) {
      const readCalls = buildReadCalls(missing, tools, warnings);
      if (readCalls.length) {
        return toolsResult(readCalls, { ...meta, preflight: true, strategy: 'preflight-read' }, inTokens);
      }
    }
  }

  const plan = planCalls(ops, tools, { prefer: opts.prefer });
  warnings.push(...plan.notes);
  let calls = plan.calls;
  if (intentResult?.directTool) {
    const direct = buildDirectToolCall(intentResult.directTool, tools, warnings);
    if (direct) calls = [...calls, direct];
  }
  if (!calls.length) {
    return textResult(
      'Recognized the request but the harness supplied no matching tool. Check that capabilities.tools is true.',
      meta,
      inTokens,
    );
  }
  return toolsResult(calls, { ...meta, strategy: plan.strategy }, inTokens);
}
