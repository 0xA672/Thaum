// Thinking narration.
//
// opencode v2 renders a `thinking` block for reasoning-capable models, and a
// deterministic engine can fill it honestly: every sentence here is a restatement
// of something the engine actually did — the format it recognised, the receipt
// on each hunk, the question it asked, the refusal it issued, the passes the
// variant enabled. Nothing is invented, so the block never claims reasoning that
// did not happen.
//
// The variant sets how much of that is worth saying. `low` speaks only when the
// engine had to make a real decision (ambiguity, a repair, a refusal); `medium`
// narrates the work; `high` adds the dial and the budget behind the answer. When
// a turn is trivial — a plain text reply, no ops, nothing to resolve — there is
// no thinking block at all, at every level.

import type { ContextInfo } from './context.js';
import type { Decision, Opts, QuestionBrief, ReceiptInfo, Variant } from './types.js';
import type { PatchCertificate } from './certificate.js';
import { quoteGuidance, type FailureInsight } from './feedback.js';
import { gatesFor, normalizeVariant } from './variant.js';

/** Everything the narration is allowed to say, read from the decision itself. */
interface Facts {
  variant: Variant;
  format: string;
  intent: string;
  mode: 'text' | 'tools';
  ops: number;
  toolNames: string[];
  questions: QuestionBrief[];
  receipts: ReceiptInfo[];
  tiers: Record<string, number>;
  paths: string[];
  padded: number;
  drifted: number;
  refused: string | null;
  verified: 'confirmed' | 'repair' | 'failed' | null;
  context: ContextInfo | null;
  cache: string | null;
  warnings: string[];
  /** The engine's read of each harness rejection, and what it did about it. */
  feedback: FailureInsight[];
  /** Proof-carrying certificates attached to the planned operations. */
  certificates: PatchCertificate[];
  certificateDigest: string | null;
}

const plural = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);

