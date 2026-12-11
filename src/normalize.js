// Input hygiene for user-pasted diffs.
//
// Design rule: structural noise (indentation, quote gutters, CRLF, wrappers,
// trailing spaces on header lines) is removed, but the bytes *inside* added,
// removed and context lines are preserved verbatim. Trimming those would make
// oldString stop matching the real file and silently break the edit.

const FENCE = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/;
const STRUCTURAL = /^(?:--- |\+\+\+ |@@ |diff |index |\*\*\* |new file mode|deleted file mode|old mode|new mode|rename |similarity |dissimilarity |<<<<<<<|=======|>>>>>>>|Binary files |GIT binary patch|\\ No newline|Index: |=== )/;
const WRAPPER = /^(?:-----+\s*(?:BEGIN|END)\s*(?:PATCH|DIFF)\s*-----+|<\/?(?:diff|patch|changes)>\s*|\[\/?(?:diff|patch)\]\s*)$/i;

// How "diff-like" a block of lines is. Used to decide whether dedenting or
// stripping a quote gutter is safe rather than mangling a code snippet.
export function diffScore(lines) {
  let score = 0;
  for (const line of lines) {
    if (/^(?:--- |\+\+\+ |@@ |diff |index |\*\*\* (?:Begin|End|Add|Update|Delete|Move)|new file mode|deleted file mode|rename (?:from|to)|<<<<<<<|=======|>>>>>>>)/.test(line)) {
      score += 2;
    } else if (line.length > 1 && /^[+\- ]/.test(line)) {
      score += 0.1;
    }
  }
  return score;
}

function replaceLeadingExotic(line) {
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '\u00A0' || c === '\u3000' || c === '\u2007' || c === '\u202F' || c === ' ' || c === '\t') {
      i++;
      continue;
    }
    break;
  }
  if (i === 0) return line;
  return line.slice(0, i).replace(/[\u00A0\u3000\u2007\u202F]/g, ' ') + line.slice(i);
}

function minIndent(lines) {
  let m = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const i = line.search(/\S/);
    if (i < m) m = i;
  }
  return Number.isFinite(m) ? m : 0;
}

function dedentIfHelpful(lines) {
  const n = minIndent(lines);
  if (n <= 0) return lines;
  const candidate = lines.map((l) => (l.length >= n ? l.slice(n) : l));
  const before = diffScore(lines);
  const after = diffScore(candidate);
  if (after > before + 0.5) return candidate;
  // Whole block pasted inside a Markdown list / 4-space code block.
  if (n >= 4 && after >= 2 && before < 2) return candidate;
  return lines;
}

function stripPrefixes(lines, re, build) {
  const nonEmpty = lines.filter((l) => l.trim()).length || 1;
  const hits = lines.filter((l) => l.trim() && re.test(l)).length;
  if (hits / nonEmpty < 0.55) return lines;
  const candidate = lines.map(build);
  if (diffScore(candidate) > diffScore(lines) + 0.25) return candidate;
  return lines;
}

/**
 * @returns {{text: string, lines: string[], hadFences: boolean}}
 */
export function normalizeText(input, opts = {}) {
  let text = String(input ?? '');
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  text = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');

  let lines = text.split('\n');
  const fenceIdx = lines.map((l, i) => (FENCE.test(l) ? i : -1)).filter((i) => i >= 0);
  // Only unwrap an outer wrapper: fences buried in file content must survive.
  const hadFences = fenceIdx.length >= 2
    && fenceIdx[0] <= 5
    && fenceIdx[fenceIdx.length - 1] >= lines.length - 6;
  if (hadFences) lines = lines.filter((_, i) => !fenceIdx.includes(i));

  lines = lines.map(replaceLeadingExotic);
  lines = lines.filter((l) => !WRAPPER.test(l));

  // Chat paste artifacts: "> " quoting, "│ " gutters, "12 | " line numbers.
  lines = stripPrefixes(lines, /^\s*>\s?/, (l) => l.replace(/^\s*>\s?/, ''));
  lines = stripPrefixes(lines, /^\s*[│|]\s?/, (l) => l.replace(/^\s*[│|]\s?/, ''));
  lines = dedentIfHelpful(lines);
  if (opts.gutter !== false) {
    lines = stripPrefixes(lines, /^\s*\d+\s*[|│:]\s?/, (l) => l.replace(/^\s*\d+\s*[|│:]\s?/, ''));
  }
  lines = dedentIfHelpful(lines);

  // Control lines always lose trailing whitespace. Diff body lines also lose it
  // by default because chat/email pastes nearly always add stray spaces that
  // would make oldString stop matching. Opt out with keepTrailingWs.
  const trimBody = opts.keepTrailingWs !== true;
  lines = lines.map((l) => {
    if (STRUCTURAL.test(l)) return l.replace(/[ \t]+$/, '');
    if (trimBody && /^[+\- ]/.test(l)) return l.replace(/[ \t]+$/, '');
    return l;
  });
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  while (lines.length && lines[0].trim() === '') lines.shift();

  return { text: lines.join('\n'), lines, hadFences };
}

export function isDiffLike(input) {
  const norm = typeof input === 'string' ? normalizeText(input) : input;
  const lines = norm.lines || [];
  return diffScore(lines) >= 2 || /^\*\*\* Begin Patch/m.test(norm.text || '');
}
