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
// Two pieces of evidence are used on top of that. The `@@ -N` header is a prior:
// among ambiguous candidates it picks the one nearest the header's line, within a
// drift window, and is ignored when it agrees with none of them. And when the
// journal holds the pre-image of the file, a stale hunk is repaired by a
// three-way merge (base -> current -> desired) instead of being refused.
//
// Outcomes:
//   none + newString present -> already applied (not stale)
//   none + pre-image         -> repaired by merge, or reported as a conflict
//   none                     -> stale
//   >1                       -> grow context until unique
//
// Re-anchoring never guesses content: added lines are re-indented relative to
// the removed/context line they replace, and everything else comes from the file.

import { createHash } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';
import { findTokenMatches } from './unify.js';
import { detectProfile } from './lang-profile.js';
import { merge3, changesBetween } from './merge3.js';
import type {
  Change, FileTexts, Hunk, Op, Opts, ReceiptInfo, Rewrite,
} from './types.js';

const sha256 = (s: unknown): string => createHash('sha256').update(String(s)).digest('hex');
const digest = (s: unknown): string => sha256(s).slice(0, 16);
const normHash = (s: unknown): string => sha256(String(s ?? '').replace(/\n+$/, ''));

const lead = (s: string): string => (s.match(/^[ \t]*/) || [''])[0];
const collapse = (s: string): string => String(s).replace(/\s+/g, ' ').trim();
const squash = (s: string): string => String(s).replace(/\s+/g, '');

// A harness appends its notice at the *tail* of what it returned, so every
// marker is anchored there. Matching anywhere in the text instead would flag
// any file that merely mentions a marker — this file's own source did.
const TRUNCATION = [
  /(?:\.{3}|\[\.{3}\])\s*\[\s*truncated\s*\]\s*$/i,
  /\[\s*truncated\s*\]\s*$/i,
  /\(\s*\d+\s+more\s+lines?\s*\)\s*$/i,
  /\.\.\.\s*\(\s*\d+\s+(?:more|additional)\b[^)\n]*\)\s*$/i,
  /<truncated>\s*$/i,
  /\[\s*output\s+truncated[^\]\n]*\]\s*$/i,
];

/** True when a tool result looks like it was cut off by the harness. */
export function isTruncated(text: unknown): boolean {
  const s = String(text ?? '');
  if (!s) return false;
  // Every marker is anchored at the end and ends with ']', ')' or '>'; checking
  // the last non-space character turns the common case into one char compare.
  let end = s.length - 1;
  while (end >= 0) {
    const code = s.charCodeAt(end);
    if (code === 32 || code === 9 || code === 10 || code === 13) { end -= 1; continue; }
    break;
  }
  if (end < 0) return false;
  const last = s.charCodeAt(end);
  if (last !== 93 && last !== 41 && last !== 62) return false;
  return TRUNCATION.some((re) => re.test(s));
}

const TRUNCATED_REASON = 'the read result looks truncated, so it cannot anchor or verify this edit — read the file again with offset/limit and re-send';

// Gutter dialects are data, not code: add a row to support a new harness.
const GUTTERS = [
  { name: 'colon', re: /^\s*(\d+)\s*[:|]\s?/ },
  { name: 'tab', re: /^\s*(\d+)\t/ },
  { name: 'box', re: /^\s*(\d+)\s*│\s?/ },
];

