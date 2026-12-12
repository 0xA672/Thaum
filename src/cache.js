// Tiny LRU used to memoize normalizeText -> parseAny. The same diff is re-sent
// several times in an agent loop and the pipeline is deterministic, so caching
// is a pure win. Kept dependency-free and intentionally small.

import { createHash } from 'node:crypto';

export function hashText(text) {
  return createHash('sha1').update(String(text)).digest('hex');
}

export function createLru(max = 64) {
  const limit = Math.max(0, Number(max) || 0);
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (limit <= 0) return value;
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) map.delete(map.keys().next().value);
      return value;
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}
