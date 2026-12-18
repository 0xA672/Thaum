// Tests for Phase I-B: conflict algebra, language provider, refactoring algebra
// and the strict plan optimizer. Every test asserts the central rule: an
// unproven relation or transform is `unknown`, never a pass.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { packageRoot } from '../src/paths.js';
import {
  analyzeOpPair, comparePatches, buildDependencyGraph, graphDependencies,
  composePatches, composeOpLists,
  type PatchSet,
} from '../src/conflict.js';
import { createTypescriptProvider, defaultRegistry, ProviderRegistry } from '../src/lang-provider.js';
import {
  renameSymbol, extractFunction, inlineFunction, composeRefactors,
  verifyRefactorCertificate, refactorCertificateHash,
} from '../src/refactor.js';
import { buildPlan, optimizePlan, verifyPlan } from '../src/plan.js';
import { parseAny } from '../src/diff-parser.js';
import { normalizeText } from '../src/normalize.js';
import type { Op } from '../src/types.js';

const ROOT = packageRoot();

const updateOp = (path: string, oldLines: string[], newLines: string[], startOld: number | null = null): Op => ({
  kind: 'update',
  path,
  hunks: [{
    changes: [
      ...oldLines.map((text) => ({ type: 'del' as const, text })),
      ...newLines.map((text) => ({ type: 'add' as const, text })),
    ],
    header: null,
    startOld,
    startNew: startOld,
  }],
});

const patch = (id: string, ops: Op[]): PatchSet => ({ id, ops });

/* ------------------------------ conflict algebra -------------------------- */

test('disjoint paths are proven independent and compose without conflict', () => {
  const a = updateOp('src/a.js', ['x'], ['y'], 1);
  const b = updateOp('src/b.js', ['z'], ['w'], 1);
  const pair = analyzeOpPair(a, b);
  assert.equal(pair.relation, 'independent');
  assert.equal(pair.compatible, true);
  assert.equal(pair.claim.status, 'proven');
  assert.deepEqual(pair.witnesses, []);

  const p1 = patch('p1', [a]);
  const p2 = patch('p2', [b]);
  const cmp = comparePatches(p1, p2);
  assert.equal(cmp.compatible, true);
  const composed = composePatches([p1, p2]);
  assert.equal(composed.status, 'composed');
  assert.equal(composed.ops.length, 2);
  assert.deepEqual(composed.order, ['p1', 'p2']);
  assert.equal(composed.claim.status, 'proven');
});

test('overlapping update ranges produce a range witness and block composition', () => {
  const u1 = updateOp('x.js', ['l1', 'l2'], ['L1', 'L2'], 1);
  const u2 = updateOp('x.js', ['l2'], ['l2b'], 2);
  const pair = analyzeOpPair(u1, u2);
  assert.equal(pair.relation, 'conflicting');
  assert.equal(pair.compatible, false);
  assert.equal(pair.witnesses.length, 1);
  const witness = pair.witnesses[0]!;
  assert.equal(witness.kind, 'overlapping-range');
  assert.equal(witness.path, 'x.js');
  assert.deepEqual(witness.range, [2, 2]);
  assert.match(witness.reason, /overlapping line spans/);
  assert.equal(pair.claim.status, 'contradicted');

  const composed = composePatches([patch('a', [u1]), patch('b', [u2])]);
  assert.equal(composed.status, 'conflict');
  assert.deepEqual(composed.ops, []);
  assert.equal(composed.witnesses.length, 1);
});

test('same old text without line priors is a same-region-text conflict', () => {
  const u1 = updateOp('x.js', ['same'], ['one']);
  const u2 = updateOp('x.js', ['same'], ['two']);
  const pair = analyzeOpPair(u1, u2);
  assert.equal(pair.relation, 'conflicting');
  assert.equal(pair.witnesses[0]!.kind, 'same-region-text');
  assert.equal(pair.compatible, false);
});

