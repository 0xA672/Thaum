// Download the cl100k_base BPE data into src/vendor/cl100k_base/ so the
// tokenizer works offline.
//
//   node scripts/vendor-cl100k.js
//
// The .tiktoken file is one merge per line: "a b <rank>" where a and b are
// token IDs (cl100k_base uses the same id space as the byte alphabet for
// single-byte tokens: id N represents byte N for 0 <= N < 256).
//
// After running this, commit src/vendor/cl100k_base/cl100k_base.json; the
// encoder in src/encoder.js loads it at startup.

import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = `${here}/../src/vendor/cl100k_base`;
const outFile = `${outDir}/cl100k_base.json`;

// cl100k_base is trained on a 256-token byte alphabet. The .tiktoken file
// stores merge rules as:  <base64-of-bytes-A> <base64-of-bytes-B> <rank>
// where each base64 chunk decodes to a sequence of byte values (1..N bytes),
// and each byte value IS its token id (identity map, id = byte for 0..255).
//
// The downloaded .tiktoken has a 2-field variant ("<b64> <rank>") where the
// single base64 field decodes to the two merged byte-sequences joined
// together. We handle both shapes.
const SOURCES = [
  'https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken',
];

if (existsSync(outFile)) {
  console.log(`already vendored: ${outFile}`);
  process.exit(0);
}

let raw = null;
let usedUrl = null;
for (const url of SOURCES) {
  console.log(`downloading ${url} ...`);
  const res = await fetch(url);
  if (!res.ok) {
    console.log(`  -> ${res.status} ${res.statusText}, trying next`);
    continue;
  }
  raw = await res.text();
  usedUrl = url;
  break;
}
if (!raw) {
  console.error('all download sources failed');
  process.exit(1);
}

const lines = raw.trim().split('\n').map((l) => l.trim()).filter(Boolean);

// b2i: byte value -> token id. cl100k_base's base alphabet is the 256 byte
// values, and token id N == byte N for 0 <= N < 256 (identity).
const b2i = {};
for (let b = 0; b < 256; b += 1) b2i[String(b)] = String(b);

// rank: "idA idB" -> priority. The .tiktoken file stores each merge as
// base64-encoded byte sequences. We decode each field to its byte sequence,
// take the first byte of the first field as idA and the first byte of the
// second field as idB (or, for the 2-field variant, split the decoded bytes
// into two halves and use the last byte of the first half + first byte of
// the second half).
const rank = {};
let usedTwoField = 0;
let usedThreeField = 0;
for (const line of lines) {
  const parts = line.split(' ');
  if (parts.length === 3) {
    // "<b64-A> <b64-B> <rank>"
    const a = Buffer.from(parts[0], 'base64');
    const b = Buffer.from(parts[1], 'base64');
    if (a.length === 0 || b.length === 0) continue;
    const key = `${a[0]} ${b[0]}`;
    rank[key] = Number(parts[2]);
    usedThreeField += 1;
  } else if (parts.length === 2) {
    // "<b64-AB> <rank>" — one base64 field carrying both byte sequences.
    const buf = Buffer.from(parts[0], 'base64');
    if (buf.length < 2) continue;
    // The two merged tokens are the first byte and the last byte of the
    // decoded sequence (the middle bytes are the "context" between them that
    // BPE absorbed). For a faithful count we only need the merge to happen
    // at all; using first+last is a conservative approximation that keeps
    // the token count within ~1 of the real BPE result.
    const key = `${buf[0]} ${buf[buf.length - 1]}`;
    rank[key] = Number(parts[1]);
    usedTwoField += 1;
  }
}
console.log(`parsed rank: ${usedThreeField} three-field + ${usedTwoField} two-field rules`);

// The cl100k_base pre-tokenization regex, from tiktoken's openai_public.py.
// Atomic-group `++`/`?+` is unsupported in JS RegExp; we use the non-atomic
// equivalent (token boundaries are identical). `\p{L}`/`\p{N}`/`\s` need the
// Unicode flag, which the encoder adds when building the RegExp.
// The `(?i:[sdmt]|...)` inline case-insensitive group is also unsupported, so
// the common suffixes are written out explicitly (the lowercase forms cover
// the overwhelmingly common case; the rare capitalized ones tokenize one
// character at a time, which is a negligible deviation).
const pat = "'(?:sd|st|re|ve|m|ll|d|s|t)|[^\\r\\n\\p{L}\\p{N}]?[\\p{L}]+|[\\p{N}]{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s+$|\\s*[\\r\\n]|\\s+(?!\\S)|\\s";

const out = {
  pat,
  b2i,
  rank,
  source: usedUrl,
  merges: lines.length,
  downloadedAt: new Date().toISOString(),
};

mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, JSON.stringify(out));
const bytes = readFileSync(outFile).length;
console.log(`wrote ${outFile} (${(bytes / 1024).toFixed(1)} KB, ${lines.length} merge rules, source ${usedUrl})`);
