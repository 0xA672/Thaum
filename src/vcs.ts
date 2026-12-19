// Version-control detection for repository-aware replies.
//
// A project may be managed by Git or by Jujutsu (jj), and a colocated checkout
// can carry both markers. The engine must not assume Git: `git status` in a
// jj-only repository is wrong, and a status reply that names the wrong VCS is
// worse than no reply. Detection walks up from the configured root, prefers a
// `.jj` marker when both exist, and reads what it can without requiring either
// CLI to be installed.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';

export type VcsKind = 'git' | 'jj' | 'none';

export interface VcsStatus {
  kind: VcsKind;
  /** Absolute repository root, or null when no marker was found. */
  root: string | null;
  /** Root relative to the probe directory, for stable user-facing text. */
  displayRoot: string;
  /** Current branch (git) or bookmark (jj), when known. */
  branch: string | null;
  /** jj change id, when `jj` is installed and answers. */
  changeId: string | null;
  dirty: boolean | null;
  changed: number | null;
  /** One deterministic human sentence describing the repository state. */
  summary: string;
}

interface Marker { dir: string; kind: 'git' | 'jj'; marker: string; }
interface GitHead { branch: string | null; detached: boolean; }
interface GitState extends GitHead { dirty: boolean | null; changed: number | null; }

function findMarker(start: string): Marker | null {
  let dir = resolve(start);
  for (;;) {
    // `.jj` wins in a colocated checkout: jj is the active manager when present.
    if (existsSync(join(dir, '.jj'))) return { dir, kind: 'jj', marker: '.jj' };
    if (existsSync(join(dir, '.git'))) return { dir, kind: 'git', marker: '.git' };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function gitDir(markerDir: string): string | null {
  const dot = join(markerDir, '.git');
  try {
    const st = statSync(dot);
    if (st.isDirectory()) return dot;
    const raw = readFileSync(dot, 'utf8');
    const m = /^gitdir:\s*(.+)$/im.exec(raw);
    if (!m) return null;
    return resolve(markerDir, m[1]!.trim());
  } catch {
    return null;
  }
}

function gitHead(markerDir: string): GitHead {
  const dir = gitDir(markerDir);
  if (!dir) return { branch: null, detached: false };
  try {
    const head = readFileSync(join(dir, 'HEAD'), 'utf8').trim();
    if (!head) return { branch: null, detached: false };
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (m) return { branch: m[1]!, detached: false };
    // A detached HEAD contains an object id, not a branch name. SHA-1 ids
    // are 40 hex characters; SHA-256 ids are 64.
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(head)) {
      return { branch: null, detached: true };
    }
    return { branch: null, detached: false };
  } catch {
    return { branch: null, detached: false };
  }
}

function gitHeadFromStatus(value: string): GitHead | null {
  const headLine = value.trim();
  if (headLine.startsWith('HEAD (no branch)')) {
    return { branch: null, detached: true };
  }
  const initial = /^No commits yet on (.+)$/.exec(headLine);
  if (initial) return { branch: initial[1]!, detached: false };
  if (!headLine || headLine.startsWith('HEAD ')) return null;
  // The upstream separator is `...`; branch names cannot contain `..`, so
  // dots inside a branch name are preserved.
  const branch = headLine.split('...')[0]!.trim().split(/\s+/)[0];
  return branch ? { branch, detached: false } : null;
}

function run(cmd: string, args: string[], cwd: string): { status: number | null; stdout: string; error?: string } {
  try {
    const res = spawnSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      maxBuffer: 512 * 1024,
    });
    if (res.error) return { status: null, stdout: '', error: res.error.message };
    // stderr is not an error by itself: git and jj can warn there while
    // still exiting successfully.
    return { status: res.status, stdout: String(res.stdout || '') };
  } catch (err) {
    return { status: null, stdout: '', error: (err as Error).message };
  }
}

