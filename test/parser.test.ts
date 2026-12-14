import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAny, hunkOld, hunkNew, cleanPath } from '../src/diff-parser.js';
import { normalizeText } from '../src/normalize.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

const TOOLS_FREE = { defaultPath: '' };

test('unified diff with two hunks -> one update op, exact old/new strings', () => {
  const diff = [
    'diff --git a/src/app.js b/src/app.js',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,4 +1,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    ' const c = 4;',
    '@@ -10,3 +10,3 @@',
    ' function f() {',
    '-  return 1;',
    '+  return 2;',
    ' }',
  ].join('\n');

  const { ops, format, warnings } = parseAny(diff, TOOLS_FREE);
  assert.equal(format, 'unified');
  assert.deepEqual(warnings, []);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'update');
  assert.equal(ops[0].path, 'src/app.js');
  assert.equal(hunksOf(ops[0]).length, 2);
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'const a = 1;\nconst b = 2;\nconst c = 4;');
  assert.equal(hunkNew(hunksOf(ops[0])[0]), 'const a = 1;\nconst b = 3;\nconst c = 4;');
  assert.equal(hunkOld(hunksOf(ops[0])[1]), 'function f() {\n  return 1;\n}');
});

test('a hunk body stops at the header counts; trailing prose is not context', () => {
  // Absorbing the tail used to append text the file never had to oldString, so
  // a correct hunk came back from the harness as "could not find oldString".
  const diff = [
    'Here is the patch:',
    '',
    '```diff',
    'diff --git a/src/app.js b/src/app.js',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,2 +1,3 @@',
    '+const added = 1;',
    ' const a = 1;',
    ' const b = 2;',
    '```',
    '',
    'apply it',
  ].join('\n');

  const { ops } = parseAny(diff, TOOLS_FREE);
  const h = hunksOf(ops[0])[0];
  assert.equal(h.changes.length, 3);
  assert.equal(hunkOld(h), 'const a = 1;\nconst b = 2;');
  assert.equal(hunkNew(h), 'const added = 1;\nconst a = 1;\nconst b = 2;');
});

test('a hunk whose counts are already used up keeps extra change lines', () => {
  // Hand-written headers lie; context is trimmed, real changes never are.
  const diff = [
    '--- a/x.js',
    '+++ b/x.js',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '-old2',
    '+new2',
  ].join('\n');
  const { ops } = parseAny(diff, TOOLS_FREE);
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'old\nold2');
});

test('git new-file / deleted-file / rename headers', () => {
  const add = parseAny([
    'diff --git a/docs/new.md b/docs/new.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/docs/new.md',
    '@@ -0,0 +1,2 @@',
    '+# Title',
    '+',
    '+hello',
  ].join('\n'), TOOLS_FREE);
  assert.equal(add.ops.length, 1);
  assert.equal(add.ops[0]!.kind, 'add');
  assert.equal(add.ops[0]!.path, 'docs/new.md');
  assert.equal(add.ops[0]!.content, '# Title\n\nhello\n');

  const del = parseAny([
    'diff --git a/old.txt b/old.txt',
    'deleted file mode 100644',
    '--- a/old.txt',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-bye',
  ].join('\n'), TOOLS_FREE);
  assert.equal(del.ops[0]!.kind, 'delete');

  const mv = parseAny([
    'diff --git a/src/a.js b/src/b.js',
    'similarity index 100%',
    'rename from src/a.js',
    'rename to src/b.js',
  ].join('\n'), TOOLS_FREE);
  assert.ok(mv.ops.some((o) => o.kind === 'move' && o.from === 'src/a.js' && o.to === 'src/b.js'));
});

test('*** Begin Patch: add, update, delete, move', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+export const x = 1;',
    '*** Update File: src/app.js',
    '@@ export function f()',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '*** Delete File: src/old.js',
    '*** Update File: src/rename-me.js',
    '*** Move to: src/renamed.js',
    '*** End Patch',
  ].join('\n');
  const { ops, format } = parseAny(patch, TOOLS_FREE);
  assert.equal(format, 'begin-patch');
  assert.equal(ops.filter((o) => o.kind === 'add').length, 1);
  assert.equal(ops.filter((o) => o.kind === 'update').length, 1);
  assert.equal(ops.filter((o) => o.kind === 'delete').length, 1);
  assert.equal(ops.filter((o) => o.kind === 'move').length, 1);
  assert.equal(hunkNew(hunksOf(ops.find((o) => o.kind === 'update')!)[0]), 'const a = 1;\nconst b = 3;');
});

test('Aider-style SEARCH/REPLACE blocks with a file header', () => {
  const txt = [
    'File: src/config.ts',
    '<<<<<<< SEARCH',
    'const timeout = 60;',
    '=======',
    'const timeout = 30;',
    '>>>>>>> REPLACE',
  ].join('\n');
  const { ops, format } = parseAny(txt, TOOLS_FREE);
  assert.equal(format, 'search-replace');
  assert.equal(ops.length, 1);
  assert.equal(ops[0].path, 'src/config.ts');
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'const timeout = 60;');
  assert.equal(hunkNew(hunksOf(ops[0])[0]), 'const timeout = 30;');
});

test('bare path header + fenced whole-file payload', () => {
  const txt = [
    'File: src/util.js',
    '```js',
    'export const add = (a, b) => a + b;',
    '```',
  ].join('\n');
  const { ops, format } = parseAny(txt, TOOLS_FREE);
  assert.equal(format, 'whole-file');
  assert.equal(ops[0].kind, 'write');
  assert.equal(ops[0].path, 'src/util.js');
  assert.equal(ops[0].content, 'export const add = (a, b) => a + b;\n');
});

