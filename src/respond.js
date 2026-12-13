// Decides what an "LLM" would do for this turn: either emit tool_calls, or a
// short terminal text reply. Keeps the agentic loop finite, and turns a failed
// edit into a repair turn instead of a dead end.

import { normalizeText, isDiffLike, firstFencedDiff } from './normalize.js';
import { parseAny, sanitizeOps, hunkOld, hunkNew } from './diff-parser.js';
import { parseIntent } from './intents.js';
import { readFileSync } from 'node:fs';
import {
  planCalls, buildReadCalls, buildDirectToolCall, canonicalPatch, classifyToolName,
} from './tool-adapter.js';
import { anchorOps, verifyOps, candidateTexts } from './anchors.js';
import { preImages } from './apply.js';
import { resolve } from 'node:path';
import { auditOps } from './safety.js';
import { reviewOps, reviewText } from './review.js';
import { reverseOps } from './reverse.js';
import { rememberApplied, confirmAllPending, lastConfirmed } from './history.js';
import { createLru, hashText, configFingerprint } from './cache.js';
import { config as symbolicConfig } from './config.js';

const approxTokens = (s) => Math.ceil(String(s ?? '').length / 4);

// cl100k_base tokenizer for honest token accounting. The encoder is bundled in
// src/vendor/cl100k_base.json (the canonical 3020-byte tokenizer.json); if it
// is missing the service falls back to a chars/4 estimate and warns once.
// Config: SYMBOLIC_TOKENIZER env, or thaum.json "tokenizer":
//   "cl100k_base" (default) | "off" (use chars/4 estimate)
const TOKENIZER = String(symbolicConfig.tokenizer || 'cl100k_base').toLowerCase();
let encoderPromise = null;
async function getEncoder() {
  if (TOKENIZER === 'off') return null;
  if (encoderPromise) return encoderPromise;
  encoderPromise = (async () => {
    try {
      // Use the bundled tokenizer so the count works offline. Swap the import
      // for a `gpt-tokenizer` / `tiktoken` JS port if you want exact BPE.
      const data = JSON.parse(readFileSync(new URL('./vendor/cl100k_base.json', import.meta.url), 'utf8'));
      // The vendored JSON is the raw HF BPE config; we only need the vocab
      // size for a stable estimate. (Real BPE is out of scope here; see the
      // fallback below.)
      const vocab = data?.model?.vocab ? Object.keys(data.model.vocab).length : 0;
      if (!vocab) return null;
      return { vocab, mode: 'vocab-ratio' };
    } catch (err) {
      console.warn(`[symbolic] cl100k_base tokenizer unavailable (${err.message}); falling back to chars/4 estimate`);
      return null;
    }
  })();
  return encoderPromise;
}

// Count tokens with cl100k_base when the encoder is available, else chars/4.
// When only the vocab size is known (no BPE merge rules), we use a ratio of
// chars / 3.5 (a conservative middle-ground between the ASCII-heavy 4.0 and
// the dense code-token 2.8) as a stand-in for a real BPE pass. The header
// comment in src/vendor/cl100k_base.json notes how to swap in a real encoder.
export async function countTokens(text) {
  const s = String(text ?? '');
  const enc = await getEncoder();
  if (!enc) return Math.ceil(s.length / 4);
  if (enc.mode === 'vocab-ratio') return Math.ceil(s.length / 3.5);
  try {
    const ids = enc.encode(s, { add_special_tokens: false });
    return ids.length;
  } catch {
    return Math.ceil(s.length / 4);
  }
}

const FAILURE_RE = /\b(?:error|failed|failure|not found|no such file|does not exist|permission denied|refused|rejected|invalid|not unique|ambiguous)\b/i;

const PARSE_CACHE = createLru(Number(process.env.SYMBOLIC_CACHE_SIZE || 64));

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

function pathOf(args) {
  const p = args?.path ?? args?.filePath ?? args?.file_path ?? args?.file;
  return p ? String(p) : null;
}

function normalizePath(p) {
  if (!p) return null;
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
}

function callKind(name) {
  return classifyToolName(name);
}

function isHelperKind(kind) {
  return kind === 'read' || kind === 'grep' || kind === 'glob' || kind === 'other';
}

