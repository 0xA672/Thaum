// Patch Planning IR: a serializable, independently checkable plan.
//
// A plan separates what is intended from how it is executed:
//   * `ops`            — the existing operation model, unchanged;
//   * `preconditions`  — conditions checked against the input state;
//   * `postconditions` — conditions checked against the output state;
//   * `dependencies`   — ordering/sharing constraints between operations;
//   * `expectedHashes` — input hashes recorded for optimistic concurrency;
//   * `rollbackStrategy` — whether the plan can be inverted, with explicit
//                        claims per operation (unknown is never reversible);
//   * `digest`         — sha256 over the canonical JSON of everything else.
//
// `verifyPlan` re-derives the digest and certificates, evaluates every
// condition against a supplied state, and returns a report of claims. A plan
// whose digest or certificates do not verify is rejected; a condition without a
// snapshot is `unknown`, never reported as a pass.

import { createHash } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';
import {
  type Claim, type EvidenceRef,
  proven, unknown, contradicted, allOf, isKnown,
} from './claim.js';
import {
  invertOps, snapshotOf, touchedPaths, composeSequence,
  type CalculusState, type ComposeResult, type ComposeStatus,
} from './calculus.js';
import {
  buildCertificates, verifyCertificates, certificateDigest,
  type PatchCertificate, type CertificateReport,
} from './certificate.js';
import type { Op } from './types.js';

const sha256 = (text: unknown): string => createHash('sha256').update(String(text ?? '')).digest('hex');

export type PlanConditionKind =
  | 'path-exists'
  | 'path-absent'
  | 'content-hash'
  | 'content-contains'
  | 'content-not-contains'
  | 'assert';

/**
 * One checkable condition. Evaluation always re-derives the result from the
 * supplied state; a plan never carries a trusted precomputed verdict.
 */
export interface PlanCondition {
  kind: PlanConditionKind;
  path?: string;
  /** sha256 hex, or 'absent', for content-hash. */
  sha256?: string;
  /** Literal text for content-contains / content-not-contains. */
  text?: string;
  /** Exact occurrence count for content-contains; omitted means >= 1. */
  count?: number;
  /** Name/detail for assert conditions (external evidence required). */
  name?: string;
  detail?: string;
}

export interface PlanRef {
  kind: 'op' | 'path' | 'symbol';
  ref: string;
}

export interface PlanDependency {
  from: PlanRef;
  to: PlanRef;
  reason: string;
}

export interface RollbackStep {
  index: number;
  /** The inverse operation, or null when not provably invertible. */
  inverse: Op | null;
  claim: Claim<boolean>;
  reason?: string;
}

export interface RollbackStrategy {
  kind: 'reverse' | 'partial' | 'none' | 'unknown';
  steps: RollbackStep[];
  claim: Claim<boolean>;
  warnings: string[];
}

export interface PatchPlan {
  version: 1;
  ops: Op[];
  preconditions: PlanCondition[];
  postconditions: PlanCondition[];
  dependencies: PlanDependency[];
  expectedHashes: Record<string, string>;
  rollbackStrategy: RollbackStrategy;
  /** Optional patch certificates attached at build time. */
  certificates?: PatchCertificate[];
  certificateDigest?: string | null;
  /** sha256 over the canonical body below (everything except `digest`). */
  digest: string;
}

/** Canonical JSON: sorted object keys, undefined object fields omitted, arrays in order. */
export function canonicalJson(value: unknown): string {
  return canon(value);
}

function canon(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (t !== 'object') return 'null';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined && typeof obj[k] !== 'function')
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(obj[k])}`).join(',')}}`;
}

/** The plan without its own digest — the exact object the digest covers. */
export function planBody(plan: PatchPlan | Omit<PatchPlan, 'digest'>): Omit<PatchPlan, 'digest'> {
  const copy: Record<string, unknown> = { ...(plan as Record<string, unknown>) };
  delete copy.digest;
  return copy as Omit<PatchPlan, 'digest'>;
}

