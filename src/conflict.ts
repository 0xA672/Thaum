// Symbolic Conflict Algebra over Thaum's existing `Op` model.
//
// The point is to prove conflict (or its absence) instead of asking a model to
// guess. Two patches are compared pairwise, op by op:
//
//   * disjoint touched paths         → proven independent (they commute);
//   * same-path updates with proven
//     disjoint anchored ranges       → proven commuting;
//   * overlapping ranges / same
//     whole-file writes / lifetime
//     collisions (add vs edit, …)    → proven conflict with a ConflictWitness;
//   * anything unprovable            → unknown (never silently compatible).
//
// A ConflictWitness names the path, the line range when known, the symbolic
// rule that fired and the evidence behind it. `buildDependencyGraph` records the
// ordering/relation graph across a set of patches, and `composePatches` only
// composes a set when every pair is proven compatible.

import { hunkOld, hunkNew } from './diff-parser.js';
import {
  type Claim, type EvidenceRef,
  proven, unknown, contradicted, allOf,
} from './claim.js';
import {
  commutes, compose, touchedPaths, snapshotOf,
  type CalculusState,
} from './calculus.js';
import type { PlanDependency } from './plan.js';
import type { Hunk, Op, UpdateOp } from './types.js';

/** One named patch from an agent or a plan. */
export interface PatchSet {
  id: string;
  ops: readonly Op[];
  actor?: string;
  /** Optional base content hash the patch was prepared against. */
  baseHash?: string;
}

export type ConflictWitnessKind =
  | 'path-collision'
  | 'whole-file-write'
  | 'double-delete'
  | 'overlapping-range'
  | 'same-region-text'
  | 'path-lifetime'
  | 'move-collision';

export interface ConflictWitness {
  kind: ConflictWitnessKind;
  path?: string;
  /** 1-based inclusive line span when known. */
  range?: [number, number];
  reason: string;
  evidence: EvidenceRef[];
  /** The symbolic rule that produced the witness. */
  rule: string;
}

export type PatchRelation = 'independent' | 'commute' | 'conflicting' | 'unknown';

export interface PairAnalysis {
  /** Which operations were compared (indexes inside their patch sets). */
  left: string;
  right: string;
  relation: PatchRelation;
  /** True only when the relation is proven independent/commuting. */
  compatible: boolean;
  claim: Claim<boolean>;
  witnesses: ConflictWitness[];
  reason?: string;
}

interface HunkSpan {
  hunk: Hunk;
  old: string;
  next: string;
  span: [number, number] | null;
}

function spansOf(op: UpdateOp): HunkSpan[] {
  return (op.hunks || []).map((h) => {
    const old = hunkOld(h);
    const next = hunkNew(h);
    if (old === next) return { hunk: h, old, next, span: null };
    const start = h.startOld;
    if (!start || !Number.isFinite(start)) return { hunk: h, old, next, span: null };
    const lines = old ? old.split('\n').length : 0;
    return { hunk: h, old, next, span: lines > 0 ? [start, start + lines - 1] : [start, start] };
  });
}

const intersection = (a: [number, number], b: [number, number]): [number, number] | null => {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return start <= end ? [start, end] : null;
};

const pathEv = (kind: string, path: string, extra?: Partial<EvidenceRef>): EvidenceRef => ({
  kind, id: path, ...(extra || {}),
});

function witness(
  kind: ConflictWitnessKind,
  path: string,
  rule: string,
  reason: string,
  extra: { range?: [number, number]; evidence?: EvidenceRef[] } = {},
): ConflictWitness {
  return {
    kind,
    path,
    ...(extra.range ? { range: extra.range } : {}),
    reason,
    evidence: extra.evidence && extra.evidence.length
      ? extra.evidence
      : [pathEv(`conflict:${kind}`, path)],
    rule,
  };
}

const pureUpdate = (op: Op): op is UpdateOp =>
  op.kind === 'update' && !!op.path && !op.unresolved && op.scope === undefined;

function updateSpanSet(op: UpdateOp): { spans: Array<[number, number] | null>; active: Array<[number, number]> } {
  const list = spansOf(op);
  const spans = list.filter((h) => h.old !== h.next).map((h) => h.span);
  return { spans, active: spans.filter((s): s is [number, number] => s !== null) };
}

