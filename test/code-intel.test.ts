// Tests for the symbolic codebase fact-retrieval capability: index building,
// scope/import/member resolution, value extraction, references/call graphs,
// ambiguity, duplicates, exports/imports, Python support, incremental updates
// and the parseIntent/CLI/HTTP/MCP integrations.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { answerCodeQuestion, buildCodeIndex, parseCodeQuestion, invalidateCodeIndexCache } from '../src/code-intel.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { createAppServer } from '../src/server.js';
import { packageRoot } from '../src/paths.js';

function tempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-code-intel-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function ask(root: string, question: string, extra: Record<string, unknown> = {}) {
  const answer = answerCodeQuestion(question, { root, ...extra });
  assert.ok(answer, `expected the question to be recognized: ${question}`);
  return answer;
}

const TS_FIXTURE = {
  'src/config.ts': [
    'export const TIMEOUT = 60;',
    'export const RETRIES = TIMEOUT / 2 + 1;',
    'export const NAME = "demo";',
    'export const LABEL = `run-${NAME}`;',
    'export const NEG = -TIMEOUT;',
    'export const CHECK = TIMEOUT > 10 ? "big" : "small";',
    'export const META = { ok: true, retries: RETRIES };',
    'export const FLAGS = [TIMEOUT, 1];',
    'export const NOW = Date.now();',
    'export let counter = 1;',
    'counter = 2;',
    'export enum Color { Red, Green = 5, Blue }',
  ].join('\n'),
  'src/util.ts': [
    'import { TIMEOUT, RETRIES } from "./config";',
    'export function compute(x: number, y: number = 2): number {',
    '  return x + TIMEOUT + RETRIES + helper(y);',
    '}',
    'export function helper(n: number): number {',
    '  const local = n * 2;',
    '  return local;',
    '}',
  ].join('\n'),
  'src/app.ts': [
    'import { compute } from "./util";',
    'export class Runner {',
    '  private count: number = 0;',
    '  run(value: number): number {',
    '    return compute(value) + this.count;',
    '  }',
    '}',
    'export function main(): number {',
    '  const r: Runner = new Runner();',
    '  return r.run(4);',
    '}',
    'export let a = 1;',
    'a = 3;',
  ].join('\n'),
  'src/other.ts': [
    'export function compute(): string {',
    '  return "separate";',
    '}',
  ].join('\n'),
};

/* ------------------------------ question parser ---------------------------- */

test('parseCodeQuestion recognizes English and Chinese code-fact questions', () => {
  assert.equal(parseCodeQuestion('Where is function compute defined?')?.kind, 'definition');
  assert.equal(parseCodeQuestion('Where is function compute defined?')?.symbol, 'compute');
  assert.equal(parseCodeQuestion('What is the value of constant TIMEOUT?')?.kind, 'value');
  assert.equal(parseCodeQuestion('What functions depend on TIMEOUT?')?.kind, 'dependencies');
  assert.equal(parseCodeQuestion('What functions depend on TIMEOUT?')?.symbol, 'TIMEOUT');
  assert.equal(parseCodeQuestion('What functions depend on TIMEOUT?')?.direction, 'dependents');
  assert.equal(parseCodeQuestion('Who calls compute?')?.kind, 'callers');
  assert.equal(parseCodeQuestion('What does function compute call?')?.kind, 'callees');
  assert.equal(parseCodeQuestion('Where is compute referenced?')?.kind, 'references');
  assert.equal(parseCodeQuestion('What types does function compute accept and return?')?.kind, 'type-signature');
  assert.equal(parseCodeQuestion('Is DUP declared in multiple locations?')?.kind, 'duplicates');
  assert.equal(parseCodeQuestion('Which implementation does r.run(4) resolve to?')?.kind, 'call-resolution');
  assert.equal(parseCodeQuestion('What does src/config.ts export?')?.kind, 'exports');
  assert.equal(parseCodeQuestion('What does src/app.ts import?')?.kind, 'imports');
  assert.equal(parseCodeQuestion('What symbols are defined in src/util.ts?')?.kind, 'file-symbols');
  assert.equal(parseCodeQuestion('Where is this.count referenced?')?.file, undefined);

  const zh = parseCodeQuestion('函数 compute 在哪里定义？');
  assert.equal(zh?.kind, 'definition');
  assert.equal(zh?.symbol, 'compute');
  const zhValue = parseCodeQuestion('TIMEOUT 的值是什么？');
  assert.equal(zhValue?.kind, 'value');
  assert.equal(zhValue?.symbol, 'TIMEOUT');
  assert.equal(parseCodeQuestion('谁调用 helper？')?.kind, 'callers');
  assert.equal(parseCodeQuestion('谁调用 helper？')?.symbol, 'helper');
  assert.equal(parseCodeQuestion('这个调用解析到哪个实现？')?.kind, 'call-resolution');
  assert.equal(parseCodeQuestion('hello there, how are you?'), null);
});

/* ------------------------------ definitions -------------------------------- */

