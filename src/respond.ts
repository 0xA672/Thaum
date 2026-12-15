// Decides what an "LLM" would do for this turn: either emit tool_calls, or a
// short terminal text reply. Keeps the agentic loop finite, and turns a failed
// edit into a repair turn instead of a dead end.

import { normalizeText, isDiffLike, firstFencedDiff } from './normalize.js';
import { parseAny, sanitizeOps, hunkOld, hunkNew } from './diff-parser.js';
import { parseIntent } from './intents.js';
import {
  planCalls, buildReadCalls, buildDirectToolCall, canonicalPatch, classifyToolName, buildAskCalls,
} from './tool-adapter.js';
import { anchorOps, verifyOps, candidateTexts } from './anchors.js';
import {
  resolveUnresolved, applySelections, selectFromAnswer, describeQuestions, needsOccurrenceCheck,
} from './resolve.js';
import { rememberPending, peekPending, recentPending } from './pending.js';
import { gatesFor, normalizeVariant } from './variant.js';
import { contextOf } from './context.js';
import { remember } from './memory.js';

/** A message exactly as a harness sends it: chat, Responses or Anthropic. */
type WireMessage = Record<string, any>;

/** What the history walk concluded about the turn so far. */
interface History {
  failures: Array<{ id?: string; path?: string | null; reason: string; content?: string; kind?: string }>;
  lastUserIdx: number;
  toolMsgs?: WireMessage[];
  mutatedPaths?: Set<string>;
  successfulMutations?: number;
  errored?: boolean;
  verifyDone?: boolean;
  fixAttempted?: boolean;
  preflightRead?: boolean;
  [k: string]: any;
}
import { preImages } from './apply.js';
import { resolve } from 'node:path';
import { auditOps } from './safety.js';
import { reviewOps, reviewText } from './review.js';
import { reverseOps } from './reverse.js';
import { rememberApplied, confirmAllPending, lastConfirmed } from './history.js';
import { createLru, hashText, configFingerprint } from './cache.js';
import { config as symbolicConfig } from './config.js';
import { encodeCl100k } from './encoder.js';

// Token accounting. The default is a real cl100k_base BPE pass (the same
// tokenizer OpenAI uses for GPT-4); the encoder is loaded from
// src/vendor/cl100k_base/ by src/encoder.js and is synchronous once warm.
// Config: SYMBOLIC_TOKENIZER env, or thaum.json "tokenizer":
//   "cl100k_base" (default) | "off" (use chars/4 estimate)
const TOKENIZER = String(symbolicConfig.tokenizer || 'cl100k_base').toLowerCase();

// Count tokens with cl100k_base when enabled, else the chars/4 estimate.
export function countTokens(text: unknown): number {
  const s = String(text ?? '');
  if (TOKENIZER === 'off') return Math.ceil(s.length / 4);
  try {
    return encodeCl100k(s);
  } catch (err) {
    console.warn(`[symbolic] cl100k_base encoder failed (${(err as Error).message}); using chars/4 estimate`);
    return Math.ceil(s.length / 4);
  }
}

const FAILURE_RE = /\b(?:error|failed|failure|not found|no such file|does not exist|permission denied|refused|rejected|invalid|not unique|ambiguous)\b/i;

const PARSE_CACHE = createLru(Number(process.env.SYMBOLIC_CACHE_SIZE || 64));

function textOf(m: WireMessage): string {
  const c = m && m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : String(p?.text ?? p?.content ?? ''))).filter(Boolean).join('\n');
  }
  if (c && typeof c === 'object') return String(c.text ?? c.content ?? '');
  return '';
}

function toolName(tc: WireMessage): string {
  return String(tc?.function?.name ?? tc?.name ?? '');
}

function toolArgs(tc: WireMessage): WireMessage {
  try {
    return JSON.parse(tc?.function?.arguments ?? tc?.arguments ?? '{}') || {};
  } catch {
    return {};
  }
}

function pathOf(args: WireMessage | null | undefined): string | null {
  const p = args?.path ?? args?.filePath ?? args?.file_path ?? args?.file;
  return p ? String(p) : null;
}

function normalizePath(p: unknown): string {
  if (!p) return '';
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
}

function callKind(name: unknown): string {
  return classifyToolName(name);
}

