import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countOccurrences, locate, stripLineNumbers, candidateTexts,
  reanchorHunk, anchorOps, verifyOps, applyOpsToText, isTruncated,
} from '../src/anchors.js';
import { parseAny, hunkOld, hunkNew } from '../src/diff-parser.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

const DIFF = [
  '--- a/x.js',
  '+++ b/x.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
].join('\n');

const TABBED = '\tconst a = 1;\n\tconst b = 2;\nconst c = 4;';

test('countOccurrences counts distinct line-start placements', () => {
  assert.equal(countOccurrences('aX\nbXc', 'X'), 2);
  // Two hits on one line are one placement: "aa" fits inside "aaa" only by
  // sharing characters, so the anchor is not ambiguous. This is the same unit
  // locate() counts in.
  assert.equal(countOccurrences('aaa', 'aa'), 1);
  assert.equal(countOccurrences('aaaa', 'aa'), 1);
  assert.equal(countOccurrences('abc', ''), 0);
  // A block repeated on consecutive lines really is ambiguous.
  const text = Array(30).fill('old').join('\n');
  assert.equal(countOccurrences(text, Array(16).fill('old').join('\n')), 15);
  assert.equal(countOccurrences('}\n}\n}', '}\n}'), 2);
  // ...and locate agrees with it.
  assert.equal(locate(text, Array(16).fill('old').join('\n')).count, 15);
  assert.equal(locate('aaa', 'aa').count, 1);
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
  const hunk: Hunk = {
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
  const hunk: Hunk = {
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
  assert.equal(hunkOld(hunksOf(anchored.ops[0])[0]), '\tconst a = 1;\n\tconst b = 2;');
  assert.equal(hunkNew(hunksOf(anchored.ops[0])[0]), '\tconst a = 1;\n\tconst b = 3;');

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
  // The op is refused, not emitted unanchored: an unanchored edit lands unchecked.
  assert.deepEqual(anchored.ops, []);
  assert.deepEqual(anchored.refused.map((r) => r.path), ['x.js']);
  // A cut-off read-back can never be reported as verified either.
  const v = verifyOps(ops, new Map([['x.js', ['... [truncated]']]]));
  assert.deepEqual(v.confirmed, []);
  assert.match(v.problems[0].reason, /truncated/);
});

test('a file that merely mentions a truncation marker is not truncated', () => {
  // The bug: this file's own source matched its own TRUNCATION table, so it
  // could never be anchored, verified, or re-anchored.
  const source = [
    'const TRUNCATION = [',
    '  /<truncated>/i,',
    '  /\\.\\.\\.\\s*\\[\\s*truncated\\s*\\]/i,',
    '  /\\(\\s*\\d+\\s+more\\s+lines?\\s*\\)/i,',
    '  /\\[\\s*transcript\\s*\\]/i,',
    '];',
    'export const note = [...args]; // (3 more lines) ... (5 more) [truncated] <truncated>',
    'export function isTruncated(text) { return TRUNCATION.some((re) => re.test(text)); }',
  ].join('\n');
  assert.equal(isTruncated(source), false);
  // Notices at the tail still count, with or without a trailing newline.
  assert.equal(isTruncated(`${source}\n... [truncated]`), true);
  assert.equal(isTruncated('a\n(3 more lines)\n'), true);
  assert.equal(isTruncated('<truncated>\n'), true);
  assert.equal(isTruncated('... (5 more lines)'), true);
  // A marker mid-file is a mention, not a cut-off.
  assert.equal(isTruncated('(3 more lines)\nconst a = 1;'), false);
});

test('a hunk followed by prose still anchors on an oldString the file contains', () => {
  // The reported failure: the diff was correct, but the prose after it was
  // absorbed into the hunk as context, so oldString ended in "apply it".
  const msg = [
    'Here is the patch:',
    '',
    '```diff',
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
  const file = 'const a = 1;\nconst b = 2;\nconst c = 3;';
  const { ops } = parseAny(msg);
  const anchored = anchorOps(ops, new Map([['src/app.js', [file]]]));
  assert.deepEqual(anchored.refused, []);
  const emitted = hunksOf(anchored.ops[0])[0];
  assert.equal(emitted.receipt!.tier, 'exact');
  assert.equal(hunkOld(emitted), 'const a = 1;\nconst b = 2;');
  assert.ok(file.includes(hunkOld(emitted)));
});

test('an edit to a file that mentions truncation can still be anchored and verified', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/anchors.js', import.meta.url), 'utf8');
  assert.ok(source.includes('const TRUNCATION = ['), 'fixture drifted');
  assert.equal(isTruncated(source), false);

  const op: Op = {
    kind: 'update',
    path: 'src/anchors.js',
    hunks: [{
      changes: [
        { type: 'del', text: 'const TRUNCATION = [' },
        { type: 'add', text: 'const TRUNCATION = [ // test' },
      ],
      header: null,
      startOld: null,
      startNew: null,
    }],
  };
  const anchored = anchorOps([op], new Map([['src/anchors.js', [source]]]));
  assert.deepEqual(anchored.refused, []);
  assert.equal(anchored.ops.length, 1);
  assert.equal(hunksOf(anchored.ops[0])[0].receipt!.tier, 'exact');
  assert.equal(hunkNew(hunksOf(anchored.ops[0])[0]), 'const TRUNCATION = [ // test');

  const after = source.replace('const TRUNCATION = [', 'const TRUNCATION = [ // test');
  const v = verifyOps(anchored.ops, new Map([['src/anchors.js', [after]]]), {
    preTexts: new Map([['src/anchors.js', [source]]]),
  });
  assert.deepEqual(v.problems, []);
  assert.deepEqual(v.confirmed, ['src/anchors.js']);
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

test('the @@ header is a prior that resolves an ambiguous anchor', () => {
  const file = '}\nbody\n}\nbody\n}\n';
  const narrowed = locate(file, '}', { startOld: 3 }); // header line 3 -> index 2
  assert.equal(narrowed.count, 1);
  assert.equal(narrowed.indices[0], 2);
  assert.equal(narrowed.drift, 0);
  assert.equal(narrowed.candidates, 3);
  assert.equal(narrowed.prior, true);

  assert.equal(locate(file, '}').count, 3); // no header: still ambiguous

  // A header further away than the drift window is discarded, never preferred.
  const spread = `dup\n${Array(9).fill('pad').join('\n')}\ndup\n`;
  const far = locate(spread, 'dup', { startOld: 5, driftWindow: 2 }); // prior line 4
  assert.equal(far.count, 2);
  const near = locate(spread, 'dup', { startOld: 5 });
  assert.equal(near.count, 1);
  assert.equal(near.indices[0], 0);
});

test('anchorOps disambiguates with the header and records the drift', () => {
  const diff = ['--- a/x.js', '+++ b/x.js', '@@ -3,1 +3,1 @@', '-}', '+};', ''].join('\n');
  const { ops } = parseAny(diff);
  assert.equal(hunksOf(ops[0])[0].startOld, 3);
  const anchored = anchorOps(ops, new Map([['x.js', ['}\nbody\n}\nbody\n}\n']]]));
  const receipt = hunksOf(anchored.ops[0])[0].receipt;
  assert.equal(receipt!.tier, 'exact');
  assert.equal(receipt!.drift, 0);
  assert.equal(receipt!.unique, true);
  assert.match(anchored.warnings.join('\n'), /@@ header as a prior/);
  // The chosen '}' is ambiguous in the file, so context grows around it: the edit
  // must be unique for the harness, not just unique to the prior.
  assert.equal(hunkOld(hunksOf(anchored.ops[0])[0]), 'body\n}\nbody');
  assert.equal(hunkNew(hunksOf(anchored.ops[0])[0]), 'body\n};\nbody');
  assert.equal(locate(['}\nbody\n}\nbody\n}\n'].join('\n'), hunkOld(hunksOf(anchored.ops[0])[0])).count, 1);
});

test('a stale hunk is repaired by a three-way merge against the pre-image', () => {
  const base = 'line1\nline2\nline3\nline4\n';
  const current = 'LINE1\nline2\nline3\nline4\n'; // changed underneath the paste
  const hunk: Hunk = {
    header: null,
    changes: [
      { type: 'ctx', text: 'line1' },
      { type: 'ctx', text: 'line2' },
      { type: 'del', text: 'line3' },
      { type: 'add', text: 'LINE3' },
      { type: 'ctx', text: 'line4' },
    ],
    startOld: 1,
    startNew: 1,
  };
  const ops: Op[] = [{ kind: 'update', path: 'x.js', hunks: [hunk] }];
  const out = anchorOps(ops, new Map([['x.js', [current]]]), { bases: new Map([['x.js', [base]]]) });
  assert.match(out.warnings.join('\n'), /repaired by a three-way merge/);
  assert.equal(hunksOf(out.ops[0])[0].receipt!.tier, 'merge3');
  assert.equal(hunkOld(hunksOf(out.ops[0])[0]), current);
  assert.equal(hunkNew(hunksOf(out.ops[0])[0]), 'LINE1\nline2\nLINE3\nline4\n');
});

test('a stale hunk that overlaps the drift conflicts instead of merging', () => {
  const base = 'line1\nline2\nline3\n';
  const current = 'line1\nline2\nCHANGED\n';
  const hunk: Hunk = {
    header: null,
    changes: [{ type: 'del', text: 'line3' }, { type: 'add', text: 'LINE3' }],
    startOld: 3,
    startNew: 3,
  };
  const ops: Op[] = [{ kind: 'update', path: 'x.js', hunks: [hunk] }];
  const out = anchorOps(ops, new Map([['x.js', [current]]]), { bases: new Map([['x.js', [base]]]) });
  assert.match(out.warnings.join('\n'), /conflicted in 1 region/);
  assert.match(out.warnings.join('\n'), /stale hunk/);
  assert.equal(hunksOf(out.ops[0])[0].receipt!.tier, 'stale');
});

test('verifyOps confirms a landed one-line add even when the line is not unique', () => {
  const op: Op = {
    kind: 'update',
    path: 'x.js',
    hunks: [{ header: null, changes: [{ type: 'add', text: '}' }], startOld: null, startNew: null }],
  };
  const after = new Map([['x.js', ['a', '}', 'b', '}'].join('\n')]]);
  const v = verifyOps([op], after);
  assert.deepEqual(v.problems, []);
  assert.deepEqual(v.confirmed, ['x.js']);
});

test('an end-of-file append is visible to hash verification', () => {
  const op: Op = {
    kind: 'update',
    path: 'x.js',
    hunks: [{ header: null, startOld: null, startNew: null, changes: [{ type: 'add', text: 'tail' }], atEof: true }],
  };
  const pre = new Map([['x.js', ['a\nb\n']]]);
  const after = new Map([['x.js', ['a\nb\ntail\n']]]);
  const v = verifyOps([op], after, { preTexts: pre });
  assert.deepEqual(v.problems, []);
  assert.deepEqual(v.confirmed, ['x.js']);

  const applied = applyOpsToText('a\nb\n', [op]);
  assert.equal(applied.ok, true);
  assert.equal(applied.text, 'a\nb\ntail\n');
});

test('a banner line before a numbered body does not defeat gutter detection', () => {
  // A read tool that prefixes a header. The first line is not numbered, so a
  // detector that gave up on the ratio seen so far would leave the gutter in.
  const body = Array.from({ length: 40 }, (_, i) => `${i + 1}\tconst v${i} = ${i};`);
  const stripped = stripLineNumbers(['here is src/a.ts:', ...body].join('\n'));
  assert.ok(stripped, 'the numbered body is still recognised');
  assert.equal(stripped!.split('\n')[0], 'here is src/a.ts:', 'the banner line is left alone');
  assert.equal(stripped!.split('\n')[1], 'const v0 = 0;');
});
