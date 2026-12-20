// Tiny LRU used to memoize normalizeText -> parseAny. The same diff is re-sent
// several times in an agent loop and the pipeline is deterministic, so caching
// is a pure win. Kept dependency-free and intentionally small.

import { createHash } from 'node:crypto';
import type { Lru, Opts } from './types.js';

export function hashText(text: unknown): string {
  return createHash('sha1').update(String(text)).digest('hex');
}

/**
 * Parsing depends on more than the paste: `root` rewrites paths, `defaultPath`
 * fills in a missing header, the rules change normalization, and the language
 * overrides change detection. Key the cache on all of it, or a parse cached
 * before a `--root` change leaks stale paths into the next request.
 */
export function configFingerprint(opts: Opts = {}): string {
  const parts = [
    opts.keepTrailingWs ? 'ws1' : 'ws0',
    opts.gutter === false ? 'gut0' : 'gut1',
    String(opts.root ?? ''),
    String(opts.defaultPath ?? ''),
    String(opts.lang ?? ''),
    Array.isArray(opts.rules) ? JSON.stringify(opts.rules) : '[]',
    opts.languages && typeof opts.languages === 'object' ? JSON.stringify(opts.languages) : '{}',
  ];
  return hashText(parts.join('\u0000')).slice(0, 16);
}

/**
 * A fixed-size LRU over `Map`'s insertion order: `get` re-inserts, so the first
 * key is always the coldest. `max <= 0` disables storing without changing the
 * call shape (the value still passes through).
 */
export function createLru<T = any>(max = 64): Lru<T> {
  const limit = Math.max(0, Number(max) || 0);
  const map = new Map<string, T>();
  return {
    get(key: string): T | undefined {
      const value = map.get(key);
      if (value === undefined && !map.has(key)) return undefined;
      map.delete(key);
      map.set(key, value as T);
      return value;
    },
    set(key: string, value: T): T {
      if (limit <= 0) return value;
      map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        const coldest = map.keys().next();
        if (coldest.done) break;
        map.delete(coldest.value);
      }
      return value;
    },
    delete(key: string): void {
      map.delete(key);
    },
    clear(): void {
      map.clear();
    },
    get size(): number {
      return map.size;
    },
  };
}
