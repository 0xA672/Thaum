// Version bumping and release preparation (`bump the version` / `ship it`).
//
// This module is deterministic and read-mostly: it discovers manifests and
// lockfiles, computes the next semantic version from explicit instructions or
// conventional commit history, and returns Update/Add operations. It never runs
// tests, commits, tags, pushes or publishes by itself; `ship it` prepares the
// release files and spells out the remaining commands with their preconditions.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Hunk, Op, Opts, UpdateOp } from './types.js';
import { detectPublishTargets, type Ecosystem, type PublishTarget } from './world-knowledge.js';
import { detectVcs, type VcsStatus } from './vcs.js';
import { detectTestCommand } from './test-runner.js';
import { replyLocale, type ReplyLocale } from './i18n.js';

export type BumpKind = 'major' | 'minor' | 'patch' | 'premajor' | 'preminor' | 'prepatch' | 'prerelease';
export type ReleaseMode = 'bump' | 'ship';

export const BUMP_KINDS: readonly BumpKind[] = ['major', 'minor', 'patch', 'premajor', 'preminor', 'prepatch', 'prerelease'];

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
  raw: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const NUMERIC_RE = /^(?:0|[1-9]\d*)$/;
const PREID_RE = /^[0-9A-Za-z-]+$/;

/** Parse a strict SemVer string (an optional leading `v` is tolerated). */
export function parseSemver(input: unknown): SemVer | null {
  const raw = String(input ?? '').trim();
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  if (!NUMERIC_RE.test(m[1]!) || !NUMERIC_RE.test(m[2]!) || !NUMERIC_RE.test(m[3]!)) return null;
  const pre = m[4] ? m[4].split('.') : [];
  const build = m[5] ? m[5].split('.') : [];
  for (const id of pre) if (!id) return null;
  for (const id of build) if (!id) return null;
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    prerelease: pre, build, raw,
  };
}

export function formatSemver(v: SemVer): string {
  const pre = v.prerelease.length ? `-${v.prerelease.join('.')}` : '';
  const build = v.build.length ? `+${v.build.join('.')}` : '';
  return `${v.major}.${v.minor}.${v.patch}${pre}${build}`;
}

function comparePre(a: readonly string[], b: readonly string[]): number {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn) return -1;
    if (yn) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Semantic-version precedence comparison; build metadata is ignored. */
export function compareSemver(a: SemVer | string, b: SemVer | string): number {
  const x = typeof a === 'string' ? parseSemver(a) : a;
  const y = typeof b === 'string' ? parseSemver(b) : b;
  if (!x || !y) throw new Error('compareSemver requires valid semantic versions');
  if (x.major !== y.major) return x.major < y.major ? -1 : 1;
  if (x.minor !== y.minor) return x.minor < y.minor ? -1 : 1;
  if (x.patch !== y.patch) return x.patch < y.patch ? -1 : 1;
  return comparePre(x.prerelease, y.prerelease);
}

function nextPrerelease(current: readonly string[], preid?: string): string[] {
  let out = current.slice();
  if (preid) {
    if (out[0] === preid) {
      for (let i = out.length - 1; i >= 1; i -= 1) {
        if (/^\d+$/.test(out[i]!)) {
          out[i] = String(Number(out[i]) + 1);
          return out.slice(0, i + 1);
        }
      }
      return [...out, '0'];
    }
    return [preid, '0'];
  }
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (/^\d+$/.test(out[i]!)) {
      out[i] = String(Number(out[i]) + 1);
      return out.slice(0, i + 1);
    }
  }
  return [...out, '0'];
}

/**
 * Bump a semantic version. Returns the new version without a `v` prefix, or
 * null when the input version is invalid (or the pre-release id is invalid).
 */
export function bumpSemver(current: string, kind: BumpKind, preid?: string): string | null {
  const v = parseSemver(current);
  if (!v) return null;
  if (preid !== undefined && preid !== '' && !PREID_RE.test(preid)) return null;
  let major = v.major;
  let minor = v.minor;
  let patch = v.patch;
  let prerelease: string[] = [];
  const hasPre = v.prerelease.length > 0;
  const preBase = preid ? [preid, '0'] : ['0'];

  switch (kind) {
    case 'major':
      if (!(minor === 0 && patch === 0 && hasPre)) {
        major += 1; minor = 0; patch = 0;
      }
      prerelease = [];
      break;
    case 'minor':
      if (!(patch === 0 && hasPre)) {
        minor += 1; patch = 0;
      }
      prerelease = [];
      break;
    case 'patch':
      if (!hasPre) patch += 1;
      prerelease = [];
      break;
    case 'premajor':
      if (minor === 0 && patch === 0 && hasPre) prerelease = nextPrerelease(v.prerelease, preid);
      else { major += 1; minor = 0; patch = 0; prerelease = preBase; }
      break;
    case 'preminor':
      if (patch === 0 && hasPre) prerelease = nextPrerelease(v.prerelease, preid);
      else { minor += 1; patch = 0; prerelease = preBase; }
      break;
    case 'prepatch':
      if (hasPre) prerelease = nextPrerelease(v.prerelease, preid);
      else { patch += 1; prerelease = preBase; }
      break;
    case 'prerelease':
      if (hasPre) prerelease = nextPrerelease(v.prerelease, preid);
      else { patch += 1; prerelease = preBase; }
      break;
    default:
      return null;
  }
  return formatSemver({ major, minor, patch, prerelease, build: [], raw: '' });
}

export interface CommitSummary {
  subject: string;
  type: string | null;
  breaking: boolean;
}

/** Parse one conventional-commit subject/body pair into a small summary. */
export function summarizeCommit(subject: string, body = ''): CommitSummary {
  const clean = subject.replace(/\r?\n/g, ' ').trim();
  const m = /^([A-Za-z][A-Za-z0-9-]*)(?:\([^)]*\))?(!)?:\s*(.+)$/.exec(clean);
  const type = m ? m[1]!.toLowerCase() : null;
  const bang = m?.[2] === '!';
  const breaking = bang || /BREAKING[ -]CHANGE\s*:/i.test(body) || /\bbreaking change\b/i.test(clean);
  return { subject: clean, type, breaking };
}

export interface BumpInference {
  kind: BumpKind;
  reason: string;
  inferred: boolean;
}

function shortText(value: string, max: number): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Infer the bump kind from conventional commit summaries (major > minor > patch). */
export function inferBumpKind(commits: readonly CommitSummary[]): BumpInference {
  if (!commits.length) {
    return { kind: 'patch', reason: 'no commit messages since the last release; defaulting to a patch bump', inferred: false };
  }
  const breaking = commits.find((c) => c.breaking);
  if (breaking) {
    return { kind: 'major', reason: `breaking change detected in "${shortText(breaking.subject, 60)}"`, inferred: true };
  }
  const feature = commits.find((c) => c.type === 'feat');
  if (feature) {
    return { kind: 'minor', reason: `feature commit detected: "${shortText(feature.subject, 60)}"`, inferred: true };
  }
  return {
    kind: 'patch',
    reason: `${commits.length} commit${commits.length === 1 ? '' : 's'} without breaking/feature markers; choosing patch`,
    inferred: true,
  };
}

export interface BumpRequest {
  mode: ReleaseMode;
  /** Omitted/`auto` infers from conventional commits (or falls back to patch). */
  kind?: BumpKind | 'auto';
  version?: string;
  prereleaseId?: string;
  dryRun?: boolean;
  force?: boolean;
  changelog?: boolean;
  /** Also update workspace package manifests, not only the root manifest. */
  all?: boolean;
  json?: boolean;
}

