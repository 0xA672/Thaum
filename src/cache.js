// Tiny LRU used to memoize normalizeText -> parseAny. The same diff is re-sent
// several times in an agent loop and the pipeline is deterministic, so caching
// is a pure win. Kept dependency-free and intentionally small.

import { createHash } from 'node:crypto';

export function hashText(text) {
  return createHash('sha1').update(String(text)).digest('hex');
}

/**
 * Parsing depends on more than the paste: `root` rewrites paths, `defaultPath`
 * fills in a missing header, the rules change normalization, and the language
 * overrides change detection. Key the cache on all of it, or a parse cached
 * before a `--root` change leaks stale paths into the next request.
 */
export function configFingerprint(opts = {}) {
  const parts = [
    opts.keepTrailingWs ? 'ws1' : 'ws0',
    opts.gutter === false ? 'gut0' : 'gut1',
    String(opts.root ?? ''),
    String(opts.defaultPath ?? ''),
    String(opts.lang ?? ''),
    JSON.stringify(Array.isArray(opts.rules) ? opts.rules : []),
    JSON.stringify(opts.languages && typeof opts.languages === 'object' ? opts.languages : {}),
  ];
  return hashText(parts.join('\u0000')).slice(0, 16);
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