/**
 * Compare two patches op by op and derive the strongest proven relation.
 *
 * `compatible` is true only when every pair is proven independent or commuting.
 * Any proven conflict dominates; otherwise an unproven pair keeps the result
 * `unknown` — never compatible by default.
 */
export function comparePatches(
  left: PatchSet,
  right: PatchSet,
  state?: CalculusState,
): {
  left: string;
  right: string;
  relation: PatchRelation;
  compatible: boolean;
  claim: Claim<boolean>;
  witnesses: ConflictWitness[];
  pairs: PairAnalysis[];
} {
  const pairs: PairAnalysis[] = [];
  const witnesses: ConflictWitness[] = [];
  let anyConflict = false;
  let anyUnknown = false;
  let anyCommute = false;

  for (let i = 0; i < (left.ops || []).length; i += 1) {
    for (let j = 0; j < (right.ops || []).length; j += 1) {
      const pair = analyzeOpPair(left.ops[i]!, right.ops[j]!, state, `${left.id}[${i}]`, `${right.id}[${j}]`);
      pairs.push(pair);
      witnesses.push(...pair.witnesses);
      if (pair.relation === 'conflicting') anyConflict = true;
      else if (pair.relation === 'unknown') anyUnknown = true;
      else if (pair.relation === 'commute') anyCommute = true;
    }
  }

  if (!pairs.length) {
    return {
      left: left.id,
      right: right.id,
      relation: 'independent',
      compatible: true,
      claim: proven(true, [{ kind: 'conflict', id: 'empty', note: 'one of the patches has no operations' }]),
      witnesses: [],
      pairs: [],
    };
  }

  const relation: PatchRelation = anyConflict
    ? 'conflicting'
    : anyUnknown ? 'unknown' : anyCommute ? 'commute' : 'independent';
  const about = [...new Set([
    ...left.ops.flatMap((op) => touchedPaths(op).paths),
    ...right.ops.flatMap((op) => touchedPaths(op).paths),
  ])];

  if (anyConflict) {
    const reasons = witnesses.map((w) => w.reason);
    const first = witnesses[0]!;
    return {
      left: left.id,
      right: right.id,
      relation,
      compatible: false,
      claim: contradicted(false, reasons.join('; '), first.evidence[0], { about }),
      witnesses,
      pairs,
    };
  }
  if (anyUnknown) {
    const reason = pairs.find((p) => p.relation === 'unknown')?.reason
      || 'at least one operation pair has no proven independence';
    return {
      left: left.id,
      right: right.id,
      relation,
      compatible: false,
      claim: unknown<boolean>(reason, { about }),
      witnesses: [],
      pairs,
    };
  }
  const combined = allOf(pairs.map((p) => p.claim));
  return {
    left: left.id,
    right: right.id,
    relation,
    compatible: combined.status === 'proven',
    claim: combined.status === 'proven' ? combined : unknown<boolean>('a pair claim is not proven', { about }),
    witnesses: [],
    pairs,
  };
}

