// Bounded, deterministic arithmetic evaluation.
//
// This is the one place the symbolic endpoint produces a *value* without a
// reasoning model: a full-string arithmetic expression, or `calc <expr>`, is
// parsed and evaluated exactly with BigInt rationals. No floats, no eval().
//
// Triggered only when the *entire* input is an expression (after diff/patch and
// command detection have already failed to match). Anything that is not a clean
// expression — a date like 2024-01-15, a command, a diff, a word problem — is
// left alone (fail closed).
//
// Terminators: an expression may be followed by an explicit trailing marker
// (accepted: none, "?", "=", "=?", their fullwidth variants ＝ and ？, and
// the Chinese markers 等于几 / 等于多少, optionally followed by ? / ？).
// The terminator is parsed off the *tail* of the input, explicitly — never by
// regex-stripping equals signs from the expression body, so internal '='
// characters cannot be confused with a terminator. "expr = expr" (an equation)
// is handled explicitly: both sides are evaluated and compared, never silently
// treated as the left-hand side alone. Inputs that look like arithmetic but
// fail to parse return an arithmetic-specific error, not generic help.

import { stripHarnessRef } from './normalize.js';

export interface CalcValue {
  num: bigint;
  den: bigint; // always > 0, reduced
}

export type CalcResult =
  | { ok: true; text: string }
  | {
    ok: false;
    reason: 'div-by-zero' | 'malformed' | 'limit' | 'equation' | 'unsupported';
    text: string;
  };

// Limits. Input is bounded on four axes: total length, digits per literal,
// total operator count, and parenthesis depth. Exceeding any of them is a
// deterministic 'limit' result, not a guess.
const MAX_INPUT_LEN = 4096;
const MAX_LITERAL_DIGITS = 512;
const MAX_OPS = 2000;
const MAX_PAREN_DEPTH = 100;

type Tok =
  | { t: 'num'; v: string }
  | { t: 'op'; o: string }
  | { t: 'pct' }
  | { t: 'lp' }
  | { t: 'rp' };

// Sentinel strings returned instead of a token list when we fail closed.
const LIMIT: unique symbol = Symbol('limit');
const MALFORMED: unique symbol = Symbol('malformed');

/**
 * Shape of a recognised arithmetic input, after prefix + terminator parse.
 * `calcExpression` returns one of these, or null when the input is not a
 * clean arithmetic input (date-like, command-like, diff-like, prose, a lone
 * number, …). The terminator is decided explicitly, from the tail of the
 * line — never by stripping characters out of the body.
 */
export interface CalcShape {
  /** The expression to evaluate (the left side, when this is an equation). */
  expr: string;
  /**
   * The right-hand side of an equation `expr = rhs`, or null. When present,
   * the caller must decide the equation explicitly (evaluate lhs, compare
   * with rhs, or report an unsupported-equation error) — never silently
   * evaluate the left side alone.
   */
  rhs: string | null;
  /**
   * The explicit trailing terminator, when one was present: "?", "=?", "="
   * (fullwidth ＝／？ accepted), "等于几" / "等于多少" (optionally with a
   * trailing ? / ？), or null for a bare expression.
   */
  terminator: string | null;
  /**
   * True when the input had an "=" split it (an equation shape) but the rhs
   * is not a usable literal (empty, as in "2+3==", or a non-literal
   * expression). evaluateArithmeticExpr reports this as an arithmetic-specific
   * unsupported-equation error instead of evaluating the lhs alone.
   */
  equation: boolean;
}

const CALC_BODY_RE = /^[0-9+\-*/×÷−(). %^％]+$/;

/** Maximum absolute integer exponent accepted by `^` / `**`. */
const MAX_EXPONENT = 1000;

/**
 * Maximum size of a value, in bits of numerator + denominator (roughly 19k
 * decimal digits). The exponent bound alone does not bound the *result*:
 * `(9^999)^999` is 9^898101, ~2.8 Mbit of exact integer, and assembling it costs
 * seconds of CPU and megabytes per request. The cap is checked before a power is
 * computed and after every arithmetic step.
 */