function gitStatus(root: string, markerDir: string): GitState {
  const fromHead = gitHead(markerDir);
  const res = run('git', ['-C', root, 'status', '--porcelain=v1', '--branch'], root);
  if (res.status !== 0 || res.error) {
    return { ...fromHead, dirty: null, changed: null };
  }
  const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
  let head = fromHead;
  const header = lines[0];
  if (header?.startsWith('## ')) {
    head = gitHeadFromStatus(header.slice(3)) ?? head;
  }
  const changed = lines.filter((l) => !l.startsWith('## ')).length;
  return { ...head, dirty: changed > 0, changed };
}

function jjStatus(root: string): { branch: string | null; changeId: string | null; dirty: boolean | null; changed: number | null } {
  const st = run('jj', ['--no-pager', '--color=never', 'status'], root);
  if (st.status !== 0 || st.error) {
    return { branch: null, changeId: null, dirty: null, changed: null };
  }
  const lines = st.stdout.split(/\r?\n/);
  let changed = 0;
  let inChanges = false;
  for (const line of lines) {
    if (/^Working copy changes:\s*$/i.test(line)) { inChanges = true; continue; }
    if (/^Working copy parent:/i.test(line) || /^Parent commit:/i.test(line)) { inChanges = false; continue; }
    if (inChanges && /^\s*[A-Z?]\s+\S/.test(line)) changed += 1;
  }
  const log = run('jj', [
    '--no-pager', '--color=never', 'log', '-r', '@', '--no-graph',
    '-T', 'change_id.short() ++ " " ++ bookmarks',
  ], root);
  let changeId: string | null = null;
  let branch: string | null = null;
  if (log.status === 0 && !log.error) {
    const out = log.stdout.trim();
    if (out) {
      const [id, ...rest] = out.split(/\s+/);
      if (id) changeId = id;
      if (rest.length) branch = rest.join(' ');
    }
  }
  return { branch, changeId, dirty: changed > 0, changed };
}

function displayRootFor(start: string, root: string | null): string {
  if (!root) return '.';
  const rel = relative(resolve(start), root);
  if (!rel || rel === '') return '.';
  if (!rel.startsWith('..')) return rel.replace(/\\/g, '/');
  return root.replace(/\\/g, '/');
}

/** Detect Git or jj state under `probeRoot` (default: process.cwd()). */
export function detectVcs(probeRoot: string = process.cwd()): VcsStatus {
  const start = resolve(probeRoot || process.cwd());
  const marker = findMarker(start);
  if (!marker) {
    return {
      kind: 'none',
      root: null,
      displayRoot: '.',
      branch: null,
      changeId: null,
      dirty: null,
      changed: null,
      summary: 'no git or jj repository found',
    };
  }
  const displayRoot = displayRootFor(start, marker.dir);
  if (marker.kind === 'git') {
    const state = gitStatus(marker.dir, marker.dir);
    const head = state.detached
      ? 'detached HEAD'
      : state.branch ? `branch ${state.branch}` : 'branch unavailable';
    const work = state.changed === null
      ? 'status unavailable (git not runnable)'
      : state.changed === 0 ? 'working tree clean' : `${state.changed} changed path${state.changed === 1 ? '' : 's'}`;
    return {
      kind: 'git',
      root: marker.dir,
      displayRoot,
      branch: state.branch,
      changeId: null,
      dirty: state.dirty,
      changed: state.changed,
      summary: `git repository at ${displayRoot} · ${head} · ${work}`,
    };
  }
  const state = jjStatus(marker.dir);
  const bits: string[] = [`jj repository at ${displayRoot}`];
  if (state.changeId) bits.push(`change ${state.changeId}`);
  if (state.branch) bits.push(`bookmark ${state.branch}`);
  if (state.changed === null) bits.push('working copy status unavailable (jj not runnable)');
  else if (state.changed === 0) bits.push('working copy clean');
  else bits.push(`${state.changed} working-copy change${state.changed === 1 ? '' : 's'}`);
  return {
    kind: 'jj',
    root: marker.dir,
    displayRoot,
    branch: state.branch,
    changeId: state.changeId,
    dirty: state.dirty,
    changed: state.changed,
    summary: bits.join(' · '),
  };
}

/** One-line reply text for repository/status intents. */
export function describeVcs(status: VcsStatus = detectVcs()): string {
  return `Repository: ${status.summary}.`;
}