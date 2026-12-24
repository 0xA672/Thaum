// Turns internal file operations into OpenAI-style tool_calls, adapting to the
// tool schemas the harness actually sent in this request. No hard-coded tool
// names: if opencode renames `path` to `filePath`, or offers `patch` instead of
// `edit`, this layer follows the schema.

import { randomUUID } from 'node:crypto';
import { resolve, relative, isAbsolute } from 'node:path';
import { hunkOld, hunkNew } from './diff-parser.js';
import type { Hunk, IndexedTool, Op, Opts, Question, QuestionOption, ToolCall } from './types.js';
import { grepRepo, globRepo, globToRegex } from './resolve.js';
import { config } from './config.js';

const NAME_SETS: Record<string, string[]> = {
  patch: ['patch', 'apply_patch', 'applypatch', 'apply-patch', 'multi_patch'],
  edit: ['edit', 'str_replace_editor', 'str_replace', 'replace_in_file', 'replace_string', 'edit_file', 'search_replace'],
  write: ['write', 'write_file', 'create_file', 'fs_write', 'file_write'],
  bash: ['bash', 'shell', 'execute', 'run_command', 'terminal', 'exec_command', 'powershell'],
  read: ['read', 'read_file', 'view_file', 'cat_file'],
  glob: ['glob', 'find', 'find_files', 'list_files'],
  list: ['ls', 'list', 'list_dir', 'listdir'],
  grep: ['grep', 'search', 'rg', 'search_files'],
  webfetch: ['webfetch', 'web_fetch', 'fetch', 'fetch_url'],
  websearch: ['websearch', 'web_search', 'search_web', 'tavily_search'],
  todo: ['todowrite', 'todo_write', 'todoread', 'write_todos', 'update_plan', 'todo'],
  // opencode v2 ships `question`; other harnesses spell the same idea
  // differently, so the whole family is indexed by one kind.
  ask: ['question', 'ask', 'ask_user', 'askuser', 'ask_user_question', 'askuserquestion',
    'ask_question', 'askquestion', 'ask_followup_question', 'request_user_input',
    'requestuserinput', 'clarify', 'elicit', 'elicitation'],
};

const ALIASES: Record<string, string[]> = {
  path: ['path', 'filePath', 'file_path', 'filepath', 'file', 'filename', 'file_name', 'target', 'uri', 'relativePath', 'relative_path', 'targetFile', 'target_file'],
  oldString: ['oldString', 'old_string', 'old_str', 'oldstr', 'old', 'before', 'search', 'find', 'original', 'existing', 'oldText', 'old_text', 'searchText'],
  newString: ['newString', 'new_string', 'new_str', 'newstr', 'new', 'after', 'replacement', 'replace', 'updated', 'newText', 'new_text', 'replaceText'],
  content: ['content', 'text', 'body', 'fileContent', 'file_content', 'data', 'code', 'source', 'contents'],
  patchText: ['patchText', 'patch_text', 'patch', 'diff', 'input', 'patchContent', 'patch_content', 'patchInput'],
  replaceAll: ['replaceAll', 'replace_all', 'all', 'global', 'everywhere'],
  command: ['command', 'cmd', 'shell', 'script', 'bash', 'input', 'commandLine', 'command_line'],
  pattern: ['pattern', 'query', 'regex', 'include', 'glob', 'search'],
  include: ['include', 'glob', 'filePattern', 'file_pattern', 'filter', 'pathPattern'],
  url: ['url', 'uri', 'link', 'href', 'targetUrl', 'target_url'],
  query: ['query', 'q', 'search', 'prompt', 'term', 'text'],
  format: ['format', 'type', 'as', 'mimeType', 'mime_type'],
  todos: ['todos', 'items', 'tasks', 'list'],
  edits: ['edits', 'replacements', 'changes'],
  offset: ['offset', 'start', 'startLine', 'start_line', 'start_line_number', 'from', 'line'],
  limit: ['limit', 'count', 'lineCount', 'line_count', 'maxLines', 'max_lines', 'endLine', 'end_line', 'lines'],
  // ask-shaped parameters
  askQuestions: ['questions', 'question', 'prompts'],
  askPrompt: ['question', 'prompt', 'message', 'text', 'body', 'content'],
  askHeader: ['header', 'title', 'label', 'topic'],
  askOptions: ['options', 'choices', 'answers', 'selection'],
};

// Bookkeeping / planning tools never stand in for a file edit. The ask family is
// checked first so `question` is not swallowed by this filter. `todowrite` is
// indexed deliberately so the todo tool can be used when the user asks for a
// plan, but it is classified as `todo` and never picked as edit/write.
const BLOCKED = /task|invalid|batch|parallel|think/i;
const ASKISH = /^(?:ask|question|clarify|elicit|request_?user|requestuserinput)/i;

// A turn calls indexTools() from planning, read-back, ask and direct-tool
// helpers with the same `tools` array. Parsing the schemas for each call was
// pure repetition, so the index is memoized by array identity (WeakMap keeps
// no tools array alive).
const TOOL_INDEX_CACHE = new WeakMap<object, IndexedTool[]>();