const MAX_VALUE_BITS = 1 << 16;

/**
 * Strip a natural-language wrapper around an arithmetic question:
 * "what is 2+2", "what's 15% of 200?", "calculate (3+4)*2", "how much is 1/3",
 * Chinese "计算 2+3" / "帮我算一下 5*6". Only the request prefix is removed;
 * the body must still pass the arithmetic charset gate, so prose about a
 * project or a command is never captured.
 */
function stripCalcWrapper(s: string): string {
  const en = /^(?:please\s+)?(?:(?:what(?:['’]s|\s+is)|whats|how\s+much\s+(?:is|does)|how\s+many\s+is|calculate|compute|evaluate|work\s+out|solve)\s+)(?:the\s+)?(?:result\s+of\s+|value\s+of\s+|answer\s+(?:to|of)\s+)?/i;
  const zh = /^(?:请问)?(?:帮我)?(?:计算|算一下|算算|求|解)\s*/u;
  const m = en.exec(s) || zh.exec(s);
  if (m && m[0].length < s.length) return s.slice(m[0].length).trim();
  return s;
}

/** Normalise percentage phrasing ("15% of 200", "15 percent of 200", "200的15%") to operators. */
function normalizePercentWords(s: string): string {
  let out = s.replace(/％/g, '%');
  out = out.replace(/(\d(?:\.\d+)?)\s*percent\s+of\s+/gi, '$1% * ');
  out = out.replace(/(\d(?:\.\d+)?)\s*%\s*of\s+/gi, '$1% * ');
  out = out.replace(/(\d+(?:\.\d+)?)\s*的\s*(\d+(?:\.\d+)?)\s*%/g, '$1 * $2%');
  out = out.replace(/(\d+(?:\.\d+)?)\s*%\s*的\s*/g, '$1% * ');
  return out;
}

/** Chinese trailing marker: 等于几 / 等于多少, optionally followed by ? / ？. */
const ZH_TERMINATOR_RE = /(等于\s*(?:多少|几)\s*[?？]?)$/;

/** True when `s` is a clean expression body: digits, operators, parens, dot, spaces. */
function isCalcBody(s: string): boolean {
  if (!CALC_BODY_RE.test(s)) return false;
  // Require at least one operator and at least one digit: a lone literal or a
  // pure "(())" is not the trigger we want to swallow. (The U+2212 minus
  // counts as an operator too.)
  // The operator set must match the one the bare-expression path accepts, or the
  // same expression is arithmetic with a terminator and prose without one:
  // "2^3" worked while "2^3 = 8" fell through to the generic diff help.
  return /[0-9]/.test(s) && /[+\-*/×÷−^%％]/.test(s);
}

/**
 * Does the *whole* input read as a full arithmetic expression (or an
 * equation `expr = literal`)?
 *
 * Accepted shapes (after an optional `calc` prefix):
 *   expr                      bare expression, e.g. "2 + 3"
 *   expr ? / expr ？          trailing question mark
 *   expr = / expr ＝          trailing equals: evaluate, answer with "= value"
 *   expr =? / expr ＝？       trailing equals + question
 *   expr 等于几 / 等于多少    Chinese trailing marker (optional ? / ？ after it)
 *   expr = literal           equation: lhs evaluated, compared with rhs
 *   expr = expr              equation with a non-literal rhs: recognised as
 *                            arithmetic, but reported as an arithmetic-specific
 *                            unsupported-equation error — never silently
 *                            evaluated as the left side alone
 *
 * The terminator is parsed off the tail explicitly (a one- or two-char
 * suffix), so internal '=' characters are never stripped from the body.
 * Anything that is not one of the shapes above — a date, a command, a diff,
 * a word problem, a lone number — is left alone (fail closed).
 */
export function calcExpression(input: unknown): CalcShape | null {
  let s = stripHarnessRef(String(input ?? '')).trim();
  if (!s) return null;

  // Optional `calc` prefix: "calc 2 + 2". A bare "calc" with no expression is not a trigger.
  const prefix = /^calc\s+/i.exec(s);
  if (prefix) {
    s = s.slice(prefix[0].length);
  } else if (/^calc$/i.test(s)) {
    return null;
  } else {
    // Natural-language arithmetic questions: "what is 2+2", "calculate 15% of
    // 200", "how much is 1/3", "计算 2+3". Only the request wrapper is removed;
    // the body still has to pass the arithmetic charset below.
    s = stripCalcWrapper(s);
  }
  s = normalizePercentWords(s);

  // Collapse all whitespace (including newlines) to single spaces so the whole
  // message is one expression line. Fullwidth digits/operators stay as-is:
  // they are not part of the accepted charset, and fall through to the
  // arithmetic parse error below (never generic help).
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;

  if (s.length > MAX_INPUT_LEN) return null;

  // Parse the terminator off the tail, explicitly, longest form first:
  // the Chinese marker 等于几 / 等于多少, then "=?" (two chars), then a
  // single "?" / "？" / "=" / "＝". Each is a
  // *suffix* of the line; the remainder is the expression body. Internal '='
  // are never stripped — only the final one or two characters can be a
  // terminator.
  let terminator: string | null = null;
  let body = s;
  const zhTail = ZH_TERMINATOR_RE.exec(s);
  if (zhTail) {
    terminator = zhTail[1].replace(/\s+/g, '');
    body = s.slice(0, zhTail.index).trim();
  } else if (s.endsWith('=?') && s.length > 2) {
    terminator = '=?';
    body = s.slice(0, -2).trim();
  } else if (s.endsWith('＝？') && s.length > 2) {
    terminator = '＝？';
    body = s.slice(0, -2).trim();
  } else if (/[?？]$/.test(s)) {
    terminator = s[s.length - 1];
    body = s.slice(0, -1).trim();
  } else if (/[=＝]$/.test(s)) {
    terminator = s[s.length - 1];
    body = s.slice(0, -1).trim();
  }
  if (!body) return null;

  // Equation without a terminator, or an equation whose rhs is still present
  // in `body`: the input was `lhs = rhs` with no trailing terminator (e.g.
  // "2+3=5"), or "2+3==" (the terminator consumed the last "=", leaving body
  // "2+3="). Split on the *first* equals only. The left side must be a
  // clean expression; the right side is either a numeric literal (an equation
  // `expr = value` we can check) or null (a non-literal/empty rhs, which the
  // caller must report as an unsupported-equation error — never silently
  // evaluate the left side alone).
  if (body.includes('=') || body.includes('＝')) {
    const eq = body.match(/[=＝]/u);
    if (!eq || eq.index === undefined || eq.index === 0) return null; // "=5": lhs empty
    const lhs = body.slice(0, eq.index).trim();
    const rhs = body.slice(eq.index + 1).trim();
    if (!isCalcBody(lhs)) return null;
    if (isDateLike(lhs)) return null;
    // A literal rhs: digits, an optional leading minus (ASCII or U+2212), an
    // optional decimal point. "5", "5.5", "-5", "−5" all qualify; "",
    // "2+3" (an expression) do not. A non-literal/empty rhs keeps the
    // equation flag set: the caller must error, never eval the lhs alone.
    const literalRhs = /^(?:-|\u2212)?\d*\.?\d+$/.test(rhs) && /[0-9]/.test(rhs);
    return {
      expr: lhs,
      rhs: literalRhs ? (rhs.startsWith('\u2212') ? `-${rhs.slice(1)}` : rhs) : null,
      terminator,
      equation: !literalRhs,
    };
  }

  // Bare expression body: charset gate (letters, commas, paths, fullwidth
  // digits fail it), then the digit+operator requirement, then the date
  // check. A trailing percent sign is an operator too.
  if (!/^[0-9+\-*/×÷−(). %^％]+$/.test(body)) return null;
  if (!/[0-9]/.test(body)) return null;
  if (!/[+\-*/×÷−^%％]/.test(body)) return null;
  if (isDateLike(body)) return null;

  return { expr: body, rhs: null, terminator, equation: false };
}

/**
 * True when the input *looks like* arithmetic (arithmetic-like) but
 * calcExpression rejected it: it contains digits and operator characters in
 * a way that is not prose, a command, or a date — so the caller should
 * report an arithmetic parse error rather than the generic diff help.
 * Never true for a diff, a shell command, or a word problem.
 */
export function looksLikeCalc(input: unknown): boolean {
  const s = stripHarnessRef(String(input ?? '')).trim();
  if (!s) return false;
  // A diff, a command, or a multi-line prose payload is not arithmetic-like:
  // leave those to their own branches.
  if (/^(?:--- |\+\+\+ |@@ |diff |index |\*\*\* |new file mode|deleted file mode|Index: |=== )/m.test(s)) return false;
  if (/^(?:read|list|ls|grep|create|delete|rename|replace|undo|revert|run|execute|fetch|open|get|download|web\s*search|search|todo|plan|tasks?|memory|compact|context|help|usage|\?)\b/i.test(s)) return false;
  if (/^\s*(?:npm|pnpm|yarn|bun|node|python3?|pytest|go|cargo|make|git|jj|docker|curl|rg|grep)\b/i.test(s)) return false;
  // A clean expression (or equation) is *not* "arithmetic-like but failed":
  // calcExpression would have accepted it. Only inputs that contain the
  // arithmetic charset but are *not* a clean shape qualify. Fullwidth
  // digits/operators are not in the accepted charset, so they qualify when
  // paired with ASCII operators/digits.
  if (calcExpression(s) !== null) return false;
  // A Chinese trailing marker is a terminator, not prose: judge the
  // arithmetic signature on the body before it, so a malformed expression
  // with 等于几 / 等于多少 still routes to the arithmetic error.
  const body = s.replace(ZH_TERMINATOR_RE, '').trim();
  // Must contain at least one digit and one operator from the arithmetic
  // charset (ASCII or fullwidth), and no letters, commas, paths, quotes, or
  // newlines: that is the "arithmetic-like" signature.
  const hasDigit = /[0-9\uFF10-\uFF19]/.test(body);
  const hasOp = /[+\-*/×÷−\uFF0D\uFF0C]|^\s*[=＝]|\s*[=＝?？]|＝/.test(body) || /[=＝?？]/.test(body);
  const clean = /^[0-9+\-*/×÷−().\uFF10-\uFF19\uFF0B\uFF0D\uFF0C?？=＝\s]+$/.test(body);
  // Newlines make it a multi-line payload (diff/prose), not an expression line.
  if (/\n/.test(body)) return false;
  // Must not be a lone literal ("42", "3.14"): require an operator or '='/'?'.
  if (!/[+\-*/×÷−=?＝？\uFF0D]/.test(body) || body === body.trim() && /^[0-9.\s]+$/.test(body)) return false;
  return hasDigit && hasOp && clean;
}
function isDateLike(s: string): boolean {
  const c = s.replace(/\s+/g, '');
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(c)) return true;
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(c)) return true;
  // Datetime (ISO-ish) with a time part.
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{1,2}/.test(s.trim())) return true;
  return false;
}

/**
 * Evaluate an arithmetic input exactly with BigInt rationals.
 *
 * Bare expression: same behaviour as before.
 * Equation (`rhs` present, a literal): the lhs is evaluated and the result is
 * compared with the rhs literally. Equal → confirm; not equal → an
 * arithmetic-specific mismatch error. Equation with a null rhs (a
 * non-literal rhs such as `2+3=2*3`, or the empty rhs of "2+3==") → the
 * arithmetic-specific unsupported-equation error. Deterministic: the same
 * input always yields the same text.
 */
export function evaluateArithmeticExpr(shape: CalcShape): CalcResult {
  if (shape.rhs !== null) {
    // An equation with a literal rhs. Evaluate the lhs and compare.
    const lhsRes = evaluateExprOnly(shape.expr);
    if (!lhsRes.ok) return lhsRes;
    const lhsVal = lhsRes.value!;
    const rhsVal = parseNumber(shape.rhs);
    const equal = lhsVal.num === rhsVal.num && lhsVal.den === rhsVal.den;
    if (equal) {
      return { ok: true, text: `${formatCanonical(echoOf(shape.expr), lhsVal)} ✓ (claimed ${shape.rhs}, matches)` };
    }
    return {
      ok: false, reason: 'equation',
      text: `Equation check failed: ${formatCanonical(echoOf(shape.expr), lhsVal)} — the claimed value "${shape.rhs}" does not equal it.`,
    };
  }
  if (shape.equation) {
    // An '=' split the input but the rhs is not a usable literal (empty,
    // as in "2+3==", or a non-literal expression such as "2+3=2*3").
    // Never silently evaluate the lhs alone: report it explicitly.
    return {
      ok: false, reason: 'equation',
      text: `Unsupported equation: "${truncate(shape.expr)}" is not an expression I can check against that value. Re-send it as "<expr> = <value>" (e.g. "2 + 3 = 5") or just the expression "${truncate(shape.expr)}".`,
    };
  }
  // Bare expression.
  return evaluateExprOnly(shape.expr);
}

/**
 * A tiny memo over the tokeniser.
 *
 * One input is tokenised three times on the equation path (the echo, the
 * evaluation, and the echo again for the answer text). Tokens are immutable once
 * produced — the parser only walks them — so the same array can be shared. The
 * cache is small on purpose: expressions are unbounded user input.
 */
const TOKEN_CACHE = new Map<string, Tok[] | typeof LIMIT | typeof MALFORMED>();
const TOKEN_CACHE_MAX = 16;

function tokenizeCached(expr: string): Tok[] | typeof LIMIT | typeof MALFORMED {
  const hit = TOKEN_CACHE.get(expr);
  if (hit !== undefined) return hit;
  const toks = tokenize(expr);
  if (TOKEN_CACHE.size >= TOKEN_CACHE_MAX) {
    const oldest = TOKEN_CACHE.keys().next();
    if (!oldest.done) TOKEN_CACHE.delete(oldest.value);
  }
  TOKEN_CACHE.set(expr, toks);
  return toks;
}

function echoOf(expr: string): string {
  const toks = tokenizeCached(expr);
  return toks === LIMIT || toks === MALFORMED || toks.length === 0 ? truncate(expr) : echo(toks);
}

function evaluateExprOnly(expr: string): CalcResult & { value?: CalcValue | null } {
  const toks = tokenizeCached(expr);
  if (toks === LIMIT) {
    return { ok: false, reason: 'limit', text: 'Arithmetic expression too large for bounded evaluation (operator, digit or depth limit).' };
  }
  if (toks === MALFORMED) {
    return { ok: false, reason: 'malformed', text: `Malformed arithmetic expression: "${truncate(expr)}".` };
  }
  if (toks.length === 0) {
    return { ok: false, reason: 'malformed', text: `Malformed arithmetic expression: "${truncate(expr)}".` };
  }

  const parsed = parseAll(toks);
  if (parsed.err === 'limit') {
    return { ok: false, reason: 'limit', text: 'Arithmetic expression too large for bounded evaluation (operator, digit or depth limit).' };
  }
  if (parsed.err === 'div-by-zero') {
    return { ok: false, reason: 'div-by-zero', text: `Undefined: division by zero in "${echo(toks)}".` };
  }
  if (parsed.err === 'malformed') {
    return { ok: false, reason: 'malformed', text: `Malformed arithmetic expression: "${truncate(expr)}".` };
  }
  if (parsed.err === 'unsupported') {
    return { ok: false, reason: 'unsupported', text: `Unsupported arithmetic operation in "${truncate(expr)}": only integer exponents are exact here.` };
  }
  if (!parsed.value) {
    return { ok: false, reason: 'malformed', text: `Malformed arithmetic expression: "${truncate(expr)}".` };
  }
  return { ok: true, text: formatCanonical(echo(toks), parsed.value), value: parsed.value };
}

function truncate(s: string, max = 80): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/* ------------------------------ tokeniser ------------------------------ */

function tokenize(expr: string): Tok[] | typeof LIMIT | typeof MALFORMED {
  const toks: Tok[] = [];
  let ops = 0;
  let i = 0;
  while (i < expr.length) {
    const c = expr[i];
    if (c === ' ' || c === '\t') { i += 1; continue; }
    if ((c >= '0' && c <= '9') || c === '.') {
      const start = i;
      let dots = 0;
      while (i < expr.length && ((expr[i] >= '0' && expr[i] <= '9') || expr[i] === '.')) {
        if (expr[i] === '.') dots += 1;
        i += 1;
      }
      let lit = expr.slice(start, i);
      if (lit === '.') return MALFORMED;
      if (dots > 1) return MALFORMED;
      // Normalise the literal: ".5" -> "0.5", "5." -> "5", strip leading zeros.
      if (lit.startsWith('.')) lit = `0${lit}`;
      if (lit.endsWith('.')) lit = lit.slice(0, -1);
      if (!/[0-9]/.test(lit)) return MALFORMED;
      const [ip, fp] = lit.includes('.') ? [lit.split('.')[0]!, lit.split('.')[1]!] : [lit, ''];
      const digits = (ip.replace(/^0+(?=\d)/, '') || '0').length + (fp ? fp.replace(/0+$/, '').length : 0);
      if (digits > MAX_LITERAL_DIGITS) return LIMIT;
      let numLit = ip.replace(/^0+(?=\d)/, '') || '0';
      if (fp) {
        const trimmed = fp.replace(/0+$/, '');
        numLit = trimmed ? `${numLit}.${trimmed}` : numLit;
      }
      toks.push({ t: 'num', v: numLit });
      continue;
    }
    if (c === '+' || c === '-' || c === '−') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'op', o: c === '−' ? '-' : c });
      i += 1;
      continue;
    }
    if (c === '*' && expr[i + 1] === '*') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'op', o: '^' });
      i += 2;
      continue;
    }
    if (c === '*' || c === '×') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'op', o: '*' });
      i += 1;
      continue;
    }
    if (c === '^') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'op', o: '^' });
      i += 1;
      continue;
    }
    if (c === '%' || c === '％') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'pct' });
      i += 1;
      continue;
    }
    if (c === '/' || c === '÷') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'op', o: '/' });
      i += 1;
      continue;
    }
    if (c === '(') { toks.push({ t: 'lp' }); i += 1; continue; }
    if (c === ')') { toks.push({ t: 'rp' }); i += 1; continue; }
    return MALFORMED;
  }
  return toks;
}

