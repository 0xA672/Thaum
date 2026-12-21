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
  /** Test-after-edit run emitted after a confirmed mutation. */
  testCheck: 'sym_test',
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
  ['testCheck', 'sym_test_'],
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

/**
 * The externally observable phase a request finished in.
 *
 * `turnPhaseOf` above names the branch the loop is about to take *inside* a
 * turn; this is the coarser lifecycle a caller sees afterwards (in `meta.phase`,
 * the `X-Symbolic-Phase` response header and each dialogue event). It turns the
 * old ad-hoc `format` strings into one named state machine:
 *
 *   compaction | review -> ask -> verify -> repair -> resolve -> plan/emit-text
 *   -> settle/terminal; blocked/error are terminal refusals.
 */
export type RequestPhase =
  | 'compaction'
  | 'review'
  | 'ask'
  | 'verify'
  | 'test'
  | 'repair'
  | 'resolve'
  | 'plan'
  | 'emit-text'
  | 'intent'
  | 'undo'
  | 'settle'
  | 'blocked'
  | 'error'
  | 'unknown';

/** Every request phase, in a stable order for diagnostics and the state API. */
export const REQUEST_PHASES: readonly RequestPhase[] = [
  'compaction', 'review', 'ask', 'verify', 'test', 'repair', 'resolve',
  'plan', 'emit-text', 'intent', 'undo', 'settle', 'blocked', 'error', 'unknown',
];

/** One-line meaning of each phase, stated once so every surface agrees. */
export const PHASE_DESCRIPTIONS: Record<RequestPhase, string> = {
  compaction: 'answered a harness compaction/template prompt directly',
  review: 'deterministic diff lint only; no edits were planned',
  ask: 'the turn asked a question or consumed the user\'s answer',
  verify: 'a read-back was checked, confirmed, or turned into a corrective edit',
  test: 'the project test command was emitted or its result reported (test-after-edit)',
  repair: 'a rejected edit was rebuilt after a fresh read',
  resolve: 'a pathless or scoped operation was located against the repository',
  plan: 'tool calls were planned and emitted for the harness',
  'emit-text': 'a plain-text reply was produced instead of tool calls',
  intent: 'a natural-language command or status question was answered',
  undo: 'a reverse patch for a confirmed change was emitted',
  settle: 'tool results were settled into a terminal report',
  blocked: 'the turn refused to act (safety, ambiguity, missing root, or dismissal)',
  error: 'the turn could not complete and said why',
  unknown: 'unclassified turn',
};

/** Classify a finished decision by its format and output mode. */
export function requestPhaseOf(format: unknown, mode?: unknown): RequestPhase {
  const f = String(format ?? '').trim().toLowerCase();
  if (f === 'compaction') return 'compaction';
  if (f === 'review') return 'review';
  if (f === 'blocked' || f === 'truncated-read' || f === 'no-project' || f === 'ask-dismissed') return 'blocked';
  if (f === 'ask-empty' || f === 'ask-expired' || f === 'repair-failed' || f === 'verify-failed') return 'error';
  if (f === 'ask' || f === 'ask-text' || f === 'ask-clarify' || f === 'ask-answer' || f === 'repair-ask' || f === 'confirm' || f === 'api-sync' || f === 'optimization-suggest') return 'ask';
  if (f === 'verified' || f === 'verify-read' || f === 'verify-repair') return 'verify';
  if (f === 'test-run' || f === 'test-result' || f === 'test-after-edit') return 'test';
  if (f === 'repair' || f === 'repair-read' || f === 'repair-stale') return 'repair';
  if (f === 'terminal') return 'settle';
  if (f === 'nl:undo') return 'undo';
  if (f.startsWith('nl:')) return 'intent';
  if (f === 'unresolved') return 'resolve';
  if (f === 'unknown') {
    if (mode === 'tools') return 'plan';
    if (mode === 'text') return 'emit-text';
    return 'unknown';
  }
  if (mode === 'tools') return 'plan';
  if (mode === 'text') return 'emit-text';
  return 'unknown';
}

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
