// Model variants: the effort dial a harness can send per request.
//
// opencode v2 selects a variant as part of the model reference
// (`provider/model#high`) and lowers it into the provider request: a variant's
// `headers` and `body` are merged into the HTTP call, and reasoning-capable
// models also get `reasoning_effort`. So a variant can reach this service three
// ways — a header, a body field, or the `#suffix` on `model` — and all three are
// accepted here, most explicit first.
//
// The rule the gates follow: a low variant has everything a high one has, minus
// the expensive extras. Nothing correct is switched off, only work whose cost
// the user can feel (a second probing pass, a compaction sweep) is gated.

import type { Variant, VariantGates } from './types.js';

/** Recognised spellings, mapped to the three built-in levels. */
const LEVELS: Record<string, Variant> = {
  low: 'low', min: 'low', fast: 'low', cheap: 'low', small: 'low',
  medium: 'medium', med: 'medium', normal: 'medium', standard: 'medium',
  high: 'high', max: 'high', deep: 'high', heavy: 'high', xhigh: 'high', best: 'high',
};

/**
 * What each level buys.
 *
 * `repoSearch` and `memory` are not extras — they are how the engine stays
 * correct across turns — so every level has them. The gated three are the ones
 * with a measurable price: a second probe pass over the repository for every
 * reading of a body, an automatic read-back verify turn, and a compaction sweep.
 */
const GATES: Record<string, VariantGates> = {
  low: { repoSearch: true, bareReadings: false, verify: false, memory: true, compaction: false },
  medium: { repoSearch: true, bareReadings: false, verify: true, memory: true, compaction: false },
  high: { repoSearch: true, bareReadings: true, verify: true, memory: true, compaction: true },
};

/** Normalise any spelling. Unknown names rank highest: never lose capability. */
export function normalizeVariant(value: unknown): Variant | null {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'default' || raw === 'auto') return 'medium';
  if (raw === 'none' || raw === 'off') return 'low';
  return LEVELS[raw] ?? 'high';
}

export interface VariantSources {
  headers?: Record<string, unknown>;
  body?: Record<string, unknown>;
  model?: unknown;
  configured?: unknown;
}

/**
 * Resolve the variant for one request.
 *
 * Order (most explicit wins): the `#suffix` on `model`, the `X-Symbolic-Variant`
 * header, a `variant` body field, `reasoning_effort` (what opencode lowers a
 * reasoning variant to), then the configured default.
 */
export function variantOf(sources: VariantSources): Variant {
  const model = typeof sources.model === 'string' ? sources.model : '';
  const hash = model.lastIndexOf('#');
  if (hash > 0 && hash < model.length - 1) {
    const fromModel = normalizeVariant(model.slice(hash + 1));
    if (fromModel) return fromModel;
  }

  const headers = sources.headers ?? {};
  const fromHeader = normalizeVariant(headers['x-symbolic-variant']);
  if (fromHeader) return fromHeader;

  const body = sources.body ?? {};
  const fromBody = normalizeVariant(body.variant);
  if (fromBody) return fromBody;

  const effort = normalizeVariant(body.reasoning_effort ?? body.reasoningEffort);
  if (effort) return effort;

  return normalizeVariant(sources.configured) ?? 'medium';
}

/** A variant's capabilities. */
export function gatesFor(variant: Variant): VariantGates {
  return GATES[normalizeVariant(variant) ?? 'medium'] ?? GATES.medium;
}

const RANK: Record<string, number> = { low: 1, medium: 2, high: 3 };

/** True when `variant` is at least `floor`. */
export function atLeast(variant: Variant, floor: Variant): boolean {
  const a = RANK[normalizeVariant(variant) ?? 'medium'] ?? 2;
  const b = RANK[normalizeVariant(floor) ?? 'medium'] ?? 2;
  return a >= b;
}

/** The model id without its `#variant` suffix (what the catalog calls it). */
export function baseModelId(model: unknown): string {
  const raw = typeof model === 'string' ? model : '';
  const hash = raw.lastIndexOf('#');
  return hash > 0 ? raw.slice(0, hash) : raw;
}