export interface ParsedReleaseRequest {
  request: BumpRequest;
  error?: string;
}

const TYPE_WORDS: Record<string, BumpKind> = {
  major: 'major', breaking: 'major', 'breaking-change': 'major',
  minor: 'minor', feature: 'minor', feat: 'minor',
  patch: 'patch', fix: 'patch', bugfix: 'patch',
  premajor: 'premajor', preminor: 'preminor', prepatch: 'prepatch', prerelease: 'prerelease', pre: 'prerelease',
};

function cleanCommandText(text: unknown): string {
  return String(text ?? '')
    .replace(/^\s*(?:@\w+\s*)+/, '')
    .trim()
    .replace(/[.!?。！？]+$/g, '')
    .trim();
}

/** Match `ship it`, `ship now`, `cut a release`, etc. (not discovery questions). */
export function isShipRequest(text: unknown): boolean {
  const s = cleanCommandText(text);
  if (!s || /^how\b/i.test(s) || /[?？]$/.test(s)) return false;
  if (/^(?:please\s+)?ship(?=\s|$)/i.test(s)) {
    if (/^ship(?:\s+(?:it|this|now|the\s+release))?(?:\s+(?:--?\S+|major|minor|patch|pre\w*|to\s+v?\d+\.\d+\.\d+\S*|dry[\s-]?run|all|workspace|changelog|no[\s-]?changelog))*\s*$/i.test(s)) return true;
    return /^ship\s+it\b/i.test(s);
  }
  if (/^(?:please\s+)?(?:cut\s+(?:a\s+)?release|release\s+(?:it|now)|publish\s+it)(?:\s+.*)?$/i.test(s)) return true;
  if (/^(?:请|帮我)?(?:发版|发布新版本|发布吧|上线吧|可以发版了)(?:\s+.*)?$/u.test(s)) return true;
  return false;
}

/** Match `bump the version`, `bump minor`, `bump version to 2.0.0`, etc. */
export function isBumpRequest(text: unknown): boolean {
  const s = cleanCommandText(text);
  if (!s || /^how\b/i.test(s) || /[?？]$/.test(s)) return false;
  if (/^(?:please\s+)?(?:bump|raise|increment|update)\s+(?:the\s+)?(?:version(?:\s+number)?|ver)(?:\s+.*)?$/i.test(s)) return true;
  if (/^(?:please\s+)?bump\s+to\s+\S+(?:\s+.*)?$/i.test(s)) return true;
  if (/^(?:please\s+)?bump\s+(?:major|minor|patch|premajor|preminor|prepatch|prerelease|breaking|feature|fix|to\s+v?\d+\.\d+\.\d+\S*)(?:\s+.*)?$/i.test(s)) return true;
  if (/^(?:please\s+)?bump\s+(?:the\s+)?(?:major|minor|patch|premajor|preminor|prepatch|prerelease|breaking|feature|fix)\s+(?:version|ver|number)(?:\s+.*)?$/i.test(s)) return true;
  if (/^(?:请|帮我)?(?:升级|提升|递增|更新)(?:一下)?(?:版本号|版本)(?:\s+.*)?$/u.test(s)) return true;
  if (/^(?:版本号|版本)(?:升级|提升|递增)(?:\s+.*)?$/u.test(s)) return true;
  return false;
}

function tokensOf(rest: string): string[] {
  return rest.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
}

function unquote(t: string): string {
  return t.replace(/^(['"])([\s\S]*)\1$/, '$2');
}

function parseReleaseArgs(raw: string, mode: ReleaseMode): ParsedReleaseRequest {
  const tokens = tokensOf(raw);
  const request: BumpRequest = { mode };
  if (mode === 'ship') request.changelog = true;
  const errors: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = unquote(tokens[i]!).trim();
    const lower = tok.toLowerCase();
    if (!tok) continue;
    if (tok === '--') continue;
    if (tok.startsWith('-')) {
      const flag = lower.replace(/^--?/, '');
      if (flag === 'dry-run' || flag === 'dryrun' || flag === 'dry') { request.dryRun = true; continue; }
      if (flag === 'force' || flag === 'allow-downgrade') { request.force = true; continue; }
      if (flag === 'all' || flag === 'workspace' || flag === 'workspaces') { request.all = true; continue; }
      if (flag === 'json') { request.json = true; continue; }
      if (flag === 'changelog') { request.changelog = true; continue; }
      if (flag === 'no-changelog') { request.changelog = false; continue; }
      if (flag === 'pre' || flag === 'prerelease-id' || flag === 'preid' || flag === 'id') {
        const value = tokens[i + 1];
        if (!value) { errors.push(`missing value for --${flag}`); continue; }
        request.prereleaseId = unquote(value);
        i += 1;
        continue;
      }
      if (flag === 'to' || flag === 'set-version' || flag === 'release-version') {
        const value = tokens[i + 1];
        if (!value) { errors.push(`missing value for --${flag}`); continue; }
        request.version = unquote(value).replace(/^v/i, '');
        i += 1;
        continue;
      }
      const type = TYPE_WORDS[flag];
      if (type) { request.kind = type; continue; }
      errors.push(`unknown option "${tok}"`);
      continue;
    }
    if (lower === 'dry' && tokens[i + 1]?.toLowerCase() === 'run') { request.dryRun = true; i += 1; continue; }
    if (lower === 'to' || lower === 'as' || lower === 'version-to') {
      const value = tokens[i + 1];
      if (!value) { errors.push('missing version after "to"'); continue; }
      request.version = unquote(value).replace(/^v/i, '');
      i += 1;
      continue;
    }
    if ((lower === 'version' || lower === 'number') && /^v?\d+\.\d+\.\d+\S*$/i.test(tokens[i + 1] || '')) {
      request.version = unquote(tokens[i + 1]!).replace(/^v/i, '');
      i += 1;
      continue;
    }
    if (/^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(tok)) {
      request.version = tok.replace(/^v/i, '');
      continue;
    }
    const type = TYPE_WORDS[lower];
    if (type) { request.kind = type; continue; }
    if (lower === 'version' || lower === 'number' || lower === 'the' || lower === 'a'
      || lower === 'now' || lower === 'please') continue;
    errors.push(`unrecognized argument "${tok}"`);
  }
  if (request.version) {
    const v = parseSemver(request.version);
    if (!v) errors.push(`"${request.version}" is not a valid semantic version (expected MAJOR.MINOR.PATCH[-prerelease][+build])`);
    if (request.kind) errors.push('specify either a bump type (major/minor/patch) or an explicit version, not both');
  }
  if (request.prereleaseId && !PREID_RE.test(request.prereleaseId)) {
    errors.push(`invalid pre-release identifier "${request.prereleaseId}"`);
  }
  return errors.length ? { request, error: errors.join('; ') } : { request };
}

/** Parse a natural-language bump/ship command, or return null if it is not one. */
export function parseReleaseRequest(text: unknown): ParsedReleaseRequest | null {
  const s = cleanCommandText(text);
  if (!s) return null;
  if (isShipRequest(s)) {
    const rest = s
      .replace(/^please\s+/i, '')
      .replace(/^ship(?:\s+(?:it|this|now|the\s+release))?/i, '')
      .replace(/^(?:cut\s+(?:a\s+)?release|release\s+(?:it|now)|publish\s+it)/i, '')
      .replace(/^(?:请|帮我)?(?:发版|发布新版本|发布吧|上线吧|可以发版了)/u, '')
      .trim();
    return parseReleaseArgs(rest, 'ship');
  }
  if (isBumpRequest(s)) {
    let rest = s
      .replace(/^please\s+/i, '')
      .replace(/^(?:bump|raise|increment|update)\s+(?:the\s+)?(?:version(?:\s+number)?|ver)/i, '')
      .replace(/^(?:bump)\s+/i, '')
      .replace(/^(?:请|帮我)?(?:升级|提升|递增|更新)(?:一下)?(?:版本号|版本)/u, '')
      .replace(/^(?:版本号|版本)(?:升级|提升|递增)/u, '')
      .trim();
    rest = rest.replace(/^(major|minor|patch|premajor|preminor|prepatch|prerelease|breaking|feature|fix)\s+(?:version|ver|number)\b/i, '$1');
    return parseReleaseArgs(rest, 'bump');
  }
  return null;
}

/* ------------------------- manifests and version sites -------------------- */

export interface VersionSite {
  /** Offsets of the version string content in the raw file. */
  start: number;
  end: number;
  oldValue: string;
}

export interface ManifestInfo {
  path: string;
  abs: string;
  ecosystem: Ecosystem | 'generic';
  kind: 'manifest' | 'lockfile' | 'version-file';
  role: 'primary' | 'workspace' | 'lockfile' | 'version-file';
  name: string | null;
  version: string;
  format: 'json' | 'toml' | 'xml' | 'gemspec' | 'plain';
  raw: string;
  sites: VersionSite[];
  private?: boolean;
  workspaces?: string[];
}

function safeRead(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function safeJson(file: string): Record<string, any> | null {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data as Record<string, any> : null;
  } catch {
    return null;
  }
}

function toRel(root: string, abs: string): string {
  return relative(root, abs).replace(/\\/g, '/');
}

function indexLines(text: string): { starts: number[]; lines: string[] } {
  const starts: number[] = [0];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '\n') continue;
    let end = i;
    if (end > start && text[end - 1] === '\r') end -= 1;
    lines.push(text.slice(start, end));
    starts.push(i + 1);
    start = i + 1;
  }
  let end = text.length;
  if (end > start && text[end - 1] === '\r') end -= 1;
  lines.push(text.slice(start, end));
  return { starts, lines };
}