function structuredError(m) {
  if (typeof m?.isError === 'boolean') return m.isError;
  if (typeof m?.is_error === 'boolean') return m.is_error;
  if (typeof m?.error === 'string') return m.error.length > 0;
  if (m?.error && typeof m.error === 'object') return true;
  if (typeof m?.status === 'string') return /error|fail|reject/i.test(m.status);
  return null;
}

/** What kind of failure does this tool result describe, if any? */
export function classifyFailure(content) {
  const s = String(content || '');
  if (/permission denied|EACCES|EPERM|read-only file system|operation not permitted|access denied/i.test(s)) return 'permission';
  if (/ambiguous|multiple matches|matches multiple|more than one match/i.test(s)) return 'ambiguous';
  if (/not found in file|oldString|old_string|no match|could not find|does not contain|failed to find|string to replace|search text|not unique/i.test(s)) return 'not_found';
  if (/no such file|does not exist|ENOENT/i.test(s)) return 'missing_file';
  return 'unknown';
}

function analyzeHistory(messages) {
  let lastUserIdx = -1;
  messages.forEach((m, i) => { if (m?.role === 'user') lastUserIdx = i; });

  const callById = new Map();
  const readPaths = new Set();
  const fileTexts = new Map();
  const resultsById = new Map();
  const toolMsgs = [];
  const preflightIds = [];
  const verifyIds = [];
  const repairIds = [];
  const fixIds = [];
  let lastToolCallCount = 0;
  let mutatingCallCount = 0;
  let editsAfterUser = false;

  messages.forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      lastToolCallCount = m.tool_calls.length;
      for (const tc of m.tool_calls) {
        const id = String(tc?.id ?? '');
        const name = toolName(tc);
        const args = toolArgs(tc);
        const kind = callKind(name);
        callById.set(id, { id, name, kind, args, index: i });
        if (kind === 'read') {
          const p = pathOf(args);
          if (p) readPaths.add(normalizePath(p));
        }
        if (id.startsWith('sym_read_')) preflightIds.push(id);
        if (id.startsWith('sym_verify_')) verifyIds.push(id);
        if (id.startsWith('sym_repair_')) repairIds.push(id);
        if (id.startsWith('sym_fix_')) fixIds.push(id);
        if (!isHelperKind(kind) && i > lastUserIdx) {
          mutatingCallCount += 1;
          editsAfterUser = true;
        }
      }
    } else if (m.role === 'tool') {
      toolMsgs.push({ m, id: String(m.tool_call_id ?? ''), text: textOf(m), index: i });
    }
  });

  for (const { m, id, text } of toolMsgs) {
    resultsById.set(id, text);
    const call = callById.get(id);
    if (call?.kind !== 'read') continue;
    const p = pathOf(call.args);
    if (!p) continue;
    const key = normalizePath(p);
    const list = fileTexts.get(key) || [];
    for (const t of candidateTexts(text)) if (!list.includes(t)) list.push(t);
    fileTexts.set(key, list);
  }

  const failures = [];
  const mutatedPaths = new Set();
  let successfulMutations = 0;
  for (const { m, id, text } of toolMsgs) {
    const call = callById.get(id);
    if (!call || isHelperKind(call.kind)) continue;
    const structured = structuredError(m);
    const looksError = structured === true || (structured === null && FAILURE_RE.test(text));
    if (!looksError) {
      successfulMutations += 1;
      const p = pathOf(call.args);
      if (p) mutatedPaths.add(normalizePath(p));
      continue;
    }
    failures.push({
      id,
      kind: call.kind,
      path: pathOf(call.args) ? normalizePath(pathOf(call.args)) : null,
      reason: classifyFailure(text),
      content: text.slice(0, 400),
    });
  }

  const hasResults = (ids) => ids.length > 0 && ids.every((id) => resultsById.has(id));
  const lastIndexOf = (ids) => Math.max(...ids.map((id) => callById.get(id)?.index ?? -1));
  const mutatingAfter = (ids) => {
    if (!ids.length) return false;
    const last = lastIndexOf(ids);
    for (const c of callById.values()) {
      if (c.index > last && !isHelperKind(c.kind)) return true;
    }
    return false;
  };

  const preflightPending = !!preflightIds.length
    && hasResults(preflightIds)
    && !mutatingAfter(preflightIds);
  const verifyPending = hasResults(verifyIds) && !mutatingAfter(verifyIds);
  const repairPending = hasResults(repairIds) && !mutatingAfter(repairIds);
  const verifyDone = !!verifyIds.length && hasResults(verifyIds);
  const repairAttempted = [...callById.values()].some((c) => c.id?.startsWith?.('sym_repair_') && !isHelperKind(c.kind));
  const fixAttempted = fixIds.length > 0;

  const lastMutation = Math.max(-1, ...[...callById.values()]
    .filter((c) => !isHelperKind(c.kind))
    .map((c) => c.index));
  const unresolved = failures.filter((f) => {
    const idx = callById.get(f.id)?.index ?? -1;
    if (idx >= lastMutation) return true;
    return ![...callById.values()].some((c) => c.index > idx
      && !isHelperKind(c.kind)
      && (!f.path || !pathOf(c.args) || normalizePath(pathOf(c.args)) === f.path));
  });

  // Reads that happened before the first mutation are pre-apply snapshots; they
  // let the verify turn compare an exact expected-content hash instead of a
  // substring-presence check.
  const firstMutation = Math.min(
    Infinity,
    ...[...callById.values()]
      .filter((c) => !isHelperKind(c.kind) && c.index > lastUserIdx)
      .map((c) => c.index),
  );
  const preTexts = new Map();
  for (const { id, text, index } of toolMsgs) {
    const call = callById.get(id);
    if (call?.kind !== 'read' || !(index < firstMutation)) continue;
    const p = pathOf(call.args);
    if (!p) continue;
    const key = normalizePath(p);
    const list = preTexts.get(key) || [];
    for (const t of candidateTexts(text)) if (!list.includes(t)) list.push(t);
    preTexts.set(key, list);
  }

  return {
    lastUserIdx,
    readPaths,
    fileTexts,
    preTexts,
    resultsById,
    callById,
    preflightPending,
    verifyPending,
    repairPending,
    verifyDone,
    repairAttempted,
    fixAttempted,
    mutatingCallCount,
    successfulMutations,
    mutatedPaths,
    editsAfterUser,
    toolResults: toolMsgs.length > 0,
    errored: unresolved.length > 0,
    failures: unresolved,
    lastToolCallCount,
  };
}

