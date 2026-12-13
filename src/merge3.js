// Line-level three-way merge, so a stale hunk can become a repair instead of a
// refusal.
//
// The three inputs are always the same shape: `base` is the pre-image of the
// file (the bytes the harness read before our last write), `ours` is the file as
// it stands now, and `theirs` is what the paste wants `base` to become. When the
// paste is older than the file, the intended change is usually still wanted and
// usually does not overlap what changed underneath it — which is exactly the case
// a merge can decide mechanically.
//
// Alignment is patience-style: lines that occur exactly once on both sides
// anchor the match, then a bounded LCS fills the gaps between anchors. A gap too
// large for the LCS budget stays unmatched, which makes the merge more
// conservative (a conflict) rather than more clever. That is the only safe
// direction: a wrong guess here writes the wrong file.

const LCS_CELL_LIMIT = 40000;

const splitLines = (text) => String(text ?? '').split('\n');

function patienceAnchors(a, b, aLo, aHi, bLo, bHi) {
  const countA = new Map();
  const countB = new Map();
  const posB = new Map();
  for (let i = aLo; i < aHi; i += 1) countA.set(a[i], (countA.get(a[i]) || 0) + 1);
  for (let i = bLo; i < bHi; i += 1) {
    countB.set(b[i], (countB.get(b[i]) || 0) + 1);
    posB.set(b[i], i);
  }
  const seq = [];
  for (let i = aLo; i < aHi; i += 1) {
    const line = a[i];
    if (countA.get(line) === 1 && countB.get(line) === 1) seq.push([i, posB.get(line)]);
  }
  if (!seq.length) return [];
  // Longest increasing subsequence over the b-indices keeps the anchors monotone.
  const tails = [];
  const tailIdx = [];
  const prev = new Array(seq.length).fill(-1);
  for (let k = 0; k < seq.length; k += 1) {
    const value = seq[k][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[k] = tailIdx[lo - 1];
    tails[lo] = value;
    tailIdx[lo] = k;
  }
  const out = [];
  let k = tailIdx.length ? tailIdx[tailIdx.length - 1] : -1;
  while (k >= 0) { out.push(seq[k]); k = prev[k]; }
  return out.reverse();
}

function lcsMatches(a, b, aLo, aHi, bLo, bHi, matches) {
  const n = aHi - aLo;
  const m = bHi - bLo;
  if (n <= 0 || m <= 0 || n * m > LCS_CELL_LIMIT) return;
  const w = m + 1;
  const dp = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * w + j] = a[aLo + i] === b[bLo + j]
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[aLo + i] === b[bLo + j]) { matches.set(aLo + i, bLo + j); i += 1; j += 1; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i += 1;
    else j += 1;
  }
}

/**
 * Map a-line index -> b-line index for the lines that provably still line up.
 * Monotone by construction, so a matched line never moves backwards.
 */
export function matchLines(a, b) {
  const matches = new Map();
  const stack = [[0, a.length, 0, b.length]];
  while (stack.length) {
    let [aLo, aHi, bLo, bHi] = stack.pop();
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) { matches.set(aLo, bLo); aLo += 1; bLo += 1; }
    while (aHi > aLo && bHi > bLo && a[aHi - 1] === b[bHi - 1]) {
      aHi -= 1; bHi -= 1; matches.set(aHi, bHi);
    }
    if (aLo >= aHi || bLo >= bHi) continue;
    const anchors = patienceAnchors(a, b, aLo, aHi, bLo, bHi);
    if (!anchors.length) { lcsMatches(a, b, aLo, aHi, bLo, bHi, matches); continue; }
    let pa = aLo;
    let pb = bLo;
    for (const [ai, bi] of anchors) {
      matches.set(ai, bi);
      if (pa < ai && pb < bi) stack.push([pa, ai, pb, bi]);
      pa = ai + 1;
      pb = bi + 1;
    }
    if (pa < aHi && pb < bHi) stack.push([pa, aHi, pb, bHi]);
  }
  return matches;
}

/** Minimal del/add/ctx changes that turn `fromText` into `toText`. */
export function changesBetween(fromText, toText) {
  const a = splitLines(fromText);
  const b = splitLines(toText);
  const matches = matchLines(a, b);
  const pairs = [...matches.entries()].sort((x, y) => x[0] - y[0]);
  const out = [];
  let i = 0;
  let j = 0;
  const flush = (ai, bi) => {
    for (; i < ai; i += 1) out.push({ type: 'del', text: a[i] });
    for (; j < bi; j += 1) out.push({ type: 'add', text: b[j] });
  };
  for (const [ai, bi] of pairs) {
    flush(ai, bi);
    out.push({ type: 'ctx', text: a[ai] });
    i = ai + 1;
    j = bi + 1;
  }
  flush(a.length, b.length);
  return out;
}

const sameLines = (x, y) => x.length === y.length && x.every((line, k) => line === y[k]);

function resolveChunk(baseSlice, oursSlice, theirsSlice, labels) {
  if (sameLines(oursSlice, theirsSlice)) return { lines: oursSlice, conflict: false };
  if (sameLines(oursSlice, baseSlice)) return { lines: theirsSlice, conflict: false };
  if (sameLines(theirsSlice, baseSlice)) return { lines: oursSlice, conflict: false };
  return {
    lines: [
      `<<<<<<< ${labels.ours}`,
      ...oursSlice,
      '=======',
      ...theirsSlice,
      `>>>>>>> ${labels.theirs}`,
    ],
    conflict: true,
  };
}

/**
 * @returns {{ok:boolean, text:string, conflicts:number}}
 */
export function merge3(baseText, oursText, theirsText, opts = {}) {
  const labels = { ours: 'current', theirs: 'patch', ...(opts.labels || {}) };
  const base = splitLines(baseText);
  const ours = splitLines(oursText);
  const theirs = splitLines(theirsText);
  const toOurs = matchLines(base, ours);
  const toTheirs = matchLines(base, theirs);

  const out = [];
  let conflicts = 0;
  let b = 0;
  let o = 0;
  let t = 0;

  // Everything between two lines that line up on all three sides is one chunk.
  // Working in segments (not line by line) is what keeps an insertion that sits
  // just before a stable line from being dropped.
  const emit = (bEnd, oEnd, tEnd) => {
    const res = resolveChunk(base.slice(b, bEnd), ours.slice(o, oEnd), theirs.slice(t, tEnd), labels);
    if (res.conflict) conflicts += 1;
    out.push(...res.lines);
    b = bEnd;
    o = oEnd;
    t = tEnd;
  };

  for (let k = 0; k < base.length; k += 1) {
    const ki = toOurs.get(k);
    const kj = toTheirs.get(k);
    if (ki === undefined || kj === undefined) continue;
    emit(k, ki, kj);
    out.push(base[k]);
    b = k + 1;
    o = ki + 1;
    t = kj + 1;
  }
  emit(base.length, ours.length, theirs.length);

  return { ok: conflicts === 0, conflicts, text: out.join('\n') };
}
