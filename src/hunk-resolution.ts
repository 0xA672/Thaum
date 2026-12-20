// The single decision procedure for "can this hunk land, and where?".
//
// Before this module the same question was answered four times — by the
// calculus (`applicable`), by `anchorOps`, by `applyOpsToDisk` and by
// `verifyOps` — with different inputs and, at the edges, different answers: the
// engine would apply a hunk the plan had just called `contradicted`, verification
// re-anchored without the fuzzy allowance apply used, and an end-of-file append
// flowed through the *edit* replacement path (which replaced every occurrence of
// the anchor line).
//
// `resolveHunk` is that decision, once. Everything else is a projection:
//
//   * `anchorOps` turns a resolution into the hunk an edit tool receives;
//   * `applyOpsToDisk`/`applyOpsToText` turn it into new file bytes;
//   * `verifyOps` asks whether the resolution's outcome is visible in the file;
//   * `applicable` turns it into a `Claim<boolean>`.
//
// The states are a closed sum type, so a tier that is not handled is a compile
// error rather than a silent fallthrough.

import { hunkOld, hunkNew } from './diff-parser.js';
import {
  type FileIndex, indexOf, keyFns, locateIn, tierCount, tokenIndicesOf, lead,
} from './file-index.js';
import { merge3, changesBetween } from './merge3.js';
import { detectProfile } from './lang-profile.js';
import type {
  Change, Hunk, LangProfile, LocateResult, Opts, Rewrite,
} from './types.js';

/* --------------------------------- policy --------------------------------- */

/**
 * Everything that may influence a hunk's resolution, in one object, so apply,
 * verify, replay and the calculus can be handed *the same* policy. A diverging
 * allowance between them is how a patch lands and then fails verification.
 */
export interface ResolvePolicy {
  profile?: LangProfile | null;
  /** Allow the whitespace-insensitive `fuzzy` tier (opt-in; always warned). */
  fuzzy?: boolean;
  /** Allow the token-level `unified` tier (default on). */
  unify?: boolean;
  /** The hunk header's 1-based old-file line, as a prior. */
  startOld?: number | null;
  driftWindow?: number;
  maxContext?: number;
  /** Pre-image texts of this file, newest first (journal backups). */
  bases?: readonly string[];
  /** Pre-image texts as the harness read them, for idempotency evidence. */
  preTexts?: readonly string[];
  /** The op asked for every occurrence to be replaced. */
  replaceAll?: boolean;
}

/** Project a policy onto the option shape `locate` understands. */
export function locateOpts(policy: ResolvePolicy): Opts {
  return {
    ...(policy.profile ? { profile: policy.profile } : {}),
    ...(policy.fuzzy ? { fuzzy: true } : {}),
    ...(policy.unify === false ? { unify: false } : {}),
    ...(Number.isFinite(policy.startOld) ? { startOld: Number(policy.startOld) } : {}),
    ...(Number.isFinite(policy.driftWindow) ? { driftWindow: Number(policy.driftWindow) } : {}),
  };
}

/* ------------------------------- resolutions ------------------------------- */

/** What an end-of-file append adds, and whether it is already there. */
export interface AppendSpec {
  addLines: string[];
  /** True when the file already ends with exactly these lines (D11). */
  already: boolean;
}