test('same-path disjoint ranges commute only when the snapshot proves it', () => {
  const content = 'l1\nl2\nl3\nl4\nl5\nl6\n';
  const state = { files: { 'x.js': content } };
  const u1 = updateOp('x.js', ['l1'], ['L1'], 1);
  const u2 = updateOp('x.js', ['l6'], ['L6'], 6);
  const proven = analyzeOpPair(u1, u2, state);
  assert.equal(proven.relation, 'commute');
  assert.equal(proven.compatible, true);
  const noState = analyzeOpPair(u1, u2);
  assert.equal(noState.relation, 'unknown');
  assert.equal(noState.compatible, false, 'unproven interaction is never compatible');
  const replaceAll: Op = { ...updateOp('x.js', ['l1'], ['L1'], 1), replaceAll: true };
  assert.equal(analyzeOpPair(replaceAll, u2, state).relation, 'unknown');
});

test('whole-file and lifetime collisions produce named witnesses', () => {
  const add: Op = { kind: 'add', path: 'x.js', content: 'a' };
  const add2: Op = { kind: 'add', path: 'x.js', content: 'b' };
  assert.equal(analyzeOpPair(add, add2).witnesses[0]!.kind, 'path-collision');

  const del: Op = { kind: 'delete', path: 'x.js' };
  assert.equal(analyzeOpPair(del, del).witnesses[0]!.kind, 'double-delete');

  const w1: Op = { kind: 'write', path: 'x.js', content: 'same' };
  const w2: Op = { kind: 'write', path: 'x.js', content: 'same' };
  assert.equal(analyzeOpPair(w1, w2).relation, 'commute');
  const w3: Op = { kind: 'write', path: 'x.js', content: 'different' };
  const ww = analyzeOpPair(w1, w3);
  assert.equal(ww.relation, 'conflicting');
  assert.equal(ww.witnesses[0]!.kind, 'whole-file-write');

  const edit = updateOp('x.js', ['a'], ['b']);
  assert.equal(analyzeOpPair(w1, edit).witnesses[0]!.kind, 'whole-file-write');
  assert.equal(analyzeOpPair(add, edit).witnesses[0]!.kind, 'path-lifetime');
  assert.equal(analyzeOpPair(del, edit).witnesses[0]!.kind, 'path-lifetime');

  const move: Op = { kind: 'move', from: 'a.js', to: 'b.js' };
  const editB = updateOp('b.js', ['a'], ['b']);
  const mm = analyzeOpPair(move, editB);
  assert.equal(mm.witnesses[0]!.kind, 'move-collision');
  assert.equal(mm.compatible, false);
});

test('an unresolved operation makes the pair unknown rather than compatible', () => {
  const unresolved: Op = {
    kind: 'update', path: null, unresolved: true,
    hunks: [{ changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'b' }], header: null, startOld: null, startNew: null }],
  };
  const other = updateOp('x.js', ['a'], ['b']);
  const pair = analyzeOpPair(unresolved, other);
  assert.equal(pair.relation, 'unknown');
  assert.equal(pair.compatible, false);
  assert.equal(pair.claim.status, 'unknown');
});

test('dependency graph records edges, witnesses and only non-conflicting dependencies', () => {
  const content = 'l1\nl2\nl3\nl4\nl5\nl6\n';
  const state = { files: { 'x.js': content } };
  const p1 = patch('p1', [updateOp('x.js', ['l1'], ['L1'], 1)]);
  const p2 = patch('p2', [updateOp('x.js', ['l6'], ['L6'], 6)]);
  const p3 = patch('p3', [updateOp('x.js', ['l1', 'l2'], ['Z1', 'Z2'], 1)]);
  const graph = buildDependencyGraph([p1, p2, p3], state);
  assert.deepEqual(graph.nodes, ['p1', 'p2', 'p3']);
  assert.equal(graph.edges.length, 3);
  const commuteEdge = graph.edges.find((e) => e.from === 'p1' && e.to === 'p2')!;
  assert.equal(commuteEdge.relation, 'commute');
  const conflictEdges = graph.edges.filter((e) => e.relation === 'conflicting');
  assert.equal(conflictEdges.length, 1, 'p1 and p3 overlap on lines 1-2; p2 is on line 6');
  assert.equal(conflictEdges[0]!.from, 'p1');
  assert.equal(conflictEdges[0]!.to, 'p3');
  assert.ok(conflictEdges.every((e) => e.witnesses.length > 0));
  assert.equal(graph.conflicts.length, 1);
  assert.equal(graph.claim.status, 'contradicted', 'a conflicting graph claim is contradicted, not compatible');

  const deps = graphDependencies(graph);
  assert.equal(deps.length, 2, 'the two proven-commuting edges become dependencies');
  assert.ok(deps.some((d) => d.from.ref === 'p1' && d.to.ref === 'p2'));
  assert.ok(deps.some((d) => d.from.ref === 'p2' && d.to.ref === 'p3'));
});

