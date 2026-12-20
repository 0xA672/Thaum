// Content anchoring. The harness already sent us the current file text inside
// its `read` tool results, so hunks can be checked against real bytes instead of
// being applied blind. Everything here is deterministic string work.
//
// Matching tiers, cheapest first:
//   exact     -> oldString occurs verbatim
//   loose     -> only leading/trailing whitespace drifted
//   collapsed -> whitespace runs differ (tabs vs spaces, double spaces)
//   unified   -> tokens match, whitespace and formatting do not
//   fuzzy     -> only non-whitespace characters match (opt-in, always warns)
//
// Two pieces of evidence are used on top of that. The `@@ -N` header is a prior:
// among ambiguous candidates it picks the one nearest the header's line, within a
// drift window, and is ignored when it agrees with none of them. And when the
// journal holds the pre-image of the file, a stale hunk is repaired by a
// three-way merge (base -> current -> desired) instead of being refused.
//
// The decision itself lives in `hunk-resolution.ts` and the matching machinery in
// `file-index.ts`; this module is the projection of that decision onto the hunk an
// edit tool receives (`anchorOps`), the read-back check (`verifyOps`) and the
// in-memory applier (`applyOpsToText`). There is exactly one decision procedure,
// so apply, verify and replay cannot disagree about what a hunk means.

import { createHash } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';
import {
  type FileIndex, indexOf, locateIn, countPlacements,
} from './file-index.js';
import {
  type ResolvePolicy, type HunkResolution, type StaleRepair,
  resolveHunk, applyResolution, reanchorIn, appendRewrite, endsWithLines,
} from './hunk-resolution.js';
import { detectProfile } from './lang-profile.js';
import type {
  FileTexts, Hunk, LocateResult, Op, Opts, ReceiptInfo, Rewrite,
} from './types.js';

const sha256 = (s: unknown): string => createHash('sha256').update(String(s)).digest('hex');
const digest = (s: unknown): string => sha256(s).slice(0, 16);

/**
 * Canonical form for content comparison: one EOL, no trailing blank lines.
 *
 * CRLF normalisation matters: the writer normalises CRLF on read and re-encodes
 * on write, so a read-back of a CRLF file is *guaranteed* to differ byte-for-byte
 * from what was written while being the same file. Hashing the raw bytes made
 * verification fail on every CRLF file.
 */
export function canonicalForHash(s: unknown): string {
  return String(s ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}
const normHash = (s: unknown): string => sha256(canonicalForHash(s));

/** How much of the tail a truncation marker can occupy. */
const TAIL_WINDOW = 512;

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
  // The markers are short and anchored, so only the tail can match. Running six
  // `$`-anchored regexes over the whole text was O(6n) per call, on a path that
  // runs once per read candidate, per op, per verify pass.
  const tail = s.length > TAIL_WINDOW ? s.slice(-TAIL_WINDOW) : s;
  return TRUNCATION.some((re) => re.test(tail));
}

const TRUNCATED_REASON = 'the read result looks truncated, so it cannot anchor or verify this edit — read the file again with offset/limit and re-send';

// Gutter dialects are data, not code: add a row to support a new harness.
const GUTTERS = [
  { name: 'colon', re: /^\s*(\d+)\s*[:|]\s?/ },
  { name: 'tab', re: /^\s*(\d+)\t/ },
  { name: 'box', re: /^\s*(\d+)\s*│\s?/ },
];

type Gutter = (typeof GUTTERS)[number];

interface GutterTally {
  gutter: Gutter;
  hits: number;
  total: number;
  prev: number;
  monotonic: boolean;
  first: boolean;
  /** Set once this dialect can no longer reach the coverage threshold. */
  dead: boolean;
}

/**
 * Which gutter dialect, if any, does this text carry?
 *
 * One pass, all dialects at once, with each dialect dropped as soon as its
 * coverage can no longer reach 80%. The previous shape walked the whole text
 * three times with a regex per line and then walked it twice more to strip.
 */
