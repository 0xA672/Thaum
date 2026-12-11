// Simple natural-language requests. Deliberately small and deterministic:
// this service is symbolic, not a reasoning model. Anything ambiguous gets a
// short clarification instead of a hallucinated plan.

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
    return { ops: [], directTool: null, reply: 'I do not keep file history. Send the reverse diff and I will apply it.', intent: 'undo' };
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

  // run / execute <command>
  m = /^(?:please\s+)?(?:run|execute|exec|shell)\s+(.+)$/is.exec(text.trim());
  if (m) {
    return { ops: [], directTool: { kind: 'bash', values: { command: m[1].trim() } }, reply: null, intent: 'run-command' };
  }
  if (/^(?:npm|pnpm|yarn|bun|node|python3?|pytest|go|cargo|make|git|ls|cat|echo|rg|grep|tsc|vitest|jest|curl|docker)\b/i.test(first)) {
    return { ops: [], directTool: { kind: 'bash', values: { command: text.trim() } }, reply: null, intent: 'run-command' };
  }

  if (/^(?:what|why|how|explain|summarize|analyze|describe|can you|could you|do you|is it|are you|who)\b/i.test(first) || /\?\s*$/.test(first)) {
    return { ops: [], directTool: null, reply: NON_REASONING, intent: 'question' };
  }

  return { ops: [], directTool: null, reply: HELP, intent: 'unknown' };
}
