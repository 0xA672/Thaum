// Context accounting.
//
// opencode v2 does not invent the "12,725 tokens · 6% used" number: the token
// count comes from the provider's own `usage` on the last response, and the
// denominator comes from the model catalog — `limit.context` (and
// `limit.output`) from models.dev, or from the `limit` block in its own
// `opencode.json` for a custom provider. Provider-defined models are therefore
// only as honest as the metadata behind them.
//
// This service used to report zero usage, which left the harness to guess. Now
// every response carries real counts, the model list advertises the same
// `limit` shape the catalog uses, and `/v1/context` answers "how full is this
// conversation" for a transcript the caller already holds.

import type { Opts } from './types.js';

export const DEFAULT_CONTEXT_WINDOW = 120_115_099; // 120,115.099k = 120.115099M — a symbolic engine is not a weight monster
export const DEFAULT_MAX_OUTPUT = 8_192;

/** Where the denominator came from. */
export type ContextSource = 'provider-metadata' | 'user-config' | 'fallback';
/** How much the numerator can be trusted. */
export type ContextAccuracy = 'exact' | 'estimated' | 'unknown';

/**
 * The budget behind a context report, with its provenance kept separate.
 *
 * The point of this shape is that a configured 120.115M and an advertised 128k are
 * different claims from different authorities, and neither one is a
 * measurement. Collapsing them into a single `limit` is how a report ends up
 * saying "6% used" with someone else's denominator.
 */
export interface ContextBudget {
  /** The model provider's own advertised input budget, when it is known. */
  advertised: number | null;
  /** The user's configured input budget, when they set one. */
  configured: number | null;
  /** The budget this request actually divides by. */
  limit: number;
  source: ContextSource;
  /** Whether the measured input is a real count or an estimate. */
  accuracy: ContextAccuracy;
}

export interface ContextInfo {
  /** Tokens the last request declared as input (prompt). */
  used: number;
  /** The model's input budget. */
  limit: number;
  /** Tokens left before the budget is gone. */
  remaining: number;
  /** Share of the window in use, 0–100, one decimal. */
  percent: number;
  /** The model's output budget, so a caller can plan a turn. */
  output: number;
  model: string;
  /** Where the limit came from: `provider-metadata`, `user-config`, `fallback`. */
  source: ContextSource;
  /** Whether `used` is the provider's own count, our count, or unknown. */
  accuracy: ContextAccuracy;
  /** The provider's advertised budget, if it was supplied. */
  advertisedLimit: number | null;
  /** The user's configured budget, if they set one. */
  configuredLimit: number | null;
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** The token count's provenance, defaulting to an estimate when unstated. */
function accuracyOf(opts: Opts): ContextAccuracy {
  const raw = String(opts.contextAccuracy ?? '');
  return raw === 'exact' || raw === 'estimated' || raw === 'unknown' ? raw : 'estimated';
}

/**
 * The budget for this request. An explicit user setting wins over the
 * provider's advertised number: it is a deliberate override, and `source` says
 * so, so a reader never has to guess which authority produced the number.
 *
 * `contextWindow` carries a built-in default in the ambient config, so
 * `contextWindowExplicit === false` marks the value as *not* an authority —
 * otherwise every report would claim a user had chosen 120,115,099.
 */
export function contextBudget(opts: Opts = {}): ContextBudget {
  const declared = positive(opts.contextWindow);
  const explicit = declared != null && opts.contextWindowExplicit !== false;
  const advertised = positive(opts.advertisedContext);
  const accuracy = accuracyOf(opts);
  if (declared != null && explicit) {
    return { advertised, configured: declared, limit: declared, source: 'user-config', accuracy };
  }
  if (advertised) return { advertised, configured: null, limit: advertised, source: 'provider-metadata', accuracy };
  return { advertised, configured: null, limit: DEFAULT_CONTEXT_WINDOW, source: 'fallback', accuracy };
}

/** The input budget for this request. */
export function contextWindow(opts: Opts = {}): { limit: number; source: string } {
  const budget = contextBudget(opts);
  return { limit: budget.limit, source: budget.source === 'user-config' ? 'config' : 'default' };
}

/** The output budget for this request. */
export function maxOutput(opts: Opts = {}): number {
  return positive(opts.maxOutput) ?? positive(opts.maxOutputTokens) ?? DEFAULT_MAX_OUTPUT;
}

/**
 * Fill a context report. `used` is the prompt size of this turn; completion
 * tokens are additive for the *next* turn, so they are reported separately via
 * `--` nothing: the caller decides whether to add them to the next prompt.
 */
export function contextOf(
  promptTokens: number,
  opts: Opts = {},
  model = 'symbolic-edit',
): ContextInfo {
  const budget = contextBudget(opts);
  const used = Math.max(0, Math.floor(Number(promptTokens) || 0));
  const limit = budget.limit;
  const percent = limit > 0 ? Math.round((used / limit) * 1000) / 10 : 0;
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    percent,
    output: maxOutput(opts),
    model,
    source: budget.source,
    accuracy: budget.accuracy,
    advertisedLimit: budget.advertised,
    configuredLimit: budget.configured,
  };
}

/** The context numbers as response headers, so a TUI can show them live. */
export function contextHeaders(info: ContextInfo): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Symbolic-Context-Used': String(info.used),
    'X-Symbolic-Context-Limit': String(info.limit),
    'X-Symbolic-Context-Percent': String(info.percent),
    'X-Symbolic-Context-Remaining': String(info.remaining),
    'X-Symbolic-Max-Output': String(info.output),
    // Provenance travels with the number: a client that shows "6% used" can
    // also show whether that denominator is the provider's, the user's or a
    // default, and whether the numerator was measured or estimated.
    'X-Symbolic-Context-Source': info.source,
    'X-Symbolic-Context-Accuracy': info.accuracy,
  };
  if (info.advertisedLimit != null) headers['X-Symbolic-Context-Advertised'] = String(info.advertisedLimit);
  return headers;
}

/** One human line: "context 12,725 / 120,115,099 tokens (0%), 120,102,374 left". */
export function describeContext(info: ContextInfo): string {
  const n = (v: number) => v.toLocaleString('en-US');
  return `context ${n(info.used)} / ${n(info.limit)} tokens (${info.percent}%), ${n(info.remaining)} left`;
}

/**
 * The provenance behind those numbers: which authority set the denominator and
 * whether the numerator is a real count. Kept separate from `describeContext`
 * so a caller showing one compact line does not lose the caveat.
 */
export function describeBudget(info: ContextInfo): string {
  const n = (v: number) => v.toLocaleString('en-US');
  const authority = info.source === 'user-config'
    ? 'set by config'
    : info.source === 'provider-metadata' ? 'advertised by the provider' : 'default (nothing configured)';
  const measured = info.accuracy === 'exact'
    ? 'reported by the provider'
    : info.accuracy === 'estimated' ? 'counted by Thaum (estimate)' : 'unknown';
  const advertised = info.advertisedLimit != null && info.advertisedLimit !== info.limit
    ? `, provider advertises ${n(info.advertisedLimit)}`
    : '';
  return `budget ${n(info.limit)} ${authority}${advertised}; input ${n(info.used)} ${measured}`;
}

/** The `limit` object the OpenAI model list (and opencode's catalog) expects. */
export function limitObject(opts: Opts = {}): { context: number; output: number } {
  return { context: contextWindow(opts).limit, output: maxOutput(opts) };
}
