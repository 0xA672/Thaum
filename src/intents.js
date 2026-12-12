// Simple natural-language requests. Deliberately small and deterministic:
// this service is symbolic, not a reasoning model. Anything ambiguous gets a
// short clarification instead of a hallucinated plan.

import { shellVerdict } from './shell-policy.js';
import { lastConfirmed } from './history.js';
import { reverseOps } from './reverse.js';

export { shellVerdict };

// Deterministic nearest-intent lookup: the unknown bucket should suggest, not shrug.
const INTENT_WORDS = [
  'apply', 'run', 'read', 'list', 'grep', 'create', 'delete', 'rename',
  'replace', 'undo', 'help', 'recover', 'audit', 'normalize', 'review', 'parse',
];

const SUGGESTIONS = {
  apply: 'paste the diff itself (unified / git / *** Begin Patch / SEARCH-REPLACE) and I will turn it into edits',
  run: 'say `run <command>`; only the first line is executed',
  read: 'say `read <path>`',
  list: 'say `list <glob>`',
  grep: 'say `grep for <text>`',
  create: 'say `create file <path>`',
  delete: 'say `delete file <path>`',
  rename: 'say `rename <a> to <b>`',
  replace: 'say `replace "old" with "new" in <path>`',
  undo: 'say `undo` after a confirmed apply',
  help: 'say `help` for the full command list',
  recover: 'run `thaum recover --root .`',
  audit: 'run `thaum audit --root .`',
  normalize: 'run `thaum normalize <file>`',
  review: 'run `thaum review <patch>`',
  parse: 'run `thaum parse <patch>`',
};

function editDistance(a, b) {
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

function nearestIntent(word) {
  const w = String(word || '').toLowerCase();
  if (w.length < 3) return null;
  let best = null;
  for (const intent of INTENT_WORDS) {
    const distance = editDistance(w, intent);
    if (!best || distance < best.distance) best = { intent, distance };
  }
  if (!best || best.distance > 2) return null;
  return best.intent;
}

function runCommand(cmd) {
  const verdict = shellVerdict(cmd);
  if (verdict) {
    return { ops: [], directTool: null, reply: `Refusing: ${verdict}.`, intent: 'blocked' };
  }
  return { ops: [], directTool: { kind: 'bash', values: { command: cmd } }, reply: null, intent: 'run-command' };
}

const HELP = [
  'symbolic endpoint ready. Paste a diff (unified/git, *** Begin Patch, or SEARCH/REPLACE),',
  'or one of these commands:',
  '  create file <path> [with content: ...]   delete file <path>',
  '  rename <a> to <b>                       replace "old" with "new" in <path>',
  '  read <path>    run <cmd>    list <glob>    grep for <text>    help',
].join('\n');

const NON_REASONING = [
  "I'm a symbolic endpoint, not a reasoning model: I don't explain, summarize or invent code.",
  'I translate diffs and short imperative commands into harness tool calls.',
  'Paste a patch, or say `help` for the supported commands.',
].join(' ');

function unquote(s) {
  const t = String(s || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('`') && t.endsWith('`'))) {
    return t.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  }
  return t;
}

function linesOf(s) {
  return String(s).split('\n');
}

/**
 * @param {string|{text:string,lines:string[]}} input normalized payload
 * @returns {{ops:Array, directTool:?object, reply:?string, intent:string}}
 */
