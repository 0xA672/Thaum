import test from 'node:test';
import assert from 'node:assert/strict';
import { configFingerprint, createLru, hashText } from '../src/cache.js';

test('the parse cache fingerprint changes with the config, not just the text', () => {
  const base = {
    keepTrailingWs: false, root: '/a', defaultPath: '', lang: 'auto', rules: [] as any[],
  };
  assert.equal(configFingerprint(base), configFingerprint({ ...base }));
  // A cached parse under one root must never serve the next root's paths.
  assert.notEqual(configFingerprint(base), configFingerprint({ ...base, root: '/b' }));
  assert.notEqual(configFingerprint(base), configFingerprint({ ...base, keepTrailingWs: true }));
  assert.notEqual(configFingerprint(base), configFingerprint({ ...base, defaultPath: 'x.js' }));
  assert.notEqual(configFingerprint(base), configFingerprint({ ...base, lang: 'py' }));
  assert.notEqual(configFingerprint(base), configFingerprint({ ...base, rules: [{ from: 'a', to: 'b' }] }));
  assert.match(configFingerprint(base), /^[0-9a-f]{16}$/);
});

test('the LRU is bounded and moves a hit to the front', () => {
  const lru = createLru(2);
  lru.set('a', 1);
  lru.set('b', 2);
  assert.equal(lru.get('a'), 1);
  lru.set('c', 3);
  assert.equal(lru.get('b'), undefined);
  assert.equal(lru.size, 2);
  assert.equal(hashText('x'), hashText('x'));
  assert.notEqual(hashText('x'), hashText('y'));
});
