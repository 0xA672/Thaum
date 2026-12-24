// Deterministic review of the current working-tree diff.
//
// "review my changes" should not spend a connectionist model's tokens on facts
// the repository already contains: this module reads git/jj metadata, parses
// the diff, runs the deterministic patch reviewer, checks for API impact and
// collects optional optimization suggestions. It is strictly read-only.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseAny } from './diff-parser.js';
import { applyOpsToText } from './anchors.js';
import { reverseOps } from './reverse.js';
import { normalizeText } from './normalize.js';
import { reviewOps, type ReviewReport } from './review.js';
import { analyzeOptimizations, optimizeMeta } from './optimize.js';
import { analyzeApiImpact, apiChangesNeedingAttention, describeApiImpact } from './api-impact.js';
import { collectWorkingChanges } from './changes.js';
import { replyLocale } from './i18n.js';
import type { Opts } from './types.js';

export interface WorkingChangeReview {
  ok: boolean;
  kind: 'git' | 'jj' | 'none';
  clean: boolean;
  branch: string | null;
  files: number;
  ops: number;
  diffBytes: number;
  untracked: string[];
  review: ReviewReport;
  reviewText: string;
  optimizations: Array<Record<string, unknown>>;
  apiImpact: {
    changes: Array<Record<string, unknown>>;
    callSiteCount: number;
    summary: string | null;
  } | null;
  warnings: string[];
  notes: string[];
  text: string;
}

function cleanText(input: unknown): string {
  return String(input ?? '').trim().replace(/[?.!。！？\s]+$/g, '');
}

/** Match "review my changes", "check working-tree diff", etc. (not "review <file>"). */
export function isReviewChangesQuestion(input: unknown): boolean {
  const s = cleanText(input);
  if (!s || s.includes('\n')) return false;
  if (/^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+)?(?:code[\s-]?)?(?:review|check)\s+(?:my|the|these|current|uncommitted|staged|working(?:[\s-]?tree)?)(?:\s+(?:working[\s-]?tree|changes?|diff|patch|work|code))*$/i.test(s)) return true;
  if (/^(?:review|check)\s+(?:my\s+|the\s+|current\s+|uncommitted\s+|staged\s+)?(?:changes?|diff|patch|work(?:ing[\s-]?tree)?)$/i.test(s)) return true;
  if (/(?:审查|检查|评审|review)\s*(?:一下)?\s*(?:我的|当前|工作区|未提交)?\s*(?:改动|变更|差异|补丁|代码)/u.test(s)) return true;
  return false;
}