test('messy pasted diff still parses end to end', () => {
  const messy = [
    'Sure, here you go:',
    '```diff',
    '  > --- a/src/app.js   ',
    '  > +++ b/src/app.js',
    '  > @@ -1,3 +1,3 @@',
    '  >  const a = 1;',
    '  > -const b = 2;  ',
    '  > +const b = 3;',
    '```',
  ].join('\r\n');
  const { ops } = parseAny(messy, TOOLS_FREE);
  assert.equal(ops.length, 1);
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'const a = 1;\nconst b = 2;');
  assert.equal(hunkNew(hunksOf(ops[0])[0]), 'const a = 1;\nconst b = 3;');
});

test('loose +/- lines without hunk headers', () => {
  const txt = 'File: src/x.js\n-const a = 1;\n+const a = 2;';
  const { ops } = parseAny(txt, TOOLS_FREE);
  assert.equal(ops.length, 1);
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'const a = 1;');
  assert.equal(hunkNew(hunksOf(ops[0])[0]), 'const a = 2;');
});

test('unsafe paths are rejected', () => {
  assert.equal(cleanPath('../etc/passwd'), null);
  assert.equal(cleanPath('/etc/passwd'), null);
  assert.equal(cleanPath('C:/Windows/system32'), null);
  assert.equal(cleanPath('src/../secret'), null);
  assert.equal(cleanPath('src/app.js'), 'src/app.js');
  assert.equal(cleanPath('src\\app.js'), 'src/app.js');
  const { ops, warnings } = parseAny('--- ../etc/passwd\n+++ ../etc/passwd\n@@ -1 +1 @@\n-x\n+y', TOOLS_FREE);
  assert.equal(ops.length, 0);
  assert.ok(warnings.some((w) => /unsafe|missing path/.test(w)));
});

test('normalizeText result can be passed straight into parseAny', () => {
  const norm = normalizeText('--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-x\n+y');
  const { ops } = parseAny(norm, TOOLS_FREE);
  assert.equal(ops.length, 1);
});

test('a hunk pasted without a path is kept as an unresolved update', () => {
  const { ops, warnings } = parseAny('@@ -10,3 +10,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;');
  assert.equal(ops.length, 1, 'the hunk is not dropped');
  assert.equal(ops[0].kind, 'update');
  assert.equal(ops[0].path, null);
  assert.equal(ops[0].unresolved, true);
  assert.equal(hunksOf(ops[0])[0].startOld, 10, 'the @@ line number survives for anchoring');
  assert.ok(warnings.some((w) => /located by its content/.test(w)));
});

test('a bare -/+ block with no header at all opens a pathless change', () => {
  const { ops, format } = parseAny('-const b = 2;\n+const b = 3;');
  assert.equal(format, 'unified');
  assert.equal(ops.length, 1);
  assert.equal(ops[0].unresolved, true);
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'const b = 2;');
  assert.equal(hunkNew(hunksOf(ops[0])[0]), 'const b = 3;');
});

test('a pathless hunk still honours the documents own path header', () => {
  const { ops } = parseAny('File: src/x.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;');
  assert.equal(ops.length, 1);
  assert.equal(ops[0].path, 'src/x.js');
  assert.equal(ops[0].unresolved, undefined, 'an explicit path means no search is needed');
});

test('a bare body (no @@ at all) keeps its run structure', () => {
  const { ops } = parseAny(['-const a = 1;', '+const a = 10;', '-const b = 2;', '+const b = 20;'].join('\n'));
  assert.equal(ops.length, 1);
  assert.equal(ops[0].path, null);
  assert.equal(ops[0].unresolved, true);
  assert.equal(ops[0].bare, true);
  assert.deepEqual(ops[0]!.runs!.map((r) => r.type), ['del', 'add', 'del', 'add']);
  // The default reading is the literal one: everything in paste order.
  assert.equal(hunkOld(hunksOf(ops[0])[0]), 'const a = 1;\nconst b = 2;');
  assert.equal(hunkNew(hunksOf(ops[0])[0]), 'const a = 10;\nconst b = 20;');
});

test('a bare body keeps context lines and treats blank lines as separators', () => {
  const ctx = parseAny([' keep();', '-const a = 1;', '+const a = 10;', ' tail();'].join('\n'));
  assert.deepEqual(ctx.ops[0]!.runs!.map((r) => r.type), ['ctx', 'del', 'add', 'ctx']);
  assert.equal(hunkOld(hunksOf(ctx.ops[0])[0]), 'keep();\nconst a = 1;\ntail();');

  const blank = parseAny(['-const a = 1;', '+const a = 10;', '', '-const b = 2;', '+const b = 20;'].join('\n'));
  assert.equal(blank.ops.length, 1, 'a blank line does not split the op');
  assert.deepEqual(blank.ops[0]!.runs!.map((r) => r.type), ['del', 'add', 'blank', 'del', 'add']);
});

test('a bare deletion-only body is accepted, prose around it is not swallowed', () => {
  const dels = parseAny(['-const a = 1;', '-const b = 2;'].join('\n'));
  assert.equal(dels.ops.length, 1);
  assert.equal(dels.ops[0]!.bare, true);
  assert.equal(hunkNew(hunksOf(dels.ops[0])[0]), '', 'a deletion-only body adds nothing');

  const prose = parseAny(['-const a = 1;', '+const a = 10;', 'Hope this helps!'].join('\n'));
  assert.equal(prose.ops[0]!.runs!.length, 2, 'the trailing prose line ends the paste');
  assert.equal(hunkOld(hunksOf(prose.ops[0])[0]), 'const a = 1;');
});


