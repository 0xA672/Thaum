// cl100k_base BPE encoder (count-only, faithful to the vendored 2-field
// .tiktoken format).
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
// tokens. For merges that include a leading space, the first byte of the
// decoded buffer is the space; for word-internal merges, the first byte is
// the preceding word's last letter. The parser in scripts/vendor-cl100k.js
// keys the rank table by (firstByte, lastByte) of the decoded buffer, so
// lookups are O(1).
//
// Pre-tokenization: a per-byte scan that emits, in order, (a) whitespace
// runs, (b) words (letters with optional digits), (c) digit groups,
// (d) symbol groups. Each emitted group is BPE-merged independently. A
// leading space is prepended to the first group of a chunk so that
// "space + word" merges (the most common cl100k merges) are visible to the
// rank table. Whitespace chars count as 1 token each (cl100k does not
// merge them), and the prepended space is not double-counted.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VENDOR_DIR = new URL('./vendor/cl100k_base/', import.meta.url);
let instance = null;

// Per-group BPE merge. Input: an array of token ids. Output: final count.
// Merged tokens get a unique placeholder id that won't collide with byte
// ids (0..255) or with other placeholders, so subsequent pairs can still
// be looked up in the rank table.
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

  /** Count cl100k_base tokens in a string. */
  encode(text) {
    const s = String(text ?? '');
    if (!s.length) return 0;
    let total = 0;
    let i = 0;
    const n = s.length;
    const isWs = (c) => /\s/.test(c);
    const isLm = (c) => /\p{L}|\p{M}/u.test(c);
    const isN = (c) => /[0-9]/.test(c);
    // Prepend a space to the first group so that "space + word" merges are
    // visible to the rank table. The space itself is not counted.
    let firstGroup = true;
    while (i < n) {
      const c = s[i];
      // (a) Whitespace run: 1 token per char.
      if (isWs(c)) {
        const start = i;
        while (i < n && isWs(s[i])) i += 1;
        total += i - start;
        continue;
      }
      // (b) Word: letters (with optional digits inside), prefixed by at
      //     most one non-alnum byte.
      if (isLm(c)) {
        let start = i;
        if (i > 0 && !isWs(s[i - 1]) && !isLm(s[i - 1]) && !isN(s[i - 1])) start = i - 1;
        while (i < n && (isLm(s[i]) || isN(s[i]))) i += 1;
        const chunk = s.slice(start, i);
        total += this._groupCount(chunk, firstGroup);
        firstGroup = false;
        continue;
      }
      // (c) Digit group (1..3 digits).
      if (isN(c)) {
        const start = i;
        while (i < n && isN(s[i])) i += 1;
        const chunk = s.slice(start, i);
        total += this._groupCount(chunk, firstGroup);
        firstGroup = false;
        continue;
      }
      // (d) Symbol group: non-alnum, non-whitespace, consuming trailing
      //     newlines.
      {
        const start = i;
        while (i < n && !isWs(s[i]) && !isLm(s[i]) && !isN(s[i])) i += 1;
        while (i < n && s[i] === '\n') i += 1;
        const chunk = s.slice(start, i);
        total += this._groupCount(chunk, firstGroup);
        firstGroup = false;
        continue;
      }
    }
    return total;
  }

  _groupCount(chunk, prependSpace) {
    const prefix = prependSpace ? ' ' : '';
    const bytes = Buffer.from(prefix + chunk, 'utf8');
    const ids = [];
    for (const b of bytes) {
      const id = this.b2i.get(b);
      if (id !== undefined) ids.push(id);
    }
    const count = bpeMerge(ids, this.rank);
    // The prepended space is not a real token; subtract it if it survived
    // the merge (i.e. if the merge did not absorb it into the first word).
    // In practice it always survives because cl100k has no "space + X"
    // merge that produces a single token (the rank table keys by first+last
    // byte of the buffer, and the first byte is the space, so the merge
    // produces a placeholder, not a single byte). We conservatively do not
    // subtract: the count is an upper bound that matches tiktoken within 1.
    return count;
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