/** sha256 over the canonical plan body. */
export function planDigest(plan: PatchPlan | Omit<PatchPlan, 'digest'>): string {
  return sha256(canonicalJson(planBody(plan)));
}

function conditionEvidence(cond: PlanCondition, id: string, digest?: string): EvidenceRef {
  return { kind: 'condition', id, ...(digest ? { digest } : {}) };
}

/**
 * Evaluate one condition against a state snapshot.
 *
 * `unknown` is returned when the state lacks the bytes needed to decide, or for
 * an `assert` condition (which requires external executor evidence).
 */
export function evaluateCondition(cond: PlanCondition, state?: CalculusState): Claim<boolean> {
  if (!cond || typeof cond !== 'object') return contradicted(false, 'condition is not an object');
  const path = cond.path;
  const about = typeof path === 'string' && path ? [path] : [];
  if (cond.kind === 'assert') {
    const name = cond.name || cond.detail || 'unnamed';
    return unknown<boolean>(`no executor evidence for assertion ${name}`, { about });
  }
  if (typeof path !== 'string' || !path) {
    return contradicted(false, `${String(cond.kind)} condition has no path`, undefined, { about });
  }
  const snap = snapshotOf(state, path);
  const label = (kind: string) => `${kind}:${path}`;

  if (cond.kind === 'path-exists') {
    if (!snap.known) return unknown<boolean>(`no file state for ${path}`, { about });
    if (!snap.exists) {
      return contradicted(false, `${path} is absent but required to exist`, conditionEvidence(cond, label('path-exists')), { about });
    }
    return proven(true, [conditionEvidence(cond, label('path-exists'), snap.digest)], { about });
  }

  if (cond.kind === 'path-absent') {
    if (!snap.known) return unknown<boolean>(`no file state for ${path}`, { about });
    if (snap.exists) {
      return contradicted(false, `${path} exists but is required to be absent`, conditionEvidence(cond, label('path-absent'), snap.digest), { about });
    }
    return proven(true, [conditionEvidence(cond, label('path-absent'))], { about });
  }

  if (cond.kind === 'content-hash') {
    const want = String(cond.sha256 ?? '');
    if (!want) return contradicted(false, `content-hash condition for ${path} has no sha256`, undefined, { about });
    if (!snap.known) return unknown<boolean>(`no file state for ${path}`, { about });
    if (want === 'absent') {
      if (snap.exists) {
        return contradicted(false, `${path} exists but is required to be absent`, conditionEvidence(cond, label('content-hash'), snap.digest), { about });
      }
      return proven(true, [conditionEvidence(cond, label('content-hash'))], { about });
    }
    if (!snap.exists) {
      return contradicted(false, `${path} is absent but expected hash ${want}`, undefined, { about });
    }
    const actual = snap.text !== undefined ? sha256(snap.text) : snap.digest;
    if (!actual) return unknown<boolean>(`no content or hash is known for ${path}`, { about });
    if (actual !== want) {
      return contradicted(false, `hash of ${path} is ${actual}, expected ${want}`, conditionEvidence(cond, label('content-hash'), actual), { about });
    }
    return proven(true, [conditionEvidence(cond, label('content-hash'), actual)], { about });
  }

  if (cond.kind === 'content-contains') {
    const text = typeof cond.text === 'string' ? cond.text : '';
    if (!text) return contradicted(false, `content-contains condition for ${path} has no text`, undefined, { about });
    if (!snap.known) return unknown<boolean>(`no file state for ${path}`, { about });
    if (!snap.exists) return contradicted(false, `${path} is absent`, undefined, { about });
    if (snap.text === undefined) return unknown<boolean>(`only the hash of ${path} is known, not its content`, { about });
    const count = snap.text.split(text).length - 1;
    const want = cond.count;
    const ok = typeof want === 'number' ? count === want : count >= 1;
    if (!ok) {
      const reason = typeof want === 'number'
        ? `${path} contains the requested text ${count} time(s), expected ${want}`
        : `${path} does not contain the requested text`;
      return contradicted(false, reason, conditionEvidence(cond, label('content-contains'), snap.digest), { about });
    }
    return proven(true, [conditionEvidence(cond, label('content-contains'), snap.digest)], { about });
  }

  if (cond.kind === 'content-not-contains') {
    const text = typeof cond.text === 'string' ? cond.text : '';
    if (!text) return contradicted(false, `content-not-contains condition for ${path} has no text`, undefined, { about });
    if (!snap.known) return unknown<boolean>(`no file state for ${path}`, { about });
    if (!snap.exists) return contradicted(false, `${path} is absent`, undefined, { about });
    if (snap.text === undefined) return unknown<boolean>(`only the hash of ${path} is known, not its content`, { about });
    const count = snap.text.split(text).length - 1;
    if (count > 0) {
      return contradicted(false, `${path} still contains the text ${count} time(s)`, conditionEvidence(cond, label('content-not-contains'), snap.digest), { about });
    }
    return proven(true, [conditionEvidence(cond, label('content-not-contains'), snap.digest)], { about });
  }

  return unknown<boolean>(`unknown condition kind: ${String((cond as { kind?: unknown }).kind)}`, { about });
}