function numberedForm(lines: readonly string[]): { name: string; re: RegExp } | null {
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
export function stripLineNumbers(text: unknown): string | null {
  const raw = String(text ?? '');
  const gutter = numberedForm(raw.split('\n'));
  if (!gutter) return null;
  return raw.split('\n').map((l) => (gutter.re.test(l) ? l.replace(gutter.re, '') : l)).join('\n');
}

/** Every plausible reading of one tool result (raw and gutter-stripped). */
export function candidateTexts(raw: unknown): string[] {
  const first = String(raw ?? '');
  const out = [first];
  const stripped = stripLineNumbers(first);
  if (stripped && stripped !== first) out.push(stripped);
  return out;
}

/**
 * How many distinct places can this needle sit in? The unit is a line start, not
 * a byte offset: two hits on the same line are one placement ("aa" inside "aaa"
 * is not ambiguous), while a block repeated on consecutive lines is genuinely
 * ambiguous. `locate`'s exact tier counts in the same unit, so an anchor that is
 * unique here is never sent through re-anchoring as if it were not.
 */
export function countOccurrences(haystack: unknown, needle: unknown): number {
  const hay = String(haystack ?? '');
  const target = String(needle ?? '');
  if (!target) return 0;
  // Every hit resumes on the line after the previous one, so each hit is a
  // distinct line-start placement and counting hits counts them directly. The
  // old Set plus from-zero line scan made this quadratic on many matches.
  let count = 0;
  let i = 0;
  while ((i = hay.indexOf(target, i)) !== -1) {
    count += 1;
    // Every further hit on this line maps to the same start, so resume at the
    // next line instead of rescanning the rest of this one.
    const nl = hay.indexOf('\n', i);
    if (nl === -1) break;
    i = nl + 1;
  }
  return count;
}

/** The key function for one unification tier: whitespace-freedom, declared. */
type KeyFn = (line: string) => string;

function tierIndices(lines: readonly string[], targetLines: readonly string[], keyFn: KeyFn): number[] {
  const out: number[] = [];
  const n = targetLines.length;
  if (!n) return out;
  // Key each line once: the old shape recomputed the key of every file line for
  // every candidate offset, which is O(lines * target) copies per tier.
  const hay = lines.map((line) => keyFn(line));
  const want = targetLines.map((line) => keyFn(line));
  for (let i = 0; i + n <= hay.length; i += 1) {
    let ok = true;
    for (let j = 0; j < n; j += 1) {
      if (hay[i + j] !== want[j]) { ok = false; break; }
    }
    if (ok) out.push(i);
  }
  return out;
}

const KEY_FNS: Record<string, KeyFn> = {
  loose: (s: string) => String(s).trim(),
  collapsed: collapse,
  fuzzy: squash,
};

/**
 * For an indentation-significant language a dedent is not "loose" whitespace:
 * it changes which block the line belongs to, so a `loose`/`collapsed` match
 * there would re-anchor a hunk into a different scope. Those tiers then require
 * the same leading whitespace. Blank lines carry no indentation of their own, so
 * they stay free to match.
 */
const withIndent = (keyFn: KeyFn) => (line: unknown): string => {
  const s = String(line);
  return s.trim() ? `${lead(s)}\u0000${keyFn(s)}` : '';
};

const INDENT_KEY_FNS: Record<string, KeyFn> = {
  loose: withIndent((s: string) => s.trim()),
  collapsed: withIndent(collapse),
  // fuzzy already drops all whitespace, so it cannot be tightened this way; it is
  // opt-in and always warns.
  fuzzy: squash,
};

function keyFns(opts?: Opts | null): Record<string, KeyFn> {
  return opts?.profile?.indentSignificant ? INDENT_KEY_FNS : KEY_FNS;
}

/** How far the header's line number may drift before we stop trusting it. */
const DRIFT_WINDOW = 200;

/**
 * The `@@ -N` header is a prior, not gospel. It decides only between candidates
 * the content match already produced, and only inside `driftWindow` lines; when
 * no candidate is that close the prior is discarded and content matching alone
 * decides. That is what turns "matches N regions" into a confident anchor for
 * the very common case of a repeated line (`}`, `return;`, a bare `import`).
 */
function narrowByPrior(
  indices: readonly number[],
  priorLine: number | null,
  window: number,
): { start: number; drift: number } | null {
  if (!Number.isFinite(priorLine) || indices.length < 2) return null;
  let best: number | null = null;
  let drift = Infinity;
  for (const start of indices) {
    const d = Math.abs(start - (priorLine as number));
    if (d < drift) { drift = d; best = start; }
  }
  if (best == null || drift > window) return null;
  return { start: best, drift };
}

/** Where does oldString sit in fileText, and how well does it match? */
export function locate(fileText: unknown, oldString: unknown, opts: Opts = {}): LocateResult {
  const text = String(fileText ?? '');
  const old = String(oldString ?? '');
  if (!old) return { kind: 'context-free', count: 0, indices: [] };

  const prior = Number.isFinite(opts.startOld) ? Number(opts.startOld) - 1 : null;
  const window = Number.isFinite(opts.driftWindow) ? opts.driftWindow : DRIFT_WINDOW;
  const done = (kind: string, indices: number[]): LocateResult => {
    const narrowed = indices.length > 1 ? narrowByPrior(indices, prior, window) : null;
    const picked = narrowed ? [narrowed.start] : indices;
    const drift = prior != null && picked.length === 1 ? Math.abs(picked[0] - prior) : null;
    return {
      kind,
      count: picked.length,
      indices: picked,
      candidates: indices.length,
      prior: Boolean(narrowed),
      drift,
    };
  };

  const exactStarts: number[] = [];
  let i = 0;
  let lineNo = 0;
  let scanned = 0;
  while ((i = text.indexOf(old, i)) !== -1) {
    // Advance the line counter only over bytes not seen before: each hit is on
    // a later line than the previous one, so the total scan stays linear.
    while (scanned < i) {
      if (text.charCodeAt(scanned) === 10) lineNo += 1;
      scanned += 1;
    }
    exactStarts.push(lineNo);
    // Hits further along this line share the start above; skip to the next line.
    const nl = text.indexOf('\n', i);
    if (nl === -1) break;
    i = nl + 1;
  }
  if (exactStarts.length) return done('exact', exactStarts);

  const lines = text.split('\n');
  const oldLines = old.split('\n');
  const fns = keyFns(opts);
  const tiers = ['loose', 'collapsed'];
  for (const kind of tiers) {
    const indices = tierIndices(lines, oldLines, fns[kind]);
    if (indices.length) return done(kind, indices);
  }
  if (opts.unify !== false) {
    const indices = findTokenMatches(lines, oldLines, opts.profile);
    if (indices.length) return done('unified', indices);
  }
  if (opts.fuzzy) {
    const indices = tierIndices(lines, oldLines, fns.fuzzy);
    if (indices.length) return done('fuzzy', indices);
  }
  return done('none', []);
}

/** The indentation a diff line replaces, and what the file actually uses. */
interface IndentBase {
  diffIndent: string;
  actualIndent: string;
}

function reindent(text: string, base: IndentBase): string {
  const d = lead(text);
  if (base.diffIndent && d.startsWith(base.diffIndent)) {
    return base.actualIndent + text.slice(base.diffIndent.length);
  }
  return base.actualIndent + text.replace(/^[ \t]*/, '');
}

/** New lines for a region, borrowing indentation from the bytes in the file. */
function buildRegion(actualOldLines: readonly string[], hunk: Hunk): string[] {
  const out: string[] = [];
  let p = 0;
  let base: IndentBase | null = null;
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

function rewriteChanges(actualOldLines: readonly string[], newRegion: readonly string[], hunk: Hunk): Change[] {
  const out: Change[] = [];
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
function appendHunk(fileText: unknown, hunk: Hunk): Rewrite | null {
  const lines = String(fileText).split('\n');
  const trailing = lines.length && lines[lines.length - 1] === '';
  const body = trailing ? lines.slice(0, -1) : lines;
  const added = hunk.changes.filter((c) => c.type === 'add').map((c) => c.text);
  if (!added.length) return null;
  if (!body.length) {
    return { changes: added.map((text) => ({ type: 'add', text } as Change)), old: '', new: added.join('\n'), expanded: false, unique: true, append: true };
  }
  const last = body[body.length - 1];
  return {
    changes: [{ type: 'ctx', text: last } as Change, ...added.map((text) => ({ type: 'add', text } as Change))],
    old: last,
    new: [last, ...added].join('\n'),
    expanded: false,
    unique: true,
    append: true,
  };
}

/** Rewrite one hunk against real file bytes, growing context until unique. */
export function reanchorHunk(fileText: unknown, hunk: Hunk, opts: Opts = {}): Rewrite | null {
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
  const keyFn = keyFns(opts)[loc.kind] || keyFns(opts).loose;
  const countMatches = (targetLines: readonly string[]) => (loc.kind === 'unified'
    ? findTokenMatches(lines, targetLines, opts.profile).length
    : tierIndices(lines, targetLines, keyFn).length);

  // One candidate window around `start`; accepted only when it is unique.
  const tryWindow = (start: number, from: number, to: number): Rewrite | null => {
    const middle = lines.slice(start, start + oldLines.length);
    if (!middle.length) return null;
    const newMiddle = buildRegion(middle, hunk);
    const prefix = lines.slice(from, start);
    const suffix = lines.slice(start + oldLines.length, to);
    const candidateOldLines = [...prefix, ...middle, ...suffix];
    const candidateOld = candidateOldLines.join('\n');
    const exactCount = countOccurrences(text, candidateOld);
    const looseCount = exactCount ? exactCount : countMatches(candidateOldLines);
    const unique = exactCount === 1 || (exactCount === 0 && looseCount === 1);
    if (!unique) return null;
    const left = start - from;
    const right = to - (start + oldLines.length);
    const changes: Change[] = [
      ...prefix.map((t) => ({ type: 'ctx', text: t } as Change)),
      ...rewriteChanges(middle, newMiddle, hunk),
      ...suffix.map((t) => ({ type: 'ctx', text: t } as Change)),
    ];
    return {
      changes,
      old: candidateOld,
      new: [...prefix, ...newMiddle, ...suffix].join('\n'),
      expanded: left + right > 0,
      pad: Math.max(left, right),
      kind: loc.kind,
      unique: true,
      append: false,
      drift: loc.drift ?? null,
      prior: loc.prior === true,
    };
  };

  const padMax = Number.isFinite(opts.maxContext) ? opts.maxContext : 8;
  for (let pad = 0; pad <= padMax; pad += 1) {
    for (const start of starts as number[]) {
      const from = Math.max(0, start - pad);
      const to = Math.min(lines.length, start + oldLines.length + pad);
      const found = tryWindow(start, from, to);
      if (found) return found;
    }
  }

  // Scope-aware context. When uniform padding runs out, grow the anchor to the
  // enclosing declaration instead of pulling in arbitrary neighbours: the
  // nearest preceding line at a strictly smaller indentation is the block
  // header that gives this region its identity — the minimal backward
  // control/definition dependency for the edit, following the backward-slicing
  // context-granularity result that enclosing scope disambiguates better than
  // raw line counts. This only widens the search; uniqueness is still proved
  // against the same bytes, and nothing here is sent until it is.
  const indentOf = (line: string): number => lead(line).length;
  const scopeSpan = Math.max(padMax * 4, 24);
  for (const start of starts as number[]) {
    const baseIndent = indentOf(lines[start] ?? '');
    if (baseIndent === 0) continue; // top-level: no enclosing declaration to show
    let header = -1;
    for (let i = start - 1; i >= Math.max(0, start - scopeSpan); i -= 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (indentOf(line) < baseIndent) { header = i; break; }
    }
    if (header < 0) continue;
    const found = tryWindow(start, header, start + oldLines.length);
    if (found) return found;
    // Still ambiguous (identical bodies under identical headers): include the
    // rest of the enclosing block up to its dedent, bounded.
    let end = start + oldLines.length;
    while (end < lines.length && end < header + scopeSpan * 2) {
      const line = lines[end];
      if (line.trim() && indentOf(line) < baseIndent) break;
      end += 1;
    }
    const wider = tryWindow(start, header, end);
    if (wider) return wider;
  }
  return null;
}

function textsFor(fileTexts: FileTexts, path: string): string[] {
  if (!fileTexts) return [];
  const raw = fileTexts instanceof Map ? fileTexts.get(path) : fileTexts[path];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

const driftField = (loc?: { drift?: number | null } | null): { drift?: number } =>
  (loc && Number.isFinite(loc.drift) ? { drift: loc.drift as number } : {});

/**
 * Repair a stale hunk from the pre-image instead of refusing it.
 *
 * `base` is the bytes our last write replaced, `current` is the file as it is
 * now, and the desired text is the base with this hunk's oldString swapped for
 * its newString. A clean three-way merge means the hunk's region was untouched
 * under the paste, so the edit can land unchanged; a conflict is reported, never
 * guessed at. Returns null when there is no usable pre-image, which leaves the
 * hunk stale.
 */
export interface StaleRepair {
  conflict: boolean;
  conflicts?: number;
  text?: string;
  changes?: Change[];
  edits?: number;
}

function repairStale(
  baseText: unknown,
  currentText: unknown,
  hunk: Hunk,
  opts: Opts,
): StaleRepair | null {
  const old = hunkOld(hunk);
  const want = hunkNew(hunk);
  const base = String(baseText ?? '');
  if (!base || !old || opts.repairStale === false) return null;
  const baseLoc = locate(base, old, { ...opts, unify: false, startOld: null });
  if (baseLoc.kind !== 'exact' || baseLoc.count !== 1) return null;
  const at = base.indexOf(old);
  if (at < 0) return null;
  const desired = base.slice(0, at) + want + base.slice(at + old.length);
  const current = String(currentText ?? '');
  const merged = merge3(base, current, desired);
  if (!merged.ok) return { conflict: true, conflicts: merged.conflicts, text: merged.text };
  const changes = changesBetween(current, merged.text);
  return { conflict: false, changes, edits: changes.filter((c) => c.type !== 'ctx').length };
}

function pickText(texts: readonly string[], old: string, opts: Opts): { text: string; loc: LocateResult } | null {
  let fallback: { text: string; loc: LocateResult } | null = null;
  for (const t of texts) {
    const loc = locate(t, old, opts);
    if (loc.kind === 'exact' && loc.count === 1) return { text: t, loc };
    if (loc.count > 0 && !fallback) fallback = { text: t, loc };
  }
  return fallback;
}

/**
 * Validate every update hunk against the file text the harness returned and
 * rewrite the repairable ones. Non-update ops pass through untouched. An op
 * whose only read text looks truncated is refused (dropped and listed in
 * `refused`) rather than passed through unanchored.
 */
export interface AnchorResult {
  ops: Op[];
  warnings: string[];
  refused: Array<{ path: string; reason: string }>;
  receipts?: ReceiptInfo[];
}

export function anchorOps(ops: readonly Op[], fileTexts: FileTexts, opts: Opts = {}): AnchorResult {
  const warnings: string[] = [];
  const out: Op[] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  for (const op of ops || []) {
    if (op.kind !== 'update' || !Array.isArray(op.hunks)) { out.push(op); continue; }
    // A pathless hunk has no read to anchor against, so nothing is looked up.
    const path = op.path ?? '';
    const all = textsFor(fileTexts, path);
    const texts = all.filter((t) => !isTruncated(t));
    // Pre-images of this path from the journal: the three-way base for merging a
    // paste that is older than the file. Absent unless the caller supplies them.
    const bases = textsFor(opts.bases, path).filter((t) => !isTruncated(t));
    const profile = detectProfile(path, texts[0] || '', opts);
    const local = profile ? { ...opts, profile } : opts;
    if (!texts.length) {
      // No read at all is fine — the harness's own edit tool will check the
      // oldString. A read that came back cut off is not: anchoring against the
      // visible part would emit an oldString from a partial file and "verify" it
      // against the same partial text. Drop the op and say so; passing it
      // through unanchored is how a bad edit escapes unreviewed.
      if (!all.length) { out.push(op); continue; }
      const reason = `read result for ${path} looks truncated; refusing to anchor against a partial file — request the missing lines (read with offset/limit) and re-send`;
      warnings.push(reason);
      refused.push({ path, reason });
      continue;
    }

    const hunks: Hunk[] = [];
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

      // The hunk header's old-file line number is a prior for this hunk alone.
      const hunkOpts = Number.isFinite(h.startOld) ? { ...local, startOld: h.startOld } : local;
      const picked = pickText(texts, old, hunkOpts);
      if (!picked) {
        const want = hunkNew(h);
        if (want && texts.some((t) => locate(t, want, hunkOpts).count >= 1)) {
          warnings.push(`already applied on ${op.path}: nothing to do — this already landed, so the harness re-sent it`);
          continue;
        }
        const repaired = repairStale(bases[0], texts[0], h, hunkOpts);
        if (repaired && !repaired.conflict) {
          warnings.push(`stale hunk on ${op.path} repaired by a three-way merge against the pre-image: the region the paste edits was untouched underneath, so the edit lands where it was meant to`);
          hunks.push({
            ...h,
            changes: repaired.changes ?? h.changes,
            receipt: { tier: 'merge3', pad: 0, anchorSha: digest(old), unique: true },
          });
          continue;
        }
        if (repaired && repaired.conflict) {
          warnings.push(`stale hunk on ${op.path}: the three-way merge against the pre-image conflicted in ${repaired.conflicts} region(s) — the paste and the file changed the same lines. Re-read ${op.path} and re-paste that region`);
        }
        warnings.push(`stale hunk on ${op.path}: oldString isn't in the file I read — the paste is older than the file. Re-paste with more context, or ask me to read ${op.path} first`);
        hunks.push({ ...h, receipt: { tier: 'stale', unique: false } });
        continue;
      }

      const { text, loc } = picked;
      const narrowed = loc.prior === true && (loc.candidates ?? 0) > 1;
      if (narrowed) {
        warnings.push(`used the @@ header as a prior on ${op.path}: ${loc.candidates} content matches, picked the one ${loc.drift} line(s) from the header, and grew context so the edit is unique`);
      }
      // A prior-narrowed anchor is unique to *us* but still ambiguous in the file,
      // so it has to grow context: passing it through unchanged would hand the
      // harness an oldString its own edit tool rejects as not unique.
      if (!narrowed && loc.kind === 'exact' && loc.count === 1) {
        hunks.push({ ...h, receipt: { tier: 'exact', pad: 0, anchorSha: digest(old), unique: true, ...driftField(loc) } });
        continue;
      }
      const re = reanchorHunk(text, h, hunkOpts);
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
        receipt: {
          tier: re.kind || loc.kind, pad: re.pad ?? 0, anchorSha: digest(re.old), unique: true, ...driftField(re),
        },
      });
    }

    if (!hunks.length) continue; // every hunk was already applied
    out.push({ ...op, hunks });
  }
  return { ops: out, warnings, refused };
}

/**
 * Did this landed patch actually land?
 *
 * Presence is checked first with the pre-text path: apply the op to the text the
 * harness read and compare normalized hashes. That is the strongest available
 * evidence because it compares whole-file outcomes rather than substrings. The
 * substring fallback asks only "is the newString here and the oldString gone",
 * because requiring the newString to be *unique* is wrong: adding a line like `}`
 * or `return;` lands a patch whose newString also occurs elsewhere in the file.
 */
export interface VerifyResult {
  problems: Array<{ path: string; hunk?: Hunk; reason: string }>;
  confirmed: string[];
  applied: string[];
}

export function verifyOps(ops: readonly Op[], fileTexts: FileTexts, opts: Opts = {}): VerifyResult {
  const problems: Array<{ path: string; hunk?: Hunk; reason: string }> = [];
  const confirmed: string[] = [];
  const applied: string[] = [];
  for (const op of ops || []) {
    const path = op.path ?? '';
    if (op.kind === 'add' || op.kind === 'write') {
      const all = textsFor(fileTexts, path);
      const texts = all.filter((t) => !isTruncated(t));
      if (!texts.length) {
        if (all.length) problems.push({ path, reason: TRUNCATED_REASON });
        continue;
      }
      const want = normHash(String(op.content ?? ''));
      if (texts.some((t) => normHash(t) === want)) { confirmed.push(path); applied.push(path); continue; }
      problems.push({ path, reason: 'the file content does not match what was written' });
      continue;
    }
    if (op.kind !== 'update') continue;
    const all = textsFor(fileTexts, path);
    const texts = all.filter((t) => !isTruncated(t));
    if (!texts.length) {
      // A cut-off read-back proves nothing either way: reporting it as clean
      // would confirm a patch nobody checked, so it is a problem, not a skip.
      if (all.length) problems.push({ path, reason: TRUNCATED_REASON });
      continue;
    }
    const profile = detectProfile(path, texts[0] || '', opts);
    const local = profile ? { ...opts, profile } : opts;

    const presence = () => {
      let ok = true;
      let already = 0;
      for (const h of op.hunks || []) {
        const want = hunkNew(h);
        const old = hunkOld(h);
        if (!want) continue;
        const wantPresent = texts.some((t) => locate(t, want, local).count >= 1);
        const oldGone = !old || want.includes(old) || texts.every((t) => locate(t, old, local).count === 0);
        if (wantPresent) already += 1;
        if (!wantPresent || !oldGone) {
          ok = false;
          problems.push({ path, hunk: h, reason: !wantPresent ? 'newString missing' : 'oldString still present' });
        }
      }
      return { ok, already };
    };

    const pre = opts.preTexts && typeof opts.preTexts.get === 'function'
      ? (opts.preTexts.get(path) || [])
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
      if (tried && matched) { confirmed.push(path); applied.push(path); continue; }
      if (tried) {
        // A hash mismatch still leaves the presence question open: the read-back
        // may be of a file another op also touched. Presence is weaker evidence
        // but it is not a false negative, so it can rescue a landed patch — while
        // a failed presence check reports the hash verdict, which is the precise
        // one.
        const before = problems.length;
        const p = presence();
        if (p.ok) { confirmed.push(path); if (p.already) applied.push(path); }
        else {
          problems.length = before;
          problems.push({ path, reason: 'expected content hash mismatch' });
        }
        continue;
      }
    }

    const p = presence();
    if (p.ok) { confirmed.push(path); if (p.already) applied.push(path); }
  }
  return { problems, confirmed, applied };
}