function numberedForm(lines: readonly string[]): Gutter | null {
  const taps: GutterTally[] = GUTTERS.map((gutter) => ({
    gutter, hits: 0, total: 0, prev: 0, monotonic: true, first: true, dead: false,
  }));
  for (const line of lines) {
    if (!line.trim()) continue;
    for (const tap of taps) {
      if (tap.dead) continue;
      tap.total += 1;
      const m = tap.gutter.re.exec(line);
      if (m) {
        tap.hits += 1;
        const n = Number(m[1]);
        if (!tap.first && n !== tap.prev + 1) tap.monotonic = false;
        tap.first = false;
        tap.prev = n;
      }
      // 80% of the lines seen so far must carry the gutter, and the count keeps
      // rising: once the misses alone exceed the budget, this dialect is out.
      if (!tap.monotonic || (tap.total - tap.hits) / tap.total > 0.2) tap.dead = true;
    }
    if (taps.every((t) => t.dead)) return null;
  }
  for (const tap of taps) {
    if (tap.dead || tap.total === 0) continue;
    if (tap.hits / tap.total >= 0.8 && tap.monotonic) return tap.gutter;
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
  const lines = raw.split('\n');
  const gutter = numberedForm(lines);
  if (!gutter) return null;
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    out[i] = gutter.re.test(line) ? line.replace(gutter.re, '') : line;
  }
  return out.join('\n');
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
  return countPlacements(haystack, needle);
}

/** Where does oldString sit in fileText, and how well does it match? */
export function locate(fileText: unknown, oldString: unknown, opts: Opts = {}): LocateResult {
  const hit = opts.index as FileIndex | undefined;
  const index = hit && hit.text === String(fileText ?? '') ? hit : indexOf(fileText);
  return locateIn(index, oldString, opts);
}

function reanchorHunkImpl(fileText: unknown, hunk: Hunk, opts: Opts = {}): Rewrite | null {
  const index = indexOf(fileText);
  const old = hunkOld(hunk);
  if (!old) {
    if (hunk.atEof) return appendRewrite(index.text, hunk);
    return null;
  }
  const loc = locateIn(index, old, opts);
  if (!loc.count) return null;
  return reanchorIn(index, hunk, loc, {
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.fuzzy ? { fuzzy: true } : {}),
    ...(opts.unify === false ? { unify: false } : {}),
    ...(Number.isFinite(opts.maxContext) ? { maxContext: Number(opts.maxContext) } : {}),
  });
}

/** Rewrite one hunk against real file bytes, growing context until unique. */
export function reanchorHunk(fileText: unknown, hunk: Hunk, opts: Opts = {}): Rewrite | null {
  return reanchorHunkImpl(fileText, hunk, opts);
}

function textsFor(fileTexts: FileTexts, path: string): string[] {
  if (!fileTexts) return [];
  const raw = fileTexts instanceof Map ? fileTexts.get(path) : fileTexts[path];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

const driftField = (loc?: { drift?: number | null } | null): { drift?: number } =>
  (loc && Number.isFinite(loc.drift) ? { drift: loc.drift as number } : {});

/** Repair a stale hunk from the pre-image instead of refusing it. */
export type { StaleRepair };

/**
 * The best read-back for this hunk: exact-and-unique first, then any match.
 *
 * Takes the per-op indexes so the candidate texts are indexed once for the whole
 * operation instead of once per hunk — the difference between O(hunks x lines)
 * and O(lines) on a file with many hunks.
 */
function pickText(
  candidates: ReadonlyArray<{ text: string; index: FileIndex }>,
  old: string,
  opts: Opts,
): { text: string; index: FileIndex; loc: LocateResult } | null {
  let fallback: { text: string; index: FileIndex; loc: LocateResult } | null = null;
  for (const c of candidates) {
    const loc = locateIn(c.index, old, opts);
    if (loc.kind === 'exact' && loc.count === 1) return { text: c.text, index: c.index, loc };
    if (loc.count > 0 && !fallback) fallback = { text: c.text, index: c.index, loc };
  }
  return fallback;
}

/** Build the policy for one path from the ambient options. */
function policyForPath(path: string, text: string, opts: Opts, extra: Partial<ResolvePolicy> = {}): ResolvePolicy {
  const profile = detectProfile(path, text, opts);
  return {
    ...extra,
    ...(profile ? { profile } : {}),
    ...(opts.fuzzy ? { fuzzy: true } : {}),
    ...(opts.unify === false ? { unify: false } : {}),
    ...(Number.isFinite(opts.maxContext) ? { maxContext: Number(opts.maxContext) } : {}),
  };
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

    // One index per candidate read for the whole operation.
    const candidates = texts.map((text) => ({ text, index: indexOf(text) }));
    const primary = candidates[0].index;
    const hunks: Hunk[] = [];
    for (const h of op.hunks) {
      const old = hunkOld(h);
      if (!old && !h.atEof) { hunks.push(h); continue; }

      // The hunk header's old-file line number is a prior for this hunk alone.
      const extra: Partial<ResolvePolicy> = {
        bases,
        ...(Number.isFinite(h.startOld) ? { startOld: Number(h.startOld) } : {}),
      };
      const basePolicy = policyForPath(path, texts[0], opts, extra);

      let index = primary;
      let policy = basePolicy;
      if (old) {
        const picked = pickText(candidates, old, {
          ...opts, ...(profile ? { profile } : {}),
          ...(Number.isFinite(h.startOld) ? { startOld: Number(h.startOld) } : {}),
        });
        if (!picked) {
          // No read contains the old text at all: resolve against the first read
          // so the already-applied / repair / stale decision is made once, in
          // the one place that makes it.
          const res = resolveHunk(primary, h, basePolicy);
          projectResolution(res, h, op, warnings, hunks, primary.text);
          continue;
        }
        if (picked.text !== texts[0]) {
          index = picked.index;
          policy = policyForPath(path, picked.text, opts, extra);
        }
      }

      const res = resolveHunk(index, h, policy);
      projectResolution(res, h, op, warnings, hunks, index.text);
    }

    if (!hunks.length) continue; // every hunk was already applied
    out.push({ ...op, hunks });
  }
  return { ops: out, warnings, refused };
}

