// Content anchoring. The harness already sent us the current file text inside
// its `read` tool results, so hunks can be checked against real bytes instead of
// being applied blind. Everything here is deterministic string work.
//
// Matching tiers, cheapest first:
//   exact     -> oldString occurs verbatim
//   loose     -> only leading/trailing whitespace drifted
//   collapsed -> whitespace runs differ (tabs vs spaces, double spaces)
//   fuzzy     -> only non-whitespace characters match (opt-in, always warns)
//
// Outcomes:
//   none + newString present -> already applied (not stale)
//   none                     -> stale
//   >1                       -> grow context until unique
//
// Re-anchoring never guesses content: added lines are re-indented relative to
// the removed/context line they replace, and everything else comes from the file.

import { createHash } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';
import { findTokenMatches } from './unify.js';
import { detectProfile } from './lang-profile.js';

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const digest = (s) => sha256(s).slice(0, 16);
const normHash = (s) => sha256(String(s ?? '').replace(/\n+$/, ''));

const lead = (s) => (s.match(/^[ \t]*/) || [''])[0];
const collapse = (s) => String(s).replace(/\s+/g, ' ').trim();
const squash = (s) => String(s).replace(/\s+/g, '');

const TRUNCATION = [
  /\.{3}\s*\[\s*truncated\s*\]/i,
  /\[\s*truncated\s*\]/i,
  /\(\s*\d+\s+more\s+lines?\s*\)/i,
  /\.\.\.\s*\(\s*\d+\s+(?:more|additional)\b/i,
  /\[\.{3}\]/,
  /<truncated>/i,
  /\[\s*output\s+truncated/i,
];

/** True when a tool result looks like it was cut off by the harness. */
export function isTruncated(text) {
  const s = String(text ?? '');
  return TRUNCATION.some((re) => re.test(s));
}

// Gutter dialects are data, not code: add a row to support a new harness.
const GUTTERS = [
  { name: 'colon', re: /^\s*(\d+)\s*[:|]\s?/ },
  { name: 'tab', re: /^\s*(\d+)\t/ },
  { name: 'box', re: /^\s*(\d+)\s*│\s?/ },
];

function numberedForm(lines) {
  for (const gutter of GUTTERS) {
    const re = gutter.re;
    let prev = 0;
    let hits = 0;
    let total = 0;
    let monotonic = true;
    let first = true;
    for (const line of lines) {
      if (!line.trim()) continue;
      total += 1;
      const m = re.exec(line);
      if (!m) continue;
      hits += 1;
      const n = Number(m[1]);
      if (!first && n !== prev + 1) monotonic = false;
      first = false;
      prev = n;
    }
    if (total > 0 && hits / total >= 0.8 && monotonic) return gutter;
  }
  return null;
}

/**
 * opencode's read results are frequently "12: text" or cat -n's "12\ttext".
 * Require near-complete coverage and monotonically increasing numbers so a
 * changelog line like "2024: shipped" is not mistaken for a gutter.
 */
export function stripLineNumbers(text) {
  const raw = String(text ?? '');
  const gutter = numberedForm(raw.split('\n'));
  if (!gutter) return null;
  return raw.split('\n').map((l) => (gutter.re.test(l) ? l.replace(gutter.re, '') : l)).join('\n');
}

/** Every plausible reading of one tool result (raw and gutter-stripped). */
export function candidateTexts(raw) {
  const first = String(raw ?? '');
  const out = [first];
  const stripped = stripLineNumbers(first);
  if (stripped && stripped !== first) out.push(stripped);
  return out;
}

export function countOccurrences(haystack, needle) {
  const hay = String(haystack ?? '');
  const target = String(needle ?? '');
  if (!target) return 0;
  let count = 0;
  let i = 0;
  while ((i = hay.indexOf(target, i)) !== -1) {
    count += 1;
    i += 1;
  }
  return count;
}

function lineStartOf(text, byteIndex) {
  let line = 0;
  for (let i = 0; i < byteIndex && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

function tierIndices(lines, targetLines, keyFn) {
  const out = [];
  const n = targetLines.length;
  if (!n) return out;
  for (let i = 0; i + n <= lines.length; i += 1) {
    let ok = true;
    for (let j = 0; j < n; j += 1) {
      if (keyFn(lines[i + j]) !== keyFn(targetLines[j])) { ok = false; break; }
    }
    if (ok) out.push(i);
  }
  return out;
}

const KEY_FNS = {
  loose: (s) => String(s).trim(),
  collapsed: collapse,
  fuzzy: squash,
};

/** Where does oldString sit in fileText, and how well does it match? */
export function locate(fileText, oldString, opts = {}) {
  const text = String(fileText ?? '');
  const old = String(oldString ?? '');
  if (!old) return { kind: 'context-free', count: 0, indices: [] };

  const exactStarts = [];
  let i = 0;
  while ((i = text.indexOf(old, i)) !== -1) {
    exactStarts.push(lineStartOf(text, i));
    i += old.length;
  }
  if (exactStarts.length) return { kind: 'exact', count: exactStarts.length, indices: exactStarts };

  const lines = text.split('\n');
  const oldLines = old.split('\n');
  const tiers = ['loose', 'collapsed'];
  for (const kind of tiers) {
    const indices = tierIndices(lines, oldLines, KEY_FNS[kind]);
    if (indices.length) return { kind, count: indices.length, indices };
  }
  if (opts.unify !== false) {
    const indices = findTokenMatches(lines, oldLines, opts.profile);
    if (indices.length) return { kind: 'unified', count: indices.length, indices };
  }
  if (opts.fuzzy) {
    const indices = tierIndices(lines, oldLines, KEY_FNS.fuzzy);
    if (indices.length) return { kind: 'fuzzy', count: indices.length, indices };
  }
  return { kind: 'none', count: 0, indices: [] };
}

function reindent(text, base) {
  const d = lead(text);
  if (base.diffIndent && d.startsWith(base.diffIndent)) {
    return base.actualIndent + text.slice(base.diffIndent.length);
  }
  return base.actualIndent + text.replace(/^[ \t]*/, '');
}

/** New lines for a region, borrowing indentation from the bytes in the file. */
function buildRegion(actualOldLines, hunk) {
  const out = [];
  let p = 0;
  let base = null;
  for (const c of hunk.changes) {
    if (c.type === 'add') {
      out.push(base ? reindent(c.text, base) : c.text);
      continue;
    }
    const actual = actualOldLines[p] ?? c.text;
    if (c.type === 'ctx') out.push(actual);
    base = { diffIndent: lead(c.text), actualIndent: lead(actual) };
    p += 1;
  }
  return out;
}

function rewriteChanges(actualOldLines, newRegion, hunk) {
  const out = [];
  let oi = 0;
  let ni = 0;
  for (const c of hunk.changes) {
    if (c.type === 'ctx') {
      out.push({ type: 'ctx', text: actualOldLines[oi] ?? c.text });
      oi += 1;
      ni += 1;
    } else if (c.type === 'del') {
      out.push({ type: 'del', text: actualOldLines[oi] ?? c.text });
      oi += 1;
    } else {
      out.push({ type: 'add', text: newRegion[ni] ?? c.text });
      ni += 1;
    }
  }
  return out;
}

/**
 * *** End of File with no oldString is a valid append. Anchor it on the file's
 * last line so an edit tool can express it (and so the anchor is unambiguous).
 */
function appendHunk(fileText, hunk) {
  const lines = String(fileText).split('\n');
  const trailing = lines.length && lines[lines.length - 1] === '';
  const body = trailing ? lines.slice(0, -1) : lines;
  const added = hunk.changes.filter((c) => c.type === 'add').map((c) => c.text);
  if (!added.length) return null;
  if (!body.length) {
    return { changes: added.map((text) => ({ type: 'add', text })), old: '', new: added.join('\n'), expanded: false, unique: true, append: true };
  }
  const last = body[body.length - 1];
  return {
    changes: [{ type: 'ctx', text: last }, ...added.map((text) => ({ type: 'add', text }))],
    old: last,
    new: [last, ...added].join('\n'),
    expanded: false,
    unique: true,
    append: true,
  };
}

/** Rewrite one hunk against real file bytes, growing context until unique. */
export function reanchorHunk(fileText, hunk, opts = {}) {
  const old = hunkOld(hunk);
  if (!old) {
    if (hunk.atEof) return appendHunk(fileText, hunk);
    return null;
  }
  const text = String(fileText ?? '');
  const lines = text.split('\n');
  const oldLines = old.split('\n');
  const loc = locate(text, old, opts);
  const starts = [...new Set(loc.indices || [])].slice(0, 24);
  if (!starts.length) return null;
  const keyFn = KEY_FNS[loc.kind] || KEY_FNS.loose;
  const countMatches = (targetLines) => (loc.kind === 'unified'
    ? findTokenMatches(lines, targetLines, opts.profile).length
    : tierIndices(lines, targetLines, keyFn).length);

  const padMax = Number.isFinite(opts.maxContext) ? opts.maxContext : 8;
  for (let pad = 0; pad <= padMax; pad += 1) {
    for (const start of starts) {
      const from = Math.max(0, start - pad);
      const to = Math.min(lines.length, start + oldLines.length + pad);
      const middle = lines.slice(start, start + oldLines.length);
      if (!middle.length) continue;
      const newMiddle = buildRegion(middle, hunk);
      const prefix = lines.slice(from, start);
      const suffix = lines.slice(start + oldLines.length, to);
      const candidateOldLines = [...prefix, ...middle, ...suffix];
      const candidateOld = candidateOldLines.join('\n');
      const exactCount = countOccurrences(text, candidateOld);
      const looseCount = exactCount ? exactCount : countMatches(candidateOldLines);
      const unique = exactCount === 1 || (exactCount === 0 && looseCount === 1);
      if (!unique) continue;
      const changes = [
        ...prefix.map((t) => ({ type: 'ctx', text: t })),
        ...rewriteChanges(middle, newMiddle, hunk),
        ...suffix.map((t) => ({ type: 'ctx', text: t })),
      ];
      return {
        changes,
        old: candidateOld,
        new: [...prefix, ...newMiddle, ...suffix].join('\n'),
        expanded: pad > 0,
        pad,
        kind: loc.kind,
        unique: true,
        append: false,
      };
    }
  }
  return null;
}

function textsFor(fileTexts, path) {
  if (!fileTexts) return [];
  if (typeof fileTexts.get === 'function') return fileTexts.get(path) || [];
  return fileTexts[path] || [];
}

function pickText(texts, old, opts) {
  let fallback = null;
  for (const t of texts) {
    const loc = locate(t, old, opts);
    if (loc.kind === 'exact' && loc.count === 1) return { text: t, loc };
    if (loc.count > 0 && !fallback) fallback = { text: t, loc };
  }
  return fallback;
}

/**
 * Validate every update hunk against the file text the harness returned and
 * rewrite the repairable ones. Non-update ops pass through untouched.
 */
export function anchorOps(ops, fileTexts, opts = {}) {
  const warnings = [];
  const out = [];
  for (const op of ops || []) {
    if (op.kind !== 'update' || !Array.isArray(op.hunks)) { out.push(op); continue; }
    const all = textsFor(fileTexts, op.path);
    const texts = all.filter((t) => !isTruncated(t));
    const profile = detectProfile(op.path, texts[0] || '', opts);
    const local = profile ? { ...opts, profile } : opts;
    if (!texts.length) {
      if (all.length) warnings.push(`read result for ${op.path} looks truncated; refusing to anchor against a partial file — request the missing lines (read with offset/limit) and re-send`);
      out.push(op);
      continue;
    }

    const hunks = [];
    for (const h of op.hunks) {
      const old = hunkOld(h);
      if (!old && !h.atEof) { hunks.push(h); continue; }

      if (!old && h.atEof) {
        const re = appendHunk(texts[0], h);
        if (re) {
          warnings.push(`anchored an end-of-file append on ${op.path}`);
          hunks.push({ ...h, changes: re.changes, receipt: { tier: 'append', pad: 0, anchorSha: digest(re.old), unique: true } });
        } else hunks.push({ ...h, receipt: { tier: 'append', unique: false } });
        continue;
      }

      const picked = pickText(texts, old, local);
      if (!picked) {
        const want = hunkNew(h);
        if (want && texts.some((t) => locate(t, want, local).count >= 1)) {
          warnings.push(`already applied on ${op.path}: nothing to do — this already landed, so the harness re-sent it`);
          continue;
        }
        warnings.push(`stale hunk on ${op.path}: oldString isn't in the file I read — the paste is older than the file. Re-paste with more context, or ask me to read ${op.path} first`);
        hunks.push({ ...h, receipt: { tier: 'stale', unique: false } });
        continue;
      }

      const { text, loc } = picked;
      if (loc.kind === 'exact' && loc.count === 1) {
        hunks.push({ ...h, receipt: { tier: 'exact', pad: 0, anchorSha: digest(old), unique: true } });
        continue;
      }
      const re = reanchorHunk(text, h, local);
      if (!re) {
        if (loc.kind === 'fuzzy') {
          warnings.push(`fuzzy re-anchor failed on ${op.path}: the paste and the file differ by more than whitespace; re-read ${op.path} or add surrounding context`);
        } else {
          warnings.push(`ambiguous hunk on ${op.path}: matches ${loc.count} regions; add surrounding context or say "replace all"`);
        }
        hunks.push({ ...h, receipt: { tier: loc.kind, unique: false } });
        continue;
      }
      if (loc.kind === 'fuzzy') warnings.push(`fuzzy re-anchor on ${op.path}: only non-whitespace characters matched (verify before trusting it)`);
      else if (loc.kind === 'unified') warnings.push(`token-level re-anchor on ${op.path}: whitespace and formatting differ, tokens match`);
      else if (loc.kind === 'collapsed') warnings.push(`re-anchored ${op.path}: whitespace runs differ, content matches`);
      else warnings.push(`re-anchored ${op.path} to the file's actual whitespace`);
      hunks.push({
        ...h,
        changes: re.changes,
        receipt: { tier: re.kind || loc.kind, pad: re.pad ?? 0, anchorSha: digest(re.old), unique: true },
      });
    }

    if (!hunks.length) continue; // every hunk was already applied
    out.push({ ...op, hunks });
  }
  return { ops: out, warnings };
}

/** Exact check: newString present exactly once and the old region is gone. */
export function verifyOps(ops, fileTexts, opts = {}) {
  const problems = [];
  const confirmed = [];
  const applied = [];
  for (const op of ops || []) {
    if (op.kind === 'add' || op.kind === 'write') {
      const texts = textsFor(fileTexts, op.path).filter((t) => !isTruncated(t));
      if (texts.length) { confirmed.push(op.path); applied.push(op.path); }
      continue;
    }
    if (op.kind !== 'update') continue;
    const texts = textsFor(fileTexts, op.path).filter((t) => !isTruncated(t));
    if (!texts.length) continue;
    const profile = detectProfile(op.path, texts[0] || '', opts);
    const local = profile ? { ...opts, profile } : opts;

    const pre = opts.preTexts && typeof opts.preTexts.get === 'function'
      ? (opts.preTexts.get(op.path) || [])
      : [];
    if (pre.length) {
      let tried = false;
      let matched = false;
      for (const before of pre) {
        if (isTruncated(before)) continue;
        const appliedBefore = applyOpsToText(before, [op], local);
        if (!appliedBefore.ok) continue;
        tried = true;
        const wantHash = normHash(appliedBefore.text);
        if (texts.some((t) => normHash(t) === wantHash)) { matched = true; break; }
      }
      if (tried) {
        if (matched) { confirmed.push(op.path); applied.push(op.path); }
        else problems.push({ path: op.path, reason: 'expected content hash mismatch' });
        continue;
      }
    }

    let ok = true;
    let already = 0;
    for (const h of op.hunks) {
      const want = hunkNew(h);
      const old = hunkOld(h);
      if (!want) continue;
      const wantOnce = texts.some((t) => locate(t, want, local).count === 1);
      const oldGone = !old || want.includes(old) || texts.every((t) => locate(t, old, local).count === 0);
      if (wantOnce) already += 1;
      if (!wantOnce || !oldGone) {
        ok = false;
        problems.push({ path: op.path, hunk: h, reason: !wantOnce ? 'newString missing' : 'oldString still present' });
      }
    }
    if (ok) { confirmed.push(op.path); if (already) applied.push(op.path); }
  }
  return { problems, confirmed, applied };
}

/** Apply update ops to a text in memory (used by the CLI and the journal). */
export function applyOpsToText(fileText, ops, opts = {}) {
  let text = String(fileText ?? '');
  for (const op of ops || []) {
    if (op.kind !== 'update') continue;
    const profile = detectProfile(op.path, text, opts);
    const local = profile ? { ...opts, profile } : opts;
    for (const h of op.hunks || []) {
      const old = hunkOld(h);
      const want = hunkNew(h);
      if (!old || old === want) continue;
      const loc = locate(text, old, local);
      if (loc.count !== 1 && !op.replaceAll) return { ok: false, reason: `oldString matches ${loc.count} regions`, path: op.path, text };
      text = text.split(old).join(want);
    }
  }
  return { ok: true, text };
}
