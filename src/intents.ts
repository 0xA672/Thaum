// Simple natural-language requests. Deliberately small and deterministic:
// this service is symbolic, not a reasoning model. Anything ambiguous gets a
// short clarification instead of a hallucinated plan.

import { existsSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { shellVerdict } from './shell-policy.js';
import { lastApplied, lastConfirmed, recentConfirmed, undoTargets } from './history.js';
import { reverseOps } from './reverse.js';
import { pendingSize } from './pending.js';
import { compact, describeMemory, memorySize } from './memory.js';
import { detectVcs, describeVcs } from './vcs.js';
import { calcExpression, evaluateArithmeticExpr, looksLikeCalc } from './calc.js';
import { stripHarnessRef } from './normalize.js';
import { compactionPromptKind, buildCompactionSummary } from './compaction.js';
import { manifestQuestionKind, describeProjectManifests } from './manifest.js';
import { languageInfoForPath, supportedLanguages, type LanguageInfo } from './lang-profile.js';
import { describeTestCommand } from './test-runner.js';
import {
  describeEnvironment, describeTool, toolQuestion, detectTool,
  countLinesByLanguage, describeLineStats, passingToolMention,
} from './environment.js';
import {
  describePublishing, describeAuthentication, describeRelease,
  describeNetworkHelp, describeNetworkDiagnosis, isNetworkQuestion,
  isPublishRequest, isAuthQuestion, isReleaseQuestion, authRequiringCommand, detectAuthIssue,
} from './world-knowledge.js';
import { parseReleaseRequest, planRelease } from './release.js';
import { isChangesQuestion, describeWorkingChanges } from './changes.js';
import { isReviewChangesQuestion, reviewWorkingChanges } from './change-review.js';

/**
 * A greeting, after stripping repeated letters ("hhiii") and trailing
 * punctuation ("hi!", "hi???"), and ignoring surrounding words.
 */
/**
 * Greeting normalisation.
 * Matches ping/pong/hi/hello/hey/yo/你好/哈喽/在吗, tolerating repeated letters
 * ("hhiii"), trailing punctuation, and surrounding whitespace. The whole
 * message must be a greeting — no other words allowed.
 */
const GREETING_RE = /^(?:ping|pong|hi|helo|hey|yo|你好|哈喽|在吗)[!.?。！？\s]*$/iu;

export function isGreeting(input: unknown): boolean {
  const raw = stripHarnessRef(String(input ?? '')).trim().toLowerCase();
  if (!raw) return false;
  // Collapse runs of the same letter so "hhiii" → "hi", "heyyy" → "hey".
  const collapsed = raw
    .replace(/\p{L}+/gu, (w) => [...new Set(w.split(''))].join(''))
    .replace(/\p{N}+/gu, (w) => w[0] || '');
  return GREETING_RE.test(collapsed);
}

// Deterministic, count-indexed reply ladder. Index 0 is reserved for the
// canonical full reply produced by canonicalPongReply when streak === 0.
// Indices 1..GREETING_CAP are repeats: progressively drier and shorter, capping
// at the last entry. Repeat replies are plain user-visible text: the streak is
// always re-derived from the message history and the canonical reply's state
// summary, never from a marker injected into the reply.
export const GREETING_LADDER: string[] = [
  '', // slot 0: unused; canonicalPongReply is the canonical first reply
  'pong. again. nothing has moved.',
  'pong. still here, no change.',
  'pong. same state.',
  'pong.',
];
export const GREETING_CAP = GREETING_LADDER.length - 1;

/**
 * The canonical first-greeting reply, byte-for-byte stable for a given state.
 * It states the current state summary in prose, so greetingStreak can compare
 * a canonical reply from history against the canonical reply for the current
 * state to detect a state change.
 */
export function canonicalPongReply(): string {
  // Build the status line from the real patch history and the pending queue,
  // so a greeting never claims "all quiet" while a question is open.
  const last = lastApplied();
  const open = pendingSize();
  const historyBit = !last ? 'no patches in history'
    : last.status === 'confirmed' ? 'last patch confirmed'
    : 'last patch still planned, not confirmed';
  const status = open > 0
    ? `${open} ${open === 1 ? 'question' : 'questions'} open, ${historyBit}`
    : `nothing open, ${historyBit}`;
  const tail = open > 0 ? 'answer that first, or slide a diff in to work around it.'
    : 'slide a diff in when you are ready.';
  return `pong. ${status}. ${tail}`;
}

/**
 * How many consecutive greeting turns appear at the tail of the message list,
 * not counting the current turn (the one being processed now).
 *
 * A streak element is: an assistant pong reply immediately followed by a user
 * message that isGreeting(). The streak resets when:
 *   - the assistant reply is not a pong reply,
 *   - the user message is not a greeting,
 *   - the canonical reply's state summary differs from the current canonical
 *     reply (state changed → reset to 0),
 *   - the conversation has no canonical anchor for the current state (for
 *     example after history truncation) — proof of continuity is missing.
 *
 * Repeat replies are plain ladder text with no hidden marker. The canonical
 * first-greeting reply states the current state summary, so it acts as the
 * state anchor: walking backward through ladder replies, the streak is only
 * trusted if it reaches a canonical reply matching the current state. Older
 * pairs beyond that anchor belong to a previous state epoch.
 *
 * This is derived purely from the message list and current state, so undo,
 * truncation, and repair replay all see the same count without a separate
 * mutable counter.
 */
export function greetingStreak(messages: readonly Record<string, any>[]): number {
  if (!messages?.length) return 0;
  const canonical = canonicalPongReply().trim();
  let count = 0;
  let anchored = false;
  // Walk backward: the last message is the current user greeting.
  // Consecutive pattern: user(greet) ← assistant(pong) ← user(greet) ← assistant(pong) ← …
  // Starting at the last user message, walk backward two at a time:
  //   the user message must be a greeting,
  //   the assistant message before it must be a pong reply,
  //   and a canonical reply in the current state must anchor the chain.
  let i = messages.length - 1;
  while (i >= 1) {
    const userMsg = messages[i];
    const assistantMsg = messages[i - 1];
    if (!userMsg || !assistantMsg) break;
    if (userMsg.role !== 'user' || assistantMsg.role !== 'assistant') break;
    if (!isGreeting(textContent(userMsg))) break;
    const pongText = stripHarnessRef(textContent(assistantMsg)).trim();
    if (!pongText.startsWith('pong.')) break;
    if (pongText === canonical) {
      // Canonical reply for the current state anchors the streak. Older pairs
      // beyond it belong to a previous epoch, so stop here.
      count += 1;
      anchored = true;
      break;
    }
    if (GREETING_LADDER.indexOf(pongText) >= 1) {
      count += 1;
      i -= 2;
      continue;
    }
    // A stale canonical reply (state moved) or an unrecognised pong reply:
    // the current streak cannot be proven, so reset.
    return 0;
  }
  return anchored ? count : 0;
}

/**
 * How many consecutive prior user turns match the current user input,
 * ignoring assistant/tool messages between them and opencode's `@N@` tail.
 * Returns 0 on the first occurrence, 1 when the same input was sent once
 * before, and so on. Pure history inspection; never stores a counter.
 */
export function repeatStreak(messages: readonly Record<string, any>[]): number {
  if (!messages?.length) return 0;
  let baseline: string | null = null;
  let streak = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const text = stripHarnessRef(textContent(m)).trim();
    if (!text) continue;
    if (baseline === null) {
      baseline = text;
    } else if (text === baseline) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * A short, neutral, non-escalating note for a repeated side-effect-free
 * request. It describes the turn only; it says nothing about the user.
 */
export function repeatInputNote(streak: unknown): string {
  const n = Number(streak);
  if (!Number.isFinite(n) || n < 1) return '';
  if (n === 1) return 'Same input as the previous turn; same result.';
  if (n === 2) return 'Same input again; same result.';
  return 'Same input and result; send a different request when you are ready.';
}

function textContent(m: Record<string, any>): string {
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : String(p?.text ?? p?.content ?? ''))).filter(Boolean).join('\n');
  if (c && typeof c === 'object') return String(c.text ?? c.content ?? '');
  return '';
}
import { contextOf, describeContext, describeBudget } from './context.js';
import { answerCodeQuestion, looksLikeCodeQuestion } from './code-intel.js';
import { modelSwitchAdvice } from './harness.js';
import { isChineseQuestionProse, replyLocale } from './i18n.js';
import type { Change, Hunk, Op, Opts, UpdateOp } from './types.js';

/** What a natural-language command resolves to: ops, a direct tool, or a reply. */
export interface IntentResult {
  ops: Op[];
  directTool: { kind: string; values: Record<string, unknown> } | null;
  reply: string | null;
  intent: string;
  warnings?: string[];
}

export { shellVerdict };

// Deterministic nearest-intent lookup: the unknown bucket should suggest, not shrug.
const INTENT_WORDS = [
  'apply', 'run', 'read', 'list', 'grep', 'create', 'delete', 'rename',
  'replace', 'undo', 'help', 'calc', 'recover', 'audit', 'normalize', 'review', 'parse',
];