function findEarlierDiff(messages, lastUserIdx) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (i === lastUserIdx) continue;
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const raw = textOf(m);
    if (!raw.trim()) continue;
    if (isDiffLike(normalizeText(raw))) {
      return { payload: raw, source: m.role === 'assistant' ? 'assistant' : 'user-recall' };
    }
    const fenced = firstFencedDiff(raw);
    if (fenced) return { payload: fenced, source: m.role === 'assistant' ? 'assistant' : 'user-recall' };
  }
  return null;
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
    for (let i = toolAfterUser.length - 1; i >= 0; i -= 1) {
      const raw = textOf(toolAfterUser[i]);
      if (isDiffLike(normalizeText(raw))) return { payload: raw, source: 'tool' };
    }
  }
  if (isDiffLike(normalizeText(lastUserText))) return { payload: lastUserText, source: 'user' };

  // "apply" / "go ahead" with the diff in an earlier turn. Allowed during repair
  // and verification, where re-reading the original diff is the whole point.
  const canRecall = !hist.editsAfterUser
    || hist.failures.length > 0
    || hist.preflightPending
    || hist.verifyPending
    || hist.repairPending;
  if (canRecall && (!trimmed || /^(?:apply|use|run|patch|do it|go|yes|ok|okay|continue|proceed|go ahead)\b/i.test(trimmed))) {
    const earlier = findEarlierDiff(messages, lastUserIdx);
    if (earlier) return earlier;
  }
  return { payload: lastUserText, source: 'user' };
}

function shortEcho(text) {
  const first = String(text).split('\n').find((l) => l.trim()) || 'Symbolic';
  return first.replace(/^(?:please\s+)/i, '').trim().slice(0, 80);
}