const list = (items: string[]): string => {
  const clean = items.filter(Boolean);
  if (clean.length <= 1) return clean[0] || '';
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(', ')} and ${clean[clean.length - 1]}`;
};

function factsOf(result: Decision, variant: Variant): Facts {
  const meta = result.meta || ({} as Decision['meta']);
  const receipts: ReceiptInfo[] = Array.isArray(meta.receipts) ? meta.receipts : [];
  const questions: QuestionBrief[] = Array.isArray(meta.questions) ? meta.questions : [];
  const warnings: string[] = Array.isArray(meta.warnings) ? meta.warnings : [];
  const feedback: FailureInsight[] = Array.isArray(meta.feedback) ? (meta.feedback as FailureInsight[]) : [];
  const certificates: PatchCertificate[] = Array.isArray(meta.certificates) ? (meta.certificates as PatchCertificate[]) : [];
  const certificateDigest = meta.certificateDigest ? String(meta.certificateDigest) : null;
  const tiers: Record<string, number> = {};
  const paths: string[] = [];
  let padded = 0;
  let drifted = 0;
  for (const r of receipts) {
    const tier = String(r?.tier ?? 'unknown');
    tiers[tier] = (tiers[tier] || 0) + 1;
    if (Number(r?.pad) > 0) padded += 1;
    if (Number(r?.drift) > 0) drifted += 1;
    const path = r?.path ? String(r.path) : '';
    if (path && !paths.includes(path)) paths.push(path);
  }
  // The planned calls name their own targets, so the narration can say "for
  // src/app.js" even when no receipt pinned one.
  for (const call of result.toolCalls || []) {
    const args = (call?.args || {}) as Record<string, unknown>;
    const path = args.path ?? args.file_path ?? args.file;
    if (typeof path === 'string' && path && !paths.includes(path)) paths.push(path);
  }

  // A refusal is only claimed when the answer says so, or the turn is the
  // truncated-read path where refusing is the whole outcome.
  const refusalLine = [result.text, ...warnings].find((s) => /refus|truncated/i.test(String(s || '')));
  const refused = meta.format === 'truncated-read' || refusalLine
    ? String(refusalLine || 'the read was truncated, so anchoring against it would be guesswork')
    : null;

  const strategy = String(meta.strategy ?? '');
  const verified = meta.format === 'verified' ? 'confirmed'
    : meta.format === 'verify-failed' ? 'failed'
      : meta.format === 'verify-repair' || strategy === 'verify-repair' ? 'repair'
        : null;

  return {
    variant,
    format: String(meta.format ?? 'unknown'),
    intent: String(meta.intent ?? 'unknown'),
    mode: result.mode,
    ops: Number(meta.ops) || 0,
    toolNames: (result.toolCalls || []).map((c) => String(c?.name ?? '')).filter(Boolean),
    questions,
    receipts,
    tiers,
    paths,
    padded,
    drifted,
    refused,
    verified,
    context: (meta.context as ContextInfo) || null,
    cache: meta.cache ? String(meta.cache) : null,
    warnings,
    feedback,
    certificates,
    certificateDigest,
  };
}

/** True when this turn had nothing worth thinking about. */
function trivial(f: Facts): boolean {
  return f.ops === 0
    && f.questions.length === 0
    && f.receipts.length === 0
    && f.feedback.length === 0
    && f.certificates.length === 0
    && !f.refused
    && !f.verified
    && f.toolNames.length === 0;
}

function arrival(f: Facts): string | null {
  const files = f.paths.length;
  const named = files === 1 ? ` for ${f.paths[0]}` : '';
  const where = files > 1 ? ` across ${files} files` : named;
  const hunks = `${f.ops} ${plural(f.ops, 'hunk')}`;
  if (f.format.startsWith('nl:')) {
    const intent = f.format.slice(3).replace(/-/g, ' ');
    return `The message reads as a short ${intent} request rather than a patch, so I am treating it as a command.`;
  }
  switch (f.format) {
    case 'ask-answer':
      return 'This turn is the answer to the question I asked, so I resume the edit the user just chose.';
    case 'verified':
      return 'This turn is the read-back I asked for, not a new edit, so I check what I claimed against the bytes on disk.';
    case 'truncated-read':
      return 'The file I read back is cut off, so anchoring against it would anchor against half a file.';
    case 'review':
      return 'This is a review request: lint the diff and report, do not edit anything.';
    case 'unresolved':
      return 'The hunk carries no path, so I have to find the text it edits before I can place it.';
    case 'terminal':
      return 'The loop is finished, so there is nothing left to emit.';
    case 'unified':
      return `A unified diff${where} arrived with ${hunks}.`;
    case 'whole-file':
      return `Whole-file content${where} arrived rather than a diff, so there is no old text to match.`;
    case 'search-replace':
      return `A search/replace block${where} arrived with ${hunks}, which I turn into the same hunk form.`;
    case 'begin-patch':
      return `The paste${where} uses the older begin-patch format with ${hunks}; I read it the same way.`;
    default:
      return f.ops > 0 ? `A patch${where} came in with ${hunks}.` : null;
  }
}

function anchoring(f: Facts): string | null {
  const parts: string[] = [];
  const exact = f.tiers.exact || 0;
  const merged = f.tiers.merge3 || 0;
  const stale = f.tiers.stale || 0;
  const append = f.tiers.append || 0;

  if (exact) parts.push(`${exact} ${plural(exact, 'hunk')} matched exactly on the first pass`);
  if (merged) {
    parts.push(`${merged} ${plural(merged, 'hunk')} ${merged === 1 ? 'was' : 'were'} stale but merged cleanly against the pre-image from the journal`);
  }
  if (stale && !merged) {
    parts.push(`${stale} ${plural(stale, 'hunk')} ${stale === 1 ? 'is' : 'are'} stale — the text ${stale === 1 ? 'it edits is' : 'they edit are'} no longer in the file`);
  }
  if (append) parts.push(`${append} ${plural(append, 'hunk')} ${append === 1 ? 'is' : 'are'} an end-of-file append, anchored on the last line`);
  if (!parts.length) return null;

  let sentence = parts.join('; ');
  if (f.padded) sentence += `; ${f.padded} of them needed grown context before ${plural(f.padded, 'it was', 'they were')} unique`;
  if (f.drifted) sentence += `; ${f.drifted} of them sat a little away from where the @@ header said the edit belonged, and I trusted the header`;
  return `Anchoring: ${sentence}.`;
}

function doubt(f: Facts): string | null {
  if (f.refused) {
    const text = f.refused.length > 240 ? `${f.refused.slice(0, 237)}…` : f.refused;
    return `I stopped instead of guessing: ${text.replace(/\s+/g, ' ').trim()}`;
  }
  if (!f.questions.length) return null;
  const first = f.questions[0];
  const heads = f.questions.map((q) => q.header).filter(Boolean);
  const label = heads.length ? ` (${list(heads.slice(0, 3))})` : '';
  if (f.questions.length === 1) {
    const options = Array.isArray(first?.options) ? first.options.length : 0;
    return `One thing is genuinely ambiguous${label}: ${options
      ? `${options} ${plural(options, 'place')} could take that edit`
      : 'more than one place could take that edit'}, so I am asking which one rather than picking one myself.`;
  }
  return `${f.questions.length} things are ambiguous${label}, so I am asking about all of them in one turn instead of guessing any of them.`;
}

/**
 * What the harness rejected, and what the engine concluded from its words.
 *
 * The quote is the harness's own message (trimmed), so the block never
 * paraphrases a rejection; the rationale is the recovery decision recorded by
 * src/feedback.ts, which only names a retry the engine can actually make.
 */
function feedbackStory(f: Facts): string | null {
  if (!f.feedback.length) return null;
  const first = f.feedback[0];
  const where = first.path ? ` on ${first.path}` : '';
  const again = f.feedback.length > 1 ? ` (${f.feedback.length} calls were rejected; this is the first)` : '';
  const said = first.guidance
    ? `the harness said ${quoteGuidance(first)}`
    : 'the harness rejected it without a message';
  const lead = `The harness rejected the edit${where}${again}, and ${said}.`;
  const why = first.rationale
    ? ` ${first.rationale.charAt(0).toUpperCase()}${first.rationale.slice(1)}`
    : '';
  return `${lead}${why}`;
}

/**
 * The proof-carrying certificate sentence: what rule each hunk expresses, how
 * many hunks hold a unique anchor proof, and the digest that pins the plan.
 * Every claim is read from the certificate itself, never assumed.
 */
function certificateStory(f: Facts): string | null {
  if (!f.certificates.length) return null;
  const hunks = f.certificates.flatMap((c) => (Array.isArray(c?.hunks) ? c.hunks : []));
  const rules = new Map<string, number>();
  for (const h of hunks) {
    if (h?.rule && h.rule !== 'noop') rules.set(h.rule, (rules.get(h.rule) || 0) + 1);
  }
  const ruleText = [...rules].map(([rule, n]) => `${n} ${plural(n, rule)}`).join(', ');
  const anchored = hunks.filter((h) => h?.anchor && h.anchor.unique === true).length;
  const unpinned = hunks.length - anchored;
  const parts: string[] = [];
  parts.push(ruleText ? `Each planned edit carries a certificate (${ruleText})` : 'Each planned edit carries a certificate');
  if (anchored) parts.push(`${anchored} ${plural(anchored, 'hunk')} ${anchored === 1 ? 'is' : 'are'} pinned by a unique anchor proof`);
  if (unpinned) parts.push(`${unpinned} ${plural(unpinned, 'hunk')} ${unpinned === 1 ? 'has' : 'have'} no unique anchor proof`);
  const digest = f.certificateDigest ? `, and the plan digest is ${f.certificateDigest.slice(0, 12)}…` : '';
  return `${parts.join('; ')}${digest} — a harness can re-hash the plan and reject any alteration.`;
}

function outcome(f: Facts): string | null {
  if (f.mode === 'tools' && f.toolNames.length) {
    const counts = new Map<string, number>();
    for (const name of f.toolNames) counts.set(name, (counts.get(name) || 0) + 1);
    const summary = [...counts].map(([name, n]) => (n === 1 ? name : `${name} ×${n}`)).join(', ');
    const n = f.toolNames.length;
    return `${n} ${plural(n, 'tool call')} ${n === 1 ? 'goes' : 'go'} out (${summary}). The harness runs them; this service never touches the disk.`;
  }
  if (f.format === 'repair-read') return 'That is why I ask for the file\'s current bytes before rebuilding the edit.';
  if (f.format === 'repair') return 'The read is in hand, so I rebuild the hunk against the file\'s real bytes and emit the corrected edit.';
  if (f.format === 'repair-ask') return 'Even against the real bytes the removed lines match more than once, so I ask which occurrence instead of picking one.';
  if (f.format === 'repair-stale') return 'I re-read the file and the removed lines are still not there, so resending the same edit would be rejected again; I report it instead.';
  if (f.verified === 'confirmed') return 'The read-back matches what I said I would write, so the turn is closed.';
  if (f.verified === 'repair') return 'The read-back disagrees with the plan, so I re-anchor against what is actually there and emit the corrected calls.';
  if (f.verified === 'failed') return 'The read-back still disagrees, so I report the mismatch rather than claiming success.';
  if (f.refused) return 'Nothing is emitted for the edit; the refusal is the answer.';
  return null;
}

function dial(f: Facts): string | null {
  const gates = gatesFor(f.variant);
  const on: string[] = [];
  const off: string[] = [];
  (gates.verify ? on : off).push('the read-back verify turn');
  (gates.bareReadings ? on : off).push('the second content probe for a bare body');
  (gates.compaction ? on : off).push('the memory compaction sweep');
  if (f.variant === 'low') {
    return `The dial is low: ${list(off)} ${plural(off.length, 'is', 'are')} off, so this answer costs one pass and nothing speculative.`;
  }
  if (f.variant === 'high') {
    return `The dial is high, so ${list(on)} ${plural(on.length, 'is', 'are')} on; the extra work is only where it can change the answer.`;
  }
  return off.length
    ? `The dial is medium: ${list(on)} ${plural(on.length, 'is', 'are')} on and ${list(off)} left off as speculative.`
    : 'The dial is medium, and every pass is on.';
}

function budget(f: Facts): string | null {
  const c = f.context;
  if (!c || !c.limit) return null;
  const n = (v: number) => v.toLocaleString('en-US');
  const source = c.source === 'user-config' ? 'the configured window'
    : c.source === 'provider-metadata' ? 'the window the provider advertises' : 'the default window';
  const measured = c.accuracy === 'exact' ? 'measured by the provider' : 'counted here';
  return `The transcript is ${n(c.used)} of ${n(c.limit)} tokens (${c.percent}%) against ${source}, with the input ${measured}.`;
}

const CLOSING = 'None of this is a guess: each line comes from the parse, the anchor receipts or the journal.';

/**
 * The thinking block for one decision, or null when there is nothing to say.
 *
 * `low` returns only the part a human would need in order to trust the answer:
 * a question, a repair, a refusal. `medium` narrates the work. `high` also says
 * which passes the dial enabled and what the transcript costs.
 */
export function buildThinking(result: Decision, opts: Opts = {}): string | null {
  const variant = normalizeVariant(opts.variant ?? result.meta?.variant) ?? 'medium';
  // `off` is the one level that means "do not think": a client that asked for no
  // reasoning must not be handed reasoning, not even a short one.
  if (variant === 'off' || opts.thinking === false) return null;
  const facts = factsOf(result, variant);
  if (trivial(facts)) return null;

  const sentences: Array<string | null> = [];
  if (variant === 'low') {
    // Low speaks only when the engine had to decide something; a clean anchor is
    // not a thought, it is just work. A harness rejection is always a decision.
    const doubtLine = doubt(facts);
    const repairLine = (facts.tiers.merge3 || facts.tiers.stale) ? anchoring(facts) : null;
    const feedbackLine = feedbackStory(facts);
    const outcomeLine = /^repair/.test(facts.format) ? outcome(facts) : null;
    if (!doubtLine && !repairLine && !feedbackLine && !outcomeLine) return null;
    sentences.push(doubtLine, feedbackLine, repairLine, outcomeLine);
  } else if (variant === 'medium') {
    sentences.push(arrival(facts), feedbackStory(facts), certificateStory(facts), anchoring(facts), doubt(facts), outcome(facts));
  } else {
    sentences.push(arrival(facts), feedbackStory(facts), certificateStory(facts), anchoring(facts), doubt(facts), outcome(facts), dial(facts), budget(facts), CLOSING);
  }

  const text = sentences.filter((s): s is string => !!s).join(' ');
  return text || null;
}