const SUGGESTIONS: Record<string, string> = {
  apply: 'paste the diff itself (unified / git / *** Begin Patch / SEARCH-REPLACE) and I will turn it into edits',
  run: 'say `run <command>`; only the first line is executed',
  calc: 'say `calc <expression>`, or just type a full expression like `2 + 3 * (4 - 1)` — exact, deterministic, no floats',
  read: 'say `read <path>`',
  list: 'say `list <glob>`',
  grep: 'say `grep for <text>`',
  create: 'say `create file <path>`',
  delete: 'say `delete file <path>`',
  rename: 'say `rename <a> to <b>`',
  replace: 'say `replace "old" with "new"` (searches the repo) or `replace "old" with "new" in <path|dir|glob>`, or `replace all …`',
  undo: 'say `undo` (last applied patch), `undo the last 3 edits`, or `revert <path>`',
  memory: 'say `memory` to see what I remember, `compact memory` to prune one-offs',
  compact: 'say `compact memory` to drop expired one-off notes and duplicates',
  context: 'say `context` to see the token budget of this conversation',
  help: 'say `help` for the full command list',
  recover: 'run `thaum recover --root .`',
  audit: 'run `thaum audit --root .`',
  normalize: 'run `thaum normalize <file>`',
  review: 'run `thaum review <patch>`',
  parse: 'run `thaum parse <patch>`',
};

function editDistance(a: unknown, b: unknown): number {
  let s = String(a);
  let t = String(b);
  if (s === t) return 0;
  if (s.length < t.length) [s, t] = [t, s];
  if (t.length === 0) return s.length;

  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  let curr = new Array<number>(t.length + 1);

  for (let i = 1; i <= s.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }

  return prev[t.length];
}

const MAX_DISTANCE = 2;

function nearestIntent(word: unknown): string | null {
  if (typeof word !== 'string') return null;
  const w = word.trim().toLowerCase();
  if (w.length < 3) return null;

  let best: { intent: string; distance: number } | null = null;

  for (const intent of INTENT_WORDS) {
    const limit = best ? best.distance - 1 : MAX_DISTANCE;
    if (Math.abs(w.length - intent.length) > limit) continue;

    const distance = editDistance(w, intent);
    if (distance === 0) return intent;
    if (distance <= MAX_DISTANCE && (!best || distance < best.distance)) {
      best = { intent, distance };
    }
  }

  return best?.intent ?? null;
}

function runCommand(cmd: unknown): IntentResult {
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return { ops: [], directTool: null, reply: 'No command provided.', intent: 'blocked' };
  }

  const command = cmd.trim();
  const auth = authRequiringCommand(command);
  const verdict = shellVerdict(command);

  if (verdict) {
    const authNote = auth
      ? ` This command needs authentication (${auth.action}); credentials belong in your own shell or CI — see \`how do I authenticate?\`. I never read or pass tokens.`
      : '';
    const networkNote = /network/i.test(verdict)
      ? ' Network commands are not run by default (enable shellAllowNetwork / SYMBOLIC_SHELL_ALLOW_NETWORK=1 if you really need it); for connection failures ask `network help`.'
      : '';
    const reason = verdict.replace(/\.$/, '');
    return {
      ops: [],
      directTool: null,
      reply: `Refusing: ${reason}.${authNote}${networkNote}`,
      intent: 'blocked',
    };
  }

  return {
    ops: [],
    directTool: { kind: 'bash', values: { command } },
    reply: null,
    intent: 'run-command',
    ...(auth && {
      warnings: [
        `This command needs authentication (${auth.action}); make sure you are logged in or the token is set in your environment. I never read or pass credentials.`,
      ],
    }),
  };
}

export const HELP = [
  'Paste a diff and I turn it into edits — no model, no guessing.',
  '',
  'Accepted: unified diff · git diff · *** Begin Patch · SEARCH/REPLACE · a bare hunk',
  '',
  'Files and search',
  '  read <path> [lines A-B] · list <glob> · ls [dir] · grep for <text> [in <path|glob>]',
  '  create file <path> · append to <path> with content: … · delete file <path> · rename <a> to <b>',
  'Code facts (symbolic, evidence-backed)',
  '  where is <symbol> defined? · value/type/signature? · references? · callers/dependents? · call graph? · data flow?',
  '  duplicates? · exports/imports? · change impact? · tests? · dead code? · which implementation does <call> resolve to?',
  'Web/planning/repo',
  '  fetch <url> [as markdown|text|html] · web search for <query>',
  '  todo <item>; <item> · repo status · what changed? · tech stack',
  'Changing content',
  '  replace "old" with "new"                       (whole repo)',
  '  replace "old" with "new" in <path|dir|glob>',
  '  replace all "old" with "new" [in <path|dir|glob>]',
  '  apply the same edit to <path>                 (reuse the last change)',
  '  run <cmd>',
  'Arithmetic (exact, deterministic — BigInt rationals, no floats)',
  'calc <expr> or phrase it: "what is 15% of 200?" · "calculate 2^10" · 1 / 3',
  'ints, decimals, + - * / % ^, parentheses, unary +/-',
  'trailing ? / = / =? (＝／？ ok), 等于几 / 等于多少, or expr = value',
  '',
  'Undo, memory, context',
  '  undo                                          (the last applied patch)',
  '  undo the last 3 edits · revert <path>',
  '  memory · compact memory · context',
  '',
  'A hunk without a `File: <path>` header is located by content; several matches → I ask, never guess.',
].join('\n');

/** Shown when a request is beyond the symbolic engine's contract. */
export const MODEL_SWITCH_HINT =
  'For open-ended reasoning, explanation, summarization or generation, switch to a connectionist model with `/model` (for example a normal chat model in your harness), then come back here for diffs, commands and exact arithmetic.';

const NON_REASONING = [
  "I'm a symbolic endpoint, not a reasoning model: I don't explain, summarize or invent code.",
  'I translate diffs and short imperative commands into harness tool calls, and evaluate bounded arithmetic expressions exactly (BigInt rationals, no floats).',
  'Paste a patch or a `calc` expression, or say `help` for the supported commands.',
  MODEL_SWITCH_HINT,
].join(' ');

const NON_REASONING_ZH =
  '我是符号引擎，不是推理模型（not a reasoning model）：我不做解释、总结或凭空生成代码。我会把 diff 和短的命令式请求转换成 harness 工具调用，并精确计算有界算术表达式（BigInt 有理数，不用浮点）。请粘贴补丁或 `calc` 表达式，或者说 `help` 查看支持的命令。要用开放式推理、解释、总结或生成，请用 `/model` 切换到联结主义模型（connectionist model）。';

const BEYOND_ENGINE_REPLY_ZH =
  '这个任务超出了符号引擎的能力（beyond this symbolic engine）——我不是推理模型，不负责解释想法、总结文章、翻译、头脑风暴或创作内容。相关任务请用 `/model` 切换到联结主义模型（connectionist model）；我仍然可以处理 diff、简短命令式文件操作和精确算术——输入 `help` 查看支持的命令。';

/** The non-reasoning reply plus concrete harness/model advice read from config. */
export function nonReasoningReply(opts: Opts = {}, userText?: unknown): string {
  const locale = replyLocale(opts, userText);
  return `${locale === 'zhcn' ? NON_REASONING_ZH : NON_REASONING} ${modelSwitchAdvice(opts, userText)}`;
}

const BEYOND_ENGINE_TASK = /^(?:write|compose|draft|translate|summari[sz]e|rewrite|paraphrase|brainstorm|generate|create a|make a|explain|describe|analy[sz]e|critique|debug|design|suggest|recommend|compare|discuss|answer|tell me about|help me (?:understand|write|design))\b/i;

const BEYOND_ENGINE_ZH = /^(?:请)?(?:帮我)?(?:解释|说明|总结|概括|翻译|写|创作|分析|点评|讨论|回答|设计|推荐|比较|润色|改写)/u;

/** Does this input ask for a task a symbolic engine cannot do (prose/reasoning)? */
export function looksBeyondEngine(input: unknown): boolean {
  const text = String(input ?? '').trim();
  if (!text) return false;
  if (/^(?:todo|todos|plan|tasks?|run|execute|replace|create|delete|read|grep|list|write|edit|publish|help|undo)\b/i.test(text)) {
    // "write a poem" is prose, "write file x" was already handled elsewhere;
    // still treat "write <prose>" as beyond the engine when it is not a file.
    if (!/\b(?:file|diff|patch|test|code)\b/i.test(text) && /^(?:write|compose|draft)\b/i.test(text)) return true;
    return false;
  }
  if (BEYOND_ENGINE_TASK.test(text) || BEYOND_ENGINE_ZH.test(text)) return true;
  if (/^(?:what|why|how|who|when|where|which)\b/i.test(text) && !/\b(?:file|line|path|command|tool|compiler|language|version|error|network|proxy|dns|test command|tech stack)\b/i.test(text)) return true;
  return false;
}

/** Reply for a task beyond the symbolic engine, pointing at `/model`. */
export function beyondEngineReply(opts: Opts = {}, userText?: unknown): string {
  const locale = replyLocale(opts, userText);
  if (locale === 'zhcn') {
    return [BEYOND_ENGINE_REPLY_ZH, modelSwitchAdvice(opts, userText)].join(' ');
  }
  return [
    "That task is beyond this symbolic engine — I'm not a reasoning model: I don't explain ideas, summarize prose, translate, brainstorm or write creative content.",
    MODEL_SWITCH_HINT,
    modelSwitchAdvice(opts, userText),
    'I can still help with diffs, short imperative file commands and exact arithmetic — say `help` for those.',
  ].join(' ');
}