/** Turn a resolution into the hunk an edit tool receives, or into a warning. */
function projectResolution(
  res: HunkResolution,
  h: Hunk,
  op: Op,
  warnings: string[],
  hunks: Hunk[],
  text: string,
): void {
  const path = op.path ?? '';
  const old = hunkOld(h);
  switch (res.kind) {
    case 'noop':
    case 'context-free':
      hunks.push(h);
      return;
    case 'eof-append': {
      const rewrite = appendRewrite(text, h);
      warnings.push(`anchored an end-of-file append on ${op.path}`);
      hunks.push({
        ...h,
        changes: rewrite ? rewrite.changes : h.changes,
        receipt: { tier: 'append', pad: 0, anchorSha: digest(res.append.addLines.join('\n')), unique: true },
      });
      return;
    }
    case 'exact':
    case 'reanchored': {
      const rewrite = res.rewrite;
      const loc = res.loc;
      // A prior that picked one of several matches is worth saying out loud, and
      // it is said before whatever the grower then had to do.
      if (loc.prior === true && (loc.candidates ?? 0) > 1) {
        warnings.push(`used the @@ header as a prior on ${path}: ${loc.candidates} content matches, picked the one ${loc.drift} line(s) from the header, and grew context so the edit is unique`);
      }
      if (res.kind === 'reanchored') {
        const tier = res.tier || loc.kind;
        if (tier === 'fuzzy') warnings.push(`fuzzy re-anchor on ${path}: only non-whitespace characters matched (verify before trusting it)`);
        else if (tier === 'unified') warnings.push(`token-level re-anchor on ${path}: whitespace and formatting differ, tokens match`);
        else if (tier === 'collapsed') warnings.push(`re-anchored ${path}: whitespace runs differ, content matches`);
        else warnings.push(`re-anchored ${path} to the file's actual whitespace`);
      }
      hunks.push({
        ...h,
        ...(res.kind === 'reanchored' ? { changes: rewrite.changes } : {}),
        receipt: {
          tier: res.kind === 'reanchored' ? (res.tier || loc.kind) : 'exact',
          pad: rewrite.pad ?? 0,
          anchorSha: digest(rewrite.old || old),
          unique: true,
          ...driftField(loc),
        },
      });
      return;
    }
    case 'repaired':
      warnings.push(`stale hunk on ${path} repaired by a three-way merge against the pre-image: the region the paste edits was untouched underneath, so the edit lands where it was meant to`);
      hunks.push({
        ...h,
        changes: res.rewrite.changes ?? h.changes,
        receipt: { tier: 'merge3', pad: 0, anchorSha: digest(old), unique: true },
      });
      return;
    case 'already-applied':
      warnings.push(res.evidence === 'pre-image'
        ? `already applied on ${path}: the old text is gone from the file and the new text is there, against the pre-image this journal recorded — nothing to do`
        : `already applied on ${path}: nothing to do — the new text is already there and the old text is not, so this already landed and the harness re-sent it`);
      return;
    case 'stale':
      if (res.conflict != null) {
        warnings.push(`stale hunk on ${path}: the three-way merge against the pre-image conflicted in ${res.conflict} region(s) — the paste and the file changed the same lines. Re-read ${path} and re-paste that region`);
      }
      warnings.push(`stale hunk on ${path}: oldString isn't in the file I read — the paste is older than the file. Re-paste with more context, or ask me to read ${path} first`);
      hunks.push({ ...h, receipt: { tier: 'stale', unique: false } });
      return;
    case 'ambiguous': {
      const tier = res.tier || 'exact';
      if (tier === 'fuzzy') warnings.push(`fuzzy re-anchor failed on ${path}: the paste and the file differ by more than whitespace; re-read ${path} or add surrounding context`);
      else warnings.push(`ambiguous hunk on ${path}: matches ${res.count} regions; add surrounding context or say "replace all"`);
      hunks.push({ ...h, receipt: { tier, unique: false } });
      return;
    }
    case 'truncated':
      warnings.push(TRUNCATED_REASON);
      hunks.push({ ...h, receipt: { tier: 'truncated', unique: false } });
      return;
    case 'unresolved':
      hunks.push(h);
      return;
    default: {
      const never: never = res;
      throw new Error(`unhandled resolution: ${JSON.stringify(never)}`);
    }
  }
}