/** Compare one operation from one patch against one operation from another. */
export function analyzeOpPair(
  a: Op,
  b: Op,
  state?: CalculusState,
  leftId = 'a',
  rightId = 'b',
): PairAnalysis {
  const pa = touchedPaths(a);
  const pb = touchedPaths(b);
  if (!pa.complete || !pb.complete) {
    return {
      left: leftId, right: rightId, relation: 'unknown', compatible: false,
      claim: unknown<boolean>('at least one operation has no fixed concrete path set'),
      witnesses: [],
      reason: 'an operation has no fixed concrete path set',
    };
  }
  const overlap = pa.paths.filter((p) => pb.paths.includes(p));
  const about = [...new Set([...pa.paths, ...pb.paths])];
  if (!overlap.length) {
    return {
      left: leftId, right: rightId, relation: 'independent', compatible: true,
      claim: proven(true, [{ kind: 'conflict', id: 'disjoint-paths', note: 'no shared path' }], { about }),
      witnesses: [],
    };
  }

  const witnesses: ConflictWitness[] = [];
  const commuteClaims: Claim<boolean>[] = [];
  let unknownReason: string | null = null;
  for (const path of overlap) {
    const w = analyzePathPair(a, b, path, state, (kind, rule, reason, extra) => witness(kind, path, rule, reason, extra));
    if (w.witness) {
      witnesses.push(w.witness);
      continue;
    }
    if (w.commute) {
      if (w.claim) commuteClaims.push(w.claim);
      else if (w.unknown) {
        // handled below; a commute without a claim is not a proof
        if (!unknownReason) unknownReason = w.reason || `interaction on ${path} is not proven`;
      }
    }
    if (w.unknown) {
      if (!unknownReason) unknownReason = w.reason || `interaction on ${path} is not proven absent`;
    }
  }
  if (!witnesses.length && unknownReason) {
    return {
      left: leftId, right: rightId, relation: 'unknown', compatible: false,
      claim: unknown<boolean>(unknownReason, { about }),
      witnesses: [],
      reason: unknownReason,
    };
  }
  if (witnesses.length) {
    const reason = witnesses.map((w) => w.reason).join('; ');
    return {
      left: leftId, right: rightId, relation: 'conflicting', compatible: false,
      claim: contradicted(false, reason, witnesses[0]!.evidence[0], { about }),
      witnesses,
      reason,
    };
  }
  const fallback = proven(true, [{ kind: 'conflict', id: 'independent', note: `operations on ${overlap.join(', ')} do not overlap` }], { about });
  const combinedClaim = commuteClaims.length
    ? allOf(commuteClaims)
    : commutes(a, b, state);
  const commuteClaim = combinedClaim.status === 'proven' ? combinedClaim : fallback;
  if (commuteClaim.status === 'proven') {
    const relation: PatchRelation = commuteClaims.length ? 'commute' : 'independent';
    return {
      left: leftId, right: rightId, relation, compatible: true,
      claim: commuteClaim,
      witnesses: [],
    };
  }
  return {
    left: leftId, right: rightId, relation: 'unknown', compatible: false,
    claim: unknown<boolean>(commuteClaim.reason || `interaction on ${overlap.join(', ')} is not proven`, { about }),
    witnesses: [],
    reason: commuteClaim.reason,
  };
}

interface PathPairOutcome {
  witness?: ConflictWitness;
  commute?: boolean;
  /** Proof backing a commute outcome, when the path rule itself proves it. */
  claim?: Claim<boolean>;
  unknown?: boolean;
  reason?: string;
}

