import test from 'node:test';
import assert from 'node:assert/strict';
import {
  remember, recall, compact, shouldCompact, describeMemory, memorySize, resetMemory,
  rejectedPaths,
  MAX_ENTRIES, ONE_SHOT_TTL_MS,
} from '../src/memory.js';

test('memory is per session and never leaks across them', () => {
  resetMemory();
  remember({ kind: 'edit', text: 'edited src/a.js', session: 'one' });
  remember({ kind: 'fact', text: 'the repo uses tabs', session: 'two' });
  assert.equal(memorySize('one'), 1);
  assert.equal(memorySize('two'), 1);
  assert.equal(recall('one')[0].text, 'edited src/a.js');
  assert.equal(recall('three').length, 0);
});

test('a fact/choice with the same key keeps only the newest value', () => {
  resetMemory();
  remember({ kind: 'choice', key: 'target', text: 'src/a.js' });
  remember({ kind: 'choice', key: 'target', text: 'src/b.js' });
  const list = recall('default');
  assert.equal(list.length, 1);
  assert.equal(list[0].text, 'src/b.js');
});

test('edits and notes are one-shot, facts and choices are not', () => {
  resetMemory();
  assert.equal(remember({ kind: 'edit', text: 'x' }).oneShot, true);
  assert.equal(remember({ kind: 'note', text: 'y' }).oneShot, true);
  assert.equal(remember({ kind: 'fact', text: 'z' }).oneShot, false);
  assert.equal(remember({ kind: 'choice', text: 'w' }).oneShot, false);
});

test('compaction drops expired one-off notes and keeps conclusions', () => {
  resetMemory();
  const old = ONE_SHOT_TTL_MS + 1000;
  remember({ kind: 'edit', text: 'one-off', now: 1000 });
  remember({ kind: 'fact', text: 'durable', now: 1000 });
  const report = compact({ now: 1000 + old });
  assert.equal(report.removed.length, 1);
  assert.equal(report.removed[0].text, 'one-off');
  assert.equal(report.kept, 1);
  assert.match(report.text, /Compacted 1 memory item\(s\): 1 expired, 0 superseded, 0 evicted; 1 kept/);
  assert.deepEqual(recall('default').map((e) => e.text), ['durable']);
});

test('compaction keeps a one-off that was actually recalled', () => {
  resetMemory();
  const entry = remember({ kind: 'edit', text: 'used once', now: 1000 });
  entry.uses = 2;
  const report = compact({ now: 1000 + ONE_SHOT_TTL_MS + 1000 });
  assert.equal(report.removed.length, 0);
  assert.equal(report.kept, 1);
});

test('compaction collapses duplicate conclusions and says how many', () => {
  resetMemory();
  // Two entries sharing a key are only possible when one was written as one-shot.
  remember({ kind: 'note', key: 'k', text: 'first', now: 1000 });
  remember({ kind: 'fact', key: 'k', text: 'second', now: 2000 });
  const report = compact({ now: 2000 });
  assert.ok(report.removed.length >= 1);
  const kept = recall('default');
  assert.ok(kept.some((e) => e.text === 'second'));
});

test('compaction caps the ring, dropping least-used one-offs first', () => {
  resetMemory();
  for (let i = 0; i < MAX_ENTRIES; i += 1) {
    remember({ kind: 'fact', key: `fact-${i}`, text: `fact ${i}`, now: 1000 + i });
  }
  // A recalled one-off must survive a burst that would drop it under blind
  // FIFO: eviction happens inside `remember` with the same priority rules as
  // compaction's cap, so the least-used oldest durable entry goes instead of
  // the recalled note.
  const used = remember({ kind: 'note', key: 'used', text: 'important note', now: 2000 });
  assert.equal(memorySize('default'), MAX_ENTRIES); // `remember` already evicted one stale entry
  // Set `uses` *before* the burst so the recalled note outranks the facts.
  used.uses = 5;
  for (let i = 0; i < 4; i += 1) {
    remember({ kind: 'note', key: `burst-${i}`, text: `burst ${i}`, now: 3000 + i });
  }
  assert.equal(memorySize('default'), MAX_ENTRIES);
  assert.ok(recall('default').some((e) => e.text === 'important note'));
  assert.ok(!recall('default').some((e) => e.key === 'fact-0'), 'least-used oldest durable evicted first');
  assert.ok(!recall('default').some((e) => e.key === 'fact-1'), 'second-oldest least-used durable evicted');
  // And `compact`'s cap still trims a busy ring down further.
  const report = compact({ now: 4000, max: 4 });
  assert.ok(report.kept <= 4);
  assert.ok(recall('default').some((e) => e.text === 'important note'));
});
test('compact keeps newest-last when a newer one-shot duplicate wins, and merges uses', () => {
  resetMemory();
  // Two one-shots sharing a key are the only way both stay in the ring:
  // `remember` does not dedupe one-shots, so compaction is the only thing
  // that collapses them. The newer one must survive *and* stay last
  // (newest-last invariant), with the older one's `uses` carried over.
  const old = remember({ kind: 'note', key: 'rejected:src/foo.ts', text: 'first', now: 1000 });
  old.uses = 2;
  const newer = remember({ kind: 'note', key: 'rejected:src/foo.ts', text: 'second', now: 2000 });
  assert.equal(recall('default').length, 2, 'both one-shots stay in the ring');
  const report = compact({ now: 3000 });
  assert.equal(report.removed.length, 1);
  assert.equal(report.removed[0].id, old.id);
  const kept = recall('default');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, newer.id);
  assert.equal(kept[0].uses, 2);
  assert.match(report.text, /1 superseded/);
});