test('definitions report precise file:line:column and follow aliases', () => {
  const root = tempProject(TS_FIXTURE);
  const a = ask(root, 'Where is function compute defined in src/util.ts?');
  assert.equal(a.kind, 'definition');
  assert.equal(a.status, 'confirmed');
  assert.match(a.text, /src\/util\.ts` at line 2, column 17/);
  const decl = a.evidence.find((e) => e.kind === 'declaration');
  assert.equal(decl?.file, 'src/util.ts');
  assert.equal(decl?.line, 2);
  assert.equal(decl?.column, 17);
  assert.match(decl?.code ?? '', /export function compute/);
  assert.ok(a.text.length > 80 && !/^\{/.test(a.text), 'answer is natural language, not a data dump');

  const zh = ask(root, '函数 compute 在哪里定义？');
  assert.equal(zh.kind, 'definition');
  assert.match(zh.text, /src\/util\.ts:2:17/);

  // The same name in two files is ambiguous and lists candidates rather than guessing.
  const ambiguous = ask(root, 'Where is function compute defined?');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.match(ambiguous.text, /src\/util\.ts:2:17/);
  assert.match(ambiguous.text, /src\/other\.ts:1:17/);
  assert.ok((ambiguous.data as any).candidates.length === 2);

  // File qualification disambiguates.
  const other = ask(root, 'Where is function compute defined in src/other.ts?');
  assert.equal(other.status, 'confirmed');
  assert.match(other.text, /src\/other\.ts:1:17/);

  // Imported names follow to the declaration and explain the alias.
  const aliasRoot = tempProject({
    'a.ts': 'export function foo() { return 1; }\n',
    'b.ts': 'import { foo as bar } from "./a";\nexport function use() { return bar(); }\n',
  });
  const alias = ask(aliasRoot, 'Where is bar defined?');
  assert.equal(alias.status, 'confirmed');
  assert.match(alias.text, /`foo` is defined/);
  assert.match(alias.text, /a\.ts:1:17/);
  assert.match(alias.text, /import alias/i);
});

/* ------------------------------ value extraction --------------------------- */

test('constant values distinguish literals, derived values and runtime-dependent values', () => {
  const root = tempProject(TS_FIXTURE);

  const literal = ask(root, 'What is the value of constant TIMEOUT?');
  assert.equal(literal.status, 'confirmed');
  assert.match(literal.text, /60/);
  assert.match(literal.text, /direct literal/);
  assert.equal((literal.data as any).value.status, 'literal');

  const derived = ask(root, 'What is the value of constant RETRIES?');
  assert.equal(derived.status, 'statically-derived');
  assert.match(derived.text, /31/);
  assert.match(derived.text, /TIMEOUT at src\/config\.ts:1:14/);
  assert.equal((derived.data as any).value.status, 'derived');

  const template = ask(root, 'What is the value of LABEL?');
  assert.equal(template.status, 'statically-derived');
  assert.match(template.text, /"run-demo"/);

  const neg = ask(root, 'What is the value of NEG?');
  assert.equal(neg.status, 'statically-derived');
  assert.match(neg.text, /-60/);

  const cond = ask(root, 'What is the value of CHECK?');
  assert.equal(cond.status, 'statically-derived');
  assert.match(cond.text, /"big"/);

  const meta = ask(root, 'What is the value of META?');
  assert.equal(meta.status, 'statically-derived');
  assert.match(meta.text, /\{"ok":true,"retries":31\}/);

  const flags = ask(root, 'What is the value of FLAGS?');
  assert.equal(flags.status, 'statically-derived');
  assert.match(flags.text, /\[60,1\]/);

  const runtime = ask(root, 'What is the value of NOW?');
  assert.equal(runtime.status, 'partial');
  assert.match(runtime.text, /cannot be determined statically/i);
  assert.doesNotMatch(runtime.text, /is 1[0-9]{12}/, 'never invents a runtime value');

  const reassigned = ask(root, 'What is the value of counter?');
  assert.equal(reassigned.status, 'partial');
  assert.match(reassigned.text, /reassigned/i);
  assert.match(reassigned.text, /requires evaluation/);

  const enumMember = ask(root, 'What is the value of Color.Red?');
  assert.match(enumMember.text, /Red/);
  assert.equal((enumMember.data as any).value?.value, 0);
  const enumNext = ask(root, 'What is the value of Blue?');
  assert.equal((enumNext.data as any).value?.value, 6, 'implicit enum member follows the previous numeric member');

  const fnValue = ask(root, 'What is the value of helper?');
  assert.match(fnValue.text, /not a constant value/i);
});

/* ------------------------------ types / signatures ------------------------- */

test('signatures and declared types are extracted from annotations', () => {
  const root = tempProject(TS_FIXTURE);
  const sig = ask(root, 'What types does function compute accept and return in src/util.ts?');
  assert.equal(sig.kind, 'type-signature');
  assert.equal(sig.status, 'statically-derived');
  assert.match(sig.text, /`x` of type `number`/);
  assert.match(sig.text, /`y` of type `number` \(default: `2`\)/);
  assert.match(sig.text, /It returns `number`/);
  assert.match(sig.text, /compute\(x: number, y: number = 2\): number/);

  const typed = ask(root, 'What is the type of r?');
  assert.equal(typed.kind, 'type-of');
  assert.equal(typed.status, 'confirmed');
  assert.match(typed.text, /declared type `Runner`/);

  const inferred = ask(root, 'What is the type of TIMEOUT?');
  assert.equal(inferred.status, 'statically-derived');
  assert.match(inferred.text, /number/);
});

test('overload declarations keep signatures separate from the implementation', () => {
  const root = tempProject({
    'a.ts': [
      'export function over(x: string): string;',
      'export function over(x: number): number;',
      'export function over(x: string | number): string | number {',
      '  return x;',
      '}',
    ].join('\n'),
    'b.ts': 'import { over as o } from "./a";\nexport function use() { return o(1) + o("x"); }\n',
  });
  const sig = ask(root, 'What types does function over accept and return?');
  assert.equal(sig.status, 'statically-derived');
  assert.match(sig.text, /x` of type `string \| number`/);
  assert.match(sig.text, /2 overload signature/);
  assert.match(sig.text, /over\(x: string\): string/);
  assert.match(sig.text, /over\(x: number\): number/);

  const call = ask(root, 'Which implementation does o(1) resolve to?');
  assert.equal(call.status, 'confirmed');
  assert.match(call.text, /resolves to `over`/);
  assert.match(call.text, /a\.ts` at line 3, column 17/);
  assert.match(call.text, /overload selection .* is not performed/);

  const dup = ask(root, 'Is over declared in multiple locations?');
  assert.equal(dup.status, 'confirmed');
  assert.match(dup.text, /^No — `over` is declared in exactly one location/);
  assert.match(dup.text, /overload signature declaration/);
});

/* ------------------------ references, calls, dependencies ------------------ */

test('references, callers, callees and dependencies are resolved symbolically', () => {
  const root = tempProject(TS_FIXTURE);

  const refs = ask(root, 'Where is compute referenced in src/util.ts?');
  // The query above asks about the util.ts declaration; references elsewhere in the repo are still listed.
  assert.equal(refs.kind, 'references');

  const refsAll = ask(root, 'Where is compute referenced?');
  // `compute` exists in util.ts and other.ts; without context this must be ambiguous.
  assert.equal(refsAll.status, 'ambiguous');

  const scoped = ask(root, 'Where is compute referenced in src/app.ts?');
  // src/app.ts has no local declaration; the import alias is followed to util.ts and its references reported.
  assert.equal(scoped.kind, 'references');
  assert.notEqual(scoped.status, 'ambiguous');

  const root2 = tempProject({
    'config.ts': 'export const TIMEOUT = 60;\nexport const RETRIES = TIMEOUT / 2;\n',
    'util.ts': [
      'import { TIMEOUT, RETRIES } from "./config";',
      'export function compute(x: number): number { return x + TIMEOUT + helper(x); }',
      'export function helper(n: number): number { return n + RETRIES; }',
    ].join('\n'),
    'app.ts': [
      'import { compute } from "./util";',
      'export class Runner {',
      '  private count: number = 0;',
      '  run(value: number): number { return compute(value) + this.count; }',
      '}',
      'export function main(): number { const r = new Runner(); return r.run(4); }',
    ].join('\n'),
  });

  const r = ask(root2, 'Where is compute referenced?');
  assert.equal(r.status, 'confirmed');
  assert.match(r.text, /app\.ts:4:/);
  assert.match(r.text, /calls from `Runner\.run`/);
  assert.equal((r.data as any).referenceCount, 1);
  assert.deepEqual((r.data as any).references.map((x: any) => x.kind), ['calls']);

  const callers = ask(root2, 'Who calls compute?');
  assert.equal(callers.status, 'confirmed');
  assert.match(callers.text, /`Runner\.run` \(method\)/);
  assert.match(callers.text, /1 call/);
  assert.equal((callers.data as any).callers.length, 1);

  const callees = ask(root2, 'What does function compute call?');
  assert.equal(callees.status, 'confirmed');
  assert.match(callees.text, /calls `helper`/);
  assert.match(callees.text, /Resolved calls/);
  assert.equal((callees.data as any).callees.length, 1);

  const deps = ask(root2, 'What functions depend on helper?');
  assert.equal(deps.status, 'confirmed');
  assert.match(deps.text, /`compute` \(function\)/);
  assert.match(deps.text, /Transitive dependents/);
  assert.match(deps.text, /Runner\.run/);
  assert.match(deps.text, /main/);

  const own = ask(root2, 'What does function helper depend on?');
  assert.equal(own.status, 'confirmed');
  assert.match(own.text, /depends on \d+ indexed symbol/);
  assert.match(own.text, /RETRIES/);
  assert.match(own.text, /references/);

  // Non-call references are not reported as callers.
  const noCallers = ask(root2, 'Who calls RETRIES?');
  assert.equal(noCallers.status, 'confirmed');
  assert.match(noCallers.text, /No call sites resolving to `RETRIES`/);
  assert.match(noCallers.text, /non-call reference/);

  // Textual mentions in comments/strings are not counted as references.
  const rooted = tempProject({
    'one.ts': 'export const VALUE = 1;\n// VALUE is mentioned here\nconst text = "VALUE";\nexport function f() { return VALUE; }\n',
  });
  const rr = ask(rooted, 'Where is VALUE referenced?');
  assert.equal((rr.data as any).referenceCount, 1);
  assert.match(rr.text, /raw text matches alone were not counted/);
});

/* ------------------------------ call resolution ---------------------------- */

test('call resolution follows receiver types and refuses to guess', () => {
  const root = tempProject(TS_FIXTURE);
  const call = ask(root, 'Which implementation does r.run(4) resolve to?');
  assert.equal(call.kind, 'call-resolution');
  assert.equal(call.status, 'statically-derived');
  assert.match(call.text, /resolves to `Runner\.run` \(method\)/);
  assert.match(call.text, /src\/app\.ts:4:3/);
  assert.match(call.text, /receiver's statically known type/);
  assert.equal((call.data as any).target.name, 'run');
  assert.equal((call.data as any).target.file, 'src/app.ts');

  const extRoot = tempProject({
    'a.ts': 'export function logIt(x: number): void { console.log(x); }\n',
    'b.ts': 'export function unknownReceiver(x: any): void { x.missing(); }\n',
    'c.ts': 'import { notThere } from "some-external-package";\nexport function use() { return notThere(); }\nexport function useExt() { return externalFn(); }\n',
  });
  const external = ask(extRoot, 'Which implementation does console.log(1) resolve to?');
  assert.equal(external.status, 'unresolved');
  assert.match(external.text, /does not resolve to a symbol in the indexed code|external/);
  assert.equal((external.data as any).external, true);

  const unknown = ask(extRoot, 'Which implementation does x.missing() resolve to?');
  assert.equal(unknown.status, 'unresolved');
  assert.match(unknown.text, /could not be resolved/);
  assert.match(unknown.text, /receiver/i);

  const extImport = ask(extRoot, 'Where is notThere defined?');
  assert.equal(extImport.status, 'unresolved');
  assert.match(extImport.text, /external/i);
  assert.match(extImport.text, /some-external-package/);

  const unknownCall = ask(extRoot, 'Which implementation does externalFn() resolve to?');
  assert.equal(unknownCall.status, 'unresolved');
  assert.doesNotMatch(unknownCall.text, /resolves to `\w+`/);
});

/* -------------------------------- duplicates ------------------------------- */

test('duplicate declarations are reported as candidates, not resolved arbitrarily', () => {
  const root = tempProject({
    'same.ts': 'export const DUP = 1;\nexport const DUP = 2;\n',
    'c.ts': 'export function dup() { return 1; }\n',
    'd.ts': 'export function dup() { return 2; }\n',
    'merge.ts': 'interface Shape { a: number; }\ninterface Shape { b: string; }\n',
    'over.ts': 'export function over(x: string): string;\nexport function over(x: number): number;\nexport function over(x: any): any { return x; }\n',
  });
  const same = ask(root, 'Is DUP declared in multiple locations?');
  assert.equal(same.status, 'confirmed');
  assert.match(same.text, /^Yes —/);
  assert.match(same.text, /Conflicting duplicates in the same scope/);
  assert.match(same.text, /same\.ts:1:14/);
  assert.match(same.text, /same\.ts:2:14/);
  assert.match(same.text, /does not pick one/);

  const across = ask(root, 'Is dup declared in multiple locations?');
  assert.equal(across.status, 'confirmed');
  assert.match(across.text, /2 declaration\(s\) across 2 scope\(s\) in 2 file\(s\)/);
  assert.match(across.text, /c\.ts:1:17/);
  assert.match(across.text, /d\.ts:1:17/);
  assert.doesNotMatch(across.text, /Conflicting duplicates/);

  const unique = ask(root, 'Is over declared in multiple locations?');
  assert.match(unique.text, /^No —/);
  assert.match(unique.text, /overload signature declaration/);

  const merged = ask(root, 'Is Shape declared in multiple locations?');
  assert.match(merged.text, /interface merging/);
  assert.doesNotMatch(merged.text, /Conflicting duplicates/);

  // Duplicate ADD in value space: neither value is chosen.
  const val = ask(root, 'What is the value of DUP?');
  assert.equal(val.status, 'ambiguous');
  assert.match(val.text, /candidates|does not determine/);
});

/* --------------------------- exports / imports / files --------------------- */

test('exports, re-exports, imports and file symbol inventories are resolved', () => {
  const root = tempProject({
    'a.ts': 'export const X = 1;\nexport function foo() { return X; }\nexport default function def() { return 2; }\n',
    'b.ts': [
      'export { X as Y } from "./a";',
      'export * from "./a";',
      'export * as ns from "./a";',
    ].join('\n'),
    'c.ts': [
      'import { Y, foo as f } from "./b";',
      'import def from "./a";',
      'import * as all from "./a";',
      'import ext from "external-pkg";',
      'export function use() { return Y + f() + def(); }',
    ].join('\n'),
    'legacy.js': 'module.exports = { answer: 42 };\n',
  });
  const expB = ask(root, 'What does b.ts export?');
  assert.equal(expB.status, 'confirmed');
  assert.match(expB.text, /`Y` — re-export from `a\.ts` \(as `X`\)/);
  assert.match(expB.text, /`ns` — namespace re-export/);
  assert.match(expB.text, /all exports re-exported from "\.\/a"/);

  const expA = ask(root, 'What does a.ts export?');
  assert.match(expA.text, /`X`/);
  assert.match(expA.text, /`foo`/);
  assert.match(expA.text, /`default`/);

  const impC = ask(root, 'What does c.ts import?');
  assert.equal(impC.status, 'confirmed');
  assert.match(impC.text, /from "\.\/b"/);
  assert.match(impC.text, /from "\.\/a"/);
  assert.match(impC.text, /from "external-pkg"/);
  assert.match(impC.text, /external module/);
  assert.match(impC.text, /module namespace `a\.ts`/);

  const importedFrom = ask(root, 'Where is f imported from?');
  assert.equal(importedFrom.kind, 'imports');
  assert.match(importedFrom.text, /c\.ts:1:/);
  assert.match(importedFrom.text, /from "\.\/b"/);

  const files = ask(root, 'What symbols are defined in a.ts?');
  assert.equal(files.kind, 'file-symbols');
  assert.match(files.text, /function `foo`/);
  assert.match(files.text, /constant `X`/);
  assert.match(files.text, /function `def`/);

  const exportedFlag = ask(root, 'Is X exported from a.ts?');
  assert.equal(exportedFlag.kind, 'exports');
  assert.match(exportedFlag.text, /^Yes — `X`/);

  const localRoot = tempProject({ 'local.ts': 'const hidden = 1;\nexport const shown = 2;\n' });
  const hidden = ask(localRoot, 'Is hidden exported from local.ts?');
  assert.match(hidden.text, /^No — `hidden`/);
  assert.match(hidden.text, /module-local/);
});

/* --------------------------------- Python ---------------------------------- */

test('Python defs, imports, values, f-strings, class members and Chinese queries work', () => {
  const root = tempProject({
    'pkg/__init__.py': '',
    'pkg/config.py': [
      'TIMEOUT = 60',
      'RETRIES = TIMEOUT // 2 + 1',
      'NAME = "py"',
      'LABEL = f"run-{NAME}"',
      'FLAG = not False',
    ].join('\n'),
    'pkg/util.py': [
      'from .config import TIMEOUT, RETRIES, LABEL',
      '',
      'def compute(x: int, y: int = 2) -> int:',
      '    return x + TIMEOUT + helper(y)',
      '',
      'def helper(n: int) -> int:',
      '    return n * 2',
      '',
      'class Worker:',
      '    def __init__(self):',
      '        self.count = 0',
      '    def run(self, value: int) -> int:',
      '        return compute(value) + self.count',
    ].join('\n'),
  });
  const def = ask(root, 'Where is function compute defined?');
  assert.equal(def.status, 'confirmed');
  assert.match(def.text, /pkg\/util\.py` at line 3, column 5/);
  assert.match(def.text, /function/);

  const sig = ask(root, 'What types does function compute accept and return?');
  assert.match(sig.text, /`x` of type `int`/);
  assert.match(sig.text, /returns `int`/);

  const value = ask(root, 'What is the value of constant RETRIES?');
  assert.equal(value.status, 'statically-derived');
  assert.match(value.text, /31/);

  const fstr = ask(root, 'What is the value of LABEL?');
  assert.equal(fstr.status, 'statically-derived');
  assert.match(fstr.text, /"run-py"/);

  const unary = ask(root, 'What is the value of FLAG?');
  assert.equal(unary.status, 'statically-derived');
  assert.match(unary.text, /true/);

  const refs = ask(root, 'Where is TIMEOUT referenced?');
  assert.equal(refs.status, 'confirmed');
  assert.match(refs.text, /pkg\/util\.py:4:\d+/);
  assert.match(refs.text, /calls?|references/);

  const callers = ask(root, 'Who calls helper?');
  assert.equal(callers.status, 'confirmed');
  assert.match(callers.text, /`compute` \(function\)/);

  const member = ask(root, 'Where is self.count referenced?');
  assert.equal(member.status, 'confirmed');
  assert.match(member.text, /property access from `Worker\.run`/);

  const zh = ask(root, '函数 helper 在哪里定义？');
  assert.equal(zh.status, 'confirmed');
  assert.match(zh.text, /pkg\/util\.py` at line 6, column 5/);

  const imp = ask(root, 'What does pkg/util.py import?');
  assert.equal(imp.status, 'confirmed');
  assert.match(imp.text, /from "\.config"/);
  assert.match(imp.text, /TIMEOUT/);
});

/* --------------------------- incremental correctness ----------------------- */

test('answers reflect additions, edits and deletions of files', () => {
  const root = tempProject({
    'config.ts': 'export const TIMEOUT = 60;\nexport const RETRIES = TIMEOUT / 2 + 1;\n',
    'use.ts': 'import { TIMEOUT } from "./config";\nexport function f() { return TIMEOUT; }\n',
  });
  assert.match(ask(root, 'What is the value of RETRIES?').text, /\b31\b/);
  assert.equal((ask(root, 'Where is TIMEOUT referenced?').data as any).referenceCount, 2);

  // Edit a dependency: derived value and references change immediately.
  writeFileSync(join(root, 'config.ts'), 'export const TIMEOUT = 100;\nexport const RETRIES = TIMEOUT / 2 + 1;\n');
  const updated = ask(root, 'What is the value of RETRIES?');
  assert.match(updated.text, /\b51\b/);
  assert.doesNotMatch(updated.text, /\b31\b/);

  // Add a new reference file.
  writeFileSync(join(root, 'extra.ts'), 'import { TIMEOUT } from "./config";\nexport const x = TIMEOUT + 1;\n');
  const refs2 = ask(root, 'Where is TIMEOUT referenced?');
  assert.equal((refs2.data as any).referenceCount, 3);
  assert.match(refs2.text, /extra\.ts/);

  // Delete the declaration file: answers must not keep stale definitions.
  rmSync(join(root, 'config.ts'));
  const gone = ask(root, 'What is the value of RETRIES?');
  assert.equal(gone.status, 'unresolved');
  const goneDef = ask(root, 'Where is function f defined?');
  assert.equal(goneDef.status, 'confirmed'); // f still exists in use.ts
  assert.match(goneDef.text, /use\.ts/);

  // Delete a symbol from a still-existing file.
  writeFileSync(join(root, 'use.ts'), 'export function g() { return 1; }\n');
  const fGone = ask(root, 'Where is function f defined?');
  assert.equal(fGone.status, 'unresolved');
});

/* ------------------------- parseIntent / CLI / HTTP / MCP ------------------ */

test('parseIntent routes code-fact questions without disturbing commands', () => {
  const root = tempProject(TS_FIXTURE);
  const intent = parseIntent(normalizeText('Where is function helper defined?'), { root });
  assert.equal(intent.intent, 'code-fact');
  assert.match(intent.reply ?? '', /helper` is defined as a function/);
  assert.match(intent.reply ?? '', /src\/util\.ts/);
  assert.equal(intent.ops.length, 0);

  const zh = parseIntent(normalizeText('函数 helper 在哪里定义？'), { root });
  assert.equal(zh.intent, 'code-fact');
  assert.match(zh.reply ?? '', /src\/util\.ts/);

  // Existing commands are not hijacked by question detection.
  const read = parseIntent(normalizeText('read src/util.ts lines 1-2'), { root });
  assert.equal(read.intent, 'read-file');
  const calc = parseIntent(normalizeText('what is 15% of 200?'), { root });
  assert.equal(calc.intent, 'calc');
  const help = parseIntent(normalizeText('help'), { root });
  assert.equal(help.intent, 'help');
});