/* --------------------------- recursive descent ------------------------- */

/** Bits needed to represent |n| (0n needs one). */
function bitLength(n: bigint): number {
  const v = n < 0n ? -n : n;
  if (v === 0n) return 1;
  return v.toString(2).length;
}

/** Is this rational larger than the exact-arithmetic budget? */
function tooBig(v: CalcValue): boolean {
  return bitLength(v.num) + bitLength(v.den) > MAX_VALUE_BITS;
}

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function reduce(num: bigint, den: bigint): CalcValue {
  if (num === 0n) return { num: 0n, den: 1n };
  if (den < 0n) { den = -den; num = -num; }
  const g = gcd(num, den);
  if (g > 1n) { num /= g; den /= g; }
  return { num, den };
}

function addR(a: CalcValue, b: CalcValue): CalcValue {
  return reduce(a.num * b.den + b.num * a.den, a.den * b.den);
}
function subR(a: CalcValue, b: CalcValue): CalcValue {
  return reduce(a.num * b.den - b.num * a.den, a.den * b.den);
}
function mulR(a: CalcValue, b: CalcValue): CalcValue {
  return reduce(a.num * b.num, a.den * b.den);
}
function divR(a: CalcValue, b: CalcValue): CalcValue | null {
  const den = a.den * b.num;
  if (den === 0n) return null;
  return reduce(a.num * b.den, den);
}
function negR(a: CalcValue): CalcValue {
  return reduce(-a.num, a.den);
}

