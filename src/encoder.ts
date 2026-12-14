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
  // token = { bytes: Buffer } — base tokens are single bytes.
  let cur = ids.map((id) => ({ bytes: Buffer.from([id]) }));
  let guard = 0;
  while (guard < 512) {
    guard += 1;
    let bestKey: string | null = null;
    let bestRank = Infinity;
    let bestI = -1;
    for (let i = 0; i + 1 < cur.length; i += 1) {
      const key = Buffer.concat([cur[i].bytes, cur[i + 1].bytes]).toString('base64');
      const r = rank.get(key);
      if (r !== undefined && r < bestRank) {
        bestRank = r;
        bestKey = key;
        bestI = i;
      }
    }
    if (bestKey === null) break;
    const merged = Buffer.from(bestKey, 'base64');
    const next = [];
    let shrank = false;
    for (let i = 0; i < cur.length; i += 1) {
      if (i === bestI) {
        next.push({ bytes: merged });
        i += 1;
        shrank = true;
        continue;
      }
      // A later identical pair: compare byte-sequences, not base64.
      if (i + 1 < cur.length) {
        const a = cur[i].bytes;
        const b = cur[i + 1].bytes;
        const same =
          a.length + b.length === merged.length &&
          Buffer.compare(a, merged.subarray(0, a.length)) === 0 &&
          Buffer.compare(b, merged.subarray(a.length)) === 0;
        if (same) {
          next.push({ bytes: merged });
          i += 1;
          shrank = true;
          continue;
        }
      }
      next.push(cur[i]);
    }
    if (!shrank) break;
    cur = next;
  }
  return cur.length;
}

class Cl100kEncoder {
  b2i: Map<number, number>;
  rank: Map<string, number>;
  pat: RegExp;

  constructor(data: Cl100kData) {
    this.b2i = new Map(Object.entries(data.b2i).map(([k, v]) => [Number(k), Number(v)]));
    // Rank table keyed by the base64 of the full merged byte sequence
    // (A ++ B) — exactly the b64 field of the .tiktoken file. No folding
    // to first/last byte, so all 100256 rules are preserved.
    this.rank = new Map(Object.entries(data.rank).map(([k, v]) => [k, Number(v)]));
    // The pre-tokenization regex, JS-adapted from the vendored pat.
    this.pat = new RegExp(data.pat, 'gu');
  }

  /** Count cl100k_base tokens in a string. Matches tiktoken exactly. */
  encode(text: unknown): number {
    const s = String(text ?? '');
    if (!s.length) return 0;
    this.pat.lastIndex = 0;
    let total = 0;
    let m;
    while ((m = this.pat.exec(s))) {
      total += this._chunkCount(m[0]);
      if (m.index === this.pat.lastIndex) this.pat.lastIndex += 1; // zero-width guard
    }
    return total;
  }

  _chunkCount(chunk: string): number {
    const bytes = Buffer.from(chunk, 'utf8');
    const ids: number[] = [];
    for (const b of bytes) {
      const id = this.b2i.get(b);
      if (id !== undefined) ids.push(id);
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

/** Warm the encoder at startup so the first request is not slow. */
export function initEncoder(): void {
  try {
    load();
  } catch (err) {
    console.warn(`[symbolic] ${(err as Error).message}`);
  }
}
