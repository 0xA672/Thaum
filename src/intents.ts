// Simple natural-language requests. Deliberately small and deterministic:
// this service is symbolic, not a reasoning model. Anything ambiguous gets a
// short clarification instead of a hallucinated plan.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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
import type { Change, Op, Opts, UpdateOp } from './types.js';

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
  const s = String(a);
  const t = String(b);
  if (s === t) return 0;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= t.length; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[t.length];
}

function nearestIntent(word: unknown): string | null {
  const w = String(word || '').toLowerCase();
  if (w.length < 3) return null;
  let best: { intent: string; distance: number } | null = null;
  for (const intent of INTENT_WORDS) {
    const distance = editDistance(w, intent);
    if (!best || distance < best.distance) best = { intent, distance };
  }
  if (!best || best.distance > 2) return null;
  return best.intent;
}

function runCommand(cmd: unknown): IntentResult {
  const verdict = shellVerdict(String(cmd));
  if (verdict) {
    return { ops: [], directTool: null, reply: `Refusing: ${verdict}.`, intent: 'blocked' };
  }
  return { ops: [], directTool: { kind: 'bash', values: { command: cmd } }, reply: null, intent: 'run-command' };
}

export const HELP = [
  'Paste a diff and I turn it into edits — no model, no guessing.',
  '',
  'Accepted: unified diff · git diff · *** Begin Patch · SEARCH/REPLACE · a bare hunk',
  '',
  'Files and search',
  '  read <path> [lines A-B] · list <glob> · ls [dir] · grep for <text> [in <path|glob>]',
  '  create file <path> · append to <path> with content: … · delete file <path> · rename <a> to <b>',
  '',
  'Web/planning/repo',
  '  fetch <url> [as markdown|text|html] · web search for <query>',
  '  todo <item>; <item> · repo status · git status · jj status · tech stack',
  '',
  'Changing content',
  '  replace "old" with "new"                       (whole repo)',
  '  replace "old" with "new" in <path|dir|glob>',
  '  replace all "old" with "new" [in <path|dir|glob>]',
  '  run <cmd>',
  '',
  'Arithmetic (exact, deterministic — BigInt rationals, no floats)',
  'calc <expression> or just type it, e.g. 2 + 3 * (4 - 1) · 1 / 3',
  'ints, decimals, + - * /, parentheses, unary +/-',
  'optional trailing ? / = / =? (＝／？ ok), 等于几 / 等于多少, or expr = value',
  '',
  'Undo, memory, context',
  '  undo                                          (the last applied patch)',
  '  undo the last 3 edits · revert <path>',
  '  memory · compact memory · context',
  '',
  'A hunk pasted without a `File: <path>` header is located by its content.',
  'If several files match, I ask which one — I never guess.',
].join('\n');

const NON_REASONING = [
  "I'm a symbolic endpoint, not a reasoning model: I don't explain, summarize or invent code.",
  'I translate diffs and short imperative commands into harness tool calls, and evaluate bounded arithmetic expressions exactly (BigInt rationals, no floats).',
  'Paste a patch or a `calc` expression, or say `help` for the supported commands.',
].join(' ');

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
  "I can't determine the current project directory: this request has no Working directory in its environment and no X-Symbolic-Root. Send X-Symbolic-Root or run the client from the project directory.";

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
      reply: buildCompactionSummary([], compactKind),
    };
  }
  if (/^(?:help|usage|\?)\b/i.test(first)) {
    return { ops: [], directTool: null, reply: withRepeat(helpFor(first)), intent: 'help' };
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
    return {
      ops: [],
      directTool: null,
      intent: 'context',
      reply: withRepeat(`${describeContext(info)}\n${describeBudget(info)}\n${repoLine}`),
    };
  }

  // Project questions answerable by reading the project's manifests verbatim
  // (package.json, tsconfig.json, Cargo.toml, …), rather than by inference or a
  // blanket non-reasoning refusal.
  const manifestKind = manifestQuestionKind(text);
  if (manifestKind) {
    const manifestRoot = projectRootOf(opts);
    if (!manifestRoot) return noProjectRoot();
    return {
      ops: [],
      directTool: null,
      intent: 'manifest',
      // Always walk up: a cwd inside a crate/package still belongs to the
      // nearest project (or workspace) root.
      reply: withRepeat(describeProjectManifests(manifestRoot, manifestKind, { ancestors: true })),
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
  m = /^(?:please\s+)?(?:todo|todos|plan|tasks?)\s*[:\-]?\s*([\s\S]+)$/i.exec(first);
  if (m) {
    const items = m[1]
      .split(/\r?\n|[;,]\s*/)
      .map((s) => s.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);
    if (items.length) {
      return {
        ops: [],
        directTool: {
          kind: 'todo',
          values: { todos: items.map((content) => ({ content, status: 'pending', priority: 'medium' })) },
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

  if (/^(?:what|why|how|explain|summarize|analyze|describe|can you|could you|do you|is it|are you|who)\b/i.test(first) || /\?\s*$/.test(first)) {
    return { ops: [], directTool: null, reply: withRepeat(NON_REASONING), intent: 'question' };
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
