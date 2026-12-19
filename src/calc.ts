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

export interface CalcValue {
  num: bigint;
  den: bigint; // always > 0, reduced
}

export type CalcResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'div-by-zero' | 'malformed' | 'limit'; text: string };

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
  | { t: 'lp' }
  | { t: 'rp' };

// Sentinel strings returned instead of a token list when we fail closed.
const LIMIT: unique symbol = Symbol('limit');
const MALFORMED: unique symbol = Symbol('malformed');

/**
 * Does the *whole* input read as a full arithmetic expression? Returns the
 * collapsed, operator-normalised expression string, or null when the input is
 * not one (date-like, command-like, diff-like, prose, a lone number, …).
 */
export function calcExpression(input: unknown): string | null {
  let s = String(input ?? '').trim();
  if (!s) return null;

  // Optional `calc` prefix: "calc 2 + 2". A bare "calc" with no expression is not a trigger.
  const prefix = /^calc\s+/i.exec(s);
  if (prefix) {
    s = s.slice(prefix[0].length);
  } else if (/^calc$/i.test(s)) {
    return null;
  }

  // Collapse all whitespace (including newlines) to single spaces so the whole
  // message is one expression line.
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;

  // Strip an optional trailing suffix: "=?" or 等于几 / 等于多少.
  s = s.replace(/\s*(?:=\s*\?|等于几|等于多少)\s*$/u, '').trim();
  if (!s) return null;

  if (s.length > MAX_INPUT_LEN) return null;

  // Charset gate: only digits, the four operators (incl. × ÷ −), parens, a dot
  // and spaces survive. Anything else (letters, '=', '?', ',', paths, …) is not
  // a full arithmetic expression → fail closed, let it fall through to prose.
  if (!/^[0-9+\-*/×÷−(). ]+$/.test(s)) return null;

  // Require at least one operator and at least one digit: a lone literal or a
  // pure "(())" is not the trigger we want to swallow. (Note the U+2212 minus
  // must count as an operator too.)
  if (!/[0-9]/.test(s)) return null;
  if (!/[+\-*/×÷−]/.test(s)) return null;

  // Date-like input is non-triggering, even though it is a valid expression.
  if (isDateLike(s)) return null;

  return s;
}

function isDateLike(s: string): boolean {
  const c = s.replace(/\s+/g, '');
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(c)) return true;
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(c)) return true;
  // Datetime (ISO-ish) with a time part.
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{1,2}/.test(c)) return true;
  return false;
}

/**
 * Evaluate a collapsed expression string exactly with BigInt rationals.
 * Deterministic: the same expression always yields the same text.
 */
export function evaluateArithmeticExpr(expr: string): CalcResult {
  const toks = tokenize(expr);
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
  if (!parsed.value) {
    return { ok: false, reason: 'malformed', text: `Malformed arithmetic expression: "${truncate(expr)}".` };
  }
  return { ok: true, text: formatCanonical(echo(toks), parsed.value) };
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
    if (c === '*' || c === '×') {
      ops += 1;
      if (ops > MAX_OPS) return LIMIT;
      toks.push({ t: 'op', o: '*' });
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

function parseNumber(v: string): CalcValue {
  const [ip, fp] = v.includes('.') ? [v.split('.')[0]!, v.split('.')[1]!] : [v, ''];
  const intNum = BigInt(ip || '0');
  let num = intNum;
  let den = 1n;
  if (fp) {
    const trimmed = fp.replace(/0+$/, '') || '';
    den = 10n ** BigInt(trimmed.length);
    num = num * den + BigInt(trimmed || '0');
  }
  return reduce(num, den);
}

type ParseErr = 'limit' | 'malformed' | 'div-by-zero' | null;

function parseAll(toks: Tok[]): { value: CalcValue | null; err: ParseErr } {
  let pos = 0;
  let depth = 0;

  const peek = (): Tok | undefined => toks[pos];

  function parseExpr(): CalcValue | { err: ParseErr } {
    let left = parseTerm();
    if ('err' in left) return left;
    for (;;) {
      const t = peek();
      if (t && t.t === 'op' && (t.o === '+' || t.o === '-')) {
        pos += 1;
        const right = parseTerm();
        if ('err' in right) return right;
        left = t.o === '+' ? addR(left, right) : subR(left, right);
      } else break;
    }
    return left;
  }

  function parseTerm(): CalcValue | { err: ParseErr } {
    let left = parseFactor();
    if ('err' in left) return left;
    for (;;) {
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
    return parsePrimary();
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
