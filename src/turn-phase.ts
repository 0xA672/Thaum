// Explicit turn-phase machine for the agentic loop.
//
// The loop is a deterministic state machine over the message history: a turn is
// the answer to a question, a verification read-back, a repair read-back, the
// settling of emitted calls, a plain-text reply, an intent command, content
// resolution, or a fresh plan. Historically those phases were implicit booleans
// in src/respond.ts and were joined across turns only by tool-call id prefixes
// written inline at each producer/consumer. This module names both:
//
//   * CallIdPrefix — every phase-bearing call id prefix in one table, matched
//     longest-first so `sym_repair_read_*` is a repair READ, not a repair edit;
//   * turnPhaseOf  — the phase precedence as a pure, testable function.
//
// The decision bodies still live in respond.ts; this only makes the vocabulary
// and the transition order explicit so a typo or a renamed prefix fails a test
// instead of silently disabling a phase.

export const CallIdPrefix = {
  /** Preflight read before the first edit (default read prefix). */
  preflightRead: 'sym_read',
  /** Read-back for the verify pass. */
  verifyRead: 'sym_verify_read',
  /** Corrective edit after a failed verify. */
  verifyFix: 'sym_fix',
  /** Read requested after a rejected edit. */
  repairRead: 'sym_repair_read',
  /** Rebuilt edit after a repair read. */
  repairEdit: 'sym_repair',
  /** Reverse plan from a chat undo command (historical double underscore). */
  undo: 'sym_undo_',
  /** The opencode-style `question` tool call. */
  ask: 'sym_ask',
  /** Synthetic id for a text question when no ask tool exists. */
  askText: 'sym_ask_text',
} as const;

export type CallIdKind = keyof typeof CallIdPrefix | 'ordinary';

// Longest prefix first: `sym_repair_read_*` must not fall into repairEdit.
const ID_MATCH: ReadonlyArray<readonly [CallIdKind, string]> = [
  ['askText', 'sym_ask_text_'],
  ['repairRead', 'sym_repair_read_'],
  ['verifyRead', 'sym_verify_read_'],
  ['repairEdit', 'sym_repair_'],
  ['verifyFix', 'sym_fix_'],
  ['preflightRead', 'sym_read_'],
  ['undo', 'sym_undo_'],
  ['ask', 'sym_ask_'],
];

/** Which phase a call id belongs to, by its prefix. */
export function callIdKind(id: unknown): CallIdKind {
  const s = String(id ?? '');
  for (const [kind, prefix] of ID_MATCH) {
    if (s.startsWith(prefix)) return kind;
  }
  return 'ordinary';
}

export type TurnPhase =
  | 'review'
  | 'ask-answer'
  | 'verify'
  | 'repair'
  | 'settle'
  | 'emit-text'
  | 'intent'
  | 'resolve'
  | 'plan';

/** The pure facts the phase precedence reads. */
export interface TurnPhaseEvidence {
  reviewModel: boolean;
  askTurn: boolean;
  verifyPending: boolean;
  fixAttempted: boolean;
  repairPending: boolean;
  repairAttempted: boolean;
  answeringAsk: boolean;
  settle: boolean;
  emitText: boolean;
  hasPendingOps: boolean;
}

/**
 * The phase a turn is in, in the same precedence the loop has always used.
 * Naming it makes the ordering testable and keeps branch guards consistent.
 */
export function turnPhaseOf(e: TurnPhaseEvidence): TurnPhase {
  if (e.reviewModel) return 'review';
  if (e.askTurn) return 'ask-answer';
  if (e.verifyPending && !e.fixAttempted) return 'verify';
  if (e.repairPending && !e.repairAttempted && !e.answeringAsk) return 'repair';
  if (e.settle) return 'settle';
  if (e.emitText) return 'emit-text';
  if (e.hasPendingOps) return 'resolve';
  return 'plan';
}