function analyzePathPair(
  a: Op,
  b: Op,
  path: string,
  state: CalculusState | undefined,
  make: (
    kind: ConflictWitnessKind,
    rule: string,
    reason: string,
    extra?: { range?: [number, number]; evidence?: EvidenceRef[] },
  ) => ConflictWitness,
): PathPairOutcome {
  // Both create the same path.
  if (a.kind === 'add' && b.kind === 'add') {
    return { witness: make('path-collision', 'both-add', `both patches add ${path}`) };
  }
  // Both delete the same path.
  if (a.kind === 'delete' && b.kind === 'delete') {
    return { witness: make('double-delete', 'both-delete', `both patches delete ${path}`) };
  }
  // Whole-file writes: identical content commutes, differing content conflicts.
  if (a.kind === 'write' && b.kind === 'write') {
    if ((a.content ?? '') === (b.content ?? '')) {
      return {
        commute: true,
        claim: proven(true, [{
          kind: 'conflict',
          id: 'identical-write',
          note: `both patches write identical content to ${path}`,
        }], { about: [path] }),
      };
    }
    return { witness: make('whole-file-write', 'write-write', `both patches write different content to ${path}`) };
  }
  // A whole-file operation on one side vs any other mutation on that path.
  if (a.kind === 'write' || b.kind === 'write') {
    const other = a.kind === 'write' ? b : a;
    if (other.kind === 'update') {
      const label = a.kind === 'write' ? 'one patch overwrites' : 'the other patch overwrites';
      return {
        witness: make('whole-file-write', 'write-update', `${label} the whole of ${path}, which the other patch edits`),
      };
    }
    return { witness: make('path-lifetime', 'write-lifetime', `a whole-file write and a ${other.kind} collide on ${path}`) };
  }
  // Adds vs existing-path edits: add requires absence, the other expects presence.
  if ((a.kind === 'add' && b.kind !== 'add') || (b.kind === 'add' && a.kind !== 'add')) {
    return { witness: make('path-lifetime', 'add-lifetime', `an add of ${path} collides with a ${a.kind === 'add' ? b.kind : a.kind} on the same path`) };
  }
  // Deletes vs edits of the same path.
  if ((a.kind === 'delete' && b.kind === 'update') || (b.kind === 'delete' && a.kind === 'update')) {
    return { witness: make('path-lifetime', 'delete-lifetime', `a delete of ${path} collides with an edit of the same path`) };
  }
  // Moves touching any overlapping path.
  if (a.kind === 'move' || b.kind === 'move') {
    const other = a.kind === 'move' ? b : a;
    const moveOp = a.kind === 'move' ? a : (b.kind === 'move' ? b : null);
    if (moveOp) {
      return {
        witness: make('move-collision', 'move-lifetime', `a move (${moveOp.from} -> ${moveOp.to}) collides with a ${other.kind} touching ${path}`),
      };
    }
  }
  // Both updates on the same path.
  if (pureUpdate(a) && pureUpdate(b)) {
    const aUpd = a as UpdateOp;
    const bUpd = b as UpdateOp;
    const claim = commutes(aUpd, bUpd, state);
    if (claim.status === 'proven') return { commute: true, claim };

    const sa = updateSpanSet(aUpd);
    const sb = updateSpanSet(bUpd);
    const fixed = !sa.spans.some((s) => s === null) && !sb.spans.some((s) => s === null);
    if (fixed) {
      for (const ra of sa.active) {
        for (const rb of sb.active) {
          const hit = intersection(ra, rb);
          if (hit) {
            return {
              witness: make('overlapping-range', 'range-overlap', `updates on ${path} touch overlapping line spans ${ra[0]}-${ra[1]} and ${rb[0]}-${rb[1]}`, { range: hit }),
            };
          }
        }
      }
    }
    // Same old text on the same path is an overlapping edit region even when
    // line priors are missing (the anchored region is the same text).
    const oldA = new Set((aUpd.hunks || []).map((h) => hunkOld(h)).filter((t) => t.length > 0));
    for (const h of bUpd.hunks || []) {
      const old = hunkOld(h);
      if (old && oldA.has(old)) {
        return {
          witness: make('same-region-text', 'same-old-text', `updates on ${path} target the same old text`, {
            range: h.startOld ? [h.startOld, h.startOld + Math.max(0, old.split('\n').length - 1)] : undefined,
          }),
        };
      }
    }
    if (aUpd.replaceAll === true || bUpd.replaceAll === true) {
      return { unknown: true, reason: `a replaceAll update on ${path} has an unfixed region` };
    }
    return { unknown: true, reason: `interaction between the updates on ${path} is not proven` };
  }
  return { unknown: true, reason: `interaction on ${path} between ${a.kind} and ${b.kind} is not proven` };
}

/* ----------------------------- dependency graph ---------------------------- */

export interface GraphEdge {
  from: string;
  to: string;
  relation: PatchRelation;
  reason: string;
  witnesses: ConflictWitness[];
  claim: Claim<boolean>;
}

export interface DependencyGraph {
  nodes: string[];
  edges: GraphEdge[];
  /** Pairwise analyses for every pair, stable order (i < j). */
  pairs: Array<ReturnType<typeof comparePatches>>;
  conflicts: ConflictWitness[];
  claim: Claim<boolean>;
}

/** Build the pairwise relation graph for a set of patches. */
export function buildDependencyGraph(
  patches: readonly PatchSet[],
  state?: CalculusState,
): DependencyGraph {
  const nodes = patches.map((p) => p.id);
  const edges: GraphEdge[] = [];
  const pairs: Array<ReturnType<typeof comparePatches>> = [];
  const conflicts: ConflictWitness[] = [];
  for (let i = 0; i < patches.length; i += 1) {
    for (let j = i + 1; j < patches.length; j += 1) {
      const cmp = comparePatches(patches[i]!, patches[j]!, state);
      pairs.push(cmp);
      conflicts.push(...cmp.witnesses);
      const sharedPaths = [
        ...new Set([
          ...patches[i]!.ops.flatMap((op) => touchedPaths(op).paths),
          ...patches[j]!.ops.flatMap((op) => touchedPaths(op).paths),
        ]),
      ];
      void sharedPaths;
      if (cmp.relation !== 'independent') {
        edges.push({
          from: patches[i]!.id,
          to: patches[j]!.id,
          relation: cmp.relation,
          reason: cmp.witnesses.length
            ? cmp.witnesses.map((w) => w.reason).join('; ')
            : cmp.relation === 'commute' ? 'proven commuting' : (cmp.pairs.find((p) => p.reason)?.reason || 'unproven interaction'),
          witnesses: cmp.witnesses,
          claim: cmp.claim,
        });
      }
    }
  }
  const claim = allOf(pairs.map((p) => p.claim));
  return {
    nodes,
    edges,
    pairs,
    conflicts,
    claim,
  };
}