export type HunkResolution =
  /** Nothing to do: the hunk's old and new text are identical. */
  | { kind: 'noop' }
  /** An insert with neither an anchor nor a line prior: the edit cannot be made. */
  | { kind: 'context-free' }
  /** Append at end of file. Its own arm, so it can never reach the replace path. */
  | { kind: 'eof-append'; append: AppendSpec }
  /** The old text occurs exactly once. */
  | { kind: 'exact'; rewrite: Rewrite; loc: LocateResult; replaceAll: boolean }
  /** Context was grown until the anchor is unique for the harness. */
  | { kind: 'reanchored'; tier: string; rewrite: Rewrite; loc: LocateResult }
  /** The paste is older than the file; a three-way merge landed it unchanged. */
  | { kind: 'repaired'; rewrite: Rewrite; mergedText: string; conflicts: number }
  /**
   * The hunk already landed. `evidence` says what that conclusion rests on:
   * `pre-image` (the old text was in the bytes we last wrote, and is gone now)
   * is proof; `post-image` (only the new text is visible) is an inference and is
   * reported as such.
   */
  | { kind: 'already-applied'; evidence: 'pre-image' | 'post-image'; at?: number }
  /** The old text is not in the file and no merge applies. Never guessed. */
  | { kind: 'stale'; conflict?: number; tried?: string }
  /** Several placements and context could not be grown to a unique one. */
  | { kind: 'ambiguous'; count: number; reason: string; tier?: string }
  /** The read-back was cut off; anchoring against it would anchor against a lie. */
  | { kind: 'truncated' }
  /** The op has no concrete path. */
  | { kind: 'unresolved'; reason: string };

/* ------------------------------ append at EOF ----------------------------- */

/** The added lines of an append hunk, in order. */
function addedLines(hunk: Hunk): string[] {
  return (hunk.changes || []).filter((c) => c.type === 'add').map((c) => String(c.text));
}

/** True when `text` already ends with exactly `addLines` (idempotent re-send). */
export function endsWithLines(text: string, addLines: readonly string[]): boolean {
  if (!addLines.length) return false;
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (addLines.length > lines.length) return false;
  const offset = lines.length - addLines.length;
  for (let i = 0; i < addLines.length; i += 1) {
    if (lines[offset + i] !== addLines[i]) return false;
  }
  return true;
}

/**
 * Append lines after the file's last line, preserving the file's trailing-newline
 * convention. A file that ends with a newline keeps one; a file that does not
 * gains none. An empty file receives the block as its whole content.
 */
export function appendText(text: string, addLines: readonly string[]): string {
  const block = addLines.join('\n');
  if (!text) return block;
  const trailing = text.endsWith('\n');
  const content = trailing ? text.slice(0, -1) : text;
  return `${content}\n${block}${trailing ? '\n' : ''}`;
}

/** The `Rewrite` view of an append, for callers that emit an edit tool call. */
export function appendRewrite(text: string, hunk: Hunk): Rewrite | null {
  const add = addedLines(hunk);
  if (!add.length) return null;
  const lines = text.split('\n');
  const trailing = lines.length > 1 && lines[lines.length - 1] === '';
  const body = trailing ? lines.slice(0, -1) : lines;
  const last = body.length ? body[body.length - 1] : '';
  if (!last) {
    return { changes: add.map((t) => ({ type: 'add', text: t } as Change)), old: '', new: add.join('\n'), expanded: false, unique: true, append: true };
  }
  return {
    changes: [{ type: 'ctx', text: last } as Change, ...add.map((t) => ({ type: 'add', text: t } as Change))],
    old: last,
    new: [last, ...add].join('\n'),
    expanded: false,
    unique: true,
    append: true,
  };
}

/* ------------------------------- re-anchoring ------------------------------ */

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

/** How many places a candidate region matches, bounded at two. */
function countMatchesAt(index: FileIndex, tier: string, fns: Record<string, (s: string) => string>, targetLines: readonly string[], policy: ResolvePolicy): number {
  if (tier === 'unified') return tokenIndicesOf(index, targetLines, policy.profile).length;
  const fn = fns[tier] || fns.loose;
  return tierCount(index, tier, fn, targetLines, 2);
}

/** Cap on candidate windows, matching the index's own placement cap. */
const MAX_CANDIDATE_STARTS = 512;

/**
 * Rewrite one hunk against real file bytes, growing context until the anchor is
 * unique *in the file* — not merely unique to us. Uniqueness is always proved
 * against the file bytes; nothing here guesses content.
 */