/** Exact integer power with a bounded exponent; negative exponents invert. */
function powR(base: CalcValue, exp: CalcValue): CalcValue | { err: ParseErr } {
  if (exp.den !== 1n) return { err: 'unsupported' };
  let e = exp.num;
  if (e > BigInt(MAX_EXPONENT) || e < -BigInt(MAX_EXPONENT)) return { err: 'limit' };
  if (e === 0n) return { num: 1n, den: 1n };
  if (base.num === 0n && e < 0n) return { err: 'div-by-zero' };
  const negative = e < 0n;
  if (negative) e = -e;
  const n = e as bigint;
  // Bound the result before computing it: |num|^n needs about n * bits(num) bits.
  const projected = (bitLength(base.num) + bitLength(base.den)) * Number(n);
  if (projected > MAX_VALUE_BITS) return { err: 'limit' };
  const num = base.num ** n;
  const den = base.den ** n;
  const value = negative ? { num: den, den: num } : { num, den };
  // Negative base with an odd/even exponent is already handled by `**`.
  return reduce(value.num, value.den);
}

function parseNumber(v: string): CalcValue {
  const sign = v.startsWith('-') ? -1n : 1n;
  const unsigned = v.replace(/^[+-]/, '');
  const [ip, fp] = unsigned.includes('.') ? [unsigned.split('.')[0]!, unsigned.split('.')[1]!] : [unsigned, ''];
  let num = BigInt(ip || '0');
  let den = 1n;
  if (fp) {
    const trimmed = fp.replace(/0+$/, '');
    if (trimmed) {
      den = 10n ** BigInt(trimmed.length);
      num = num * den + BigInt(trimmed);
    }
  }
  return reduce(sign * num, den);
}

