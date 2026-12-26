// Decides what an "LLM" would do for this turn: either emit tool_calls, or a
// short terminal text reply. Keeps the agentic loop finite, and turns a failed
// edit into a repair turn instead of a dead end.

import { normalizeText, isDiffLike, firstFencedDiff, stripHarnessRef } from './normalize.js';
import { parseAny, sanitizeOps, hunkOld, hunkNew } from './diff-parser.js';
import { parseIntent, isGreeting, greetingStreak, repeatStreak, NO_PROJECT_ROOT } from './intents.js';
import {
  planCalls, buildReadCalls, buildDirectToolCall, canonicalPatch, classifyToolName, buildAskCalls, makeId,
} from './tool-adapter.js';
import { shellVerdict } from './shell-policy.js';
import { detectTestCommand } from './test-runner.js';
import { detectAuthIssue, classifyNetworkIssue, networkIssueHint, type NetworkIssue } from './world-knowledge.js';
import { setUndoneGreeting, takeUndoneGreeting, clearUndoneGreeting } from './sessions.js';
import { anchorOps, verifyOps, candidateTexts, locate } from './anchors.js';
import {
  resolveUnresolved, applySelections, selectFromAnswer, describeQuestions, needsOccurrenceCheck,
  occurrenceQuestion,
} from './resolve.js';
import { rememberPending, peekPending, recentPending, settlePending } from './pending.js';
import { gatesFor, normalizeVariant } from './variant.js';
import { contextOf } from './context.js';
import { compactionPromptKind, isCompactionPrompt, buildCompactionSummary } from './compaction.js';
import { requestProjectRoot } from './manifest.js';
import { remember, rejectedPaths } from './memory.js';
import {
  readVerdict, mutationKind, structuredFlag, classifyFailure as verdictClassifyFailure,
  type ToolKind, type ToolVerdict,
} from './verdict.js';
import { analyzeFailures, type FailureInsight } from './feedback.js';
import { buildCertificates, certificateDigest } from './certificate.js';
import { CallIdPrefix, callIdKind, turnPhaseOf, requestPhaseOf } from './turn-phase.js';
import type { Op, Question } from './types.js';
import { buildSemanticFrame, resolveCoreferenceText, type SemanticFrame } from './semantic.js';
import { appendDialogueEvent, discourseContext, type DialogueOutcome } from './dialogue.js';
import {
  analyzeApiImpact, apiChangesNeedingAttention, buildApiImpactQuestion, describeApiImpact,
} from './api-impact.js';
import {
  analyzeOptimizations, buildOptimizeQuestion, optimizeMeta,
} from './optimize.js';

/** A message exactly as a harness sends it: chat, Responses or Anthropic. */
type WireMessage = Record<string, any>;

/** What the history walk concluded about the turn so far. */
interface History {
  failures: Array<{ id?: string; path?: string | null; reason: string; content?: string; kind?: string }>;
  lastUserIdx: number;
  toolMsgs?: WireMessage[];
  mutatedPaths?: Set<string>;
  successfulMutations?: number;
  /** Every verdict read this turn, with the harness's own words. */
  verdicts?: ToolVerdict[];
  /** The ids of the calls the harness said succeeded. */
  okCalls?: string[];
  errored?: boolean;
  verifyDone?: boolean;
  fixAttempted?: boolean;
  preflightRead?: boolean;
  /** True once a test-after-edit call was emitted in this turn. */
  testAttempted?: boolean;
  /** True once the test call's result has come back. */
  testDone?: boolean;
  testResult?: { status: 'passed' | 'failed' | 'unknown'; summary: string; command?: string } | null;
  /** A clear authentication failure quoted from a command's output, if any. */
  authIssue?: string | null;
  /** A clear network failure classified from a command's output, if any. */
  networkIssue?: NetworkIssue | null;
  [k: string]: any;
}
import { preImages } from './apply.js';
import { isAbsolute, resolve } from 'node:path';
import { auditOps } from './safety.js';
import { reviewOps, reviewText } from './review.js';
import { rememberApplied, confirmAllPending, confirmLanded, recordLandings, landingFor } from './history.js';
import { createLru, hashText, configFingerprint } from './cache.js';
import { config as symbolicConfig } from './config.js';
import { encodeCl100k, encodeCl100kChunk, encodeCl100kInfo, type Cl100kEncodeInfo } from './encoder.js';

// Token accounting. The default is a real cl100k_base BPE pass (the same
// tokenizer OpenAI uses for GPT-4); the encoder is loaded from
// src/vendor/cl100k_base/ by src/encoder.js and is synchronous once warm.
// Config: SYMBOLIC_TOKENIZER env, or thaum.json "tokenizer":
//   "cl100k_base" (default) | "off" (use chars/4 estimate)
const TOKENIZER = String(symbolicConfig.tokenizer || 'cl100k_base').toLowerCase();

const TOKEN_CACHE = createLru<number>(256);

// Count tokens with cl100k_base when enabled, else the chars/4 estimate.
// Repeated texts (the same payload across turns, a cached reply, the thinking
// block counted for usage and again elsewhere) are recognised by hash and looked
// up instead of being re-encoded with BPE; a miss costs one sha1 plus the encode.
export function countTokens(text: unknown): number {
  const s = String(text ?? '');
  if (TOKENIZER === 'off') return Math.ceil(s.length / 4);
  const key = hashText(s);
  const cached = TOKEN_CACHE.get(key);
  if (cached !== undefined) return cached;
  let n: number;
  try {
    n = encodeCl100k(s);
  } catch (err) {
    console.warn(`[symbolic] cl100k_base encoder failed (${(err as Error).message}); using chars/4 estimate`);
    n = Math.ceil(s.length / 4);
  }
  TOKEN_CACHE.set(key, n);
  return n;
}

interface CachedMessageTokens extends Cl100kEncodeInfo {
  safeBoundary: boolean;
}

const MESSAGE_TOKEN_CACHE = createLru<CachedMessageTokens>(8192);

function cachedMessageTokens(json: string): { entry: CachedMessageTokens; hit: boolean } {
  const key = `${json.length}:${hashText(json)}`;
  const cached = MESSAGE_TOKEN_CACHE.get(key);
  if (cached) return { entry: cached, hit: true };
  const info = encodeCl100kInfo(json);
  // Object serialization begins with `{"` and ends with `}` (possibly after a
  // quote/space inside the last string). A boundary adjustment below is only
  // valid when both boundary chunks are pure punctuation, so fall back to a
  // full encode for anything else.
  const safeBoundary = json.startsWith('{')
    && json.endsWith('}')
    && info.chunkCount >= 2
    && /^[^\s\p{L}\p{N}]+$/u.test(info.firstChunk)
    && /^ ?[^\s\p{L}\p{N}]+$/u.test(info.lastChunk);
  const entry = { ...info, safeBoundary };
  MESSAGE_TOKEN_CACHE.set(key, entry);
  return { entry, hit: false };
}

/**
 * Count prompt tokens for a message array without re-tokenizing its unchanged
 * history on every turn. Each message's tokenization is memoized by JSON hash;
 * only the small punctuation runs joining messages (`[`, `,`, `]`) need fresh
 * counts. This is exactly `countTokens(JSON.stringify(messages))` for normal
 * chat/Responses/Anthropic message objects, and falls back to the full encode
 * for any unusual shape.
 */
export interface MessageTokenCount {
  total: number;
  /** Prompt tokens served from the message cache (0 on a first-seen transcript). */
  cached: number;
}

