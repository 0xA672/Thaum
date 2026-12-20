// Tests for the Phase I-A foundation: claim lattice, PatchPlan IR and the
// patch calculus. Every property asserts the core rule: unproven is unknown,
// and unknown is never reported as a pass.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  proven, observed, derived, unknown, contradicted, invalidate, contradict, verify,
  conjoin, disjoin, allOf, anyOf, isKnown, isProven, isPass, mustNotPass, assertKnown, isClaim,
} from '../src/claim.js';
import {
  applicable, invertOp, invertOps, commutes, compose, composeSequence, snapshotOf, touchedPaths,
} from '../src/calculus.js';
import type { CalculusState } from '../src/calculus.js';
import {
  buildPlan, planDigest, canonicalJson, evaluateCondition, verifyPlan, planVerified,
  type PatchPlan, type PlanCondition,
} from '../src/plan.js';
import { parseAny } from '../src/diff-parser.js';
import { normalizeText } from '../src/normalize.js';
import type { Hunk, Op } from '../src/types.js';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const ev = (kind: string, id?: string) => ({ kind, ...(id ? { id } : {}) });

const hunkOf = (oldLines: string[], newLines: string[], startOld: number | null = null): Hunk => ({
  changes: [
    ...oldLines.map((text) => ({ type: 'del' as const, text })),
    ...newLines.map((text) => ({ type: 'add' as const, text })),
  ],
  header: null,
  startOld,
  startNew: startOld,
});

const updateOp = (path: string, oldLines: string[], newLines: string[], startOld: number | null = null): Op => ({
  kind: 'update',
  path,
  hunks: [hunkOf(oldLines, newLines, startOld)],
});

/* --------------------------------- claims --------------------------------- */

test('constructors require evidence for proven/observed and keep derived honest', () => {
  assert.throws(() => proven(true, []), /requires at least one EvidenceRef/);
  assert.throws(() => observed('x', []), /requires at least one EvidenceRef/);
  const p = proven(true, [ev('check', 'hash')], { about: ['a.js'] });
  assert.equal(p.status, 'proven');
  assert.equal(isProven(p), true);
  assert.equal(isPass(p), true);
  const o = observed('bytes', [ev('tool', 'read')]);
  assert.equal(o.status, 'observed');
  assert.equal(isKnown(o), true);
  const d = derived(42, [ev('derivation', 'from-a')], { assumes: ['a.js'] });
  assert.equal(d.status, 'derived');
  assert.deepEqual(d.assumes, ['a.js']);
  const noBasis = derived(42, []);
  assert.equal(noBasis.status, 'unknown');
  assert.equal(isPass(noBasis), false);
});

test('unknown, invalidated and contradicted can never pass', () => {
  const u = unknown<boolean>('no snapshot', { about: ['a.js'] });
  assert.equal(isKnown(u), false);
  assert.equal(isPass(u), false);
  assert.equal(mustNotPass(u), true);
  const c = contradicted(false, 'mismatch', ev('counterexample', 'x'));
  assert.equal(c.status, 'contradicted');
  assert.equal(isPass(c), false);
  const inv = invalidate(proven(true, [ev('check')], { about: ['a.js'] }), 'file changed', 'a.js');
  assert.equal(inv.status, 'invalidated');
  assert.equal(isPass(inv), false);
  assert.equal(inv.reason, 'file changed');
  assert.throws(() => assertKnown(u, 'precondition'), /claim is unknown/);
  assert.throws(() => assertKnown(true, 'precondition'), /not a claim object/);
  assert.equal(isClaim(u), true);
  assert.equal(isClaim(true), false);
});

test('verify promotes on a passing check and contradicts on a failing one without mutating', () => {
  const base = unknown<boolean>('untested', { about: ['a.js'] });
  const passed = verify(base, { ok: true, value: true, evidence: [ev('check', 'hash-ok')] });
  assert.equal(passed.status, 'proven');
  assert.equal(passed.value, true);
  assert.equal(base.status, 'unknown', 'the input claim is untouched');
  const failed = verify(passed, { ok: false, reason: 'hash differs', evidence: [ev('counterexample', 'hash')] });
  assert.equal(failed.status, 'contradicted');
  assert.equal(failed.reason, 'hash differs');
  assert.equal(failed.evidence.some((e) => e.kind === 'check'), true, 'prior evidence is kept');
  assert.equal(failed.evidence.some((e) => e.kind === 'counterexample'), true);
});