export function reanchorIn(
  index: FileIndex,
  hunk: Hunk,
  loc: LocateResult,
  policy: ResolvePolicy,
): Rewrite | null {
  const lines = index.lines as string[];
  const old = hunkOld(hunk);
  const oldLines = old.split('\n');
  // Every candidate the locator found is considered, nearest-first when the @@
  // header gives a line to measure against: the old `.slice(0, 24)` silently
  // dropped candidate #25 and then reported "matches N regions" for a hunk that
  // was solvable.
  const starts = [...new Set(loc.indices || [])].slice(0, MAX_CANDIDATE_STARTS);
  if (!starts.length) return null;
  if (loc.prior !== true && Number.isFinite(policy.startOld)) {
    const prior = Number(policy.startOld) - 1;
    starts.sort((a, b) => Math.abs(a - prior) - Math.abs(b - prior));
  }
  const fns = keyFns(policy.profile);
  const tier = loc.kind === 'exact' || loc.kind === 'none' ? 'loose' : loc.kind;

  // One candidate window around `start`; accepted only when it is unique.
  const tryWindow = (start: number, from: number, to: number): Rewrite | null => {
    const middle = lines.slice(start, start + oldLines.length);
    if (!middle.length) return null;
    const newMiddle = buildRegion(middle, hunk);
    const prefix = lines.slice(from, start);
    const suffix = lines.slice(start + oldLines.length, to);
    const candidateOldLines = [...prefix, ...middle, ...suffix];
    const candidateOld = candidateOldLines.join('\n');
    // The callers only ever compare `0 | 1 | >1`, so the scan stops at two.
    const exactCount = index.countExact(candidateOld, 2);
    const looseCount = exactCount ? exactCount : countMatchesAt(index, tier, fns, candidateOldLines, policy);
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

  const padMax = Number.isFinite(policy.maxContext) ? Number(policy.maxContext) : 8;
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
  // header that gives this region its identity. This only widens the search;
  // uniqueness is still proved against the same bytes.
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

/* --------------------------------- repair --------------------------------- */

/**
 * Repair a stale hunk from the pre-image instead of refusing it.
 *
 * `base` is the bytes our last write replaced, `current` is the file as it is
 * now, and the desired text is the base with this hunk's oldString swapped for
 * its newString. A clean three-way merge means the hunk's region was untouched
 * under the paste, so the edit can land unchanged; a conflict is reported, never
 * guessed at.
 */
export interface StaleRepair {
  conflict: boolean;
  conflicts?: number;
  text?: string;
  changes?: Change[];
}

export function repairFromBase(
  baseText: unknown,
  currentText: unknown,
  hunk: Hunk,
  policy: ResolvePolicy,
): StaleRepair | null {
  const old = hunkOld(hunk);
  const want = hunkNew(hunk);
  const base = String(baseText ?? '');
  if (!base || !old) return null;
  const baseLoc = locateIn(indexOf(base), old, { ...locateOpts(policy), unify: false, startOld: null });
  if (baseLoc.kind !== 'exact' || baseLoc.count !== 1) return null;
  const at = base.indexOf(old);
  if (at < 0) return null;
  const desired = base.slice(0, at) + want + base.slice(at + old.length);
  const current = String(currentText ?? '');
  const merged = merge3(base, current, desired);
  if (!merged.ok) return { conflict: true, conflicts: merged.conflicts, text: merged.text };
  return { conflict: false, changes: changesBetween(current, merged.text), text: merged.text };
}

/* -------------------------------- resolving ------------------------------- */

/**
 * Whether the post-image alone may be read as "this hunk landed" (D2).
 *
 * Only a *unique* placement counts — and because the caller resolves `want`
 * with the same @@ prior as the hunk, "unique" already includes the prior's
 * vote. The old rule accepted any occurrence anywhere, so a stale hunk whose
 * new text happened to be a common line (`}`, `return;`, a bare import) was
 * silently dropped as "already applied".
 */
function postImageSaysApplied(want: string, loc: LocateResult): boolean {
  return Boolean(want) && loc.count === 1;
}

/**
 * Resolve one hunk against one indexed file.
 *
 * This is the only place that decides what a hunk means. Every consumer — the
 * applier, the verifier, the replay, the calculus — projects from the result, so
 * they cannot disagree about whether a hunk lands.
 */
export function resolveHunk(index: FileIndex, hunk: Hunk, policy: ResolvePolicy = {}): HunkResolution {
  const old = hunkOld(hunk);
  const want = hunkNew(hunk);

  if (!old) {
    if (!hunk.atEof) return { kind: 'context-free' };
    const add = addedLines(hunk);
    if (!add.length) return { kind: 'noop' };
    return { kind: 'eof-append', append: { addLines: add, already: endsWithLines(index.text, add) } };
  }
  if (old === want) return { kind: 'noop' };

  const opts = locateOpts(policy);
  const loc = locateIn(index, old, opts);

  if (loc.count === 1) {
    const rewrite: Rewrite = {
      changes: hunk.changes,
      old,
      new: want,
      unique: true,
      append: false,
      drift: loc.drift ?? null,
      prior: loc.prior === true,
    };
    // Only a verbatim, prior-certain placement is usable as-is. A `loose` (or
    // worse) placement matched through a tier, so the hunk's own text is *not*
    // what the file holds: it has to be rebuilt against the actual bytes before
    // an edit tool is handed it. The same goes for a prior-narrowed anchor,
    // which is unique to us but still ambiguous in the file.
    const exact = loc.kind === 'exact';
    const narrowed = loc.prior === true && (loc.candidates ?? 0) > 1;
    if (exact && !narrowed) return { kind: 'exact', rewrite, loc, replaceAll: policy.replaceAll === true };
    const grown = reanchorIn(index, hunk, loc, policy);
    if (grown) return { kind: 'reanchored', tier: grown.kind || loc.kind, rewrite: grown, loc };
    if (narrowed) {
      return { kind: 'ambiguous', tier: loc.kind, count: loc.candidates ?? 2, reason: 'the header prior picked one region, but the context around it is not unique' };
    }
    // A single-tier match that even the grower could not prove unique: keep the
    // resolution honest rather than emitting an unverifiable anchor.
    return { kind: 'ambiguous', tier: loc.kind, count: 1, reason: 'the only match cannot be grown to a unique anchor' };
  }

  if (loc.count > 1) {
    // "Replace all" means all of them: no growing, no narrowing.
    if (policy.replaceAll === true) {
      return { kind: 'exact', rewrite: { changes: hunk.changes, old, new: want, unique: false }, loc, replaceAll: true };
    }
    const grown = reanchorIn(index, hunk, loc, policy);
    if (grown) return { kind: 'reanchored', tier: grown.kind || loc.kind, rewrite: grown, loc };
    return { kind: 'ambiguous', tier: loc.kind, count: loc.count, reason: `oldString matches ${loc.count} regions` };
  }

  // ---- count === 0: the old text is not in the file ------------------------
  // (1) Proof, when we hold the pre-image: the old text was in the bytes our
  //     last write replaced, and the new text is here now.
  for (const base of policy.bases || []) {
    const inBase = locateIn(indexOf(base), old, { ...opts, startOld: null }).count > 0;
    if (!inBase) continue;
    const wantHere = locateIn(index, want, opts);
    if (wantHere.count >= 1) return { kind: 'already-applied', evidence: 'pre-image', at: wantHere.indices[0] };
    break;
  }
  // (2) Inference from the post-image alone. Only a *unique* placement (or one
  //     the @@ prior singles out) counts: the old code accepted any occurrence
  //     of `new` anywhere, which silently dropped stale hunks whose new text was
  //     a generic line like `}` or `return;`.
  const wantLoc = locateIn(index, want, opts);
  if (postImageSaysApplied(want, wantLoc)) {
    return { kind: 'already-applied', evidence: 'post-image', at: wantLoc.indices[0] };
  }
  // (3) A three-way merge against the pre-image.
  for (const base of policy.bases || []) {
    const repaired = repairFromBase(base, index.text, hunk, policy);
    if (!repaired) continue;
    if (repaired.conflict) return { kind: 'stale', conflict: repaired.conflicts ?? 0 };
    const rewrite: Rewrite = {
      changes: repaired.changes ?? hunk.changes,
      old: index.text,
      new: repaired.text ?? index.text,
      unique: true,
      append: false,
    };
    return { kind: 'repaired', rewrite, mergedText: repaired.text ?? index.text, conflicts: 0 };
  }
  return { kind: 'stale' };
}

/* -------------------------------- applying -------------------------------- */

export type ApplyOutcome =
  | { ok: true; text: string; changed: boolean }
  | { ok: false; reason: string };

/** Replace exactly one occurrence without interpreting `$` in the replacement. */
export function replaceFirst(text: string, needle: string, replacement: string): string {
  const at = text.indexOf(needle);
  if (at < 0) return text;
  return text.slice(0, at) + replacement + text.slice(at + needle.length);
}

/**
 * Turn a resolution into new file text.
 *
 * One function for the disk applier and the in-memory applier, so the two can
 * never produce different bytes. In particular an `eof-append` has its own arm
 * and never reaches the replace path — that is what made the old applier replace
 * every occurrence of the file's last line.
 */
export function applyResolution(
  index: FileIndex,
  resolution: HunkResolution,
  opts: { replaceAll?: boolean } = {},
): ApplyOutcome {
  const text = index.text;
  switch (resolution.kind) {
    case 'noop':
    case 'context-free':
      return { ok: true, text, changed: false };
    case 'eof-append': {
      if (resolution.append.already) return { ok: true, text, changed: false };
      return { ok: true, text: appendText(text, resolution.append.addLines), changed: true };
    }
    case 'exact': {
      const { old, new: next } = resolution.rewrite;
      const out = opts.replaceAll ? text.split(old).join(next) : replaceFirst(text, old, next);
      return { ok: true, text: out, changed: out !== text };
    }
    case 'reanchored':
    case 'repaired': {
      const { old, new: next } = resolution.rewrite;
      if (resolution.kind === 'repaired') {
        const out = resolution.mergedText;
        return { ok: true, text: out, changed: out !== text };
      }
      const out = replaceFirst(text, old, next);
      if (out === text) return { ok: true, text, changed: false };
      return { ok: true, text: out, changed: true };
    }
    case 'already-applied':
      return { ok: true, text, changed: false };
    case 'stale':
      return { ok: false, reason: resolution.conflict != null
        ? `the three-way merge against the pre-image conflicted in ${resolution.conflict} region(s)`
        : 'oldString not found' };
    case 'ambiguous':
      return { ok: false, reason: resolution.reason };
    case 'truncated':
      return { ok: false, reason: 'the read result looks truncated' };
    case 'unresolved':
      return { ok: false, reason: resolution.reason };
    default: {
      const never: never = resolution;
      return { ok: false, reason: `unhandled resolution ${JSON.stringify(never)}` };
    }
  }
}

/** Resolve and apply in one step, for callers holding a single hunk. */
export function resolveAndApply(
  index: FileIndex,
  hunk: Hunk,
  policy: ResolvePolicy = {},
  opts: { replaceAll?: boolean } = {},
): ApplyOutcome {
  return applyResolution(index, resolveHunk(index, hunk, policy), opts);
}

/** Index a path's text and the policy its language implies. */
export function policyFor(
  path: string,
  text: string,
  opts: Opts & { fuzzy?: boolean } = {},
  extra: Omit<ResolvePolicy, 'profile' | 'fuzzy'> = {},
): ResolvePolicy {
  const profile = detectProfile(path, text, opts);
  return {
    ...extra,
    ...(profile ? { profile } : {}),
    ...(opts.fuzzy ? { fuzzy: true } : {}),
  };
}
