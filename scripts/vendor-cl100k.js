// Download the cl100k_base BPE data into src/vendor/cl100k_base/ so the
// tokenizer works offline.
//
//   node scripts/vendor-cl100k.js
//
// The .tiktoken file is one merge per line, 2-field form:
//
//   <b64> <rank>
//
// where the single base64 field decodes to the *concatenation* of the two
// merged tokens, and each token is a UTF-8 byte sequence whose bytes are
// its token ids (cl100k_base's base alphabet is the 256 byte values with
// the identity id map: byte N == token id N for 0 <= N < 256).
//
// Splitting "two concatenated tokens" back into (A, B) is ambiguous in
// general, so we vendor the *complete* rule: the rank table is keyed by
// the full byte sequence (A ++ B) — exactly what tiktoken's BPE consumes.
// The encoder builds candidate concatenated byte-strings on the fly and
// looks them up in the rank table; no information is lost to first/last
// byte folding.
//
// The canonical regex (cl100k_base.pat from tiktoken's openai_public.py)
// is embedded in the JSON so the encoder is self-contained.
//
// After running this, commit src/vendor/cl100k_base/cl100k_base.json; the
// encoder in src/encoder.js loads it at startup.

import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = `${here}/../src/vendor/cl100k_base`;
const outFile = `${outDir}/cl100k_base.json`;

const SOURCES = [
  'https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken',
];

if (existsSync(outFile)) {
  console.log(`already vendored: ${outFile} (delete it to re-download)`);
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
// values; token id N == byte N for 0 <= N < 256 (identity map).
const b2i = {};
for (let b = 0; b < 256; b += 1) b2i[String(b)] = String(b);

// rank: full byte sequence (base64 of A ++ B) -> priority.
const rank = {};
let parsed = 0;
for (const line of lines) {
  const parts = line.split(' ');
  if (parts.length === 2) {
    // "<b64-AB> <rank>" — one base64 field carrying both token sequences.
    // The field may be a single byte (a base-alphabet token such as '!');
    // it is still a valid rank entry — it just never participates in a
    // merge — so keep it rather than dropping it.
    const buf = Buffer.from(parts[0], 'base64');
    if (buf.length === 0) continue;
    rank[buf.toString('base64')] = Number(parts[1]);
    parsed += 1;
  } else if (parts.length === 3) {
    // "<b64-A> <b64-B> <rank>" — three-field form, concatenate the fields.
    const buf = Buffer.concat([
      Buffer.from(parts[0], 'base64'),
      Buffer.from(parts[1], 'base64'),
    ]);
    if (buf.length === 0) continue;
    rank[buf.toString('base64')] = Number(parts[2]);
    parsed += 1;
  } else {
    console.warn(`unrecognized line shape (${parts.length} fields): ${line}`);
  }
}
console.log(`parsed ${parsed}/${lines.length} merge rules`);

// The cl100k_base pre-tokenization regex, canonical form from tiktoken's
// openai_public.py (cl100k_base.pat). `(?i:…)` and the `++` atomic group
// are unsupported in JS RegExp; the equivalent written without them
// matches the identical text at every position (the case-insensitive
// single-letter suffixes are written out in both cases, and the one
// optional leading character in `[^\r\n\p{L}\p{N}]?\p{L}+` cannot
// re-join with the following chunk because the next branch either fails
// or starts with a non-letter).
const pat =
  "'(?:(?:s|S|t|T|re|RE|ve|VE|m|M|ll|LL|d|D))|[^\\r\\n\\p{L}\\p{N}]?[\\p{L}]+|[\\p{N}]{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";

const out = {
  pat,
  b2i,
  rank,
  source: usedUrl,
  merges: parsed,
  downloadedAt: new Date().toISOString(),
};

mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, JSON.stringify(out));
const bytes = readFileSync(outFile).length;
console.log(
  `wrote ${outFile} (${(bytes / 1024).toFixed(1)} KB, ${parsed} merge rules, source ${usedUrl})`,
);
