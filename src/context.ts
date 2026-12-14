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

export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const DEFAULT_MAX_OUTPUT = 8_192;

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
  /** Where the limit came from: `config`, `header`, or `default`. */
  source: string;
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** The input budget for this request. */
export function contextWindow(opts: Opts = {}): { limit: number; source: string } {
  const configured = positive(opts.contextWindow);
  if (configured) return { limit: configured, source: 'config' };
  return { limit: DEFAULT_CONTEXT_WINDOW, source: 'default' };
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
  const { limit, source } = contextWindow(opts);
  const used = Math.max(0, Math.floor(Number(promptTokens) || 0));
  const percent = limit > 0 ? Math.round((used / limit) * 1000) / 10 : 0;
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    percent,
    output: maxOutput(opts),
    model,
    source,
  };
}

/** The context numbers as response headers, so a TUI can show them live. */
export function contextHeaders(info: ContextInfo): Record<string, string> {
  return {
    'X-Symbolic-Context-Used': String(info.used),
    'X-Symbolic-Context-Limit': String(info.limit),
    'X-Symbolic-Context-Percent': String(info.percent),
    'X-Symbolic-Context-Remaining': String(info.remaining),
    'X-Symbolic-Max-Output': String(info.output),
  };
}

/** One human line: "context 12,725 / 200,000 tokens (6.4%), 187,275 left". */
export function describeContext(info: ContextInfo): string {
  const n = (v: number) => v.toLocaleString('en-US');
  return `context ${n(info.used)} / ${n(info.limit)} tokens (${info.percent}%), ${n(info.remaining)} left`;
}

/** The `limit` object the OpenAI model list (and opencode's catalog) expects. */
export function limitObject(opts: Opts = {}): { context: number; output: number } {
  return { context: contextWindow(opts).limit, output: maxOutput(opts) };
}
