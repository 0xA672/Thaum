// cl100k_base BPE encoder (count-only, faithful to tiktoken's algorithm).
//
// Data layout (downloaded by scripts/vendor-cl100k.js into
// src/vendor/cl100k_base/cl100k_base.json):
//
//   {
//     b2i:  { "0": "0", … },        // byte value -> token id (identity 0..255)
//     rank: { "A B": priority, … }, // "idA idB" -> merge priority (lower first)
//   }
//
// The vendored .tiktoken is in the 2-field form ("b64 <rank>") where the
// single base64 field decodes to the *concatenated* bytes of the two merged
// tokens. The rank table is keyed by (firstByte, lastByte) of that buffer,
// which is exactly the pair of token ids that get merged.
//
// Algorithm (same as tiktoken's `Encoding.encode`):
//   1. Pre-tokenize the text with the cl100k regex into chunks. Merges do
//      NOT cross chunk boundaries — this is the key insight that makes the
//      count match tiktoken exactly.
//   2. For each chunk, UTF-8 encode to bytes, map through b2i to token ids,
//      then greedily BPE-merge (lowest-rank pair first, all occurrences per
//      step). The final id-list length is the chunk's token count.
//   3. Sum the chunk counts.
//
// The pre-tokenization regex below is the cl100k_base pattern adapted for
// JS (no `(?i:…)`, no `++` atomic groups; the token boundaries are the
// same).

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VENDOR_DIR = new URL('./vendor/cl100k_base/', import.meta.url);
let instance = null;

// The cl100k_base pre-tokenization regex (JS-adapted). Each match is a
// chunk; BPE merges happen within a chunk and never cross its boundary.
const PAT = /'(?:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?[\p{L}]+|[\p{N}]{1,3}| ?[^\s\p{L}\p{N}][\r\n]*|\s+(?!\S)|\s+/gu;

// Greedy BPE merge on a list of token ids. Returns the final count.
// Merged tokens get a unique placeholder id (> 0xffff) so subsequent pairs
// can still be looked up in the rank table.
function bpeMerge(ids, rank) {
  if (ids.length <= 1) return ids.length;
  let cur = ids.slice();
  let placeholderCounter = 0xffff;
  let guard = 0;
  while (guard < 512) {
    guard += 1;
    let bestKey = null;
    let bestRank = Infinity;
    for (let i = 0; i + 1 < cur.length; i += 1) {
      const key = `${cur[i]} ${cur[i + 1]}`;
      const r = rank.get(key);
      if (r !== undefined && r < bestRank) {
        bestRank = r;
        bestKey = key;
      }
    }
    if (bestKey === null) break;
    const [a, b] = bestKey.split(' ').map(Number);
    placeholderCounter += 1;
    const next = [];
    let shrank = false;
    for (let i = 0; i < cur.length; i += 1) {
      if (i < cur.length - 1 && cur[i] === a && cur[i + 1] === b) {
        next.push(placeholderCounter);
        i += 1;
        shrank = true;
      } else {
        next.push(cur[i]);
      }
    }
    if (!shrank) break;
    cur = next;
  }
  return cur.length;
}

class Cl100kEncoder {
  constructor(data) {
    this.b2i = new Map(Object.entries(data.b2i).map(([k, v]) => [Number(k), Number(v)]));
    this.rank = new Map(Object.entries(data.rank).map(([k, v]) => [k, Number(v)]));
  }

  /** Count cl100k_base tokens in a string. Matches tiktoken exactly. */
  encode(text) {
    const s = String(text ?? '');
    if (!s.length) return 0;
    PAT.lastIndex = 0;
    let total = 0;
    let m;
    while ((m = PAT.exec(s))) {
      total += this._chunkCount(m[0]);
      if (m.index === PAT.lastIndex) PAT.lastIndex += 1; // zero-width guard
    }
    return total;
  }

  _chunkCount(chunk) {
    const bytes = Buffer.from(chunk, 'utf8');
    const ids = [];
    for (const b of bytes) {
      const id = this.b2i.get(b);
      if (id !== undefined) ids.push(id);
    }
    return bpeMerge(ids, this.rank);
  }
}

function load() {
  if (instance) return instance;
  const candidates = ['cl100k_base.json', 'tiktoken.json'].map((n) =>
    fileURLToPath(new URL(n, VENDOR_DIR)),
  );
  let data = null;
  for (const p of candidates) {
    if (existsSync(p)) {
      data = JSON.parse(readFileSync(p, 'utf8'));
      break;
    }
  }
  if (!data || !data.rank || !data.b2i) {
    throw new Error(
      'cl100k_base vendor data not found at src/vendor/cl100k_base/. ' +
      'Run: node scripts/vendor-cl100k.js',
    );
  }
  instance = new Cl100kEncoder(data);
  return instance;
}

/** Count cl100k_base tokens in a string. Synchronous (encoder cached). */
export function encodeCl100k(text) {
  return load().encode(text);
}

/** Warm the encoder at startup so the first request is not slow. */
export function initEncoder() {
  try {
    load();
  } catch (err) {
    console.warn(`[symbolic] ${err.message}`);
  }
}