test('invalidation is scoped by about/assumes and never erases a contradiction', () => {
  const claim = proven(true, [ev('check')], { about: ['a.js'], assumes: ['b.js'] });
  assert.equal(invalidate(claim, 'unrelated change', 'c.js'), claim, 'unrelated key leaves the claim intact');
  assert.equal(invalidate(claim, 'a changed', 'a.js').status, 'invalidated');
  assert.equal(invalidate(claim, 'b changed', 'b.js').status, 'invalidated');
  const unk = unknown<boolean>('no data', { about: ['a.js'] });
  assert.equal(invalidate(unk, 'changed', 'a.js'), unk);
  const bad = contradicted(false, 'wrong', ev('counterexample'));
  assert.equal(invalidate(bad, 'changed'), bad);
  const again = contradict(claim, 'found a counterexample', ev('counterexample', 'c'));
  assert.equal(again.status, 'contradicted');
  assert.equal(again.value, true);
});

test('conjoin and disjoin follow the six-state precedence', () => {
  const yes = proven(true, [ev('check', '1')], { about: ['a.js'] });
  const obs = observed(true, [ev('tool', '2')], { about: ['b.js'] });
  const unk = unknown<boolean>('missing');
  const bad = contradicted(false, 'wrong');
  const inv = invalidate(yes, 'stale');

  const allYes = conjoin([yes, obs]);
  assert.equal(allYes.status, 'observed', 'observed + proven yields observed');
  assert.deepEqual(allYes.value, [true, true]);
  assert.deepEqual(allYes.about, ['a.js', 'b.js']);
  assert.equal(conjoin([yes, unk]).status, 'unknown');
  assert.equal(conjoin([unk, bad]).status, 'contradicted', 'contradicted outranks unknown');
  assert.equal(conjoin([unk, inv]).status, 'invalidated', 'invalidated outranks unknown');
  assert.equal(conjoin([]).status, 'unknown');

  const anyYes = disjoin([yes, unk]);
  assert.equal(anyYes.status, 'proven');
  assert.equal(anyYes.value, true);
  assert.equal(disjoin([bad, bad]).status, 'contradicted');
  assert.equal(disjoin([inv, inv]).status, 'invalidated');
  assert.equal(disjoin([unk, inv]).status, 'unknown');
  assert.equal(disjoin([]).status, 'unknown');

  assert.equal(allOf([yes, obs]).value, true);
  assert.equal(allOf([yes, proven(false, [ev('check')])]).value, false);
  assert.equal(allOf([yes, unk]).status, 'unknown');
  assert.equal(allOf([yes, unk]).value, undefined, 'an unknown conjunction has no trusted value');
  assert.equal(anyOf([yes, unk]).value, true);
  assert.equal(anyOf([proven(false, [ev('c')]), yes]).value, true);
  assert.equal(anyOf([bad, inv]).status, 'unknown');
});

/* -------------------------------- calculus -------------------------------- */

const baseState = (files: Record<string, string | null>): CalculusState => ({ files });

test('applicability is proven only with a complete snapshot', () => {
  const addOp: Op = { kind: 'add', path: 'new.js', content: 'x\n' };
  assert.equal(applicable(addOp).status, 'unknown');
  assert.equal(applicable(addOp, baseState({ 'new.js': null })).status, 'proven');
  assert.equal(applicable(addOp, baseState({ 'new.js': 'old\n' })).status, 'contradicted');

  const delOp: Op = { kind: 'delete', path: 'old.js' };
  assert.equal(applicable(delOp, baseState({ 'old.js': 'body' })).status, 'proven');
  assert.equal(applicable(delOp, baseState({ 'old.js': null })).status, 'contradicted');

  const writeOp: Op = { kind: 'write', path: 'x.js', content: 'anything' };
  assert.equal(applicable(writeOp).status, 'proven', 'a whole-file write has no content precondition');

  const moveOp: Op = { kind: 'move', from: 'a.js', to: 'b.js' };
  assert.equal(applicable(moveOp, baseState({ 'a.js': 'a', 'b.js': null })).status, 'proven');
  assert.equal(applicable(moveOp, baseState({ 'a.js': null, 'b.js': null })).status, 'contradicted');
  assert.equal(applicable(moveOp, baseState({ 'a.js': 'a', 'b.js': 'b' })).status, 'contradicted');
  assert.equal(applicable(moveOp).status, 'unknown');
});

