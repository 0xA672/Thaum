// cl100k_base BPE encoder (count-only, faithful to tiktoken's algorithm).
//
// Data layout (downloaded by scripts/vendor-cl100k.js into
// src/vendor/cl100k_base/cl100k_base.json):
//
//   {
//     pat:  "<regex>",                        // pre-tokenization chunks
//     b2i:  { "0": "0", … },                  // byte value -> token id
//     rank: { "<b64 of A++B>": priority, … }, // FULL byte sequence -> rank
//   }
//
// The vendored .tiktoken is in the 2-field form ("b64 <rank>") where the
// single base64 field decodes to the *concatenated* bytes of the two
// merged tokens. The rank table is keyed by that full byte sequence, so
// every merge rule in the file is preserved (no first/last-byte folding,
// which is what makes the count match tiktoken exactly).
//
// Algorithm (same as tiktoken's `Encoding.encode`):
//   1. Pre-tokenize the text with the cl100k regex into chunks. Merges do
//      NOT cross chunk boundaries — this is the key insight that makes the
//      count match tiktoken exactly.
//   2. For each chunk, UTF-8 encode to bytes, map through b2i to token
//      ids, then greedily BPE-merge: at each step find the adjacent pair
//      with the lowest rank (the rank of the *full* concatenated byte
//      sequence of the pair), replace every occurrence with a fresh
//      placeholder token, repeat until no pair has a rank.
//   3. Sum the chunk token counts.
//
// The pre-tokenization regex is the cl100k_base pattern from tiktoken's
// openai_public.py, JS-adapted (no `(?i:…)`, no `++` atomic groups; the
// matched text is identical at every position).

import { readFileSync, existsSync } from 'node:fs';
import { repoFile } from './paths.js';

// The vendor JSON lives at <root>/src/vendor/cl100k_base/ both in source
// (src/encoder.js next to src/vendor/) and in the build (dist/src/encoder.js
// two levels up from the repo root). It is not a .ts file, so tsc never
// copies it; locating it from the nearest package.json (src/paths.js) is
// the one rule that holds for a source run, a dist run and an installed CLI.

/** The three-field vendored .tiktoken payload. */
interface Cl100kData {
  b2i: Record<string, number>;
  rank: Record<string, number>;
  pat: string;
}

let instance: Cl100kEncoder | null = null;

// Greedy BPE merge on a list of token ids (each base token is a single
// byte value; merged tokens carry their full byte sequence). Returns the
// final token count.
//
// rank: Map<base64 of A++B -> priority> — the key is exactly the b64 field
// of the .tiktoken file, i.e. the FULL byte sequence of the merged pair.
//
// Performance: instead of re-building candidate keys from scratch every
// step, each token caches the base64 of its byte sequence; a pair's key is
// then the concatenation of the two halves (b64(A++) ++ b64(B) is NOT
// b64(A||B) in general, so we concat the raw bytes first — cheap, since
// most tokens are 1–4 bytes). The per-step scan is O(n) with a small
// constant, which is the same complexity as tiktoken's own encoder.
function bpeMerge(ids: number[], rank: Map<string, number>): number {
  if (ids.length <= 1) return ids.length;
  // Each token is its raw byte sequence as a latin1 string (one char per byte).
  // A pair key is a plain string concatenation — no Buffer allocation or base64
  // encoding per adjacent pair per merge step — and the rebuild's equality
  // check is one string comparison. Output is byte-for-byte the same merge
  // order as before: lowest rank, leftmost tie-break, all equal pairs merged.
  let cur: string[] = ids.map((id) => String.fromCharCode(id));
  let guard = 0;
  while (guard < 512) {
    guard += 1;
    let best: string | null = null;
    let bestRank = Infinity;
    let bestI = -1;
    for (let i = 0; i + 1 < cur.length; i += 1) {
      const pair = cur[i] + cur[i + 1];
      const r = rank.get(pair);
      if (r !== undefined && r < bestRank) {
        bestRank = r;
        best = pair;
        bestI = i;
      }
    }
    if (best === null) break;
    const merged = best;
    const next: string[] = [];
    let shrank = false;
    for (let i = 0; i < cur.length; i += 1) {
      if (i === bestI) {
        next.push(merged);
        i += 1;
        shrank = true;
        continue;
      }
      // A later identical pair: compare the concatenated byte sequences.
      if (i + 1 < cur.length && cur[i] + cur[i + 1] === merged) {
        next.push(merged);
        i += 1;
        shrank = true;
        continue;
      }
      next.push(cur[i]);
    }
    if (!shrank) break;
    cur = next;
  }
  return cur.length;
}

export interface Cl100kEncodeInfo {
  tokens: number;
  chunkCount: number;
  firstChunk: string;
  firstTokens: number;
  lastChunk: string;
  lastTokens: number;
}

const CHUNK_CACHE_LIMIT = 65_536;
const CHUNK_CACHE_MAX_CHARS = 1024;

class Cl100kEncoder {
  b2i: Int32Array;
  rank: Map<string, number>;
  pat: RegExp;
  chunkCache: Map<string, number>;

