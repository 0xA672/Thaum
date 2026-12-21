// Event-sourced typed Dialogue State.
//
// Memory (src/memory.ts) is a bounded drawer of typed facts; it is not the
// dialogue. This module keeps the conversation's explicit state separately:
// which intent was last carried out, which files it touched, what question is
// open, and how many turns this session has seen.
//
// The state is never mutated directly. Every turn appends an immutable event to
// a bounded per-session log and the current state is a pure fold over that log:
//
//   S_{t+1} = delta(S_t, U_t, O_t)
//
// That makes undo, truncation and replay deterministic: folding the same log
// produces the same state, and dropping old events simply forgets old turns.

import type { SemanticFrame } from './semantic.js';
import { requestPhaseOf } from './turn-phase.js';

export type DialoguePhase = 'idle' | 'clarifying' | 'editing' | 'done' | 'blocked';

export type DialogueOutcome = 'ok' | 'ask' | 'blocked' | 'error' | 'unknown';

/** Every folded dialogue phase, in the order the dashboard renders them. */
export const DIALOGUE_STATES: readonly DialoguePhase[] = ['idle', 'clarifying', 'editing', 'done', 'blocked'];

/**
 * Explicit transition table for the folded dialogue phase. Every turn folds
 * the newest decision through the same rules; `*` means the rule applies
 * regardless of the previous phase (the event describes the new decision).
 */
export const DIALOGUE_TRANSITIONS = [
  { from: '*', event: 'outcome=ask', to: 'clarifying' },
  { from: '*', event: 'outcome=blocked', to: 'blocked' },
  { from: '*', event: 'outcome=error', to: 'idle' },
  { from: '*', event: 'mode=tools|ops>0|outcome=ok', to: 'done' },
  { from: '*', event: 'otherwise', to: 'editing' },
] as const;

export interface DialogueDecisionFacts {
  mode: 'text' | 'tools';
  ops: number;
  outcome: DialogueOutcome;
}

/** Pure transition function for one decision; kept table-shaped and testable. */
export function dialoguePhaseOf(decision: DialogueDecisionFacts): DialoguePhase {
  if (decision.outcome === 'ask') return 'clarifying';
  if (decision.outcome === 'blocked') return 'blocked';
  if (decision.outcome === 'error') return 'idle';
  if (decision.mode === 'tools' || decision.ops > 0 || decision.outcome === 'ok') return 'done';
  return 'editing';
}

/** One immutable turn recorded in the dialogue log. */
export interface DialogueEvent {
  seq: number;
  at: number;
  session: string;
  input: string;
  frame: SemanticFrame;
  decision: {
    mode: 'text' | 'tools';
    format: string;
    intent: string;
    ops: number;
    targets: string[];
    outcome: DialogueOutcome;
    /** Request lifecycle phase (see requestPhaseOf); absent on older events. */
    phase?: string;
    question?: { headers: string[]; options: string[] };
  };
}

/** The folded, read-only state of a session. */
export interface DialogueState {
  session: string;
  turn: number;
  phase: DialoguePhase;
  lastIntent: string;
  lastFormat: string;
  lastOutcome: DialogueOutcome;
  /** Last request phase (compaction/review/ask/verify/…/plan), or 'unknown'. */
  lastPhase: string;
  lastTargets: string[];
  lastInput: string;
  lastFrame: SemanticFrame | null;
  lastQuestion: { headers: string[]; options: string[] } | null;
  counts: Record<string, number>;
}

const MAX_EVENTS_PER_SESSION = 64;
const MAX_SESSIONS = 64;
const LOGS = new Map<string, DialogueEvent[]>();
const SEQ = new Map<string, number>();

/** Test hook: forget every session's event log. */
export function resetDialogue(): void {
  LOGS.clear();
  SEQ.clear();
}

function touch(session: string): DialogueEvent[] {
  const existing = LOGS.get(session);
  if (existing) {
    // Re-insert to mark recent use (Map preserves insertion order).
    LOGS.delete(session);
    LOGS.set(session, existing);
    return existing;
  }
  const created: DialogueEvent[] = [];
  LOGS.set(session, created);
  while (LOGS.size > MAX_SESSIONS) {
    const oldest = LOGS.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    LOGS.delete(oldest);
    SEQ.delete(oldest);
  }
  return created;
}

export function dialogueEvents(session: string): readonly DialogueEvent[] {
  return LOGS.get(session) || [];
}

/** Append one turn to the session log and return the recorded event. */
export function appendDialogueEvent(
  session: string,
  event: Omit<DialogueEvent, 'seq' | 'at' | 'session'> & { at?: number },
): DialogueEvent {
  const key = session || 'default';
  const log = touch(key);
  const seq = (SEQ.get(key) || 0) + 1;
  SEQ.set(key, seq);
  const recorded: DialogueEvent = {
    ...event,
    seq,
    at: event.at ?? Date.now(),
    session: key,
  };
  log.push(recorded);
  while (log.length > MAX_EVENTS_PER_SESSION) log.shift();
  return recorded;
}

/** Fold an event log into the typed state. Pure: never mutates the log. */
export function foldDialogueState(events: readonly DialogueEvent[], session = 'default'): DialogueState {
  const counts: Record<string, number> = {};
  let last: DialogueEvent | null = null;
  for (const event of events) {
    counts[event.decision.intent] = (counts[event.decision.intent] || 0) + 1;
    last = event;
  }
  if (!last) {
    return {
      session,
      turn: events.length,
      phase: 'idle',
      lastIntent: 'none',
      lastFormat: 'none',
      lastOutcome: 'unknown',
      lastPhase: 'unknown',
      lastTargets: [],
      lastInput: '',
      lastFrame: null,
      lastQuestion: null,
      counts,
    };
  }
  const decision = last.decision;
  const phase: DialoguePhase = dialoguePhaseOf(decision);
  return {
    session,
    turn: events.length,
    phase,
    lastIntent: decision.intent,
    lastFormat: decision.format,
    lastOutcome: decision.outcome,
    lastPhase: decision.phase ?? requestPhaseOf(decision.format, decision.mode),
    lastTargets: [...decision.targets],
    lastInput: last.input,
    lastFrame: last.frame,
    lastQuestion: decision.question ? { ...decision.question } : null,
    counts,
  };
}

/** Current folded state for a session (empty state when the session is new). */
export function dialogueState(session = 'default'): DialogueState {
  return foldDialogueState(dialogueEvents(session || 'default'), session || 'default');
}

/** The discourse context the semantic layer consumes. */
export function discourseContext(session = 'default'): {
  sessionId: string;
  turn: number;
  lastIntent: string;
  lastTargets: string[];
  lastQuestion?: { headers: string[]; options: string[] };
} {
  const key = session || 'default';
  const state = dialogueState(key);
  return {
    sessionId: key,
    turn: state.turn,
    lastIntent: state.lastIntent,
    lastTargets: state.lastTargets,
    ...(state.lastQuestion ? { lastQuestion: state.lastQuestion } : {}),
  };
}

/** Event log size, for diagnostics and tests. */
export function dialogueEventCount(session = 'default'): number {
  return dialogueEvents(session || 'default').length;
}
