// Locating the file (and, if need be, the exact occurrence) a patch fragment
// belongs to.
//
// People paste a unified diff without its `--- a/x` / `+++ b/x` headers all the
// time: they copy one `@@` hunk out of a review, an email, or a `git diff` they
// trimmed. Dropping that input is the wrong answer, so the removed/context text
// becomes a *probe*:
//
//   one file contains it  -> bind the op to that file and emit the edit;
//   several files do      -> ask which ones (opencode's `question` tool, or a
//                            numbered list when the harness has no ask tool);
//   no file contains it   -> say so instead of guessing.
//
// Everything here is deterministic: the walk is sorted, the bounds are fixed
// counts (never a timer), candidate ordering is by path, and a tie is a question,
// never a silent pick. Nothing is written, and nothing outside the root is read.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { hunkOld } from './diff-parser.js';
import { locate } from './anchors.js';
import { stripHarnessRef } from './normalize.js';
import type {
  Candidate, Change, Hunk, Op, Opts, Question, QuestionOption, Run, ScanResult, Scope,
} from './types.js';

/* --------------------------------- bounds --------------------------------- */

// Vendored, generated and VCS directories are noise for "which file did the user
// mean", and walking them is how a repo scan becomes a minute-long request.
const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', '.bzr', 'node_modules', 'bower_components', 'jspm_packages',
  'dist', 'build', 'out', 'target', 'coverage', '.nyc_output', 'htmlcov',
  '.next', '.nuxt', '.svelte-kit', '.cache', '.turbo', '.parcel-cache', '.gradle',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.venv', 'venv', '__pycache__',
  '.thaum', 'vendor', '.idea', '.vscode',
]);

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'pdf', 'zip', 'gz', 'tgz',
  'bz2', 'xz', '7z', 'rar', 'tar', 'jar', 'war', 'ear', 'exe', 'dll', 'so', 'dylib',
  'class', 'o', 'a', 'obj', 'lib', 'woff', 'woff2', 'ttf', 'eot', 'otf', 'mp3',
  'mp4', 'mov', 'avi', 'webm', 'wav', 'ogg', 'bin', 'wasm', 'dat', 'pyc', 'pyo',
  'lock', 'map',
]);

const DEFAULTS: Record<string, number> = {
  maxFiles: 2000,
  maxBytes: 32 * 1024 * 1024,
  maxFileBytes: 512 * 1024,
  maxDepth: 16,
  maxOptions: 12,
  replaceAllConfirmAbove: 10,
  minProbeChars: 8,
  minProbeLine: 4,
};

function num(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function limit(opts: Opts, key: string): number {
  return num(opts[`repoSearch${key[0].toUpperCase()}${key.slice(1)}`], DEFAULTS[key]);
}

/** A knob that is not part of the repoSearch family (plain config key). */
function setting(opts: Opts, key: string): number {
  return num(opts[key], DEFAULTS[key] ?? 0);
}

function splitList(value: unknown): string[] {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function repoRoot(opts: Opts = {}): string {
  return opts.root ? resolve(String(opts.root)) : process.cwd();
}

/* -------------------------------- gitignore ------------------------------- */
// A small, honest subset: comments, `!` negation, leading `/` anchoring,
// trailing `/` for directories, `*`, `**`, `?` and `[...]`. Last matching rule
// wins, exactly as git does. Escape sequences are not supported.

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function globToRegex(glob: unknown): string {
  const src = String(glob);
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '*') {
      if (src[i + 1] === '*') {
        i += 1;
        if (src[i + 1] === '/') { i += 1; out += '(?:.*/)?'; } else out += '.*';
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const end = src.indexOf(']', i + 1);
      if (end > i + 1) { out += src.slice(i, end + 1); i = end; } else out += '\\[';
    } else {
      out += escapeRe(c);
    }
  }
  return out;
}

export function compileIgnore(text: unknown): Array<{ re: RegExp; negate: boolean }> {
  const rules = [];
  for (const raw of String(text || '').split('\n')) {
    let line = raw.replace(/\r$/, '').replace(/\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1); }
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith('/');
    if (anchored) line = line.slice(1);
    if (!line) continue;
    const body = globToRegex(line);
    const prefix = anchored ? '' : '(?:.*/)?';
    const suffix = dirOnly ? '(?:/.*)?' : '';
    try {
      rules.push({ re: new RegExp(`^${prefix}${body}${suffix}$`), negate, dirOnly, glob: line });
    } catch {
      // A malformed pattern is skipped rather than aborting the scan.
    }
  }
  return rules;
}

export function isIgnored(relPath: string, rules: ReadonlyArray<{ re: RegExp; negate: boolean }>): boolean {
  let ignored = false;
  for (const r of rules) {
    if (r.re.test(relPath)) ignored = !r.negate;
  }
  return ignored;
}

/* --------------------------------- probing -------------------------------- */

const RANK: Record<string, number> = { exact: 0, loose: 1, collapsed: 2, unified: 3, fuzzy: 4 };
const TIER = ['exact', 'loose', 'collapsed', 'unified', 'fuzzy'];

function locateIn(text: unknown, needle: unknown): LocateResult {
  // Token-level unification is for re-anchoring a known file, not for guessing
  // which file the user meant: it would match unrelated code.
  return locate(text, needle, { unify: false, fuzzy: false });
}

/**
 * Is this probe distinctive enough to identify a file? A hunk made of one
 * three-character line (`}`) matches half the repository, and asking the user to
 * pick from that list is worse than asking for a path.
 */
export function probeStrength(needle: unknown): { chars: number; longest: number; lines: number; ok: boolean } {
  const lines = String(needle || '').split('\n');
  const strong = lines.map((l) => l.trim()).filter(Boolean);
  const chars = strong.join('\n').length;
  const longest = strong.reduce((n, l) => Math.max(n, l.length), 0);
  return { chars, longest, lines: strong.length, ok: chars >= DEFAULTS.minProbeChars && longest >= DEFAULTS.minProbeLine };
}