  constructor(data: Cl100kData) {
    // Byte -> base token id as a flat 256-entry table; ids are 0..255.
    this.b2i = new Int32Array(256).fill(-1);
    for (const [k, v] of Object.entries(data.b2i)) {
      const b = Number(k);
      if (b >= 0 && b < 256) this.b2i[b] = Number(v);
    }
    // Rank table keyed by the raw byte sequence (latin1 string), decoded once
    // from the vendored base64 keys. No first/last-byte folding, so all 100256
    // rules are preserved.
    this.rank = new Map();
    for (const [k, v] of Object.entries(data.rank)) {
      this.rank.set(Buffer.from(k, 'base64').toString('latin1'), Number(v));
    }
    // The pre-tokenization regex, JS-adapted from the vendored pat.
    this.pat = new RegExp(data.pat, 'gu');
    this.chunkCache = new Map();
  }

  /** Count cl100k_base tokens in a string. Matches tiktoken exactly. */
  encode(text: unknown): number {
    const s = String(text ?? '');
    if (!s.length) return 0;
    this.pat.lastIndex = 0;
    let total = 0;
    let m;
    while ((m = this.pat.exec(s))) {
      total += this.chunkTokens(m[0]);
      if (m.index === this.pat.lastIndex) this.pat.lastIndex += 1; // zero-width guard
    }
    return total;
  }

  /** Encode and retain the first/last chunk counts for boundary adjustments. */
  encodeInfo(text: unknown): Cl100kEncodeInfo {
    const s = String(text ?? '');
    if (!s.length) {
      return { tokens: 0, chunkCount: 0, firstChunk: '', firstTokens: 0, lastChunk: '', lastTokens: 0 };
    }
    this.pat.lastIndex = 0;
    let total = 0;
    let chunkCount = 0;
    let firstChunk = '';
    let firstTokens = 0;
    let lastChunk = '';
    let lastTokens = 0;
    let m;
    while ((m = this.pat.exec(s))) {
      const chunk = m[0];
      const n = this.chunkTokens(chunk);
      total += n;
      chunkCount += 1;
      if (chunkCount === 1) {
        firstChunk = chunk;
        firstTokens = n;
      }
      lastChunk = chunk;
      lastTokens = n;
      if (m.index === this.pat.lastIndex) this.pat.lastIndex += 1; // zero-width guard
    }
    return { tokens: total, chunkCount, firstChunk, firstTokens, lastChunk, lastTokens };
  }

  /**
   * Count tokens for one pre-tokenized chunk, memoized across requests. BPE is
   * pure per chunk (merges never cross the regex boundary), so repeated JSON
   * syntax, common words and unchanged transcript messages are free after the
   * first pass. Very long chunks are not cached to keep the map bounded.
   */
  chunkTokens(chunk: string): number {
    const cached = this.chunkCache.get(chunk);
    if (cached !== undefined) return cached;
    const n = this._chunkCount(chunk);
    if (chunk.length <= CHUNK_CACHE_MAX_CHARS) {
      if (this.chunkCache.size >= CHUNK_CACHE_LIMIT) {
        const oldest = this.chunkCache.keys().next();
        if (!oldest.done) this.chunkCache.delete(oldest.value);
      }
      this.chunkCache.set(chunk, n);
    }
    return n;
  }

  _chunkCount(chunk: string): number {
    const bytes = Buffer.from(chunk, 'utf8');
    const ids: number[] = [];
    for (let i = 0; i < bytes.length; i += 1) {
      const id = this.b2i[bytes[i]];
      if (id >= 0) ids.push(id);
    }
    return bpeMerge(ids, this.rank);
  }
}

function load(): Cl100kEncoder {
  if (instance) return instance;
  const candidates = ['cl100k_base.json', 'tiktoken.json'].map((n) =>
    repoFile('src/vendor/cl100k_base', n),
  );
  let data: Cl100kData | null = null;
  for (const p of candidates) {
    if (existsSync(p)) {
      data = JSON.parse(readFileSync(p, 'utf8')) as Cl100kData;
      break;
    }
  }
  if (!data || !data.rank || !data.b2i || !data.pat) {
    throw new Error(
      'cl100k_base vendor data not found at src/vendor/cl100k_base/. ' +
      'Run: node scripts/vendor-cl100k.js',
    );
  }
  instance = new Cl100kEncoder(data);
  return instance;
}

/** Count cl100k_base tokens in a string. Synchronous (encoder cached). */
export function encodeCl100k(text: unknown): number {
  return load().encode(text);
}

/** Count cl100k_base tokens for one pre-tokenized chunk. */
export function encodeCl100kChunk(chunk: unknown): number {
  return load().chunkTokens(String(chunk ?? ''));
}

/** Count tokens and return boundary chunk data used by message-level caches. */
export function encodeCl100kInfo(text: unknown): Cl100kEncodeInfo {
  return load().encodeInfo(text);
}

/** Warm the encoder at startup so the first request is not slow. */
export function initEncoder(): void {
  try {
    load();
  } catch (err) {
    console.warn(`[symbolic] ${(err as Error).message}`);
  }
}