/**
 * Apply update ops to a text in memory (used by the CLI and the journal).
 * An end-of-file append has no oldString, so it is anchored on the last line
 * first — otherwise it would be skipped and hash verification could never see it.
 */
export type ApplyTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: string; path: string; text: string };

export function applyOpsToText(fileText: unknown, ops: readonly Op[], opts: Opts = {}): ApplyTextResult {
  let text = String(fileText ?? '');
  for (const op of ops || []) {
    if (op.kind !== 'update') continue;
    const path = op.path ?? '';
    const profile = detectProfile(path, text, opts);
    const local = profile ? { ...opts, profile } : opts;
    for (const h of op.hunks || []) {
      const old = hunkOld(h);
      const want = hunkNew(h);
      if (!old) {
        if (!h.atEof) continue;
        const re = reanchorHunk(text, h, local);
        if (!re) return { ok: false, reason: 'cannot anchor the end-of-file append', path, text };
        if (re.old === re.new) continue;
        if (!re.old) { text += re.new; continue; }
        // The append anchors on the file's last line, which may repeat earlier in
        // the file; splice at the last occurrence so an earlier line is untouched.
        const at = text.lastIndexOf(re.old);
        text = at < 0 ? `${text}${re.new}` : text.slice(0, at) + re.new + text.slice(at + re.old.length);
        continue;
      }
      if (old === want) continue;
      const loc = locate(text, old, local);
      if (loc.count !== 1 && !op.replaceAll) return { ok: false, reason: `oldString matches ${loc.count} regions`, path, text };
      text = text.split(old).join(want);
    }
  }
  return { ok: true, text };
}