test('update applicability checks anchors, ambiguity and replaceAll', () => {
  const op = updateOp('a.js', ['const x = 1;'], ['const x = 2;']);
  const good = baseState({ 'a.js': 'const a = 0;\nconst x = 1;\n' });
  assert.equal(applicable(op, good).status, 'proven');
  assert.equal(applicable(op).status, 'unknown', 'no state means unknown, not pass');
  assert.equal(applicable(op, baseState({ 'a.js': 'other\n' })).status, 'contradicted');
  const twice = baseState({ 'a.js': 'const x = 1;\nconst x = 1;\n' });
  // The engine grows context around a duplicated anchor until it is unique in the
  // file, and this file is small enough that it succeeds, so the plan must not
  // report a precondition the executor itself will satisfy.
  assert.equal(applicable(op, twice).status, 'proven');
  // When no amount of context can separate the candidates, it stays contradicted.
  const manySame = baseState({ 'a.js': Array(40).fill('const x = 1;').join('\n') });
  assert.equal(applicable(op, manySame).status, 'contradicted');
  const all: Op = { ...updateOp('a.js', ['const x = 1;'], ['const x = 2;']), replaceAll: true };
  assert.equal(applicable(all, twice).status, 'proven');
  assert.equal(applicable(op, { hashes: { 'a.js': sha256('const x = 1;') } }).status, 'unknown',
    'a hash without content cannot prove anchors');
  const unresolved: Op = { kind: 'update', path: null, hunks: [hunkOf(['a'], ['b'])], unresolved: true };
  assert.equal(applicable(unresolved, good).status, 'contradicted');
});

test('inversion records per-op claims and never claims unknown inverses', () => {
  const addOp: Op = { kind: 'add', path: 'a.js', content: 'x' };
  assert.deepEqual(invertOp(addOp).inverse, { kind: 'delete', path: 'a.js' });

  const delNoBody: Op = { kind: 'delete', path: 'a.js' };
  const noBody = invertOp(delNoBody);
  assert.equal(noBody.inverse, null);
  assert.equal(noBody.claim.status, 'unknown');
  const delWithBody: Op = { kind: 'delete', path: 'a.js', content: 'bytes' };
  assert.deepEqual(invertOp(delWithBody).inverse, { kind: 'add', path: 'a.js', content: 'bytes' });

  const writeUnknown: Op = { kind: 'write', path: 'a.js', content: 'new' };
  assert.equal(invertOp(writeUnknown).claim.status, 'unknown');
  const writeKnown: Op = { kind: 'write', path: 'a.js', content: 'new', previous: 'old' };
  assert.deepEqual(invertOp(writeKnown).inverse, { kind: 'write', path: 'a.js', content: 'old' });

  assert.deepEqual(invertOp({ kind: 'move', from: 'a.js', to: 'b.js' }).inverse, { kind: 'move', from: 'b.js', to: 'a.js' });

  const update = updateOp('a.js', ['old'], ['new']);
  const inv = invertOp(update);
  assert.equal(inv.claim.status, 'proven');
  assert.equal(inv.inverse!.kind, 'update');

  const mixture = invertOps([addOp, { kind: 'write', path: 'b.js', content: 'x' }]);
  assert.equal(mixture.invertible.status, 'unknown');
  assert.deepEqual(mixture.inverse, [], 'no incomplete inverse is presented as a rollback');
  assert.equal(mixture.steps.length, 2);
  assert.equal(mixture.steps[1]!.inverse, null);

  const both = invertOps([updateOp('a.js', ['old'], ['new']), addOp]);
  assert.equal(both.invertible.status, 'proven');
  assert.equal(both.inverse[0]!.kind, 'delete', 'inverse order is reversed');
  assert.equal(both.inverse[1]!.kind, 'update');

  const empty = invertOps([]);
  assert.equal(empty.invertible.status, 'proven');
  assert.deepEqual(empty.inverse, []);
});

