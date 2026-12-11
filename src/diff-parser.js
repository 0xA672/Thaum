// Multi-format diff parser -> a small, harness-neutral operation list.
//
// Supported shapes:
//   * git / unified diff (with or without hunk headers, with /dev/null, renames)
//   * "*** Begin Patch" (OpenAI apply_patch / opencode patch tool)
//   * Aider-style <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks
//   * A bare path header + fenced whole-file payload
//
// Internal ops:
//   {kind:'add',    path, content}
//   {kind:'write',  path, content}   // full overwrite
//   {kind:'update', path, hunks:[{changes:[{type:'ctx'|'del'|'add',text}], header, startOld, startNew}]}
//   {kind:'delete', path}
//   {kind:'move',   from, to}

import { normalizeText, diffScore } from './normalize.js';

const PATH_HINT = /^(?:file|path|filename|target|write|create|update|edit)\s*[:=]\s*(.+)$/i;

export function extractPathHint(line) {
  const s = String(line || '').trim();
  let m = PATH_HINT.exec(s);
  if (m) return unquote(m[1].trim());
  m = /^(?:cat\s*>\s*|tee\s+)(.+?)\s*<<['"]?\w+['"]?$/.exec(s);
  if (m) return unquote(m[1].trim());
  // A bare line that looks exactly like a relative file path.
  m = /^[`"']?((?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]{1,10})[`"']?$/.exec(s);
  if (m) return m[1];
  return null;
}

function unquote(s) {
  return s.replace(/^["'`]|["'`]$/g, '');
}

export function cleanPath(p) {
  if (!p) return null;
  let s = unquote(String(p).trim()).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s.includes('\0') || s.includes('\n') || s.includes('\r')) return null;
  if (s.startsWith('/') || s.startsWith('~') || /^[a-z]:/i.test(s)) return null;
  const parts = s.split('/').filter(Boolean);
  if (!parts.length || parts.some((x) => x === '..' || x === '.')) return null;
  return parts.join('/');
}

function pathFromHeader(line) {
  let rest = line.slice(4).split('\t')[0].trim();
  if (!rest || rest === '/dev/null') return rest || null;
  rest = unquote(rest).replace(/^[ab]\//, '').replace(/^\.\//, '');
  return rest || null;
}

export function hunkOld(hunk) {
  return hunk.changes.filter((c) => c.type !== 'add').map((c) => c.text).join('\n');
}

export function hunkNew(hunk) {
  return hunk.changes.filter((c) => c.type !== 'del').map((c) => c.text).join('\n');
}

/** Normalize + detect + parse. Accepts raw text or a normalizeText() result. */
export function parseAny(input, opts = {}) {
  const norm = typeof input === 'string' || input == null ? normalizeText(input ?? '', opts) : input;
  const lines = norm.lines;
  const warnings = [];
  let res;

  if (/^\*\*\* Begin Patch/m.test(norm.text)) {
    res = parseBeginPatch(lines, warnings);
  } else if (lines.some((l) => /^<<<<<<<\s*(?:SEARCH|OLD|ORIGINAL)/i.test(l))) {
    res = parseSearchReplace(lines, warnings, opts);
  } else if (isUnified(lines)) {
    res = parseUnified(lines, warnings, opts);
  } else if (isWholeFile(lines, norm)) {
    res = parseWholeFile(lines, warnings, norm, opts);
  } else {
    res = { ops: [], format: 'unknown' };
  }

  const ops = sanitizeOps(res.ops, warnings);
  if (res.format !== 'unknown' && !ops.length) {
    warnings.push('recognized a diff shape but could not extract any file operation');
  }
  return { ...res, ops, warnings, normalized: norm.text };
}

function isUnified(lines) {
  const strong = lines.some((l) => /^(?:diff --git |--- |\+\+\+ |@@ |Index: |new file mode|deleted file mode|rename from )/.test(l));
  if (strong) return true;
  const loose = lines.filter((l) => /^[+\-]/.test(l) && !/^(?:---|\+\+\+)/.test(l)).length;
  return loose >= 2 && lines.some((l) => PATH_HINT.test(l) || /:\s*$/.test(l));
}

function isWholeFile(lines, norm) {
  if (!norm.hadFences && !lines.slice(0, 3).some((l) => PATH_HINT.test(l))) return false;
  return lines.length >= 2 && lines.slice(0, 5).some((l) => extractPathHint(l));
}

export function sanitizeOps(ops, warnings) {
  const out = [];
  for (const op of ops || []) {
    const path = op.kind === 'move' ? cleanPath(op.from) : cleanPath(op.path);
    const to = op.kind === 'move' ? cleanPath(op.to) : null;
    if (!path || (op.kind === 'move' && !to)) {
      warnings.push(`rejected unsafe or missing path: ${op.path || op.from || '(empty)'}`);
      continue;
    }
    const copy = { ...op, path, ...(to ? { to } : {}) };
    if (op.kind === 'update') {
      copy.hunks = (op.hunks || []).filter((h) => hunkOld(h) !== hunkNew(h));
      if (!copy.hunks.length) {
        warnings.push(`skipped no-op update on ${path}`);
        continue;
      }
    }
    out.push(copy);
  }
  return out;
}

/* ------------------------------- unified diff ------------------------------ */

function parseUnified(lines, warnings, opts) {
  const ops = [];
  let cur = null;
  let hunk = null;
  let pendingPath = opts.defaultPath || null;
  let sawHeader = false;

  const ensureCur = () => {
    if (!cur) cur = { path: pendingPath || null, hunks: [], isNew: false, isDeleted: false, renameFrom: null, renameTo: null, noNL: false };
    return cur;
  };
  const ensureHunk = () => {
    ensureCur();
    if (!hunk) hunk = { changes: [], header: null, startOld: null, startNew: null };
    return hunk;
  };
  const flushHunk = () => {
    if (hunk && hunk.changes.length) ensureCur().hunks.push(hunk);
    hunk = null;
  };
  const flushFile = () => {
    flushHunk();
    if (!cur) return;
    if (!cur.path) {
      warnings.push('diff file section has no path; skipped');
      cur = null;
      return;
    }
    if (cur.isDeleted) {
      ops.push({ kind: 'delete', path: cur.path });
    } else if (cur.isNew) {
      const adds = cur.hunks.flatMap((h) => h.changes.filter((c) => c.type === 'add' || c.type === 'ctx').map((c) => c.text));
      ops.push({ kind: 'add', path: cur.path, content: adds.join('\n') + (cur.noNL ? '' : '\n') });
    } else {
      if (cur.renameTo) ops.push({ kind: 'move', from: cur.renameFrom || cur.path, to: cur.renameTo });
      if (cur.hunks.length) ops.push({ kind: 'update', path: cur.renameTo || cur.path, hunks: cur.hunks });
    }
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^diff --git /.test(line)) {
      flushFile();
      pendingPath = null;
      const toks = line.match(/(?:"[^"]+"|\S+)/g) || [];
      const b = (toks[toks.length - 1] || '').replace(/^["']|["']$/g, '').replace(/^b\//, '').replace(/^\.\//, '');
      ensureCur().path = b || null;
      sawHeader = true;
      continue;
    }
    if (/^rename (?:from|to)\s+/.test(line)) {
      const isTo = /^rename to\s+/.test(line);
      const p = line.replace(/^rename (?:from|to)\s+/, '').trim();
      if (isTo) ensureCur().renameTo = p;
      else {
        ensureCur().renameFrom = p;
        if (!ensureCur().path) ensureCur().path = p;
      }
      continue;
    }
    if (/^(?:new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|index |Binary files |GIT binary patch)/.test(line)) {
      if (/^new file mode/.test(line)) ensureCur().isNew = true;
      if (/^deleted file mode/.test(line)) ensureCur().isDeleted = true;
      if (/^Binary files/.test(line)) warnings.push('binary diffs are not supported');
      sawHeader = true;
      continue;
    }
    if (/^--- /.test(line)) {
      const p = pathFromHeader(line);
      if (cur && (cur.hunks.length || (hunk && hunk.changes.length)) && cur.path && p && cur.path !== p) flushFile();
      if (p === '/dev/null') ensureCur().isNew = true;
      else if (p) ensureCur().path = ensureCur().path || p;
      sawHeader = true;
      continue;
    }
    if (/^\+\+\+ /.test(line)) {
      const p = pathFromHeader(line);
      if (p === '/dev/null') ensureCur().isDeleted = true;
      else if (p) ensureCur().path = p;
      sawHeader = true;
      continue;
    }
    if (/^@@ /.test(line)) {
      flushHunk();
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      hunk = { changes: [], header: line, startOld: m ? Number(m[1]) : null, startNew: m ? Number(m[2]) : null };
      ensureCur();
      continue;
    }
    if (/^\\ No newline/.test(line)) {
      if (cur) cur.noNL = true;
      continue;
    }
    if (/^Index: /.test(line)) {
      flushFile();
      pendingPath = line.slice(7).trim();
      sawHeader = true;
      continue;
    }
    if (!hunk && PATH_HINT.test(line)) {
      const p = extractPathHint(line);
      if (p) pendingPath = p;
      continue;
    }

    if (hunk) {
      if (line === '') { hunk.changes.push({ type: 'ctx', text: '' }); continue; }
      const c = line[0];
      if (c === '+') { hunk.changes.push({ type: 'add', text: line.slice(1) }); continue; }
      if (c === '-') { hunk.changes.push({ type: 'del', text: line.slice(1) }); continue; }
      if (c === ' ') { hunk.changes.push({ type: 'ctx', text: line.slice(1) }); continue; }
      if (/^(?:diff --git |\*\*\* |<<<<<<<|>>>>>>>|=======)/.test(line)) { flushHunk(); i--; continue; }
      // Tolerant: a context line that lost its leading space.
      hunk.changes.push({ type: 'ctx', text: line });
      continue;
    }

    // Loose diff: "+"/"-" lines with no @@ header at all.
    if (/^[+\-]/.test(line) && (cur || pendingPath || sawHeader)) {
      ensureHunk();
      hunk.changes.push({ type: line[0] === '+' ? 'add' : 'del', text: line.slice(1) });
    }
    // Everything else (prose, blank lines outside a hunk) is ignored.
  }
  flushFile();
  return { ops, format: 'unified' };
}

/* ----------------------------- *** Begin Patch ----------------------------- */

function parseBeginPatch(lines, warnings) {
  const ops = [];
  let cur = null;
  let hunk = null;

  const flushHunk = () => {
    if (hunk && hunk.changes.length && cur && cur.kind === 'update') cur.hunks.push(hunk);
    hunk = null;
  };
  const flush = () => {
    flushHunk();
    if (!cur) return;
    if (cur.kind === 'add') {
      ops.push({ kind: 'add', path: cur.path, content: cur.lines.join('\n') + (cur.noNL ? '' : '\n') });
    } else if (cur.kind === 'delete') {
      ops.push({ kind: 'delete', path: cur.path });
    } else if (cur.kind === 'update') {
      if (cur.moveTo) ops.push({ kind: 'move', from: cur.path, to: cur.moveTo });
      if (cur.hunks.length) ops.push({ kind: 'update', path: cur.moveTo || cur.path, hunks: cur.hunks });
    }
    cur = null;
  };

  for (const line of lines) {
    if (/^\*\*\* (?:Begin|End) Patch/.test(line)) { flush(); continue; }
    let m;
    if ((m = /^\*\*\* Add File:\s*(.+)$/.exec(line))) {
      flush();
      cur = { kind: 'add', path: m[1].trim(), lines: [], noNL: false };
      continue;
    }
    if ((m = /^\*\*\* Delete File:\s*(.+)$/.exec(line))) {
      flush();
      cur = { kind: 'delete', path: m[1].trim() };
      continue;
    }
    if ((m = /^\*\*\* Update File:\s*(.+)$/.exec(line))) {
      flush();
      cur = { kind: 'update', path: m[1].trim(), hunks: [], moveTo: null };
      hunk = { changes: [], header: null, startOld: null, startNew: null };
      continue;
    }
    if ((m = /^\*\*\* Move to:\s*(.+)$/.exec(line))) {
      if (cur) cur.moveTo = m[1].trim();
      continue;
    }
    if (!cur) continue;

    if (/^@@/.test(line)) {
      if (cur.kind === 'update') {
        if (hunk && hunk.changes.length) cur.hunks.push(hunk);
        hunk = { changes: [], header: line, startOld: null, startNew: null };
      }
      continue;
    }
    if (/^\*\*\* End of File/.test(line)) {
      if (cur.kind === 'add') cur.noNL = true;
      continue;
    }
    if (cur.kind === 'add') {
      if (line.startsWith('+')) cur.lines.push(line.slice(1));
      else if (line.trim() === '') cur.lines.push('');
      continue;
    }
    if (cur.kind === 'delete') continue;

    if (!hunk) hunk = { changes: [], header: null, startOld: null, startNew: null };
    if (line.startsWith('+')) hunk.changes.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) hunk.changes.push({ type: 'del', text: line.slice(1) });
    else if (line.startsWith(' ')) hunk.changes.push({ type: 'ctx', text: line.slice(1) });
    else if (line === '') hunk.changes.push({ type: 'ctx', text: '' });
    else if (line.startsWith('\\')) { /* no-newline marker */ }
    else warnings.push(`ignored unrecognized line inside patch: ${line.slice(0, 60)}`);
  }
  flush();
  return { ops, format: 'begin-patch' };
}

/* --------------------------- SEARCH / REPLACE ------------------------------ */

function parseSearchReplace(lines, warnings, opts) {
  const ops = [];
  let pendingPath = opts.defaultPath || null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!/^<<<<<<</.test(line)) {
      const p = extractPathHint(line);
      if (p) pendingPath = p;
      i++;
      continue;
    }
    const inline = /^<<<<<<<\s*(?:SEARCH|OLD|ORIGINAL)\s+(.+)$/i.exec(line);
    const path = inline ? unquote(inline[1].trim()) : pendingPath;
    const oldLines = [];
    i++;
    while (i < lines.length && !/^=======/.test(lines[i])) { oldLines.push(lines[i]); i++; }
    if (i >= lines.length) { warnings.push('unterminated SEARCH block'); break; }
    i++; // =======
    const newLines = [];
    while (i < lines.length && !/^>>>>>>>/.test(lines[i])) { newLines.push(lines[i]); i++; }
    i++; // >>>>>>>
    const changes = [
      ...oldLines.map((text) => ({ type: 'del', text })),
      ...newLines.map((text) => ({ type: 'add', text })),
    ];
    ops.push({
      kind: 'update',
      path: path || opts.defaultPath || null,
      hunks: [{ changes, header: null, startOld: null, startNew: null }],
    });
  }
  return { ops, format: 'search-replace' };
}

/* ------------------------------ whole file -------------------------------- */

function parseWholeFile(lines, warnings, norm, opts) {
  let path = null;
  let start = 0;
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const p = extractPathHint(lines[i]);
    if (p) { path = p; start = i + 1; break; }
  }
  if (!path) return { ops: [], format: 'whole-file' };

  let contentLines = lines.slice(start);
  const heredoc = /<<['"]?(\w+)['"]?/.exec(lines[start - 1] || '');
  if (heredoc) {
    const end = contentLines.findIndex((l) => l.trim() === heredoc[1]);
    if (end >= 0) contentLines = contentLines.slice(0, end);
  }
  const content = contentLines.join('\n').replace(/\n+$/, '') + '\n';
  if (!content.trim()) warnings.push('whole-file payload is empty');
  return { ops: [{ kind: 'write', path, content }], format: 'whole-file' };
}