test('composePatches refuses unknown pairs and composeOpLists folds chains', () => {
  const p1 = patch('p1', [updateOp('x.js', ['A'], ['B'])]);
  const p2 = patch('p2', [updateOp('x.js', ['B'], ['C'])]);
  const noState = composePatches([p1, p2]);
  assert.equal(noState.status, 'unknown');
  assert.deepEqual(noState.ops, []);

  const state = { files: { 'x.js': 'prefix\nA\nsuffix\n' } };
  const folded = composeOpLists(p1.ops as Op[], p2.ops as Op[], state);
  assert.equal(folded.status, 'composed');
  assert.equal(folded.ops.length, 1);
  assert.deepEqual(
    (folded.ops[0] as any).hunks[0].changes.map((c: any) => `${c.type}:${c.text}`),
    ['del:A', 'add:C'],
  );
  const w1: Op = { kind: 'write', path: 'x.js', content: 'one' };
  const w2: Op = { kind: 'write', path: 'x.js', content: 'two' };
  const foldedWrites = composeOpLists([w1], [w2]);
  assert.equal(foldedWrites.ops.length, 1);
  assert.deepEqual(foldedWrites.ops[0], w2);
});

/* ------------------------------ language provider ------------------------- */

const SAMPLE_TS = [
  'const alpha = 1;',
  'export function compute(x) {',
  '  const alpha = x + 1;',
  '  // alpha comment',
  '  const s = "alpha string";',
  '  return alpha + compute(alpha) + obj.alpha;',
  '}',
  'class Box {',
  '  run() { return 1; }',
  '}',
  'import { foo as bar } from "./m.js";',
  'const out = { alpha, bar };',
  'const arrow = (z) => z + 1;',
].join('\n');

test('typescript provider finds declarations, scopes, references and import aliases', () => {
  const provider = createTypescriptProvider();
  const analysis = provider.analyze([{ path: 'a.ts', text: SAMPLE_TS }]);
  const syms = analysis.symbols.map((s) => `${s.name}:${s.kind}:${s.parent ?? '-'}:${s.line}`);
  assert.ok(syms.includes('alpha:variable:-:1'));
  assert.ok(syms.includes('compute:function:-:2'));
  assert.ok(syms.includes('alpha:variable:compute:3'));
  assert.ok(syms.includes('Box:class:-:8'));
  assert.ok(syms.includes('run:method:Box:9'));
  assert.ok(syms.includes('bar:import:-:11'), 'the local binding of `foo as bar` is bar');
  assert.ok(!syms.some((s) => s.startsWith('foo:')), 'the imported name is not a local declaration');
  assert.ok(syms.includes('out:variable:-:12'));
  assert.ok(syms.includes('z:variable:<arrow>:13'));

  const refs = analysis.references;
  const alphaDecl = refs.filter((r) => r.name === 'alpha' && r.kind === 'declaration');
  assert.equal(alphaDecl.length, 2);
  assert.equal(refs.some((r) => r.name === 'alpha' && r.kind === 'property' && r.line === 6), true);
  assert.equal(refs.some((r) => r.name === 'alpha' && r.kind === 'shorthand' && r.line === 12), true);
  assert.equal(refs.some((r) => r.name === 'alpha' && (r.line === 4 || r.line === 5)), false,
    'alpha inside the comment and the string literal is not a reference');
  assert.equal(refs.some((r) => r.name === 'comment' || r.name === 'string'), false,
    'comment and string contents are never tokenized as identifiers');
  assert.equal(refs.some((r) => r.name === 'x' && r.kind === 'declaration'), true, 'parameters are declarations');
  assert.equal(analysis.warnings.length, 0);
});