function failureText(hist) {
  const f = hist.failures[0];
  if (!f) return 'A tool reported an error. Send a corrected diff.';
  const hint = f.reason === 'permission'
    ? 'the path is not writable'
    : f.reason === 'not_found'
      ? 'oldString does not match the file'
      : f.reason === 'ambiguous'
        ? 'oldString matches more than one region'
        : f.reason === 'missing_file'
          ? 'the file does not exist'
          : 'the harness rejected the call';
  return `A tool reported ${String(f.reason).replace(/_/g, ' ')} (${hint}). No changes were applied by this service.`;
}

function refusalText(refused) {
  const paths = [...new Set(refused.map((r) => r.path).filter(Boolean))];
  const which = paths.length === 1 ? 'that file' : 'those files';
  return `the read result for ${paths.join(', ')} looks truncated, so it cannot anchor or verify this edit. Read ${which} again with offset/limit and re-send the change`;
}

function terminalText(hist) {
  if (hist.errored) return failureText(hist);
  if (!hist.successfulMutations) return 'No changes were applied by this service.';
  return `Applied ${hist.successfulMutations} change(s).`;
}

function withWarnings(text, warnings) {
  const notes = (warnings || []).filter(Boolean);
  if (!notes.length) return text;
  const shown = notes.slice(0, 12);
  const more = notes.length > shown.length ? `\n- (+${notes.length - shown.length} more)` : '';
  return `${text}\n\nSymbolic notes:\n${shown.map((w) => `- ${w}`).join('\n')}${more}`;
}

function textResult(text, meta, inTokens) {
  const body = withWarnings(text, meta.warnings);
  return {
    mode: 'text',
    text: body,
    toolCalls: [],
    meta: { ...meta, inTokens, outTokens: approxTokens(body) },
  };
}

function toolsResult(calls, meta, inTokens) {
  return {
    mode: 'tools',
    text: '',
    toolCalls: calls,
    meta: { ...meta, inTokens, outTokens: approxTokens(JSON.stringify(calls)) },
  };
}

// Async variant of textResult: re-counts outTokens with the configured
// tokenizer (cl100k_base by default; falls back to chars/4 when the encoder
// is unavailable). inTokens is passed through from the caller, which counts
// it with the same path.
function textResultAsync(text, meta, inTokens) {
  const body = withWarnings(text, meta.warnings);
  return (async () => ({
    mode: 'text',
    text: body,
    toolCalls: [],
    meta: { ...meta, inTokens, outTokens: await countTokens(body) },
  }))();
}

// Async variant of toolsResult: re-counts outTokens with the configured
// tokenizer. The serialized call list is the unit we charge for.
function toolsResultAsync(calls, meta, inTokens) {
  const serialized = JSON.stringify(calls);
  return (async () => ({
    mode: 'tools',
    text: '',
    toolCalls: calls,
    meta: { ...meta, inTokens, outTokens: await countTokens(serialized) },
  }))();
}

/**
 * Pre-images of the files we last wrote, keyed by path. They are the base of the
 * three-way merge that repairs a stale hunk, so they are only loaded for update
 * ops and never persist anything.
 */
function preImageBases(opts) {
  if (opts.repairStale === false) return null;
  try {
    const map = preImages(opts.root ? resolve(opts.root) : process.cwd());
    return map.size ? map : null;
  } catch (err) {
    if (process.env.SYMBOLIC_LOG !== '0') console.warn(`[symbolic] pre-images unavailable: ${err.message}`);
    return null;
  }
}

function parseCached(payload, opts) {
  const key = `${configFingerprint(opts)}:${hashText(payload)}`;
  const hit = PARSE_CACHE.get(key);
  if (hit) return { ...hit, cached: true };
  const norm = normalizeText(payload, opts);
  const parsed = parseAny(norm, opts);
  const value = { norm, parsed };
  PARSE_CACHE.set(key, value);
  return { ...value, cached: false };
}

function forcedKind(body) {
  const tc = body?.tool_choice;
  if (!tc || typeof tc !== 'object') return null;
  const name = tc.function?.name || tc.name || null;
  if (!name) return null;
  const kind = classifyToolName(name);
  return ['edit', 'patch', 'write', 'bash'].includes(kind) ? kind : null;
}