function isHelperKind(kind: unknown): boolean {
  // `ask` never touches a file: counting it as a mutation would make the
  // terminal reply claim "Applied 1 change(s)" for a question.
  return kind === 'read' || kind === 'grep' || kind === 'glob' || kind === 'ask' || kind === 'other';
}

function structuredError(m: WireMessage): boolean | null {
  if (typeof m?.isError === 'boolean') return m.isError;
  if (typeof m?.is_error === 'boolean') return m.is_error;
  if (typeof m?.error === 'string') return m.error.length > 0;
  if (m?.error && typeof m.error === 'object') return true;
  if (typeof m?.status === 'string') return /error|fail|reject/i.test(m.status);
  return null;
}

/** What kind of failure does this tool result describe, if any? */
export function classifyFailure(content: unknown): string | null {
  const s = String(content || '');
  if (/permission denied|EACCES|EPERM|read-only file system|operation not permitted|access denied/i.test(s)) return 'permission';
  if (/ambiguous|multiple matches|matches multiple|more than one match/i.test(s)) return 'ambiguous';
  if (/not found in file|oldString|old_string|no match|could not find|does not contain|failed to find|string to replace|search text|not unique/i.test(s)) return 'not_found';
  if (/no such file|does not exist|ENOENT/i.test(s)) return 'missing_file';
  return 'unknown';
}

