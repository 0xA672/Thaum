import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countOccurrences, locate, stripLineNumbers, candidateTexts,
  reanchorHunk, anchorOps, verifyOps, isTruncated,
} from '../src/anchors.js';
import { parseAny, hunkOld, hunkNew } from '../src/diff-parser.js';

const DIFF = [
  '--- a/x.js',
  '+++ b/x.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const TABBED = '\tconst a = 1;\n\tconst b = 2;\nconst c = 4;';

test('countOccurrences counts every start position', () => {
  assert.equal(countOccurrences('aXbXc', 'X'), 2);
  // Overlapping hits matter: a repeated block must never look unique.
  assert.equal(countOccurrences('aaaa', 'aa'), 3);
  assert.equal(countOccurrences('abc', ''), 0);
  const text = Array(30).fill('old').join('\n');
  assert.equal(countOccurrences(text, Array(16).fill('old').join('\n')), 15);
});

test('stripLineNumbers recovers file text from a read result', () => {
  assert.equal(stripLineNumbers('1: a\n2: b'), 'a\nb');
  assert.equal(stripLineNumbers('plain\ntext'), null);
  const candidates = candidateTexts('1: a\n2: b');
  assert.equal(candidates.length, 2);
  assert.equal(candidates[1], 'a\nb');
});

test('locate distinguishes exact, loose and missing anchors', () => {
  const exact = locate('a\nb\nc', 'a\nb');
  assert.equal(exact.kind, 'exact');
  assert.equal(exact.count, 1);

  const loose = locate('\ta\n\tb\nc', 'a\nb');
  assert.equal(loose.kind, 'loose');
  assert.equal(loose.count, 1);

  const missing = locate('a\nb', 'zzz');
  assert.equal(missing.kind, 'none');
  assert.equal(missing.count, 0);
});

test('reanchorHunk rebuilds an edit from the file\'s real indentation', () => {
  const hunk = {
    changes: [
      { type: 'ctx', text: '  const a = 1;' },
      { type: 'del', text: '  const b = 2;' },
      { type: 'add', text: '  const b = 3;' },
    ],
    header: null,
    startOld: 1,
    startNew: 1,
  };
  const re = reanchorHunk(TABBED, hunk);
  assert.ok(re);
  assert.equal(re.expanded, false);
  const rebuilt = { ...hunk, changes: re.changes };
  assert.equal(hunkOld(rebuilt), '\tconst a = 1;\n\tconst b = 2;');
  assert.equal(hunkNew(rebuilt), '\tconst a = 1;\n\tconst b = 3;');
});

test('reanchorHunk grows context until an ambiguous anchor is unique', () => {
  const file = 'a\nsame\nb\nc\nsame\nd';
  const hunk = {
    changes: [{ type: 'del', text: 'same' }, { type: 'add', text: 'SAME' }],
    header: null,
    startOld: null,
    startNew: null,
  };
  const re = reanchorHunk(file, hunk);
  assert.ok(re);
  assert.equal(re.expanded, true);
  assert.match(re.old, /a\nsame\nb/);
});

test('anchorOps re-anchors drifted hunks and flags stale ones', () => {
  const { ops } = parseAny(DIFF);
  const fileTexts = new Map([['x.js', [TABBED]]]);
  const anchored = anchorOps(ops, fileTexts);
  assert.equal(anchored.warnings.length, 1);
  assert.match(anchored.warnings[0], /re-anchored/);
  assert.equal(hunkOld(anchored.ops[0].hunks[0]), '\tconst a = 1;\n\tconst b = 2;');
  assert.equal(hunkNew(anchored.ops[0].hunks[0]), '\tconst a = 1;\n\tconst b = 3;');

  const stale = anchorOps(ops, new Map([['x.js', ['nothing like the diff here']]]));
  assert.ok(stale.warnings.some((w) => /stale hunk/.test(w)));
});

test('verifyOps confirms the new text landed in the file', () => {
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', [TABBED]]])).ops;
  const after = new Map([['x.js', ['\tconst a = 1;\n\tconst b = 3;\nconst c = 4;']]]);
  const v = verifyOps(anchored, after);
  assert.deepEqual(v.problems, []);
  assert.deepEqual(v.confirmed, ['x.js']);

  const notApplied = verifyOps(anchored, new Map([['x.js', [TABBED]]]));
  assert.equal(notApplied.problems.length, 1);
  assert.equal(notApplied.problems[0].path, 'x.js');
});

test('collapsed, unified and fuzzy tiers handle whitespace-run drift', () => {
  const collapsed = locate('const  a = 1;\nconst b = 2;', 'const a = 1;\nconst b = 2;');
  assert.equal(collapsed.kind, 'collapsed');
  // Token-level unification is tried before the permissive fuzzy tier.
  assert.equal(locate('const a=1;\nconst b=2;', 'const a = 1;\nconst b = 2;').kind, 'unified');
  assert.equal(locate('const a=1;\nconst b=2;', 'const a = 1;\nconst b = 2;', { unify: false }).kind, 'none');
  assert.equal(locate('const a=1;\nconst b=2;', 'const a = 1;\nconst b = 2;', { unify: false, fuzzy: true }).kind, 'fuzzy');
  // String literals stay rigid, so token matching does not join them.
  assert.equal(locate("x = 'a b';", "x = 'ab';").kind, 'none');
});

test('truncated read results are detected and never anchored', () => {
  assert.equal(isTruncated('a\n... [truncated]'), true);
  assert.equal(isTruncated('a\n(3 more lines)'), true);
  assert.equal(isTruncated('a\nb'), false);
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', ['... [truncated]']]]));
  assert.ok(anchored.warnings.some((w) => /truncated/.test(w)));
});

test('stripLineNumbers handles cat -n and rejects non-monotonic numbers', () => {
  assert.equal(stripLineNumbers('1\ta\n2\tb'), 'a\nb');
  assert.equal(stripLineNumbers('1: a\n3: b'), null);
  assert.equal(stripLineNumbers('2024: a\n2026: b'), null);
});

test('anchorOps drops hunks that are already applied', () => {
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', ['const a = 1;\nconst b = 3;\n']]]));
  assert.equal(anchored.ops.length, 0);
  assert.ok(anchored.warnings.some((w) => /already applied/.test(w)));
});

test('exact verification fails when the old region is still present', () => {
  const { ops } = parseAny(DIFF);
  const anchored = anchorOps(ops, new Map([['x.js', ['const a = 1;\nconst b = 2;']]])).ops;
  const both = new Map([['x.js', ['const a = 1;\nconst b = 3;\n\nconst a = 1;\nconst b = 2;']]]);
  const v = verifyOps(anchored, both);
  assert.equal(v.problems.length, 1);
  assert.match(v.problems[0].reason, /oldString still present/);
});

test('verifyOps prefers an exact expected-content hash over substring presence', () => {
  const { ops } = parseAny(DIFF);
  const preTexts = new Map([['x.js', ['const a = 1;\nconst b = 2;']]]);
  const applied = verifyOps(ops, new Map([['x.js', ['const a = 1;\nconst b = 3;']]]), { preTexts });
  assert.deepEqual(applied.problems, []);
  assert.deepEqual(applied.confirmed, ['x.js']);

  const wrong = verifyOps(ops, new Map([['x.js', ['const a = 1;\nconst b = 4;']]]), { preTexts });
  assert.equal(wrong.problems.length, 1);
  assert.match(wrong.problems[0].reason, /expected content hash mismatch/);
});