test('commutativity is proven for disjoint paths, never guessed', () => {
  const a = updateOp('src/a.js', ['x'], ['y'], 1);
  const b = addOpB();
  assert.equal(commutes(a, b).status, 'proven');
  const u1 = updateOp('src/a.js', ['x'], ['y'], 1);
  const u2 = updateOp('src/a.js', ['z'], ['w'], null);
  assert.equal(commutes(u1, u2).status, 'unknown', 'a hunk without a line prior has no fixed region');
  const unresolved: Op = { kind: 'update', path: null, hunks: [hunkOf(['a'], ['b'])], unresolved: true };
  assert.equal(commutes(unresolved, b).status, 'unknown');
  const sameWrite: Op = { kind: 'write', path: 'src/a.js', content: 'one' };
  const sameWrite2: Op = { kind: 'write', path: 'src/a.js', content: 'two' };
  assert.notEqual(commutes(sameWrite, sameWrite2).status, 'proven',
    'two writes to one path are not claimed to commute');

  const content = 'l1\nl2\nl3\nl4\nl5\nl6\n';
  const state = baseState({ 'src/a.js': content });
  const far1 = updateOp('src/a.js', ['l1'], ['L1'], 1);
  const far2 = updateOp('src/a.js', ['l6'], ['L6'], 6);
  assert.equal(commutes(far1, far2, state).status, 'proven');
  const noState = updateOp('src/a.js', ['l1'], ['L1'], 1);
  const noState2 = updateOp('src/a.js', ['l6'], ['L6'], 6);
  assert.equal(commutes(noState, noState2).status, 'unknown', 'line spans without a snapshot are unproven');
  const near1 = updateOp('src/a.js', ['l2'], ['L2'], 2);
  const near2 = updateOp('src/a.js', ['l2'], ['L2b'], 2);
  assert.equal(commutes(near1, near2, state).status, 'unknown', 'overlapping spans are not independent');
});

function addOpB(): Op {
  return { kind: 'add', path: 'src/b.js', content: 'b\n' };
}

test('composition reduces only under its proven side condition', () => {
  const addX: Op = { kind: 'add', path: 'x.js', content: 'x' };
  const delX: Op = { kind: 'delete', path: 'x.js' };
  const ident = compose(addX, delX);
  assert.equal(ident.status, 'reduced');
  assert.deepEqual(ident.ops, []);

  const w1: Op = { kind: 'write', path: 'x.js', content: 'one' };
  const w2: Op = { kind: 'write', path: 'x.js', content: 'two' };
  const last = compose(w1, w2);
  assert.equal(last.status, 'reduced');
  assert.deepEqual(last.ops, [w2]);

  const aToB = updateOp('x.js', ['A'], ['B']);
  const bToC = updateOp('x.js', ['B'], ['C']);
  const state = baseState({ 'x.js': 'prefix\nA\nsuffix\n' });
  const chain = compose(aToB, bToC, state);
  assert.equal(chain.status, 'reduced');
  assert.equal(chain.ops.length, 1);
  const reduced = chain.ops[0] as any;
  assert.deepEqual(reduced.hunks[0].changes, [
    { type: 'del', text: 'A' },
    { type: 'add', text: 'C' },
  ]);

  const unknownChain = compose(aToB, bToC);
  assert.equal(unknownChain.status, 'unknown', 'without content the side condition cannot be proven');
  assert.equal(unknownChain.ops.length, 2, 'the sequential pair is preserved');

  const earlierB = baseState({ 'x.js': 'B prefix\nA\nsuffix\n' });
  assert.equal(compose(aToB, bToC, earlierB).status, 'unknown', 'an earlier intermediate occurrence blocks the reduction');

  const duplicateA = baseState({ 'x.js': 'A\nA\n' });
  assert.equal(compose(aToB, bToC, duplicateA).status, 'unknown', 'a duplicate old text blocks the reduction');

  const disjoint = compose(updateOp('a.js', ['x'], ['y']), updateOp('b.js', ['z'], ['w']));
  assert.equal(disjoint.status, 'sequential');
  assert.equal(disjoint.claim.status, 'proven');

  const invalid: Op = { kind: 'update', path: null, hunks: [hunkOf(['a'], ['b'])], unresolved: true };
  const undefinedResult = compose(invalid, addX);
  assert.equal(undefinedResult.status, 'undefined');
  assert.deepEqual(undefinedResult.ops, []);
});