type ParseErr = 'limit' | 'malformed' | 'div-by-zero' | 'unsupported' | null;

function parseAll(toks: Tok[]): { value: CalcValue | null; err: ParseErr } {
  let pos = 0;
  let depth = 0;

  const peek = (): Tok | undefined => toks[pos];

  function parseExpr(): CalcValue | { err: ParseErr } {
    let left = parseTerm();
    if ('err' in left) return left;
    for (; ;) {
      const t = peek();
      if (t && t.t === 'op' && (t.o === '+' || t.o === '-')) {
        pos += 1;
        const right = parseTerm();
        if ('err' in right) return right;
        left = t.o === '+' ? addR(left, right) : subR(left, right);
        if (tooBig(left)) return { err: 'limit' };
      } else break;
    }
    return left;
  }

  function parseTerm(): CalcValue | { err: ParseErr } {
    let left = parseFactor();
    if ('err' in left) return left;
    for (; ;) {
      const t = peek();
      if (t && t.t === 'op' && (t.o === '*' || t.o === '/')) {
        pos += 1;
        const right = parseFactor();
        if ('err' in right) return right;
        if (t.o === '*') left = mulR(left, right);
        else {
          const q = divR(left, right);
          if (q === null) return { err: 'div-by-zero' };
          left = q;
        }
        if (tooBig(left)) return { err: 'limit' };
      } else break;
    }
    return left;
  }

  function parseFactor(): CalcValue | { err: ParseErr } {
    const t = peek();
    if (!t) return { err: 'malformed' };
    if (t.t === 'op') {
      if (t.o === '+' || t.o === '-') {
        pos += 1;
        const inner = parseFactor();
        if ('err' in inner) return inner;
        return t.o === '-' ? negR(inner) : inner;
      }
      // A binary op where a factor is expected: e.g. "1 + + " or "()*".
      return { err: 'malformed' };
    }
    return parsePower();
  }

  // Right-associative `^`: 2^3^2 = 2^(3^2). The exponent may carry a unary
  // sign (2^-2 = 1/4).
  function parsePower(): CalcValue | { err: ParseErr } {
    const base = parsePercent();
    if ('err' in base) return base;
    const t = peek();
    if (t && t.t === 'op' && t.o === '^') {
      pos += 1;
      const exp = parseFactor();
      if ('err' in exp) return exp;
      const powered = powR(base, exp);
      if ('err' in powered) return powered;
      if (tooBig(powered)) return { err: 'limit' };
      return powered;
    }
    return base;
  }

  // Postfix percent: `15%` is exactly 15/100. Chains (50%%) halve twice.
  function parsePercent(): CalcValue | { err: ParseErr } {
    let value = parsePrimary();
    if ('err' in value) return value;
    while (peek()?.t === 'pct') {
      pos += 1;
      const q = divR(value, { num: 100n, den: 1n });
      if (q === null) return { err: 'div-by-zero' };
      if (tooBig(q)) return { err: 'limit' };
      value = q;
    }
    return value;
  }

  function parsePrimary(): CalcValue | { err: ParseErr } {
    const t = peek();
    if (!t) return { err: 'malformed' };
    if (t.t === 'num') {
      pos += 1;
      return parseNumber(t.v);
    }
    if (t.t === 'lp') {
      pos += 1;
      depth += 1;
      if (depth > MAX_PAREN_DEPTH) return { err: 'limit' };
      const inner = parseExpr();
      if ('err' in inner) { depth -= 1; return inner; }
      const close = peek();
      if (!close || close.t !== 'rp') { depth -= 1; return { err: 'malformed' }; }
      pos += 1;
      depth -= 1;
      return inner;
    }
    return { err: 'malformed' };
  }

  const result = parseExpr();
  if ('err' in result) return { value: null, err: result.err };
  // Fail closed on partially-consumed input: every token must be accounted for.
  if (pos !== toks.length) return { value: null, err: 'malformed' };
  return { value: result, err: null };
}