function analyzeHistory(messages: readonly WireMessage[]): History {
  let lastUserIdx = -1;
  messages.forEach((m, i) => { if (m?.role === 'user') lastUserIdx = i; });

  const callById = new Map<string, WireMessage>();
  const readPaths = new Set<string>();
  const fileTexts = new Map<string, string[]>();
  const resultsById = new Map<string, WireMessage>();
  const toolMsgs: WireMessage[] = [];
  const preflightIds: string[] = [];
  const verifyIds: string[] = [];
  const repairIds: string[] = [];
  const fixIds: string[] = [];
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

  for (const { id, text } of toolMsgs) {
    resultsById.set(id, text);
    const call = callById.get(id);
    if (call?.kind !== 'read') continue;
    const p = pathOf(call.args);
    if (!p) continue;
    const key = normalizePath(p);
    const list: string[] = fileTexts.get(key) || [];
    for (const t of candidateTexts(text)) if (!list.includes(t)) list.push(t);
    fileTexts.set(key, list);
  }

  const failures: History['failures'] = [];
  const mutatedPaths = new Set<string>();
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
      reason: classifyFailure(text) ?? 'unknown',
      content: text.slice(0, 400),
    });
  }

  const hasResults = (ids: readonly string[]): boolean => ids.length > 0 && ids.every((id) => resultsById.has(id));
  const lastIndexOf = (ids: readonly string[]): number =>
    Math.max(...ids.map((id) => callById.get(id)?.index ?? -1));
  const mutatingAfter = (ids: readonly string[]): boolean => {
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
    const idx = callById.get(f.id ?? '')?.index ?? -1;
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

function findEarlierDiff(messages: readonly WireMessage[], lastUserIdx: number): { payload: string; source: string } | null {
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

function pickPayload(messages: readonly WireMessage[], hist: History): { payload: string; source: string } {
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

function shortEcho(text: unknown): string {
  const first = String(text).split('\n').find((l) => l.trim()) || 'Symbolic';
  return first.replace(/^(?:please\s+)/i, '').trim().slice(0, 80);
}

function failureText(hist: History): string {
  const f = hist.failures[0];
  if (!f) return 'A tool reported an error. No changes were applied. Re-send the hunk, or read the file first.';
  const where = f.path ? ` on ${f.path}` : '';
  const map: Record<string, string[]> = {
    permission: ['the file is not writable', 'check the file permissions, or edit a different path'],
    not_found: ['the removed lines (oldString) are not in the file', 're-read the file and re-send that region with more context'],
    ambiguous: ['the removed lines appear more than once', 'add surrounding context lines, or say `replace all`'],
    missing_file: ['the file does not exist', 'check the path, or create the file first'],
  };
  const [why, next] = map[f.reason] || ['the harness rejected the call', 're-send the change, or check the tool schema'];
  return `Nothing was applied: the edit${where} failed because ${why}.\nNext: ${next}.`;
}

/** One line per touched file, so "8 changes" is never a mystery. */
function touchedSummary(hist: History): string {
  const counts = new Map();
  for (const path of hist.mutatedPaths || []) {
    if (path) counts.set(path, (counts.get(path) || 0) + 1);
  }
  const entries = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (!entries.length) return '';
  const width = Math.min(40, Math.max(...entries.map(([p]) => p.length)));
  const rows = entries.map(([p, n]) => `  ${p.padEnd(width)}  ${n} edit${n === 1 ? '' : 's'}`);
  return `\n${rows.join('\n')}`;
}

function refusalText(refused: ReadonlyArray<{ path?: string | null; reason: string }>): string {
  const paths = [...new Set(refused.map((r) => r.path).filter(Boolean))];
  const which = paths.length === 1 ? 'that file' : 'those files';
  return `the read result for ${paths.join(', ')} looks truncated, so it cannot anchor or verify this edit. Read ${which} again with offset/limit and re-send the change`;
}

function terminalText(hist: History): string {
  if (hist.errored) return failureText(hist);
  if (!hist.successfulMutations) {
    return 'No changes were applied. Nothing in the last message needed an edit — send a diff or a command like `help`.';
  }
  const paths = [...(hist.mutatedPaths || [])].filter(Boolean);
  const files = paths.length;
  const n = hist.successfulMutations;
  const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;
  const head = files === 1
    ? `Applied ${plural(n, 'change')} to ${paths[0]}.`
    : files > 1
      ? `Applied ${plural(n, 'change')} across ${files} files.`
      : `Applied ${plural(n, 'change')}.`;
  return `${head}${touchedSummary(hist)}`;
}

function withWarnings(text: string, warnings: readonly string[] | null | undefined): string {
  const notes = (warnings || []).filter(Boolean);
  if (!notes.length) return text;
  // Six is what a terminal panel shows without scrolling; the rest stay on the
  // X-Symbolic-Warning-Details header, where a tool can read them.
  const shown = notes.slice(0, 6);
  const more = notes.length > shown.length ? `\n- (+${notes.length - shown.length} more — see X-Symbolic-Warning-Details)` : '';
  return `${text}\n\nNotes:\n${shown.map((w) => `- ${w}`).join('\n')}${more}`;
}

// Sync variant of textResult: counts outTokens with the configured
// tokenizer (cl100k_base by default; falls back to chars/4 when the encoder
// is unavailable). inTokens is passed through from the caller, which counts
// it with the same path.
function textResult(text: string, meta: DecisionMeta, inTokens: number): Decision {
  const body = withWarnings(text, meta.warnings);
  return {
    mode: 'text',
    text: body,
    toolCalls: [],
    meta: { ...meta, inTokens, outTokens: countTokens(body) },
  };
}

// Sync variant of toolsResult: the serialized call list is the unit we
// charge for.
function toolsResult(calls: ToolCall[], meta: DecisionMeta, inTokens: number): Decision {
  const serialized = JSON.stringify(calls);
  return {
    mode: 'tools',
    text: '',
    toolCalls: calls,
    meta: { ...meta, inTokens, outTokens: countTokens(serialized) },
  };
}

/**
 * Pre-images of the files we last wrote, keyed by path. They are the base of the
 * three-way merge that repairs a stale hunk, so they are only loaded for update
 * ops and never persist anything.
 */
function preImageBases(opts: Opts): Map<string, string> | null {
  if (opts.repairStale === false) return null;
  try {
    const map = preImages(opts.root ? resolve(opts.root) : process.cwd());
    return map.size ? map : null;
  } catch (err) {
    if (process.env.SYMBOLIC_LOG !== '0') console.warn(`[symbolic] pre-images unavailable: ${(err as Error).message}`);
    return null;
  }
}

function parseCached(payload: unknown, opts: Opts): { norm: NormalizeResult; parsed: ParseResult; cached: boolean } {
  const key = `${configFingerprint(opts)}:${hashText(payload)}`;
  const hit = PARSE_CACHE.get(key);
  if (hit) return { ...hit, cached: true };
  const norm = normalizeText(payload, opts);
  const parsed = parseAny(norm, opts);
  const value = { norm, parsed };
  PARSE_CACHE.set(key, value);
  return { ...value, cached: false };
}

function forcedKind(body: WireMessage): string | null {
  const tc = body?.tool_choice;
  if (!tc || typeof tc !== 'object') return null;
  const name = tc.function?.name || tc.name || null;
  if (!name) return null;
  const kind = classifyToolName(name);
  return ['edit', 'patch', 'write', 'bash'].includes(kind) ? kind : null;
}

function failingOps(ops: readonly Op[], failures: ReadonlyArray<{ path?: string | null; reason: string }>): Op[] {
  const paths = new Set<string>(failures.map((f) => f.path).filter((p): p is string => !!p));
  if (!paths.size) return [...ops];
  const picked = ops.filter((op) => (op.path != null && paths.has(op.path)) || (op.kind === 'move' && paths.has(op.from)));
  return picked.length ? picked : [...ops];
}

/** Lower-bound call count, used to keep sequential mode going across turns. */
function expectedCallCount(ops: readonly Op[]): number {
  let n = 0;
  for (const op of ops || []) {
    if (op.kind === 'update') n += (op.hunks || []).filter((h) => hunkOld(h) !== hunkNew(h)).length;
    else n += 1;
  }
  return n;
}

/** Flat list of anchor certificates attached during anchoring. */
function receiptsOf(ops: readonly Op[]): ReceiptInfo[] {
  const out: ReceiptInfo[] = [];
  for (const op of ops || []) {
    const hunks = op.kind === 'update' ? op.hunks || [] : [];
    for (const h of hunks) {
      if (h.receipt) out.push({ path: op.path as string, ...h.receipt });
    }
  }
  return out;
}

/* ----------------------------- asking the user ---------------------------- */
// A pasted hunk can be ambiguous: the same text lives in several files, or a
// plain `replace` hits one line five times. opencode v2 ships a `question` tool
// for exactly this, so the service asks instead of guessing, then reads the
// answer out of the tool result on the next turn.

/** True for an op the resolver still has to bind to a file. */
function isPendingOp(op: Op): boolean {
  return !!op && op.kind === 'update' && (op.unresolved === true || !op.path || Boolean(op.scope));
}

/**
 * Is this turn the answer to a question we asked? The answer arrives as a tool
 * result for the `sym_ask_*` call; a harness without an ask tool sends an
 * ordinary user message instead.
 */
function detectAskTurn(messages: readonly WireMessage[], hist: History): WireMessage | null {
  const asks = [...hist.callById.values()].filter((c) => c.kind === 'ask');
  if (!asks.length) return null;
  const call = asks[asks.length - 1];
  const movedOn = [...hist.callById.values()].some((c) => c.index > call.index && !isHelperKind(c.kind));
  if (movedOn) return null;
  const answered = hist.resultsById.get(call.id);
  const last = messages[messages.length - 1];
  const prose = !answered && last?.role === 'user' ? textOf(last) : '';
  if (!answered && !prose) return null;
  return { id: call.id, answerText: answered || prose, where: answered ? 'tool' : 'message', index: call.index };
}

/**
 * Rebuild the pending question from the conversation when the in-memory record
 * is gone (a restart, another worker). Re-parsing the same payload and
 * re-running the same deterministic resolution reproduces the same options.
 */
function replayPending(
  messages: readonly WireMessage[],
  hist: History,
  opts: Opts,
): { ops: Op[]; questions: Question[]; texts: Map<string, string>; payload: string; replayed: true } | null {
  const payloads = [];
  if (hist.lastUserIdx >= 0) payloads.push(textOf(messages[hist.lastUserIdx]));
  const earlier = findEarlierDiff(messages, hist.lastUserIdx);
  if (earlier) payloads.push(earlier.payload);
  for (const payload of payloads) {
    if (!payload || !payload.trim()) continue;
    const { norm, parsed } = parseCached(payload, opts);
    let ops = parsed.ops;
    if (!ops.length) ops = sanitizeOps(parseIntent(norm, opts).ops || [], [], opts);
    if (!ops.some(isPendingOp)) continue;
    const res = resolveUnresolved(ops, { opts });
    if (res.questions.length) return { ops, questions: res.questions, texts: res.texts, payload, replayed: true };
  }
  return null;
}

/** Disk bytes of the resolved files go in front of the harness read results. */
function mergeAnchorTexts(harnessTexts: Map<string, string[]> | null | undefined, resolved: Map<string, string> | null | undefined): Map<string, string[]> {
  if (!resolved || !resolved.size) return harnessTexts ?? new Map<string, string[]>();
  const out: Map<string, string[]> = new Map(harnessTexts || []);
  for (const [path, text] of resolved) {
    if (typeof text !== 'string') continue;
    const key = normalizePath(path);
    const list = out.get(key) || [];
    out.set(key, [text, ...list]);
  }
  return out;
}

/**
 * Turn an answer turn into file operations.
 * @returns {{ops?:Array, texts?:Map, result?:object}}
 */
function handleAskAnswer({
  askTurn, messages, hist, tools, opts, warnings, meta, inTokens,
}: {
  askTurn: WireMessage;
  messages: readonly WireMessage[];
  hist: History;
  tools: unknown[];
  opts: Opts;
  warnings: string[];
  meta: DecisionMeta;
  inTokens: number;
}): { ops?: Op[]; texts?: Map<string, string>; result?: Decision } {
  const record = peekPending(askTurn.id) || replayPending(messages, hist, opts);
  if (!record) {
    return {
      result: textResult(
        'The question I asked is no longer available (the service may have restarted). Send the diff again and I will locate it.',
        { ...meta, format: 'ask-expired', ops: 0 },
        inTokens,
      ),
    };
  }
  const answer = String(askTurn.answerText || '').trim();
  const chosen = selectFromAnswer(answer, record.questions);
  if (!chosen.size) {
    const dismissed = /dismiss|cancel|reject|unanswered|not answered/i.test(answer);
    const asked = describeQuestions(record.questions);
    return {
      result: textResult(
        dismissed
          ? `Question dismissed, so nothing was applied.\n\n${asked}`
          : `I could not read a choice out of "${answer.slice(0, 80)}".\n\n${asked}\n\nReply with the number, the path, or "all".`,
        { ...meta, format: dismissed ? 'ask-dismissed' : 'ask-clarify', ops: 0 },
        inTokens,
      ),
    };
  }
  const applied = applySelections(record.ops, record.questions, chosen);
  warnings.push(...applied.warnings);
  const picked = applied.ops.filter((op) => !isPendingOp(op)).length;
  if (!picked) {
    return {
      result: textResult(`Nothing was applied: ${applied.warnings.join('; ') || 'the answer matched no option'}.`, {
        ...meta, format: 'ask-empty', ops: 0,
      }, inTokens),
    };
  }
  warnings.push(`resolved ${picked} operation(s) from your answer`);
  return { ops: applied.ops, texts: record.texts };
}

/**
 * @param {object} body OpenAI chat-completions request
 * @param {object} opts runtime config
 */
export function decide(body: WireMessage, opts: Opts = {}): Decision {
  const messages: WireMessage[] = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const model = String(body.model || opts.modelId || 'symbolic-edit');
  // The effort dial. A low variant keeps every capability and drops only the
  // passes whose cost is felt; an unknown name ranks high, never lower.
  const variant = normalizeVariant(opts.variant) ?? 'medium';
  const gates = gatesFor(variant);
  const runOpts: Opts = { ...opts, variant, bareReadings: gates.bareReadings };

  const hist = analyzeHistory(messages);
  const { payload, source } = pickPayload(messages, hist);
  const { norm, parsed, cached } = parseCached(payload, runOpts);
  const warnings = [...(parsed.warnings || [])];
  const inTokens = countTokens(JSON.stringify(messages));
  runOpts.inTokens = inTokens;
  runOpts.modelId = model;
  const meta: DecisionMeta = {
    model, source, format: 'unknown', intent: 'unknown', ops: 0, warnings, inTokens, cache: cached ? 'HIT' : 'MISS', outTokens: 0, variant,
    context: contextOf(inTokens, opts, model),
  };
  const bases = parsed.ops.some((o) => o.kind === 'update') ? preImageBases(runOpts) : null;
  const anchorOpts = bases ? { ...runOpts, bases } : runOpts;

  // symbolic-review: deterministic lint, never tool calls.
  if (model.includes('review') || body.symbolic_review === true) {
    const report = reviewOps(parsed.ops, opts);
    return textResult(reviewText(report), {
      ...meta, format: 'review', ops: parsed.ops.length, report,
    }, inTokens);
  }

  // --- answer turn: the reply to a `question` we asked last turn ---------------
  // This has to run before the terminal check below: an answer arrives as a tool
  // result, and the terminal branch would otherwise end the loop without ever
  // editing the file the user just chose.
  const askTurn = detectAskTurn(messages, hist);
  let askOps = null;
  let askTexts = null;
  if (askTurn) {
    const handled = handleAskAnswer({
      askTurn, messages, hist, tools, opts, warnings, meta, inTokens,
    });
    if (handled.result) return handled.result;
    askOps = handled.ops;
    askTexts = handled.texts || null;
    meta.format = 'ask-answer';
    meta.intent = 'apply';
  }

  // --- verification turn: the read-backs we asked for have arrived -------------
  if (hist.verifyPending && !hist.fixAttempted) {
    const checked = verifyOps(parsed.ops, hist.fileTexts, { ...opts, preTexts: hist.preTexts });
    if (!checked.problems.length) {
      confirmAllPending(checked.confirmed);
      return textResult(`Verified ${checked.confirmed.length || parsed.ops.length} change(s).`, {
        ...meta, format: 'verified', ops: parsed.ops.length,
      }, inTokens);
    }
    const bad = new Set(checked.problems.map((p) => p.path));
    const targets = parsed.ops.filter((op) => op.path != null && bad.has(op.path));
    const anchored = anchorOps(targets.length ? targets : parsed.ops, hist.fileTexts, anchorOpts);
    warnings.push(...anchored.warnings);
    if (anchored.refused.length) {
      return textResult(`Verification failed for ${[...bad].join(', ')} — ${refusalText(anchored.refused)}`, {
        ...meta, format: 'truncated-read', ops: 0,
      }, inTokens);
    }
    const fix = planCalls(anchored.ops, tools, { ...opts, prefer: 'edit', idPrefix: 'sym_fix' });
    warnings.push(...fix.notes);
    if (fix.calls.length) {
      rememberApplied(norm.text, anchored.ops);
      return toolsResult(fix.calls, {
        ...meta,
        format: 'verify-repair',
        ops: anchored.ops.length,
        strategy: 'verify-repair',
        receipts: receiptsOf(anchored.ops),
      }, inTokens);
    }
    return textResult(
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
      return textResult(
        `The edit could not be rebuilt: ${refusalText(anchored.refused)}`,
        { ...meta, format: 'truncated-read', ops: 0 },
        inTokens,
      );
    }
    const plan = planCalls(anchored.ops, tools, { ...opts, idPrefix: 'sym_repair' });
    warnings.push(...plan.notes);
    if (plan.calls.length) {
      rememberApplied(norm.text, anchored.ops);
      return toolsResult(plan.calls, {
        ...meta,
        format: 'repair',
        ops: anchored.ops.length,
        strategy: 'repair',
        receipts: receiptsOf(anchored.ops),
      }, inTokens);
    }
    return textResult(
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
  // `askOps` means this turn's tool result was the answer to our question: it
  // brought back file choices, not a finished apply, so the loop must go on.
  const stopForResults = (toolResultsAfterUser || awaitingToolResults)
    && !hist.preflightPending
    && !waitingForToolPayload
    && !sequentialMore
    && !askOps;

  if (stopForResults) {
    // Failed edit + file text available + no repair yet -> ask for the file.
    const repairable = hist.failures.some((f) => f.reason === 'not_found' || f.reason === 'ambiguous');
    if (repairable && !hist.repairAttempted) {
      const targets = [...new Set(hist.failures.map((f) => f.path).filter((p): p is string => !!p))];
      if (targets.length) {
        const reads = buildReadCalls(targets, tools, warnings, 'sym_repair_read');
        if (reads.length) {
          return toolsResult(reads, {
            ...meta, format: 'repair-read', ops: parsed.ops.length, strategy: 'repair-read',
          }, inTokens);
        }
      }
    }
    // Optional verify turn: read the touched files back before declaring success.
    if (opts.verify && gates.verify && !hist.verifyDone && !hist.fixAttempted && (hist.successfulMutations ?? 0) > 0 && !hist.errored) {
      const targets = [...new Set(parsed.ops.map((o) => (o.kind === 'move' ? o.to : o.path)).filter((p): p is string => !!p))];
      if (targets.length) {
        const reads = buildReadCalls(targets, tools, warnings, 'sym_verify_read');
        if (reads.length) {
          return toolsResult(reads, {
            ...meta, format: 'verify-read', ops: parsed.ops.length, strategy: 'verify-read',
          }, inTokens);
        }
      }
    }
    if ((hist.successfulMutations ?? 0) > 0 && !hist.errored) {
      confirmAllPending(hist.mutatedPaths);
      // A one-off note: it explains the next few turns, then compaction drops it.
      if (gates.memory && opts.memory !== false) {
        const paths = [...(hist.mutatedPaths || [])].filter(Boolean);
        remember({
          kind: 'edit',
          key: `edit:${paths.join(',')}`,
          text: `applied ${hist.successfulMutations} change(s) to ${paths.join(', ') || 'no path'}`,
          path: paths.length ? String(paths[0]) : undefined,
          session: opts.sessionId,
        });
      }
    }
    return textResult(terminalText(hist), { ...meta, format: 'terminal' }, inTokens);
  }

  // No tools (title/summary calls, tool_choice:none, echo model): never emit
  // tool_calls. For diff payloads, return the canonical patch as plain text.
  if (body.tool_choice === 'none' || model.includes('echo') || tools.length === 0) {
    let text;
    // A hunk with no path cannot be rendered into `*** Update File: …`; saying so
    // beats emitting a patch that names the file "null".
    const renderable = (parsed.ops || []).filter((o) => !isPendingOp(o));
    const pathless = parsed.ops.length - renderable.length;
    if (pathless) warnings.push(`${pathless} hunk(s) have no path and were not rendered; add a \`File: <path>\` header`);
    if (renderable.length) {
      rememberApplied(norm.text, renderable);
      meta.intent = 'apply';
      text = canonicalPatch(renderable, warnings);
    } else if (model.includes('echo')) {
      text = shortEcho(norm.text);
    } else {
      const ir = parseIntent(norm, runOpts);
      meta.intent = ir.intent;
      text = ir.intent === 'unknown' ? shortEcho(norm.text ?? '') : (ir.reply ?? '');
      meta.format = `nl:${ir.intent}`;
    }
    return textResult(text, { ...meta, ops: parsed.ops.length }, inTokens);
  }

  let ops = askOps || parsed.ops;
  let anchorTexts = askTexts ? mergeAnchorTexts(hist.fileTexts, askTexts) : hist.fileTexts;
  let intentResult = null;
  if (!askOps && !ops.length) {
    intentResult = parseIntent(norm, runOpts);
    meta.intent = intentResult.intent;
    // A harness without an ask tool gets the question as text, so the reply is an
    // ordinary user message ("2", "src/a.js", "all"). Only an *unrecognised*
    // message can be such an answer: a real command always wins over a pending
    // question, so a `replace all …` typed later is never mistaken for "all".
    if (intentResult.intent === 'unknown') {
      const pending = recentPending();
      if (pending && norm.text.trim().length <= 240) {
        const chosen = selectFromAnswer(norm.text, pending.questions);
        if (chosen.size) {
          const applied = applySelections(pending.ops, pending.questions, chosen);
          warnings.push(...applied.warnings);
          ops = applied.ops;
          anchorTexts = mergeAnchorTexts(anchorTexts, pending.texts);
          meta.format = 'ask-answer';
          meta.intent = 'apply';
        }
      }
    }
  }
  if (!askOps && !ops.length) {
    if (intentResult && intentResult.intent === 'undo') {
      const last = lastConfirmed();
      if (!last) {
        return textResult(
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
        return textResult(intentResult.reply || 'Nothing to undo: the last patch is not reversible from its diff alone.', {
          ...meta, format: 'nl:undo', intent: 'undo',
        }, inTokens);
      }
      return toolsResult(plan.calls, { ...meta, format: 'nl:undo', strategy: 'undo', intent: 'undo' }, inTokens);
    }
    ops = sanitizeOps(intentResult?.ops ?? [], warnings, opts);
  }
  meta.format = askOps
    ? 'ask-answer'
    : parsed.ops.length ? parsed.format : (intentResult ? `nl:${intentResult.intent}` : 'unknown');
  meta.intent = askOps ? 'apply' : parsed.ops.length ? 'apply' : (intentResult ? intentResult.intent : 'unknown');
  meta.ops = ops.length;

  if (!ops.length && !intentResult?.directTool) {
    return textResult(intentResult?.reply || 'No actionable diff found.', meta, inTokens);
  }

  // A hunk with no path (a pasted `@@` fragment) or a repo-wide `replace` is
  // bound to real files here: exactly one match applies, several matches are a
  // question, none is reported instead of guessed.
  if (ops.some((o) => isPendingOp(o) || needsOccurrenceCheck(o))) {
    const res = resolveUnresolved(ops, { opts: runOpts });
    warnings.push(...res.warnings);
    for (const miss of res.unresolved) warnings.push(`could not locate the change target: ${miss.reason}`);
    if (res.questions.length) {
      const calls = buildAskCalls(res.questions, tools, warnings);
      const askId = calls[0]?.id || `sym_ask_text_${hashText(norm.text).slice(0, 12)}`;
      rememberPending({
        id: askId, ops, questions: res.questions, texts: res.texts, payload: norm.text,
      });
      const questionMeta = {
        ...meta,
        ops: 0,
        questions: res.questions.map((q) => ({
          header: q.header, question: q.question, options: q.options.map((o) => o.label),
        })),
      };
      if (calls.length) {
        return toolsResult(calls, { ...questionMeta, format: 'ask', strategy: 'ask' }, inTokens);
      }
      return textResult(
        `I need one decision before editing:\n\n${describeQuestions(res.questions)}\n\nReply with the number, the path, or "all".`,
        { ...questionMeta, format: 'ask-text' },
        inTokens,
      );
    }
    ops = res.ops;
    anchorTexts = mergeAnchorTexts(hist.fileTexts, res.texts);
    const resolvedCount = res.ops.filter((o) => o.resolved).length;
    if (resolvedCount) warnings.push(`located ${resolvedCount} operation(s) by content (${res.stats.scanned} files scanned)`);
    if (!ops.length) {
      return textResult(
        `I could not tell which file to edit: ${res.unresolved.map((u) => u.reason).join('; ') || 'no file matched'}.`,
        { ...meta, format: 'unresolved', ops: 0 },
        inTokens,
      );
    }
    meta.ops = ops.length;
  }

  // Content-level safety, then anchor every hunk against real file bytes.
  const audit = auditOps(ops, opts);
  warnings.push(...audit.warnings);
  if (audit.blocking.length) {
    return textResult(`Refused: ${audit.blocking.join('; ')}`, { ...meta, format: 'blocked', ops: 0 }, inTokens);
  }

  if (ops.some((o) => o.kind === 'update')) {
    const anchored = anchorOps(ops, anchorTexts, anchorOpts);
    warnings.push(...anchored.warnings);
    ops = anchored.ops;
    // A truncated read cannot anchor an edit. Dropping the op would report a
    // success for a file nothing touched, so refuse and ask for the missing lines.
    if (anchored.refused.length) {
      return textResult(`Refused: ${refusalText(anchored.refused)}`, {
        ...meta, format: 'truncated-read', ops: 0,
      }, inTokens);
    }
  }
  meta.ops = ops.length;
  meta.receipts = receiptsOf(ops);
  if (ops.length) rememberApplied(norm.text, ops);

  // Optional two-turn preflight: some opencode builds require a read first.
  if (opts.preflightRead && !hist.preflightPending && ops.length) {
    const targets = [...new Set(ops.map((o) => (o.kind === 'move' ? o.from : o.path)).filter((p): p is string => !!p))];
    const missing = targets.filter((p) => !hist.readPaths.has(p));
    if (missing.length) {
      const readCalls = buildReadCalls(missing, tools, warnings);
      if (readCalls.length) {
        return toolsResult(readCalls, { ...meta, preflight: true, strategy: 'preflight-read' }, inTokens);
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
    else if (already > 0) return textResult(terminalText(hist), { ...meta, format: 'terminal' }, inTokens);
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