function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

/** Brace depth at an offset, ignoring braces inside JSON strings. */
function jsonDepthAt(raw: string, offset: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < offset && i < raw.length; i += 1) {
    const c = raw[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
  }
  return depth;
}

function jsonVersionSiteAt(raw: string, matchStart: number, matchLength: number, value: string): VersionSite | null {
  // `matchLength` covers `"version"`, the colon and the opening quote.
  const end = matchStart + matchLength + value.length;
  if (raw.slice(matchStart + matchLength, end) !== value) return null;
  return { start: matchStart + matchLength, end, oldValue: value };
}

function findJsonVersionSites(raw: string, oldVersion: string, lockfileMinimal = false): VersionSite[] {
  const out: VersionSite[] = [];
  const re = /("version"\s*:\s*")((?:[^"\\]|\\.)*)(")/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    if (m[2] !== oldVersion) continue;
    const topLevel = jsonDepthAt(raw, m.index) === 1;
    if (topLevel) {
      const site = jsonVersionSiteAt(raw, m.index, m[1]!.length, oldVersion);
      if (site) out.push(site);
      break;
    }
    if (!lockfileMinimal) break;
  }
  if (!lockfileMinimal) return out.slice(0, 1);

  // package-lock v2/v3: `packages[""].version` is the second authoritative
  // version. Find the root entry object so a dependency that happens to share
  // the same version string is never touched.
  const rootEntry = /("packages"\s*:\s*\{\s*""\s*:\s*\{)([\s\S]*?)(\n\s*\}|\})/.exec(raw);
  if (rootEntry) {
    const body = rootEntry[2]!;
    const vm = /("version"\s*:\s*")((?:[^"\\]|\\.)*)(")/.exec(body);
    if (vm && vm[2] === oldVersion) {
      const absStart = rootEntry.index + rootEntry[1]!.length + vm.index;
      const site = jsonVersionSiteAt(raw, absStart, vm[1]!.length, oldVersion);
      if (site && !out.some((s) => s.start === site.start)) out.push(site);
    }
  }
  return out;
}

interface TomlHit {
  value: string;
  start: number;
  end: number;
}