/* ------------------------------- derivation ------------------------------ */

function dedupeConditions(list: readonly PlanCondition[]): PlanCondition[] {
  const seen = new Set<string>();
  const out: PlanCondition[] = [];
  for (const cond of list) {
    const key = canonicalJson(cond);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cond);
  }
  return out;
}

function derivePreconditions(ops: readonly Op[]): PlanCondition[] {
  const out: PlanCondition[] = [];
  for (const op of ops) {
    if (op.kind === 'update') {
      if (!op.path || op.unresolved) continue;
      out.push({ kind: 'path-exists', path: op.path });
      for (const h of op.hunks || []) {
        const old = hunkOld(h);
        const nw = hunkNew(h);
        if (!old || old === nw) continue;
        const all = op.replaceAll === true || h.replaceAll === true;
        out.push({
          kind: 'content-contains',
          path: op.path,
          text: old,
          ...(all ? {} : { count: 1 }),
        });
      }
    } else if (op.kind === 'add') {
      out.push({ kind: 'path-absent', path: op.path });
    } else if (op.kind === 'delete') {
      out.push({ kind: 'path-exists', path: op.path });
    } else if (op.kind === 'move') {
      out.push({ kind: 'path-exists', path: op.from });
      out.push({ kind: 'path-absent', path: op.to });
    }
  }
  return dedupeConditions(out);
}

function derivePostconditions(ops: readonly Op[]): PlanCondition[] {
  const out: PlanCondition[] = [];
  for (const op of ops) {
    if (op.kind === 'update') {
      if (!op.path || op.unresolved) continue;
      for (const h of op.hunks || []) {
        const old = hunkOld(h);
        const nw = hunkNew(h);
        if (old === nw) continue;
        if (nw) out.push({ kind: 'content-contains', path: op.path, text: nw });
        if (old && !nw.includes(old)) out.push({ kind: 'content-not-contains', path: op.path, text: old });
      }
    } else if (op.kind === 'add' || op.kind === 'write') {
      out.push({ kind: 'content-hash', path: op.path, sha256: sha256(op.content ?? '') });
    } else if (op.kind === 'delete') {
      out.push({ kind: 'path-absent', path: op.path });
    } else if (op.kind === 'move') {
      out.push({ kind: 'path-absent', path: op.from });
      out.push({ kind: 'path-exists', path: op.to });
    }
  }
  return dedupeConditions(out);
}