test('provider warns on opaque templates and destructuring, and validates names', () => {
  const provider = createTypescriptProvider();
  const text = 'const alpha = 1;\nconst t = `${alpha}`;\nconst { a, b } = obj;\n';
  const analysis = provider.analyze([{ path: 't.ts', text }]);
  assert.ok(analysis.warnings.some((w) => /template literal interpolation/.test(w)));
  assert.ok(analysis.warnings.some((w) => /destructuring declaration/.test(w)));
  assert.equal(provider.validateName('ok').ok, true);
  assert.equal(provider.validateName('class').ok, false);
  assert.equal(provider.validateName('bad-name').ok, false);

  const reg = new ProviderRegistry();
  reg.register(provider);
  assert.equal(reg.forFile('src/a.ts')!.id, 'typescript');
  assert.equal(reg.forFile('src/a.py'), null);
  assert.equal(defaultRegistry().get('typescript')!.id, 'typescript');
});

/* --------------------------------- refactor ------------------------------- */

test('renameSymbol proves a non-exported rename and emits a verifiable certificate', () => {
  const files = {
    'src/a.ts': [
      'const alpha = 1;',
      'function compute(x) { return x + alpha; }',
      'const total = compute(2);',
    ].join('\n'),
  };
  const result = renameSymbol({ transform: 'rename', files, file: 'src/a.ts', from: 'alpha', to: 'beta' });
  assert.equal(result.status, 'proven');
  assert.equal(result.claim.status, 'proven');
  assert.equal(result.files.get('src/a.ts'), [
    'const beta = 1;',
    'function compute(x) { return x + beta; }',
    'const total = compute(2);',
  ].join('\n'));
  assert.equal(result.ops.length, 1);
  const op = result.ops[0] as any;
  assert.equal(op.kind, 'write');
  assert.equal(op.previous, files['src/a.ts']);
  assert.equal(result.inverseClaim.status, 'proven');
  assert.equal(result.inverse.length, 1);
  assert.equal((result.inverse[0] as any).content, files['src/a.ts']);

  const verified = verifyRefactorCertificate(result.certificate, { input: files, output: result.files });
  assert.equal(verified.ok, true, verified.faults.join('; '));
  assert.equal(verified.sha256, result.certificate.sha256);
  assert.equal(result.certificate.sha256, refactorCertificateHash(result.certificate));
  assert.equal(result.certificate.certificates.length, 1);

  const tampered = JSON.parse(JSON.stringify(result.certificate));
  tampered.transform = 'inline';
  assert.equal(verifyRefactorCertificate(tampered).ok, false);
  const wrongOutput = verifyRefactorCertificate(result.certificate, { output: { 'src/a.ts': 'changed' } });
  assert.equal(wrongOutput.ok, false);
  assert.ok(wrongOutput.faults.some((f) => /hash mismatch/.test(f)));
});

