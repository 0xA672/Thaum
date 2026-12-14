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

function rootPrefix(opts = {}) {
  if (!opts.root) return null;
  const r = unquote(String(opts.root).replace(/\\/g, '/')).replace(/\/+$/, '').normalize('NFC');
  return r || null;
}

/**
 * @param {string} p raw path from a diff or NL command
 * @param {{root?: string, stripAbsolute?: boolean}} [opts] absolute-path policy
 */
export function cleanPath(p, opts = {}) {
  if (!p) return null;
  let s = unquote(String(p).trim()).replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
  if (!s || s.includes('\0') || s.includes('\n') || s.includes('\r')) return null;
  const absolute = s.startsWith('/') || s.startsWith('~') || /^[a-z]:/i.test(s);
  if (absolute) {
    const root = rootPrefix(opts);
    if (root && (s === root || s.startsWith(`${root}/`))) {
      s = s.slice(root.length).replace(/^\/+/, '');
    } else if (opts.stripAbsolute) {
      s = s.replace(/^[a-z]:/i, '').replace(/^\/+/, '');
    } else {
      return null;
    }
  }
  if (s.startsWith('~')) return null;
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
  const warnings = Array.isArray(norm.warnings) ? [...norm.warnings] : [];
  const decisions = [];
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

  const ops = sanitizeOps(res.ops, warnings, { ...opts, decisions });
  if (res.format !== 'unknown' && !ops.length) {
    warnings.push('recognized a diff shape but could not extract any file operation');
  }
  const merged = mergeHunks(ops);
  return {
    ...res,
    ops: merged,
    warnings,
    normalized: norm.text,
    decisions: opts.explain ? decisions : undefined,
    stats: norm.stats,
  };
}

/** Merge hunks that are exactly adjacent (fewer edit calls, less drift). */
export function mergeHunks(ops) {
  const out = [];
  for (const op of ops || []) {
    if (op.kind !== 'update' || !Array.isArray(op.hunks) || op.hunks.length < 2) {
      out.push(op);
      continue;
    }
    const merged = [];
    for (const h of op.hunks) {
      const prev = merged[merged.length - 1];
      const prevOld = prev ? prev.changes.filter((c) => c.type !== 'add').length : 0;
      const adjacent = prev
        && prev.startOld != null
        && h.startOld != null
        && h.startOld === prev.startOld + prevOld;
      if (adjacent) {
        prev.changes = [...prev.changes, ...h.changes];
        continue;
      }
      merged.push({ ...h, changes: [...h.changes] });
    }
    out.push({ ...op, hunks: merged });
  }
  return out;
}

function isUnified(lines) {
  const strong = lines.some((l) => /^(?:diff --git |--- |\+\+\+ |@@ |Index: |new file mode|deleted file mode|rename from )/.test(l));
  if (strong) return true;
  const body = lines.filter((l) => /^[+\-]/.test(l) && !/^(?:---|\+\+\+)/.test(l));
  const adds = body.filter((l) => /^\+/.test(l)).length;
  const dels = body.filter((l) => /^\-/.test(l)).length;
  // A hunk *body* pasted on its own — `-old` / `+new` with no @@ header, no file
  // header and no line numbers. It becomes a pathless update located by content.
  if (adds >= 1 && dels >= 1) return true;
  // A deletion-only body is accepted too, but only when the payload is nothing
  // but body lines: prose that happens to start with " - " stays prose.
  if (dels >= 2 && lines.every((l) => !l.trim() || /^[+\- ]/.test(l))) return true;
  return body.length >= 2 && lines.some((l) => PATH_HINT.test(l) || /:\s*$/.test(l));
}

function isWholeFile(lines, norm) {
  if (!norm.hadFences && !lines.slice(0, 3).some((l) => PATH_HINT.test(l))) return false;
  return lines.length >= 2 && lines.slice(0, 5).some((l) => extractPathHint(l));
}

