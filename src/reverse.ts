// Reverse a parsed patch. Add <-> delete, move swap, and every hunk has its
// added/removed lines and its line ranges swapped. Deletes and whole-file writes
// cannot be reversed from the diff alone (the old bytes are not in it), so those
// are reported instead of guessed.

import type { ChangeType, Hunk, Op } from './types.js';

export function reverseHunks(hunks: readonly Hunk[]): Hunk[] {
  return (hunks || []).map((h) => ({
    ...h,
    changes: (h.changes || []).map((c) => ({
      type: (c.type === 'add' ? 'del' : c.type === 'del' ? 'add' : 'ctx') as ChangeType,
      text: c.text,
    })),
    startOld: h.startNew ?? null,
    startNew: h.startOld ?? null,
  }));
}

/**
 * @returns {{ops: Array, warnings: string[]}}
 */
export function reverseOps(ops: readonly Op[]): { ops: Op[]; warnings: string[] } {
  const out: Op[] = [];
  const warnings: string[] = [];
  for (const op of ops || []) {
    if (op.kind === 'add') {
      out.push({ kind: 'delete', path: op.path });
    } else if (op.kind === 'delete') {
      if (op.content != null) {
        out.push({ kind: 'add', path: op.path, content: op.content });
      } else {
        warnings.push(`cannot reverse the delete of ${op.path}: the file contents are not in the diff`);
      }
    } else if (op.kind === 'move') {
      out.push({ kind: 'move', from: op.to, to: op.from || op.path || '' });
    } else if (op.kind === 'write') {
      if (op.previous != null) out.push({ kind: 'write', path: op.path, content: op.previous });
      else warnings.push(`cannot reverse the whole-file write to ${op.path}: previous contents are unknown`);
    } else if (op.kind === 'update') {
      out.push({ ...op, hunks: reverseHunks(op.hunks) });
    }
  }
  // Reverse order of application too: undo the last change first.
  return { ops: out.reverse(), warnings };
}
