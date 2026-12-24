// One explicit view of every state machine the in-process service keeps.
//
// Thaum rebuilds a turn from the message list, so its hidden state is small but
// real: open questions, session memory, the confirmed-patch ring, the folded
// dialogue log, the Responses session cache and the metrics ledger. Each module
// already documents its own transitions; this module gathers them into one
// deterministic snapshot for `GET /state`, `thaum state` and the /ui dashboard,
// so a caller never has to infer the state from scattered headers.

import { dialogueState, dialogueEventCount, DIALOGUE_STATES, DIALOGUE_TRANSITIONS } from './dialogue.js';
import { pendingRecords, pendingSize, PENDING_STATES, PENDING_TRANSITIONS } from './pending.js';
import { recall, memorySize, MAX_ENTRIES, ONE_SHOT_TTL_MS } from './memory.js';
import { historySnapshot, historySize, lastApplied, lastConfirmed, HISTORY_STATES, HISTORY_TRANSITIONS } from './history.js';
import {
  sessionCount, undoneGreetingCount, undoneGreetingPending,
  SESSION_FLAG_STATES, UNDONE_GREETING_TRANSITIONS,
} from './sessions.js';
import { ledgerState, snapshot as metricsSnapshot } from './metrics.js';
import { REQUEST_PHASES, PHASE_DESCRIPTIONS, type TurnPhase } from './turn-phase.js';
import { gatesFor, normalizeVariant } from './variant.js';
import { MODELS } from './config.js';
import { packageVersion } from './paths.js';
import type { Opts, VariantGates } from './types.js';

export interface StateSnapshot {
  service: {
    name: string;
    version: string;
    pid: number;
    uptime: number;
  };
  session: string;
  machines: {
    turn: {
      phases: readonly string[];
      descriptions: Record<string, string>;
      current: string;
    };
    dialogue: ReturnType<typeof dialogueState> & {
      events: number;
      states: readonly string[];
      transitions: ReadonlyArray<{ from: string; event: string; to: string }>;
    };
    pending: {
      states: readonly string[];
      transitions: ReadonlyArray<{ from: string; event: string; to: string }>;
      open: number;
      records: Array<Record<string, unknown>>;
    };
    memory: {
      maxEntries: number;
      oneShotTtlMs: number;
      size: number;
      entries: Array<Record<string, unknown>>;
    };
    history: {
      states: readonly string[];
      transitions: ReadonlyArray<{ from: string; event: string; to: string }>;
      size: number;
      lastPlanned: string | null;
      lastConfirmed: string | null;
      entries: ReturnType<typeof historySnapshot>;
    };
    responses: {
      sessions: number;
    };
    sessionFlags: {
      states: readonly string[];
      transitions: ReadonlyArray<{ from: string; event: string; to: string }>;
      pendingForSession: boolean;
      flaggedSessions: number;
    };
    metrics: {
      pending: number;
      dropped: number;
      ring: number;
      counted: number;
      counters: number;
      histograms: number;
    };
  };
  config: {
    variant: string;
    gates: VariantGates;
    memory: boolean;
    repoSearch: boolean;
    verify: boolean;
    preflightRead: boolean;
  };
  models: string[];
}