export function parseIntent(input) {
  const norm = typeof input === 'string' ? { text: input, lines: input.split('\n') } : input;
  const lines = norm.lines || [];
  const firstIdx = Math.max(0, lines.findIndex((l) => l.trim()));
  const first = (lines[firstIdx] || '').trim();
  const rest = lines.slice(firstIdx + 1).join('\n');
  const text = norm.text || '';

  let m;

  if (/^(?:ping|pong|hi|hello|hey)\b/i.test(first)) {
    return { ops: [], directTool: null, reply: 'pong - symbolic endpoint online. Send a diff or a short command.', intent: 'ping' };
  }
  if (/^(?:help|usage|\?)\b/i.test(first)) {
    return { ops: [], directTool: null, reply: HELP, intent: 'help' };
  }
  if (/^(?:ok|okay|done|thanks|thank you|continue|go ahead|proceed|yes)\b/i.test(first)) {
    return { ops: [], directTool: null, reply: 'Ready for the next diff or command.', intent: 'ack' };
  }
  if (/\b(?:undo|revert|roll ?back)\b/i.test(first)) {
    const last = lastConfirmed();
    if (!last) {
      return {
        ops: [], directTool: null, intent: 'undo',
        reply: 'No confirmed patch is available to undo. Apply a patch with verify on, or send the reverse diff; `thaum reverse` can compute one from the original.',
      };
    }
    const reversed = reverseOps(last.ops || []);
    if (!reversed.ops.length) {
      const tag = last.hash ? String(last.hash).slice(0, 8) : 'unknown';
      return {
        ops: [], directTool: null, intent: 'undo',
        reply: `The last confirmed patch (${tag}) has no invertible operations — it may contain a whole-file write. Send the reverse diff instead.`,
      };
    }
    return { ops: reversed.ops, directTool: null, reply: null, intent: 'undo' };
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

  // replace "old" with "new" in <path>
  m = /^(?:please\s+)?(?:replace|change|substitute)\s+([\s\S]+?)\s+with\s+([\s\S]+?)\s+in\s+(?:the\s+)?(?:file\s+)?([`"']?[^\s`"']+[`"']?)\s*$/i.exec(text.trim());
  if (m) {
    const old = unquote(m[1]);
    const nw = unquote(m[2]);
    const path = unquote(m[3]);
    const changes = [
      ...linesOf(old).map((t) => ({ type: 'del', text: t })),
      ...linesOf(nw).map((t) => ({ type: 'add', text: t })),
    ];
    return {
      ops: [{ kind: 'update', path, hunks: [{ changes, header: null, startOld: null, startNew: null }] }],
      directTool: null,
      reply: null,
      intent: 'replace-text',
    };
  }

  // read / show / open <path>
  m = /^(?:please\s+)?(?:read|show|open|cat|display|view)\s+(?:me\s+)?(?:the\s+)?(?:file\s+)?([`"']?)([^\s`"']+)\1\b/i.exec(first);
  if (m) {
    return { ops: [], directTool: { kind: 'read', values: { path: m[2] } }, reply: null, intent: 'read-file' };
  }

  // list / glob / grep (before bare commands, so "grep for X" is not a shell cmd)
  m = /^(?:please\s+)?(?:list|glob|find files?|grep for|search for)\s+(.+)$/i.exec(first);
  if (m) {
    const isGrep = /^(?:grep for|search for)/i.test(first);
    return {
      ops: [],
      directTool: { kind: isGrep ? 'grep' : 'glob', values: { pattern: unquote(m[1]) } },
      reply: null,
      intent: isGrep ? 'grep' : 'glob',
    };
  }

  // run / execute <command> — first line only, so a pasted diff is never executed.
  m = /^(?:please\s+)?(?:run|execute|exec|shell)\s+(.+)$/i.exec(first.trim());
  if (m) return runCommand(m[1].trim());
  if (/^(?:npm|pnpm|yarn|bun|node|python3?|pytest|go|cargo|make|git|ls|cat|echo|rg|grep|tsc|vitest|jest|curl|docker)\b/i.test(first)) {
    return runCommand(text.trim().split('\n')[0].trim());
  }

  if (/^(?:what|why|how|explain|summarize|analyze|describe|can you|could you|do you|is it|are you|who)\b/i.test(first) || /\?\s*$/.test(first)) {
    return { ops: [], directTool: null, reply: NON_REASONING, intent: 'question' };
  }

  const word = String(first).split(/\s+/)[0].replace(/[^a-z]/gi, '');
  const near = nearestIntent(word);
  if (near) {
    return {
      ops: [],
      directTool: null,
      intent: 'unknown',
      reply: `I didn't understand "${word}". Closest known command: ${near} — ${SUGGESTIONS[near]}. Or say \`help\`.`,
    };
  }
  return { ops: [], directTool: null, reply: HELP, intent: 'unknown' };
}
