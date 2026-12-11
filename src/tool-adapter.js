// Turns internal file operations into OpenAI-style tool_calls, adapting to the
// tool schemas the harness actually sent in this request. No hard-coded tool
// names: if opencode renames `path` to `filePath`, or offers `patch` instead of
// `edit`, this layer follows the schema.

import { randomUUID } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';

const NAME_SETS = {
  patch: ['patch', 'apply_patch', 'applypatch', 'apply-patch', 'multi_patch'],
  edit: ['edit', 'str_replace_editor', 'str_replace', 'replace_in_file', 'replace_string', 'edit_file', 'search_replace'],
  write: ['write', 'write_file', 'create_file', 'fs_write', 'file_write'],
  bash: ['bash', 'shell', 'execute', 'run_command', 'terminal', 'exec_command'],
  read: ['read', 'read_file', 'view_file', 'cat_file'],
  glob: ['glob', 'list', 'find_files', 'list_files'],
  grep: ['grep', 'search', 'rg', 'search_files'],
};

const ALIASES = {
  path: ['path', 'filePath', 'file_path', 'filepath', 'file', 'filename', 'file_name', 'target', 'uri', 'relativePath', 'relative_path', 'targetFile', 'target_file'],
  oldString: ['oldString', 'old_string', 'old_str', 'oldstr', 'old', 'before', 'search', 'find', 'original', 'existing', 'oldText', 'old_text', 'searchText'],
  newString: ['newString', 'new_string', 'new_str', 'newstr', 'new', 'after', 'replacement', 'replace', 'updated', 'newText', 'new_text', 'replaceText'],
  content: ['content', 'text', 'body', 'fileContent', 'file_content', 'data', 'code', 'source', 'contents'],
  patchText: ['patchText', 'patch_text', 'patch', 'diff', 'input', 'patchContent', 'patch_content', 'patchInput'],
  replaceAll: ['replaceAll', 'replace_all', 'all', 'global', 'everywhere'],
  command: ['command', 'cmd', 'shell', 'script', 'bash', 'input', 'commandLine', 'command_line'],
  pattern: ['pattern', 'query', 'regex', 'include', 'glob', 'search'],
};

const BLOCKED = /todo|task|plan|question|invalid|batch|parallel|think/i;

export function indexTools(tools = []) {
  return (Array.isArray(tools) ? tools : []).map((t, i) => {
    const fn = t && typeof t === 'object' ? (t.function || t) : {};
    const name = String(fn.name || t?.name || `tool_${i}`);
    const schema = fn.parameters || fn.input_schema || t?.parameters || t?.input_schema || {};
    const props = schema.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties) : [];
    const required = Array.isArray(schema.required) ? schema.required : [];
    return { name, props, required, raw: t };
  }).filter((t) => t.name && !BLOCKED.test(t.name));
}

export function pickTool(index, kind) {
  const names = Array.isArray(kind) ? kind : (NAME_SETS[kind] || [kind]);
  for (const n of names) {
    const hit = index.find((t) => t.name.toLowerCase() === n.toLowerCase());
    if (hit) return hit;
  }
  for (const n of names) {
    const hit = index.find((t) => t.name.toLowerCase().includes(n.toLowerCase()));
    if (hit) return hit;
  }
  return null;
}

function findParam(tool, logical) {
  const aliases = ALIASES[logical] || [logical];
  const lower = tool.props.map((p) => [p, p.toLowerCase()]);
  for (const a of aliases) {
    const exact = lower.find(([, l]) => l === a.toLowerCase());
    if (exact) return exact[0];
  }
  for (const a of aliases) {
    const partial = lower.find(([, l]) => l.includes(a.toLowerCase()) || a.toLowerCase().includes(l));
    if (partial) return partial[0];
  }
  return null;
}

export function buildArgs(tool, values, notes = []) {
  const args = {};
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

/* ------------------------- canonical *** Begin Patch ----------------------- */

export function canonicalPatch(ops, notes = []) {
  const out = ['*** Begin Patch'];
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
      }
    } else if (op.kind === 'write') {
      notes.push(`whole-file write on ${op.path} cannot be expressed as a patch; use the write tool`);
    }
  }
  out.push('*** End Patch');
  return out.join('\n') + '\n';
}

/* ------------------------- shell fallbacks (safe) -------------------------- */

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
const DRIVER_B64 = Buffer.from(PY_DRIVER).toString('base64');

function pyCall(payload) {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64');
  return `python3 -c "import base64;exec(base64.b64decode('${DRIVER_B64}').decode())" '${b64}'`;
}