export function countMessageTokensDetailed(messages: unknown): MessageTokenCount {
  if (TOKENIZER === 'off') {
    return { total: countTokens(JSON.stringify(messages ?? [])), cached: 0 };
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    const json = JSON.stringify(messages ?? []);
    const hit = TOKEN_CACHE.get(hashText(String(json ?? ''))) !== undefined;
    const total = countTokens(json);
    return { total, cached: hit ? total : 0 };
  }
  try {
    const infos: CachedMessageTokens[] = [];
    let cached = 0;
    for (const message of messages) {
      const json = JSON.stringify(message);
      if (typeof json !== 'string') return { total: countTokens(JSON.stringify(messages)), cached: 0 };
      const { entry, hit } = cachedMessageTokens(json);
      if (!entry.safeBoundary) return { total: countTokens(JSON.stringify(messages)), cached: 0 };
      infos.push(entry);
      if (hit) cached += entry.tokens;
    }
    let total = 0;
    for (let i = 0; i < infos.length; i += 1) {
      const info = infos[i];
      total += info.tokens;
      if (i === 0) {
        total += encodeCl100kChunk(`[${info.firstChunk}`) - info.firstTokens;
      } else {
        const prev = infos[i - 1];
        total += encodeCl100kChunk(`${prev.lastChunk},${info.firstChunk}`)
          - prev.lastTokens - info.firstTokens;
      }
    }
    const last = infos[infos.length - 1];
    total += encodeCl100kChunk(`${last.lastChunk}]`) - last.lastTokens;
    return { total, cached: Math.min(cached, total) };
  } catch {
    // Preserve countTokens()'s chars/4 fallback if the vendored encoder cannot
    // load, and let countTokens emit the warning.
    return { total: countTokens(JSON.stringify(messages)), cached: 0 };
  }
}

export function countMessageTokens(messages: unknown): number {
  return countMessageTokensDetailed(messages).total;
}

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

/**
 * Does this call change files?
 *
 * `edit`, `write` and `patch` do. A `bash` call does only when it is one of
 * the engine's own edit fallbacks — an ordinary command's output is data, and a
 * failing `npm test` is not a failed edit.
 */
function mutatesCall(call: WireMessage | undefined): boolean {
  if (!call) return false;
  const kind = call.kind as ToolKind;
  if (kind === 'read' || kind === 'grep' || kind === 'glob' || kind === 'ask' || kind === 'other') return false;
  return mutationKind(kind, call.args) != null;
}

/** The kind to judge this call's output by, or null when it is not an edit. */
function verdictKindFor(call: WireMessage | undefined): ToolKind | null {
  if (!call) return null;
  return mutationKind(call.kind as ToolKind, call.args);
}