export const TODO_GUIDE = [
  'The `todo` command turns a short list into a harness `todowrite` call so a multi-step task is tracked where the user can see it.',
  '',
  'Syntax',
  '  todo <task>; <task>; ...        — semicolons, commas, newlines or numbered lines separate items',
  '  todo help (or a bare `todo`)    — shows this guide',
  '',
  'Optional tags on each item:',
  '  status:   [ ] / [pending] (default)   [x] / [done] / [completed]   [~] / [doing] / [in_progress]   [-] / [cancelled]',
  '  priority: !high / !medium / !low  (also [high] or (low)); default is medium',
  '  Markdown checkboxes work too: `- [x] write tests`',
  '',
  'Examples',
  '  todo read the failing test; fix the parser; run npm test',
  '  todo [done] write tests; [~] update docs !high; !low add changelog',
  '  todo 1. inspect the diff  2. edit src/app.js !high  3. verify',
  '',
  'Tips',
  '- Keep each item one concrete, checkable step; update the plan by sending the full list again with changed tags.',
  '- Use it before a multi-file change so the plan travels with the conversation.',
  '- Your harness needs a todo tool (opencode exposes `todowrite`); if it is missing I will say which tool is unavailable.',
].join('\n');

export interface TodoItem {
  content: string;
  status: string;
  priority: string;
}

/** Parse one todo item, including optional status/priority tags. */
export function parseTodoItem(raw: unknown): TodoItem | null {
  let s = String(raw ?? '').replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').trim();
  if (!s) return null;
  let status = 'pending';
  let priority = 'medium';

  const applyStatus = (word: string): boolean => {
    if (/^(?:done|completed|complete|finished)$/.test(word)) { status = 'completed'; return true; }
    if (/^(?:pending|todo|open)$/.test(word)) { status = 'pending'; return true; }
    if (/^(?:in[_-]?progress|doing|started|active)$/.test(word)) { status = 'in_progress'; return true; }
    if (/^(?:cancelled|canceled)$/.test(word)) { status = 'cancelled'; return true; }
    return false;
  };
  const applyPriority = (word: string): boolean => {
    if (/^(?:high|urgent|p1)$/.test(word)) { priority = 'high'; return true; }
    if (/^(?:medium|normal|p2)$/.test(word)) { priority = 'medium'; return true; }
    if (/^(?:low|p3)$/.test(word)) { priority = 'low'; return true; }
    return false;
  };
  const zhStatus = (word: string): boolean => {
    if (word === '已完成' || word === '完成' || word === '已办') { status = 'completed'; return true; }
    if (word === '进行中' || word === '在做') { status = 'in_progress'; return true; }
    if (word === '待办' || word === '未开始') { status = 'pending'; return true; }
    if (word === '已取消' || word === '取消') { status = 'cancelled'; return true; }
    return false;
  };
  const zhPriority = (word: string): boolean => {
    if (word === '高') { priority = 'high'; return true; }
    if (word === '中') { priority = 'medium'; return true; }
    if (word === '低') { priority = 'low'; return true; }
    return false;
  };
  /** Markdown checkbox: `[ ]`, `[x]`, `[~]`, `[-]`. */
  const checkbox = /^\[([ xX~\-]?)\]\s+/.exec(s);
  if (checkbox) {
    const mark = checkbox[1] || '';
    if (/[xX]/.test(mark)) status = 'completed';
    else if (mark === '~') status = 'in_progress';
    else if (mark === '-') status = 'cancelled';
    s = s.slice(checkbox[0].length).trim();
  }

  const takeLeadingTag = (): boolean => {
    const m = /^(?:\[([A-Za-z_-]+)\]|\((high|medium|low|urgent)\)|!(high|medium|low|urgent)(?![A-Za-z])|【(已完成|完成|进行中|待办|未开始|已取消|取消)】|！(高|中|低))\s*/.exec(s);
    if (!m) return false;
    const word = (m[1] || m[2] || m[3] || '').toLowerCase();
    const ok = m[4] ? zhStatus(m[4]) : m[5] ? zhPriority(m[5]) : (applyStatus(word) || applyPriority(word));
    if (!ok) return false;
    s = s.slice(m[0].length).trim();
    return true;
  };
  const takeTrailingTag = (): boolean => {
    const m = /\s*(?:\[([A-Za-z_-]+)\]|\((high|medium|low|urgent)\)|!(high|medium|low|urgent)(?![A-Za-z])|【(已完成|完成|进行中|待办|未开始|已取消|取消)】|！(高|中|低))\s*$/.exec(s);
    if (!m) return false;
    const word = (m[1] || m[2] || m[3] || '').toLowerCase();
    const ok = m[4] ? zhStatus(m[4]) : m[5] ? zhPriority(m[5]) : (applyStatus(word) || applyPriority(word));
    if (!ok) return false;
    s = s.slice(0, m.index).trim();
    return true;
  };
  const zhLead = /^(已完成|完成|进行中|待办|未开始|已取消|取消)(?:[:：]|\s+)\s*/.exec(s);
  if (zhLead) {
    zhStatus(zhLead[1]!);
    s = s.slice(zhLead[0].length).trim();
  }

  let guard = 0;
  while (guard < 6 && s && takeLeadingTag()) guard += 1;
  guard = 0;
  while (guard < 6 && s && takeTrailingTag()) guard += 1;
  if (!s) return null;
  return { content: s, status, priority };
}

const IDENTITY_REPLY =
  "I'm Thaum — a deterministic, zero-model symbolic engine. I don't sample or guess: I turn diffs and short commands into real harness tool calls, anchor edits against real bytes, and evaluate arithmetic exactly. Say `help` to see what I can do.";

const CAPABILITIES_REPLY = [
  'I can work on diffs and small coding tasks deterministically:',
  '- apply unified/git diffs, *** Begin Patch, SEARCH/REPLACE and bare hunks (asking when the target is ambiguous)',
  '- replace, create, append, rename or delete files and locate pathless edits by content',
  '- read/list/grep/find, run safe commands, plan todos, fetch URLs and search the web',
  '- undo/revert earlier edits, remember session facts, and answer project questions from manifest files',
  '- detect the system environment and installed compilers/tools, and guide publishing (npm, crates.io, PyPI, …), releases and authentication',
  '- evaluate exact arithmetic (fractions, percentages, powers) — even phrased as a question like "what is 15% of 200?"',
  '- for open-ended reasoning, explanation or writing, switch to a connectionist model with `/model`',
  'Say `help` for the full command list.',
].join('\n');

const THANKS_REPLY = "You're welcome. Send the next diff or command whenever you're ready.";
const BYE_REPLY = 'Bye for now.';

const IDENTITY_RE = /^(?:who\s+are\s+you|what\s+are\s+you|what\s+is\s+your\s+name|what(?:['’]s|\s+is)\s+your\s+name|introduce\s+yourself|你是谁|你叫什么(?:名字)?|介绍一下你自己)[?.!。！？\s]*$/iu;
const CAPABILITIES_RE = /^(?:what\s+can\s+you\s+do|what\s+do\s+you\s+do|what\s+are\s+you\s+able\s+to\s+do|what\s+can\s+you\s+help\s+(?:me\s+)?with|your\s+(?:capabilities|features|abilities)|how\s+can\s+you\s+help(?:\s+me)?|你能做什么|你会什么|你有什么功能|你能帮我做什么)[?.!。！？\s]*$/iu;
const THANKS_RE = /^(?:thanks|thank\s+you|thx|ty|cheers|appreciate\s+it|much\s+appreciated|谢谢|多谢|感谢)(?:\s+(?:a\s+lot|so\s+much|very\s+much))?[?.!。！？\s]*$/iu;
const BYE_RE = /^(?:bye|goodbye|see\s+you|see\s+ya|later|good\s*night|再见|拜拜)[?.!。！？\s]*$/iu;

/** Human-readable description of one language, from lexical facts only. */
function describeLanguage(path: string, info: LanguageInfo): string {
  let out = `${path}: ${info.name}`;
  if (info.extension) out += ` (${info.extension.startsWith('.') ? info.extension : `.${info.extension}`})`;
  out += '.';
  const comments: string[] = [];
  if (info.lineComments.length) comments.push(`line ${info.lineComments.map((c) => `\`${c}\``).join(' / ')}`);
  if (info.blockComments.length) comments.push(`block ${info.blockComments.map(([a, b]) => `\`${a}…${b}\``).join(' / ')}`);
  if (comments.length) out += ` Comments: ${comments.join(', ')}.`;
  if (info.indentSignificant) out += ' Indentation is significant.';
  if (info.testRunner) out += ` Usual test runner: ${info.testRunner}.`;
  return out;
}

/** Patterns for "apply the same edit to <path>" / "do the same in <path>". */
const REUSE_TARGET_RES: RegExp[] = [
  /^(?:please\s+)?(?:apply|use|reuse|repeat|do|make|copy)\s+(?:the\s+)?(?:same(?:\s+(?:edit|change|patch|thing|replacement|replace))?|previous\s+(?:edit|change|patch)|last\s+(?:edit|change|patch))\s+(?:to|in|on|for)\s+(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\s*[.!]?$/i,
  /^(?:please\s+)?(?:repeat\s+(?:that|it)|(?:the\s+)?same\s+(?:edit|change|patch))\s+(?:to|in|on|for)\s+(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\s*[.!]?$/i,
  /^(?:请)?(?:把)?(?:同样的|相同的)(?:修改|改动|编辑|替换)(?:也)?(?:应用|用|做)?(?:到|在|给)\s*(?:文件)?([^\s，。]+?)(?:里|中|上)?[。.!！]*$/u,
  /^(?:请)?(?:在|对|给)\s*([^\s，。]+?)\s*(?:里|中|上)?(?:也)?(?:做|应用|执行)(?:同样的|相同的)(?:修改|改动|编辑|替换)[。.!！]*$/u,
];
const REUSE_NO_TARGET_RES: RegExp[] = [
  /^(?:please\s+)?(?:apply|do|reuse|repeat)\s+(?:the\s+)?(?:same(?:\s+(?:edit|change|patch|thing))?|previous\s+edit|last\s+edit)(?:\s+again)?\s*[.!]?$/i,
  /^(?:请)?(?:做)?(?:同样的|相同的)(?:修改|改动|编辑)(?:吧)?[。.!！]?$/u,
];

/**
 * Reuse the hunks of the most recent patch on a new target file. The hunks
 * are copied verbatim and re-anchored by the normal pipeline, so a target that
 * does not contain the old text is reported honestly instead of guessed.
 */
function parseReuseIntent(text: string): IntentResult | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let target: string | null = null;
  for (const re of REUSE_TARGET_RES) {
    const m = re.exec(trimmed);
    if (m) { target = unquote(m[2] ?? m[1]); if (target) break; }
  }
  if (!target && !REUSE_NO_TARGET_RES.some((re) => re.test(trimmed))) return null;
  const prev = lastApplied() || lastConfirmed();
  const ops = prev ? undoTargets(prev).ops : [];
  const hunks: Hunk[] = [];
  for (const op of ops) {
    if (op.kind === 'update') {
      for (const h of op.hunks || []) hunks.push(h);
    }
  }
  if (!hunks.length) {
    return {
      ops: [], directTool: null, intent: 'reuse-previous-edit',
      reply: 'There is no previous edit to reuse yet. Send a diff or a `replace …` command first, then ask me to apply the same change to another file.',
    };
  }
  if (!target) {
    return {
      ops: [], directTool: null, intent: 'reuse-previous-edit',
      reply: 'Which file should get the same change? Name it, for example: `apply the same edit to src/b.ts`.',
    };
  }
  const sources = [...new Set(ops.filter((o) => o.kind === 'update').map((o) => o.kind === 'update' ? String(o.path ?? '') : '').filter(Boolean))];
  const note = sources.length ? `same change as ${sources.join(', ')} -> ${target}` : undefined;
  return {
    ops: [{
      kind: 'update',
      path: target,
      hunks,
      intent: 'reuse-previous-edit',
      ...(note ? { note } : {}),
    }],
    directTool: null,
    reply: null,
    intent: 'reuse-previous-edit',
  };
}

/** Full help, or just the sections whose text mentions the requested topic. */
export function helpFor(input: unknown): string {
  const raw = String(input ?? '');
  const topic = raw.replace(/^(?:please\s+)?(?:help|usage|\?)\b/i, '').trim().toLowerCase();
  if (!topic) return HELP;
  const sections = HELP.split('\n\n');
  const matched = sections.filter((section) => section.toLowerCase().includes(topic));
  if (matched.length) return matched.join('\n\n');
  return `No help section matches "${topic}".\n\n${HELP}`;
}

function unquote(s: unknown): string {
  const t = String(s || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('`') && t.endsWith('`'))) {
    return t.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  }
  return t;
}

function linesOf(s: unknown): string[] {
  return String(s).split('\n');
}

/** Quote a path for a shell argument when it needs it; safe bare paths stay bare. */
function shellQuote(s: unknown): string {
  const t = String(s);
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(t)) return t;
  return `'${t.replace(/'/g, `'\\''`)}'`;
}

