// Token-level unification for hunk anchors.
//
// The string tiers in anchors.ts can be defeated by a reformat: indentation
// changes, a line is re-wrapped, tabs become spaces. Tokens do not move unless
// the program changed, so comparing token sequences is a stronger, still
// deterministic, notion of "the same code".
//
// A line is lexed into identifiers, numbers, string literals, multi-character
// operators and single punctuation characters. Whitespace is not a token; it is
// captured separately as the line's indentation, so an added line can be
// re-rendered in the file's own style.
//
// This is unification with one kind of binder: whitespace/indentation is free,
// token literals are rigid. No inference, no heuristics about meaning.

import type { LangProfile } from './types.js';
import { lexLine } from './lang-profile.js';

const OPERATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '->', '<=', '>=', '==', '!=', '&&', '||', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '<<', '>>', '**', '??', '?.', '::', '++', '--',
];

const isSpace = (ch: string): boolean => /\s/.test(ch);
const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch: string): boolean => /[0-9]/.test(ch);

/** The indent bindings captured from the file line a diff line replaces. */
export interface IndentBindings {
  diffIndent?: string;
  indent?: string;
}

/** Lex one line into rigid tokens. Whitespace is dropped. */
export function tokenizeLine(line: unknown, profile?: LangProfile | null): string[] {
  if (profile) {
    const tokens = lexLine(line, profile);
    if (tokens) return tokens;
  }
  const s = String(line ?? '');
  const tokens: string[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (isSpace(ch)) { i += 1; continue; }

    // String literals stay one token, so `'a b'` and `'ab'` never unify.
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === quote) { j += 1; break; }
        j += 1;
      }
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < s.length && isIdentPart(s[j])) j += 1;
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    if (isDigit(ch)) {
      let j = i + 1;
      while (j < s.length && /[0-9A-Za-z_.]/.test(s[j])) j += 1;
      tokens.push(s.slice(i, j));
      i = j;
      continue;
    }

    let op: string | null = null;
    for (const candidate of OPERATORS) {
      if (s.startsWith(candidate, i)) { op = candidate; break; }
    }
    if (op) { tokens.push(op); i += op.length; continue; }

    tokens.push(ch);
    i += 1;
  }
  return tokens;
}

/** A stable key for a line's token sequence. */
export function tokenKey(line: unknown, profile?: LangProfile | null): string {
  return tokenizeLine(line, profile).join('\u0001');
}

/** Do two line blocks have identical token sequences, line for line? */
export function tokenMatches(
  patternLines: readonly string[],
  targetLines: readonly string[],
  profile?: LangProfile | null,
): boolean {
  if (patternLines.length !== targetLines.length) return false;
  for (let i = 0; i < patternLines.length; i += 1) {
    if (tokenKey(patternLines[i], profile) !== tokenKey(targetLines[i], profile)) return false;
  }
  return true;
}

/** Line indices where `patternLines` unifies with a window of `lines`. */
export function findTokenMatches(
  lines: readonly string[],
  patternLines: readonly string[],
  profile?: LangProfile | null,
): number[] {
  const out: number[] = [];
  const n = patternLines.length;
  if (!n) return out;
  for (let i = 0; i + n <= lines.length; i += 1) {
    if (tokenMatches(patternLines, lines.slice(i, i + n), profile)) out.push(i);
  }
  return out;
}

/** Leading whitespace of a line (the captured indentation binder). */
export function indentOf(line: unknown): string {
  return (String(line).match(/^[ \t]*/) || [''])[0];
}

/**
 * Re-render a diff line in the target's indentation.
 * `bindings.indent` is the indentation captured from the file line that the
 * diff's own indentation replaces; the relative indent of the new line is kept.
 */
export function renderWithIndent(diffLine: string, bindings?: IndentBindings | null): string {
  const own = indentOf(diffLine);
  const base = bindings?.diffIndent ?? '';
  const target = bindings?.indent ?? '';
  if (base && own.startsWith(base)) return target + diffLine.slice(base.length);
  return target + String(diffLine).replace(/^[ \t]*/, '');
}