test('renameSymbol refuses ambiguous or unsafe situations as unknown/rejected', () => {
  const base = 'const alpha = 1;\nconst use = alpha + 1;\n';
  const exported = renameSymbol({
    transform: 'rename', files: { 'a.ts': 'export const alpha = 1;\n' }, file: 'a.ts', from: 'alpha', to: 'beta',
  });
  assert.equal(exported.status, 'unknown');
  assert.match(exported.reasons.join(' '), /exported/);
  const allowed = renameSymbol({
    transform: 'rename', files: { 'a.ts': 'export const alpha = 1;\n' }, file: 'a.ts',
    from: 'alpha', to: 'beta', allowExported: true,
  });
  assert.equal(allowed.status, 'proven');

  const shadowed = renameSymbol({
    transform: 'rename',
    files: { 'a.ts': 'const alpha = 1;\nfunction f(alpha) { return alpha; }\n' },
    file: 'a.ts', from: 'alpha', to: 'beta',
  });
  assert.equal(shadowed.status, 'unknown');
  assert.match(shadowed.reasons.join(' '), /another declaration/);

  const collision = renameSymbol({
    transform: 'rename', files: { 'a.ts': `${base}const beta = 2;\n` }, file: 'a.ts', from: 'alpha', to: 'beta',
  });
  assert.equal(collision.status, 'rejected');
  assert.match(collision.reasons.join(' '), /already declared/);

  const badName = renameSymbol({
    transform: 'rename', files: { 'a.ts': base }, file: 'a.ts', from: 'alpha', to: 'class',
  });
  assert.equal(badName.status, 'rejected');

  const sameName = renameSymbol({
    transform: 'rename', files: { 'a.ts': base }, file: 'a.ts', from: 'alpha', to: 'alpha',
  });
  assert.equal(sameName.status, 'rejected');

  const shorthand = renameSymbol({
    transform: 'rename', files: { 'a.ts': 'const alpha = 1;\nconst o = { alpha };\n' }, file: 'a.ts',
    from: 'alpha', to: 'beta',
  });
  assert.equal(shorthand.status, 'unknown');
  assert.match(shorthand.reasons.join(' '), /shorthand/);

  const missing = renameSymbol({
    transform: 'rename', files: { 'a.ts': base }, file: 'a.ts', from: 'nope', to: 'beta',
  });
  assert.equal(missing.status, 'rejected');

  const warned = renameSymbol({
    transform: 'rename', files: { 'a.ts': 'const alpha = 1;\nconst t = `${alpha}`;\n' }, file: 'a.ts',
    from: 'alpha', to: 'beta',
  });
  assert.equal(warned.status, 'unknown');
  assert.match(warned.reasons.join(' '), /analysis warnings/);
});