test('a durable re-statement beats a one-off of the same key, whatever the uses', () => {
  resetMemory();
  const note = remember({ kind: 'note', key: 'target', text: 'old note', now: 1000 });
  note.uses = 99;
  remember({ kind: 'fact', key: 'target', text: 'real target', now: 2000 });
  const report = compact({ now: 2000 });
  assert.equal(report.removed.length, 1);
  assert.equal(report.removed[0].id, note.id);
  assert.deepEqual(recall('default').map((e) => e.text), ['real target']);
});

test('remember() evicts by priority, not blind FIFO, when the ring overflows', () => {
  resetMemory();
  for (let i = 0; i < MAX_ENTRIES; i += 1) {
    remember({ kind: 'fact', key: `f-${i}`, text: `f ${i}`, now: 1000 + i });
  }
  const hot = remember({ kind: 'note', key: 'hot', text: 'hot note', now: 2000 });
  hot.uses = 3;
  // A burst of fresh one-offs must not evict the durable conclusions with
  // lower `at` than `hot`… but it does evict the coldest facts, and it
  // never evicts the entry it just pushed.
  for (let i = 0; i < 4; i += 1) {
    remember({ kind: 'note', key: `b-${i}`, text: `b ${i}`, now: 3000 + i });
  }
  assert.equal(memorySize('default'), MAX_ENTRIES);
  assert.ok(recall('default').some((e) => e.text === 'hot note'));
  assert.ok(!recall('default').some((e) => e.key === 'f-0'), 'coldest fact went first');
});

test('describeMemory and rejectedPaths respect limit 0', () => {
  resetMemory();
  remember({ kind: 'note', key: 'rejected:src/a.ts', text: 'rejected src/a.ts', now: 1000 });
  remember({ kind: 'note', key: 'rejected:src/b.ts', text: 'rejected src/b.ts', now: 2000 });
  assert.match(describeMemory('default', 0), /Nothing remembered yet/);
  assert.deepEqual(rejectedPaths('default', 0), []);
  assert.deepEqual(rejectedPaths('default'), ['src/b.ts', 'src/a.ts']);
});

test('empty or blank session names normalise to default everywhere', () => {
  resetMemory();
  remember({ kind: 'fact', text: 'fact', session: '   ' });
  assert.equal(memorySize(''), 1);
  assert.equal(memorySize('  '), 1);
  assert.equal(recall('')[0].text, 'fact');
  assert.equal(shouldCompact(''), false);
  assert.match(describeMemory(''), /1 item\(s\) remembered/);
  compact({ session: '', now: 1 });
  assert.equal(memorySize(undefined), 1);
});

test('fully expired sessions drop out of the ring instead of pinning an empty bucket', () => {
  resetMemory();
  remember({ kind: 'note', text: 'stale', session: 'ghost', now: 1000 });
  const report = compact({ session: 'ghost', now: 1000 + ONE_SHOT_TTL_MS + 1000 });
  assert.equal(report.kept, 0);
  assert.equal(memorySize('ghost'), 0);
  assert.equal(recall('ghost').length, 0);
});

test('compaction report counts each removal rule', () => {
  resetMemory();
  // One expired unused one-off, one superseded pair, and a cap that evicts one.
  remember({ kind: 'note', key: 'x', text: 'stale x', now: 1000 });
  const keepMe = remember({ kind: 'note', key: 'k', text: 'first k', now: 1000 });
  keepMe.uses = 5;
  remember({ kind: 'note', key: 'k', text: 'second k', now: 2000 });
  remember({ kind: 'fact', key: 'first', text: 'first durable', now: 1000 });
  remember({ kind: 'fact', key: 'survivor', text: 'survivor', now: 2000 });
  const report = compact({ now: 1000 + ONE_SHOT_TTL_MS + 1000, max: 1 });
  assert.equal(report.removed.length, 4);
  // The superseding winner (`second k`) still has the highest recall weight,
  // so the cap drops both unused durables instead.
  assert.match(report.text, /1 expired, 1 superseded, 2 evicted; 1 kept/);
});

test('shouldCompact fires at the threshold, and describeMemory lists entries', () => {
  resetMemory();
  assert.equal(shouldCompact('default', 2), false);
  remember({ kind: 'fact', text: 'one' });
  remember({ kind: 'fact', text: 'two' });
  assert.equal(shouldCompact('default', 2), true);
  assert.match(describeMemory('default'), /2 item\(s\) remembered:/);
  assert.match(describeMemory('default'), /\[fact\] one/);
  assert.match(describeMemory('nobody'), /Nothing remembered yet/);
});