export function indexTools(tools: unknown[] = []): IndexedTool[] {
  const cacheable = Array.isArray(tools);
  if (cacheable) {
    const hit = TOOL_INDEX_CACHE.get(tools as unknown as object);
    if (hit) return hit;
  }
  const indexed = (Array.isArray(tools) ? tools : []).map((t, i) => {
    const fn = t && typeof t === 'object' ? ((t as any).function || t) : {};
    const name = String(fn.name || (t as any)?.name || `tool_${i}`);
    const schema = fn.parameters || fn.input_schema || (t as any)?.parameters || (t as any)?.input_schema || {};
    const props = schema.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties) : [];
    const required = Array.isArray(schema.required) ? schema.required : [];
    return { name, props, required, schema, raw: t } as IndexedTool;
  }).filter((t) => t.name && (ASKISH.test(t.name) || !BLOCKED.test(t.name)));
  if (cacheable) TOOL_INDEX_CACHE.set(tools as unknown as object, indexed);
  return indexed;
}

export function pickTool(index: readonly IndexedTool[], kind: string | string[]): IndexedTool | null {
  const names = Array.isArray(kind) ? kind : (NAME_SETS[kind] || [kind]);
  const kindKey = typeof kind === 'string' ? classifyToolName(kind) : null;
  for (const n of names) {
    const hit = index.find((t) => t.name.toLowerCase() === n.toLowerCase());
    if (hit) return hit;
  }
  for (const n of names) {
    const hit = index.find((t) => t.name.toLowerCase().includes(n.toLowerCase())
      && (!kindKey || classifyToolName(t.name) === kindKey));
    if (hit) return hit;
  }
  return null;
}

const PARAM_CACHE = new WeakMap<object, Map<string, string | null>>();

export function findParam(tool: IndexedTool, logical: string): string | null {
  let cache = PARAM_CACHE.get(tool as unknown as object);
  if (!cache) {
    cache = new Map();
    PARAM_CACHE.set(tool as unknown as object, cache);
  }
  const cached = cache.get(logical);
  if (cached !== undefined) return cached;
  const aliases = ALIASES[logical] || [logical];
  const lower: Array<[string, string]> = tool.props.map((p) => [p, p.toLowerCase()]);
  let found: string | null = null;
  for (const a of aliases) {
    const exact = lower.find(([, l]) => l === a.toLowerCase());
    if (exact) { found = exact[0]; break; }
  }
  if (!found) {
    for (const a of aliases) {
      const partial = lower.find(([, l]) => l.includes(a.toLowerCase()) || a.toLowerCase().includes(l));
      if (partial) { found = partial[0]; break; }
    }
  }
  cache.set(logical, found);
  return found;
}

export function buildArgs(
  tool: IndexedTool,
  values: Record<string, unknown>,
  notes: string[] = [],
): Record<string, unknown> | null {
  const args: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(values)) {
    if (val === undefined || val === null) continue;
    const p = findParam(tool, key);
    if (!p) {
      notes.push(`tool ${tool.name}: no parameter maps to ${key}`);
      continue;
    }
    args[p] = val;
  }
  const missing = tool.required.filter((r) => !(r in args));
  if (missing.length) {
    notes.push(`tool ${tool.name}: missing required parameter(s) ${missing.join(', ')}`);
    return null;
  }
  return args;
}

export function makeId(prefix = 'call') {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/** The random half of a call id, so a unit can be encoded into one. */
const randPart = (): string => randomUUID().replace(/-/g, '').slice(0, 16);

/* ------------------------- canonical *** Begin Patch ----------------------- */

export function canonicalPatch(ops: readonly Op[], notes: string[] = []): string {
  const out: string[] = ['*** Begin Patch'];
  for (const op of ops) {
    if (op.kind === 'add') {
      out.push(`*** Add File: ${op.path}`);
      for (const l of String(op.content).replace(/\n$/, '').split('\n')) out.push(`+${l}`);
    } else if (op.kind === 'delete') {
      out.push(`*** Delete File: ${op.path}`);
    } else if (op.kind === 'move') {
      out.push(`*** Update File: ${op.from}`, `*** Move to: ${op.to}`);
    } else if (op.kind === 'update') {
      out.push(`*** Update File: ${op.path}`);
      if (op.moveTo) out.push(`*** Move to: ${op.moveTo}`);
      for (const h of op.hunks) {
        // Unified "@@ -1,3 +1,4 @@" is a line-number header, not an apply_patch
        // context anchor, so it must not be copied into a patch body.
        if (h.header && /^@@/.test(h.header) && !/^@@\s+-\d/.test(h.header)) out.push(h.header);
        for (const c of h.changes) {
          out.push(`${c.type === 'add' ? '+' : c.type === 'del' ? '-' : ' '}${c.text}`);
        }
        if (h.atEof) out.push('*** End of File');
      }
    } else if (op.kind === 'write') {
      notes.push(`whole-file write on ${op.path} cannot be expressed as a patch; use the write tool`);
    }
  }
  out.push('*** End Patch');
  return out.join('\n') + '\n';
}

/* ------------------------------ default schemas --------------------------- */

/** Used by the CLI and MCP server when no harness schema is supplied. */
export const DEFAULT_TOOLS = [
  { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: {}, oldString: {}, newString: {}, replaceAll: {} }, required: ['path', 'oldString', 'newString'] } } },
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: {}, content: {} }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'patch', parameters: { type: 'object', properties: { patchText: {} }, required: ['patchText'] } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: {} }, required: ['path'] } } },
];