test('extractFunction proves safe extraction with explicit params and refuses unsafe regions', () => {
  const files = {
    'src/b.js': ['const x = 1;', 'const y = 2;', 'const z = x + y;', 'console.log(z);'].join('\n'),
  };
  const good = extractFunction({
    transform: 'extract', files, file: 'src/b.js', startLine: 3, endLine: 4, name: 'logSum', params: ['x', 'y'],
  });
  assert.equal(good.status, 'proven', good.reasons.join('; '));
  const out = good.files.get('src/b.js')!;
  assert.match(out, /logSum\(x, y\);/);
  assert.match(out, /function logSum\(x, y\) \{/);
  assert.match(out, /const z = x \+ y;\n  console\.log\(z\);/);
  assert.equal(verifyRefactorCertificate(good.certificate, { input: files, output: good.files }).ok, true);

  // Locals declared inside the region cannot escape into the remaining file.
  const escaped = extractFunction({
    transform: 'extract', files, file: 'src/b.js', startLine: 1, endLine: 2, name: 'init', params: [],
  });
  assert.equal(escaped.status, 'unknown');
  assert.match(escaped.reasons.join(' '), /referenced outside/);

  // Free identifiers must be listed as params.
  const free = extractFunction({
    transform: 'extract', files, file: 'src/b.js', startLine: 3, endLine: 4, name: 'logSum', params: [],
  });
  assert.equal(free.status, 'unknown');
  assert.match(free.reasons.join(' '), /free identifier/);

  const returns = extractFunction({
    transform: 'extract', files: { 'c.js': 'function f() { const x = 1; return x; }\n' },
    file: 'c.js', startLine: 1, endLine: 1, name: 'g', params: [],
  });
  assert.equal(returns.status, 'unknown');
  assert.match(returns.reasons.join(' '), /return/);

  const unbalanced = extractFunction({
    transform: 'extract', files: { 'd.js': 'if (x) {\n  y();\n}\n' },
    file: 'd.js', startLine: 1, endLine: 2, name: 'g', params: ['x', 'y'],
  });
  assert.equal(unbalanced.status, 'unknown');

  const collision = extractFunction({
    transform: 'extract', files, file: 'src/b.js', startLine: 3, endLine: 4, name: 'x', params: ['x'],
  });
  assert.equal(collision.status, 'rejected');
});

test('inlineFunction inlines a zero-parameter single-return function and refuses unsafe cases', () => {
  const files = {
    'src/c.js': ['function twice() { return 2 * 21; }', 'const answer = twice();', 'console.log(answer);'].join('\n'),
  };
  const result = inlineFunction({ transform: 'inline', files, file: 'src/c.js', name: 'twice' });
  assert.equal(result.status, 'proven', result.reasons.join('; '));
  assert.equal(result.files.get('src/c.js'), 'const answer = (2 * 21);\nconsole.log(answer);');
  assert.equal(verifyRefactorCertificate(result.certificate, { input: files, output: result.files }).ok, true);
  assert.equal(result.inverseClaim.status, 'proven');

  const withParam = inlineFunction({
    transform: 'inline', files: { 'c.js': 'function f(a) { return a; }\nconst v = f(1);\n' },
    file: 'c.js', name: 'f',
  });
  assert.equal(withParam.status, 'unknown');

  const asyncFn = inlineFunction({
    transform: 'inline', files: { 'c.js': 'async function f() { return 1; }\nconst v = f();\n' },
    file: 'c.js', name: 'f',
  });
  assert.equal(asyncFn.status, 'unknown');

  const exported = inlineFunction({
    transform: 'inline', files: { 'c.js': 'export function f() { return 1; }\nconst v = f();\n' },
    file: 'c.js', name: 'f',
  });
  assert.equal(exported.status, 'unknown');

  const multiple = inlineFunction({
    transform: 'inline', files: { 'c.js': 'function f() { return 1; }\nconst a = f();\nconst b = f();\n' },
    file: 'c.js', name: 'f',
  });
  assert.equal(multiple.status, 'unknown');
  assert.match(multiple.reasons.join(' '), /reference/);
});

test('composeRefactors chains transforms and stops on the first unproven step', () => {
  const files = { 'src/d.js': 'function foo() { return 1; }\nconst a = foo();\n' };
  const composed = composeRefactors([
    { kind: 'rename', request: { transform: 'rename', files, file: 'src/d.js', from: 'foo', to: 'bar' } },
    { kind: 'rename', request: { transform: 'rename', files, file: 'src/d.js', from: 'bar', to: 'baz' } },
  ]);
  assert.equal(composed.status, 'proven');
  assert.equal(composed.steps.length, 2);
  assert.equal(composed.files.get('src/d.js'), 'function baz() { return 1; }\nconst a = baz();\n');
  assert.equal(composed.ops.length, 1);
  assert.equal(composed.inverseClaim.status, 'proven');

  const broken = composeRefactors([
    { kind: 'rename', request: { transform: 'rename', files, file: 'src/d.js', from: 'foo', to: 'bar' } },
    { kind: 'rename', request: { transform: 'rename', files, file: 'src/d.js', from: 'missing', to: 'baz' } },
  ]);
  assert.equal(broken.status, 'rejected');
  assert.equal(broken.steps.length, 2);
});

/* ------------------------------ plan optimizer ----------------------------- */

const chainOne = ['--- a/x.js', '+++ b/x.js', '@@ -1,3 +1,3 @@', ' prefix', '-A', '+B', ' suffix'].join('\n');
const chainTwo = ['--- a/x.js', '+++ b/x.js', '@@ -1,3 +1,3 @@', ' prefix', '-B', '+C', ' suffix'].join('\n');

test('optimizePlan reduces a proven replace chain and preserves context and digest', () => {
  const ops = [
    ...parseAny(normalizeText(chainOne)).ops,
    ...parseAny(normalizeText(chainTwo)).ops,
  ];
  const input = { files: { 'x.js': 'prefix\nA\nsuffix\n' } };
  const plan = buildPlan(ops, { state: input });
  const originalDigest = plan.digest;
  const optimized = optimizePlan(plan, { state: input });
  assert.equal(optimized.optimization.changed, true);
  assert.equal(optimized.optimization.status, 'reduced');
  assert.equal(optimized.optimization.claim.status, 'proven');
  assert.equal(optimized.optimization.originalDigest, originalDigest);
  assert.equal(plan.digest, originalDigest, 'the input plan is not mutated');
  assert.equal(optimized.plan.ops.length, 1);
  assert.deepEqual(
    (optimized.plan.ops[0] as any).hunks[0].changes.map((c: any) => `${c.type}:${c.text}`),
    ['ctx:prefix', 'del:A', 'add:C', 'ctx:suffix'],
  );
  assert.notEqual(optimized.plan.digest, originalDigest);
  const check = verifyPlan(optimized.plan, undefined, {
    input,
    output: { files: { 'x.js': 'prefix\nC\nsuffix\n' } },
  });
  assert.equal(check.ok, true, check.faults.join('; '));
});

test('optimizePlan keeps the plan unchanged when the side condition is unproven', () => {
  const ops = [
    ...parseAny(normalizeText(chainOne)).ops,
    ...parseAny(normalizeText(chainTwo)).ops,
  ];
  const input = { files: { 'x.js': 'prefix\nA\nsuffix\n' } };
  const plan = buildPlan(ops, { state: input });

  const noState = optimizePlan(plan);
  assert.equal(noState.optimization.changed, false);
  assert.equal(noState.optimization.claim.status, 'unknown');
  assert.equal(noState.plan, plan);

  const earlier = { files: { 'x.js': 'prefix\nB\nsuffix\n' } };
  const blocked = optimizePlan(plan, { state: earlier });
  assert.equal(blocked.optimization.changed, false);
  assert.notEqual(blocked.optimization.claim.status, 'proven');
  assert.equal(blocked.plan, plan);

  const duplicate = { files: { 'x.js': 'prefix\nA\nsuffix\nprefix\nA\nsuffix\n' } };
  const dup = optimizePlan(plan, { state: duplicate });
  assert.equal(dup.optimization.changed, false);
  assert.notEqual(dup.optimization.claim.status, 'proven');
});

/* ---------------------------------- CLI ----------------------------------- */

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'thaum-phase1b-'));
}

