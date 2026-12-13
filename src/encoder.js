// cl100k_base BPE encoder.
//
// Data layout (downloaded by scripts/vendor-cl100k.js into
// src/vendor/cl100k_base/cl100k_base.json):
//
//   {
//     pat:  "…pre-tokenization regex…",
//     b2i:  { "0": "0", "1": "1", … },   // byte value -> token id (identity for 0..255)
//     rank: { "A B": priority, … },        // "idA idB" -> merge priority (lower first)
//   }
//
// Algorithm (standard GPT-4 BPE, count-only variant):
//   1. Split the text with `pat` into "base units" (regex chunks).
//   2. For each chunk, UTF-8 encode it and map every byte through b2i to a
//      list of token ids.
//   3. While there is a pair of adjacent ids whose "idA idB" key exists in
//      rank, repeatedly merge the lowest-rank pair (all occurrences in one
//      pass). Each merge reduces the id list by one; the final token count
//      is the length of the list when no merge applies.
//
// We do not need the merged token's id — only the count — so a placeholder
// 0 is pushed for each merge. This keeps the encoder simple and fast: for
// typical payloads (a few KB of JSON) it finishes in single-digit ms.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VENDOR_DIR = new URL('./vendor/cl100k_base/', import.meta.url);
let instance = null;

class Cl100kEncoder {
  constructor(data) {
    this.b2i = new Map(Object.entries(data.b2i).map(([k, v]) => [Number(k), Number(v)]));
    this.rank = new Map(Object.entries(data.rank).map(([k, v]) => [k, Number(v)]));
    // `u` flag for \p{L}/\p{N}; `m` for the $ anchors in the regex.
    this.re = new RegExp(data.pat, 'gmu');
  }

  encode(text) {
    const s = String(text ?? '');
    if (!s.length) return 0;
    let total = 0;
    this.re.lastIndex = 0;
    let m;
    while ((m = this.re.exec(s))) {
      total += this._countChunk(m[0]);
      if (m.index === this.re.lastIndex) this.re.lastIndex += 1; // zero-width guard
    }
    return total;
  }

  _countChunk(chunk) {
    const bytes = Buffer.from(chunk, 'utf8');
    const ids = [];
    for (const b of bytes) {
      const id = this.b2i.get(b);
      if (id !== undefined) ids.push(id);
    }
    if (ids.length <= 1) return ids.length;
    let cur = ids;
    let guard = 0;
    while (guard < 512) {
      guard += 1;
      let bestKey = null;
      let bestRank = Infinity;
      for (let i = 0; i + 1 < cur.length; i += 1) {
        const key = `${cur[i]} ${cur[i + 1]}`;
        const r = this.rank.get(key);
        if (r !== undefined && r < bestRank) {
          bestRank = r;
          bestKey = key;
        }
      }
      if (bestKey === null) break;
      const [a, b] = bestKey.split(' ').map(Number);
      const next = [];
      let shrank = false;
      for (let i = 0; i < cur.length; i += 1) {
        if (i < cur.length - 1 && cur[i] === a && cur[i + 1] === b) {
          next.push(0);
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
  if (!data || typeof data.pat !== 'string' || !data.rank || !data.b2i) {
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