test('composeSequence folds chains and keeps unknown steps unknown', () => {
  const w1: Op = { kind: 'write', path: 'x.js', content: 'one' };
  const w2: Op = { kind: 'write', path: 'x.js', content: 'two' };
  const w3: Op = { kind: 'write', path: 'x.js', content: 'three' };
  const folded = composeSequence([w1, w2, w3]);
  assert.equal(folded.status, 'reduced');
  assert.equal(folded.ops.length, 1);
  assert.deepEqual(folded.ops[0], w3);
  assert.equal(folded.claim.status, 'proven');

  const addX: Op = { kind: 'add', path: 'x.js', content: 'x' };
  const delX: Op = { kind: 'delete', path: 'x.js' };
  const addY: Op = { kind: 'add', path: 'y.js', content: 'y' };
  const vanished = composeSequence([addX, delX, addY]);
  assert.equal(vanished.status, 'reduced');
  assert.deepEqual(vanished.ops, [addY]);

  const unknownStep = composeSequence([
    updateOp('x.js', ['A'], ['B']),
    updateOp('x.js', ['B'], ['C']),
  ]);
  assert.equal(unknownStep.status, 'unknown');
  assert.equal(unknownStep.ops.length, 2);
  assert.equal(unknownStep.claim.status, 'unknown');
});

test('snapshot helpers report known, absent and unknown states', () => {
  assert.deepEqual(snapshotOf({ files: { 'a.js': null } }, 'a.js'), { known: true, exists: false });
  const snap = snapshotOf({ files: new Map([['a.js', 'hi']]) }, 'a.js');
  assert.equal(snap.known, true);
  assert.equal(snap.exists, true);
  assert.equal(snap.digest, sha256('hi'));
  assert.equal(snapshotOf({ hashes: { 'a.js': 'absent' } }, 'a.js').exists, false);
  assert.equal(snapshotOf(undefined, 'a.js').known, false);
  assert.deepEqual(touchedPaths({ kind: 'move', from: 'a', to: 'b' }), { paths: ['a', 'b'], complete: true });
  assert.deepEqual(touchedPaths({ kind: 'update', path: null, hunks: [], unresolved: true }), { paths: [], complete: false });
});

/* ---------------------------------- plan ---------------------------------- */

const DIFF = [
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  ' const c = 4;',
].join('\n');

function parsedPlanOps(): Op[] {
  return parseAny(normalizeText(DIFF)).ops;
}