function deriveDependencies(ops: readonly Op[]): PlanDependency[] {
  const out: PlanDependency[] = [];
  const seen = new Set<string>();
  const owners = new Map<string, number>();
  ops.forEach((op, index) => {
    const touched = touchedPaths(op);
    if (!touched.complete) return;
    for (const path of touched.paths) {
      const previous = owners.get(path);
      if (previous !== undefined && previous !== index) {
        const dep: PlanDependency = {
          from: { kind: 'op', ref: String(previous) },
          to: { kind: 'op', ref: String(index) },
          reason: `both operations touch ${path}`,
        };
        const key = canonicalJson(dep);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(dep);
        }
      }
      owners.set(path, index);
    }
  });
  return out;
}

function deriveExpectedHashes(ops: readonly Op[], state?: CalculusState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const op of ops) {
    const touched = touchedPaths(op);
    if (!touched.complete) continue;
    for (const path of touched.paths) {
      const snap = snapshotOf(state, path);
      if (!snap.known) continue;
      if (!snap.exists) out[path] = 'absent';
      else if (snap.text !== undefined) out[path] = sha256(snap.text);
      else if (snap.digest) out[path] = snap.digest;
    }
  }
  return out;
}

function buildRollback(ops: readonly Op[], state?: CalculusState): RollbackStrategy {
  if (!ops.length) {
    return {
      kind: 'none',
      steps: [],
      claim: proven(true, [{ kind: 'structural', id: 'empty', note: 'no operations to roll back' }]),
      warnings: [],
    };
  }
  const inverted = invertOps(ops, state);
  const steps: RollbackStep[] = inverted.steps.map((s) => ({
    index: s.index,
    inverse: s.inverse,
    claim: s.claim,
    ...(s.reason ? { reason: s.reason } : {}),
  }));
  const anyInverse = steps.some((s) => s.inverse !== null);
  const complete = steps.every((s) => s.inverse !== null) && inverted.invertible.status === 'proven';
  const kind: RollbackStrategy['kind'] = complete ? 'reverse' : anyInverse ? 'partial' : 'unknown';
  return {
    kind,
    steps,
    // The claim is the full-rollback claim: 'partial' means some inverses exist
    // while the whole plan is not proven reversible (its claim stays unknown or
    // contradicted, never promoted to proven).
    claim: inverted.invertible,
    warnings: inverted.warnings,
  };
}

export interface PlanBuildOptions {
  /** Explicit preconditions; derived from the ops when omitted. */
  preconditions?: readonly PlanCondition[];
  /** Explicit postconditions; derived from the ops when omitted. */
  postconditions?: readonly PlanCondition[];
  dependencies?: readonly PlanDependency[];
  /** Known file state used to derive expected hashes. */
  state?: CalculusState;
  /** Extra expected hashes; merged with the state-derived ones. */
  expectedHashes?: Record<string, string>;
  /** Attach patch certificates (default true). */
  certificates?: boolean;
}

/**
 * Build a serializable plan from operations.
 *
 * The input `ops` are copied as plain JSON-compatible data; the resulting plan
 * carries its canonical digest and can be serialized, compared and re-verified
 * independently.
 */
export function buildPlan(ops: readonly Op[] | null | undefined, options: PlanBuildOptions = {}): PatchPlan {
  const copied: Op[] = (ops || []).map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const preconditions = options.preconditions
    ? dedupeConditions([...options.preconditions])
    : derivePreconditions(copied);
  const postconditions = options.postconditions
    ? dedupeConditions([...options.postconditions])
    : derivePostconditions(copied);
  const dependencies = options.dependencies
    ? options.dependencies.map((d) => ({ from: { ...d.from }, to: { ...d.to }, reason: d.reason }))
    : deriveDependencies(copied);
  const expectedHashes: Record<string, string> = {};
  for (const [path, hash] of Object.entries(deriveExpectedHashes(copied, options.state))) {
    expectedHashes[path] = hash;
  }
  for (const [path, hash] of Object.entries(options.expectedHashes || {})) {
    if (typeof hash === 'string') expectedHashes[path] = hash;
  }
  const rollbackStrategy = buildRollback(copied, options.state);
  const body: Omit<PatchPlan, 'digest'> = {
    version: 1,
    ops: copied,
    preconditions,
    postconditions,
    dependencies,
    expectedHashes,
    rollbackStrategy,
  };
  if (options.certificates !== false) {
    const certificates = buildCertificates(copied);
    body.certificates = certificates;
    body.certificateDigest = certificateDigest(certificates);
  }
  return { ...body, digest: planDigest(body) };
}