export function sanitizeOps(ops, warnings, opts = {}) {
  const out = [];
  const decisions = Array.isArray(opts.decisions) ? opts.decisions : null;
  for (const op of ops || []) {
    const rawPath = op.kind === 'move' ? op.from : op.path;
    // A pathless hunk is resolved by content later, so it is not "unsafe".
    const pathless = !rawPath && op.unresolved === true && op.kind === 'update' && (op.hunks || []).length > 0;
    const path = pathless ? null : cleanPath(rawPath, opts);
    const to = op.kind === 'move' ? cleanPath(op.to, opts) : null;
    if (!path && !pathless) {
      warnings.push(`rejected unsafe or missing path: ${rawPath || '(empty)'}`);
      decisions?.push({ step: 'path', path: rawPath, ok: false, reason: 'unsafe or missing' });
      continue;
    }
    if (!pathless && path !== String(rawPath ?? '').replace(/\\/g, '/')) {
      decisions?.push({ step: 'path', from: rawPath, to: path, reason: 'rewritten' });
    }
    const copy = { ...op, path, ...(to ? { to } : {}) };
    if (op.kind === 'update') {
      const kept = [];
      for (const h of op.hunks || []) {
        if (hunkOld(h) !== hunkNew(h)) { kept.push(h); continue; }
        const adds = h.changes.filter((c) => c.type === 'add').map((c) => c.text);
        const dels = h.changes.filter((c) => c.type === 'del').map((c) => c.text);
        const wsOnly = adds.length > 0 && dels.length > 0 && adds.join('\n') === dels.join('\n');
        warnings.push(wsOnly
          ? `skipped whitespace-only change in ${path}: oldString === newString after normalization; `
            + 'set SYMBOLIC_KEEP_TRAILING_WS=1 to keep byte-exact bodies'
          : `skipped empty no-op hunk in ${path}`);
        decisions?.push({ step: 'hunk', path, ok: false, reason: wsOnly ? 'whitespace-only' : 'empty' });
      }
      copy.hunks = kept;
      if (!copy.hunks.length) continue;
    }
    out.push(copy);
  }

  // Case-colliding paths silently overwrite each other on case-insensitive filesystems.
  const byLower = new Map();
  for (const op of out) {
    const p = op.kind === 'move' ? op.to : op.path;
    if (!p) continue;
    const key = p.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, new Set());
    byLower.get(key).add(p);
  }
  for (const set of byLower.values()) {
    if (set.size > 1) {
      warnings.push(`case-colliding paths in one patch: ${[...set].join(' vs ')} `
        + '(they address the same file on macOS/Windows)');
    }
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
    if (!cur) {
      cur = {
        path: pendingPath || null, hunks: [], isNew: false, isDeleted: false, renameFrom: null, renameTo: null, noNL: false,
        // A body pasted without any header keeps its `+`/`-` run order: the same
        // paste can mean one contiguous edit or several, and only the file can
        // say which (see bareReadings in src/resolve.js).
        bare: false, runs: [],
      };
    }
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
  const usedOld = (h) => h.changes.reduce((n, c) => n + (c.type === 'add' ? 0 : 1), 0);
  const usedNew = (h) => h.changes.reduce((n, c) => n + (c.type === 'del' ? 0 : 1), 0);
  /** True once the body has accounted for every line the header promised. */
  const hunkComplete = (h) => Number.isFinite(h.oldCount) && Number.isFinite(h.newCount)
    && usedOld(h) >= h.oldCount && usedNew(h) >= h.newCount;
  const flushFile = () => {
    flushHunk();
    if (!cur) return;
    if (!cur.path) {
      // A hunk with no `--- a/x` / `+++ b/x` header is common: people copy one
      // @@ block out of a review or an email. It is not unusable — the removed
      // and context lines are a search probe. Keep it as an unresolved update and
      // let the resolver bind it to a file (or ask which one).
      if (cur.hunks.length) {
        const bare = cur.bare === true && cur.hunks.length === 1 && (cur.runs || []).some((r) => r.type !== 'blank');
        ops.push({
          kind: 'update',
          path: null,
          hunks: cur.hunks,
          unresolved: true,
          ...(bare ? { bare: true, runs: cur.runs } : {}),
        });
        warnings.push('hunk has no file path; it will be located by its content (add a `File: path` header to pin it)');
      } else {
        warnings.push('diff file section has no path; skipped');
      }
      cur = null;
      return;
    }
    if (cur.isDeleted) {
      ops.push({ kind: 'delete', path: cur.path });
    } else if (cur.isNew) {
      const adds = cur.hunks.flatMap((h) => h.changes.filter((c) => c.type === 'add' || c.type === 'ctx').map((c) => c.text));
      const add = { kind: 'add', path: cur.path, content: adds.join('\n') + (cur.noNL ? '' : '\n') };
      if (cur.newMode) add.mode = cur.newMode;
      ops.push(add);
    } else {
      if (cur.renameTo) ops.push({ kind: 'move', from: cur.renameFrom || cur.path, to: cur.renameTo });
      if (cur.hunks.length) {
        const update = { kind: 'update', path: cur.renameTo || cur.path, hunks: cur.hunks };
        if (cur.oldMode || cur.newMode) update.modeChange = { old: cur.oldMode, new: cur.newMode };
        ops.push(update);
      }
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
      if (/^new file mode/.test(line)) {
        ensureCur().isNew = true;
        ensureCur().newMode = line.replace(/^new file mode\s*/, '').trim();
      }
      if (/^deleted file mode/.test(line)) ensureCur().isDeleted = true;
      if (/^old mode /.test(line)) ensureCur().oldMode = line.slice(9).trim();
      if (/^new mode /.test(line)) ensureCur().newMode = line.slice(9).trim();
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
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      hunk = {
        changes: [],
        header: line,
        startOld: m ? Number(m[1]) : null,
        startNew: m ? Number(m[3]) : null,
        // The header's counts bound the body; a bare `@@ -N` means one line.
        oldCount: m ? (m[2] === undefined ? 1 : Number(m[2])) : null,
        newCount: m ? (m[4] === undefined ? 1 : Number(m[4])) : null,
      };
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
      if (/^(?:diff --git |\*\*\* |<<<<<<<|>>>>>>>|=======)/.test(line)) { flushHunk(); i--; continue; }
      const c = line[0];
      // Past the header's counts the hunk is over: a blank line, prose or a
      // stray fence there is not context. Absorbing it appended text the file
      // never had to the oldString, so a correct hunk came back "could not find
      // oldString". Add/del lines are still kept — hand-written counts lie.
      if (c !== '+' && c !== '-' && hunkComplete(hunk)) { flushHunk(); continue; }
      const push = (type, text) => {
        hunk.changes.push({ type, text });
        if (cur?.bare) cur.runs.push({ type, text });
      };
      if (line === '') {
        // In a bare body an empty line is almost always the gap between prose and
        // the paste, or between two edits — never a context line the file has.
        // It separates the runs, but the section stays one op so the resolver can
        // still read it two ways.
        if (cur?.bare) { cur.runs.push({ type: 'blank' }); continue; }
        push('ctx', '');
        continue;
      }
      if (c === '+') { push('add', line.slice(1)); continue; }
      if (c === '-') { push('del', line.slice(1)); continue; }
      if (c === ' ') { push('ctx', line.slice(1)); continue; }
      // Tolerant: a context line that lost its leading space. Never in a bare
      // body, where a line like this is prose and ends the paste.
      if (cur?.bare) { flushHunk(); continue; }
      push('ctx', line);
      continue;
    }

    // A pasted hunk *body*: `+`/`-` lines, plus context lines that kept their
    // leading space, with no `@@` and no file header. A block that starts the
    // payload opens its own pathless section; stray bullets after a finished
    // section are still ignored.
    if (/^[+\- ]/.test(line) && typeof line === 'string' && line.trim()
      && (cur || pendingPath || sawHeader || !ops.length)) {
      const bare = !sawHeader && !pendingPath;
      ensureCur();
      if (bare) cur.bare = true;
      ensureHunk();
      const type = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'ctx';
      const text = line.slice(1);
      hunk.changes.push({ type, text });
      if (cur.bare) cur.runs.push({ type, text });
      continue;
    }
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
      if (cur.kind === 'update') {
        if (!hunk) hunk = { changes: [], header: null, startOld: null, startNew: null };
        hunk.atEof = true;
      }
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