test('CLI plan, conflict and refactor commands read and write through the new modules', () => {
  const root = tempRoot();
  const cli = join(ROOT, 'dist', 'src', 'cli.js');
  writeFileSync(join(root, 'x.js'), 'prefix\nA\nsuffix\n');
  writeFileSync(join(root, 'one.diff'), chainOne);
  writeFileSync(join(root, 'two.diff'), chainTwo);
  writeFileSync(join(root, 'r.ts'), 'const alpha = 1;\nfunction f(x) { return x + alpha; }\n');

  const planRun = spawnSync(process.execPath, [cli, 'plan', join(root, 'one.diff'), '--root', root, '--optimize', '--json'], {
    encoding: 'utf8', cwd: ROOT,
  });
  assert.equal(planRun.status, 0, planRun.stderr);
  const planJson = JSON.parse(planRun.stdout);
  assert.match(planJson.plan.digest, /^[0-9a-f]{64}$/);
  assert.ok(planJson.plan.preconditions.length >= 1);
  assert.ok(planJson.plan.rollbackStrategy.kind === 'reverse');
  assert.equal(planJson.optimization.changed, false);

  const conflictRun = spawnSync(process.execPath, [cli, 'conflict', join(root, 'one.diff'), join(root, 'two.diff'), '--root', root, '--json'], {
    encoding: 'utf8', cwd: ROOT,
  });
  assert.equal(conflictRun.status, 1, 'overlapping patches exit non-zero');
  const conflictJson = JSON.parse(conflictRun.stdout);
  assert.equal(conflictJson.composition.status, 'conflict');
  assert.ok(conflictJson.graph.conflicts.length >= 1);
  assert.equal(conflictJson.graph.conflicts[0].kind, 'overlapping-range');

  const renameRun = spawnSync(process.execPath, [cli, 'refactor', 'rename', join(root, 'r.ts'), 'alpha', 'beta', '--root', root, '--json'], {
    encoding: 'utf8', cwd: ROOT,
  });
  assert.equal(renameRun.status, 0, renameRun.stderr);
  const renameJson = JSON.parse(renameRun.stdout);
  assert.equal(renameJson.status, 'proven');
  assert.match(renameJson.files['r.ts'], /const beta = 1;/);
  assert.equal(readFileSync(join(root, 'r.ts'), 'utf8').includes('beta'), false, '--write is required to touch disk');

  const writeRun = spawnSync(process.execPath, [cli, 'refactor', 'rename', join(root, 'r.ts'), 'alpha', 'gamma', '--root', root, '--write'], {
    encoding: 'utf8', cwd: ROOT,
  });
  assert.equal(writeRun.status, 0, writeRun.stderr);
  assert.match(readFileSync(join(root, 'r.ts'), 'utf8'), /const gamma = 1;/);
});
