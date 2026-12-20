// cl100k_base BPE encoder (count-only, faithful to tiktoken's algorithm).
//
// Data layout (downloaded by scripts/vendor-cl100k.js into
// src/vendor/cl100k_base/cl100k_base.json):
//
// {
//   pat:  "<regex>",                        // pre-tokenization chunks
//   b2i:  { "0": "0", … },                  // byte value -> token id
//   rank: { "<b64 of A++B>": priority, … },  // FULL byte sequence -> rank
// }
//
// The vendored .tiktoken is in the 2-field form ("b64 <rank>") where the
// single base64 field decodes to the *concatenated* bytes of the two merged
// tokens. The rank table is keyed by that full byte sequence, so every merge
// rule in the file is preserved (no first/last-byte folding, which is what
// makes the count match tiktoken exactly).
//
// Algorithm (same as tiktoken's `Encoding.encode`):
// 1. Pre-tokenize the text with the cl100k regex into chunks. Merges do NOT
//    cross chunk boundaries — this is the key insight that makes the count
//    match tiktoken exactly.
// 2. For each chunk, UTF-8 encode to bytes, map through b2i to token ids,
//    then greedily BPE-merge: repeatedly merge the adjacent pair with the
//    lowest rank (leftmost on ties), and stop once no adjacent pair is a
//    merge rule.
// 3. Sum the chunk token counts.
//
// Performance notes (vs. the naive "concat + Map.get for every pair in every
// round" port): each adjacency caches its rank in a flat numeric array, so a
// merge re-hashes only the two adjacencies it touches — O(n) Map lookups per
// chunk instead of O(rounds·n) — and the min search is a tight numeric scan
// with no string allocation. One occurrence is merged per round (tiktoken's
// own loop), so the round count is bounded by n-1 and no artificial cap is
// needed (the previous fixed cap of 512 rounds could silently truncate BPE on
// chunks longer than ~512 bytes and overcount tokens). Rank-priority BPE is
// confluent: merging one occurrence per round yields the same final token
// sequence as merging all occurrences per round, so token counts are
// unchanged.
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

/** Sentinel in the pair-rank table for "this adjacent pair is not a rule". */
const NO_RANK = -1;

// Greedy BPE merge on a list of token byte values (each base token is one
// byte; merged tokens carry their full byte sequence). Returns the final
// token count.
//
// rank: Map<latin1 byte sequence -> priority> — the key is exactly the
// decoded b64 field of the .tiktoken file, i.e. the FULL byte sequence of the
// merged pair.
//
// Representation:
//   cur[i]      token i's byte sequence as a latin1 string (one char per
//               byte). Base tokens are the interned one-char strings, so
//               building `cur` allocates nothing.
//   pairRank[i] rank of the pair (cur[i], cur[i+1]), or NO_RANK.
//               Invariant: pairRank.length === cur.length - 1.
//
// Each round merges the leftmost lowest-rank adjacency (exactly tiktoken's
// loop). Only the two adjacencies touching the merge are re-hashed; the min
// search is a plain scan over the packed SMI `pairRank` array. The loop ends
// when no adjacency has a rank, i.e. after at most n-1 merges.
function bpeMerge(ids: number[], rank: Map<string, number>): number {
  const n = ids.length;
  if (n <= 1) return n;

  const cur: string[] = ids.map((id) => String.fromCharCode(id));

  const pairRank: number[] = new Array(n - 1).fill(NO_RANK);
  for (let i = 0; i + 1 < n; i += 1) {
    const r = rank.get(cur[i] + cur[i + 1]);
    if (r !== undefined) pairRank[i] = r;
  }

  for (;;) {
    // Leftmost adjacency with the lowest rank.
    let bestRank = Infinity;
    let bestI = -1;
    const last = cur.length - 1;
    for (let i = 0; i < last; i += 1) {
      const r = pairRank[i];
      if (r !== NO_RANK && r < bestRank) {
        bestRank = r;
        bestI = i;
      }
    }
    if (bestI < 0) return cur.length; // no mergeable pair -> final count

    // Merge the pair at bestI into one token.
    const merged = cur[bestI] + cur[bestI + 1];
    cur[bestI] = merged;
    cur.splice(bestI + 1, 1);

    // Retire the two stale adjacencies around the removed token, then insert
    // the single new (merged, next) adjacency when a next token exists; this
    // keeps the pairRank.length === cur.length - 1 invariant.
    pairRank.splice(bestI, 2);
    const next = cur[bestI + 1];
    if (next !== undefined) {
      const r = rank.get(merged + next);
      pairRank.splice(bestI, 0, r === undefined ? NO_RANK : r);
    }
    // The (previous, merged) adjacency changed as well.
    if (bestI > 0) {
      const r = rank.get(cur[bestI - 1] + merged);
      pairRank[bestI - 1] = r === undefined ? NO_RANK : r;
    }
  }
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
    for (const k in data.b2i) {
      const b = Number(k);
      if (b >= 0 && b < 256) this.b2i[b] = data.b2i[k];
    }

    // Rank table keyed by the raw byte sequence (latin1 string), decoded
    // once from the vendored base64 keys. No first/last-byte folding, so all
    // 100256 rules are preserved. `for…in` avoids materializing 100k
    // [key, value] pairs just to iterate them once.
    this.rank = new Map();
    for (const k in data.rank) {
      this.rank.set(Buffer.from(k, 'base64').toString('latin1'), data.rank[k]);
    }

    // The pre-tokenization regex, JS-adapted from the vendored pat.
    this.pat = new RegExp(data.pat, 'gu');
    this.chunkCache = new Map();
  }

  /** Count cl100k_base tokens in a string. Matches tiktoken exactly. */
  encode(text: unknown): number {
    const s = String(text ?? '');
    if (!s.length) return 0;
    const re = this.pat;
    re.lastIndex = 0;
    let total = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      total += this.chunkTokens(m[0]);
      if (m.index === re.lastIndex) re.lastIndex += 1; // zero-width guard
    }
    return total;
  }

  /** Encode and retain the first/last chunk counts for boundary adjustments. */
  encodeInfo(text: unknown): Cl100kEncodeInfo {
    const s = String(text ?? '');
    if (!s.length) {
      return { tokens: 0, chunkCount: 0, firstChunk: '', firstTokens: 0, lastChunk: '', lastTokens: 0 };
    }
    const re = this.pat;
    re.lastIndex = 0;
    let total = 0;
    let chunkCount = 0;
    let firstChunk = '';
    let firstTokens = 0;
    let lastChunk = '';
    let lastTokens = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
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
      if (m.index === re.lastIndex) re.lastIndex += 1; // zero-width guard
    }
    return { tokens: total, chunkCount, firstChunk, firstTokens, lastChunk, lastTokens };
  }

  /**
   * Count tokens for one pre-tokenized chunk, memoized across requests. BPE
   * is pure per chunk (merges never cross the regex boundary), so repeated
   * JSON syntax, common words and unchanged transcript messages are free
   * after the first pass. Very long chunks are not cached to keep the map
   * bounded.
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
    const byteLen = bytes.length;
    // 0- or 1-byte chunks cannot merge: the count is the byte count.
    if (byteLen <= 1) return byteLen;

    const b2i = this.b2i;
    const ids: number[] = [];
    for (let i = 0; i < byteLen; i += 1) {
      const id = b2i[bytes[i]];
      if (id >= 0) ids.push(id);
    }
    if (ids.length <= 1) return ids.length;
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
