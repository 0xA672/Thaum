// Deterministic working-tree change summaries.
//
// "What changed?" is a common question that does not need a connectionist
// model: Git (or jj) already knows the answer. This module reads only local VCS
// metadata and produces a compact, evidence-backed summary of modified, added,
// deleted, renamed and untracked paths with line counts where available. It
// never stages, commits, stashes or writes anything.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { detectVcs, type VcsStatus } from './vcs.js';
import { replyLocale } from './i18n.js';
import type { Opts } from './types.js';

export interface ChangedPath {
  path: string;
  /** Porcelain status letters (first = staged/index, second = worktree). */
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  added: number | null;
  deleted: number | null;
}

export interface WorkingChanges {
  vcs: VcsStatus;
  kind: 'git' | 'jj' | 'none';
  branch: string | null;
  clean: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  additions: number;
  deletions: number;
  files: ChangedPath[];
  truncated: boolean;
  notes: string[];
}

function cleanCommandText(input: unknown): string {
  return String(input ?? '')
    .replace(/^\s*(?:@\w+\s*)+/, '')
    .trim()
    .replace(/[?.!。！？\s]+$/g, '')
    .trim();
}

/** Match "what changed?", "show uncommitted changes", "diff summary", etc. */
export function isChangesQuestion(input: unknown): boolean {
  const s = cleanCommandText(input);
  if (!s || s.includes('\n')) return false;
  if (/^(?:what|which)\b.*\b(?:change(?:d|s)?|diff|modif(?:y|ied))\b/i.test(s)
    && !/\b(?:function|symbol|method|class|variable|constant|file\s+format|version)\b/i.test(s)) return true;
  if (/^(?:show|list|summari[sz]e|give me|display)\s+(?:me\s+)?(?:the\s+)?(?:working[\s-]tree|uncommitted|staged|unstaged|current|my|local)?\s*(?:changes?|diff|diffs|status)\b/i.test(s)) return true;
  if (/^(?:git|hg)\s+diff\s+summary$/i.test(s) || /^diff\s+summary$/i.test(s)) return true;
  if (/working[\s-]tree\s+(?:changes?|status|diff|summary)/i.test(s)) return true;
  if (/(?:改了什么|改了哪些|有什么改动|有什么变更|有哪些变更|工作区(?:有)?(?:什么)?(?:改动|变更|变化)|未提交(?:的)?(?:改动|变更)|查看(?:一下)?(?:改动|变更)|变更摘要)/u.test(s)) return true;
  return false;
}

function run(cmd: string, args: readonly string[], cwd: string): { ok: boolean; status: number | null; stdout: string; stderr: string } {
  try {
    const res = spawnSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      maxBuffer: 512 * 1024,
    });
    return {
      ok: !res.error && res.status === 0,
      status: res.status ?? null,
      stdout: String(res.stdout || ''),
      stderr: String(res.stderr || ''),
    };
  } catch (err) {
    return { ok: false, status: null, stdout: '', stderr: (err as Error).message };
  }
}

function parsePorcelain(text: string): ChangedPath[] {
  const out: ChangedPath[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const xy = line.slice(0, 2);
    let path = line.slice(3).trim();
    // `git status --porcelain` quotes paths with unusual characters.
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1).replace(/\\"/g, '"');
    // Rename/copy lines are "old -> new"; report the new path and keep the
    // status pair, so the summary names the file a user will look for.
    const arrow = path.indexOf(' -> ');
    if (arrow >= 0) path = path.slice(arrow + 4).trim();
    if (!path) continue;
    const untracked = xy === '??';
    const unmerged = xy.includes('U') || xy === 'AA' || xy === 'DD';
    out.push({
      path,
      status: untracked ? 'untracked' : unmerged ? 'conflict' : xy,
      staged: !untracked && !unmerged && xy[0] !== ' ' && xy[0] !== '?',
      unstaged: !untracked && !unmerged && xy[1] !== ' ' && xy[1] !== '?',
      untracked,
      added: null,
      deleted: null,
    });
  }
  return out;
}

function parseNumstat(text: string): Map<string, { added: number | null; deleted: number | null }> {
  const map = new Map<string, { added: number | null; deleted: number | null }>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    let path = parts.slice(2).join('\t').trim();
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    // Renames in --numstat can appear as "old => new" or brace syntax; keep the
    // displayed path from porcelain when possible and fall back to this text.
    const dest = path.includes('=>') ? path.slice(path.lastIndexOf('=>') + 2).trim() : path;
    const clean = dest.replace(/\s*}\s*$/, '');
    const added = /^\d+$/.test(parts[0]!) ? Number(parts[0]) : null;
    const deleted = /^\d+$/.test(parts[1]!) ? Number(parts[1]) : null;
    map.set(dest, { added, deleted });
    if (clean !== dest) map.set(clean, { added, deleted });
  }
  return map;
}

