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
/**
 * A stable string for a value that may not be JSON: sorted keys so two equal
 * rule sets written in a different order share a fingerprint, and explicit
 * markers for the things JSON silently drops (functions, regexes, undefined)
 * so two *different* rule sets can never collide on `{}`.
 */
export function canonicalKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'function') {
    const fn = value as (...args: unknown[]) => unknown;
    return `fn:${fn.name || 'anonymous'}:${Function.prototype.toString.call(fn).length}`;
  }
  if (t === 'bigint') return `bigint:${String(value)}`;
  if (t === 'number') return Number.isFinite(value as number) ? `num:${String(value)}` : `num:${String(value)}`;
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (t === 'symbol') return `symbol:${String((value as symbol).description ?? '')}`;
  if (value instanceof RegExp) return `re:${value.source}/${value.flags}`;
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k])}`).join(',')}}`;
}

export function configFingerprint(opts: Opts = {}): string {
  const parts = [
    opts.keepTrailingWs ? 'ws1' : 'ws0',
    opts.gutter === false ? 'gut0' : 'gut1',
    String(opts.root ?? ''),
    String(opts.defaultPath ?? ''),
    String(opts.lang ?? ''),
    Array.isArray(opts.rules) ? canonicalKey(opts.rules) : '[]',
    opts.languages && typeof opts.languages === 'object' ? canonicalKey(opts.languages) : '{}',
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
