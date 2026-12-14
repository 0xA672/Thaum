import test from 'node:test';
import assert from 'node:assert/strict';
import {
  remember, recall, compact, shouldCompact, describeMemory, memorySize, resetMemory,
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
  assert.match(report.text, /Compacted 1 memory item\(s\): 1 one-off, 0 superseded; 1 kept/);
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
  const used = remember({ kind: 'note', key: 'used', text: 'important note', now: 2000 });
  used.uses = 5;
  const report = compact({ now: 2000, max: 4 });
  assert.ok(report.kept <= 4);
  assert.ok(recall('default').some((e) => e.text === 'important note'));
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