/** What kind of failure does this tool result describe, if any? */
export function classifyFailure(content: unknown): string | null {
  return verdictClassifyFailure(content);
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
  const testIds: string[] = [];
  const rawResultsById = new Map<string, WireMessage>();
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
        const idKind = callIdKind(id);
        if (idKind === 'preflightRead') preflightIds.push(id);
        if (idKind === 'verifyRead') verifyIds.push(id);
        if (idKind === 'repairRead' || idKind === 'repairEdit') repairIds.push(id);
        if (idKind === 'verifyFix') fixIds.push(id);
        if (idKind === 'testCheck') testIds.push(id);
        const call = { id, name, kind, args, index: i };
        if (mutatesCall(call) && i > lastUserIdx) {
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
    rawResultsById.set(id, m);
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
  const verdicts: ToolVerdict[] = [];
  const okCalls: string[] = [];
  for (const { m, id } of toolMsgs) {
    const call = callById.get(id);
    if (!call) continue;
    const judgementKind = verdictKindFor(call);
    if (!judgementKind) continue;
    // The harness's own verdict, read the way the harness meant it: a structured
    // flag first, and the text only for a tool whose output *is* a verdict.
    const verdict = readVerdict(m, judgementKind, id, call.name, pathOf(call.args));
    verdicts.push(verdict);
    if (verdict.verdict === 'failed') {
      failures.push({
        id,
        kind: call.kind,
        path: pathOf(call.args) ? normalizePath(pathOf(call.args)) : null,
        reason: verdict.reason ?? 'unknown',
        // Only the harness's own explanation is kept. A payload that merely
        // travelled with the result is not a reason and must not be reported
        // as one.
        content: verdict.message,
      });
      continue;
    }
    if (verdict.verdict === 'unknown') {
      // The harness said nothing about this call. That is not a failure, but it
      // is also not a confirmed change, so it is neither counted nor claimed.
      continue;
    }
    successfulMutations += 1;
    okCalls.push(id);
    const p = pathOf(call.args);
    if (p) mutatedPaths.add(normalizePath(p));
  }

  const hasResults = (ids: readonly string[]): boolean => ids.length > 0 && ids.every((id) => resultsById.has(id));
  const lastIndexOf = (ids: readonly string[]): number => {
    let last = -1;
    for (const id of ids) {
      const idx = callById.get(id)?.index ?? -1;
      if (idx > last) last = idx;
    }
    return last;
  };

  // One pass over the calls classifies mutations and their indices. The old
  // shape rescanned the whole call table for every id set and every failure,
  // which is quadratic in long agentic conversations; these indices make the
  // same questions O(1) or O(log n).
  const callsByIndex = [...callById.values()].sort((a, b) => a.index - b.index);
  const mutatingCalls = callsByIndex.filter((c) => mutatesCall(c));
  let lastMutation = -1;
  const lastMutationByPath = new Map<string, number>();
  let lastPathlessMutation = -1;
  for (const c of mutatingCalls) {
    if (c.index > lastMutation) lastMutation = c.index;
    const p = pathOf(c.args);
    if (p) {
      const key = normalizePath(p);
      const prev = lastMutationByPath.get(key);
      if (prev === undefined || c.index > prev) lastMutationByPath.set(key, c.index);
    } else if (c.index > lastPathlessMutation) {
      lastPathlessMutation = c.index;
    }
  }
  // The last mutation after a set of calls: no need to scan the table, because
  // "some mutating call after max(id set)" is exactly `lastMutation > last`.
  const mutatingAfter = (ids: readonly string[]): boolean => {
    if (!ids.length) return false;
    return lastMutation > lastIndexOf(ids);
  };

  const preflightPending = !!preflightIds.length
    && hasResults(preflightIds)
    && !mutatingAfter(preflightIds);
  const verifyPending = hasResults(verifyIds) && !mutatingAfter(verifyIds);
  const repairPending = hasResults(repairIds) && !mutatingAfter(repairIds);
  const verifyDone = !!verifyIds.length && hasResults(verifyIds);
  const repairAttempted = mutatingCalls.some((c) => callIdKind(c.id) === 'repairEdit');
  const fixAttempted = fixIds.length > 0;
  const testAttempted = testIds.length > 0;
  const testDone = testAttempted && hasResults(testIds);
  let testResult: History['testResult'] = null;
  if (testDone) {
    const lastTestId = testIds[testIds.length - 1]!;
    const raw = rawResultsById.get(lastTestId);
    const call = callById.get(lastTestId);
    const command = call?.args?.command ? String(call.args.command) : undefined;
    testResult = { ...classifyTestOutput(resultsById.get(lastTestId) ?? '', structuredFlag(raw)), command };
  }
  // Authentication failures are the user's to resolve (login / token refresh).
  // Scan command-like outputs with strict patterns so a grep result that merely
  // mentions OAuth does not look like a failed login.
  let authIssue: string | null = null;
  let networkIssue: NetworkIssue | null = null;
  for (const { m, id, text } of toolMsgs) {
    const call = callById.get(id);
    const kind = String(call?.kind || '');
    const name = String(call?.name || '');
    if (!(kind === 'bash' || /bash|shell|exec|publish|auth|push/i.test(name))) continue;
    if (!authIssue) authIssue = detectAuthIssue(text) || detectAuthIssue(String(m?.content ?? ''));
    if (!networkIssue) networkIssue = classifyNetworkIssue(text) || classifyNetworkIssue(String(m?.content ?? ''));
  }

  const unresolved = failures.filter((f) => {
    const idx = callById.get(f.id ?? '')?.index ?? -1;
    if (idx >= lastMutation) return true;
    if (!f.path) return false;
    // A path-specific failure is resolved by any later mutation that touched
    // the same path, or by a pathless patch call.
    const samePath = lastMutationByPath.get(f.path) ?? -1;
    return Math.max(samePath, lastPathlessMutation) <= idx;
  });

  // Reads that happened before the first mutation are pre-apply snapshots; they
  // let the verify turn compare an exact expected-content hash instead of a
  // substring-presence check.
  let firstMutation = Infinity;
  for (const c of mutatingCalls) {
    if (c.index > lastUserIdx && c.index < firstMutation) firstMutation = c.index;
  }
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
    testAttempted,
    testDone,
    testResult,
    authIssue,
    networkIssue,
    mutatingCallCount,
    successfulMutations,
    mutatedPaths,
    okCalls,
    verdicts,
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

/** How many consecutive greeting turns appear at the tail of the message list. */
// (greetingStreak is imported from intents.js — derived purely from messages,
//  so undo / truncation / repair replay all see the same count.)

function pickPayload(messages: readonly WireMessage[], hist: History): { payload: string; source: string } {
  const lastUserIdx = hist.lastUserIdx;
  const lastUserText = stripHarnessRef(lastUserIdx >= 0
    ? textOf(messages[lastUserIdx])
    : (messages.length ? textOf(messages[messages.length - 1]) : ''));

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

function authNoteText(hist: History): string {
  if (!hist.authIssue) return '';
  return `\nAuthentication required: ${hist.authIssue}. Log in or refresh the credentials/token in your own shell or CI, then retry — I never read or pass tokens (ask \`how do I authenticate?\`).`;
}

function networkNoteText(hist: History): string {
  if (!hist.networkIssue) return '';
  return `\nNetwork issue: ${hist.networkIssue.excerpt} — ${networkIssueHint(hist.networkIssue.kind)} Ask \`network help\` for the full DNS/proxy/TLS checklist.`;
}

/** Combined follow-up notes for auth and network failures found in tool output. */
function turnIssueNotes(hist: History): string {
  return `${authNoteText(hist)}${networkNoteText(hist)}`;
}

function appliedHead(hist: History): string {
  const paths = [...(hist.mutatedPaths || [])].filter(Boolean);
  const files = paths.length;
  const n = hist.successfulMutations ?? 0;
  const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;
  if (files === 1) return `Applied ${plural(n, 'change')} to ${paths[0]}.`;
  if (files > 1) return `Applied ${plural(n, 'change')} across ${files} files.`;
  return `Applied ${plural(n, 'change')}.`;
}

function failureText(hist: History, feedback: FailureInsight[] = []): string {
  const f = hist.failures[0];
  const applied = (hist.successfulMutations ?? 0) > 0;
  if (!f) {
    return applied
      ? `${appliedHead(hist)} A tool reported an error.${turnIssueNotes(hist)}`
      : `A tool reported an error. No changes were applied. Re-send the hunk, or read the file first.${turnIssueNotes(hist)}`;
  }
  const ins = feedback[0];
  const where = f.path ? ` on ${f.path}` : null;
  const map: Record<string, string[]> = {
    permission: ['the file is not writable', 'check the file permissions, or edit a different path'],
    not_found: ['the removed lines (oldString) are not in the file', 're-read the file and re-send that region with more context'],
    ambiguous: ['the removed lines appear more than once', 'add surrounding context lines, or say `replace all`'],
    missing_file: ['the file does not exist', 'check the path, or create the file first'],
  };
  const [why, next] = map[f.reason] || ['the harness rejected the call', 're-send the change, or check the tool schema'];
  // The harness said something specific about why it refused. That is the most
  // useful sentence in this report, so it is quoted rather than paraphrased:
  // "oldString not found in file" tells the user more than any gloss of it.
  const said = String(f.content || '').trim();
  const spoken = said
    ? `the harness said: ${said}`
    : `it failed because ${why}`;
  const rejected = where
    ? `the edit on ${f.path} was rejected — ${spoken}.`
    : `the edit was rejected — ${spoken}.`;
  const head = applied
    ? `${appliedHead(hist).replace(/\.$/, '')}, but ${rejected}`
    : `Nothing was applied: ${rejected}`;
  const others = hist.failures.length > 1 ? ` (and ${hist.failures.length - 1} more call(s) failed)` : '';
  // What the engine concluded from the harness's words, and what it did about
  // them, is the next thing a person wants to read — not a generic tip.
  const tail = ins
    ? (ins.action === 'skip'
      ? `Nothing to do: ${ins.rationale}`
      : ins.tried
        ? `What I tried: ${ins.rationale}`
        : ins.action === 'none'
          ? `Why no retry: ${ins.rationale}`
          : `Next: ${ins.rationale}`)
    : `Next: ${next}.`;
  const appliedDetail = applied ? touchedSummary(hist) : '';
  return `${head}${others}${appliedDetail}\n${tail}${turnIssueNotes(hist)}`;
}

/** One line per touched file, so "8 changes" is never a mystery. */
function touchedSummary(hist: History): string {
  const counts = new Map();
  for (const path of hist.mutatedPaths || []) {
    if (path) counts.set(path, (counts.get(path) || 0) + 1);
  }
  const entries = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (!entries.length) return '';
  let maxLen = 0;
  for (const [p] of entries) if (p.length > maxLen) maxLen = p.length;
  const width = Math.min(40, maxLen);
  const rows = entries.map(([p, n]) => `  ${p.padEnd(width)}  ${n} edit${n === 1 ? '' : 's'}`);
  return `\n${rows.join('\n')}`;
}

function refusalText(refused: ReadonlyArray<{ path?: string | null; reason: string }>): string {
  const paths = [...new Set(refused.map((r) => r.path).filter(Boolean))];
  const which = paths.length === 1 ? 'that file' : 'those files';
  return `the read result for ${paths.join(', ')} looks truncated, so it cannot anchor or verify this edit. Read ${which} again with offset/limit and re-send the change`;
}

export interface TestOutcome {
  status: 'passed' | 'failed' | 'unknown';
  summary: string;
}

/**
 * Read a test command's output as a verdict. A structured error flag is
 * believed outright; otherwise explicit failure markers (nonzero exit code,
 * failure counts above zero, FAIL/not-ok lines, stack traces) decide, and
 * pass markers decide success. Anything else is reported as `unknown`, never
 * as a pass.
 */
export function classifyTestOutput(content: unknown, isError?: boolean | null): TestOutcome {
  const text = String(content ?? '');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let summary = lines.slice(-6).join(' | ');
  if (summary.length > 400) summary = `${summary.slice(0, 397)}…`;
  const failed = isError === true
    || /(?:^|\n)\s*exit code[:\s]+[1-9]/i.test(text)
    || /\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b/i.test(text)
    || /\b(?:failures?|failed):\s*[1-9]/i.test(text)
    || /\b(?:FAIL|FAILED|FAILURES)\b/.test(text)
    || /^not ok\b/m.test(text)
    || /(?:AssertionError|Traceback \(most recent call last\)|panicked at|npm ERR!|error TS\d+)/.test(text);
  if (failed) return { status: 'failed', summary };
  const passed = isError === false
    || /\b(?:all\s+)?tests?\s+pass(?:ed|ing)?\b/i.test(text)
    || /\b[1-9]\d*\s+pass(?:ed|ing)?\b/i.test(text)
    || /(?:^|\n)\s*ok\b/m.test(text)
    || /\bPASS\b/.test(text);
  return { status: passed ? 'passed' : 'unknown', summary };
}

function testResultLine(tr: NonNullable<History['testResult']>): string {
  const label = tr.status === 'passed' ? 'Tests passed' : tr.status === 'failed' ? 'Tests failed' : 'Tests ran (outcome unknown)';
  const cmd = tr.command ? ` (\`${tr.command}\`)` : '';
  const detail = tr.summary ? ` — ${tr.summary}` : '';
  return `${label}${cmd}${detail}`;
}

function terminalText(hist: History, feedback: FailureInsight[] = []): string {
  if (hist.errored) return failureText(hist, feedback);
  if (!hist.successfulMutations) {
    return `No changes were applied. Nothing in the last message needed an edit — send a diff or a command like \`help\`.${turnIssueNotes(hist)}`;
  }
  const body = `${appliedHead(hist)}${touchedSummary(hist)}`;
  return `${hist.testResult ? `${body}\n${testResultLine(hist.testResult)}` : body}${turnIssueNotes(hist)}`;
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
  // Without a project root there is no journal to read, and the service's own
  // cwd is not the user's project.
  if (opts.rootUnavailable) return null;
  try {
    const map = preImages(opts.root ? resolve(opts.root) : process.cwd());
    return map.size ? map : null;
  } catch (err) {
    if (process.env.SYMBOLIC_LOG !== '0') console.warn(`[symbolic] pre-images unavailable: ${(err as Error).message}`);
    return null;
  }
}

/** Whether resolving this op needs a real project directory on disk. */
function opNeedsProjectRoot(op: Op): boolean {
  if (isPendingOp(op)) return true;
  const paths = op.kind === 'move' ? [op.from, op.to] : [op.path];
  return paths.some((p) => !!p && !isAbsolute(String(p)));
}

function parseCached(payload: unknown, opts: Opts): { norm: NormalizeResult; parsed: ParseResult; cached: boolean } {
  const source = typeof payload === 'string' ? stripHarnessRef(payload) : payload;
  const key = `${configFingerprint(opts)}:${hashText(source)}`;
  const hit = PARSE_CACHE.get(key);
  if (hit) return { ...hit, cached: true };
  const norm = normalizeText(source, opts);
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

/**
 * Attach the proof-carrying certificates for the operations about to be sent.
 * They travel in the meta, and the HTTP layer surfaces their count and plan
 * digest in headers; verifyCertificates() re-checks them without trusting us.
 */
function attachCertificates(meta: DecisionMeta, ops: readonly Op[]): void {
  if (!ops.length) return;
  const certificates = buildCertificates(ops);
  meta.certificates = certificates;
  meta.certificateDigest = certificateDigest(certificates);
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
  const movedOn = [...hist.callById.values()].some((c) => c.index > call.index && mutatesCall(c));
  if (movedOn) return null;
  // The answer must still be the latest event. A tool answer counts only while
  // no newer user message has arrived; accepting any tool result found anywhere
  // in the history let an answered question hijack every later turn.
  let answerIdx = -1;
  for (let i = messages.length - 1; i > call.index; i -= 1) {
    const m = messages[i];
    if (m?.role === 'tool' && String(m.tool_call_id ?? '') === call.id) { answerIdx = i; break; }
  }
  const answered = answerIdx > hist.lastUserIdx;
  const last = messages[messages.length - 1];
  const prose = !answered && !hist.resultsById.has(call.id) && last?.role === 'user' ? textOf(last) : '';
  if (!answered && !prose) return null;
  // A prose reply can only answer a question that is still open.
  if (!answered && !peekPending(call.id)) return null;
  const answerText = answered ? String(hist.resultsById.get(call.id) || '') : prose;
  return { id: call.id, answerText, where: answered ? 'tool' : 'message', index: call.index };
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
  const answer = stripHarnessRef(String(askTurn.answerText || '')).trim();
  const chosen = selectFromAnswer(answer, record.questions);
  if (!chosen.size) {
    const dismissed = /dismiss|cancel|reject|unanswered|not answered/i.test(answer);
    const asked = describeQuestions(record.questions);
    if (dismissed) settlePending(askTurn.id, 'dismissed');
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
    settlePending(askTurn.id, 'empty');
    return {
      result: textResult(`Nothing was applied: ${applied.warnings.join('; ') || 'the answer matched no option'}.`, {
        ...meta, format: 'ask-empty', ops: 0,
      }, inTokens),
    };
  }
  settlePending(askTurn.id, 'applied');
  warnings.push(`resolved ${picked} operation(s) from your answer`);
  return { ops: applied.ops, texts: record.texts };
}

/**
 * @param {object} body OpenAI chat-completions request
 * @param {object} opts runtime config
 */
function decideCore(body: WireMessage, opts: Opts = {}): Decision {
  const messages: WireMessage[] = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const model = String(body.model || opts.modelId || 'symbolic-edit');
  // The effort dial. A low variant keeps every capability and drops only the
  // passes whose cost is felt; an unknown name ranks high, never lower.
  const variant = normalizeVariant(opts.variant) ?? 'medium';
  const gates = gatesFor(variant);
  const runOpts: Opts = { ...opts, variant, bareReadings: gates.bareReadings };
  // The service can run from an unrelated directory (it is a local endpoint
  // for any project). Resolve the request's project root once: X-Symbolic-Root
  // for this request, else the client's environment working directory. A
  // static configured root is not a project directory and never decides which
  // project is described; with neither source the turn fails closed.
  const project = requestProjectRoot(opts, messages);
  if (project.root) {
    runOpts.root = project.root;
    runOpts.projectRoot = project.root;
    delete runOpts.rootUnavailable;
  } else if (project.scoped) {
    delete runOpts.root;
    runOpts.rootUnavailable = true;
  }

  // Opencode v2 compaction sends the whole conversation followed by a user
  // prompt that demands a structured template. Answer it directly so it never
  // falls through the normal command parser to the help text (or pollutes the
  // dialogue log), and emit every heading the harness validates.
  const lastUserMessage = [...messages].reverse().find((m) => m?.role === 'user');
  const compactionKind = lastUserMessage ? compactionPromptKind(textOf(lastUserMessage)) : null;
  if (compactionKind) {
    const tokens = countMessageTokensDetailed(messages);
    const inTokens = tokens.total;
    return textResult(buildCompactionSummary(messages, compactionKind, runOpts), {
      model,
      source: 'user',
      format: 'compaction',
      intent: 'compaction',
      ops: 0,
      warnings: [],
      inTokens,
      cachedTokens: tokens.cached,
      cacheHitRate: inTokens > 0 ? tokens.cached / inTokens : 0,
      outTokens: 0,
      cache: 'MISS',
      variant,
      context: contextOf(inTokens, opts, model),
      verdicts: [],
    }, inTokens);
  }

  const hist = analyzeHistory(messages);
  const inputRepeat = repeatStreak(messages);
  const { payload, source } = pickPayload(messages, hist);
  const { norm, parsed, cached } = parseCached(payload, runOpts);
  const warnings = [...(parsed.warnings || [])];
  // The harness's rejection is the most specific ground truth in the loop. Read
  // its words once, up front, so every branch below acts on the same diagnosis
  // and the thinking block can say why.
  const hasAskTool = tools.some((t: any) => classifyToolName(t?.function?.name ?? t?.name ?? '') === 'ask');
  const hasReadTool = tools.some((t: any) => classifyToolName(t?.function?.name ?? t?.name ?? '') === 'read');
  const firstLine = String(norm.text || '').split('\n').find((l) => l.trim()) || '';
  const replaceAllAsked = (parsed.ops || []).some((o) => o.replaceAll === true)
    || (!(parsed.ops || []).length
      && /\b(?:replace|substitute|swap|change)\s+(?:all|every|each)\b|\b(?:all|every|each)\s+(?:of\s+)?(?:the\s+)?(?:occurrences?|instances?|matches?|copies?)\b/i.test(firstLine));
  const feedback = analyzeFailures(hist.failures, {
    replaceAll: replaceAllAsked,
    canAsk: hasAskTool,
    canRead: hasReadTool,
    attempted: !!hist.repairAttempted,
  });
  const tokens = countMessageTokensDetailed(messages);
  const inTokens = tokens.total;
  runOpts.inTokens = inTokens;
  runOpts.modelId = model;
  const meta: DecisionMeta = {
    model, source, format: 'unknown', intent: 'unknown', ops: 0, warnings, inTokens,
    cachedTokens: tokens.cached,
    cacheHitRate: inTokens > 0 ? tokens.cached / inTokens : 0,
    cache: cached ? 'HIT' : 'MISS', outTokens: 0, variant,
    context: contextOf(inTokens, opts, model),
    // The harness's own verdicts for every call in this turn. They travel in
    // the meta so the boundary can count them in the ledger: a rejected edit
    // is the one piece of ground truth about whether the plan was right.
    verdicts: hist.verdicts || [],
    ...(feedback.length ? { feedback } : {}),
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

  // A reply to a text question asked from the repair branch is an answer, not a
  // new edit: consume it here instead of re-asking the same question.
  if (!askOps && hist.repairPending && !hist.repairAttempted) {
    const pending = recentPending();
    const answerMsg = messages[messages.length - 1];
    if (pending && answerMsg?.role === 'user' && norm.text.trim().length <= 240) {
      const chosen = selectFromAnswer(norm.text, pending.questions);
      if (chosen.size) {
        const applied = applySelections(pending.ops, pending.questions, chosen);
        warnings.push(...applied.warnings);
        settlePending(pending.id, 'applied');
        askOps = applied.ops;
        askTexts = pending.texts || null;
        meta.format = 'ask-answer';
        meta.intent = 'apply';
      }
    }
  }

  // Explicit phase of this turn (src/turn-phase.ts): the branches below are the
  // transitions of one named state machine instead of unrelated ifs.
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
  const phase = turnPhaseOf({
    reviewModel: false,
    askTurn: false,
    verifyPending: !!hist.verifyPending,
    fixAttempted: !!hist.fixAttempted,
    repairPending: !!hist.repairPending,
    repairAttempted: !!hist.repairAttempted,
    answeringAsk: !!askOps,
    settle: stopForResults,
    emitText: body.tool_choice === 'none' || model.includes('echo') || tools.length === 0,
    hasPendingOps: false,
  });

  // --- verification turn: the read-backs we asked for have arrived -------------
  if (phase === 'verify') {
    const checked = verifyOps(parsed.ops, hist.fileTexts, { ...opts, preTexts: hist.preTexts });
    if (!checked.problems.length) {
      confirmAllPending(checked.confirmed);
      const checkedCount = checked.confirmed.length;
      const skipped = Math.max(0, parsed.ops.length - checkedCount);
      const verifiedText = checkedCount
        ? `Verified ${checkedCount} change(s).${skipped > 0 ? ` ${skipped} operation(s) had no read-back to check.` : ''}`
        : `Nothing could be verified: no read-back covered the ${parsed.ops.length} operation(s).`;
      return textResult(verifiedText, {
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
    const fix = planCalls(anchored.ops, tools, { ...opts, prefer: 'edit', idPrefix: CallIdPrefix.verifyFix });
    warnings.push(...fix.notes);
    if (fix.calls.length) {
      rememberApplied(norm.text, anchored.ops);
      // The plan knows which change each call carries. The harness's verdict
      // arrives later, keyed by the call's id, and that is what joins the two.
      recordLandings(norm.text, fix.landings);
      attachCertificates(meta, anchored.ops);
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
  // An answer to the repair question brings its own resolved ops, so the rebuild
  // must not run again on that same turn — it would only re-ask the question.
  if (phase === 'repair') {
    // The harness may have named an alternative path ("did you mean ...").
    // Retarget the failing op to it before anchoring, so the rebuilt edit lands
    // where the harness said the file actually is.
    const suggestionFor = (path: string | null | undefined): string | null => {
      if (!path) return null;
      const key = normalizePath(path);
      for (let i = 0; i < hist.failures.length; i += 1) {
        if (normalizePath(hist.failures[i].path) !== key) continue;
        const sp = feedback[i]?.suggestedPath;
        if (sp && normalizePath(sp) !== key) return sp;
      }
      return null;
    };
    const targets = failingOps(parsed.ops, hist.failures).map((op) => {
      const from = op.kind === 'move' ? op.from : op.path;
      const to = suggestionFor(from);
      if (!to) return op;
      warnings.push(`using the path the harness named (${to}) instead of ${from}`);
      return op.kind === 'move' ? { ...op, from: to, to: to } : { ...op, path: to };
    });
    const anchored = anchorOps(targets, hist.fileTexts, anchorOpts);
    warnings.push(...anchored.warnings);
    if (anchored.refused.length) {
      return textResult(
        `The edit could not be rebuilt: ${refusalText(anchored.refused)}`,
        { ...meta, format: 'truncated-read', ops: 0 },
        inTokens,
      );
    }
    // Read the rebuilt hunks against the harness's guidance. A hunk that is
    // still stale after the fresh read would be rejected exactly as before, so
    // it is not resent; a hunk that is still ambiguous either becomes
    // replace-all (the user asked for every occurrence) or a question to the
    // user listing the matching places.
    const usable: Op[] = [];
    const asks: Question[] = [];
    const stalePaths: string[] = [];
    anchored.ops.forEach((op, opIndex) => {
      if (op.kind !== 'update' || !Array.isArray(op.hunks)) { usable.push(op); return; }
      const kept: Hunk[] = [];
      const ambiguous: Hunk[] = [];
      for (const h of op.hunks) {
        const rec = h.receipt;
        if (rec && rec.unique === false) {
          if (rec.tier === 'stale') { stalePaths.push(op.path ?? 'the file'); continue; }
          ambiguous.push(h);
          continue;
        }
        kept.push(h);
      }
      if (ambiguous.length && !replaceAllAsked) {
        let asked = 0;
        const list = (hist.fileTexts instanceof Map ? hist.fileTexts.get(normalizePath(op.path)) : null) || [];
        for (const h of ambiguous) {
          const old = hunkOld(h);
          let allLines: number[] = [];
          for (const t of list) {
            const loc = locate(t, old, anchorOpts);
            if (loc.indices?.length) { allLines = [...new Set(loc.indices.map((i) => i + 1))]; break; }
          }
          if (!allLines.length) continue;
          asks.push(occurrenceQuestion(opIndex, String(op.path), allLines.slice(0, 12), old.split('\n')[0].slice(0, 40), allLines.length));
          asked += 1;
        }
        if (asked) { usable.push(op); return; }
        // No line numbers in the read to offer as choices; resend and let the
        // harness decide rather than inventing options.
        kept.push(...ambiguous);
      } else if (ambiguous.length) {
        warnings.push(`replace-all on ${op.path}: the text matches more than once, and the request asked for every occurrence`);
      }
      const all = [...kept, ...ambiguous];
      if (all.length) usable.push(replaceAllAsked && ambiguous.length ? { ...op, replaceAll: true, hunks: all } : { ...op, hunks: all });
    });
    if (asks.length) {
      const calls = buildAskCalls(asks, tools, warnings);
      const askId = calls[0]?.id || `${CallIdPrefix.askText}_${hashText(norm.text).slice(0, 12)}`;
      const texts = new Map<string, string>();
      for (const op of anchored.ops) {
        if (op.kind !== 'update' || !op.path) continue;
        const list = hist.fileTexts instanceof Map ? hist.fileTexts.get(normalizePath(op.path)) : null;
        if (list?.length) texts.set(op.path, list[0]);
      }
      rememberPending({ id: askId, ops: anchored.ops, questions: asks, texts, payload: norm.text });
      const questionMeta = {
        ...meta,
        ops: 0,
        questions: asks.map((q) => ({
          header: q.header, question: q.question, options: q.options.map((o) => o.label),
        })),
      };
      if (calls.length) {
        return toolsResult(calls, { ...questionMeta, format: 'repair-ask', strategy: 'repair-ask' }, inTokens);
      }
      return textResult(
        `Even after reading the file, the text matches more than once:\n\n${describeQuestions(asks)}\n\nReply with the number, the path, or "all".`,
        { ...questionMeta, format: 'repair-ask' },
        inTokens,
      );
    }
    if (!usable.length) {
      const files = [...new Set(stalePaths)].join(', ') || 'the file';
      return textResult(
        `I re-read ${files} after the harness rejected the edit, and the removed lines still are not there — the paste is older than the file. Re-send that region with more context.`,
        { ...meta, format: 'repair-stale', ops: 0, strategy: 'repair-stale' },
        inTokens,
      );
    }
    if (stalePaths.length) {
      warnings.push(`left ${stalePaths.length} stale hunk(s) out of the repair on ${[...new Set(stalePaths)].join(', ')}: the removed lines are still not in the freshly read file`);
    }
    const plan = planCalls(usable, tools, { ...opts, idPrefix: CallIdPrefix.repairEdit });
    warnings.push(...plan.notes);
    if (plan.calls.length) {
      rememberApplied(norm.text, usable);
      // The plan knows which change each call carries. The harness's verdict
      // arrives later, keyed by the call's id, and that is what joins the two.
      recordLandings(norm.text, plan.landings);
      attachCertificates(meta, usable);
      return toolsResult(plan.calls, {
        ...meta,
        format: 'repair',
        ops: usable.length,
        strategy: 'repair',
        receipts: receiptsOf(usable),
      }, inTokens);
    }
    return textResult(
      `The edit failed and could not be rebuilt from the file contents.\n${failureText(hist, feedback)}`,
      { ...meta, format: 'repair-failed', ops: 0 },
      inTokens,
    );
  }

  if (phase === 'settle') {
    // Failed edit + a recoverable cause + no repair yet -> ask for the file.
    // The harness's own words decide what counts as recoverable: a missing
    // match, an ambiguous match, a stale read, or a path it named as the one
    // meant all lead to a fresh read; a permission refusal does not.
    const recoverable = feedback.some((ins) => ins.action === 'reread'
      || ins.action === 'ask' || ins.action === 'replace-all' || ins.action === 'fix-path');
    if (recoverable && !hist.repairAttempted) {
      const targets = [...new Set([
        ...hist.failures.map((f) => f.path),
        ...feedback.map((ins) => ins.suggestedPath),
      ].filter((p): p is string => !!p))];
      if (targets.length) {
        const reads = buildReadCalls(targets, tools, warnings, CallIdPrefix.repairRead);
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
        const reads = buildReadCalls(targets, tools, warnings, CallIdPrefix.verifyRead);
        if (reads.length) {
          return toolsResult(reads, {
            ...meta, format: 'verify-read', ops: parsed.ops.length, strategy: 'verify-read',
          }, inTokens);
        }
      }
    }
    // Optional test-after-edit turn: once the edit landed (and after any
    // read-back verify), run the project's own test command through the
    // harness's bash tool. The result is reported on the terminal turn.
    if (opts.testAfterEdit && !hist.testAttempted && !hist.fixAttempted && (hist.successfulMutations ?? 0) > 0 && !hist.errored) {
      const testRoot = runOpts.rootUnavailable ? null : (runOpts.root || null);
      const testInfo = detectTestCommand(testRoot, runOpts);
      if (!testInfo) {
        warnings.push('test-after-edit is on but no test command could be detected; set testCommand (thaum.json / SYMBOLIC_TEST_COMMAND) or send X-Symbolic-Test-Command');
      } else {
        const refusal = shellVerdict(testInfo.command);
        if (refusal) {
          warnings.push(`test-after-edit refused \`${testInfo.command}\`: ${refusal}`);
        } else {
          const call = buildDirectToolCall({ kind: 'bash', values: { command: testInfo.command } }, tools, warnings, runOpts);
          if (call) {
            warnings.push(`test-after-edit: running \`${testInfo.command}\` (${testInfo.source})`);
            return toolsResult([{ ...call, id: makeId(CallIdPrefix.testCheck) }], {
              ...meta,
              format: 'test-run',
              ops: 0,
              strategy: 'test-after-edit',
              testCommand: testInfo.command,
              testSource: testInfo.source,
            }, inTokens);
          }
        }
      }
    }
    if ((hist.successfulMutations ?? 0) > 0 && !hist.errored) {
      // Confirm only what the harness said landed. A patch of three hunks whose
      // second one was rejected is confirmed for the two that arrived, so undo
      // reverses those two and not the one that never happened.
      //
      // The join is by call id: the plan recorded which change each call
      // carried, and the harness's verdict names the call. Reading the change
      // out of the call's text would not work — a repair turn re-anchors the
      // hunk against the real file, so the same change is emitted with the
      // file's own indentation.
      const landed: Op[] = [];
      let allKnown = true;
      for (const id of hist.okCalls || []) {
        const ops = landingFor(norm.text, id);
        if (!ops) { allKnown = false; continue; }
        landed.push(...ops);
      }
      // `null` means the whole patch landed. Only claim that when every
      // acknowledged call had a recorded landing; if any call's mapping is
      // unknown, confirm the landed subset (possibly empty) instead of marking
      // rejected hunks as landed.
      confirmLanded(norm.text, landed.length || !allKnown ? landed : null);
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
    // The harness rejected something. That is the most expensive fact in this
    // turn: the plan was wrong, and the engine needs to know so the next turn
    // does not repeat it. One entry per rejected path, and it is a one-off.
    if (hist.failures.length && gates.memory && opts.memory !== false) {
      for (const f of hist.failures.slice(0, 4)) {
        remember({
          kind: 'note',
          key: `rejected:${f.path || 'unknown'}`,
          text: `the harness rejected the edit on ${f.path || 'an unknown path'} (${f.reason}). Re-send it with more context, or read the file first.`,
          path: f.path || undefined,
          session: opts.sessionId,
        });
      }
    }
    return textResult(terminalText(hist, feedback), { ...meta, format: 'terminal' }, inTokens);
  }

  // No tools (title/summary calls, tool_choice:none, echo model): never emit
  // tool_calls. For diff payloads, return the canonical patch as plain text.
  if (phase === 'emit-text') {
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
      const ir = parseIntent(norm, { ...runOpts, messages, greetingStreak: greetingStreak(messages), repeatStreak: inputRepeat });
      if (Array.isArray(ir.warnings) && ir.warnings.length) warnings.push(...ir.warnings);
      meta.intent = ir.intent;
      if (ir.intent === 'ping') {
        const sessionKey = opts.sessionId || 'default';
        if (takeUndoneGreeting(sessionKey)) {
          return textResult("you can't undo a hi. I was there.", { ...meta, format: 'nl:ping' }, inTokens);
        }
        text = ir.reply || 'pong.';
      } else {
        clearUndoneGreeting(opts.sessionId || 'default');
        text = ir.intent === 'unknown' ? shortEcho(norm.text ?? '') : (ir.reply ?? '');
      }
      meta.format = `nl:${ir.intent}`;
    }
    return textResult(text, { ...meta, ops: parsed.ops.length }, inTokens);
  }

  let ops = askOps || parsed.ops;
  let anchorTexts = askTexts ? mergeAnchorTexts(hist.fileTexts, askTexts) : hist.fileTexts;
  let intentResult = null;
  if (!askOps && !ops.length) {
    intentResult = parseIntent(norm, { ...runOpts, messages, greetingStreak: greetingStreak(messages), repeatStreak: inputRepeat });
    if (Array.isArray(intentResult.warnings) && intentResult.warnings.length) warnings.push(...intentResult.warnings);
    meta.intent = intentResult.intent;
    // Repeated greeting in the main path: use the dry ladder entry from messages.
    if (intentResult.intent === 'ping') {
      const sessionKey = opts.sessionId || 'default';
      // Easter egg: consume the undone-greeting flag before the normal ladder.
      if (takeUndoneGreeting(sessionKey)) {
        return textResult("you can't undo a hi. I was there.", { ...meta, format: 'nl:ping' }, inTokens);
      }
      // parseIntent returns the canonical reply for streak 0 and the
      // fingerprint-tagged ladder reply for streak ≥ 1.
      return textResult(intentResult.reply || 'pong.', { ...meta, format: 'nl:ping' }, inTokens);
    }
    // Any non-greeting, non-undo input silently clears the flag.
    clearUndoneGreeting(opts.sessionId || 'default');
    // A harness without an ask tool gets the question as text, so the reply is an
    // ordinary user message ("2", "src/a.js", "all", "yes"). An unrecognised
    // message or an acknowledgement can answer an open question; a real command
    // always wins over a pending question, so `replace all …` is never "all".
    const pending = recentPending();
    const canAnswer = intentResult.intent === 'unknown' || intentResult.intent === 'ack';
    if (canAnswer && pending && norm.text.trim().length <= 240) {
      const chosen = selectFromAnswer(norm.text, pending.questions);
      if (chosen.size) {
        const applied = applySelections(pending.ops, pending.questions, chosen);
        warnings.push(...applied.warnings);
        settlePending(pending.id, 'applied');
        ops = applied.ops;
        anchorTexts = mergeAnchorTexts(anchorTexts, pending.texts);
        meta.format = 'ask-answer';
        meta.intent = 'apply';
      }
    }
  }
  if (!askOps && !ops.length) {
    if (intentResult && intentResult.intent === 'undo') {
      const undoOps = sanitizeOps(intentResult.ops ?? [], warnings, opts);
      // Easter egg: an explicit undo that removes only a greeting turn (no patch
      // was reversed) sets a session-scoped flag, so the next greeting can say
      // so. We check that the previous user turn was a greeting and that the
      // undo produced no ops (i.e. nothing was actually reversed).
      const sessionKey = opts.sessionId || 'default';
      const prevUserIdx = (() => {
        for (let i = hist.lastUserIdx - 1; i >= 0; i -= 1) {
          if (messages[i]?.role === 'user') return i;
        }
        return -1;
      })();
      const prevWasGreeting = prevUserIdx >= 0 && isGreeting(textOf(messages[prevUserIdx]));
      if (!undoOps.length && prevWasGreeting) {
        setUndoneGreeting(sessionKey);
      } else if (undoOps.length) {
        // The undo reversed a real patch — clear the flag silently.
        clearUndoneGreeting(sessionKey);
      }
      if (!undoOps.length) {
        return textResult(
          intentResult.reply || 'No confirmed patch to undo.',
          { ...meta, format: 'nl:undo', intent: 'undo' },
          inTokens,
        );
      }
      const plan = planCalls(undoOps, tools, { ...opts, idPrefix: CallIdPrefix.undo });
      warnings.push(...plan.notes);
      if (!plan.calls.length) {
        return textResult(intentResult.reply || 'Nothing to undo: the last patch is not reversible from its diff alone.', {
          ...meta, format: 'nl:undo', intent: 'undo',
        }, inTokens);
      }
      // The undo is a patch of its own: once the harness confirms its calls it
      // becomes the newest confirmed entry, so the next undo reverses this one
      // (a redo) instead of resending the same reverse edit.
      rememberApplied(norm.text, undoOps);
      recordLandings(norm.text, plan.landings);
      attachCertificates(meta, undoOps);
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
  // Relative paths and pathless hunks are resolved against the project root.
  // With none, refuse instead of scanning the service's own directory.
  if (runOpts.rootUnavailable && ops.some(opNeedsProjectRoot)) {
    return textResult(NO_PROJECT_ROOT, { ...meta, format: 'no-project', ops: 0 }, inTokens);
  }
  if (ops.some((o) => isPendingOp(o) || needsOccurrenceCheck(o))) {
    const res = resolveUnresolved(ops, { opts: runOpts });
    warnings.push(...res.warnings);
    for (const miss of res.unresolved) warnings.push(`could not locate the change target: ${miss.reason}`);
    if (res.questions.length) {
      const calls = buildAskCalls(res.questions, tools, warnings);
      const askId = calls[0]?.id || `${CallIdPrefix.askText}_${hashText(norm.text).slice(0, 12)}`;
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
  attachCertificates(meta, ops);

  // Destructive file operations (delete / move) ask for confirmation through
  // the harness's own question tool when one is present. Answering applies the
  // original ops unchanged; cancelling leaves the workspace untouched.
  if (!askOps && hasAskTool) {
    const destructiveIndexes = ops
      .map((op, index) => (op.kind === 'delete' || op.kind === 'move' ? index : -1))
      .filter((index) => index >= 0);
    if (destructiveIndexes.length) {
      const listed = destructiveIndexes.map((index) => {
        const op = ops[index]!;
        if (op.kind === 'delete') return `delete ${op.path}`;
        if (op.kind === 'move') return `move ${op.from} -> ${op.to}`;
        return '';
      });
      const confirmQuestion: Question = {
        kind: 'confirm',
        header: 'Confirm change',
        question: `Apply ${listed.length} destructive file operation(s): ${listed.join(', ')}?`,
        options: [
          { label: 'Apply', description: 'apply the delete/move', value: { apply: true } },
          { label: 'Cancel', description: 'leave files unchanged', value: { apply: false } },
        ],
        multiple: false,
        opIndexes: destructiveIndexes,
      };
      const confirmCalls = buildAskCalls([confirmQuestion], tools, warnings);
      if (confirmCalls.length) {
        const confirmId = confirmCalls[0]!.id;
        rememberPending({ id: confirmId, ops, questions: [confirmQuestion], payload: norm.text });
        return toolsResult(confirmCalls, {
          ...meta,
          ops: 0,
          questions: [{
            header: confirmQuestion.header,
            question: confirmQuestion.question,
            options: confirmQuestion.options.map((o) => o.label),
          }],
          format: 'confirm',
          strategy: 'confirm',
        }, inTokens);
      }
    }
  }
  // Edit-time API impact: a signature/export change can leave existing call
  // sites stale. Use the symbolic index to find those call sites and ask the
  // user through the harness question tool before applying. If the harness has
  // no ask tool we surface the impact as warnings and metadata instead of
  // guessing or inventing call-site arguments.
  if (!askOps && ops.some((o) => o.kind === 'update' || o.kind === 'write' || o.kind === 'delete')) {
    const impact = analyzeApiImpact(ops, runOpts);
    if (impact.warnings.length) warnings.push(...impact.warnings);
    const attention = apiChangesNeedingAttention(impact);
    if (attention.length) {
      const summary = describeApiImpact(impact);
      if (summary) warnings.push(`API change impact: ${summary}`);
      const apiQuestions = hasAskTool ? buildApiImpactQuestion(impact) : null;
      if (apiQuestions) apiQuestions.opIndexes = ops.map((_, index) => index);
      const apiCalls = apiQuestions ? buildAskCalls([apiQuestions], tools, warnings) : [];
      meta.apiImpact = {
        changes: attention.map((c) => ({
          kind: c.kind, symbol: c.symbol, newSymbol: c.newSymbol ?? null, file: c.file,
          line: c.line, details: c.details, breaking: c.breaking,
          callSites: c.callSites.map((s) => ({ file: s.file, line: s.line, column: s.column })),
        })),
        callSiteCount: impact.callSiteCount,
      };
      if (apiQuestions && apiCalls.length) {
        const apiId = apiCalls[0]!.id;
        rememberPending({ id: apiId, ops, questions: [apiQuestions], payload: norm.text });
        return toolsResult(apiCalls, {
          ...meta,
          ops: 0,
          questions: [{
            header: apiQuestions.header,
            question: apiQuestions.question,
            options: apiQuestions.options.map((o) => o.label),
          }],
          format: 'api-sync',
          strategy: 'api-sync',
        }, inTokens);
      }
    }
  }

  // Optional optimization suggestions: inspect only added lines of update
  // hunks with a few high-confidence rewrite rules. When the harness has a
  // question tool we ask at most one non-blocking question (accept/keep); with
  // no question tool the user's exact hunk is emitted unchanged and the
  // suggestion is reported only in metadata. This never blocks a destructive
  // or API-impact question because those branches run first.
  if (!askOps && ops.some((o) => o.kind === 'update')) {
    const optimization = analyzeOptimizations(ops, runOpts);
    if (optimization.warnings.length) warnings.push(...optimization.warnings);
    if (optimization.findings.length && optimization.optimizedOps) {
      const optimizationQuestion = buildOptimizeQuestion(optimization.findings);
      if (optimizationQuestion) {
        optimizationQuestion.opIndexes = ops.map((_, index) => index);
        optimizationQuestion.alternativeOps = optimization.optimizedOps;
        const metaBase = {
          findings: optimizeMeta(optimization.findings),
          applied: false,
        };
        if (hasAskTool) {
          const optCalls = buildAskCalls([optimizationQuestion], tools, warnings);
          meta.optimization = {
            ...metaBase,
            pending: optCalls.length > 0,
            reason: optCalls.length ? 'awaiting user choice' : 'could not build question tool call; original hunk kept',
          };
          if (optCalls.length) {
            const optId = optCalls[0]!.id;
            rememberPending({
              id: optId, ops, questions: [optimizationQuestion], payload: norm.text,
            });
            return toolsResult(optCalls, {
              ...meta,
              ops: 0,
              questions: [{
                header: optimizationQuestion.header,
                question: optimizationQuestion.question,
                options: optimizationQuestion.options.map((o) => o.label),
              }],
              format: 'optimization-suggest',
              strategy: 'optimization-suggest',
            }, inTokens);
          }
        } else {
          meta.optimization = {
            ...metaBase,
            pending: false,
            reason: 'no question tool; original hunk kept',
          };
        }
      }
    }
  }

  if (ops.length) rememberApplied(norm.text, ops);

  // Optional two-turn preflight: some opencode builds require a read first.
  // Independently of configuration, a path the harness already rejected is read
  // first: the session memory says the last blind attempt failed there, so the
  // retry is anchored to real bytes instead of repeating the failure.
  //
  // The remembered path only counts when this conversation actually contains a
  // rejection of it. Memory survives the conversation, but a rejection of
  // `src/a.js` is not a reason to re-read `src/a.js` in a different
  // conversation that merely shares the same default session key.
  const rejectedInThisChat = (opts.memory === false ? [] : rejectedPaths(opts.sessionId))
    .filter((p) => [...hist.callById.values()]
      .some((c) => mutatesCall(c) && c.index > hist.lastUserIdx
        && normalizePath(String(pathOf(c.args) ?? '')) === p));
  const wantsPreflight = !!opts.preflightRead || ops.some((o) => {
    const p = o.kind === 'move' ? o.from : o.path;
    return p != null && rejectedInThisChat.includes(normalizePath(p));
  });
  if (wantsPreflight && !hist.preflightPending && ops.length) {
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
    const direct = buildDirectToolCall(intentResult.directTool, tools, warnings, runOpts);
    if (direct) calls = [...calls, direct];
  }

  // parallel_tool_calls:false -> one mutation per turn, the rest next turn.
  if (body.parallel_tool_calls === false) {
    const already = hist.mutatingCallCount;
    calls = calls.slice(already, already + 1);
    if (calls.length) warnings.push('parallel_tool_calls=false: emitting one call this turn');
    else if (already > 0) return textResult(terminalText(hist, feedback), { ...meta, format: 'terminal' }, inTokens);
  }

  if (!calls.length) {
    return textResult(
      'Recognized the request but the harness supplied no matching tool. Check that capabilities.tools is true.',
      meta,
      inTokens,
    );
  }
  // The plan knows which change each call carries. The harness's verdict
  // arrives later, keyed by the call's id, and that is what joins the two.
  recordLandings(norm.text, plan.landings);
  return toolsResult(calls, { ...meta, strategy: plan.strategy }, inTokens);
}

function decisionTargets(result: Decision): string[] {
  const found: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const path = value.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (path && !found.includes(path)) found.push(path);
  };
  for (const call of result.toolCalls || []) {
    const args = (call.args || {}) as Record<string, unknown>;
    add(args.path ?? args.filePath ?? args.file_path ?? args.file);
  }
  for (const receipt of (result.meta.receipts as any[]) || []) add(receipt?.path);
  return found;
}

function decisionOutcome(result: Decision): DialogueOutcome {
  const format = String(result.meta.format || '');
  if (format === 'ask-clarify') return 'ask';
  if (format === 'ask' || format === 'ask-text' || format === 'repair-ask' || format === 'api-sync' || format === 'confirm') return 'ask';
  if (format === 'blocked' || format === 'truncated-read' || format === 'unresolved' || format === 'repair-stale') return 'blocked';
  if (format === 'ask-empty' || format === 'ask-expired' || format === 'repair-failed' || format === 'verify-failed') return 'error';
  if (format === 'unknown' && result.mode === 'text') return 'unknown';
  return 'ok';
}

function minimalFrame(text: string, intent: string, context: SemanticFrame['discourse'], detail: string): SemanticFrame {
  return {
    version: 1,
    text,
    intent,
    entities: [],
    constraints: [],
    references: [],
    discourse: { ...context },
    confidence: [{ source: 'decision', kind: 'explicit', detail }],
  };
}

/**
 * The exported turn decision: resolves simple anaphoric references against the
 * dialogue state, runs the deterministic core, attaches the unified
 * SemanticFrame to the result meta, and appends an immutable event to the
 * session's dialogue log.
 *
 * The dialogue log is event-sourced: the state is always a fold over events,
 * never a mutable counter, so replaying or truncating history is deterministic.
 */
export function decide(body: WireMessage, opts: Opts = {}): Decision {
  const session = opts.sessionId || 'default';
  const messages: WireMessage[] = Array.isArray(body.messages) ? body.messages : [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { lastUserIdx = i; break; }
  }
  const originalText = stripHarnessRef(lastUserIdx >= 0 ? textOf(messages[lastUserIdx]) : '');
  const compaction = !!originalText.trim() && isCompactionPrompt(originalText);
  const context = discourseContext(session);
  let coreBody = body;
  let resolvedText = originalText;
  const normalizedOriginal = originalText.trim() ? normalizeText(originalText) : null;
  const diffLike = !!originalText.trim() && !compaction && isDiffLike(normalizedOriginal!);
  if (originalText.trim() && !diffLike && !compaction) {
    const coref = resolveCoreferenceText(originalText, context);
    if (coref.text !== originalText) {
      resolvedText = coref.text;
      coreBody = {
        ...body,
        messages: messages.map((m, i) => (i === lastUserIdx ? { ...m, content: coref.text } : m)),
      };
    }
  }

  const result = decideCore(coreBody, opts);
  // The hidden branch labellings become one explicit lifecycle phase on the
  // decision, so surfaces (headers, /state, dialogue) never re-derive it ad hoc.
  result.meta.phase = requestPhaseOf(result.meta.format, result.mode);

  let frame: SemanticFrame | null = null;
  if (originalText.trim() && !diffLike && !compaction) {
    try {
      const project = requestProjectRoot(opts, messages);
      const frameOpts: Opts = { ...opts, greetingStreak: 0 };
      if (project.root) {
        frameOpts.root = project.root;
        frameOpts.projectRoot = project.root;
        delete frameOpts.rootUnavailable;
      } else if (project.scoped) {
        delete frameOpts.root;
        frameOpts.rootUnavailable = true;
      }
      const intentInput = resolvedText === originalText && normalizedOriginal
        ? normalizedOriginal
        : normalizeText(resolvedText);
      const parsed = parseIntent(intentInput, frameOpts);
      frame = buildSemanticFrame(originalText, parsed, opts, context);
    } catch {
      frame = null;
    }
  }
  if (frame) result.meta.semantic = frame;

  if (originalText.trim() && !compaction) {
    const eventFrame = frame || minimalFrame(
      originalText,
      String(result.meta.intent || 'unknown'),
      context,
      String(result.meta.format || 'unknown'),
    );
    const questions = Array.isArray(result.meta.questions)
      ? result.meta.questions as Array<{ header?: string; options?: unknown[] }>
      : [];
    const question = questions.length
      ? {
        headers: questions.map((q) => String(q.header || '')),
        options: questions.flatMap((q) => (Array.isArray(q.options) ? q.options.map((o) => String(o)) : [])),
      }
      : undefined;
    appendDialogueEvent(session, {
      input: originalText,
      frame: eventFrame,
      decision: {
        mode: result.mode,
        format: String(result.meta.format || 'unknown'),
        intent: String(result.meta.intent || 'unknown'),
        ops: Number(result.meta.ops) || 0,
        targets: decisionTargets(result),
        outcome: decisionOutcome(result),
        phase: String(result.meta.phase || 'unknown'),
        ...(question ? { question } : {}),
      },
    });
  }
  return result;
}