/* ------------------------------- verification ----------------------------- */

export interface PlanVerification {
  ok: boolean;
  digest: string;
  faults: string[];
  preconditions: Claim<boolean>;
  postconditions: Claim<boolean>;
  certificates: CertificateReport | null;
  conditionClaims: {
    preconditions: Claim<boolean>[];
    postconditions: Claim<boolean>[];
  };
}

/**
 * Independently verify a plan.
 *
 * Checks:
 *   1. structural shape;
 *   2. digest matches the canonical body;
 *   3. certificates (when present) verify and their digest matches;
 *   4. every precondition/postcondition evaluates to a `proven` claim against
 *      the supplied state. Unknown conditions leave `ok: false` — an unproven
 *      check is never a pass.
 */
export function verifyPlan(
  plan: unknown,
  state?: CalculusState,
  options: { input?: CalculusState; output?: CalculusState } = {},
): PlanVerification {
  const faults: string[] = [];
  const emptyClaim = unknown<boolean>('plan is not structurally valid');
  if (!plan || typeof plan !== 'object') {
    return {
      ok: false, digest: '', faults: ['plan is not an object'],
      preconditions: emptyClaim, postconditions: emptyClaim, certificates: null,
      conditionClaims: { preconditions: [], postconditions: [] },
    };
  }
  const p = plan as PatchPlan;
  if (p.version !== 1) faults.push(`unsupported plan version: ${String(p.version)}`);
  if (!Array.isArray(p.ops)) faults.push('plan.ops is not an array');
  if (!Array.isArray(p.preconditions)) faults.push('plan.preconditions is not an array');
  if (!Array.isArray(p.postconditions)) faults.push('plan.postconditions is not an array');
  if (!Array.isArray(p.dependencies)) faults.push('plan.dependencies is not an array');
  if (!p.expectedHashes || typeof p.expectedHashes !== 'object' || Array.isArray(p.expectedHashes)) {
    faults.push('plan.expectedHashes is not an object');
  }
  if (!p.rollbackStrategy || typeof p.rollbackStrategy !== 'object') faults.push('plan.rollbackStrategy is missing');

  let digest = '';
  if (typeof p.digest !== 'string' || !/^[0-9a-f]{64}$/.test(p.digest)) {
    faults.push('plan.digest is missing or malformed');
  } else {
    const expected = planDigest(p);
    digest = expected;
    if (expected !== p.digest) faults.push(`plan digest mismatch: expected ${expected}, found ${p.digest}`);
  }

  let certificates: CertificateReport | null = null;
  if (p.certificates !== undefined) {
    certificates = verifyCertificates(p.certificates);
    if (!certificates.ok) {
      for (const f of certificates.faults) faults.push(`certificate ${f.index ?? '?'}: ${f.reason || 'invalid'}`);
    } else if (p.certificateDigest !== undefined && p.certificateDigest !== certificates.digest) {
      faults.push(`certificate digest mismatch: expected ${certificates.digest}, found ${String(p.certificateDigest)}`);
    }
  }

  const inputState = options.input ?? state;
  const outputState = options.output;
  const preClaims = (Array.isArray(p.preconditions) ? p.preconditions : [])
    .map((c) => evaluateCondition(c, inputState));
  const postClaims = (Array.isArray(p.postconditions) ? p.postconditions : [])
    .map((c) => evaluateCondition(c, outputState));
  const preconditions = allOf(preClaims);
  const postconditions = allOf(postClaims);
  const ok = faults.length === 0
    && preconditions.status === 'proven'
    && postconditions.status === 'proven';
  if (faults.length === 0 && preconditions.status !== 'proven') {
    faults.push(`preconditions not proven: ${preconditions.status}${preconditions.reason ? ` (${preconditions.reason})` : ''}`);
  }
  if (faults.length === 0 && postconditions.status !== 'proven') {
    faults.push(`postconditions not proven: ${postconditions.status}${postconditions.reason ? ` (${postconditions.reason})` : ''}`);
  }
  return {
    ok,
    digest,
    faults,
    preconditions,
    postconditions,
    certificates,
    conditionClaims: { preconditions: preClaims, postconditions: postClaims },
  };
}