/** Dependency edges as plan-style dependencies (op/patch refs). */
export function graphDependencies(graph: DependencyGraph): PlanDependency[] {
  const out: PlanDependency[] = [];
  for (const edge of graph.edges) {
    if (edge.relation === 'conflicting') continue;
    out.push({
      from: { kind: 'op', ref: edge.from },
      to: { kind: 'op', ref: edge.to },
      reason: edge.reason,
    });
  }
  return out;
}

/* --------------------------- transaction composition ---------------------- */

export type CompositionStatus = 'composed' | 'conflict' | 'unknown';

export interface PatchComposition {
  status: CompositionStatus;
  /** Combined operations in the given order, or [] when not composed. */
  ops: Op[];
  claim: Claim<boolean>;
  witnesses: ConflictWitness[];
  order: string[];
}

/**
 * Compose several patches into one operation sequence.
 *
 * The composition is only produced when every pair is proven compatible
 * (independent or commuting). A proven conflict returns `conflict` with its
 * witnesses; an unproven interaction returns `unknown` and an empty op list —
 * never a silently merged plan.
 */
export function composePatches(
  patches: readonly PatchSet[],
  state?: CalculusState,
): PatchComposition {
  const ids = patches.map((p) => p.id);
  const allOps = patches.flatMap((p) => [...p.ops]);
  if (patches.length < 2) {
    return {
      status: 'composed',
      ops: allOps,
      claim: proven(true, [{ kind: 'conflict', id: 'single', note: 'a single patch needs no conflict proof' }]),
      witnesses: [],
      order: ids,
    };
  }
  const graph = buildDependencyGraph(patches, state);
  if (graph.conflicts.length) {
    const reason = graph.conflicts.map((w) => w.reason).join('; ');
    return {
      status: 'conflict',
      ops: [],
      claim: contradicted(false, reason, graph.conflicts[0]!.evidence[0], { about: ids }),
      witnesses: graph.conflicts,
      order: [],
    };
  }
  const incompatible = graph.pairs.find((p) => !p.compatible);
  if (incompatible || graph.claim.status !== 'proven') {
    const reason = incompatible?.claim.reason
      || 'not every patch pair is proven compatible';
    return {
      status: 'unknown',
      ops: [],
      claim: unknown<boolean>(reason, { about: ids }),
      witnesses: [],
      order: [],
    };
  }
  return {
    status: 'composed',
    ops: allOps,
    claim: graph.claim,
    witnesses: [],
    order: ids,
  };
}

/**
 * Convenience: check one pair of patches and report whether they compose.
 * Uses `compose` from the calculus for same-path sequential reductions and
 * falls back to the pair relation for independence/conflict.
 */
export function compatible(compare: ReturnType<typeof comparePatches>): boolean {
  return compare.compatible;
}

/** Compose adjacent independent/commuting ops with calculus reductions. */
export function composeOpLists(a: readonly Op[], b: readonly Op[], state?: CalculusState): {
  status: CompositionStatus;
  ops: Op[];
  claim: Claim<boolean>;
} {
  const chain = [...(a || []), ...(b || [])];
  if (!chain.length) {
    return { status: 'composed', ops: [], claim: proven(true, [{ kind: 'conflict', id: 'empty', note: 'empty composition' }]) };
  }
  let current = [...chain];
  let index = 0;
  while (index < current.length - 1) {
    const step = compose(current[index]!, current[index + 1]!, state);
    if (step.status === 'undefined') {
      return { status: 'conflict', ops: [], claim: step.claim };
    }
    if (step.status === 'unknown') {
      return { status: 'unknown', ops: current, claim: step.claim };
    }
    if (step.status === 'reduced') {
      current = [...current.slice(0, index), ...step.ops, ...current.slice(index + 2)];
      continue;
    }
    index += 1;
  }
  return { status: 'composed', ops: current, claim: proven(true, [{ kind: 'conflict', id: 'sequential', note: 'operations composed sequentially' }]) };
}

// re-export the snapshot helper for callers building a state once
export { snapshotOf };