/** Read one quoted argument (the whole string is the quote pair), or null. */
function takeQuoted(s: unknown): { value: string; rest: string } | null {
  const t = String(s).replace(/^\s+/, '');
  const q = t[0];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  for (let i = 1; i < t.length; i += 1) {
    if (t[i] === '\\') { i += 1; continue; }
    if (t[i] === q) return { value: unquote(t.slice(0, i + 1)), rest: t.slice(i + 1) };
  }
  return null;
}

// "everywhere", "across the repo", "in all files" … the whole repository.
const REPO_SCOPE = /\s+(?:everywhere|globally|repo-wide|across\s+(?:the\s+)?(?:repo(?:sitory)?|project|codebase)|throughout\s+(?:the\s+)?(?:repo(?:sitory)?|project|codebase)|in\s+(?:the\s+)?(?:whole\s+|entire\s+)?(?:repo(?:sitory)?|project|codebase)|in\s+all\s+files)\s*$/i;

// " in src/a.js", " in the file src/a.js", " in src/", " in **/*.ts"
const TARGET = /\s+in\s+(?:the\s+)?(?:(?:file|files|dir(?:ectory)?|folder|path)\s+)?([`"']?[^\s`"']+[`"']?)\s*$/i;

/**
 * Split the trailing " in <target>" / " everywhere" marker off the replacement
 * text. The marker is the *last* one, so a replacement that itself contains
 * " in " keeps it.
 */
function splitScope(s: unknown): { text: string; target: string; repo: boolean } {
  const text = String(s);
  const repo = REPO_SCOPE.exec(text);
  if (repo) return { text: text.slice(0, repo.index), target: '', repo: true };
  const m = TARGET.exec(text);
  if (m) return { text: text.slice(0, m.index), target: unquote(m[1]), repo: false };
  return { text, target: '', repo: false };
}

const looksLikeDir = (target: string, base: string = process.cwd()): boolean => {
  if (/\/$/.test(target)) return true;
  if (/[.*?[]/.test(target)) return false;
  if (/\.[A-Za-z0-9_-]{1,10}$/.test(target.split('/').pop() || '')) return false;
  // An extension-less name that exists as a file (Makefile, LICENSE) is a file,
  // not a directory: "replace ... in Makefile" must target it directly.
  try {
    if (existsSync(resolve(base, target))) return false;
  } catch { /* ignore unreadable base */ }
  return true;
};

/**
 * `append "line" to src/a.js` or `append to src/a.js with content: ...`.
 * The result is an update op whose hunk is an end-of-file append, so the same
 * anchoring and planning path handles it as any other edit.
 */
function parseAppendIntent(_text: string, first: string, rest: string): IntentResult | null {
  const head = /^(?:please\s+)?append\s+([\s\S]+)$/i.exec(first.trim());
  if (!head) return null;
  const body = head[1].trim();
  let path: string | null = null;
  let content = '';

  const targetFrom = (tail: string): string | null => {
    const m = /^to\s+(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\s*$/i.exec(tail.trim());
    return m ? (m[2] ?? null) : null;
  };
  const parsePathHead = (text: string): { path: string; tail: string } | null => {
    const m = /^(?:to\s+|(?:the\s+)?file\s+)?([`"']?)([^\s`"']+)\1(?:\s+([\s\S]*))?$/i.exec(text);
    if (!m) return null;
    return { path: m[2] ?? '', tail: (m[3] || '').trim() };
  };

  // Form A: append <quoted text> to <path>
  const quoted = takeQuoted(body);
  if (quoted) {
    const to = targetFrom(quoted.rest);
    if (to) {
      path = to;
      content = quoted.value;
    }
  }
  // Form B: append to <path> [with content: ...] (inline or following lines)
  if (!path && (body.startsWith('to ') || !/\s+to\s+/i.test(body) || /^(?:the\s+)?file\s+/i.test(body))) {
    const parsed = parsePathHead(body);
    if (parsed && parsed.path) {
      path = parsed.path;
      const tail = parsed.tail.replace(
        /^(?:with\s+(?:the\s+)?(?:following\s+)?(?:content|text|lines?)?|content|text|lines?)\s*:?\s*/i,
        '',
      );
      content = tail || rest;
    }
  }
  // Form A without quotes: append <text> to <path>
  if (!path) {
    const m = /^(?:.*?)\s+to\s+(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\s*$/i.exec(body);
    if (m) {
      path = m[2] ?? null;
      content = body.slice(0, m.index).trim();
    }
  }
  if (!path || !content || !content.trim()) return null;
  const bodyText = content.endsWith('\n') ? content.slice(0, -1) : content;
  const changes: Change[] = bodyText.split('\n').map((t) => ({ type: 'add', text: t } as Change));
  return {
    ops: [{
      kind: 'update',
      path,
      hunks: [{ changes, header: null, startOld: null, startNew: null, atEof: true }],
    }],
    directTool: null,
    reply: null,
    intent: 'append-file',
  };
}

/** Parse `lines 10-20` / `line 10` / `from line 10` read suffixes. */
function parseReadRange(rest: string): { offset?: number; limit?: number } | null {
  const t = String(rest || '').trim();
  if (!t) return null;
  let m = /^(?:(?:lines?|from\s+line|starting\s+(?:at\s+)?line)\s*)?(\d+)\s*(?:-|\.\.|to|through)\s*(\d+)\b/i.exec(t);
  if (m) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start >= 1 && end >= start) return { offset: start, limit: end - start + 1 };
    return null;
  }
  m = /^(?:from\s+)?(?:lines?|line)\s+(\d+)\b/i.exec(t) || /^from\s+(\d+)\b/i.exec(t);
  if (m) {
    const start = Number(m[1]);
    if (start >= 1) return { offset: start };
  }
  return null;
}

const GLOB_CHARS = /[*?[]/;

/** Split `grep for <pattern> [in <target>] [include <glob>]`. */
function parseSearchIntent(first: string): IntentResult | null {
  const grepMatch = /^(?:please\s+)?(?:grep\s+for|search\s+for|find\s+text)\s+([\s\S]+)$/i.exec(first.trim());
  if (grepMatch) {
    const body = grepMatch[1].trim();
    let pattern = '';
    let tail = '';
    const quoted = takeQuoted(body);
    if (quoted) {
      pattern = quoted.value;
      tail = quoted.rest.trim();
    } else {
      // Peel up to two trailing scope clauses ("in src/", "include *.ts"), in
      // either order, leaving the pattern in front.
      let rest = body;
      const tails: string[] = [];
      for (let n = 0; n < 2; n += 1) {
        const marker = /\s+(in|include)\s+(?:the\s+)?(?:file|files|dir(?:ectory)?|folder|path)?\s*(?:matching\s+)?([`"']?)([^\s`"']+)\2\s*$/i.exec(rest);
        if (!marker) break;
        tails.unshift(rest.slice(marker.index).trim());
        rest = rest.slice(0, marker.index).trim();
      }
      pattern = rest;
      tail = tails.join(' ');
    }
    if (!pattern) return null;
    const values: Record<string, unknown> = { pattern };
    if (tail) {
      const inM = /\bin\s+(?:the\s+)?(?:file|files|dir(?:ectory)?|folder|path)?\s*(?:matching\s+)?([`"']?)([^\s`"']+)\1/i.exec(tail);
      const incM = /\binclude\s+(?:files?\s+)?(?:matching\s+)?([`"']?)([^\s`"']+)\1/i.exec(tail);
      const target = inM ? unquote(inM[2]) : incM ? unquote(incM[2]) : '';
      const include = incM ? unquote(incM[2]) : '';
      if (target) {
        if (GLOB_CHARS.test(target)) values.include = target;
        else values.path = target;
      }
      if (include) values.include = include;
    }
    return {
      ops: [],
      directTool: { kind: 'grep', values },
      reply: null,
      intent: 'grep',
    };
  }
  const listMatch = /^(?:please\s+)?(?:list|glob|find\s+files?)\s+([\s\S]+)$/i.exec(first.trim());
  if (listMatch) {
    const pattern = unquote(listMatch[1]);
    if (!pattern) return null;
    return {
      ops: [],
      directTool: { kind: 'glob', values: { pattern } },
      reply: null,
      intent: 'glob',
    };
  }
  return null;
}

/**
 * `replace` / `replace all` in every shape we accept:
 *
 *   replace "old" with "new" in src/a.js
 *   replace all "old" with "new"                     (whole repository)
 *   replace every occurrence of "old" with "new" in src/**\/*.ts
 *   replace "old" -> "new" everywhere
 *   substitute "old" by "new" in src/parser/
 *
 * A command without a single file target is an *unresolved* op: the resolver
 * locates the occurrences across the repository and asks when several files
 * match.
 */
export function parseReplace(text: unknown, base: string = process.cwd()): IntentResult | null {
  const head = /^(?:please\s+)?(?:replace|substitute|swap|change)\s+([\s\S]+)$/i.exec(stripHarnessRef(text).trim());
  if (!head) return null;
  let body = head[1].trim();

  let replaceAll = false;
  const allOf = /^(?:all|every|each|any)\s+(?:of\s+)?(?:the\s+)?(?:occurrences?|instances?|matches?|copies?)\s+(?:of\s+)?/i;
  if (allOf.test(body)) {
    replaceAll = true;
    body = body.replace(allOf, '');
  } else if (/^(?:all|every|each)\s+/i.test(body)) {
    replaceAll = true;
    body = body.replace(/^(?:all|every|each)\s+/i, '');
  }

  let old;
  let rest;
  const quotedOld = takeQuoted(body);
  if (quotedOld) {
    old = quotedOld.value;
    rest = quotedOld.rest.replace(/^\s*(?:with|to|by|->|=>|→|—>)\s*/i, '');
  } else {
    const sep = /\s+(?:with|to|by|->|=>|→|—>)\s+/i.exec(body);
    if (!sep) return null;
    old = body.slice(0, sep.index).trim();
    rest = body.slice(sep.index + sep[0].length);
  }
  rest = rest.replace(/^\s+/, '');
  if (!old.trim() || !rest.trim()) return null;

  let nw;
  let tail;
  const quotedNew = takeQuoted(rest);
  if (quotedNew) {
    nw = quotedNew.value;
    tail = splitScope(quotedNew.rest);
  } else {
    tail = splitScope(rest);
    nw = tail.text;
  }
  if (!nw.trim()) return null;

  const changes: Change[] = [
    ...linesOf(old).map((t) => ({ type: 'del', text: t } as Change)),
    ...linesOf(nw).map((t) => ({ type: 'add', text: t } as Change)),
  ];

  const target = tail.target;
  let path = null;
  let scope = null;
  if (target) {
    if (/[*?[]/.test(target)) scope = { glob: target.replace(/\\/g, '/').replace(/^\.\//, '') };
    else if (looksLikeDir(target, base)) scope = { dir: target.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\.\//, '') };
    else path = target;
  } else {
    // No target, or an explicit "everywhere" / "across the repo": the whole repo.
    scope = 'repo';
  }

  const op: UpdateOp = {
    kind: 'update',
    path,
    hunks: [{ changes, header: null, startOld: null, startNew: null }],
    replaceAll,
    // A plain replace has no line numbers, so a repeated needle is a real
    // question ("which occurrence?"), not something to guess at.
    askOccurrences: !replaceAll,
    intent: 'replace-text',
  };
  if (scope) op.scope = scope;
  if (!path) op.unresolved = true;

  return { ops: [op], directTool: null, reply: null, intent: 'replace-text' };
}

/** The request names no project directory: say so instead of guessing. */
export const NO_PROJECT_ROOT =
  "I can't determine the current project directory: this request has no Working directory in its environment and no X-Symbolic-Root. Include a Working directory in the system context, send X-Symbolic-Root, or start the server from the project directory.";

function noProjectRoot(): IntentResult {
  return { ops: [], directTool: null, reply: NO_PROJECT_ROOT, intent: 'no-project' };
}

/**
 * The directory repository-aware replies look at. An explicit root always
 * wins; otherwise the client's project directory (derived from the
 * conversation environment) is used. A request scoped to the server never
 * falls back to the service's own cwd, so a question about the user's project
 * is never answered with this package's manifests.
 */
function projectRootOf(opts: Opts): string | null {
  if (opts.root) return String(opts.root);
  if (opts.projectRoot) return String(opts.projectRoot);
  if (opts.rootUnavailable) return null;
  return process.cwd();
}

/**
 * @param {string|{text:string,lines:string[]}} input normalized payload
 * @returns {{ops:Array, directTool:?object, reply:?string, intent:string}}
 */
export function parseIntent(input: string | { text?: string; lines?: string[] }, opts: Opts = {}): IntentResult {
  const rawText = typeof input === 'string' ? input : (input?.text ?? '');
  const text = stripHarnessRef(rawText);
  let lines: string[];
  if (typeof input === 'string') {
    lines = text.split('\n');
  } else if (Array.isArray(input?.lines)) {
    const joined = input.lines.join('\n');
    const clean = stripHarnessRef(joined);
    lines = clean === joined ? input.lines.slice() : clean.split('\n');
  } else {
    lines = text.split('\n');
  }
  const firstIdx = Math.max(0, lines.findIndex((l) => l.trim()));
  const first = (lines[firstIdx] || '').trim();
  const rest = lines.slice(firstIdx + 1).join('\n');
  const repeatNote = repeatInputNote(opts.repeatStreak);
  const withRepeat = (reply: string): string => (repeatNote ? `${reply}\n\n${repeatNote}` : reply);

  let m;

  if (isGreeting(text)) {
    const streak: number = opts.greetingStreak ?? 0;
    // Index 0 = first greeting: canonical full reply with the state summary.
    // Index 1..: progressively drier plain-text ladder entries; no internal
    // state marker is exposed to the user.
    if (streak === 0) {
      return { ops: [], directTool: null, reply: canonicalPongReply(), intent: 'ping' };
    }
    const idx = Math.min(streak, GREETING_CAP);
    const dry = GREETING_LADDER[idx] || GREETING_LADDER[GREETING_CAP];
    return { ops: [], directTool: null, reply: dry, intent: 'ping' };
  }
  const compactKind = compactionPromptKind(text);
  if (compactKind) {
    return {
      ops: [],
      directTool: null,
      intent: 'compaction',
      reply: buildCompactionSummary([], compactKind, opts),
    };
  }
  if (/^(?:help|usage|\?)\b/i.test(first)) {
    return { ops: [], directTool: null, reply: withRepeat(helpFor(first)), intent: 'help' };
  }
  // Conversational turns: identity, capabilities, thanks and goodbye. Only a
  // whole-message match reaches here, so a command that merely starts with
  // "do" or "make" is never captured.
  const trimmedText = text.trim();
  if (IDENTITY_RE.test(trimmedText)) {
    return { ops: [], directTool: null, reply: IDENTITY_REPLY, intent: 'identity' };
  }
  if (CAPABILITIES_RE.test(trimmedText)) {
    const mention = passingToolMention('general');
    return {
      ops: [], directTool: null, intent: 'capabilities',
      reply: mention ? `${CAPABILITIES_REPLY}\n${mention}` : CAPABILITIES_REPLY,
    };
  }
  if (THANKS_RE.test(trimmedText)) {
    return { ops: [], directTool: null, reply: THANKS_REPLY, intent: 'thanks' };
  }
  if (BYE_RE.test(trimmedText)) {
    return { ops: [], directTool: null, reply: BYE_REPLY, intent: 'bye' };
  }
  if (/^(?:ok|okay|done|thanks|thank you|continue|go ahead|proceed|yes)\b/i.test(first)) {
    return { ops: [], directTool: null, reply: withRepeat('Ready for the next diff or command.'), intent: 'ack' };
  }
  if (/\b(?:undo|revert|roll ?back)\b/i.test(first)) {
    const session = opts.sessionId || 'default';
    // "undo the last 3 edits" / "undo 3"
    const countMatch = /\b(\d+)\s*(?:edits?|changes?|patches?)?\s*$/.exec(first)
      || /\b(?:undo|revert|roll ?back)\s+(\d+)\b/i.exec(first);
    const want = countMatch ? Math.max(1, Math.min(10, Number(countMatch[1]))) : 1;
    // "revert src/a.js" / "undo the change in test/b.js"
    const pathMatch = /\b([\w@.-]+(?:\/[\w@.-]+)*\.[a-z0-9]{1,10})\b/i.exec(
      first.replace(/^(?:please\s+)?(?:undo|revert|roll ?back)\b/i, ''),
    );
    const path = pathMatch ? pathMatch[1] : null;

    const patches = path
      ? recentConfirmed(12).filter((p) => (p.ops || []).some((o) => String(o.kind === 'move' ? o.from : o.path || '') === path))
      : recentConfirmed(want);

    if (!patches.length) {
      const last = lastConfirmed();
      const why = path
        ? `No confirmed patch touched \`${path}\`. Nothing was reversed.`
        : last
          ? 'That patch has nothing invertible to undo; send the reverse diff instead.'
          : 'No confirmed patch is available to undo. Apply a patch with verify on, or send the reverse diff.';
      return { ops: [], directTool: null, intent: 'undo', reply: why };
    }

    const reversedOps = [];
    for (const patch of patches) {
      // Only what landed is reversed. A patch of three hunks whose second one
      // was rejected must not be undone as a whole: the two that arrived are
      // reversed, and the one that never happened is left alone.
      const ops = undoTargets(patch).ops;
      const reversed = reverseOps(ops);
      reversedOps.push(...(reversed.ops || []));
    }
    if (!reversedOps.length) {
      const tag = patches[0].key ? String(patches[0].key).slice(0, 8) : 'unknown';
      return {
        ops: [], directTool: null, intent: 'undo',
        reply: `The patch ${tag} has no invertible operations — it may contain a whole-file write. Send the reverse diff instead.`,
      };
    }
    if (memorySize(session) && opts.memory !== false) {
      // One-off: it explains the next drawer of this turn, nothing more.
      describeMemory(session, 1);
    }
    return { ops: reversedOps, directTool: null, reply: null, intent: 'undo' };
  }

  // "what do you remember" / "memory"
  if (/^(?:what do you remember|memory|memories)\b/i.test(first)) {
    return {
      ops: [], directTool: null, intent: 'memory',
      reply: withRepeat(describeMemory(opts.sessionId || 'default')),
    };
  }

  // "compact memory" / "clean up memory" / "prune memories"
  if (/\b(?:compact|prune|clean ?up|forget|tidy)\b.*\bmemor|\bmemor(?:y|ies)\b.*\b(?:compact|prune|clean)/i.test(first)) {
    const report = compact({ session: opts.sessionId || 'default' });
    return { ops: [], directTool: null, intent: 'compact', reply: report.text };
  }

  // repository / VCS status (git or jj): reply from detection instead of
  // blindly running `git` in a jj-managed checkout.
  if (/^(?:repo(?:sitory)?|vcs|version control|git|jj)(?:\s+(?:status|info|state))?$/i.test(first)
    || /^(?:what|which)\s+(?:repo(?:sitory)?|vcs|version control)\b/i.test(first)
    || /^(?:仓库|版本控制|git|jj)(?:状态|信息)?$/u.test(first)) {
    const vcsRoot = projectRootOf(opts);
    if (!vcsRoot) return noProjectRoot();
    const vcs = detectVcs(vcsRoot);
    let reply = describeVcs(vcs);
    if (/^git\b/i.test(first) && vcs.kind === 'jj') {
      reply += ' This workspace is managed by jj; use `jj status` for full details.';
    } else if (/^jj\b/i.test(first) && vcs.kind === 'git') {
      reply += ' This workspace is managed by git; use `git status` for full details.';
    }
    return { ops: [], directTool: null, intent: 'vcs', reply: withRepeat(reply) };
  }

  // "context" / "how much context" / "token budget"
  if (/^(?:context|status|budget|tokens?)\b/i.test(first)) {
    const contextOpts = { ...opts, contextAccuracy: 'estimated' as const };
    const info = contextOf(Number(opts.inTokens) || 0, contextOpts, String(opts.modelId || 'symbolic-edit'));
    const vcsRoot = projectRootOf(opts);
    const repoLine = vcsRoot
      ? describeVcs(detectVcs(vcsRoot))
      : 'Repository: cannot determine the current project directory.';
    const mention = passingToolMention('view');
    return {
      ops: [],
      directTool: null,
      intent: 'context',
      reply: withRepeat(`${describeContext(info)}\n${describeBudget(info)}\n${repoLine}${mention ? `\n${mention}` : ''}`),
    };
  }

  // Working-tree review ("review my changes") uses local VCS metadata plus the
  // deterministic reviewer/API-impact/optimizer; no model tokens are spent.
  if (isReviewChangesQuestion(text)) {
    const reviewRoot = projectRootOf(opts);
    if (!reviewRoot) return noProjectRoot();
    const reviewed = reviewWorkingChanges(reviewRoot, opts, text);
    return {
      ops: [], directTool: null, intent: 'working-review',
      reply: withRepeat(reviewed.text),
      ...(reviewed.warnings.length ? { warnings: reviewed.warnings.slice(0, 8) } : {}),
    };
  }

  // Working-tree changes ("what changed?", "show uncommitted changes") are
  // answered from local VCS metadata, never guessed by a model.
  if (isChangesQuestion(text)) {
    const changesRoot = projectRootOf(opts);
    if (!changesRoot) return noProjectRoot();
    return {
      ops: [], directTool: null, intent: 'working-changes',
      reply: withRepeat(describeWorkingChanges(changesRoot, opts, text)),
    };
  }

  // Project questions answerable by reading the project's manifests verbatim
  // (package.json, tsconfig.json, Cargo.toml, …), rather than by inference or a
  // blanket non-reasoning refusal.
  // System environment and installed toolchains: "system info", "environment",
  // "which compilers are installed", "系统环境", "开发环境". Read-only PATH
  // inspection, no command execution.
  const envText = text.trim();
  const envQuestion = /^(?:system|sys|env|environment|machine|toolchain)(?:\s+(?:info|information|summary|environment|details|status|check))?[?.!]*$/i.test(envText)
    || /^(?:what|which)\s+(?:compilers?|toolchains?|runtimes?|languages?|tools?|package\s+managers?|dev(?:eloper)?\s+tools?|build\s+tools?)\s+(?:are\s+)?(?:installed|available|present)[?.!]*$/i.test(envText)
    || /^(?:what|which)\s+(?:compilers?|toolchains?|runtimes?|package\s+managers?)\s+(?:do\s+i\s+have|are\s+on\s+(?:my\s+)?path)[?.!]*$/i.test(envText)
    || /^(?:show|list|check|detect|describe|report|print)\s+(?:my\s+|the\s+)?(?:system\s+)?(?:environment|toolchain|toolchains|compilers?|installed\s+(?:tools|compilers?|runtimes?)|dev(?:eloper)?\s+tools?)[?.!]*$/i.test(envText)
    || /^(?:what(?:['’]s|\s+is)\s+installed(?:\s+here)?|what\s+tools\s+(?:do\s+i\s+have|are\s+installed|are\s+available)|installed\s+tools)[?.!]*$/i.test(envText)
    || /^(?:系统|开发|编程)?环境(?:信息|检测|检测一下)?$|^系统信息$|^(?:查看|检测|检查|列出)(?:一下)?(?:系统|开发)?环境$|^(?:装了|安装了)哪些(?:编译器|工具|运行时)$|^(?:什么|哪些)编译器(?:可用|已安装)?/u.test(envText);
  if (envQuestion) {
    return { ops: [], directTool: null, intent: 'environment', reply: withRepeat(describeEnvironment()) };
  }

  // Version bump / release preparation ("bump the version", "ship it").
  // Runs before the publishing guide: an explicit ship request prepares the
  // release files and spells out tag/push/publish, but never runs them.
  const releaseRequest = parseReleaseRequest(envText);
  if (releaseRequest) {
    const releaseRoot = projectRootOf(opts);
    if (!releaseRoot) return noProjectRoot();
    const releaseIntent = releaseRequest.request.mode === 'ship' ? 'ship-it' : 'bump-version';
    if (releaseRequest.error) {
      const label = releaseRequest.request.mode === 'ship' ? 'Ship it' : 'Bump version';
      return {
        ops: [], directTool: null, intent: releaseIntent,
        reply: withRepeat(`${label} could not run: ${releaseRequest.error}`),
        warnings: [],
      };
    }
    const plan = planRelease(releaseRoot, releaseRequest.request, { ...opts, userText: envText });
    const releaseWarnings = plan.warnings.length ? plan.warnings : [];
    if (!plan.ok) {
      return {
        ops: [], directTool: null, intent: releaseIntent,
        reply: withRepeat(plan.reply),
        ...(releaseWarnings.length ? { warnings: releaseWarnings } : {}),
      };
    }
    if (releaseRequest.request.dryRun) {
      return {
        ops: [], directTool: null, intent: releaseIntent,
        reply: withRepeat(plan.reply),
        ...(releaseWarnings.length ? { warnings: releaseWarnings } : {}),
      };
    }
    return {
      ops: plan.ops, directTool: null, intent: releaseIntent,
      reply: withRepeat(plan.reply),
      ...(releaseWarnings.length ? { warnings: releaseWarnings } : {}),
    };
  }

  // Publishing, authentication and release guidance — world knowledge for
  // common packaging workflows. Never runs publish itself and never reads a
  // token; always tells the user which authentication is needed.
  if (isPublishRequest(envText)) {
    return {
      ops: [], directTool: null, intent: 'publish-guide',
      reply: withRepeat(describePublishing(projectRootOf(opts), envText)),
    };
  }
  if (isAuthQuestion(envText)) {
    return {
      ops: [], directTool: null, intent: 'auth-guide',
      reply: withRepeat(describeAuthentication(projectRootOf(opts))),
    };
  }
  if (isReleaseQuestion(envText)) {
    return {
      ops: [], directTool: null, intent: 'release-guide',
      reply: withRepeat(describeRelease(projectRootOf(opts))),
    };
  }
  if (isNetworkQuestion(envText)) {
    return {
      ops: [], directTool: null, intent: 'network-help',
      reply: withRepeat(describeNetworkHelp()),
    };
  }

  // "is bat installed?" / "which tokei" — describe one tool, its purpose and
  // availability. Unknown names still get an honest PATH check.
  const toolAsk = toolQuestion(envText);
  if (toolAsk) {
    return { ops: [], directTool: null, intent: 'tool', reply: withRepeat(describeTool(toolAsk.name)) };
  }

  // "How do I run tests?" / "what is the test command?" — answered from the
  // project's own configuration, and it also reports the test-after-edit toggle.
  const testQuestion = /^(?:what(?:['’]s|\s+is)?\s+(?:the\s+)?test\s+command|how\s+(?:do\s+i|to|can\s+i)\s+(?:run\s+)?tests?|(?:run|show)\s+(?:the\s+)?test\s+command|test\s+command|怎么(?:运行)?测试|如何(?:运行)?测试|用什么命令(?:运行)?测试|测试命令)[?.!。！？\s]*$/iu.test(text.trim());
  if (testQuestion) {
    const testRoot = projectRootOf(opts);
    if (!testRoot) return noProjectRoot();
    const mention = passingToolMention('general');
    return {
      ops: [], directTool: null, intent: 'test-command',
      reply: withRepeat(`${describeTestCommand(testRoot, opts)}${mention ? `\n${mention}` : ''}`),
    };
  }

  const manifestKind = manifestQuestionKind(text);
  if (manifestKind) {
    const manifestRoot = projectRootOf(opts);
    if (!manifestRoot) return noProjectRoot();
    const mention = passingToolMention('general');
    const reply = describeProjectManifests(manifestRoot, manifestKind, { ancestors: true });
    return {
      ops: [],
      directTool: null,
      intent: 'manifest',
      // Always walk up: a cwd inside a crate/package still belongs to the
      // nearest project (or workspace) root.
      reply: withRepeat(mention ? `${reply}\n${mention}` : reply),
    };
  }

  // Programming-language knowledge: "what language is src/a.ts?", "lang src/a.ts",
  // "src/a.ts 是什么语言", or "what languages do you support?".
  const langText = text.trim();
  if (/^(?:what|which)\s+languages?\s+do\s+you\s+(?:know|support|speak)|^(?:list|show)\s+(?:the\s+|your\s+)?supported\s+languages|^(?:supported\s+)?languages$|支持哪些(?:编程)?语言|你会哪些(?:编程)?语言/iu.test(langText)) {
    const list = supportedLanguages();
    return {
      ops: [], directTool: null, intent: 'language',
      reply: withRepeat(`I carry lexical knowledge for ${list.length} language profiles: ${list.map((l) => l.name).join(', ')}.\nAsk \`what language is <path>?\` to inspect one file.`),
    };
  }
  const langPath = /^(?:what|which)\s+language\s+is\s+(?:the\s+file\s+|file\s+)?([`"']?)([^\s`"',?]+)\1(?:\s+(?:written\s+in|in))?[?？.!]*$/i.exec(langText)
    || /^(?:detect|identify|language\s+of|lang)\s+(?:the\s+)?(?:language\s+of\s+)?(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"',?]+)\1[?？.!]*$/i.exec(langText)
    || /^([`"']?)([^\s`"',?，。]+)\1\s*(?:是)?(?:什么|哪种)?(?:编程)?语言[?？。!！]*$/u.exec(langText)
    || /^(?:请)?(?:检测|识别|查看|看看)\s*(?:文件)?\s*([`"']?)([^\s`"',?，。]+)\1\s*(?:的)?(?:编程)?语言[?？。!！]*$/u.exec(langText);
  if (langPath) {
    const target = unquote(langPath[2]);
    if (/^(?:this|that|it|the\s+file|这个|那个|它)$/iu.test(target)) {
      return {
        ops: [], directTool: null, intent: 'language',
        reply: withRepeat('Name a file path and I will tell you its language — for example: `what language is src/app.ts?`.'),
      };
    }
    const info: LanguageInfo | null = languageInfoForPath(target, opts);
    let reply = info
      ? describeLanguage(target, info)
      : `I don't recognize the language of ${target} from its filename. Ask \`what languages do you support\` for the list.`;
    const mention = passingToolMention('general');
    if (mention) reply += `\n${mention}`;
    return { ops: [], directTool: null, intent: 'language', reply: withRepeat(reply) };
  }

  // bat <path> / "show <path> with bat" / "用 bat 查看 <path>" — uses bat when
  // it is installed, otherwise falls back to the harness read tool and says so.
  const batText = first.trim();
  const batMatch = /^(?:bat|batcat)\s+(?:--?[\w=-]+\s+)*([`"']?)([^\s`"']+)\1\s*$/i.exec(batText)
    || /^(?:please\s+)?(?:show|view|display|open)\s+(?:me\s+)?(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\s+with\s+(?:bat|batcat)[?.!]*$/i.exec(batText)
    || /^(?:请)?(?:用|使用)\s*bat\s*(?:查看|显示|打开|看)?\s*([`"']?)([^\s`"']+)\1[?.!。！？]*$/iu.exec(batText);
  if (batMatch && batMatch[2]) {
    const target = batMatch[2];
    const bat = detectTool('bat');
    if (bat.available) {
      const cmd = `${bat.name === 'bat' ? 'bat' : 'batcat'} ${shellQuote(target)}`;
      const refusal = shellVerdict(cmd);
      if (!refusal) return { ops: [], directTool: { kind: 'bash', values: { command: cmd } }, reply: null, intent: 'bat-view' };
      return {
        ops: [], directTool: null, intent: 'blocked',
        reply: `Refusing to run bat: ${refusal}. Use \`read ${target}\` instead.`,
      };
    }
    return {
      ops: [], directTool: { kind: 'read', values: { path: target } }, reply: null, intent: 'read-file',
      warnings: [`bat is not installed on PATH; using the read tool for ${target} instead.`],
    };
  }

  // tokei [path] / "count lines of code" — deterministic local per-language
  // counts (tokei itself is also mentioned when installed).
  const tokeiText = first.trim();
  let tokeiTarget = '';
  let isTokei = false;
  if (/^tokei\b/i.test(tokeiText)) {
    const parts = tokeiText.replace(/^tokei\b/i, '').trim().split(/\s+/).filter(Boolean);
    const rest = parts.filter((p) => !p.startsWith('-'));
    tokeiTarget = rest[rest.length - 1] || '';
    isTokei = true;
  } else {
    const tok = /^(?:count|show)\s+(?:the\s+)?(?:lines?\s+of\s+code|code\s+(?:lines?|stats|statistics)|loc)\b(?:\s+(?:in|for|of)?\s*([`"']?)([^\s`"']+)\1)?[?.!]*$/i.exec(tokeiText)
      || /^(?:loc|code\s*stats?)[?.!]?(?:\s+([`"']?)([^\s`"']+)\1)?$/i.exec(tokeiText)
      || /^(?:请)?(?:统计|计算)?(?:一下)?(?:代码行数|代码统计)\s*([`"']?)([^\s`"',。]*)\1[?.!。！？]*$/u.exec(tokeiText);
    if (tok) { isTokei = true; tokeiTarget = unquote(tok[2] ?? tok[1] ?? ''); }
  }
  if (isTokei) {
    const root = projectRootOf(opts);
    if (!root) return noProjectRoot();
    let targetRoot = resolve(root);
    if (tokeiTarget) {
      const candidate = resolve(root, tokeiTarget);
      const rel = relative(resolve(root), candidate);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        return { ops: [], directTool: null, intent: 'blocked', reply: `Refusing to count lines outside the project root: ${tokeiTarget}.` };
      }
      if (!existsSync(candidate)) {
        return { ops: [], directTool: null, intent: 'tokei', reply: `Path not found: ${tokeiTarget} (under ${resolve(root)}).` };
      }
      targetRoot = candidate;
    }
    const stats = countLinesByLanguage(targetRoot, opts);
    const label = tokeiTarget || '.';
    return {
      ops: [], directTool: null, intent: 'tokei',
      reply: withRepeat(`Line count for ${label} (deterministic local count, same categories tokei reports):\n${describeLineStats(stats)}`),
    };
  }

  // create file <path> [with content: ...]  (content may be on following lines)
  m = /^(?:please\s+)?(?:create|add|make|write)\s+(?:a\s+)?(?:new\s+)?file\s+(?:called\s+|named\s+)?([`"']?)([^\s`"']+)\1(?:\s+with\s+(?:the\s+)?(?:following\s+)?(?:content|code|text|body)?\s*:?\s*(.*))?$/i.exec(first);
  if (m) {
    const inline = m[3] ? unquote(m[3]) : '';
    let content = inline || rest;
    if (content && !content.endsWith('\n')) content += '\n';
    return {
      ops: [{ kind: 'add', path: m[2], content }],
      directTool: null,
      reply: null,
      intent: 'create-file',
    };
  }

  // append "text" to <path>  /  append to <path> with content: ...
  const appended = parseAppendIntent(text, first, rest);
  if (appended) return appended;

  // delete file <path>
  m = /^(?:please\s+)?(?:delete|remove|rm|unlink)\s+(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\b/i.exec(first);
  if (m) {
    return { ops: [{ kind: 'delete', path: m[2] }], directTool: null, reply: null, intent: 'delete-file' };
  }

  // rename/move <from> to <to>
  m = /^(?:please\s+)?(?:rename|move)\s+([`"']?)([^\s`"']+)\1\s+(?:to|as|->|into)\s+([`"']?)([^\s`"']+)\3\b/i.exec(first);
  if (m) {
    return { ops: [{ kind: 'move', from: m[2], to: m[4] }], directTool: null, reply: null, intent: 'move-file' };
  }

  // reuse the previous edit on another file: "apply the same edit to src/b.ts"
  const reused = parseReuseIntent(text);
  if (reused) return reused;

  // replace [all] "old" with "new" [in <path|dir|glob>|everywhere]
  const replaceRoot = projectRootOf(opts);
  if (!replaceRoot) return noProjectRoot();
  const replaced = parseReplace(text, replaceRoot);
  if (replaced) return replaced;

  // fetch URL / web search — emitted as the harness's own webfetch/websearch
  // tool when it provides one.
  m = /^(?:please\s+)?(?:fetch|open|get|download)\s+(?:the\s+)?(?:url\s+)?(https?:\/\/\S+?)(?:\s+as\s+(markdown|text|html))?[.!?]?$/i.exec(first);
  if (m) {
    return {
      ops: [],
      directTool: { kind: 'webfetch', values: { url: m[1], ...(m[2] ? { format: m[2] } : {}) } },
      reply: null,
      intent: 'webfetch',
    };
  }
  m = /^(?:please\s+)?(?:web\s*search|search\s+(?:the\s+)?web|google)\s+(?:for\s+)?(.+)$/i.exec(first);
  if (m) {
    return { ops: [], directTool: { kind: 'websearch', values: { query: unquote(m[1]) } }, reply: null, intent: 'websearch' };
  }

  // todo / plan: a harness todowrite call for multi-step tracking.
  // A bare `todo` (or `todo help`) teaches the syntax instead of failing.
  const todoText = first.trim();
  const todoBare = /^(?:please\s+)?(?:todo|todos|plan|tasks?)(?:\s+(?:help|guide|usage|how|syntax))?[?.!。！？]*$/i.test(todoText)
    || /^(?:(?:怎么|如何|怎样)(?:用|使用)?(?:todo|待办|计划)(?:功能)?|(?:todo|待办)(?:用法|说明|指南))[?.!。！？]*$/iu.test(todoText);
  if (todoBare) {
    return { ops: [], directTool: null, reply: TODO_GUIDE, intent: 'todo-help' };
  }
  m = /^(?:please\s+)?(?:todo|todos|plan|tasks?)\s*[:\-]?\s*([\s\S]+)$/i.exec(first);
  if (m) {
    const list = m[1];
    const splitRe = /^\s*\d+[.)]\s+/.test(list)
      ? /\r?\n|[;,；，]\s*|\s+(?=\d+[.)]\s+)/
      : /\r?\n|[;,；，]\s*/;
    const items = list
      .split(splitRe)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => parseTodoItem(s))
      .filter((item): item is TodoItem => item !== null);
    if (items.length) {
      return {
        ops: [],
        directTool: {
          kind: 'todo',
          values: { todos: items },
        },
        reply: null,
        intent: 'todo',
      };
    }
  }

  // read / show / open <path> [lines A-B]
  m = /^(?:please\s+)?(?:read|show|open|cat|display|view)\s+(?:me\s+)?(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1(?:\s+(.*))?$/i.exec(first.trim());
  if (m) {
    const values: Record<string, unknown> = { path: m[2] };
    const range = parseReadRange(m[3] || '');
    if (range) Object.assign(values, range);
    return { ops: [], directTool: { kind: 'read', values }, reply: null, intent: 'read-file' };
  }

  // directory listing (ls / list directory) vs glob pattern (list <glob>)
  m = /^(?:please\s+)?(?:ls|list\s+dir(?:ectory)?|list\s+directory)\b(?:\s+([`"']?)([^\s`"']+)\1)?\s*$/i.exec(first);
  if (m) {
    return {
      ops: [],
      directTool: { kind: 'list', values: { path: m[2] || '.' } },
      reply: null,
      intent: 'list',
    };
  }

  // list / glob / grep (before bare commands, so "grep for X" is not a shell cmd)
  const searched = parseSearchIntent(first);
  if (searched) return searched;

  // run / execute <command> — first line only, so a pasted diff is never executed.
  m = /^(?:please\s+)?(?:run|execute|exec|shell)\s+(.+)$/i.exec(first.trim());
  if (m) {
    if (!projectRootOf(opts)) return noProjectRoot();
    return runCommand(m[1].trim());
  }
  if (/^(?:npm|pnpm|yarn|bun|node|python3?|pytest|go|cargo|make|git|ls|cat|echo|rg|grep|tsc|vitest|jest|curl|docker)\b/i.test(first)) {
    if (!projectRootOf(opts)) return noProjectRoot();
    return runCommand(text.trim().split('\n')[0].trim());
  }

  // Deterministic bounded arithmetic. Runs only after every diff/patch and
  // command branch above has had its turn, and only when the *entire* input is
  // a full expression (or `calc <expr>`). Anything that is not one — a date,
  // a command, a diff, prose, a lone number — is left to fall through below.
  // But *arithmetic-looking* input that fails to parse (bad terminator, an
  // equation we cannot decide, malformed body) is not prose: it gets an
  // arithmetic-specific parse error, not the generic diff help.
  const calcShape = calcExpression(text);
  if (calcShape !== null) {
    const res = evaluateArithmeticExpr(calcShape);
    if (res.ok) {
      return { ops: [], directTool: null, reply: withRepeat(res.text), intent: 'calc' };
    }
    return { ops: [], directTool: null, reply: withRepeat(res.text), intent: 'calc-error' };
  }
  if (looksLikeCalc(text)) {
    return {
      ops: [], directTool: null, intent: 'calc-error',
      reply: withRepeat(`Arithmetic parse error: "${String(text).slice(0, 80)}" is not a supported expression ` +
        '(`calc <expression>`, or just type an expression, with an optional trailing ? / = / =? terminator). Or say `help`.'),
    };
  }

  // Evidence-based codebase facts answered from the symbolic index: symbol
  // definitions, constant values, signatures, references, callers/callees,
  // dependencies, duplicate declarations, imports/exports and call resolution.
  // Runs after every actionable diff/patch/command branch, so a normal command
  // is never captured by question detection.
  if (looksLikeCodeQuestion(text)) {
    const codeRoot = projectRootOf(opts);
    if (!codeRoot) return noProjectRoot();
    const answer = answerCodeQuestion(text, { ...opts, root: codeRoot });
    if (answer) {
      const note = answer.warnings.length ? `\n\nNotes:\n${answer.warnings.slice(0, 4).map((w) => `- ${w}`).join('\n')}` : '';
      return {
        ops: [], directTool: null,
        intent: 'code-fact',
        reply: withRepeat(`${answer.text}${note}`),
        ...(answer.warnings.length ? { warnings: answer.warnings.slice(0, 8) } : {}),
      };
    }
  }

  // A pasted error is not a generic question: diagnose authentication and
  // network failures with the matching checklist before the non-reasoning reply.
  const pastedAuth = detectAuthIssue(text);
  if (pastedAuth) {
    return {
      ops: [], directTool: null, intent: 'auth-guide',
      reply: withRepeat(`${describeAuthentication(projectRootOf(opts))}\n\nDetected in your message: ${pastedAuth}`),
    };
  }
  const pastedNet = describeNetworkDiagnosis(text);
  if (pastedNet) {
    return {
      ops: [], directTool: null, intent: 'network-help',
      reply: withRepeat(pastedNet),
    };
  }

  if (/^(?:what|why|how|explain|describe|can you|could you|do you|is it|are you|who)\b/i.test(first) || /\?\s*$/.test(first) || (isChineseQuestionProse(text) && !looksBeyondEngine(text))) {
    return { ops: [], directTool: null, reply: withRepeat(nonReasoningReply(opts, text)), intent: 'question' };
  }

  // Prose/generation tasks that no command matched: recommend `/model` rather
  // than dumping the help panel as if the user had made a typo.
  if (looksBeyondEngine(text)) {
    return { ops: [], directTool: null, reply: withRepeat(beyondEngineReply(opts, text)), intent: 'out-of-scope' };
  }

  const word = String(first).split(/\s+/)[0].replace(/[^a-z]/gi, '');
  const near = nearestIntent(word);
  if (near) {
    return {
      ops: [],
      directTool: null,
      intent: 'unknown',
      reply: withRepeat(`I didn't understand "${word}". Closest known command: ${near} — ${SUGGESTIONS[near]}. Or say \`help\`.`),
    };
  }
  return { ops: [], directTool: null, reply: withRepeat(HELP), intent: 'unknown' };
}