function gitChanges(root: string, vcs: VcsStatus): WorkingChanges {
  const base = vcs.root || resolve(root);
  const statusRes = run('git', ['-C', base, 'status', '--porcelain=v1'], base);
  const notes: string[] = [];
  if (!statusRes.ok) {
    return {
      vcs, kind: 'git', branch: vcs.branch, clean: false, staged: 0, unstaged: 0, untracked: 0,
      additions: 0, deletions: 0, files: [], truncated: false,
      notes: [`git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.status}`}`],
    };
  }
  const files = parsePorcelain(statusRes.stdout);
  let numstat = run('git', ['-C', base, 'diff', 'HEAD', '--numstat'], base);
  if (!numstat.ok) {
    // Unborn branch (no commits yet): show staged + unstaged separately.
    const staged = run('git', ['-C', base, 'diff', '--cached', '--numstat'], base);
    const unstaged = run('git', ['-C', base, 'diff', '--numstat'], base);
    const merged = new Map<string, { added: number | null; deleted: number | null }>();
    for (const part of [staged, unstaged]) {
      if (!part.ok) continue;
      for (const [p, v] of parseNumstat(part.stdout)) {
        const prev = merged.get(p);
        merged.set(p, {
          added: (prev?.added ?? 0) + (v.added ?? 0),
          deleted: (prev?.deleted ?? 0) + (v.deleted ?? 0),
        });
      }
    }
    numstat = { ok: true, status: 0, stdout: [...merged].map(([p, v]) => `${v.added}\t${v.deleted}\t${p}`).join('\n'), stderr: '' };
  }
  const stats = numstat.ok ? parseNumstat(numstat.stdout) : new Map<string, { added: number | null; deleted: number | null }>();
  if (!numstat.ok) notes.push('line counts unavailable (git diff --numstat failed)');

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    const s = stats.get(file.path);
    if (s) { file.added = s.added; file.deleted = s.deleted; }
    if (file.staged) staged += 1;
    if (file.unstaged) unstaged += 1;
    if (file.untracked) untracked += 1;
    additions += file.added ?? 0;
    deletions += file.deleted ?? 0;
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const max = 40;
  const truncated = files.length > max;
  return {
    vcs, kind: 'git', branch: vcs.branch,
    clean: files.length === 0,
    staged, unstaged, untracked, additions, deletions,
    files: truncated ? files.slice(0, max) : files,
    truncated, notes,
  };
}

function jjChanges(root: string, vcs: VcsStatus): WorkingChanges {
  const base = vcs.root || resolve(root);
  const diff = run('jj', ['--no-pager', '--color=never', 'diff'], base);
  const status = run('jj', ['--no-pager', '--color=never', 'status'], base);
  const files: ChangedPath[] = [];
  let additions = 0;
  let deletions = 0;
  if (status.ok) {
    let inChanges = false;
    for (const line of status.stdout.split(/\r?\n/)) {
      if (/^Working copy changes:\s*$/i.test(line)) { inChanges = true; continue; }
      if (/^(?:Working copy parent|Parent commit):/i.test(line)) { inChanges = false; continue; }
      if (!inChanges) continue;
      const m = /^\s*([AMDR?])\s+(.+)$/.exec(line);
      if (!m) continue;
      const code = m[1]!;
      files.push({
        path: m[2]!.trim(), status: code === '?' ? 'untracked' : code,
        staged: false, unstaged: true, untracked: code === '?', added: null, deleted: null,
      });
    }
  }
  if (diff.ok) {
    // Count changed lines in the summary; jj does not give per-file numstat in
    // a stable format across versions, so per-file counts stay unknown.
    for (const line of diff.stdout.split(/\r?\n/)) {
      if (/^(?:\+\+\+|---)/.test(line)) continue;
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    vcs, kind: 'jj', branch: vcs.branch,
    clean: files.length === 0,
    staged: 0, unstaged: files.filter((f) => !f.untracked).length, untracked: files.filter((f) => f.untracked).length,
    additions, deletions, files, truncated: false,
    notes: diff.ok || status.ok ? [] : ['jj diff/status failed'],
  };
}

/** Read a deterministic snapshot of the working tree without mutating it. */
export function collectWorkingChanges(root: string): WorkingChanges {
  const base = resolve(root);
  const vcs = detectVcs(base);
  if (vcs.kind === 'git') return gitChanges(base, vcs);
  if (vcs.kind === 'jj') return jjChanges(base, vcs);
  return {
    vcs, kind: 'none', branch: null, clean: true, staged: 0, unstaged: 0, untracked: 0,
    additions: 0, deletions: 0, files: [], truncated: false,
    notes: ['no git or jj repository found'],
  };
}

function statusLabel(file: ChangedPath, zh: boolean): string {
  if (file.untracked) return zh ? '未跟踪' : 'untracked';
  if (file.status === 'conflict') return zh ? '冲突' : 'conflict';
  if (/A/.test(file.status)) return zh ? '新增' : 'added';
  if (/D/.test(file.status)) return zh ? '删除' : 'deleted';
  if (/R/.test(file.status)) return zh ? '重命名' : 'renamed';
  if (/M/.test(file.status)) return zh ? '修改' : 'modified';
  return file.staged && !file.unstaged ? (zh ? '已暂存' : 'staged') : (zh ? '已变更' : 'changed');
}

/** Natural-language, evidence-backed summary of working-tree changes. */
export function describeWorkingChanges(root: string, opts: Opts = {}, userText?: unknown): string {
  const zh = replyLocale(opts, userText) === 'zhcn';
  const snapshot = collectWorkingChanges(root);
  if (snapshot.kind === 'none') {
    return zh
      ? `在 ${resolve(root)} 下没有检测到 git 或 jj 仓库，因此无法给出工作区变更摘要。`
      : `No git or jj repository was found under ${resolve(root)}, so there is no working-tree change summary to report.`;
  }
  if (snapshot.clean) {
    const branch = snapshot.branch ? ` (${zh ? '分支' : 'branch'} ${snapshot.branch})` : '';
    const base = zh
      ? `工作区干净${branch}：没有已暂存、未暂存或未跟踪的改动。`
      : `Working tree is clean${branch}: no staged, unstaged or untracked changes.`;
    const note = snapshot.notes.length ? ` ${snapshot.notes.join('; ')}.` : '';
    return base + note;
  }
  const lines: string[] = [];
  const branch = snapshot.branch ? ` (${zh ? '分支' : 'branch'} ${snapshot.branch})` : '';
  const counts = zh
    ? `${snapshot.files.length + (snapshot.truncated ? 0 : 0)} 个路径有改动${snapshot.truncated ? '（仅显示前 40 个）' : ''}：已暂存 ${snapshot.staged}，未暂存 ${snapshot.unstaged}，未跟踪 ${snapshot.untracked}；共 +${snapshot.additions} / -${snapshot.deletions} 行。`
    : `${snapshot.files.length + (snapshot.truncated ? 0 : 0)} changed path${snapshot.files.length === 1 && !snapshot.truncated ? '' : 's'}${snapshot.truncated ? ' (showing first 40)' : ''}${branch}: ${snapshot.staged} staged, ${snapshot.unstaged} unstaged, ${snapshot.untracked} untracked; +${snapshot.additions} / -${snapshot.deletions} lines.`;
  lines.push(counts);
  for (const file of snapshot.files) {
    const label = statusLabel(file, zh);
    const stat = file.added !== null || file.deleted !== null
      ? ` (+${file.added ?? 0} -${file.deleted ?? 0})`
      : '';
    lines.push(`- ${file.path}${stat} [${label}]`);
  }
  if (snapshot.truncated) lines.push(zh ? `… 还有更多改动未列出。` : '… more changes were omitted.');
  for (const note of snapshot.notes) lines.push(`Note: ${note}.`);
  lines.push(zh
    ? '提示：这只是只读摘要；我不会自动暂存、提交或改写文件。'
    : 'This is a read-only summary; nothing was staged, committed or modified.');
  return lines.join('\n');
}

/** JSON-friendly view for callers/tests. */
export function workingChangesJson(root: string): Record<string, unknown> {
  const snapshot = collectWorkingChanges(root);
  return {
    kind: snapshot.kind,
    branch: snapshot.branch,
    clean: snapshot.clean,
    staged: snapshot.staged,
    unstaged: snapshot.unstaged,
    untracked: snapshot.untracked,
    additions: snapshot.additions,
    deletions: snapshot.deletions,
    files: snapshot.files,
    truncated: snapshot.truncated,
    notes: snapshot.notes,
  };
}