function q(p) {
  return `'${String(p).replace(/'/g, `'\\''`)}'`;
}

const rmCommand = (p) => `rm -f -- ${q(p)}`;
const mvCommand = (a, b) => `mkdir -p -- ${q(b.split('/').slice(0, -1).join('/') || '.')} && mv -- ${q(a)} ${q(b)}`;
const writeBash = (p, content) => pyCall({ op: 'write', p, content });
const replaceBash = (p, old, nw) => pyCall({ op: 'replace', p, old, new: nw });
const insertBash = (p, line, lines) => pyCall({ op: 'insert', p, line, lines });
const addedLines = (h) => h.changes.filter((c) => c.type === 'add').map((c) => c.text);

function needsPatch(ops) {
  return ops.some((o) => o.kind === 'delete' || o.kind === 'move' || (o.kind === 'update' && o.hunks.some((h) => !hunkOld(h)))) || ops.length > 3;
}

/**
 * @returns {{calls:Array, notes:string[], strategy:string}}
 */
export function planCalls(ops, tools = [], opts = {}) {
  const index = indexTools(tools);
  const notes = [];
  const patchT = pickTool(index, 'patch');
  const editT = pickTool(index, 'edit');
  const writeT = pickTool(index, 'write');
  const bashT = pickTool(index, 'bash');

  const prefer = opts.prefer || 'auto';
  const strategy = patchT && prefer !== 'edit' && (prefer === 'patch' || needsPatch(ops)) ? 'patch' : 'per-op';
  const calls = [];

  const add = (tool, values, prefix) => {
    const args = buildArgs(tool, values, notes);
    if (!args) return false;
    calls.push({ id: makeId(prefix || opts.idPrefix || 'call'), name: tool.name, args });
    return true;
  };

  const emitOne = (op) => {
    if (op.kind === 'add' || op.kind === 'write') {
      if (writeT && add(writeT, { path: op.path, content: op.content })) return;
      if (patchT && add(patchT, { patchText: canonicalPatch([{ ...op, kind: 'add' }], notes) })) return;
      if (bashT && add(bashT, { command: writeBash(op.path, op.content) })) return;
      notes.push(`cannot apply ${op.kind} on ${op.path}: no write/patch/bash tool`);
      return;
    }
    if (op.kind === 'update') {
      for (const h of op.hunks) {
        const old = hunkOld(h);
        const nw = hunkNew(h);
        if (old === nw) continue;
        if (old.length) {
          if (editT && add(editT, { path: op.path, oldString: old, newString: nw })) continue;
          if (patchT && add(patchT, { patchText: canonicalPatch([{ kind: 'update', path: op.path, hunks: [h] }], notes) })) continue;
          if (bashT && add(bashT, { command: replaceBash(op.path, old, nw) })) continue;
          notes.push(`cannot edit ${op.path}: no edit/patch/bash tool`);
          continue;
        }
        // Pure insertion with zero context: edit(oldString) cannot express it.
        if (patchT && add(patchT, { patchText: canonicalPatch([{ kind: 'update', path: op.path, hunks: [h] }], notes) })) continue;
        if (bashT && add(bashT, { command: insertBash(op.path, h.startNew || 1, addedLines(h)) })) {
          notes.push(`insertion in ${op.path} used a line-number shell fallback (no context in diff)`);
          continue;
        }
        notes.push(`insertion in ${op.path} has no context; add context lines or expose the patch tool`);
      }
      return;
    }
    if (op.kind === 'delete') {
      if (patchT && prefer !== 'edit' && add(patchT, { patchText: canonicalPatch([op], notes) })) return;
      if (bashT && add(bashT, { command: rmCommand(op.path) })) return;
      if (writeT && add(writeT, { path: op.path, content: '' })) {
        notes.push(`wrote an empty file instead of deleting ${op.path}`);
        return;
      }
      notes.push(`cannot delete ${op.path}: no patch/bash/write tool`);
      return;
    }
    if (op.kind === 'move') {
      if (patchT && prefer !== 'edit' && add(patchT, { patchText: canonicalPatch([op], notes) })) return;
      if (bashT && add(bashT, { command: mvCommand(op.from || op.path, op.to) })) return;
      notes.push(`cannot move ${op.from || op.path}: no patch/bash tool`);
    }
  };

  if (strategy === 'patch' && patchT) {
    const patchOps = ops.filter((o) => o.kind !== 'write');
    if (patchOps.length) add(patchT, { patchText: canonicalPatch(patchOps, notes) });
    for (const op of ops.filter((o) => o.kind === 'write')) emitOne(op);
  } else {
    for (const op of ops) emitOne(op);
  }

  return { calls, notes, strategy };
}

export function buildReadCalls(paths, tools = [], notes = []) {
  const index = indexTools(tools);
  const readT = pickTool(index, 'read');
  if (!readT) {
    notes.push('preflight read requested but no read tool is available');
    return [];
  }
  return paths.map((p) => {
    const args = buildArgs(readT, { path: p }, notes);
    return args ? { id: makeId('sym_read'), name: readT.name, args } : null;
  }).filter(Boolean);
}

export function buildDirectToolCall(direct, tools = [], notes = []) {
  const index = indexTools(tools);
  const kind = direct.kind;
  const tool = pickTool(index, kind);
  if (!tool) {
    notes.push(`no ${kind} tool available for this request`);
    return null;
  }
  const values = kind === 'bash'
    ? { command: direct.values.command }
    : kind === 'read'
      ? { path: direct.values.path }
      : { pattern: direct.values.pattern };
  const args = buildArgs(tool, values, notes);
  return args ? { id: makeId('call'), name: tool.name, args } : null;
}