/** Find `key = "value"` inside a TOML `[section]` block with absolute offsets. */
function tomlSectionString(raw: string, section: string, key: string): TomlHit | null {
  const lineRe = /\r?\n/g;
  let pos = 0;
  let inSection = false;
  while (pos <= raw.length) {
    lineRe.lastIndex = pos;
    const nl = lineRe.exec(raw);
    const lineEnd = nl ? nl.index : raw.length;
    let textEnd = lineEnd;
    if (textEnd > pos && raw[textEnd - 1] === '\r') textEnd -= 1;
    const line = raw.slice(pos, textEnd);
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      inSection = trimmed === `[${section}]` || trimmed.startsWith(`[${section}.`);
    } else if (inSection && !trimmed.startsWith('#')) {
      const m = new RegExp(`^(\\s*)${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(line);
      if (m) {
        const value = m[2] ?? m[3] ?? '';
        const quoteStart = line.indexOf(m[2] !== undefined ? '"' : "'", m[1]!.length);
        const quote = line[quoteStart]!;
        const contentStart = pos + quoteStart + 1;
        // Find the closing quote (values here never contain escaped quotes in
        // practice; if they do, treat the match as opaque and skip it).
        const contentEnd = pos + line.indexOf(quote, quoteStart + 1);
        if (contentEnd >= contentStart && raw.slice(contentStart, contentEnd) === value) {
          return { value, start: contentStart, end: contentEnd };
        }
      }
    }
    if (!nl) break;
    pos = nl.index + nl[0].length;
  }
  return null;
}

function tomlSectionStringValue(raw: string, section: string, key: string): string | null {
  const hit = tomlSectionString(raw, section, key);
  if (hit) return hit.value;
  const lines = raw.split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) { inSection = trimmed === `[${section}]` || trimmed.startsWith(`[${section}.`); continue; }
    if (!inSection) continue;
    const m = new RegExp(`^${key}\\s*=\\s*(.+)$`).exec(trimmed);
    if (!m) continue;
    const v = m[1]!.replace(/\s+#.*$/, '').trim();
    const q = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(v);
    return q ? (q[1] ?? q[2] ?? null) : v;
  }
  return null;
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${out}$`);
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.jj', 'dist', 'build', 'target', '.next', '.cache', 'vendor', 'coverage', '__pycache__']);

/** Expand simple workspace globs (e.g. `packages/*`) with a bounded directory walk. */
function expandWorkspaceDirs(root: string, patterns: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const matchers = patterns
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((p) => p && p !== '.' && !p.startsWith('!'))
    .map((p) => globToRegExp(p));
  if (!matchers.length) return found;
  let visited = 0;
  const walk = (dir: string, depth: number) => {
    if (visited > 400 || depth > 4) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      visited += 1;
      if (visited > 400) return;
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(dir, name);
      let st;
      try { st = statSync(abs); } catch { continue; }
      if (!st.isDirectory()) continue;
      const rel = toRel(root, abs);
      for (const matcher of matchers) {
        if (!matcher.test(rel)) continue;
        if (!seen.has(rel)) {
          seen.add(rel);
          found.push(abs);
        }
      }
      walk(abs, depth + 1);
    }
  };
  walk(root, 1);
  return found.sort();
}

function npmWorkspacePatterns(pkg: Record<string, any>): string[] {
  const ws = pkg.workspaces;
  if (Array.isArray(ws)) return ws.filter((p): p is string => typeof p === 'string');
  if (ws && typeof ws === 'object' && Array.isArray(ws.packages)) {
    return ws.packages.filter((p: unknown): p is string => typeof p === 'string');
  }
  return [];
}

function isRootPackageFile(file: string, root: string): boolean {
  return resolve(file) === resolve(root, 'package.json');
}

/** Collect version-bearing manifests and lockfiles under `root`. */
export function discoverVersionFiles(root: string): { manifests: ManifestInfo[]; lockfiles: ManifestInfo[]; warnings: string[] } {
  const base = resolve(root);
  const manifests: ManifestInfo[] = [];
  const lockfiles: ManifestInfo[] = [];
  const warnings: string[] = [];

  // Node / JS / TS.
  const pkgPath = join(base, 'package.json');
  const pkg = existsSync(pkgPath) ? safeJson(pkgPath) : null;
  let npmName: string | null = null;
  let npmVersion: string | null = null;
  if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
    const raw = safeRead(pkgPath);
    npmName = typeof pkg.name === 'string' ? pkg.name : null;
    npmVersion = pkg.version.trim();
    const sites = findJsonVersionSites(raw, npmVersion);
    if (sites.length) {
      const patterns = npmWorkspacePatterns(pkg);
      manifests.push({
        path: 'package.json', abs: pkgPath, ecosystem: 'npm', kind: 'manifest', role: 'primary',
        name: npmName, version: npmVersion, format: 'json', raw, sites,
        private: pkg.private === true, workspaces: patterns,
      });
      for (const wsDir of expandWorkspaceDirs(base, patterns)) {
        const memberPath = join(wsDir, 'package.json');
        if (!isRootPackageFile(memberPath, base) && existsSync(memberPath)) {
          const member = safeJson(memberPath);
          if (member && typeof member.version === 'string' && member.version.trim()) {
            const mRaw = safeRead(memberPath);
            const mSites = findJsonVersionSites(mRaw, member.version.trim());
            if (mSites.length) {
              manifests.push({
                path: toRel(base, memberPath), abs: memberPath, ecosystem: 'npm', kind: 'manifest', role: 'workspace',
                name: typeof member.name === 'string' ? member.name : null,
                version: member.version.trim(), format: 'json', raw: mRaw, sites: mSites,
                private: member.private === true,
              });
            }
          }
        }
      }
    } else {
      warnings.push(`package.json has version "${npmVersion}" but no top-level "version" string field could be located`);
    }
    const lockPath = join(base, 'package-lock.json');
    if (existsSync(lockPath)) {
      const lock = safeJson(lockPath);
      const lockRaw = safeRead(lockPath);
      const lockVersion = typeof lock?.version === 'string' ? lock.version.trim() : '';
      const rootEntryVersion = typeof lock?.packages?.['']?.version === 'string' ? lock.packages[''].version.trim() : '';
      const expected = lockVersion || rootEntryVersion;
      if (expected) {
        const sites = findJsonVersionSites(lockRaw, expected, true);
        if (sites.length) {
          lockfiles.push({
            path: 'package-lock.json', abs: lockPath, ecosystem: 'npm', kind: 'lockfile', role: 'lockfile',
            name: npmName ?? null, version: expected, format: 'json', raw: lockRaw, sites,
          });
        }
      }
    }
  } else if (pkg && existsSync(pkgPath)) {
    // A package.json without version is still a project, but cannot be bumped.
  }

  // Rust / Cargo.
  const cargoPath = join(base, 'Cargo.toml');
  if (existsSync(cargoPath)) {
    const raw = safeRead(cargoPath);
    const pkgName = tomlSectionStringValue(raw, 'package', 'name');
    const pkgVer = tomlSectionString(raw, 'package', 'version');
    const wsVer = tomlSectionString(raw, 'workspace.package', 'version');
    if (pkgVer) {
      manifests.push({
        path: 'Cargo.toml', abs: cargoPath, ecosystem: 'crates', kind: 'manifest', role: 'primary',
        name: pkgName, version: pkgVer.value, format: 'toml', raw, sites: [{ start: pkgVer.start, end: pkgVer.end, oldValue: pkgVer.value }],
      });
    } else if (wsVer) {
      manifests.push({
        path: 'Cargo.toml', abs: cargoPath, ecosystem: 'crates', kind: 'manifest', role: 'primary',
        name: pkgName, version: wsVer.value, format: 'toml', raw, sites: [{ start: wsVer.start, end: wsVer.end, oldValue: wsVer.value }],
      });
    }
    if (pkgVer && wsVer && wsVer.value !== pkgVer.value) {
      warnings.push(`Cargo.toml [package] version (${pkgVer.value}) and [workspace.package] version (${wsVer.value}) differ; only the package version is targeted`);
    }
    const lockPath = join(base, 'Cargo.lock');
    if (existsSync(lockPath) && pkgName && pkgVer) {
      const lockRaw = safeRead(lockPath);
      const blocks = lockRaw.split(/(?=^\[\[package\]\])/m);
      let offset = 0;
      const sites: VersionSite[] = [];
      for (const block of blocks) {
        const bStart = lockRaw.indexOf(block, offset);
        offset = bStart < 0 ? offset : bStart + block.length;
        if (!/^\[\[package\]\]/.test(block)) continue;
        const nm = /^\s*name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
        const vm = /^(\s*version\s*=\s*")([^"]*)(")/m.exec(block);
        if (nm === pkgName && vm && vm[2] === pkgVer.value && bStart >= 0) {
          const valueStart = bStart + vm.index + vm[1]!.length;
          sites.push({ start: valueStart, end: valueStart + vm[2]!.length, oldValue: vm[2]! });
          break;
        }
      }
      if (sites.length) {
        lockfiles.push({
          path: 'Cargo.lock', abs: lockPath, ecosystem: 'crates', kind: 'lockfile', role: 'lockfile',
          name: pkgName, version: pkgVer.value, format: 'toml', raw: lockRaw, sites,
        });
      }
    }
  }

  // Python / PyPI.
  const pyprojectPath = join(base, 'pyproject.toml');
  if (existsSync(pyprojectPath)) {
    const raw = safeRead(pyprojectPath);
    const project = tomlSectionString(raw, 'project', 'version');
    const poetry = tomlSectionString(raw, 'tool.poetry', 'version');
    const hit = project ?? poetry;
    if (hit) {
      const name = tomlSectionStringValue(raw, 'project', 'name') ?? tomlSectionStringValue(raw, 'tool.poetry', 'name');
      manifests.push({
        path: 'pyproject.toml', abs: pyprojectPath, ecosystem: 'pypi', kind: 'manifest', role: 'primary',
        name, version: hit.value, format: 'toml', raw, sites: [{ start: hit.start, end: hit.end, oldValue: hit.value }],
      });
    }
  } else {
    const setupCfg = join(base, 'setup.cfg');
    if (existsSync(setupCfg)) {
      const raw = safeRead(setupCfg);
      const hit = tomlSectionString(raw, 'metadata', 'version');
      if (hit) {
        manifests.push({
          path: 'setup.cfg', abs: setupCfg, ecosystem: 'pypi', kind: 'manifest', role: 'primary',
          name: tomlSectionStringValue(raw, 'metadata', 'name'), version: hit.value, format: 'toml', raw,
          sites: [{ start: hit.start, end: hit.end, oldValue: hit.value }],
        });
      }
    } else {
      const setupPy = join(base, 'setup.py');
      if (existsSync(setupPy)) {
        const raw = safeRead(setupPy);
        const m = /(version\s*=\s*["'])([^"']+)(["'])/.exec(raw);
        const nm = /(name\s*=\s*["'])([^"']+)(["'])/.exec(raw);
        if (m && parseSemver(m[2])) {
          const start = m.index + m[1]!.length;
          manifests.push({
            path: 'setup.py', abs: setupPy, ecosystem: 'pypi', kind: 'manifest', role: 'primary',
            name: nm ? nm[2]! : null, version: m[2]!, format: 'plain', raw,
            sites: [{ start, end: start + m[2]!.length, oldValue: m[2]! }],
          });
        }
      }
    }
  }

  // Ruby / RubyGems.
  let gemspecName = '';
  try {
    gemspecName = readdirSync(base).filter((f) => f.endsWith('.gemspec')).sort()[0] || '';
  } catch { /* ignore */ }
  if (gemspecName) {
    const abs = join(base, gemspecName);
    const raw = safeRead(abs);
    const vm = /(\.version\s*=\s*["'])([^"']+)(["'])/.exec(raw);
    const nm = /(\.name\s*=\s*["'])([^"']+)(["'])/.exec(raw);
    if (vm && parseSemver(vm[2])) {
      const start = vm.index + vm[1]!.length;
      manifests.push({
        path: gemspecName, abs, ecosystem: 'rubygems', kind: 'manifest', role: 'primary',
        name: nm ? nm[2]! : null, version: vm[2]!, format: 'gemspec', raw,
        sites: [{ start, end: start + vm[2]!.length, oldValue: vm[2]! }],
      });
    }
  }

  // Maven pom.xml (mask <parent> so the parent version is not mistaken for the project's).
  const pomPath = join(base, 'pom.xml');
  if (existsSync(pomPath)) {
    const raw = safeRead(pomPath);
    const masked = raw.replace(/<parent>[\s\S]*?<\/parent>/g, (s) => ' '.repeat(s.length));
    const vm = /(<version>\s*)([^<\s]+)(\s*<\/version>)/.exec(masked);
    const am = /(<artifactId>\s*)([^<\s]+)(\s*<\/artifactId>)/.exec(masked);
    if (vm && parseSemver(vm[2])) {
      const start = vm.index + vm[1]!.length;
      manifests.push({
        path: 'pom.xml', abs: pomPath, ecosystem: 'maven', kind: 'manifest', role: 'primary',
        name: am ? am[2]! : null, version: vm[2]!, format: 'xml', raw,
        sites: [{ start, end: start + vm[2]!.length, oldValue: vm[2]! }],
      });
    }
  }

  // NuGet .csproj / .fsproj.
  let nugetName = '';
  try {
    nugetName = readdirSync(base).filter((f) => f.endsWith('.csproj') || f.endsWith('.fsproj')).sort()[0] || '';
  } catch { /* ignore */ }
  if (nugetName) {
    const abs = join(base, nugetName);
    const raw = safeRead(abs);
    const vm = /(<Version>\s*)([^<\s]+)(\s*<\/Version>)/.exec(raw);
    const am = /(<PackageId>\s*)([^<\s]+)(\s*<\/PackageId>)/.exec(raw);
    if (vm && parseSemver(vm[2])) {
      const start = vm.index + vm[1]!.length;
      manifests.push({
        path: nugetName, abs, ecosystem: 'nuget', kind: 'manifest', role: 'primary',
        name: am ? am[2]! : null, version: vm[2]!, format: 'xml', raw,
        sites: [{ start, end: start + vm[2]!.length, oldValue: vm[2]! }],
      });
    }
  }

  // Plain VERSION / version.txt files (only when they contain a bare SemVer).
  for (const name of ['VERSION', 'version.txt']) {
    const abs = join(base, name);
    if (!existsSync(abs)) continue;
    const raw = safeRead(abs);
    const trimmedStart = raw.search(/\S/);
    if (trimmedStart < 0) continue;
    const trimmed = raw.slice(trimmedStart).trim();
    const hasV = /^[vV]/.test(trimmed);
    const value = hasV ? trimmed.slice(1) : trimmed;
    if (!parseSemver(value)) continue;
    const contentStart = trimmedStart + (hasV ? 1 : 0);
    manifests.push({
      path: name, abs, ecosystem: 'generic', kind: 'version-file', role: 'version-file',
      name: null, version: value, format: 'plain', raw,
      sites: [{ start: contentStart, end: contentStart + value.length, oldValue: value }],
    });
  }

  return { manifests, lockfiles, warnings };
}

export type { PublishTarget };

/* --------------------------- git context & notes -------------------------- */

export interface GitContext {
  vcs: VcsStatus;
  available: boolean;
  lastTag: string | null;
  commits: CommitSummary[];
  dirty: boolean | null;
  changed: number | null;
}

function runGit(root: string, args: readonly string[]): { ok: boolean; out: string } {
  try {
    const res = spawnSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      maxBuffer: 512 * 1024,
    });
    if (res.error) return { ok: false, out: '' };
    return { ok: res.status === 0, out: String(res.stdout || '') };
  } catch {
    return { ok: false, out: '' };
  }
}