test('CLI `thaum ask` answers in text and JSON', () => {
  const root = tempProject(TS_FIXTURE);
  const cli = join(packageRoot(), 'dist', 'src', 'cli.js');
  const text = spawnSync(process.execPath, [cli, 'ask', 'Where is function helper defined?', '--root', root], {
    encoding: 'utf8', cwd: packageRoot(),
  });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /`helper` is defined as a function/);
  assert.match(text.stdout, /src\/util\.ts:5:17/);

  const json = spawnSync(process.execPath, [cli, 'ask', 'What is the value of constant RETRIES?', '--root', root, '--json'], {
    encoding: 'utf8', cwd: packageRoot(),
  });
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.kind, 'value');
  assert.equal(parsed.status, 'statically-derived');
  assert.equal(parsed.data.value.value, 31);
});

test('HTTP /ask returns a natural-language answer with structured evidence', async () => {
  const root = tempProject(TS_FIXTURE);
  const server = createAppServer({ log: false, port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    const res = await fetch(`${base}/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-symbolic-root': root },
      body: JSON.stringify({ question: 'Where is function helper defined?' }),
    });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.object, 'code.fact');
    assert.equal(body.kind, 'definition');
    assert.equal(body.status, 'confirmed');
    assert.match(body.answer, /`helper` is defined as a function/);
    assert.ok(Array.isArray(body.evidence) && body.evidence.some((e: any) => e.file === 'src/util.ts' && e.line === 5));

    const bad = await fetch(`${base}/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-symbolic-root': root },
      body: JSON.stringify({ question: 'hello there, how are you?' }),
    });
    assert.equal(bad.status, 400);
    const badBody: any = await bad.json();
    assert.equal(badBody.error?.type, 'invalid_request_error');
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});

test('MCP exposes ask_codebase and answers with natural language + structured content', () => {
  const root = tempProject(TS_FIXTURE);
  const mcp = join(packageRoot(), 'dist', 'src', 'mcp.js');
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: {
        name: 'ask_codebase',
        arguments: { question: 'What is the value of constant RETRIES?', root },
      },
    },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n';
  const result = spawnSync(process.execPath, [mcp], {
    input: requests, encoding: 'utf8', cwd: packageRoot(),
    env: { ...process.env, SYMBOLIC_ROOT: root },
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const list = lines.find((l: any) => l.id === 1);
  assert.ok(list.result.tools.some((t: any) => t.name === 'ask_codebase'));
  const call = lines.find((l: any) => l.id === 2);
  assert.ok(call.result, JSON.stringify(call));
  assert.equal(call.result.isError, undefined);
  const textBlock = call.result.content[0].text;
  assert.match(textBlock, /31/);
  assert.match(textBlock, /statically derived/i);
  assert.equal(call.result.structuredContent.kind, 'value');
  assert.equal(call.result.structuredContent.data.value.value, 31);
});

/* ------------------------------ index introspection ------------------------ */

test('buildCodeIndex reports index scope and parse-cache invalidation', () => {
  const root = tempProject(TS_FIXTURE);
  const idx = buildCodeIndex(root);
  assert.equal(idx.filesRecognized, 4);
  assert.equal(idx.languages.typescript, 4);
  assert.equal(idx.truncated, false);
  assert.ok(idx.symbols.some((s) => s.name === 'compute' && s.kind === 'function'));
  invalidateCodeIndexCache();
  const idx2 = buildCodeIndex(root);
  assert.equal(idx2.filesRecognized, 4);
});

/* -------------------- call graph / impact / tests / dead code --------------- */

const FLOW_FIXTURE = {
  'src/util.ts': [
    'export function helper(x: number): number { return x + 1; }',
    'export function core(x: number): number { return helper(x) * 2; }',
  ].join('\n'),
  'src/app.ts': [
    'import { core } from "./util";',
    'export function main(): number { return core(1); }',
    'export function orphan(): number { return 42; }',
    'function localUnused(): number { return 3; }',
    'const internalUnused = 5;',
  ].join('\n'),
  'src/feature.ts': [
    'let counter = 1;',
    'counter = 2;',
    'export function bump(): number { counter += 1; return counter; }',
  ].join('\n'),
  'src/tests/core.test.ts': [
    'import { core } from "../util";',
    'export function testCore(): void { core(1); }',
  ].join('\n'),
};

test('call graph answers transitive reachability separately from call hierarchy', () => {
  const root = tempProject(FLOW_FIXTURE);
  const graph = ask(root, 'What does main() eventually call?');
  assert.equal(graph.kind, 'call-graph');
  assert.equal(graph.status, 'statically-derived');
  assert.equal(graph.evidenceClass, 'derived-fact');
  assert.match(graph.text, /transitive reachability/i);
  assert.match(graph.text, /depth 1: `core`/);
  assert.match(graph.text, /depth 2: `helper`/);
  assert.match(graph.text, /Call hierarchy .* answered separately/);
  const reach = (graph.data as any).reachable;
  assert.deepEqual(reach.map((r: any) => r.symbol), ['core', 'helper']);
  assert.deepEqual(reach.map((r: any) => r.depth), [1, 2]);

  const zh = ask(root, 'main 最终可能调用哪些函数？');
  assert.equal(zh.kind, 'call-graph');
  assert.match(zh.text, /helper/);

  // Direct callees remain a separate question type.
  const direct = ask(root, 'What does function core call?');
  assert.equal(direct.kind, 'callees');
  assert.match(direct.text, /calls `helper`/);

  // External/unresolved calls encountered in reachable code are not expanded.
  const partialRoot = tempProject({
    'a.ts': 'export function leaf(): void { console.log(1); externalApi(); }\nexport function mid(): void { leaf(); }\nexport function start(): void { mid(); }\n',
  });
  const partial = ask(partialRoot, 'What is the call graph of start?');
  assert.equal(partial.status, 'partial');
  assert.match(partial.text, /External\/builtin calls encountered/);
  assert.match(partial.text, /console/);
  assert.match(partial.text, /Unresolved call sites in reachable code/);
  assert.match(partial.text, /externalApi/);
  assert.match(partial.text, /not expanded/);
});

test('change impact reports directly/indirectly affected symbols, files and tests', () => {
  const root = tempProject(FLOW_FIXTURE);
  const impact = ask(root, 'What is affected if I change helper?');
  assert.equal(impact.kind, 'change-impact');
  assert.equal(impact.status, 'statically-derived');
  assert.equal(impact.evidenceClass, 'derived-fact');
  assert.match(impact.text, /Directly affected symbols/);
  assert.match(impact.text, /`core` \(function\)/);
  assert.match(impact.text, /Indirectly affected symbols/);
  assert.match(impact.text, /`main` \(function\)/);
  assert.match(impact.text, /`testCore` \(function\)/);
  assert.match(impact.text, /Affected files\/modules/);
  assert.match(impact.text, /`src\/util\.ts`/);
  assert.match(impact.text, /`src\/app\.ts`/);
  assert.match(impact.text, /`src\/tests\/core\.test\.ts` \[test file\]/);
  assert.match(impact.text, /Potentially affected test files/);
  assert.match(impact.text, /Dynamic dispatch[\s\S]*not guessed/i);

  const data = impact.data as any;
  assert.ok(data.affectedFiles.some((f: any) => f.file === 'src/app.ts' && f.depth >= 1));
  assert.ok(data.affectedTests.includes('src/tests/core.test.ts'));

  const zh = ask(root, '修改 helper 会影响哪些模块？');
  assert.equal(zh.kind, 'change-impact');
  assert.match(zh.text, /Affected files\/modules/);
  assert.match(zh.text, /src\/app\.ts/);
});

test('static test mapping reports test entry points and explicitly denies coverage claims', () => {
  const root = tempProject(FLOW_FIXTURE);
  const core = ask(root, 'Which tests cover core?');
  assert.equal(core.kind, 'test-coverage');
  assert.equal(core.status, 'statically-derived');
  assert.equal(core.evidenceClass, 'derived-fact');
  assert.match(core.text, /Static test mapping: 1 test entry point/);
  assert.match(core.text, /`testCore` in `src\/tests\/core\.test\.ts`/);
  assert.match(core.text, /`testCore` \(function\) → `core` \(function\)/);
  assert.match(core.text, /not runtime coverage/);
  assert.match(core.text, /not proof that assertions check/);
  assert.equal((core.data as any).tests.length, 1);
  assert.equal((core.data as any).caveat, 'static reachability, not runtime line/branch coverage');

  const helper = ask(root, 'Which tests cover helper?');
  assert.match(helper.text, /`testCore` \(function\) → `core` \(function\) → `helper` \(function\)/);

  const none = ask(root, 'Which tests cover orphan?');
  assert.match(none.text, /No test files\/declarations in the indexed code reach `orphan`/);
  assert.match(none.text, /not claimed here/);
  assert.equal((none.data as any).tests.length, 0);

  const zh = ask(root, '哪些测试覆盖 helper？');
  assert.equal(zh.kind, 'test-coverage');
  assert.match(zh.text, /testCore/);
});

test('dead-code analysis separates unexported candidates from exported unreferenced symbols', () => {
  const root = tempProject(FLOW_FIXTURE);
  const local = ask(root, 'Is localUnused dead code?');
  assert.equal(local.kind, 'dead-code');
  assert.equal(local.status, 'statically-derived');
  assert.equal((local.data as any).deadCandidate, true);
  assert.match(local.text, /Yes — within the indexed files/);
  assert.match(local.text, /dead-code candidate/);

  const alive = ask(root, 'Is helper dead code?');
  assert.equal((alive.data as any).deadCandidate, false);
  assert.match(alive.text, /No — it has 1 resolved reference/);

  const exported = ask(root, 'Is orphan dead code?');
  assert.equal((exported.data as any).deadCandidate, false);
  assert.match(exported.text, /exported/);
  assert.match(exported.text, /cannot be proven dead from this repository alone/);

  const repo = ask(root, 'Find dead code');
  assert.equal(repo.kind, 'dead-code');
  assert.match(repo.text, /Dead-code candidates/);
  assert.match(repo.text, /`localUnused`/);
  assert.match(repo.text, /`internalUnused`/);
  assert.match(repo.text, /Exported\/public declarations with no references/);
  assert.match(repo.text, /`orphan`/);
  assert.match(repo.text, /`main`/);
  assert.match(repo.text, /dynamically imported modules, reflection/);
  assert.ok((repo.data as any).candidates.some((c: any) => c.symbol === 'localUnused'));
  assert.ok((repo.data as any).exportedUnreferenced.some((c: any) => c.symbol === 'orphan'));

  const zh = ask(root, '哪些定义没有可达引用？');
  assert.equal(zh.kind, 'dead-code');
  assert.match(zh.text, /localUnused/);
});

test('local data flow distinguishes sources, writes and reads', () => {
  const root = tempProject(FLOW_FIXTURE);
  const source = ask(root, 'Where does counter come from?');
  assert.equal(source.kind, 'data-flow');
  assert.equal(source.status, 'partial');
  assert.match(source.text, /Value sources for `counter`/);
  assert.match(source.text, /Initializer in the declaration: `1`/);
  assert.match(source.text, /Reassignment\/write sites \(2\)/);
  assert.match(source.text, /Final value is not statically fixed/);
  assert.equal((source.data as any).direction, 'sources');
  assert.equal((source.data as any).writes.length, 2);

  const zh = ask(root, 'counter 的值从哪里来？');
  assert.equal(zh.kind, 'data-flow');
  assert.match(zh.text, /Value sources for `counter`/);

  const sink = ask(root, 'Where is counter assigned?');
  assert.equal(sink.kind, 'data-flow');
  assert.equal(sink.status, 'statically-derived');
  assert.match(sink.text, /Assignment\/write sites \(2\)/);
  assert.match(sink.text, /Read\/reference sites \(1\)/);
  assert.equal((sink.data as any).direction, 'sinks');

  const constRoot = tempProject({ 'a.ts': 'const BASE = 2;\nexport const DERIVED = BASE + 1;\n' });
  const constFlow = ask(constRoot, 'Where does DERIVED come from?');
  assert.equal(constFlow.kind, 'data-flow');
  assert.equal(constFlow.status, 'statically-derived');
  assert.match(constFlow.text, /Initializer in the declaration: `BASE \+ 1`/);
  assert.match(constFlow.text, /→ 3/);
  assert.match(constFlow.text, /Derivation chain: BASE at a\.ts:1:7/);
});

test('evidence model gives every answer a unified classification', () => {
  const root = tempProject(FLOW_FIXTURE);
  const cases: Array<[string, string, string]> = [
    ['Where is function helper defined?', 'confirmed', 'fact'],
    ['What is the value of internalUnused?', 'confirmed', 'fact'],
    ['What is affected if I change helper?', 'statically-derived', 'derived-fact'],
    ['Where does counter come from?', 'partial', 'derived-fact'],
    ['Find function definitelyNotThere', null as any, null as any],
  ];
  for (const [question, status, evidenceClass] of cases) {
    if (!status) continue;
    const answer = ask(root, question);
    assert.equal(answer.status, status, question);
    assert.equal(answer.evidenceClass, evidenceClass, question);
    const json = JSON.parse(JSON.stringify(answer));
    assert.equal(json.evidenceClass, evidenceClass);
    assert.equal(json.data.evidenceClass, evidenceClass);
  }
  const missing = ask(root, 'Where is function definitelyNotThere defined?');
  assert.equal(missing.status, 'unresolved');
  assert.equal(missing.evidenceClass, 'unknown');
});