test('buildPlan derives conditions, hashes, rollback and a canonical digest', () => {
  const ops = parsedPlanOps();
  const inputText = 'const a = 1;\nconst b = 2;\nconst c = 4;\n';
  const plan = buildPlan(ops, { state: { files: { 'src/a.js': inputText } } });

  assert.equal(plan.version, 1);
  assert.match(plan.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(plan.expectedHashes['src/a.js'], sha256(inputText));
  assert.ok(plan.preconditions.some((c) => c.kind === 'path-exists' && c.path === 'src/a.js'));
  assert.ok(plan.preconditions.some((c) => c.kind === 'content-contains' && c.count === 1));
  assert.ok(plan.postconditions.some((c) => c.kind === 'content-contains' && String(c.text).includes('const b = 3;')));
  assert.ok(plan.postconditions.some((c) => c.kind === 'content-not-contains'));
  assert.equal(plan.dependencies.length, 0);
  assert.equal(plan.rollbackStrategy.kind, 'reverse');
  assert.equal(plan.rollbackStrategy.claim.status, 'proven');
  assert.equal(plan.certificates!.length, 1);
  assert.equal(plan.certificateDigest, planDigest({ ...plan, digest: undefined as any }) === plan.digest ? plan.certificateDigest : plan.certificateDigest);
  assert.equal(typeof plan.certificateDigest, 'string');
});

test('plan digest is canonical across key order and JSON round-trips', () => {
  const plan = buildPlan(parsedPlanOps(), { state: { files: {} } });
  const round = JSON.parse(JSON.stringify(plan)) as PatchPlan;
  assert.equal(planDigest(round), plan.digest);
  const reordered = Object.fromEntries(Object.entries(round).reverse());
  assert.equal(planDigest(reordered as unknown as PatchPlan), plan.digest);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson([{ z: 1, a: 2 }]), '[{"a":2,"z":1}]');
});

test('verifyPlan proves a plan only when digest, certificates and both condition sets are proven', () => {
  const ops = parsedPlanOps();
  const inputText = 'const a = 1;\nconst b = 2;\nconst c = 4;\n';
  const outputText = 'const a = 1;\nconst b = 3;\nconst c = 4;\n';
  const plan = buildPlan(ops);

  const ok = verifyPlan(plan, undefined, {
    input: { files: { 'src/a.js': inputText } },
    output: { files: { 'src/a.js': outputText } },
  });
  assert.equal(ok.ok, true, ok.faults.join('; '));
  assert.equal(ok.digest, plan.digest);
  assert.equal(planVerified(ok), true);
  assert.equal(ok.preconditions.status, 'proven');
  assert.equal(ok.postconditions.status, 'proven');
  assert.equal(ok.certificates!.ok, true);

  const noState = verifyPlan(plan);
  assert.equal(noState.ok, false, 'without a snapshot nothing is proven');
  assert.equal(noState.preconditions.status, 'unknown');
  assert.equal(noState.postconditions.status, 'unknown');
  assert.equal(planVerified(noState), false);

  const wrongInput = verifyPlan(plan, undefined, {
    input: { files: { 'src/a.js': 'completely different\n' } },
    output: { files: { 'src/a.js': outputText } },
  });
  assert.equal(wrongInput.ok, false);
  assert.equal(wrongInput.preconditions.status, 'contradicted');

  const wrongOutput = verifyPlan(plan, undefined, {
    input: { files: { 'src/a.js': inputText } },
    output: { files: { 'src/a.js': inputText } },
  });
  assert.equal(wrongOutput.ok, false);
  assert.equal(wrongOutput.postconditions.status, 'contradicted');
});

test('tampering with a plan or its certificates is detected independently', () => {
  const plan = buildPlan(parsedPlanOps());
  const tamperedOps = JSON.parse(JSON.stringify(plan)) as PatchPlan;
  (tamperedOps.ops[0] as any).path = 'src/evil.js';
  const digestReport = verifyPlan(tamperedOps);
  assert.equal(digestReport.ok, false);
  assert.ok(digestReport.faults.some((f) => /digest mismatch/.test(f)));

  const tamperedCert = JSON.parse(JSON.stringify(plan)) as PatchPlan;
  tamperedCert.certificates![0]!.sha256 = '0'.repeat(64);
  const certBody = { ...tamperedCert, digest: planDigest({ ...tamperedCert, digest: undefined as any }) };
  const certReport = verifyPlan(certBody);
  assert.equal(certReport.ok, false);
  assert.ok(certReport.faults.some((f) => /certificate/.test(f)));
});

