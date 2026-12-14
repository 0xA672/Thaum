// Deterministic review of a parsed patch. This is the "symbolic-review" second
// model: it never invents anything, it only states facts about the ops that are
// about to be sent to the harness. Useful as a pre-flight step in an agent loop,
// and as a CLI (`thaum review`) before applying a patch for real.

import { hunkOld, hunkNew } from './diff-parser.js';
import { detectProfile, scanSyntax } from './lang-profile.js';
import type { Op, Opts } from './types.js';

/** One finding. `path` is null for a patch-wide remark. */
export interface ReviewIssue {
  level: 'error' | 'warn' | 'info';
  code: string;
  path: string | null;
  message: string;
  line?: number;
}

export interface ReviewReport {
  ok: boolean;
  issues: ReviewIssue[];
  counts: Record<string, number>;
}

const OVERSIZED_OLD_CHARS = 8000;
const OVERSIZED_OLD_LINES = 120;
const MANY_FILES = 10;

const squash = (s: unknown): string => String(s ?? '').replace(/\s+/g, '');

/**
 * @returns {{ok: boolean, issues: Array<{level:string, code:string, path:?string, message:string, line:?number}>, counts: object}}
 */
export function reviewOps(ops: readonly Op[], opts: Opts = {}): ReviewReport {
  const issues: ReviewIssue[] = [];
  const add = (level: ReviewIssue['level'], code: string, path: string | null | undefined, message: string, line?: number) =>
    issues.push({ level, code, path: path ?? null, message, ...(line ? { line } : {}) });

  const files = new Set<string>();
  let hunks = 0;

  for (const op of ops || []) {
    const path = op.kind === 'move' ? op.to : op.path;
    if (path) files.add(path);

    if (op.kind === 'add' || op.kind === 'write') {
      const content = String(op.content ?? '');
      if (content.includes('\r')) add('warn', 'crlf', path, 'added content contains CRLF line endings');
      if (content && !content.endsWith('\n') && opts.eofNewline !== false) {
        add('warn', 'no-eof-newline', path, 'file content does not end with a newline');
      }
      if (!content.trim()) add('warn', 'empty-file', path, `${op.kind} operation writes an empty file`);
    }

    if (op.kind === 'update') {
      if (op.modeChange) {
        add('warn', 'mode-change', path,
          `file mode changes ${op.modeChange.old || '?'} -> ${op.modeChange.new || '?'}; most edit tools cannot express this`);
      }
      const seen: Array<{ start: number; end: number }> = [];
      for (const h of op.hunks || []) {
        hunks += 1;
        const old = hunkOld(h);
        const nw = hunkNew(h);

        if (!old) {
          add('error', 'no-context', path,
            'hunk has no context or removed lines; edit(oldString) cannot express it (needs the patch tool or a bash fallback)');
        } else if (old.length > OVERSIZED_OLD_CHARS || old.split('\n').length > OVERSIZED_OLD_LINES) {
          add('error', 'oversized-old', path,
            `oldString is ${old.length} chars / ${old.split('\n').length} lines; trim it to the changed region or the edit will be rejected`);
        }

        if (old && nw && old !== nw && squash(old) === squash(nw)) {
          add('warn', 'whitespace-only', path, 'hunk only changes whitespace');
        }

        // A context-free replace whose added lines unbalance brackets or leave a
        // string open is almost always a truncated paste, not a real edit. The
        // scanner skips strings and comments, so regex literals, template
        // literals, Rust lifetimes and Python docstrings no longer trip it.
        const adds = h.changes.filter((c) => c.type === 'add').map((c) => c.text);
        const dels = h.changes.filter((c) => c.type === 'del').map((c) => c.text);
        const ctxs = h.changes.filter((c) => c.type === 'ctx');
        if (!ctxs.length && adds.length && dels.length) {
          const profile = detectProfile(path, [...dels, ...adds].join('\n'), opts);
          if (profile) {
            const before = scanSyntax(dels.join('\n'), profile);
            const after = scanSyntax(adds.join('\n'), profile);
            for (const [open, close] of profile.brackets) {
              const delta = (after.counts[open] || 0) - (before.counts[open] || 0);
              if (delta !== 0) {
                add('warn', 'unbalanced-brackets', path,
                  `added lines change ${open}${close} balance by ${delta > 0 ? '+' : ''}${delta}; the paste may be truncated`);
              }
            }
            if (after.unterminated.length) {
              const u = after.unterminated[0];
              add('warn', 'unbalanced-quotes', path,
                `added lines leave a ${u.open} string open (added line ${u.at}); the paste may be truncated`);
            }
          }
        }
        if (old.includes('\r') || nw.includes('\r')) {
          add('warn', 'crlf', path, 'hunk contains CR bytes');
        }
        if (!h.header && old) {
          add('info', 'no-hunk-header', path, 'hunk has no @@ header; line numbers are unknown');
        }

        const start = h.startOld;
        if (start != null) {
          const oldCount = h.changes.filter((c) => c.type !== 'add').length;
          const clash = seen.find((r) => start < r.end && r.start < start + Math.max(1, oldCount));
          if (clash) {
            add('error', 'overlap', path,
              `hunks overlap at old line ${start}; two edits touch the same region and may conflict`);
          }
          seen.push({ start, end: start + Math.max(1, oldCount) });
        }
      }
    }

    if (op.kind === 'delete') {
      add('info', 'delete', path, 'whole-file delete; the contents cannot be recovered from the diff');
    }
  }

  if (files.size > MANY_FILES) {
    add('info', 'many-files', null, `${files.size} files in one patch; a single patch call may be preferable to many edits`);
  }

  const errors = issues.filter((i) => i.level === 'error').length;
  return {
    ok: errors === 0,
    issues,
    counts: { files: files.size, ops: (ops || []).length, hunks, errors, warnings: issues.filter((i) => i.level === 'warn').length },
  };
}

/** Render a review report as terse text a harness (or a human) can read. */
export function reviewText(report: ReviewReport | null | undefined): string {
  if (!report || !report.issues?.length) {
    return `review: clean (${report?.counts?.ops ?? 0} op(s), ${report?.counts?.hunks ?? 0} hunk(s))`;
  }
  const lines = [`review: ${report.ok ? 'ok with warnings' : 'problems found'} (${report.counts.errors} error(s), ${report.counts.warnings} warning(s))`];
  for (const i of report.issues) {
    const where = i.path ? `${i.path}: ` : '';
    lines.push(`  [${i.level}] ${i.code}: ${where}${i.message}`);
  }
  return lines.join('\n');
}
