// The claim lattice's value contract: an established claim can still be false,
// and "pass" has to mean "established and not refuted".

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  proven, observed, unknown, contradicted, verify, allOf, anyOf, disjoin, conjoin,
  isPass, isKnown, isEstablished, mustNotPass, invalidated,
} from '../src/claim.js';

const ev = (kind: string, id?: string) => ({ kind, ...(id ? { id } : {}) });

test('D6: a proven false is not a pass', () => {
  const no = proven(false, [ev('check', 'x')]);
  assert.equal(isKnown(no), true, 'it is established…');
  assert.equal(isPass(no), false, '…and refuted');
  assert.equal(mustNotPass(no), true);
});

test('D6: allOf is established but false when a conjunct is false', () => {
  const yes = proven(true, [ev('check', '1')]);
  const no = proven(false, [ev('check', '2')]);
  const both = allOf([yes, no]);
  assert.equal(both.status, 'proven', 'the conjunction is established');
  assert.equal(both.value, false, 'and does not hold');
  assert.equal(isPass(both), false, 'so it must not read as a pass');
  assert.equal(isPass(allOf([yes, yes])), true);
  // An unknown conjunct is unknown, whatever the other values are.
  assert.equal(isPass(allOf([yes, unknown<boolean>('missing')])), false);
});

test('D6: disjoin prefers a true branch over a refuted one', () => {
  const no = proven(false, [ev('check', 'no')]);
  const yes = proven(true, [ev('check', 'yes')]);
  const either = disjoin([no, yes]);
  assert.equal(either.status, 'proven');
  assert.equal(either.value, true);
  assert.equal(isPass(either), true);
  assert.equal(isPass(anyOf([no, yes])), true);
  // All branches refuted is still refuted.
  assert.equal(isPass(disjoin([no, no])), false);
});

test('D6: non-boolean payloads stay passable when established', () => {
  const bytes = observed('file bytes', [ev('tool', 'read')]);
  assert.equal(isPass(bytes), true, '"pass" for a payload means established and not refuted');
  assert.equal(isEstablished(bytes), true);
  assert.equal(isPass(invalidated(bytes, 'changed')), false);
});

test('D6: isEstablished answers "do we know", not "does it hold"', () => {
  const no = proven(false, [ev('check')]);
  assert.equal(isEstablished(no), true);
  assert.equal(isPass(no), false);
  assert.equal(isEstablished(unknown('nothing')), false);
  assert.equal(isEstablished(contradicted(false, 'counterexample')), false);
});

test('D7: verify cannot mint a proven claim with no evidence', () => {
  const bare = verify(unknown<boolean>('untested'), { ok: true });
  assert.equal(bare.status, 'unknown', 'a check that names no evidence proves nothing');
  assert.equal(isPass(bare), false);
  assert.match(bare.reason ?? '', /no evidence/);

  // With evidence it promotes normally, and the evidence is kept.
  const promoted = verify(unknown<boolean>('untested'), { ok: true, value: true, evidence: [ev('check', 'hash')] });
  assert.equal(promoted.status, 'proven');
  assert.equal(promoted.evidence.length, 1);

  // A claim that already carried evidence keeps it.
  const carried = verify(
    { ...unknown<boolean>('untested'), evidence: [ev('observation', 'bytes')] },
    { ok: true, value: true },
  );
  assert.equal(carried.status, 'proven');
});

test('D7: a failing check may contradict without evidence', () => {
  // Contradiction is a refutation, not a claim: it is allowed to be bare.
  const failed = verify(unknown<boolean>('untested'), { ok: false, reason: 'hash differs' });
  assert.equal(failed.status, 'contradicted');
  assert.match(failed.reason ?? '', /hash differs/);
});

test('invariant: every established claim produced by a transition carries evidence', () => {
  const claims = [
    proven(true, [ev('a')]),
    observed(1, [ev('b')]),
    verify(unknown<boolean>('x'), { ok: true, evidence: [ev('c')] }),
    allOf([proven(true, [ev('d')]), observed(true, [ev('e')])]),
    anyOf([proven(true, [ev('f')]), unknown<boolean>('no')]),
    disjoin<boolean>([proven(true, [ev('g')]), unknown<boolean>('no')]),
    conjoin([proven<boolean>(true, [ev('h')]), observed<boolean>(true, [ev('i')])]),
  ];
  for (const claim of claims) {
    if (!isEstablished(claim)) continue;
    assert.ok(claim.evidence.length > 0, `established claim without evidence: ${JSON.stringify(claim)}`);
  }
});