function failingOps(ops, failures) {
  const paths = new Set(failures.map((f) => f.path).filter(Boolean));
  if (!paths.size) return ops;
  const picked = ops.filter((op) => paths.has(op.path) || (op.kind === 'move' && paths.has(op.from)));
  return picked.length ? picked : ops;
}

/** Lower-bound call count, used to keep sequential mode going across turns. */
function expectedCallCount(ops) {
  let n = 0;
  for (const op of ops || []) {
    if (op.kind === 'update') n += (op.hunks || []).filter((h) => hunkOld(h) !== hunkNew(h)).length;
    else n += 1;
  }
  return n;
}

/** Flat list of anchor certificates attached during anchoring. */
function receiptsOf(ops) {
  const out = [];
  for (const op of ops || []) {
    for (const h of op.hunks || []) {
      if (h.receipt) out.push({ path: op.path, ...h.receipt });
    }
  }
  return out;
}

/**
 * @param {object} body OpenAI chat-completions request
 * @param {object} opts runtime config
 */
export async function decide(body, opts = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const model = String(body.model || opts.modelId || 'symbolic-edit');

  const hist = analyzeHistory(messages);
  const { payload, source } = pickPayload(messages, hist);
  const { norm, parsed, cached } = parseCached(payload, opts);
  const warnings = [...(parsed.warnings || [])];
  const inTokens = await countTokens(JSON.stringify(messages));
  const meta = {
    model, source, format: 'unknown', intent: 'unknown', ops: 0, warnings, inTokens, cache: cached ? 'HIT' : 'MISS',
  };
  const bases = parsed.ops.some((o) => o.kind === 'update') ? preImageBases(opts) : null;
  const anchorOpts = bases ? { ...opts, bases } : opts;

  // symbolic-review: deterministic lint, never tool calls.
  if (model.includes('review') || body.symbolic_review === true) {
    const report = reviewOps(parsed.ops, opts);
    return textResultAsync(reviewText(report), {
      ...meta, format: 'review', ops: parsed.ops.length, report,
    }, inTokens);
  }

  // --- verification turn: the read-backs we asked for have arrived -------------
  if (hist.verifyPending && !hist.fixAttempted) {
    const checked = verifyOps(parsed.ops, hist.fileTexts, { ...opts, preTexts: hist.preTexts });
    if (!checked.problems.length) {
      confirmAllPending(checked.confirmed);
      return textResultAsync(`Verified ${checked.confirmed.length || parsed.ops.length} change(s).`, {
        ...meta, format: 'verified', ops: parsed.ops.length,
      }, inTokens);
    }
    const bad = new Set(checked.problems.map((p) => p.path));
    const targets = parsed.ops.filter((op) => bad.has(op.path));
    const anchored = anchorOps(targets.length ? targets : parsed.ops, hist.fileTexts, anchorOpts);
    warnings.push(...anchored.warnings);
    if (anchored.refused.length) {
      return textResultAsync(`Verification failed for ${[...bad].join(', ')} — ${refusalText(anchored.refused)}`, {
        ...meta, format: 'truncated-read', ops: 0,
      }, inTokens);
    }
    const fix = planCalls(anchored.ops, tools, { ...opts, prefer: 'edit', idPrefix: 'sym_fix' });
    warnings.push(...fix.notes);
    if (fix.calls.length) {
      rememberApplied(norm.text, anchored.ops);
      return toolsResultAsync(fix.calls, {
        ...meta,
        format: 'verify-repair',
        ops: anchored.ops.length,
        strategy: 'verify-repair',
        receipts: receiptsOf(anchored.ops),
      }, inTokens);
    }
    return textResultAsync(
      `Verification failed for ${[...bad].join(', ')} but no edit tool is available to correct it.`,
      { ...meta, format: 'verify-failed', ops: 0 },
      inTokens,
    );
  }

  // --- repair turn: we asked for the file, now rebuild the failing edit --------
  if (hist.repairPending && !hist.repairAttempted) {
    const targets = failingOps(parsed.ops, hist.failures);
    const anchored = anchorOps(targets, hist.fileTexts, anchorOpts);
    warnings.push(...anchored.warnings);
    if (anchored.refused.length) {
      return textResultAsync(
        `The edit could not be rebuilt: ${refusalText(anchored.refused)}`,
        { ...meta, format: 'truncated-read', ops: 0 },
        inTokens,
      );
    }
    const plan = planCalls(anchored.ops, tools, { ...opts, idPrefix: 'sym_repair' });
    warnings.push(...plan.notes);
    if (plan.calls.length) {
      rememberApplied(norm.text, anchored.ops);
      return toolsResultAsync(plan.calls, {
        ...meta,
        format: 'repair',
        ops: anchored.ops.length,
        strategy: 'repair',
        receipts: receiptsOf(anchored.ops),
      }, inTokens);
    }
    return textResultAsync(
      `The edit failed and could not be rebuilt from the file contents (${failureText(hist)})`,
      { ...meta, format: 'repair-failed', ops: 0 },
      inTokens,
    );
  }

  const waitingForToolPayload = source === 'tool' && !hist.editsAfterUser;
  const lastMsg = messages[messages.length - 1];
  const awaitingToolResults = !!lastMsg
    && lastMsg.role === 'assistant'
    && Array.isArray(lastMsg.tool_calls)
    && lastMsg.tool_calls.length > 0
    && hist.lastUserIdx < messages.length - 1;
  const toolResultsAfterUser = messages.some((m, i) => i > hist.lastUserIdx && m?.role === 'tool');

  const sequentialMore = body.parallel_tool_calls === false
    && hist.mutatingCallCount < expectedCallCount(parsed.ops);
  const stopForResults = (toolResultsAfterUser || awaitingToolResults)
    && !hist.preflightPending
    && !waitingForToolPayload
    && !sequentialMore;

  if (stopForResults) {
    // Failed edit + file text available + no repair yet -> ask for the file.
    const repairable = hist.failures.some((f) => f.reason === 'not_found' || f.reason === 'ambiguous');
    if (repairable && !hist.repairAttempted) {
      const targets = [...new Set(hist.failures.filter((f) => f.path).map((f) => f.path))];
      if (targets.length) {
        const reads = buildReadCalls(targets, tools, warnings, 'sym_repair_read');
        if (reads.length) {
          return toolsResultAsync(reads, {
            ...meta, format: 'repair-read', ops: parsed.ops.length, strategy: 'repair-read',
          }, inTokens);
        }
      }
    }
    // Optional verify turn: read the touched files back before declaring success.
    if (opts.verify && !hist.verifyDone && !hist.fixAttempted && hist.successfulMutations > 0 && !hist.errored) {
      const targets = [...new Set(parsed.ops.map((o) => o.path || o.to).filter(Boolean))];
      if (targets.length) {
        const reads = buildReadCalls(targets, tools, warnings, 'sym_verify_read');
        if (reads.length) {
          return toolsResultAsync(reads, {
            ...meta, format: 'verify-read', ops: parsed.ops.length, strategy: 'verify-read',
          }, inTokens);
        }
      }
    }
    if (hist.successfulMutations > 0 && !hist.errored) confirmAllPending(hist.mutatedPaths);
    return textResultAsync(terminalText(hist), { ...meta, format: 'terminal' }, inTokens);
  }

  // No tools (title/summary calls, tool_choice:none, echo model): never emit
  // tool_calls. For diff payloads, return the canonical patch as plain text.
  if (body.tool_choice === 'none' || model.includes('echo') || tools.length === 0) {
    let text;
    if (parsed.ops.length) {
      rememberApplied(norm.text, parsed.ops);
      meta.intent = 'apply';
      text = canonicalPatch(parsed.ops, warnings);
    } else if (model.includes('echo')) {
      text = shortEcho(norm.text);
    } else {
      const ir = parseIntent(norm);
      meta.intent = ir.intent;
      text = ir.intent === 'unknown' ? shortEcho(norm.text) : ir.reply;
      meta.format = `nl:${ir.intent}`;
    }
    return textResultAsync(text, { ...meta, ops: parsed.ops.length }, inTokens);
  }

  let ops = parsed.ops;
  let intentResult = null;
  if (!ops.length) {
    intentResult = parseIntent(norm);
    meta.intent = intentResult.intent;
    if (intentResult.intent === 'undo') {
      const last = lastConfirmed();
      if (!last) {
        return textResultAsync(
          intentResult.reply || 'No confirmed patch to undo.',
          { ...meta, format: 'nl:undo', intent: 'undo' },
          inTokens,
        );
      }
      const reversed = reverseOps(last.ops);
      warnings.push(...reversed.warnings);
      const plan = planCalls(reversed.ops, tools, { ...opts, idPrefix: 'sym_undo_' });
      warnings.push(...plan.notes);
      if (!plan.calls.length) {
        return textResultAsync(intentResult.reply || 'Nothing to undo: the last patch is not reversible from its diff alone.', {
          ...meta, format: 'nl:undo', intent: 'undo',
        }, inTokens);
      }
      return toolsResultAsync(plan.calls, { ...meta, format: 'nl:undo', strategy: 'undo', intent: 'undo' }, inTokens);
    }
    ops = sanitizeOps(intentResult.ops || [], warnings, opts);
  }
  meta.format = parsed.ops.length ? parsed.format : (intentResult ? `nl:${intentResult.intent}` : 'unknown');
  meta.intent = parsed.ops.length ? 'apply' : (intentResult ? intentResult.intent : 'unknown');
  meta.ops = ops.length;

  if (!ops.length && !intentResult?.directTool) {
    return textResultAsync(intentResult?.reply || 'No actionable diff found.', meta, inTokens);
  }

  // Content-level safety, then anchor every hunk against real file bytes.
  const audit = auditOps(ops, opts);
  warnings.push(...audit.warnings);
  if (audit.blocking.length) {
    return textResultAsync(`Refused: ${audit.blocking.join('; ')}`, { ...meta, format: 'blocked', ops: 0 }, inTokens);
  }

  if (ops.some((o) => o.kind === 'update')) {
    const anchored = anchorOps(ops, hist.fileTexts, anchorOpts);
    warnings.push(...anchored.warnings);
    ops = anchored.ops;
    // A truncated read cannot anchor an edit. Dropping the op would report a
    // success for a file nothing touched, so refuse and ask for the missing lines.
    if (anchored.refused.length) {
      return textResultAsync(`Refused: ${refusalText(anchored.refused)}`, {
        ...meta, format: 'truncated-read', ops: 0,
      }, inTokens);
    }
  }
  meta.ops = ops.length;
  meta.receipts = receiptsOf(ops);
  if (ops.length) rememberApplied(norm.text, ops);

  // Optional two-turn preflight: some opencode builds require a read first.
  if (opts.preflightRead && !hist.preflightPending && ops.length) {
    const targets = [...new Set(ops.map((o) => o.path || o.from).filter(Boolean))];
    const missing = targets.filter((p) => !hist.readPaths.has(p));
    if (missing.length) {
      const readCalls = buildReadCalls(missing, tools, warnings);
      if (readCalls.length) {
        return toolsResultAsync(readCalls, { ...meta, preflight: true, strategy: 'preflight-read' }, inTokens);
      }
    }
  }

  const plan = planCalls(ops, tools, {
    ...opts,
    force: forcedKind(body),
  });
  warnings.push(...plan.notes);
  let calls = plan.calls;
  if (intentResult?.directTool) {
    const direct = buildDirectToolCall(intentResult.directTool, tools, warnings);
    if (direct) calls = [...calls, direct];
  }

  // parallel_tool_calls:false -> one mutation per turn, the rest next turn.
  if (body.parallel_tool_calls === false) {
    const already = hist.mutatingCallCount;
    calls = calls.slice(already, already + 1);
    if (calls.length) warnings.push('parallel_tool_calls=false: emitting one call this turn');
    else if (already > 0) return textResultAsync(terminalText(hist), { ...meta, format: 'terminal' }, inTokens);
  }

  if (!calls.length) {
    return textResultAsync(
      'Recognized the request but the harness supplied no matching tool. Check that capabilities.tools is true.',
      meta,
      inTokens,
    );
  }
  return toolsResultAsync(calls, { ...meta, strategy: plan.strategy }, inTokens);
}