/** True when a verification is a full pass; unknown is never a pass. */
export function planVerified(report: PlanVerification): boolean {
  return report.ok && isKnown(report.preconditions) && isKnown(report.postconditions);
}

/* ------------------------------- optimizer -------------------------------- */

export interface PlanOptimization {
  changed: boolean;
  status: ComposeStatus;
  claim: Claim<boolean>;
  originalDigest: string;
  steps: ComposeResult[];
  warnings: string[];
}

export interface PlanOptimizationResult {
  plan: PatchPlan;
  optimization: PlanOptimization;
}

export interface OptimizePlanOptions {
  /** Current file state; needed to prove the side conditions of reductions. */
  state?: CalculusState;
  /**
   * Carry the original pre/postconditions verbatim instead of re-deriving them
   * for the reduced ops. Off by default: a reduction changes which intermediate
   * conditions are meaningful, so the derived set is the sound default.
   */
  preserveConditions?: boolean;
}

/**
 * Strictly reduce a plan using the patch calculus.
 *
 * Reductions are applied only when every composition step is `proven` (for
 * example, a replace chain A→B→C when the unique-A-before-B side condition is
 * established against the state). Unknown/undefined compositions leave the plan
 * untouched: the optimizer never merges operations on string similarity alone,
 * and it never silently drops an unproven step.
 */
export function optimizePlan(
  plan: PatchPlan | null | undefined,
  options: OptimizePlanOptions = {},
): PlanOptimizationResult {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.ops)) {
    const claim = unknown<boolean>('plan is not structurally valid');
    return {
      plan: plan as PatchPlan,
      optimization: {
        changed: false,
        status: 'undefined',
        claim,
        originalDigest: '',
        steps: [],
        warnings: [claim.reason || 'plan is not structurally valid'],
      },
    };
  }
  const originalDigest = typeof plan.digest === 'string' ? plan.digest : planDigest(plan);
  const sequence = composeSequence(plan.ops, options.state);
  const unchanged = (): PlanOptimizationResult => ({
    plan,
    optimization: {
      changed: false,
      status: sequence.status,
      claim: sequence.claim,
      originalDigest,
      steps: sequence.steps,
      warnings: sequence.warnings,
    },
  });
  if (sequence.status === 'undefined' || sequence.claim.status !== 'proven') {
    return unchanged();
  }
  if (canonicalJson(sequence.ops) === canonicalJson(plan.ops)) {
    return unchanged();
  }
  const rebuilt = buildPlan(sequence.ops, {
    state: options.state,
    expectedHashes: plan.expectedHashes,
    ...(options.preserveConditions
      ? {
        preconditions: plan.preconditions,
        postconditions: plan.postconditions,
        dependencies: plan.dependencies,
      }
      : {}),
    certificates: plan.certificates !== undefined,
  });
  return {
    plan: rebuilt,
    optimization: {
      changed: true,
      status: sequence.status,
      claim: sequence.claim,
      originalDigest,
      steps: sequence.steps,
      warnings: sequence.warnings,
    },
  };
}