/** Snapshot every in-memory state machine for one session. */
export function buildStateSnapshot(opts: Opts = {}): StateSnapshot {
  const session = String(opts.sessionId || 'default');
  const dialogue = dialogueState(session);
  const pending = pendingRecords();
  const ledger = ledgerState();
  const metricSnap = metricsSnapshot();

  const pendingRows = pending.map((record) => ({
    id: record.id,
    state: record.state,
    outcome: record.outcome ?? null,
    askedAt: record.askedAt,
    settledAt: record.settledAt ?? null,
    ops: record.ops?.length ?? 0,
    questions: record.questions.map((q) => ({
      kind: q.kind,
      header: q.header,
      options: q.options.length,
    })),
    texts: record.texts?.size ?? 0,
    source: record.source ?? null,
  }));

  const memoryRows = recall(session).map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    key: entry.key,
    text: entry.text,
    path: entry.path ?? null,
    at: entry.at,
    uses: entry.uses,
    oneShot: entry.oneShot,
  }));

  const lastPlanned = lastApplied();
  const lastConfirmedPatch = lastConfirmed();
  const variant = normalizeVariant(opts.variant) ?? 'medium';

  return {
    service: {
      name: 'Thaum',
      version: packageVersion(),
      pid: process.pid,
      uptime: Math.round(process.uptime() * 1000) / 1000,
    },
    session,
    machines: {
      turn: {
        phases: REQUEST_PHASES,
        descriptions: { ...PHASE_DESCRIPTIONS },
        current: dialogue.lastPhase,
      },
      dialogue: {
        ...dialogue,
        events: dialogueEventCount(session),
        states: DIALOGUE_STATES,
        transitions: DIALOGUE_TRANSITIONS,
      },
      pending: {
        states: PENDING_STATES,
        transitions: PENDING_TRANSITIONS,
        open: pendingSize(),
        records: pendingRows,
      },
      memory: {
        maxEntries: MAX_ENTRIES,
        oneShotTtlMs: ONE_SHOT_TTL_MS,
        size: memorySize(session),
        entries: memoryRows,
      },
      history: {
        states: HISTORY_STATES,
        transitions: HISTORY_TRANSITIONS,
        size: historySize(),
        lastPlanned: lastPlanned ? String(lastPlanned.key).slice(0, 12) : null,
        lastConfirmed: lastConfirmedPatch ? String(lastConfirmedPatch.key).slice(0, 12) : null,
        entries: historySnapshot(),
      },
      responses: {
        sessions: sessionCount(),
      },
      sessionFlags: {
        states: SESSION_FLAG_STATES,
        transitions: UNDONE_GREETING_TRANSITIONS,
        pendingForSession: undoneGreetingPending(session),
        flaggedSessions: undoneGreetingCount(),
      },
      metrics: {
        pending: ledger.pending,
        dropped: ledger.dropped,
        ring: ledger.ring,
        counted: ledger.counted,
        counters: metricSnap.counters.length,
        histograms: metricSnap.histograms.length,
      },
    },
    config: {
      variant,
      gates: gatesFor(variant),
      memory: opts.memory !== false,
      repoSearch: opts.repoSearch !== false,
      verify: opts.verify === true,
      preflightRead: opts.preflightRead === true,
    },
    models: MODELS.map((m) => m.id),
  };
}

/** Compact human-readable rendering for `thaum state`. */
export function describeState(snapshot: StateSnapshot): string {
  const m = snapshot.machines;
  const lines: string[] = [];
  lines.push(`thaum ${snapshot.service.version} · session "${snapshot.session}" · pid ${snapshot.service.pid}`);
  lines.push(`turn: phase=${m.turn.current} (${m.turn.phases.join(' / ')})`);
  lines.push(
    `dialogue: turn=${m.dialogue.turn} phase=${m.dialogue.phase} last=${m.dialogue.lastIntent}`
    + ` outcome=${m.dialogue.lastOutcome} events=${m.dialogue.events}`,
  );
  lines.push(`dialogue states: ${m.dialogue.states.join(' / ')} · ${m.dialogue.transitions.length} transitions`);
  lines.push(`pending: ${m.pending.open} open, ${m.pending.records.length} recorded (states: ${m.pending.states.join(' / ')}; ${m.pending.transitions.length} transitions)`);
  for (const r of m.pending.records) {
    lines.push(`  - ${String(r.id).slice(0, 16)} ${r.state}${r.outcome ? ` (${r.outcome})` : ''} · ops ${r.ops} · questions ${(r.questions as unknown[]).length}`);
  }
  lines.push(`memory: ${m.memory.size}/${m.memory.maxEntries} item(s) in session`);
  for (const e of m.memory.entries.slice(-5)) {
    lines.push(`  - [${e.kind}] ${String(e.text).slice(0, 100)}`);
  }
  lines.push(`history: ${m.history.size} patch(es), last planned ${m.history.lastPlanned ?? '-'}, last confirmed ${m.history.lastConfirmed ?? '-'}`);
  for (const e of m.history.entries.slice(-5)) {
    const paths = (e.paths as string[]).join(', ');
    lines.push(`  - ${e.key} ${e.status} (${e.landedOutcome}) · ${e.ops} op(s)${paths ? ` · ${paths}` : ''}`);
  }
  lines.push(`responses sessions: ${m.responses.sessions}`);
  lines.push(`session flags: ${m.sessionFlags.pendingForSession ? 'pending' : 'idle'} · ${m.sessionFlags.flaggedSessions} flagged (states: ${m.sessionFlags.states.join(' / ')}; ${m.sessionFlags.transitions.length} transitions)`);
  lines.push(`metrics: ${m.metrics.counters} counter(s), ${m.metrics.histograms} histogram(s), ring ${m.metrics.ring}, counted calls ${m.metrics.counted}`);
  lines.push(`dial: ${snapshot.config.variant} (${Object.entries(snapshot.config.gates).filter(([, v]) => v).map(([k]) => k).join(', ')})`);
  return lines.join('\n');
}

export type { TurnPhase };