/**
 * Did this landed patch actually land?
 *
 * Presence is checked first with the pre-text path: apply the op to the text the
 * harness read and compare normalized hashes. That is the strongest available
 * evidence because it compares whole-file outcomes rather than substrings. The
 * substring fallback asks only "is the newString here and, if this hunk removed
 * something, is the removed block gone", because requiring the newString to be
 * *unique* is wrong: adding a line like `}` or `return;` lands a patch whose
 * newString also occurs elsewhere in the file.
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
    // Verification uses the *same* policy the applier used. A fuzzy-landed edit
    // that verification is not allowed to see reads as "newString missing", and
    // a verifier that false-fails trains everyone to ignore it.
    const local: Opts = { ...opts, ...(profile ? { profile } : {}) };
    const policy = policyForPath(path, texts[0] || '', opts);
    const indexes = texts.map((t) => indexOf(t));

    const presence = () => {
      let ok = true;
      let already = 0;
      for (const h of op.hunks || []) {
        const want = hunkNew(h);
        const old = hunkOld(h);
        if (!want) continue;
        const wantPresent = indexes.some((idx) => locateIn(idx, want, local).count >= 1)
          || (h.atEof === true && texts.some((t) => endsWithLines(t, addedOf(h))));
        // Only a hunk that *removes* text has to prove the removal happened. The
        // old shortcut — "the new text contains the old text, so the old text is
        // gone" — was a substring test that confirmed appends which had in fact
        // corrupted every copy of the anchor line.
        const removes = (h.changes || []).some((c) => c.type === 'del');
        const oldGone = !removes || !old || indexes.every((idx) => locateIn(idx, old, local).count === 0);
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
    // `policy` and `presence` share the same locate options; keeping the binding
    // makes that explicit for the next reader.
    void policy;
  }
  return { problems, confirmed, applied };
}

function addedOf(h: Hunk): string[] {
  return (h.changes || []).filter((c) => c.type === 'add').map((c) => String(c.text));
}

/**
 * Apply update ops to a text in memory (used by the CLI and the journal).
 *
 * This and `applyOpsToDisk` go through `applyResolution`, so they produce the
 * same bytes for the same input by construction — including an end-of-file
 * append, which has its own arm and never reaches the replace path.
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
    const local: Opts = { ...opts, ...(profile ? { profile } : {}) };
    let index = indexOf(text);
    for (const h of op.hunks || []) {
      const policy = policyForPath(path, index.text, local, {
        ...(Number.isFinite(h.startOld) ? { startOld: Number(h.startOld) } : {}),
        replaceAll: op.replaceAll === true,
      });
      const res = resolveHunk(index, h, policy);
      const out = applyResolution(index, res, { replaceAll: op.replaceAll === true });
      if (!out.ok) {
        return {
          ok: false,
          reason: res.kind === 'stale' ? 'oldString not found' : out.reason,
          path,
          text,
        };
      }
      if (out.text !== index.text) {
        text = out.text;
        index = indexOf(text);
      }
    }
  }
  return { ok: true, text };
}