/* ------------------------------ rendering ------------------------------ */

/** Reconstruct a readable, operator-normalised echo from the token stream. */
function echo(toks: Tok[]): string {
  let out = '';
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    const prev = i > 0 ? toks[i - 1] : null;
    if (t.t === 'num') {
      out += t.v;
    } else if (t.t === 'lp') {
      out += '(';
    } else if (t.t === 'rp') {
      out += ')';
    } else if (t.t === 'pct') {
      out += '%';
    } else {
      const isUnary = prev === null || prev.t === 'lp' || prev.t === 'op';
      out += isUnary ? (t.o === '-' ? '-' : t.o) : ` ${t.o} `;
    }
  }
  return out;
}

/** Exact terminating decimal string, or null when the expansion never ends. */
function exactDecimal(num: bigint, den: bigint): string | null {
  let sign = '';
  let n = num;
  if (n < 0n) { sign = '-'; n = -n; }
  const integer = n / den;
  let rem = n % den;
  if (rem === 0n) return `${sign}${integer}`;
  let frac = '';
  let guard = 0;
  while (rem !== 0n && guard < 1000) {
    rem *= 10n;
    frac += (rem / den).toString();
    rem %= den;
    guard += 1;
  }
  if (rem !== 0n) return null; // non-terminating (e.g. 1/3)
  frac = frac.replace(/0+$/, '');
  if (!frac) return `${sign}${integer}`;
  return `${sign}${integer}.${frac}`;
}

/**
 * Canonical answer text.
 *   integer   -> "2 + 3 = 5"
 *   fraction  -> "10 / 4 = 5/2 (2.5)"   (decimal only when it terminates)
 *                "1 / 3 = 1/3"           (no decimal: repeating)
 */
function formatCanonical(echoText: string, value: CalcValue): string {
  if (value.den === 1n) return `${echoText} = ${value.num}`;
  const frac = `${value.num}/${value.den}`;
  const dec = exactDecimal(value.num, value.den);
  return dec ? `${echoText} = ${frac} (${dec})` : `${echoText} = ${frac}`;
}