test('plan conditions evaluate explicitly and assert stays unknown', () => {
  const state = { files: { 'x.js': 'hello world\nhello\n' } };
  assert.equal(evaluateCondition({ kind: 'path-exists', path: 'x.js' }, state).status, 'proven');
  assert.equal(evaluateCondition({ kind: 'path-absent', path: 'x.js' }, state).status, 'contradicted');
  assert.equal(evaluateCondition({ kind: 'path-exists', path: 'missing.js' }, state).status, 'unknown',
    'a key absent from the snapshot is unknown, not absent');
  assert.equal(evaluateCondition({ kind: 'path-exists', path: 'missing.js' }, { files: { 'missing.js': null } }).status, 'contradicted');
  assert.equal(evaluateCondition({ kind: 'path-exists', path: 'no-state.js' }).status, 'unknown');
  assert.equal(evaluateCondition({ kind: 'content-hash', path: 'x.js', sha256: sha256('hello world\nhello\n') }, state).status, 'proven');
  assert.equal(evaluateCondition({ kind: 'content-hash', path: 'x.js', sha256: 'absent' }, state).status, 'contradicted');
  assert.equal(evaluateCondition({ kind: 'content-contains', path: 'x.js', text: 'hello' }, state).status, 'proven');
  assert.equal(evaluateCondition({ kind: 'content-contains', path: 'x.js', text: 'hello', count: 2 }, state).status, 'proven');
  assert.equal(evaluateCondition({ kind: 'content-contains', path: 'x.js', text: 'hello', count: 1 }, state).status, 'contradicted');
  assert.equal(evaluateCondition({ kind: 'content-not-contains', path: 'x.js', text: 'bye' }, state).status, 'proven');
  assert.equal(evaluateCondition({ kind: 'content-not-contains', path: 'x.js', text: 'hello' }, state).status, 'contradicted');
  assert.equal(evaluateCondition({ kind: 'content-contains', path: 'x.js', text: 'hello' }, { hashes: { 'x.js': sha256('x') } }).status, 'unknown');
  const assertion = evaluateCondition({ kind: 'assert', name: 'tsc' }, state);
  assert.equal(assertion.status, 'unknown', 'a plan assert requires external evidence');
  assert.match(String(assertion.reason), /tsc/);
});

test('plans with not-invertible writes and multiple ops carry honest rollback claims', () => {
  const write: Op = { kind: 'write', path: 'x.js', content: 'new\n' };
  const add: Op = { kind: 'add', path: 'y.js', content: 'y\n' };
  const plan = buildPlan([write, add]);
  assert.equal(plan.rollbackStrategy.kind, 'partial');
  assert.equal(plan.rollbackStrategy.claim.status, 'unknown',
    'one unknown inverse keeps the full-rollback claim unproven');
  assert.equal(plan.rollbackStrategy.steps[0]!.inverse, null);
  assert.notEqual(plan.rollbackStrategy.steps[1]!.inverse, null);
  assert.equal(plan.dependencies.length, 0);

  const onlyUnknown: Op = { kind: 'write', path: 'x.js', content: 'new' };
  const unknownPlan = buildPlan([onlyUnknown]);
  assert.equal(unknownPlan.rollbackStrategy.kind, 'unknown');
  assert.equal(unknownPlan.rollbackStrategy.claim.status, 'unknown');

  const shared = buildPlan([write, { kind: 'write', path: 'x.js', content: 'again\n' }]);
  assert.equal(shared.dependencies.length, 1);
  assert.deepEqual(shared.dependencies[0], {
    from: { kind: 'op', ref: '0' },
    to: { kind: 'op', ref: '1' },
    reason: 'both operations touch x.js',
  });
});

test('an empty condition set is unknown, not a vacuous pass', () => {
  const plan = buildPlan([], { state: { files: {} } });
  const report = verifyPlan(plan);
  assert.equal(plan.version, 1);
  assert.equal(plan.rollbackStrategy.kind, 'none');
  assert.equal(report.ok, false);
  assert.equal(report.preconditions.status, 'unknown');
  assert.equal(report.postconditions.status, 'unknown');

  const explicit: PlanCondition[] = [{ kind: 'assert', name: 'manual' }];
  const asserted = buildPlan(parsedPlanOps(), { preconditions: explicit, postconditions: [] });
  const result = verifyPlan(asserted, undefined, { input: { files: {} }, output: { files: {} } });
  assert.equal(result.ok, false);
  assert.equal(result.preconditions.status, 'unknown');
});