function readText(file: string, maxFileBytes: number, knownSize?: number): string | null {
  try {
    if (knownSize === undefined) {
      const st = statSync(file);
      if (!st.isFile() || st.size > maxFileBytes) return null;
    } else if (knownSize > maxFileBytes) {
      return null;
    }
    const text = readFileSync(file, 'utf8');
    if (text.includes('\0')) return null;
    return text;
  } catch {
    return null;
  }
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

/**
 * Walk the repository once and report, for every probe, the files that contain
 * it. Only files that matched are kept in memory, so the walk is bounded by the
 * byte budget rather than by the size of the tree.
 *
 * @param {string[]} needles probe texts (duplicates are folded)
 * @returns {{hits: Map<string, Array>, texts: Map<string,string>, scanned: number, bytes: number, truncated: boolean, available: boolean, root: string}}
 */
export function scanRepo(needles: string[], opts: Opts = {}): ScanResult {
  const root = repoRoot(opts);
  const unique = [...new Set((needles || []).filter((n) => typeof n === 'string' && n.length))];
  // One bucket per needle: the walk fills them as files are read.
  const hits = new Map<string, RepoHit[]>();
  for (const needle of unique) hits.set(needle, []);
  const strong = unique.filter((n) => probeStrength(n).ok);
  const squashedNeedle = new Map<string, string>();
  for (const needle of strong) squashedNeedle.set(needle, needle.replace(/\s+/g, ''));
  const state = {
    files: 0, bytes: 0, truncated: false, available: false, root, hits, texts: new Map<string, string>(),
  } as ScanResult;
  if (!unique.length) return state;

  const budget = walkTextFiles(opts, root, (childRel, text) => {
    if (!strong.length) return;
    let kept = false;
    // A loose/collapsed/fuzzy match implies the non-whitespace characters of
    // the needle occur in order in the file. Computing that squashed string
    // once per file lets every non-matching needle skip the two line-tier
    // passes `locate` would otherwise run, which is the bulk of a scan.
    const squashedText = text.replace(/\s+/g, '');
    for (const needle of strong) {
      if (!squashedNeedle.get(needle) || !squashedText.includes(squashedNeedle.get(needle)!)) continue;
      const loc = locateIn(text, needle);
      const rank = RANK[loc.kind];
      if (!loc.count || rank === undefined) continue;
      kept = true;
      hits.get(needle)?.push({
        path: childRel,
        tier: loc.kind,
        rank,
        lines: [...new Set(loc.indices.map((i) => i + 1))].slice(0, 20),
        count: loc.count,
      });
    }
    if (kept) state.texts.set(childRel, text);
  });
  Object.assign(state, {
    files: budget.files, bytes: budget.bytes, truncated: budget.truncated, available: budget.available, root: budget.root,
  });
  // Deterministic order regardless of directory layout.
  for (const list of hits.values()) list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return state;
}

/** Bounded, sorted, gitignore-aware walk shared by the repo probes and grep/glob fallbacks. */
export function walkTextFiles(
  opts: Opts,
  root: string,
  onFile: (relPath: string, text: string) => void,
): { files: number; bytes: number; truncated: boolean; available: boolean; root: string } {
  const budget = { files: 0, bytes: 0, truncated: false, available: false, root };
  const maxFiles = limit(opts, 'maxFiles');
  const maxBytes = limit(opts, 'maxBytes');
  const maxFileBytes = limit(opts, 'maxFileBytes');
  const maxDepth = limit(opts, 'maxDepth');

  const skipDirs = new Set(SKIP_DIRS);
  for (const d of splitList(opts.repoSearchSkipDirs)) skipDirs.add(d);

  let rules: Array<{ re: RegExp; negate: boolean }> = [];
  const ignoreText = readText(join(root, '.gitignore'), 256 * 1024);
  if (ignoreText) rules = compileIgnore(ignoreText);

  const visit = (dir: string, rel: string, depth: number): void => {
    if (budget.truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    budget.available = true;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (budget.truncated) return;
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (skipDirs.has(entry.name)) continue;
        if (rules.length && isIgnored(childRel, rules)) continue;
        visit(join(dir, entry.name), childRel, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (BINARY_EXT.has(extOf(entry.name))) continue;
      if (rules.length && isIgnored(childRel, rules)) continue;
      if (budget.files >= maxFiles) { budget.truncated = true; return; }
      let size;
      try {
        size = statSync(join(dir, entry.name)).size;
      } catch {
        continue;
      }
      if (size > maxFileBytes || size === 0) continue;
      if (budget.bytes + size > maxBytes) { budget.truncated = true; return; }
      const text = readText(join(dir, entry.name), maxFileBytes, size);
      if (text === null) continue;
      budget.files += 1;
      budget.bytes += size;
      onFile(childRel, text);
    }
  };
  visit(root, '', 0);
  return budget;
}

export interface TextFileStampEntry {
  rel: string;
  abs: string;
  size: number;
  stamp: string;
}

export interface TextFileStampWalk {
  files: TextFileStampEntry[];
  filesCount: number;
  bytes: number;
  truncated: boolean;
  available: boolean;
  root: string;
  stamp: string;
}

/**
 * Same bounded, sorted, gitignore-aware walk as `walkTextFiles`, but it only
 * stats files and returns a deterministic stamp (path/size/mtime/ctime).
 * Code-intel uses it to reuse an index while still noticing edits, additions
 * and deletions. Content is not read here; the caller reads entries on a miss.
 */
export function walkTextFileStamps(opts: Opts, root: string): TextFileStampWalk {
  const maxFiles = limit(opts, 'maxFiles');
  const maxBytes = limit(opts, 'maxBytes');
  const maxFileBytes = limit(opts, 'maxFileBytes');
  const maxDepth = limit(opts, 'maxDepth');
  const skipDirs = new Set(SKIP_DIRS);
  for (const d of splitList(opts.repoSearchSkipDirs)) skipDirs.add(d);

  let rules: Array<{ re: RegExp; negate: boolean }> = [];
  const ignoreText = readText(join(root, '.gitignore'), 256 * 1024);
  if (ignoreText) rules = compileIgnore(ignoreText);

  const state: TextFileStampWalk = {
    files: [], filesCount: 0, bytes: 0, truncated: false, available: false, root, stamp: '',
  };
  const hash = createHash('sha1');
  hash.update(`root:${root}\n`);

  const visit = (dir: string, rel: string, depth: number): void => {
    if (state.truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    state.available = true;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (state.truncated) return;
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (skipDirs.has(entry.name)) continue;
        if (rules.length && isIgnored(childRel, rules)) continue;
        visit(join(dir, entry.name), childRel, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (BINARY_EXT.has(extOf(entry.name))) continue;
      if (rules.length && isIgnored(childRel, rules)) continue;
      if (state.filesCount >= maxFiles) { state.truncated = true; return; }
      const abs = join(dir, entry.name);
      let st;
      try {
        st = statSync(abs, { bigint: true });
      } catch {
        continue;
      }
      const size = Number(st.size);
      if (size > maxFileBytes || size === 0) continue;
      if (state.bytes + size > maxBytes) { state.truncated = true; return; }
      const stamp = `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      state.files.push({ rel: childRel, abs, size, stamp });
      state.filesCount += 1;
      state.bytes += size;
      hash.update(`${childRel}\0${stamp}\n`);
    }
  };
  visit(root, '', 0);
  state.stamp = `${state.filesCount}:${state.bytes}:${state.truncated ? 't' : 'f'}:${hash.digest('hex')}`;
  return state;
}

export interface GrepHit {
  path: string;
  lines: number[];
  count: number;
}

/**
 * Literal line-aware grep used only when the harness exposes no grep tool.
 * Unlike a pathless hunk probe there is no minimum length: a four-letter search
 * is a real search. Bounds are the same deterministic counts as scanRepo.
 */
export function grepRepo(pattern: string, opts: Opts = {}): {
  hits: GrepHit[];
  files: number;
  bytes: number;
  truncated: boolean;
  available: boolean;
  root: string;
} {
  const needle = String(pattern ?? '');
  const hits: GrepHit[] = [];
  const root = repoRoot(opts);
  const budget = walkTextFiles(opts, root, (rel, text) => {
    if (!needle) return;
    const lines: number[] = [];
    let count = 0;
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (!parts[i]!.includes(needle)) continue;
      count += 1;
      if (lines.length < 20) lines.push(i + 1);
    }
    if (count) hits.push({ path: rel, lines, count });
  });
  hits.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { hits, ...budget };
}

/**
 * Bounded filename glob used when the harness exposes no glob tool. A pattern
 * without a slash also matches the basename, so `*.ts` and `package.json` find
 * files below nested directories while `src/**\/*.ts` keeps its anchoring.
 */
export function globRepo(pattern: string, opts: Opts = {}): {
  files: string[];
  scanned: number;
  truncated: boolean;
  available: boolean;
  root: string;
} {
  const root = repoRoot(opts);
  const raw = String(pattern ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  let re: RegExp;
  try {
    re = new RegExp(`^${globToRegex(raw)}$`);
  } catch {
    re = new RegExp(`^${globToRegex(raw)}`);
  }
  const anchored = raw.includes('/');
  const files: string[] = [];
  const budget = walkTextFiles(opts, root, (rel) => {
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    if (re.test(rel) || (!anchored && re.test(base))) files.push(rel);
  });
  return { files, scanned: budget.files, truncated: budget.truncated, available: budget.available, root };
}

/** Keep only the strongest tier: an exact match outranks a whitespace-drifted one. */
function bestTier(list: readonly Candidate[] | null | undefined): {
  candidates: Candidate[];
  dropped: number;
  tier?: string;
} {
  if (!list || !list.length) return { candidates: [], dropped: 0 };
  let best = Infinity;
  for (const c of list) if (c.rank < best) best = c.rank;
  const candidates = list.filter((c) => c.rank === best);
  return { candidates, dropped: list.length - candidates.length, tier: TIER[best] };
}

/* --------------------------------- scopes --------------------------------- */

/** `undefined` = the whole repository; a glob, a directory or a single path. */
export function scopeMatcher(scope?: Scope | string | null): (path: string) => boolean {
  if (!scope || scope === 'repo' || scope === 'all') return () => true;
  if (typeof scope === 'string') {
    const s = scope.replace(/\\/g, '/').replace(/^\.\//, '');
    if (/[*?[]/.test(s)) return globMatcher(s);
    const d = s.replace(/\/+$/, '');
    return (p) => p === d || p.startsWith(`${d}/`);
  }
  if (scope.glob) return globMatcher(scope.glob);
  if (scope.dir) {
    const d = String(scope.dir).replace(/\\/g, '/').replace(/\/+$/, '');
    return (p) => p === d || p.startsWith(`${d}/`);
  }
  if (scope.path) return (p) => p === scope.path;
  return () => true;
}

function globMatcher(glob: unknown): (path: string) => boolean {
  const re = new RegExp(`^${globToRegex(String(glob).replace(/\\/g, '/').replace(/^\.\//, ''))}$`);
  return (p) => re.test(p);
}

/* -------------------------------- questions ------------------------------- */

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// Labels come back verbatim in the user's answer, so they must not contain the
// characters the answer format uses to separate values.
const labelSafe = (s: unknown): string => String(s).replace(/["=,]/g, 'ʺ').slice(0, 120);

function fileQuestion(opIndex: number, cands: Candidate[], total: number): Question {
  const options = cands.map((c) => ({
    label: labelSafe(c.path),
    description: clip(`${c.count} match${c.count === 1 ? '' : 'es'} · line ${c.lines.slice(0, 3).join(', ')}`, 90),
    value: { path: c.path, hunks: c.hunks },
  }));
  return {
    kind: 'file',
    opIndex,
    header: 'Which file',
    question: `Which file should I edit? ${total} file${total === 1 ? '' : 's'} contain that change.`,
    options,
    multiple: options.length > 1,
  };
}

export function occurrenceQuestion(
  opIndex: number,
  path: string,
  lines: readonly number[],
  preview: string,
  total = lines.length,
): Question {
  const options: QuestionOption[] = lines.map((line) => ({
    label: labelSafe(`${path}:${line}`),
    description: clip(`line ${line}${preview ? ` · ${preview}` : ''}`, 90),
    value: { path, line },
  }));
  options.push({
    label: 'All occurrences',
    description: `replace all ${total} matches in ${path}`,
    value: { path, all: true },
  });
  return {
    kind: 'occurrence',
    opIndex,
    path,
    header: 'Which match',
    question: `That text appears ${total} times in ${path}. Which occurrence should I replace?`,
    options,
    multiple: true,
  };
}

function confirmQuestion(opIndexes: number[], paths: string[]): Question {
  return {
    kind: 'confirm',
    opIndexes,
    header: 'Apply everywhere?',
    question: `This replaces the text in ${paths.length} files. Apply to all of them?`,
    options: [
      { label: 'Yes, all files', description: `edit ${paths.length} files`, value: { apply: true, paths } },
      { label: 'No, cancel', description: 'change nothing', value: { apply: false } },
    ],
    multiple: false,
  };
}

/** Render questions as a numbered list, for harnesses without an ask tool. */
export function describeQuestions(questions: readonly Question[]): string {
  const lines = [];
  for (const q of questions) {
    lines.push(`${q.header}: ${q.question}`);
    q.options.forEach((o, i) => lines.push(`  ${i + 1}. ${o.label} — ${o.description}`));
  }
  return lines.join('\n');
}

/* ------------------------------- resolution ------------------------------- */

function isPending(op: Op): boolean {
  if (!op || op.kind !== 'update') return false;
  return op.unresolved === true || !op.path || Boolean(op.scope);
}

/**
 * A plain `replace` that names a file still has an open question when the text
 * occurs more than once in it: sending the edit unchanged would make the
 * harness pick a region, and picking is the user's call, not ours.
 */
export function needsOccurrenceCheck(op: Op): boolean {
  return !!op && op.kind === 'update' && op.intent === 'replace-text'
    && op.replaceAll !== true && op.askOccurrences !== false
    && !!op.path && !op.scope && !op.resolved;
}

function resolvedOp(op: Op, path: string, hunks: Hunk[], tier: string): Op {
  const copy = { ...op, path, hunks, resolved: { tier: tier || 'exact', source: 'repo' } };
  delete copy.unresolved;
  delete copy.scope;
  return copy;
}

/**
 * Bind every pathless or repo-scoped op to real file(s).
 *
 * @param {Array} ops parsed operations (may carry `unresolved`/`scope`)
 * @param {{opts?:object, scan?:object}} ctx
 * @returns {{ops:Array, questions:Array, unresolved:Array, warnings:string[], texts:Map, stats:object}}
 */
export function resolveUnresolved(ops: readonly Op[] | null, ctx: { opts?: Opts; scan?: ScanResult } = {}) {
  const opts = ctx.opts || {};
  const warnings: string[] = [];
  const questions: Question[] = [];
  const lost: Array<{ opIndex: number; reason: string }> = [];
  const texts = new Map<string, string>();
  const input: Op[] = Array.isArray(ops) ? ops : [];

  const pendingIdx: number[] = [];
  const occurrenceIdx: number[] = [];
  input.forEach((op, i) => {
    if (isPending(op)) pendingIdx.push(i);
    else if (needsOccurrenceCheck(op)) occurrenceIdx.push(i);
  });
  if (!pendingIdx.length && !occurrenceIdx.length) {
    return { ops: input, questions, unresolved: lost, warnings, texts, stats: { scanned: 0 } };
  }

  let scan: ScanResult = {
    hits: new Map(), texts: new Map(), files: 0, bytes: 0, truncated: false, available: false, root: '',
  } as ScanResult;
  let stats: Record<string, any> = { scanned: 0 };
  const searchable = pendingIdx.filter(() => opts.repoSearch !== false);
  if (pendingIdx.length && opts.repoSearch === false) {
    for (const i of pendingIdx) lost.push({ opIndex: i, reason: 'no path in the patch and repo search is disabled (SYMBOLIC_REPO_SEARCH=0)' });
  } else if (pendingIdx.length) {
    // One walk for every probe in the patch.
    const needles: string[] = [];
    const probe = (needle: string | null | undefined) => {
      if (needle && !needles.includes(needle)) needles.push(needle);
    };
    for (const i of pendingIdx) {
      const op = input[i];
      const opHunks = op.kind === 'update' ? op.hunks || [] : [];
      for (const h of opHunks) probe(hunkOld(h));
      // A bare body is probed under every reading of it: the joined block and
      // each separate edit, so the file can say which reading is the true one.
      for (const reading of bareReadings(op) || []) {
        for (const changes of reading.hunks) {
          probe(hunkOld({ changes, header: null, startOld: null, startNew: null }));
        }
      }
    }
    scan = ctx.scan || scanRepo(needles, opts);
    stats = {
      scanned: scan.files || 0,
      bytes: scan.bytes || 0,
      truncated: scan.truncated === true,
      available: scan.available === true,
    };
    if (!stats.available) {
      warnings.push(`repo search found no readable files under ${scan.root || repoRoot(opts)}; give the file path explicitly (or set SYMBOLIC_ROOT)`);
    } else if (stats.truncated) {
      warnings.push(`repo search stopped at its budget (${stats.scanned} files, ${Math.round(stats.bytes / 1024)} KiB); results may be incomplete — raise SYMBOLIC_REPO_SEARCH_MAX_FILES or give the path explicitly`);
    }
  }

  const out: Op[] = [];

  input.forEach((op, i) => {
    // A named file still needs an occurrence check: the same text may sit there
    // five times and only the user knows which one is meant.
    if (occurrenceIdx.includes(i)) {
      const result = occurrenceAsk(op, i, opts);
      warnings.push(...(result.warnings || []));
      if (result.ask) questions.push(...result.ask);
      if (result.ops) out.push(...result.ops);
      for (const [p, t] of result.texts || []) texts.set(p, t);
      return;
    }
    if (!searchable.includes(i)) {
      if (!pendingIdx.includes(i)) out.push(op);
      return;
    }
    const result = resolveOne(op, i, scan, opts);
    warnings.push(...(result.warnings || []));
    if (result.ops) out.push(...result.ops);
    if (result.ask) questions.push(...result.ask);
    if (result.lost) lost.push({ opIndex: i, reason: result.lost });
    for (const [p, t] of result.texts || []) texts.set(p, t);
  });

  return { ops: out, questions: questions.filter(Boolean), unresolved: lost, warnings, texts, stats };
}

/**
 * Count the occurrence in a file the user named. Reading it is the only way to
 * know whether the edit is unambiguous, and a file outside the root (or one the
 * harness has not created yet) is simply left alone: the edit is emitted as
 * before and the harness decides.
 */
function occurrenceAsk(op: Op, opIndex: number, opts: Opts): ResolveOneResult {
  const firstHunk = op.kind === 'update' ? (op.hunks || [])[0] : undefined;
  const hunk = firstHunk;
  const needle = hunk ? hunkOld(hunk) : '';
  if (!needle) return { ops: [op] };
  const path = op.path ?? '';
  const file = join(repoRoot(opts), String(path).replace(/\\/g, '/'));
  const text = readText(file, limit(opts, 'maxFileBytes'));
  if (typeof text !== 'string') return { ops: [op] };
  const loc = locateIn(text, needle);
  if (loc.count <= 1) return { ops: [op], texts: new Map<string, string>([[path, text]]) };
  const lines = [...new Set(loc.indices.map((i) => i + 1))]
    .slice(0, limit(opts, 'maxOptions'));
  const preview = clip(needle.split('\n')[0], 40);
  return {
    ask: [occurrenceQuestion(opIndex, path, lines, preview)],
    texts: new Map<string, string>([[path, text]]),
  };
}

/**
 * Readings of a bare hunk body.
 *
 * A body pasted without context is genuinely ambiguous. Interleaved runs can be
 *
 *   -a            replace two adjacent lines   (one edit), or
 *   +a'
 *   -b            replace two lines in place   (two edits),
 *   +b'
 *
 * and only the file knows which. So both readings are offered here and the
 * resolver scores them against the repository (see pickBareReading): the bytes
 * decide, not a guess. A `blank` run is a separator, never context.
 *
 * @returns {?Array<{name:string, hunks:Array<Array<{type:string,text:string}>>}>}
 */
export function bareReadings(op: Op | null | undefined): Array<{ name: string; hunks: Change[][] }> | null {
  const runs = Array.isArray(op?.runs) ? op.runs : null;
  if (!op?.bare || !runs || !runs.length) return null;
  const toChanges = (unit: readonly Run[]): Change[] => unit
    .filter((r) => r.type !== 'blank')
    .map((r) => ({ type: r.type, text: r.text ?? '' } as Change));
  const joined = toChanges(runs);
  // Without both removed text and added text there is no change to place.
  if (!joined.some((c) => c.type !== 'add') || !joined.some((c) => c.type !== 'del')) return null;

  const readings = [{ name: 'joined', hunks: [joined] }];
  const units = splitUnits(runs).map(toChanges).filter((u) => u.length);
  if (units.length > 1) readings.push({ name: 'split', hunks: units });
  return readings;
}

/** Group runs into one unit per edit: a `del` after an `add` starts the next. */
function splitUnits(runs: readonly Run[]): Run[][] {
  const units: Run[][] = [];
  let cur: Run[] = [];
  let sawAdd = false;
  const close = () => {
    if (cur.some((r) => r.type !== 'ctx' && r.type !== 'blank')) units.push(cur);
    cur = [];
    sawAdd = false;
  };
  for (const run of runs) {
    if (run.type === 'blank') { close(); continue; }
    if (run.type === 'del' && sawAdd) close();
    cur.push(run);
    if (run.type === 'add') sawAdd = true;
  }
  close();
  return units;
}

/**
 * Score the readings of a bare body and keep the one the file supports: fewest
 * candidate files first, then the tightest match tier, then the literal
 * (joined) reading. Returns null when there is nothing to choose between — the
 * caller's normal path already reports "no file contains it".
 */
function pickBareReading(
  op: Op,
  scan: ScanResult,
  matcher: (path: string) => boolean,
  warnings: string[],
  opts: Opts = {},
): { name: string; hunks: Hunk[] } | null {
  // The alternate reading costs a second probe pass per hunk; a low/medium
  // variant sends the literal (joined) reading, which is never wrong — it is
  // only less precise when the lines are far apart.
  if (opts.bareReadings === false) return null;
  const readings = bareReadings(op);
  if (!readings || readings.length < 2) return null;
  const scored: Array<{ reading: { name: string; hunks: Change[][] }; common: Candidate[]; worst: number }> = [];
  for (const reading of readings) {
    const perHunk = reading.hunks.map((changes) => {
      const probeHunk: Hunk = { changes, header: null, startOld: null, startNew: null };
      const { candidates } = bestTier(scan.hits.get(hunkOld(probeHunk)) || []);
      return candidates.filter((c) => matcher(c.path));
    });
    // Every hunk of a reading has to land somewhere, and in the same file: one
    // pasted body is one file's body.
    if (perHunk.some((c) => !c.length)) continue;
    const common = perHunk.reduce((acc, list) => acc.filter((x) => list.some((y) => y.path === x.path)), perHunk[0]);
    if (!common.length) continue;
    let worst = -1;
    for (const c of perHunk.flat()) {
      if (!common.some((p) => p.path === c.path)) continue;
      if (c.rank > worst) worst = c.rank;
    }
    scored.push({ reading, common, worst });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => (a.common.length - b.common.length)
    || (a.worst - b.worst)
    || (a.reading.name === 'split' ? 1 : -1));
  const best = scored[0];
  const other = scored[1];
  if (other) {
    const split = readings.find((r) => r.name === 'split');
    const splitCount = split ? split.hunks.length : best.reading.hunks.length;
    warnings.push(`no context lines in this paste: it reads either as one edit or as ${splitCount} separate edits — the file matches the ${best.reading.name} reading`);
  }
  return {
    name: best.reading.name,
    hunks: best.reading.hunks.map((changes): Hunk => ({ changes, header: null, startOld: null, startNew: null })),
  };
}

interface ResolveOneResult {
  ops?: Op[];
  ask?: Question[];
  lost?: string;
  warnings?: string[];
  texts?: Map<string, string>;
}

function resolveOne(op: Op, opIndex: number, scan: ScanResult, opts: Opts): ResolveOneResult {
  const warnings: string[] = [];
  const texts = new Map<string, string>();
  const isReplace = op.intent === 'replace-text';
  const matcher = scopeMatcher(op.scope);
  // A bare body first gets its reading decided by the bytes.
  const opHunks: Hunk[] = op.kind === 'update' ? op.hunks || [] : [];
  let hunks = opHunks.map((h, hi) => ({ h, hi, needle: hunkOld(h) }));
  if (op.bare) {
    const picked = pickBareReading(op, scan, matcher, warnings, opts);
    if (picked) hunks = picked.hunks.map((h, hi) => ({ h, hi, needle: hunkOld(h) }));
  }
  if (!hunks.length) return { lost: 'the hunk is empty' };

  const unlocatable = hunks.filter(({ needle }) => !needle || !probeStrength(needle).ok);
  if (unlocatable.length) {
    return {
      lost: `the patch has no path and its ${unlocatable.length === 1 ? 'text is' : 'lines are'} too short to identify a file`
        + ' — add context lines, or give the path (`File: path` above the diff)',
    };
  }

  /** candidates for one hunk, restricted to the op's scope */
  const candsFor = (needle: string): Candidate[] => {
    const { candidates, dropped } = bestTier(scan.hits.get(needle) || []);
    const inScope = candidates.filter((c) => matcher(c.path));
    if (dropped) warnings.push(`${dropped} file(s) matched "${clip(needle.split('\n')[0], 40)}" only with whitespace drift and were ignored`);
    if (candidates.length && !inScope.length) warnings.push(`matches for this hunk are all outside the requested scope; ignoring it`);
    return inScope;
  };

  /* repo-wide "replace all": every file that contains the text, no question. */
  if (isReplace && op.replaceAll === true && !op.path) {
    const { h } = hunks[0];
    const cands = candsFor(hunks[0].needle);
    if (!cands.length) {
      // The old answer ("no file contains that text") left the user guessing.
      // Report the scope that was searched, the exact probe, and the three
      // things that actually fix it.
      const probe = clip(hunks[0].needle, 40);
      const where = op.scope
        ? `in ${typeof op.scope === 'string' ? op.scope : JSON.stringify(op.scope)}`
        : 'in the repository';
      const scanned = scan.files ? `scanned ${scan.files} file(s)` : 'nothing readable to scan';
      return {
        lost: `no file ${where} contains "${probe}" (${scanned} under ${scan.root || repoRoot(opts)})`
          + ' — add a `File: <path>` header, name the path in the sentence,'
          + ' or check that the pasted indentation matches the file',
      };
    }
    const limitN = setting(opts, 'replaceAllConfirmAbove');
    if (limitN > 0 && cands.length > limitN) {
      return { ask: [confirmQuestion([opIndex], cands.filter((c) => c.count > 0 && c.path).map((c) => c.path as string))] };
    }
    const ops = cands.map((c) => {
      const t = scan.texts.get(c.path);
      if (typeof t === 'string') texts.set(c.path, t);
      return resolvedOp(op, c.path, [{ ...h }], c.tier);
    });
    warnings.push(`replace all: ${ops.length} file(s) contain that text`);
    return { ops, texts, warnings };
  }

  /* per-hunk candidate sets, then consistency narrowing. */
  const perHunk = hunks.map(({ needle }) => candsFor(needle));
  if (perHunk.some((c) => !c.length)) {
    const missing = perHunk.map((c, k) => (c.length ? null : k + 1)).filter(Boolean);
    return { lost: `no file${op.scope ? ' in that scope' : ' in the repository'} contains the text of hunk ${missing.join(', ')}` };
  }

  const unique = perHunk.map((c) => (c.length === 1 ? c[0].path : null));
  const uniqueSet = new Set(unique.filter(Boolean));

  // A hunk that is ambiguous on its own is usually pinned by its siblings: one
  // paste normally edits one file.
  const narrowed = perHunk.map((c) => {
    if (c.length === 1) return c;
    const shared = c.filter((x) => uniqueSet.has(x.path));
    return shared.length ? shared : c;
  });

  const assigned = narrowed.map((c) => (c.length === 1 ? c[0] : null));
  const ambiguousIdx = assigned.map((c, k) => (c ? null : k)).filter((k) => k !== null);

  if (ambiguousIdx.length) {
    // One question for the whole op: the union of candidate paths, and for each
    // option the hunks it can host.
    const byPath = new Map();
    for (const k of ambiguousIdx) {
      for (const c of narrowed[k]) {
        if (!byPath.has(c.path)) byPath.set(c.path, { ...c, hunks: [] });
        byPath.get(c.path).hunks.push(k);
      }
    }
    const list = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const maxOptions = limit(opts, 'maxOptions');
    if (!list.length) return { lost: 'no candidate file' };
    if (list.length > maxOptions) {
      return {
        lost: `${list.length} files contain that text (${list.slice(0, maxOptions).map((c) => c.path).join(', ')}, …);`
          + ' narrow it down with `replace … in <path|dir|glob>` or a `File: path` header',
      };
    }
    for (const c of list) {
      const t = scan.texts.get(c.path);
      if (typeof t === 'string') texts.set(c.path, t);
    }
    return { ask: [fileQuestion(opIndex, list, list.length)], texts };
  }

  /* Fully determined. For a plain `replace`, a repeated needle is a real
     question; a diff hunk carries @@ line numbers, so anchoring disambiguates. */
  const byFile = new Map();
  for (let k = 0; k < hunks.length; k += 1) {
    const pick = assigned[k];
    if (!pick) continue;
    if (!byFile.has(pick.path)) byFile.set(pick.path, { hunks: [], tier: pick.tier });
    byFile.get(pick.path)?.hunks.push(hunks[k].h);
  }

  const ops: Op[] = [];
  const asks: Question[] = [];
  for (const [path, entry] of byFile) {
    const group = entry.hunks;
    const text = scan.texts.get(path);
    texts.set(path, text as string);
    if (isReplace && op.replaceAll !== true && op.askOccurrences !== false && group.length === 1) {
      const needle = hunkOld(group[0]);
      const loc: LocateResult = typeof text === 'string' ? locateIn(text, needle) : { kind: 'none', count: 0, indices: [] };
      if (loc.count > 1) {
        const lines = [...new Set(loc.indices.map((i) => i + 1))];
        const preview = clip(needle.split('\n')[0], 40);
        asks.push(occurrenceQuestion(opIndex, path, lines.slice(0, limit(opts, 'maxOptions')), preview));
        continue;
      }
    }
    ops.push(resolvedOp(op, path, group, entry.tier));
  }
  return { ops, ask: asks, texts, warnings };
}

/* ------------------------------ answer routing ---------------------------- */

const YES = /^(?:y|yes|yeah|yep|ok|okay|sure|do it|go|go ahead|apply|all|both|everything)$/i;
const NO = /^(?:n|no|nope|cancel|stop|never|none|neither|skip)$/i;
const ALL = /\b(?:all|every|each|both|everything|any)\b/i;
const DISMISS = /\b(?:dismiss|dismissed|cancel(?:l)?ed|rejected|unanswered|no answer|not answered)\b/i;

/**
 * Read the user's choice(s) out of a `question` tool result (or out of a plain
 * reply). opencode returns `User has answered your questions: "q"="a, b".`, but a
 * harness may hand back just the raw text, so every shape is tried: quoted
 * pairs, the whole string, a bare number, a path, or "all".
 *
 * @returns {Map<number, number[]>} question index -> option indexes
 */
export function selectFromAnswer(answerText: unknown, questions: readonly Question[]): Map<number, number[]> {
  const chosen = new Map<number, number[]>();
  const text = stripHarnessRef(answerText);
  if (!text.trim() || DISMISS.test(text)) return chosen;

  const pairs = [...text.matchAll(/"((?:[^"\\]|\\.)*)"\s*=\s*"([^"]*)"/g)].map((m) => m[2]);

  (questions || []).forEach((q, qi) => {
    const segment = pairs.length ? (pairs[qi] ?? '') : text;
    const picked = new Set<number>();
    const tokens = segment.split(/[,;]|\s+and\s+|\n/).map((s) => s.trim()).filter(Boolean);
    const consider = tokens.length ? tokens : [segment];

    for (const token of consider) {
      if (!token) continue;
      // "no" only decides a confirm question; for a file or occurrence question
      // the answer has to name a place, so a stray "ok" is not a choice.
      if (q.kind === 'confirm' && NO.test(token)) continue;
      const asIndex = /^#?(\d{1,3})$/.exec(token);
      if (asIndex) {
        const i = Number(asIndex[1]) - 1;
        if (i >= 0 && i < q.options.length) picked.add(i);
        continue;
      }
      const lower = token.toLowerCase();
      // An exact label ("All occurrences", "src/b.js") names one option and must
      // not also trip the every-option shortcut below.
      const exact = q.options.findIndex((o) => String(o.label).toLowerCase() === lower
        || String(o.value?.path || '').toLowerCase() === lower);
      if (exact >= 0) { picked.add(exact); continue; }

      // "all"/"both"/"yes" is a choice only as a short standalone answer: inside
      // a sentence ("replace all …") it is not a reply to this question.
      if ((ALL.test(token) && token.length <= 24) || (q.kind === 'confirm' && YES.test(token))) {
        q.options.forEach((o, i) => picked.add(i));
        continue;
      }

      q.options.forEach((o, i) => {
        const label = String(o.label).toLowerCase();
        const path = String(o.value?.path || '').toLowerCase();
        if (label.includes(lower) || lower.includes(label)) { picked.add(i); return; }
        if (path && (lower.includes(path) || path.includes(lower)) && lower.length >= 3) picked.add(i);
      });
    }
    if (picked.size) chosen.set(qi, [...picked].sort((a, b) => a - b));
  });

  // A single-question reply that mentions none of the labels exactly is still
  // often a path or a number plus prose; try the raw text once more.
  if (!chosen.size && questions && questions.length === 1) {
    const q = questions[0];
    const lower = text.toLowerCase();
    q.options.forEach((o, i) => {
      const path = String(o.value?.path || o.label).toLowerCase();
      if (path && lower.includes(path)) {
        if (!chosen.has(0)) chosen.set(0, []);
        chosen.get(0)?.push(i);
      }
    });
  }
  return chosen;
}

/**
 * Turn choices into concrete operations.
 *
 * @param {Array} ops the ops the questions were built from
 * @param {Array} questions the question plan
 * @param {Map<number, number[]>} chosen question index -> option indexes
 */
export function applySelections(
  ops: readonly Op[],
  questions: readonly Question[] | null | undefined,
  chosen: Map<number, number[]>,
): { ops: Op[]; warnings: string[] } {
  const warnings: string[] = [];
  const out: Op[] = [];
  const claimed = new Set<number>();
  /** Only update ops carry hunks; everything else has none to place. */
  const hunksOf = (o: Op): Hunk[] => (o.kind === 'update' ? o.hunks || [] : []);

  (questions || []).forEach((q, qi) => {
    const picks = chosen.get(qi) || [];
    if (q.kind === 'confirm') {
      // The op is answered either way: re-adding it unresolved would re-ask (or
      // fire the very fan-out the user just cancelled).
      const opIndexes = q.opIndexes ?? (q.opIndex != null ? [q.opIndex] : []);
      for (const opIndex of opIndexes) claimed.add(opIndex);
      const paths = q.options[0]?.value?.paths || [];
      const yes = picks.some((i) => q.options[i]?.value?.apply === true);
      if (!yes) {
        warnings.push(paths.length ? 'replace all cancelled: nothing was written' : 'change cancelled: nothing was written');
        return;
      }
      // A confirm question for delete/move carries no replace-all path list:
      // answered yes, the original ops are passed through unchanged. When an
      // option selects an `optimized` variant, use the question's aligned
      // alternative ops for those indexes instead.
      const useAlternative = picks.some((i) => q.options[i]?.value?.optimized === true);
      const alternative = useAlternative ? q.alternativeOps : null;
      if (!paths.length) {
        for (const opIndex of opIndexes) {
          const base = ops[opIndex];
          const chosen = alternative?.[opIndex] ?? base;
          if (chosen) out.push(chosen);
        }
        if (alternative) warnings.push('applied suggested optimization rewrite');
        return;
      }
      for (const opIndex of opIndexes) {
        const base = ops[opIndex];
        if (!base) continue;
        const h = hunksOf(base)[0];
        if (!h) continue;
        for (const path of paths) {
          out.push(resolvedOp({ ...base, replaceAll: true }, path, [{ ...h }], 'exact'));
        }
      }
      return;
    }
    const opIndex = q.opIndex;
    if (opIndex == null) return;
    if (!picks.length) {
      claimed.add(opIndex);
      warnings.push(`${q.header}: no answer, so that part of the patch was skipped`);
      return;
    }
    const base = ops[opIndex];
    if (!base) return;
    claimed.add(opIndex);

    if (q.kind === 'occurrence') {
      // "all"/"All occurrences" selects every option including the trailing
      // all-option; emitting the per-line picks as well would send N+1
      // conflicting edits. The replace-all op alone is the whole answer.
      if (picks.some((i) => q.options[i]?.value?.all)) {
        out.push(resolvedOp({ ...base, replaceAll: true }, q.path as string, hunksOf(base).map((h: Hunk) => ({ ...h })), 'exact'));
        return;
      }
      for (const i of picks) {
        const value = q.options[i]?.value;
        if (!value) continue;
        out.push(resolvedOp(base, q.path as string, hunksOf(base).map((h: Hunk) => ({ ...h, startOld: value.line ?? null })), 'chosen'));
      }
      return;
    }

    // 'file': one op per selected path, carrying the hunks that path can host.
    for (const i of picks) {
      const value = q.options[i]?.value;
      if (!value) continue;
      const hunks = (value.hunks || []).map((k) => hunksOf(base)[k]).filter(Boolean);
      if (!hunks.length) continue;
      out.push(resolvedOp(base, value.path as string, hunks.map((h: Hunk) => ({ ...h })), 'chosen'));
    }
  });

  for (const [i, op] of (ops || []).entries()) {
    if (!claimed.has(i)) out.push(op);
  }
  return { ops: out, warnings };
}

/** True when an op still has no file after resolution (used by CLI/MCP). */
export function unresolvedOps(ops: readonly Op[]): Op[] {
  return (ops || []).filter((o) => isPending(o) || (o.kind === 'update' && !o.path));
}

/**
 * Non-interactive answer for the CLI and MCP: `--pick src/a.js` (a file), a
 * `path:line` or a line number (an occurrence), or `yes` (a confirmation).
 *
 * @returns {Map<number, number[]>} question index -> option indexes
 */
export function selectFromPicks(picks: unknown, questions: readonly Question[] | null | undefined): Map<number, number[]> {
  const chosen = new Map<number, number[]>();
  const list = (Array.isArray(picks) ? picks : [picks])
    .filter((p) => p !== undefined && p !== null && String(p).trim())
    .map((p) => String(p).trim().replace(/\\/g, '/').toLowerCase());
  if (!list.length) return chosen;
  (questions || []).forEach((q, qi) => {
    const picked = new Set<number>();
    for (const pick of list) {
      if (q.kind === 'confirm') {
        if (YES.test(pick)) picked.add(0);
        if (NO.test(pick)) picked.add(1);
        continue;
      }
      q.options.forEach((o, i) => {
        const label = String(o.label).toLowerCase();
        const path = String(o.value?.path || '').toLowerCase();
        const line = o.value?.line;
        if (label === pick || path === pick) { picked.add(i); return; }
        if (line !== undefined && pick === `${path}:${line}`) { picked.add(i); return; }
        if (line !== undefined && /^\d+$/.test(pick) && Number(pick) === Number(line)) picked.add(i);
      });
      // `--pick all` on a file/occurrence question selects everything it offers.
      if (ALL.test(pick) && pick.length <= 24) q.options.forEach((o, i) => picked.add(i));
    }
    if (picked.size) chosen.set(qi, [...picked].sort((a, b) => a - b));
  });
  return chosen;
}