/* ------------------------------ unified output ---------------------------- */

/** Render ops as a git-style unified diff that `git apply` accepts. */
export function toUnified(ops: readonly Op[], notes: string[] = []): string {
  const out: string[] = [];
  for (const op of ops || []) {
    if (op.kind === 'add') {
      const lines = String(op.content ?? '').replace(/\n$/, '').split('\n');
      out.push('--- /dev/null', `+++ b/${op.path}`, `@@ -0,0 +1,${lines.length} @@`);
      for (const l of lines) out.push(`+${l}`);
      continue;
    }
    if (op.kind === 'delete') {
      if (op.content == null) {
        notes.push(`delete of ${op.path} has no content; cannot render a unified deletion`);
        continue;
      }
      const lines = String(op.content).replace(/\n$/, '').split('\n');
      out.push(`--- a/${op.path}`, '+++ /dev/null', `@@ -1,${lines.length} +0,0 @@`);
      for (const l of lines) out.push(`-${l}`);
      continue;
    }
    if (op.kind === 'move') {
      out.push(`diff --git a/${op.from || op.path} b/${op.to}`, `rename from ${op.from || op.path}`, `rename to ${op.to}`);
      continue;
    }
    if (op.kind === 'write') {
      notes.push(`whole-file write to ${op.path} cannot be expressed as a unified diff without the previous contents`);
      continue;
    }
    if (op.kind === 'update') {
      out.push(`--- a/${op.path}`, `+++ b/${op.path}`);
      let oldLine = 1;
      let newLine = 1;
      for (const h of op.hunks || []) {
        const oldCount = h.changes.filter((c) => c.type !== 'add').length;
        const newCount = h.changes.filter((c) => c.type !== 'del').length;
        const startOld = h.startOld ?? oldLine;
        const startNew = h.startNew ?? newLine;
        out.push(`@@ -${startOld},${oldCount} +${startNew},${newCount} @@`);
        for (const c of h.changes) {
          out.push(`${c.type === 'add' ? '+' : c.type === 'del' ? '-' : ' '}${c.text}`);
        }
        oldLine = startOld + oldCount;
        newLine = startNew + newCount;
      }
    }
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

/* ------------------------- shell fallbacks (safe) -------------------------- */

// Node is guaranteed (this service runs on it), python3 is not, so `node -e` is
// the default driver for the scripted fallbacks. Both drivers take the same
// base64 JSON payload and never interpolate paths or content into the command.
const NODE_DRIVER = `
const fs = require('fs'), path = require('path');
const d = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));
const p = d.p;
const mk = () => fs.mkdirSync(path.dirname(p) || '.', { recursive: true });
if (d.op === 'delete') { try { fs.rmSync(p, { force: true }); } catch (e) {} process.exit(0); }
if (d.op === 'move') { fs.mkdirSync(path.dirname(d.to) || '.', { recursive: true }); fs.renameSync(p, d.to); process.exit(0); }
let s = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
let out;
if (d.op === 'write') out = d.content;
else if (d.op === 'insert') { const lines = s ? s.split('\\n') : []; const i = Math.max(0, Number(d.line || 1) - 1); lines.splice(i, 0, ...d.lines); out = lines.join('\\n'); }
else if (d.op === 'replace') out = s.split(d.old).join(d.new);
else process.exit(2);
mk();
fs.writeFileSync(p, out, 'utf8');
`;
const NODE_B64 = Buffer.from(NODE_DRIVER).toString('base64');

const PY_DRIVER = `
import base64, json, sys, os
d = json.loads(base64.b64decode(sys.argv[1]).decode())
p = d['p']
op = d['op']
if op == 'delete':
    if os.path.exists(p): os.remove(p)
    sys.exit(0)
if op == 'move':
    t = d['to']
    os.makedirs(os.path.dirname(t) or '.', exist_ok=True)
    os.rename(p, t)
    sys.exit(0)
s = open(p, encoding='utf-8').read() if os.path.exists(p) else ''
if op == 'write':
    out = d['content']
elif op == 'insert':
    lines = s.split('\\n') if s else []
    i = max(0, int(d['line']) - 1)
    lines[i:i] = d['lines']
    out = '\\n'.join(lines)
elif op == 'replace':
    out = s.replace(d['old'], d['new'])
else:
    sys.exit(2)
os.makedirs(os.path.dirname(p) or '.', exist_ok=True)
open(p, 'w', encoding='utf-8').write(out)
`;
const PY_B64 = Buffer.from(PY_DRIVER).toString('base64');

function nodeCall(payload: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64');
  return `node -e "eval(Buffer.from('${NODE_B64}','base64').toString('utf8'))" '${b64}'`;
}

function pyCall(payload: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64');
  return `python3 -c "import base64;exec(base64.b64decode('${PY_B64}').decode())" '${b64}'`;
}

function scriptCall(payload: Record<string, unknown>, driver = 'node'): string {
  return driver === 'python3' ? pyCall(payload) : nodeCall(payload);
}

function q(p: unknown): string {
  return `'${String(p).replace(/'/g, `'\\''`)}'`;
}

const rmCommand = (p: unknown): string => `rm -f -- ${q(p)}`;
const mvCommand = (a: unknown, b: string): string =>
  `mkdir -p -- ${q(b.split('/').slice(0, -1).join('/') || '.')} && mv -- ${q(a)} ${q(b)}`;
const writeBash = (p: unknown, content: unknown, driver?: string): string =>
  scriptCall({ op: 'write', p, content }, driver);
const replaceBash = (p: unknown, old: unknown, nw: unknown, driver?: string): string =>
  scriptCall({ op: 'replace', p, old, new: nw }, driver);
const insertBash = (p: unknown, line: unknown, lines: unknown, driver?: string): string =>
  scriptCall({ op: 'insert', p, line, lines }, driver);
const addedLines = (h: Hunk): string[] => h.changes.filter((c) => c.type === 'add').map((c) => c.text);

function needsPatch(ops: readonly Op[]): boolean {
  return ops.some((o) => o.kind === 'delete' || o.kind === 'move'
    || (o.kind === 'update' && o.hunks.some((h) => !hunkOld(h)))) || ops.length > 3;
}

/** Cheap, dependency-free classification of a harness tool name. */
export function classifyToolName(name: unknown): string {
  const n = String(name || '').toLowerCase();
  // Before everything else: an ask tool is not a mutation, and `question` must
  // not be mistaken for one just because it ends a turn.
  if (ASKISH.test(n)) return 'ask';
  if (/^(?:todowrite|todoread|todo_write|write_todos|update_plan|todo|todos|plan)$/i.test(n) || /todo/.test(n)) return 'todo';
  if (/web_?fetch|fetch_?url|^fetch$|^curl$/i.test(n)) return 'webfetch';
  if (/web_?search|search_web|websearch|tavily/i.test(n)) return 'websearch';
  if (/^(?:ls|list|list_dir|listdir|list_dir_contents)$/i.test(n)) return 'list';
  if (/patch|apply/.test(n)) return 'patch';
  if (/edit|replace|str_replace|search_replace/.test(n)) return 'edit';
  if (/write|create|save/.test(n)) return 'write';
  if (/read|view|cat|show|open/.test(n)) return 'read';
  if (/bash|shell|exec|run|terminal|command|powershell/.test(n)) return 'bash';
  if (/grep|search|rg/.test(n)) return 'grep';
  if (/glob|find/.test(n)) return 'glob';
  return 'other';
}

/**
 * @returns {{calls:Array, notes:string[], strategy:string}}
 */
export interface PlanResult {
  calls: ToolCall[];
  notes: string[];
  strategy: string;
  receipts: Array<{ path: string | null } & Record<string, unknown>>;
  /**
   * The ops each call carries.
   *
   * The plan is the only place where a call and the change it makes are in the
   * same hand, so the plan records that pairing and the harness's verdict is
   * joined back to it by call id. The text of a call cannot serve as the join
   * key: a repair turn re-anchors the hunk against the real file, so the same
   * change is emitted with the file's own indentation and context.
   */
  landings: Array<{ id: string; ops: Op[] }>;
}

interface EditArraySpec { prop: string; oldKey: string; newKey: string; }

/**
 * Pi's edit tool takes `{ path, edits: [{ oldText, newText }] }` instead of the
 * opencode singular `oldString`/`newString`. Discover the array parameter and
 * its item keys from the schema the harness actually sent.
 */
function editArraySpec(tool: IndexedTool): EditArraySpec | null {
  for (const prop of tool.props) {
    const node = (tool.schema?.properties as Record<string, any> | undefined)?.[prop];
    if (!node || typeof node !== 'object') continue;
    const items = node.items || (Array.isArray(node.anyOf) ? node.anyOf.map((x: any) => x?.items).find(Boolean) : null);
    const props = items?.properties;
    if (!props || typeof props !== 'object') continue;
    const keys = Object.keys(props);
    const oldKey = pickKey(keys, ALIASES.oldString);
    const newKey = pickKey(keys, ALIASES.newString);
    if (oldKey && newKey) return { prop, oldKey, newKey };
  }
  return null;
}

export function planCalls(ops: readonly Op[], tools: unknown[] = [], opts: Opts = {}): PlanResult {
  const index = indexTools(tools);
  const notes: string[] = [];
  const patchT = pickTool(index, 'patch');
  const editT = pickTool(index, 'edit');
  const writeT = pickTool(index, 'write');
  const bashT = pickTool(index, 'bash');
  const editArray = editT ? editArraySpec(editT) : null;

  const prefer = opts.prefer || 'auto';
  const force = ['patch', 'edit', 'write', 'bash'].includes(String(opts.force)) ? String(opts.force) : null;
  const driver = opts.shellDriver || 'node';
  const scripting = opts.shellFallback !== false;
  let strategy = !force && patchT && prefer !== 'edit' && (prefer === 'patch' || needsPatch(ops))
    ? 'patch'
    : (force || 'per-op');
  const calls: ToolCall[] = [];
  const landings: Array<{ id: string; ops: Op[] }> = [];

  const add = (
    tool: IndexedTool,
    values: Record<string, unknown>,
    prefix?: string,
    carries?: readonly Op[],
  ): boolean => {
    const args = buildArgs(tool, values, notes);
    if (!args) return false;
    const base = prefix || opts.idPrefix || 'call';
    const id = `${base}_${randPart()}`;
    calls.push({ id, name: tool.name, args });
    if (carries && carries.length) landings.push({ id, ops: carries.map((o) => o) });
    return true;
  };

  const addEditArray = (
    tool: IndexedTool,
    spec: EditArraySpec,
    path: string | null,
    oldText: string,
    newText: string,
    carries: readonly Op[],
  ): boolean => {
    const pathKey = findParam(tool, 'path');
    if (!pathKey) {
      notes.push(`tool ${tool.name}: no parameter maps to path`);
      return false;
    }
    const args: Record<string, unknown> = {
      [pathKey]: path,
      [spec.prop]: [{ [spec.oldKey]: oldText, [spec.newKey]: newText }],
    };
    const missing = tool.required.filter((r) => !(r in args));
    if (missing.length) {
      notes.push(`tool ${tool.name}: missing required parameter(s) ${missing.join(', ')}`);
      return false;
    }
    const id = `${opts.idPrefix || 'call'}_${randPart()}`;
    calls.push({ id, name: tool.name, args });
    if (carries.length) landings.push({ id, ops: carries.map((o) => o) });
    return true;
  };

  const emitOne = (op: Op, opIndex: number): void => {
    if (op.kind === 'add' || op.kind === 'write') {
      if (force === 'bash' && scripting && bashT && add(bashT, { command: writeBash(op.path, op.content, driver) }, undefined, [op])) return;
      if (writeT && add(writeT, { path: op.path, content: op.content }, undefined, [op])) return;
      if (patchT && add(patchT, { patchText: canonicalPatch([{ ...op, kind: 'add' }], notes) }, undefined, [op])) return;
      if (scripting && bashT && add(bashT, { command: writeBash(op.path, op.content, driver) }, undefined, [op])) return;
      notes.push(`cannot apply ${op.kind} on ${op.path}: no write/patch/bash tool`);
      return;
    }
    if (op.kind === 'update') {
      let hunkIndex = 0;
      for (const h of op.hunks) {
        const old = hunkOld(h);
        const nw = hunkNew(h);
        if (old === nw) { hunkIndex += 1; continue; }
        const editValues: Record<string, any> = { path: op.path, oldString: old, newString: nw };
        if (op.replaceAll === true || h.replaceAll === true) editValues.replaceAll = true;
        // One hunk is one change, so the call carries that hunk alone. The
        // change it makes is named by the op that carries it, which is what
        // the plan records and the verdict is joined to.
        const carries: Op[] = [{ ...op, hunks: [h] }];

        if (old.length) {
          if (force === 'bash' && scripting && bashT
            && add(bashT, { command: replaceBash(op.path, old, nw, driver) }, undefined, carries)) { hunkIndex += 1; continue; }
          if (force === 'patch' && patchT
            && add(patchT, { patchText: canonicalPatch([{ kind: 'update', path: op.path, hunks: [h] }], notes) }, undefined, carries)) { hunkIndex += 1; continue; }
          if (editT && editArray && (force === 'edit' || !force) && op.replaceAll !== true && h.replaceAll !== true
            && addEditArray(editT, editArray, op.path, old, nw, carries)) { hunkIndex += 1; continue; }
          if (editT && (force === 'edit' || !force) && add(editT, editValues, undefined, carries)) { hunkIndex += 1; continue; }
          if (patchT && add(patchT, { patchText: canonicalPatch([{ kind: 'update', path: op.path, hunks: [h] }], notes) }, undefined, carries)) { hunkIndex += 1; continue; }
          if (scripting && bashT && add(bashT, { command: replaceBash(op.path, old, nw, driver) }, undefined, carries)) { hunkIndex += 1; continue; }
          notes.push(`cannot edit ${op.path}: no edit/patch/bash tool`);
          hunkIndex += 1;
          continue;
        }
        // Pure insertion with zero context: edit(oldString) cannot express it.
        if (patchT && add(patchT, { patchText: canonicalPatch([{ kind: 'update', path: op.path, hunks: [h] }], notes) }, undefined, carries)) { hunkIndex += 1; continue; }
        if (scripting && bashT && add(bashT, { command: insertBash(op.path, h.startNew || 1, addedLines(h), driver) }, undefined, carries)) {
          notes.push(`insertion in ${op.path} used a line-number shell fallback (no context in diff)`);
          hunkIndex += 1;
          continue;
        }
        notes.push(`insertion in ${op.path} has no context; add context lines or expose the patch tool`);
        hunkIndex += 1;
      }
      return;
    }
    if (op.kind === 'delete') {
      if (force === 'bash' && bashT && add(bashT, { command: rmCommand(op.path) }, undefined, [op])) return;
      if (patchT && prefer !== 'edit' && add(patchT, { patchText: canonicalPatch([op], notes) }, undefined, [op])) return;
      if (bashT && add(bashT, { command: rmCommand(op.path) }, undefined, [op])) return;
      if (writeT && add(writeT, { path: op.path, content: '' }, undefined, [op])) {
        notes.push(`wrote an empty file instead of deleting ${op.path}`);
        return;
      }
      notes.push(`cannot delete ${op.path}: no patch/bash/write tool`);
      return;
    }
    if (op.kind === 'move') {
      if (force === 'bash' && bashT && add(bashT, { command: mvCommand(op.from || op.path, op.to) }, undefined, [op])) return;
      if (patchT && prefer !== 'edit' && add(patchT, { patchText: canonicalPatch([op], notes) }, undefined, [op])) return;
      if (bashT && add(bashT, { command: mvCommand(op.from || op.path, op.to) }, undefined, [op])) return;
      notes.push(`cannot move ${op.from || op.path}: no patch/bash tool`);
    }
  };

  if (strategy === 'patch' && patchT) {
    const patchOps = ops.filter((o) => o.kind !== 'write');
    // The patch tool is atomic: it lands the whole body or nothing, so the
    // call carries every op the body covers.
    if (patchOps.length) add(patchT, { patchText: canonicalPatch(patchOps, notes) }, undefined, patchOps);
    ops.forEach((op, i) => {
      if (op.kind !== 'write') return;
      emitOne(op, i);
    });
  } else {
    ops.forEach((op, i) => emitOne(op, i));
  }

  // Cap the call count: extra per-file edits collapse into one patch call.
  const maxCalls = opts.maxCalls ?? 0;
  if (maxCalls > 0 && calls.length > maxCalls && patchT) {
    const patchOps = ops.filter((o) => o.kind !== 'write');
    const args = patchOps.length ? buildArgs(patchT, { patchText: canonicalPatch(patchOps, notes) }, notes) : null;
    if (args) {
      calls.length = 0;
      landings.length = 0;
      // The collapsed call carries every op, and it lands as one unit.
      const id = `call_${randPart()}`;
      calls.push({ id, name: patchT.name, args });
      landings.push({ id, ops: patchOps.map((o) => o) });
      strategy = 'patch';
      notes.push(`collapsed the patch into one call because SYMBOLIC_MAX_CALLS=${opts.maxCalls}`);
    }
  }

  // Anchor certificates travel with the plan so a caller can check that every
  // emitted edit rests on an unambiguous anchor.
  const receipts = (ops || []).flatMap((op) => (op.kind === 'update' ? op.hunks || [] : [])
    .filter((h) => h.receipt)
    .map((h) => ({ path: op.path as string | null, ...h.receipt })));

  return { calls, notes, strategy, receipts, landings };
}

/* ---------------------------------- ask ----------------------------------- */

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Property names of the `items` schema under a logical parameter, if declared. */
function itemProps(tool: IndexedTool, logical: string): string[] | null {
  const p = findParam(tool, logical);
  if (!p) return null;
  const node = (tool.schema?.properties as Record<string, any> | undefined)?.[p];
  if (!node || typeof node !== 'object') return null;
  const items = node.items || (Array.isArray(node.anyOf) ? node.anyOf.map((x: any) => x?.items).find(Boolean) : null);
  const props = items?.properties;
  return props && typeof props === 'object' ? Object.keys(props) : null;
}

const pickKey = (keys: readonly string[] | null | undefined, aliases: readonly string[]): string | undefined => (keys || []).find((k) => aliases.some((a) => k.toLowerCase() === a.toLowerCase()))
  || (keys || []).find((k) => aliases.some((a) => k.toLowerCase().includes(a.toLowerCase())));

/** How an ask tool wants its option objects: rich objects or plain strings. */
type OptionShape = 'object' | 'string';

function optionShape(tool: IndexedTool, questionProp: string, optionProp: string): OptionShape {
  const node = (tool.schema?.properties as Record<string, any> | undefined)?.[questionProp];
  const items = node?.items?.properties?.[optionProp]?.items;
  if (!items) return 'object';
  if (items.type === 'string') return 'string';
  return 'object';
}

/** Same question for a top-level options array (flat ask tools). */
function flatOptionShape(tool: IndexedTool, optionProp: string): OptionShape {
  const items = (tool.schema?.properties as Record<string, any> | undefined)?.[optionProp]?.items;
  if (!items) return 'object';
  if (items.type === 'string') return 'string';
  return 'object';
}

function askOptions(q: Question, shape: OptionShape): Array<string | { label: string; description: string }> {
  return (q.options || []).map((o) => (shape === 'string'
    ? `${o.label} — ${o.description}`
    : { label: String(o.label), description: String(o.description ?? '') }));
}

/**
 * One `question`-shaped tool call for a plan of questions.
 *
 * opencode v2 (`question`) takes `{questions:[{question, header, options:[{label,
 * description}], multiple?}]}` and answers `{answers:[[labels…]]}`. A flat ask
 * tool (one prompt per call) gets one call per question, with the choices
 * numbered into the prompt so a typed number or path still resolves.
 */
export function buildAskCalls(questions: readonly Question[], tools: unknown[] = [], notes: string[] = [], prefix = 'sym_ask'): ToolCall[] {
  const index = indexTools(tools);
  const tool = pickTool(index, 'ask');
  if (!tool) {
    notes.push('no ask tool (opencode `question`) is available; the question is being asked in text');
    return [];
  }
  const plan = Array.isArray(questions) ? questions.filter((q) => q && q.options?.length) : [];
  if (!plan.length) return [];

  const call = (args: Record<string, unknown>): ToolCall => ({ id: makeId(prefix), name: tool.name, args });
  const nestedProp = findParam(tool, 'askQuestions');

  if (nestedProp) {
    const keys = itemProps(tool, 'askQuestions');
    const items = plan.map((q: Question) => {
      const item: Record<string, any> = {};
      const set = (logical: string, value: unknown) => {
        const key = pickKey(keys, ALIASES[logical]);
        if (key) item[key] = value;
        else if (!keys) item[logical === 'askPrompt' ? 'question' : logical === 'askHeader' ? 'header' : 'options'] = value;
      };
      set('askPrompt', String(q.question));
      set('askHeader', clip(q.header || 'Question', 30));
      const optKey = pickKey(keys, ALIASES.askOptions);
      if (optKey) item[optKey] = askOptions(q, optionShape(tool, nestedProp, optKey));
      else if (!keys) item.options = askOptions(q, 'object');
      if (!keys || keys.some((k) => k.toLowerCase() === 'multiple')) item.multiple = q.multiple === true;
      return item;
    });
    const args = { [nestedProp]: items };
    const missing = tool.required.filter((r) => !(r in args));
    if (missing.length) {
      notes.push(`tool ${tool.name}: missing required parameter(s) ${missing.join(', ')}`);
      return [];
    }
    return [call(args)];
  }

  const promptKey = findParam(tool, 'askPrompt');
  if (!promptKey) {
    notes.push(`tool ${tool.name}: no parameter maps to a question prompt`);
    return [];
  }
  const optKey = pickKey(tool.props, ALIASES.askOptions);
  const shape = optKey ? flatOptionShape(tool, optKey) : null;

  return plan.map((q) => {
    const numbered = q.options.map((o: QuestionOption, i: number) => `  ${i + 1}. ${o.label} — ${o.description}`).join('\n');
    const args: Record<string, unknown> = { [promptKey]: `${q.question}\n${numbered}\nReply with the number(s), the path, or "all".` };
    if (optKey) args[optKey] = askOptions(q, shape ?? 'object');
    const missing = tool.required.filter((r) => !(r in args));
    if (missing.length) {
      notes.push(`tool ${tool.name}: missing required parameter(s) ${missing.join(', ')}`);
      return null;
    }
    return call(args);
  }).filter((call): call is ToolCall => call !== null);
}

export function buildReadCalls(paths: readonly string[], tools: unknown[] = [], notes: string[] = [], prefix = 'sym_read'): ToolCall[] {
  const index = indexTools(tools);
  const readT = pickTool(index, 'read');
  if (!readT) {
    notes.push('preflight read requested but no read tool is available');
    return [];
  }
  return paths.map((p) => {
    const args = buildArgs(readT, { path: p }, notes);
    return args ? { id: makeId(prefix), name: readT.name, args } : null;
  }).filter((call): call is ToolCall => call !== null);
}

export function buildDirectToolCall(
  direct: { kind: string; values: Record<string, unknown> },
  tools: unknown[] = [],
  notes: string[] = [],
  opts: Opts = {},
): ToolCall | null {
  const index = indexTools(tools);
  const kind = direct.kind;
  // A search request whose tool is missing degrades to a local scan: Thaum
  // walks the repository itself (bounded, deterministic) and returns the hits
  // in a bash or read channel.
  if ((kind === 'grep' || kind === 'glob') && !pickTool(index, kind)) {
    const searchRoot = resolveSearchRoot(
      typeof direct.values.root === 'string' && direct.values.root ? String(direct.values.root) : undefined,
      opts,
    );
    const text = searchRoot === null
      ? `local ${kind === 'grep' ? 'scan' : 'glob scan'} unavailable: no project directory is known for this request; send X-Symbolic-Root, include a Working directory in the context, or start the server from the project directory`
      : runLocalSearch(kind, direct.values, notes, opts, searchRoot);
    if (searchRoot === null) notes.push('local search needs a project directory (none is known for this request)');
    const textT = pickTool(index, 'bash') || pickTool(index, 'read');
    if (!textT) {
      notes.push(`no ${kind} tool and no text channel to report the local scan result`);
      return null;
    }
    const isBash = /bash|shell|exec|run|terminal|command/i.test(textT.name);
    // The scan output carries caller-supplied text (the pattern) and repository
    // file paths. In a bash channel that data must never become executable
    // shell: one single-quoted printf argument keeps every metacharacter data.
    const channel = isBash ? { command: `printf '%s\\n' ${q(text)}` } : { path: text };
    const args = buildArgs(textT, channel, notes);
    return args ? { id: makeId('call'), name: textT.name, args } : null;
  }
  const tool = pickTool(index, kind);
  if (!tool) {
    // Directory listing can fall back to read on harnesses where read handles
    // directories (opencode read does).
    if (kind === 'list') {
      const readT = pickTool(index, 'read');
      if (readT) {
        const args = buildArgs(readT, { path: direct.values.path ?? '.' }, notes);
        return args ? { id: makeId('call'), name: readT.name, args } : null;
      }
    }
    notes.push(`no ${kind} tool available for this request`);
    return null;
  }
  const v = direct.values || {};
  let values: Record<string, unknown>;
  switch (kind) {
    case 'bash':
      values = { command: v.command };
      break;
    case 'read':
      values = { path: v.path };
      if (v.offset != null) values.offset = v.offset;
      if (v.limit != null) values.limit = v.limit;
      break;
    case 'list':
      values = v.path != null ? { path: v.path } : {};
      break;
    case 'grep':
    case 'glob':
      values = { pattern: v.pattern };
      if (v.path != null) values.path = v.path;
      if (v.include != null) values.include = v.include;
      break;
    case 'webfetch':
      values = { url: v.url };
      if (v.format != null) values.format = v.format;
      break;
    case 'websearch':
      values = { query: v.query };
      break;
    case 'todo':
      values = { todos: v.todos };
      break;
    default:
      values = { ...v };
  }
  const args = buildArgs(tool, values, notes);
  return args ? { id: makeId('call'), name: tool.name, args } : null;
}

/**
 * The directory a local scan may walk.
 *
 * Returns:
 *   - a string: the contained root to scan;
 *   - null: the request has no project directory (fail closed, never fall back
 *     to the service's own cwd);
 *   - undefined: a requested root escaped the configured root and is ignored,
 *     leaving the configured root in charge.
 */
function resolveSearchRoot(requested: string | undefined, opts: Opts = {}): string | null | undefined {
  if (opts.rootUnavailable) return null;
  const base = resolve(String(opts.root || config.root || process.cwd()));
  if (!requested) return base;
  const abs = resolve(base, requested);
  const rel = relative(base, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) return base;
  return abs;
}

function scopeMatches(rel: string, scope: string, include: string): boolean {
  if (scope) {
    const p = scope.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (/[*?[]/.test(p)) {
      let re: RegExp;
      try { re = new RegExp(`^${globToRegex(p)}$`); } catch { re = null as unknown as RegExp; }
      if (!re || !re.test(rel)) return false;
    } else if (!(rel === p || rel.startsWith(`${p}/`))) return false;
  }
  if (include) {
    const inc = include.replace(/\\/g, '/').replace(/^\.\//, '');
    let re: RegExp;
    try { re = new RegExp(`^${globToRegex(inc)}$`); } catch { return true; }
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    if (!re.test(rel) && !(inc.indexOf('/') < 0 && re.test(base))) return false;
  }
  return true;
}

/**
 * Handwritten fallback for a missing grep/glob tool: the same bounded, sorted
 * repo walk the resolver uses (src/resolve.ts), run literally for grep or by
 * filename glob, with optional path/include narrowing. No external tool
 * required — just the walk and its results, ready to be shown via a bash or
 * read channel.
 */
function runLocalSearch(
  kind: string,
  values: Record<string, unknown>,
  notes: string[] = [],
  opts: Opts = {},
  root?: string,
): string {
  const pattern = String(values.pattern || '');
  const scope = typeof values.path === 'string' ? values.path : '';
  const include = typeof values.include === 'string' ? values.include : '';
  const searchOpts = root ? { ...opts, root } : opts;
  const out: string[] = [];
  if (kind === 'grep') {
    const scan = grepRepo(pattern, searchOpts);
    if (!scan.available) {
      notes.push(`repo scan unavailable: no readable files under ${scan.root || '(unresolvable root)'}`);
      return `local scan unavailable (no readable files to search for "${pattern}")`;
    }
    const hits = scan.hits.filter((h) => scopeMatches(h.path, scope, include));
    out.push(`local scan for "${pattern}" — ${hits.length} file(s), ${scan.files} scanned`);
    for (const h of hits) out.push(`  ${h.path}:${h.lines.join(':')}  (${h.count} match(es))`);
    if (!hits.length) out.push('  (no matches in the scanned files)');
    if (scan.truncated) out.push('  (scan hit its file or byte budget; results may be incomplete)');
    return out.join('\n');
  }
  const scan = globRepo(pattern, searchOpts);
  if (!scan.available) {
    notes.push(`repo scan unavailable: no readable files under ${scan.root || '(unresolvable root)'}`);
    return `local scan unavailable (no readable files to list matching "${pattern}")`;
  }
  const files = scan.files.filter((rel) => scopeMatches(rel, scope, include));
  out.push(`local glob scan for "${pattern}" — ${files.length} file(s), ${scan.scanned} scanned`);
  for (const rel of files) out.push(`  ${rel}`);
  if (!files.length) out.push('  (no files matched)');
  if (scan.truncated) out.push('  (scan hit its file or byte budget; results may be incomplete)');
  return out.join('\n');
}