/** Read recent commit subjects and the last reachable tag without mutating anything. */
export function readGitContext(root: string, vcs: VcsStatus = detectVcs(root)): GitContext {
  if (vcs.kind !== 'git' || !vcs.root) {
    return { vcs, available: false, lastTag: null, commits: [], dirty: vcs.dirty, changed: vcs.changed };
  }
  const base = vcs.root;
  const desc = runGit(base, ['describe', '--tags', '--abbrev=0']);
  const lastTag = desc.ok ? desc.out.trim() || null : null;
  const args = ['log', '--format=%s%x1f%b%x1e'];
  if (lastTag) args.push(`${lastTag}..HEAD`);
  else args.push('-n', '50', 'HEAD');
  const log = runGit(base, args);
  const commits: CommitSummary[] = [];
  if (log.ok) {
    for (const record of log.out.split('\x1e')) {
      const trimmed = record.trim();
      if (!trimmed) continue;
      const sep = trimmed.indexOf('\x1f');
      const subject = sep >= 0 ? trimmed.slice(0, sep) : trimmed;
      const body = sep >= 0 ? trimmed.slice(sep + 1) : '';
      // Ignore merge commits: they add noise to inferred bumps and changelogs.
      if (/^Merge\b/.test(subject.trim())) continue;
      commits.push(summarizeCommit(subject, body));
    }
  }
  return {
    vcs, available: true, lastTag, commits,
    dirty: vcs.dirty, changed: vcs.changed,
  };
}

export function tagExists(root: string, tag: string, vcs: VcsStatus = detectVcs(root)): boolean {
  if (vcs.kind !== 'git' || !vcs.root) return false;
  return runGit(vcs.root, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]).ok;
}

export interface ReleaseFileChange {
  path: string;
  ecosystem: Ecosystem | 'generic';
  role: ManifestInfo['role'];
  kind: ManifestInfo['kind'];
  name: string | null;
  oldVersion: string;
  newVersion: string;
  lines: number[];
}

export interface ChangelogInfo {
  path: string;
  existed: boolean;
  created: boolean;
  title: string | null;
  sections: string[];
  content: string;
  lines: string[];
}

function releaseDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function cleanReleaseSubject(commit: CommitSummary): string {
  const subject = commit.subject.trim();
  const m = /^([A-Za-z][A-Za-z0-9-]*)(?:\(([^)]*)\))?!?:\s*(.+)$/.exec(subject);
  if (!m) return subject;
  return m[2] ? `${m[3]!.trim()} (${m[2]})` : m[3]!.trim();
}