function run(cmd: string, args: readonly string[], cwd: string): { ok: boolean; status: number | null; stdout: string; stderr: string } {
  try {
    const res = spawnSync(cmd, args, {
      cwd, encoding: 'utf8', timeout: 3000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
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

/** Collect and review the current working-tree diff without mutating anything. */
export function reviewWorkingChanges(root: string, opts: Opts = {}, userText?: unknown): WorkingChangeReview {
  const base = resolve(root || process.cwd());
  const zh = replyLocale(opts, userText) === 'zhcn';
  const snapshot = collectWorkingChanges(base);
  const untracked = snapshot.files.filter((f) => f.untracked).map((f) => f.path);
  const notes: string[] = [];

  if (snapshot.kind === 'none') {
    const text = zh
      ? `在 ${base} 下没有检测到 git 或 jj 仓库，无法审查工作区改动。`
      : `No git or jj repository was found under ${base}, so there is no working-tree diff to review.`;
    return {
      ok: false, kind: 'none', clean: true, branch: null, files: 0, ops: 0, diffBytes: 0,
      untracked: [], review: reviewOps([], opts), reviewText: '', optimizations: [], apiImpact: null,
      warnings: snapshot.notes.length ? [...snapshot.notes] : [], notes, text,
    };
  }

  const gitRoot = snapshot.vcs.root || base;
  let diff = '';
  if (snapshot.kind === 'git') {
    const head = run('git', ['-C', gitRoot, 'diff', 'HEAD', '--unified=3', '--no-color'], gitRoot);
    if (head.ok) {
      diff = head.stdout;
    } else {
      const cached = run('git', ['-C', gitRoot, 'diff', '--cached', '--unified=3', '--no-color'], gitRoot);
      const unstaged = run('git', ['-C', gitRoot, 'diff', '--unified=3', '--no-color'], gitRoot);
      diff = [cached.ok ? cached.stdout : '', unstaged.ok ? unstaged.stdout : ''].filter(Boolean).join('\n');
      if (cached.ok || unstaged.ok) notes.push('git diff HEAD was unavailable (unborn branch or no HEAD); reviewed staged and unstaged diffs separately');
      else notes.push(`git diff failed: ${(head.stderr || '').trim() || `exit ${head.status}`}`);
    }
  } else {
    const full = run('jj', ['--no-pager', '--color=never', 'diff', '--git'], gitRoot);
    if (full.ok) {
      diff = full.stdout;
    } else {
      const plain = run('jj', ['--no-pager', '--color=never', 'diff'], gitRoot);
      if (plain.ok) {
        diff = plain.stdout;
        notes.push('jj diff --git was unavailable; reviewed plain jj diff output');
      } else {
        notes.push(`jj diff failed: ${(plain.stderr || '').trim() || `exit ${plain.status}`}`);
      }
    }
  }

  const parsed = diff.trim() ? parseAny(normalizeText(diff, opts), opts) : null;
  const ops = parsed?.ops ?? [];
  const warnings = [...new Set([
    ...snapshot.notes.filter((n) => !/no git or jj/.test(n)),
    ...(parsed?.warnings ?? []),
  ])];
  const review = reviewOps(ops, opts);
  const optimization = analyzeOptimizations(ops, opts);
  if (optimization.warnings.length) warnings.push(...optimization.warnings);

  let apiImpact: WorkingChangeReview['apiImpact'] = null;
  if (ops.some((o) => o.kind === 'update' || o.kind === 'write' || o.kind === 'delete')) {
    try {
      const preEditTexts: Record<string, string> = {};
      for (const op of ops) {
        if (op.kind !== 'update' || !op.path) continue;
        try {
          const postText = readFileSync(join(base, op.path), 'utf8');
          const rev = reverseOps([op]);
          if (!rev.ops.length) continue;
          const oldApplied = applyOpsToText(postText, rev.ops, { ...opts, root: base });
          if (oldApplied.ok) preEditTexts[op.path] = oldApplied.text;
        } catch {
          // Unreadable/moved files simply skip pre-edit reconstruction.
        }
      }
      const report = analyzeApiImpact(ops, { ...opts, root: base, preEditTexts });
      const attention = apiChangesNeedingAttention(report);
      if (attention.length) {
        apiImpact = {
          changes: attention.map((c) => ({
            kind: c.kind, symbol: c.symbol, newSymbol: c.newSymbol ?? null, file: c.file,
            line: c.line, details: c.details, breaking: c.breaking,
            callSites: c.callSites.map((s) => ({ file: s.file, line: s.line, column: s.column })),
          })),
          callSiteCount: report.callSiteCount,
          summary: describeApiImpact(report) || null,
        };
      }
    } catch (err) {
      warnings.push(`API impact check failed: ${(err as Error).message}`);
    }
  }

  const lines: string[] = [];
  const branch = snapshot.branch ? ` (${zh ? '分支' : 'branch'} ${snapshot.branch})` : '';
  const fileCount = snapshot.files.length;
  if (!ops.length && !fileCount) {
    lines.push(zh
      ? `工作区干净${branch}：没有已暂存、未暂存或未跟踪的改动，也没有可审查的 diff。`
      : `Working tree is clean${branch}: no staged, unstaged or untracked changes to review.`);
    lines.push(zh ? '未修改任何文件，也未调用模型。' : 'Nothing was modified; no model was called.');
    return {
      ok: true, kind: snapshot.kind, clean: true, branch: snapshot.branch, files: 0, ops: 0, diffBytes: diff.length,
      untracked: [], review, reviewText: '', optimizations: [], apiImpact: null, warnings, notes, text: lines.join('\n'),
    };
  }

  const reviewState = !review.ok
    ? (zh ? '发现问题' : 'problems found')
    : review.counts.warnings > 0 ? (zh ? '有警告' : 'ok with warnings') : (zh ? '干净' : 'clean');
  lines.push(zh
    ? `工作区审查（只读）${branch}：${fileCount} 个路径有改动，解析出 ${ops.length} 个操作；审阅结果：${reviewState}（${review.counts.errors} 个错误，${review.counts.warnings} 个警告）${untracked.length ? `；另有 ${untracked.length} 个未跟踪文件不在 diff 中` : ''}。`
    : `Working-tree review (read-only)${branch}: ${fileCount} changed path${fileCount === 1 ? '' : 's'}, ${ops.length} parsed operation${ops.length === 1 ? '' : 's'} from the diff; review: ${reviewState} (${review.counts.errors} error${review.counts.errors === 1 ? '' : 's'}, ${review.counts.warnings} warning${review.counts.warnings === 1 ? '' : 's'})${untracked.length ? `; ${untracked.length} untracked file(s) are not in the diff` : ''}.`);
  if (review.issues.length) {
    lines.push('');
    lines.push(zh ? '审阅问题：' : 'Review findings:');
    for (const issue of review.issues.slice(0, 12)) {
      const where = issue.path ? `${issue.path}${issue.line ? `:${issue.line}` : ''}: ` : '';
      lines.push(`- [${issue.level}] ${issue.code}: ${where}${issue.message}`);
    }
    if (review.issues.length > 12) lines.push(zh ? `- …还有 ${review.issues.length - 12} 条问题。` : `- …and ${review.issues.length - 12} more finding(s).`);
  }
  lines.push('');
  if (apiImpact) {
    lines.push(zh ? 'API 影响：' : 'API impact:');
    for (const c of apiImpact.changes.slice(0, 6)) {
      const arrow = c.newSymbol ? ` → \`${String(c.newSymbol)}\`` : '';
      lines.push(`- ${String(c.kind)} \`${String(c.symbol)}\`${arrow} in \`${String(c.file)}:${String(c.line)}\` — ${Array.isArray(c.details) ? c.details.join('; ') : String(c.details)} (${apiImpact.callSiteCount} call site(s))`);
    }
    if (apiImpact.changes.length > 6) lines.push(`- …and ${apiImpact.changes.length - 6} more API change(s).`);
    if (apiImpact.summary) lines.push(`  ${apiImpact.summary}`);
  } else {
    lines.push(zh ? 'API 影响：未发现带现有调用点的导出 API 签名变化。' : 'API impact: no exported API signature changes with existing call sites were detected.');
  }
  lines.push('');
  if (optimization.findings.length) {
    lines.push(zh ? `可选优化建议（未自动应用，${optimization.findings.length} 条）：` : `Optional optimization suggestions (not applied, ${optimization.findings.length}):`);
    for (const f of optimization.findings.slice(0, 6)) {
      lines.push(`- ${f.file}${f.line ? `:${f.line}` : ''}: ${f.title} — ${f.reason}`);
      lines.push(`  before: ${f.before}`);
      lines.push(`  after:  ${f.after}`);
    }
    if (optimization.findings.length > 6) lines.push(zh ? `- …还有 ${optimization.findings.length - 6} 条建议。` : `- …and ${optimization.findings.length - 6} more suggestion(s).`);
  } else {
    lines.push(zh ? '可选优化建议：无。' : 'Optional optimization suggestions: none.');
  }
  if (untracked.length) {
    lines.push('');
    lines.push(zh
      ? `未跟踪文件（未包含在 diff 审查中）：${untracked.slice(0, 12).map((p) => `\`${p}\``).join(', ')}${untracked.length > 12 ? `，还有 ${untracked.length - 12} 个` : ''}。`
      : `Untracked file(s) (not included in the diff review): ${untracked.slice(0, 12).map((p) => `\`${p}\``).join(', ')}${untracked.length > 12 ? `, +${untracked.length - 12} more` : ''}.`);
  }
  if (notes.length) {
    lines.push('');
    lines.push(zh ? '说明：' : 'Notes:');
    for (const n of notes) lines.push(`- ${n}`);
  }
  lines.push('');
  lines.push(zh
    ? '这只是只读的确定性审查：没有暂存、提交、修改文件，也没有调用模型。'
    : 'This was a read-only deterministic review: nothing was staged, committed, modified, and no model was called.');

  return {
    ok: review.ok,
    kind: snapshot.kind,
    clean: false,
    branch: snapshot.branch,
    files: fileCount,
    ops: ops.length,
    diffBytes: diff.length,
    untracked,
    review,
    reviewText: review.issues.length ? lines.slice(2, 2 + Math.min(12, review.issues.length) + 1).join('\n') : '',
    optimizations: optimizeMeta(optimization.findings),
    apiImpact,
    warnings,
    notes,
    text: lines.join('\n'),
  };
}

/** JSON-friendly wrapper for CLI/HTTP callers. */
export function reviewWorkingChangesJson(root: string, opts: Opts = {}, userText?: unknown): WorkingChangeReview {
  return reviewWorkingChanges(root, opts, userText);
}
