// Deterministic file overview questions ("what does src/a.ts do?").

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { answerCodeQuestion, parseCodeQuestion } from '../src/code-intel.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

function tempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-overview-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

const FILES = {
  'src/util.ts': [
    'export const MAX = 3;',
    'export function helper(n: number): number { return n + 1; }',
    'function internal(): number { return 2; }',
    '',
  ].join('\n'),
  'src/app.ts': [
    'import { helper, MAX } from "./util";',
    'export class App {',
    '  run() { return helper(MAX); }',
    '}',
    '',
  ].join('\n'),
};

test('file overview recognizes overview intents without stealing exports/imports/symbols', () => {
  assert.equal(parseCodeQuestion('what does src/util.ts do?')?.kind, 'file-overview');
  assert.equal(parseCodeQuestion('summarize src/app.ts')?.kind, 'file-overview');
  assert.equal(parseCodeQuestion('explain src/app.ts')?.kind, 'file-overview');
  assert.equal(parseCodeQuestion('介绍一下 src/util.ts')?.kind, 'file-overview');
  assert.equal(parseCodeQuestion('src/util.ts 是做什么的')?.kind, 'file-overview');
  // More specific questions keep their kinds.
  assert.equal(parseCodeQuestion('what does src/util.ts export?')?.kind, 'exports');
  assert.equal(parseCodeQuestion('what does src/app.ts import?')?.kind, 'imports');
  assert.equal(parseCodeQuestion('what symbols are defined in src/util.ts?')?.kind, 'file-symbols');
});

test('file overview reports declarations, exports, imports and importers with evidence', () => {
  const root = tempProject(FILES);
  const util = answerCodeQuestion('what does src/util.ts do?', { root })!;
  assert.equal(util.kind, 'file-overview');
  assert.equal(util.status, 'confirmed');
  assert.equal(util.evidenceClass, 'fact');
  assert.match(util.text, /`src\/util\.ts` is a typescript source file with 3 line\(s\)/);
  assert.match(util.text, /top-level declaration\(s\): 2 functions, 1 constants/);
  assert.match(util.text, /Exports: 2 name\(s\)/);
  assert.match(util.text, /`MAX`/);
  assert.match(util.text, /`helper`/);
  assert.match(util.text, /Other top-level declarations \(not exported directly\): `internal`/);
  assert.match(util.text, /Imported by 1 indexed file\(s\): `src\/app\.ts`/);
  assert.match(util.text, /does not infer runtime behaviour/);
  assert.ok(util.evidence.some((e) => e.file === 'src/util.ts' && e.line === 2));
  assert.ok(util.evidence.some((e) => e.file === 'src/app.ts' && /imports/.test(e.detail || '')));

  const app = answerCodeQuestion('summarize src/app.ts', { root })!;
  assert.equal(app.kind, 'file-overview');
  assert.match(app.text, /Imports 1 module\(s\): `\.\/util` \(local `src\/util\.ts`\)/);
  assert.match(app.text, /`App`/);
  assert.equal((app.data as any).importedBy.length, 0);

  const zh = answerCodeQuestion('介绍一下 src/util.ts', { root })!;
  assert.equal(zh.kind, 'file-overview');
  assert.match(zh.text, /src\/util\.ts/);

  const intent = parseIntent(normalizeText('what does src/util.ts do?'), { root });
  assert.equal(intent.intent, 'code-fact');
  assert.equal(intent.ops.length, 0);
  assert.match(intent.reply!, /src\/util\.ts/);
});

test('file overview handles missing and ambiguous file names honestly', () => {
  const root = tempProject({
    ...FILES,
    'a/x.ts': 'export const A = 1;\n',
    'b/x.ts': 'export const B = 2;\n',
  });
  const ambiguous = answerCodeQuestion('what does x.ts do?', { root })!;
  assert.equal(ambiguous.status, 'ambiguous');
  assert.match(ambiguous.text, /More than one indexed file matches `x\.ts`/);
  assert.deepEqual((ambiguous.data as any).candidates.sort(), ['a/x.ts', 'b/x.ts']);

  const missing = answerCodeQuestion('what does src/nope.ts do?', { root })!;
  assert.equal(missing.status, 'unresolved');
  assert.match(missing.text, /is not one of the indexed source files/);
});