/** Build Keep-a-Changelog-style sections from conventional commits. */
export function buildReleaseSections(commits: readonly CommitSummary[], version: string): string[] {
  const groups: Array<{ title: string; items: string[] }> = [
    { title: 'Breaking Changes', items: [] },
    { title: 'Added', items: [] },
    { title: 'Fixed', items: [] },
    { title: 'Changed', items: [] },
  ];
  const seen = new Set<string>();
  for (const commit of commits) {
    const item = cleanReleaseSubject(commit);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    if (commit.breaking) groups[0]!.items.push(item);
    else if (commit.type === 'feat') groups[1]!.items.push(item);
    else if (commit.type === 'fix') groups[2]!.items.push(item);
    else if (commit.type === 'chore' || commit.type === 'docs' || commit.type === 'test' || commit.type === 'style' || commit.type === 'ci') continue;
    else groups[3]!.items.push(item);
  }
  const lines: string[] = [];
  for (const group of groups) {
    if (!group.items.length) continue;
    lines.push(`### ${group.title}`, '');
    for (const item of group.items.slice(0, 20)) lines.push(`- ${item}`);
    lines.push('');
  }
  if (!lines.length) lines.push('### Changed', '', `- Release ${version}`, '');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function linesForChangelog(sections: readonly string[]): string[] {
  return sections.flatMap((line) => line.split(/\r?\n/));
}

/** Prepare the new CHANGELOG section (inserted into an existing file or created). */
export function prepareChangelog(
  root: string,
  nextVersion: string,
  commits: readonly CommitSummary[],
  now = new Date(),
): { info: ChangelogInfo; op: Op; lines: string[]; anchorIndex: number | null } {
  const names = ['CHANGELOG.md', 'CHANGELOG', 'CHANGES.md', 'HISTORY.md'];
  const existing = names.map((n) => join(root, n)).find((p) => existsSync(p));
  const date = releaseDate(now);
  const sections = buildReleaseSections(commits, nextVersion);
  const heading = `## [${nextVersion}] - ${date}`;
  const sectionLines = linesForChangelog([heading, '', ...sections]);

  if (!existing) {
    const content = `# Changelog\n\n${sectionLines.join('\n')}\n`;
    const info: ChangelogInfo = {
      path: 'CHANGELOG.md', existed: false, created: true, title: '# Changelog',
      sections, content, lines: content.split(/\r?\n/),
    };
    return { info, op: { kind: 'add', path: 'CHANGELOG.md', content }, lines: sectionLines, anchorIndex: null };
  }

  const rel = toRel(root, existing);
  const raw = safeRead(existing);
  const { lines } = indexLines(raw);
  if (!lines.length || (lines.length === 1 && lines[0] === '')) {
    const content = `# Changelog\n\n${sectionLines.join('\n')}\n`;
    const info: ChangelogInfo = {
      path: rel, existed: true, created: false, title: '# Changelog',
      sections, content, lines: content.split(/\r?\n/),
    };
    return { info, op: { kind: 'write', path: rel, content }, lines: sectionLines, anchorIndex: null };
  }

  let anchor = lines.findIndex((line) => /^#\s+\S/.test(line));
  if (anchor < 0) anchor = 0;
  const anchorLine = lines[anchor]!;
  const added: string[] = ['', ...sectionLines, ''];
  // Collapse the trailing blank only when the next existing line already gives
  // the separator; avoid growing blank space on every release.
  if (added[added.length - 1] === '' && lines[anchor + 1] === '') added.pop();
  const changes = [
    { type: 'del' as const, text: anchorLine },
    { type: 'add' as const, text: anchorLine },
    ...added.map((text) => ({ type: 'add' as const, text })),
  ];
  const op: UpdateOp = {
    kind: 'update', path: rel,
    hunks: [{ changes, header: null, startOld: anchor + 1, startNew: anchor + 1 }],
  };
  const preparedLines = [...lines.slice(0, anchor + 1), ...added, ...lines.slice(anchor + 1)];
  const trailing = /\r?\n$/.test(raw) ? '\n' : '';
  const info: ChangelogInfo = {
    path: rel, existed: true, created: false,
    title: anchorLine, sections, content: `${preparedLines.join('\n')}${trailing}`, lines: preparedLines,
  };
  return { info, op, lines: sectionLines, anchorIndex: anchor };
}

/* ------------------------------ plan building ----------------------------- */

export interface ReleasePlan {
  ok: boolean;
  mode: ReleaseMode;
  root: string;
  dryRun: boolean;
  currentVersion: string | null;
  nextVersion: string | null;
  bumpKind: BumpKind | null;
  bumpReason: string;
  inferred: boolean;
  files: ReleaseFileChange[];
  ops: Op[];
  warnings: string[];
  errors: string[];
  changelog: ChangelogInfo | null;
  tag: string | null;
  commitMessage: string | null;
  testCommand: { command: string; source: string } | null;
  publishCommands: string[];
  targets: PublishTarget[];
  vcs: VcsStatus | null;
  git: GitContext | null;
  reply: string;
  locale: ReplyLocale;
}

interface RawLineEdit {
  line: number;
  startInLine: number;
  endInLine: number;
  newText: string;
}

function rawLineEdits(raw: string, sites: readonly VersionSite[], newVersion: string): RawLineEdit[] {
  const { starts } = indexLines(raw);
  const out: RawLineEdit[] = [];
  for (const site of sites) {
    const line = lineOfOffset(starts, site.start);
    const lineStart = starts[line]!;
    const startInLine = site.start - lineStart;
    const endInLine = site.end - lineStart;
    if (startInLine < 0 || endInLine < startInLine) continue;
    out.push({ line, startInLine, endInLine, newText: newVersion });
  }
  return out;
}

function opForSiteEdits(relPath: string, raw: string, sites: readonly VersionSite[], newVersion: string): { op: UpdateOp | null; lines: number[] } {
  const edits = rawLineEdits(raw, sites, newVersion);
  const { lines } = indexLines(raw);
  const byLine = new Map<number, RawLineEdit[]>();
  for (const e of edits) {
    const arr = byLine.get(e.line) ?? [];
    arr.push(e);
    byLine.set(e.line, arr);
  }
  const lineNumbers = [...byLine.keys()].sort((a, b) => a - b);
  if (!lineNumbers.length) return { op: null, lines: [] };
  const editedSet = new Set(lineNumbers);
  const hunks: Hunk[] = [];
  for (const lineNo of lineNumbers) {
    const oldLine = lines[lineNo];
    if (oldLine === undefined) continue;
    const parts = byLine.get(lineNo)!.slice().sort((a, b) => b.startInLine - a.startInLine);
    let newLine = oldLine;
    for (const part of parts) {
      newLine = newLine.slice(0, part.startInLine) + part.newText + newLine.slice(part.endInLine);
    }
    if (newLine === oldLine) continue;
    // Include untouched neighboring lines as context so duplicate `"version"`
    // lines (lockfiles) are uniquely anchored.
    const prevIdx = lineNo - 1;
    const nextIdx = lineNo + 1;
    const prev = prevIdx >= 0 && !editedSet.has(prevIdx) ? lines[prevIdx]! : null;
    const next = nextIdx < lines.length && !editedSet.has(nextIdx) ? lines[nextIdx]! : null;
    const changes: Hunk['changes'] = [];
    if (prev !== null && prev.trim() !== '') changes.push({ type: 'ctx', text: prev });
    changes.push({ type: 'del', text: oldLine });
    changes.push({ type: 'add', text: newLine });
    if (next !== null && next.trim() !== '') changes.push({ type: 'ctx', text: next });
    const firstOld = prev !== null && prev.trim() !== '' ? prevIdx + 1 : lineNo + 1;
    hunks.push({ changes, header: null, startOld: firstOld, startNew: firstOld });
  }
  if (!hunks.length) return { op: null, lines: [] };
  return { op: { kind: 'update', path: relPath, hunks }, lines: lineNumbers };
}

function normalizeExplicitVersion(raw: string): string | null {
  const v = parseSemver(raw);
  return v ? formatSemver(v) : null;
}

/**
 * Plan a version bump or a release preparation. Pure with respect to the
 * repository (only reads files and bounded git metadata).
 */
export function planRelease(root: string, request: BumpRequest, opts: Opts = {}): ReleasePlan {
  const base = resolve(root || process.cwd());
  const locale = replyLocale(opts, opts.userText);
  const mode = request.mode;
  const dryRun = request.dryRun === true;
  const warnings: string[] = [];
  const errors: string[] = [];
  const files: ReleaseFileChange[] = [];
  const ops: Op[] = [];
  let changelog: ChangelogInfo | null = null;
  let currentVersion: string | null = null;
  let nextVersion: string | null = null;
  let bumpKind: BumpKind | null = null;
  let bumpReason = '';
  let inferred = false;
  let testCommand: { command: string; source: string } | null = null;
  let publishCommands: string[] = [];
  let targets: PublishTarget[] = [];
  let vcs: VcsStatus | null = null;
  let git: GitContext | null = null;

  const discovered = discoverVersionFiles(base);
  warnings.push(...discovered.warnings);
  const primaryCandidates = discovered.manifests.filter((m) => m.role === 'primary' || m.role === 'version-file');
  if (!primaryCandidates.length) {
    errors.push(`no versioned package manifest found under ${base} (checked package.json, Cargo.toml, pyproject.toml, *.gemspec, pom.xml, *.csproj, VERSION)`);
  }

  const primary = primaryCandidates[0] ?? null;
  if (primary) {
    currentVersion = primary.version;
    if (!parseSemver(currentVersion)) {
      errors.push(`${primary.path} declares version "${currentVersion}", which is not a semantic version (MAJOR.MINOR.PATCH); refusing to guess a bump`);
    }
  }

  // Infer bump kind only when required, so explicit bump requests do not pay
  // for git history or get surprised by commit messages.
  const wantsInference = !request.version && (!request.kind || request.kind === 'auto');
  const wantsChangelog = request.changelog === true || (mode === 'ship' && request.changelog !== false);
  const probeRoot = base;
  const probeVcs = detectVcs(probeRoot);
  vcs = probeVcs;
  if (probeVcs.kind === 'git' && (wantsInference || wantsChangelog)) {
    git = readGitContext(probeRoot, probeVcs);
  }

  if (primary && parseSemver(currentVersion || '') && !errors.length) {
    const currentSem = parseSemver(currentVersion!)!;
    if (request.version) {
      const normalized = normalizeExplicitVersion(request.version);
      if (!normalized) {
        errors.push(`"${request.version}" is not a valid semantic version`);
      } else {
        nextVersion = normalized;
        const cmp = compareSemver(normalized, currentSem);
        if (cmp === 0) errors.push(`version is already ${currentVersion}; nothing to bump`);
        else if (cmp < 0 && !request.force) errors.push(`refusing to downgrade from ${currentVersion} to ${normalized}; pass --force to allow a downgrade`);
        bumpKind = null;
        bumpReason = `explicit target version ${normalized}`;
      }
    } else {
      let kind: BumpKind;
      if (request.kind && request.kind !== 'auto') {
        kind = request.kind;
        bumpReason = `requested ${kind} bump`;
      } else {
        const info = inferBumpKind(git?.commits ?? []);
        kind = info.kind;
        bumpReason = info.reason;
        inferred = info.inferred;
        if (git && request.kind === 'auto' && git.commits.length) {
          const tagNote = git.lastTag ? `since tag ${git.lastTag}` : 'from recent commit history (no reachable tag)';
          bumpReason += ` (${tagNote})`;
        }
      }
      bumpKind = kind;
      nextVersion = bumpSemver(currentVersion!, kind, request.prereleaseId);
      if (!nextVersion) errors.push(`could not bump ${currentVersion} using ${kind}${request.prereleaseId ? ` with pre-release id ${request.prereleaseId}` : ''}`);
      else if (compareSemver(nextVersion, currentSem) <= 0) errors.push(`computed version ${nextVersion} is not newer than ${currentVersion}`);
    }
  }

  if (!errors.length && primary && nextVersion) {
    const oldRoot = primary.version;
    const newRoot = nextVersion;
    const seenFiles = new Set<string>();
    const addFileEdit = (manifest: ManifestInfo, targetVersion: string, sites: readonly VersionSite[], role: ManifestInfo['role']) => {
      if (seenFiles.has(manifest.path)) return;
      const key = `${manifest.path}::${manifest.kind}`;
      if (seenFiles.has(key)) return;
      const built = opForSiteEdits(manifest.path, manifest.raw, sites, targetVersion);
      if (!built.op) return;
      seenFiles.add(key);
      seenFiles.add(manifest.path);
      ops.push(built.op);
      files.push({
        path: manifest.path, ecosystem: manifest.ecosystem, role, kind: manifest.kind,
        name: manifest.name, oldVersion: manifest.version, newVersion: targetVersion,
        lines: built.lines.map((n) => n + 1),
      });
    };

    // The primary manifest, plus any other root manifest sharing its version
    // (lockstep polyglot projects), are updated together.
    for (const manifest of discovered.manifests) {
      if (manifest.role === 'workspace') continue;
      if (manifest.version === oldRoot) addFileEdit(manifest, newRoot, manifest.sites, manifest.role);
      else if (manifest !== primary) {
        warnings.push(`${manifest.path} is at ${manifest.version}, not ${oldRoot}; left unchanged`);
      }
    }

    // Workspace members: lockstep members (same version as root) follow the
    // release automatically; --all bumps independent members by the same kind.
    for (const manifest of discovered.manifests) {
      if (manifest.role !== 'workspace') continue;
      if (manifest.version === oldRoot) {
        addFileEdit(manifest, newRoot, manifest.sites, 'workspace');
        continue;
      }
      if (request.all) {
        if (!parseSemver(manifest.version)) {
          warnings.push(`workspace ${manifest.path} has non-semver version "${manifest.version}"; left unchanged`);
          continue;
        }
        let target: string | null;
        if (request.version) target = newRoot;
        else target = bumpKind ? bumpSemver(manifest.version, bumpKind, request.prereleaseId) : null;
        if (!target) { warnings.push(`workspace ${manifest.path} could not be bumped; left unchanged`); continue; }
        addFileEdit(manifest, target, manifest.sites, 'workspace');
      } else {
        warnings.push(`workspace ${manifest.path} is independently versioned at ${manifest.version}; left unchanged (use --all to bump it)`);
      }
    }

    // Lockfiles follow the manifests when their recorded version matches the
    // previous release; a mismatched lockfile is reported, not rewritten.
    for (const lock of discovered.lockfiles) {
      if (lock.version !== oldRoot) {
        warnings.push(`${lock.path} records version ${lock.version}, which differs from ${primary.path} (${oldRoot}); left unchanged`);
        continue;
      }
      const sites = lock.sites.filter((s) => s.oldValue === oldRoot);
      if (!sites.length) continue;
      addFileEdit(lock, newRoot, sites, 'lockfile');
    }

    // Publishing targets and release commands.
    targets = detectPublishTargets(base);
    publishCommands = [...new Set(targets.map((t) => t.publish))];
    if (mode === 'ship') {
      for (const target of targets) {
        for (const note of target.notes) warnings.push(`${target.label}: ${note}`);
      }
    }
    const test = detectTestCommand(base, opts);
    testCommand = test ? { command: test.command, source: test.source } : null;

    // Release metadata.
    const tag = `v${newRoot}`;
    const packageLabel = primary.name ? `${primary.name}@${newRoot}` : tag;
    const commitMessage = `chore(release): ${packageLabel}`;
    const alreadyTagged = tagExists(base, tag, probeVcs);
    if (alreadyTagged) warnings.push(`tag ${tag} already exists in git; choose a different version before shipping`);
    if (probeVcs.kind === 'git' && probeVcs.dirty) {
      warnings.push(`working tree has ${probeVcs.changed ?? 'uncommitted'} change${probeVcs.changed === 1 ? '' : 's'}; commit or stash unrelated work before tagging`);
    }
    if (probeVcs.kind === 'jj') warnings.push('this workspace uses jj; the tag/push commands below use git syntax');
    if (probeVcs.kind === 'none') warnings.push('no git/jj repository detected; commit, tag and push steps will need a VCS first');

    // Changelog preparation (ship always; bump only when explicitly asked).
    const wantChangelog = request.changelog === true || (mode === 'ship' && request.changelog !== false);
    if (wantChangelog) {
      const prep = prepareChangelog(base, newRoot, git?.commits ?? []);
      changelog = prep.info;
      ops.push(prep.op);
    }

    return finalizePlan({
      ok: true, mode, root: base, dryRun, currentVersion: oldRoot, nextVersion: newRoot,
      bumpKind, bumpReason, inferred, files, ops, warnings, errors, changelog,
      tag, commitMessage, testCommand, publishCommands, targets, vcs: probeVcs, git, locale,
    });
  }

  return finalizePlan({
    ok: false, mode, root: base, dryRun, currentVersion, nextVersion,
    bumpKind, bumpReason, inferred, files, ops, warnings, errors, changelog,
    tag: nextVersion ? `v${nextVersion}` : null, commitMessage: null,
    testCommand, publishCommands, targets, vcs, git, locale,
  });
}

/** Plan a version bump (`bump the version`). */
export function planBump(root: string, request: BumpRequest | Omit<BumpRequest, 'mode'>, opts: Opts = {}): ReleasePlan {
  return planRelease(root, { ...request, mode: 'bump' }, opts);
}

/** Plan a full release preparation (`ship it`). */
export function planShip(root: string, request: BumpRequest | Omit<BumpRequest, 'mode'>, opts: Opts = {}): ReleasePlan {
  return planRelease(root, { ...request, mode: 'ship', changelog: request.changelog ?? true }, opts);
}

function finalizePlan(plan: Omit<ReleasePlan, 'reply'>): ReleasePlan {
  const full = { ...plan, reply: '' };
  full.reply = formatReleasePlan(full);
  return full;
}

/** Render the human-friendly release plan and remaining manual commands. */
export function formatReleasePlan(plan: ReleasePlan): string {
  const zh = plan.locale === 'zhcn';
  const lines: string[] = [];
  if (!plan.ok) {
    const reason = plan.errors.join('; ') || (zh ? '无法计算新版本' : 'could not compute a new version');
    if (zh) lines.push(`无法${plan.mode === 'ship' ? '准备发布' : '升级版本'}：${reason}`);
    else lines.push(`Could not ${plan.mode === 'ship' ? 'prepare the release' : 'bump the version'}: ${reason}`);
    if (plan.warnings.length) {
      lines.push('', zh ? '注意：' : 'Notes:');
      for (const w of plan.warnings) lines.push(`- ${w}`);
    }
    return lines.join('\n');
  }

  const verb = plan.mode === 'ship' ? (zh ? '发布准备' : 'Release prepared') : (zh ? '版本升级' : 'Version bumped');
  lines.push(`${verb}: ${plan.currentVersion} → ${plan.nextVersion}${plan.bumpKind ? ` (${plan.bumpKind})` : ''}`);
  if (plan.bumpReason) lines.push(zh ? `原因：${plan.bumpReason}` : `Reason: ${plan.bumpReason}`);
  if (plan.files.length) {
    lines.push('', zh ? '更新的文件：' : 'Updated files:');
    for (const f of plan.files) {
      const role = f.role === 'lockfile' ? (zh ? '锁文件' : 'lockfile')
        : f.role === 'workspace' ? (zh ? '工作区' : 'workspace')
          : f.kind === 'version-file' ? (zh ? '版本文件' : 'version file') : (zh ? '清单' : 'manifest');
      lines.push(`- ${f.path}${f.name ? ` (${f.name})` : ''}: ${f.oldVersion} → ${f.newVersion} [${role}]`);
    }
  }
  if (plan.changelog) {
    lines.push('', plan.changelog.created
      ? (zh ? `创建 ${plan.changelog.path}，新增 ${plan.nextVersion} 条目。` : `Created ${plan.changelog.path} with the ${plan.nextVersion} section.`)
      : (zh ? `更新 ${plan.changelog.path}，新增 ${plan.nextVersion} 条目。` : `Updated ${plan.changelog.path} with the ${plan.nextVersion} section.`));
  }

  if (plan.mode === 'ship') {
    lines.push('', zh ? '发布步骤（尚未执行提交、标签、推送或发布）：' : 'Release steps (I have not committed, tagged, pushed or published):');
    const test = plan.testCommand ? plan.testCommand.command : null;
    lines.push(`1. ${zh ? '检查并运行测试' : 'Review the diff and run tests'}: ${test ? `\`${test}\`` : (zh ? '未检测到测试命令' : 'no test command detected')}`);
    lines.push(`2. ${zh ? '提交版本准备文件' : 'Commit the release files'}: \`git add -A && git commit -m "${plan.commitMessage || `chore(release): ${plan.nextVersion}`}"\``);
    lines.push(`3. ${zh ? '打标签' : 'Tag the release'}: \`git tag -a ${plan.tag} -m "${plan.tag}"\``);
    lines.push(`4. ${zh ? '推送提交与标签' : 'Push the commit and tag'}: \`git push && git push origin ${plan.tag}\``);
    if (plan.publishCommands.length) {
      lines.push(`5. ${zh ? '发布软件包（需要凭据）' : 'Publish (requires your credentials)'}: ${plan.publishCommands.map((c) => `\`${c}\``).join(' or ')}`);
    } else {
      lines.push(`5. ${zh ? '发布' : 'Publish'}: ${zh ? '未检测到发布目标；按项目实际流程发布。' : 'no publish target detected; publish with your project process.'}`);
    }
    lines.push('', zh
      ? '推送/发布需要认证；可先用 `how do I authenticate?` 查看凭据配置。发布命令需要你在终端或 CI 中执行。'
      : 'Push/publish require authentication — ask `how do I authenticate?` for credential setup. Run those commands in your own terminal or CI.');
  } else {
    lines.push('', zh
      ? '未提交、未打标签、未发布。准备好后可以说 `ship it` 或手动提交并打标签。'
      : 'Nothing was committed, tagged or published. When you are ready, run `ship it` or commit/tag manually.');
  }

  if (plan.warnings.length) {
    lines.push('', zh ? '注意：' : 'Notes:');
    for (const w of plan.warnings) lines.push(`- ${w}`);
  }
  if (plan.dryRun) {
    lines.push('', zh ? '（dry-run：未写入任何文件）' : '(dry run: no files were written)');
  }
  return lines.join('\n');
}
