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
//
// UX notes:
// - `thinkingSections` exposes the narration as typed blocks so a renderer can
//   give each block its own icon, spacing or collapse state. `buildThinking`
//   remains the plain-text entry point and joins those blocks with spaces.
// - After one line of arrival context, the block leads with the decision (a
//   refusal, a question, a harness rejection), because that is what a collapsed
//   block should surface first.
// - Paths, question options and per-file anchoring are named when there are few
//   of them and counted when there are many, so the block stays readable.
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
  source: string;
  strategy: string;
  mode: 'text' | 'tools';
  ops: number;
  toolNames: string[];
  /** Paths named by the planned tool calls, kept apart from receipt paths. */
  toolPaths: string[];
  questions: QuestionBrief[];
  receipts: ReceiptInfo[];
  tiers: Record<string, number>;
  /** Every path the turn names, in first-seen order. */
  paths: string[];
  padded: number;
  drifted: number;
  refused: string | null;
  verified: 'confirmed' | 'repair' | 'failed' | null;
  context: ContextInfo | null;
  warnings: string[];
  /** The engine's read of each harness rejection, and what it did about it. */
  feedback: FailureInsight[];
  /** Proof-carrying certificates attached to the planned operations. */
  certificates: PatchCertificate[];
  certificateDigest: string | null;
  /** API-impact summary attached by edit-time analysis, when present. */
  apiImpact: { changes: Array<{ kind?: string; symbol?: string; file?: string; details?: string[]; callSites?: unknown[] }>; callSiteCount: number } | null;
}

const plural = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);

const list = (items: string[]): string => {
  const clean = items.filter(Boolean);
  if (clean.length <= 1) return clean[0] || '';
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(', ')} and ${clean[clean.length - 1]}`;
};

/** `list` with a cap, so a long set stays scannable: "a, b, c; 2 more". */
const listCapped = (items: string[], max = 3): string => {
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  return `${list(shown)}${more > 0 ? `; ${more} more` : ''}`;
};

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;

const cap = (text: string): string => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text);

const ensurePeriod = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** Read a path from a receipt, a tool call, a certificate or a hunk without guessing its shape. */
function readPath(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  const path = record.path ?? record.file_path ?? record.file;
  return typeof path === 'string' && path ? path : '';
}

function factsOf(result: Decision, variant: Variant): Facts {
  const meta = result.meta || ({} as Decision['meta']);
  const receipts: ReceiptInfo[] = Array.isArray(meta.receipts) ? meta.receipts : [];
  const questions: QuestionBrief[] = Array.isArray(meta.questions) ? meta.questions : [];
  const warnings: string[] = Array.isArray(meta.warnings) ? meta.warnings : [];
  const feedback: FailureInsight[] = Array.isArray(meta.feedback) ? (meta.feedback as FailureInsight[]) : [];
  const certificates: PatchCertificate[] = Array.isArray(meta.certificates) ? (meta.certificates as PatchCertificate[]) : [];
  const certificateDigest = meta.certificateDigest ? String(meta.certificateDigest) : null;
  const tiers: Record<string, number> = {};
  const pathSet = new Set<string>();
  const toolPathSet = new Set<string>();
  let padded = 0;
  let drifted = 0;
  for (const r of receipts) {
    const tier = String(r?.tier ?? 'unknown');
    tiers[tier] = (tiers[tier] || 0) + 1;
    if (Number(r?.pad) > 0) padded += 1;
    if (Number(r?.drift) > 0) drifted += 1;
    const path = r?.path ? String(r.path) : '';
    if (path) pathSet.add(path);
  }
  // The planned calls name their own targets, so the narration can say "for
  // src/app.js" even when no receipt pinned one.
  for (const call of result.toolCalls || []) {
    const args = (call?.args || {}) as Record<string, unknown>;
    const path = args.path ?? args.file_path ?? args.file;
    if (typeof path === 'string' && path) {
      pathSet.add(path);
      toolPathSet.add(path);
    }
  }
  // Certificates can be the only place a planned path is named.
  for (const certificate of certificates) {
    const certificatePath = readPath(certificate);
    if (certificatePath) pathSet.add(certificatePath);
    const hunks = Array.isArray(certificate?.hunks) ? certificate.hunks : [];
    for (const hunk of hunks) {
      const hunkPath = readPath(hunk);
      if (hunkPath) pathSet.add(hunkPath);
    }
  }
  const rawOps = Number(meta.ops);
  const ops = Number.isFinite(rawOps) && rawOps >= 0 ? rawOps : receipts.length;
  // A refusal is only claimed when the answer says so, or the turn is the
  // truncated-read path where refusing is the whole outcome.
  const refusalLine = [result.text, ...warnings].find((s) => /\brefus|\btruncated/i.test(String(s || '')));
  const refused =
    meta.format === 'truncated-read' || refusalLine
      ? String(refusalLine || 'the read was truncated, so anchoring against it would be guesswork')
      : null;
  const strategy = String(meta.strategy ?? '');
  const verified =
    meta.format === 'verified'
      ? 'confirmed'
      : meta.format === 'verify-failed'
        ? 'failed'
        : meta.format === 'verify-repair' || strategy === 'verify-repair'
          ? 'repair'
          : null;
  const rawImpact = meta.apiImpact;
  const apiImpact = rawImpact && typeof rawImpact === 'object'
    ? {
      changes: Array.isArray((rawImpact as any).changes) ? (rawImpact as any).changes : [],
      callSiteCount: Number((rawImpact as any).callSiteCount) || 0,
    }
    : null;
  return {
    variant,
    format: String(meta.format ?? 'unknown'),
    intent: String(meta.intent ?? 'unknown'),
    source: String(meta.source ?? 'messages'),
    strategy,
    mode: result.mode,
    ops,
    toolNames: (result.toolCalls || []).map((c) => String(c?.name ?? '')).filter(Boolean),
    toolPaths: [...toolPathSet],
    questions,
    receipts,
    tiers,
    paths: [...pathSet],
    padded,
    drifted,
    refused,
    verified,
    context: (meta.context as ContextInfo) || null,
    warnings,
    feedback,
    certificates,
    certificateDigest,
    apiImpact,
  };
}

/** True when this turn had nothing worth thinking about. */
function trivial(f: Facts): boolean {
  return (
    f.ops === 0 &&
    f.questions.length === 0 &&
    f.receipts.length === 0 &&
    f.feedback.length === 0 &&
    f.certificates.length === 0 &&
    !f.refused &&
    !f.verified &&
    f.toolNames.length === 0
  );
}

/** Name up to three files; count the rest. */
function describeFiles(paths: string[], max = 3): string {
  if (!paths.length) return '';
  if (paths.length === 1) return ` for ${paths[0]}`;
  if (paths.length <= max) return ` for ${list(paths)}`;
  return ` across ${paths.length} files`;
}

function arrival(f: Facts): string | null {
  const where = describeFiles(f.paths);
  const hunks = `${f.ops} ${plural(f.ops, 'hunk')}`;
  if (f.format.startsWith('nl:')) {
    const intent = f.format.slice(3).replace(/-/g, ' ') || 'text';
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
    case 'unresolved': {
      const n = Math.max(f.ops, 1);
      return n === 1
        ? 'The hunk carries no path, so I have to find the text it edits before I can place it.'
        : `${n} hunks carry no path, so I have to find the text they edit before I can place them.`;
    }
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

/** Where the stale hunks are, when the turn touches more than one file. */
function staleFiles(f: Facts): string | null {
  if (f.paths.length <= 1) return null;
  const counts = new Map<string, number>();
  for (const r of f.receipts) {
    if (String(r?.tier ?? '') !== 'stale') continue;
    const path = r?.path ? String(r.path) : '';
    if (path) counts.set(path, (counts.get(path) || 0) + 1);
  }
  if (!counts.size) return null;
  return `The stale hunks are in ${list([...counts].map(([path, n]) => `${path} (${n})`))}`;
}

/**
 * The anchoring receipt. `concernsOnly` is the low-variant view: it keeps only
 * the hunks that needed a judgment (merge or stale) and drops the clean matches
 * that are just work, not a decision.
 */
function anchoring(f: Facts, concernsOnly = false): string | null {
  const parts: string[] = [];
  const exact = concernsOnly ? 0 : f.tiers.exact || 0;
  const merged = f.tiers.merge3 || 0;
  const stale = f.tiers.stale || 0;
  const append = concernsOnly ? 0 : f.tiers.append || 0;
  if (exact) parts.push(`${exact} ${plural(exact, 'hunk')} matched exactly on the first pass`);
  if (merged) {
    parts.push(
      `${merged} ${plural(merged, 'hunk')} ${merged === 1 ? 'was' : 'were'} stale but merged cleanly against the pre-image saved in the journal`,
    );
  }
  if (stale) {
    parts.push(
      `${stale} ${plural(stale, 'hunk')} ${stale === 1 ? 'is' : 'are'} stale — the text ${stale === 1 ? 'it edits' : 'they edit'} is no longer in the file`,
    );
  }
  if (append) {
    parts.push(
      `${append} ${plural(append, 'hunk')} ${append === 1 ? 'is' : 'are'} an end-of-file append, anchored on the last line`,
    );
  }
  if (!parts.length) return null;
  let sentence = parts.join('; ');
  if (!concernsOnly) {
    if (f.padded) {
      sentence += `; ${f.padded} of them needed more surrounding context before ${plural(f.padded, 'it was', 'they were')} unique`;
    }
    if (f.drifted) {
      sentence += `; ${f.drifted} of them sat a little away from where the @@ header said the edit belonged, and I trusted the header`;
    }
  }
  const staleAt = staleFiles(f);
  if (staleAt) sentence += `. ${staleAt}`;
  return `Anchoring: ${sentence}.`;
}

/** Read an option's label without assuming whether options are strings or objects. */
function optionLabel(option: unknown): string {
  if (typeof option === 'string') return option.trim();
  if (typeof option === 'number') return String(option);
  if (option && typeof option === 'object') {
    const record = option as Record<string, unknown>;
    const label = record.label ?? record.text ?? record.path ?? record.id;
    if (typeof label === 'string') return label.trim();
    if (typeof label === 'number') return String(label);
  }
  return '';
}

function optionLabels(q: QuestionBrief): string[] {
  const options = Array.isArray(q?.options) ? q.options : [];
  return options.map(optionLabel).filter(Boolean);
}

function doubt(f: Facts): string | null {
  if (f.refused) {
    const text = clip(f.refused.replace(/\s+/g, ' ').trim(), 240);
    return `I stopped instead of guessing: ${ensurePeriod(text)}`;
  }
  if (!f.questions.length) return null;
  const heads = f.questions.map((q) => q.header).filter(Boolean).map((h) => clip(String(h), 80));
  const label = heads.length ? ` (${listCapped(heads)})` : '';
  if (f.questions.length === 1) {
    const first = f.questions[0];
    const options = optionLabels(first).map((o) => clip(o, 80));
    const count = Array.isArray(first?.options) ? first.options.length : 0;
    const places = count ? `${count} ${plural(count, 'place')}` : 'more than one place';
    const where = options.length ? ` — ${listCapped(options)}` : '';
    return `One thing is genuinely ambiguous${label}: ${places} could take that edit${where}, so I am asking which one rather than picking one myself. Your answer resumes the edit.`;
  }
  return `${f.questions.length} things are ambiguous${label}, so I am asking about all of them in one turn instead of guessing any of them. Your answers resume the edit.`;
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
  const lead = first.guidance
    ? ensurePeriod(`The harness rejected the edit${where}${again} and said ${quoteGuidance(first)}`)
    : `The harness rejected the edit${where}${again} and left no message.`;
  const why = first.rationale ? ` ${ensurePeriod(cap(first.rationale))}` : '';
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
  const ruleText = [...rules].map(([rule, n]) => `${rule} ×${n}`).join(', ');
  const editable = hunks.filter((h) => h && h.rule !== 'noop');
  const anchored = editable.filter((h) => h?.anchor && h.anchor.unique === true).length;
  const unpinned = editable.length - anchored;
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
    const targets = f.toolPaths.length > 0 && f.toolPaths.length <= 3 ? ` for ${list(f.toolPaths)}` : '';
    return `${n} ${plural(n, 'tool call')} ${n === 1 ? 'goes' : 'go'} out (${summary})${targets}. The harness runs them; this service never touches the disk.`;
  }
  if (f.format === 'repair-read') return "That is why I ask for the file's current bytes before rebuilding the edit.";
  if (f.format === 'repair') return "The read is in hand, so I rebuild the hunk against the file's real bytes and emit the corrected edit.";
  if (f.format === 'repair-ask') return 'Even against the real bytes the removed lines match more than once, so I ask which occurrence instead of picking one.';
  if (f.format === 'repair-stale') return 'I re-read the file and the removed lines are still not there, so resending the same edit would be rejected again; I report it instead.';
  if (f.verified === 'confirmed') return 'The read-back matches what I said I would write, so the turn is closed.';
  if (f.verified === 'repair') return 'The read-back disagrees with the plan, so I re-anchor against what is actually there and emit the corrected calls.';
  if (f.verified === 'failed') return 'The read-back still disagrees, so I report the mismatch rather than claiming success.';
  if (f.refused) return 'Nothing is emitted for the edit; the refusal is the answer.';
  return null;
}

/** Engine warnings, deduplicated and capped; skipped when the refusal already quotes one. */
function warningsStory(f: Facts): string | null {
  if (f.refused) return null;
  const unique = [
    ...new Set(
      f.warnings
        .map((w) => clip(String(w || '').replace(/\s+/g, ' ').trim(), 160).replace(/\.+$/, ''))
        .filter(Boolean),
    ),
  ];
  if (!unique.length) return null;
  return ensurePeriod(`Warnings: ${listCapped(unique)}`);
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
  return off.length ? `The dial is medium: ${list(on)} ${plural(on.length, 'is', 'are')} on and ${list(off)} left off as speculative.` : 'The dial is medium, and every pass is on.';
}

function budget(f: Facts): string | null {
  const c = f.context;
  if (!c || !c.limit) return null;
  const n = (v: number) => v.toLocaleString('en-US');
  const source = c.source === 'user-config' ? 'the configured window' : c.source === 'provider-metadata' ? 'the window the provider advertises' : 'the default window';
  const measured = c.accuracy === 'exact' ? 'measured by the provider' : 'counted here';
  return `The transcript is ${n(c.used)} of ${n(c.limit)} tokens (${c.percent}%) against ${source}, with the input ${measured}.`;
}

const CLOSING = "None of this is a guess: each line comes from the parse, the anchor receipts, the journal or the engine's warnings.";

/** How the engine reached its decision, stated only from recorded facts. */
function reasoningStory(f: Facts): string | null {
  const parts: string[] = [];
  const intent = f.intent && f.intent !== 'unknown' ? ` (${f.intent})` : '';
  if (f.format.startsWith('nl:')) {
    parts.push(`I classified the message as a ${f.format.slice(3).replace(/-/g, ' ')} intent${intent} with no diff hunks, so the symbolic path is enough and no reasoning model is needed.`);
  } else if (f.format === 'ask-answer') {
    parts.push(`I read this turn as the answer to a pending question${intent}, so I resume the operations that question was holding instead of re-parsing the answer as a fresh diff.`);
  } else if (f.ops > 0) {
    parts.push(`I parsed ${f.ops} ${plural(f.ops, 'operation')} as ${f.format}${intent}${describeFiles(f.paths)} and kept the work deterministic rather than interpreting the request loosely.`);
  } else {
    parts.push(`I classified the turn as ${f.format}${intent}.`);
  }
  if (f.receipts.length) {
    const exact = f.tiers.exact || 0;
    const repaired = (f.tiers.merge3 || 0) + (f.tiers.stale || 0);
    const bits: string[] = [];
    if (exact) bits.push(`${exact} exact anchor${exact === 1 ? '' : 's'}`);
    if (repaired) bits.push(`${repaired} needing repair or disambiguation`);
    if (f.questions.length) bits.push(`${f.questions.length} open question${f.questions.length === 1 ? '' : 's'}`);
    if (bits.length) parts.push(`Resolution checked ${list(bits)}.`);
  }
  if (f.apiImpact && f.apiImpact.changes.length) {
    const first = f.apiImpact.changes[0];
    const sym = first?.symbol ? ` including \`${String(first.symbol)}\`` : '';
    parts.push(`Symbolic API-impact analysis found ${f.apiImpact.changes.length} changed declaration${f.apiImpact.changes.length === 1 ? '' : 's'}${sym} with ${f.apiImpact.callSiteCount} repository call site${f.apiImpact.callSiteCount === 1 ? '' : 's'}; call-site arguments are never invented.`);
  }
  if (f.mode === 'tools' && f.toolNames.length) {
    parts.push(`Because the request maps to bounded operations${f.strategy ? ` (strategy ${f.strategy})` : ''}, I chose ${f.toolNames.length} tool call${f.toolNames.length === 1 ? '' : 's'} instead of answering in prose.`);
  } else if (f.questions.length) {
    parts.push('Because more than one target fits, I chose to ask the user instead of picking arbitrarily.');
  } else if (f.refused) {
    parts.push('Because the safe path was blocked, I chose to refuse/report rather than guess.');
  } else if (f.mode === 'text') {
    parts.push('No edit operation survived the checks, so I chose a direct text reply.');
  }
  return parts.length ? parts.join(' ') : null;
}

/** Observable, numbered progress over the passes this decision actually used. */
function progressStory(f: Facts): string | null {
  const steps: string[] = [];
  const parsed = f.ops > 0
    ? `${f.format}, ${f.ops} ${plural(f.ops, 'hunk')}${describeFiles(f.paths)}`
    : `${f.format}${f.intent !== 'unknown' ? ` / ${f.intent}` : ''}`;
  steps.push(`Classified the request (${parsed})`);
  const resolved = f.questions.length > 0 || f.receipts.length > 0 || /(?:repair|unresolved|ask)/.test(f.format);
  if (resolved) {
    if (f.questions.length) steps.push(`Resolved the target (${f.questions.length} question${f.questions.length === 1 ? '' : 's'} open)`);
    else if (f.receipts.length) steps.push(`Anchored hunks (${Object.entries(f.tiers).map(([tier, n]) => `${tier} ×${n}`).join(', ') || `${f.receipts.length} receipt(s)`})`);
    else steps.push('Resolved the edit target');
  }
  const checkedSafety = f.certificates.length > 0 || f.warnings.length > 0 || f.apiImpact !== null;
  if (checkedSafety) {
    const notes: string[] = [];
    if (f.certificates.length) notes.push(`${f.certificates.length} certificate${f.certificates.length === 1 ? '' : 's'}`);
    if (f.warnings.length) notes.push(`${f.warnings.length} warning${f.warnings.length === 1 ? '' : 's'}`);
    if (f.apiImpact && f.apiImpact.changes.length) notes.push(`${f.apiImpact.callSiteCount} call site${f.apiImpact.callSiteCount === 1 ? '' : 's'}`);
    steps.push(`Checked safety & API impact (${notes.join(', ') || 'clear'})`);
  }
  if (f.feedback.length) steps.push(`Recovered from harness feedback (${f.feedback.length} rejection${f.feedback.length === 1 ? '' : 's'})`);
  if (f.verified) steps.push(`Read back the result (${f.verified})`);
  if (f.mode === 'tools' && f.toolNames.length) {
    const counts = new Map<string, number>();
    for (const name of f.toolNames) counts.set(name, (counts.get(name) || 0) + 1);
    steps.push(`Planned ${f.toolNames.length} tool call${f.toolNames.length === 1 ? '' : 's'} (${[...counts].map(([name, n]) => n === 1 ? name : `${name} ×${n}`).join(', ')})`);
  } else if (f.questions.length) {
    steps.push('Prepared a question for the user');
  } else if (f.refused) {
    steps.push('Stopped and reported the refusal');
  } else if (f.mode === 'text') {
    steps.push('Delivered the direct reply');
  }
  if (steps.length < 2) return null;
  return `Progress: ${steps.map((step, index) => `[${index + 1}/${steps.length}] ${step}`).join(' → ')}.`;
}

function apiImpactStory(f: Facts): string | null {
  if (!f.apiImpact || !f.apiImpact.changes.length) return null;
  const described = f.apiImpact.changes.slice(0, 3).map((c) => {
    const sym = c.symbol ? `\`${String(c.symbol)}\`` : 'a declaration';
    const where = c.file ? ` in \`${String(c.file)}\`` : '';
    const detail = Array.isArray(c.details) && c.details.length ? `: ${clip(c.details.join('; '), 120)}` : '';
    return `${sym}${where}${detail}`;
  });
  const more = f.apiImpact.changes.length > described.length ? `; +${f.apiImpact.changes.length - described.length} more` : '';
  return `API impact: ${described.join(' | ')}${more} — ${f.apiImpact.callSiteCount} repository call site${f.apiImpact.callSiteCount === 1 ? '' : 's'} found; sync is left to the user rather than inventing arguments.`;
}

export type ThinkingSectionKind =
  | 'arrival'
  | 'reasoning'
  | 'progress'
  | 'doubt'
  | 'feedback'
  | 'certificate'
  | 'anchoring'
  | 'api-impact'
  | 'outcome'
  | 'warnings'
  | 'dial'
  | 'budget'
  | 'closing';

export interface ThinkingSection {
  kind: ThinkingSectionKind;
  text: string;
}

/**
 * The thinking block for one decision, as typed sections, or an empty array when
 * there is nothing to say.
 *
 * `low` returns only the part a human would need in order to trust the answer:
 * a question, a repair, a refusal. `medium` narrates the work. `high` also says
 * which passes the dial enabled and what the transcript costs.
 */
export function thinkingSections(result: Decision, opts: Opts = {}): ThinkingSection[] {
  const variant = normalizeVariant(opts.variant ?? result.meta?.variant) ?? 'medium';
  // `off` is the one level that means "do not think": a client that asked for no
  // reasoning must not be handed reasoning, not even a short one.
  if (variant === 'off' || opts.thinking === false) return [];
  const facts = factsOf(result, variant);
  if (trivial(facts)) return [];
  const sections: ThinkingSection[] = [];
  const add = (kind: ThinkingSectionKind, text: string | null): void => {
    if (text) sections.push({ kind, text });
  };
  if (variant === 'low') {
    // Low speaks only when the engine had to decide something; a clean anchor is
    // not a thought, it is just work. A harness rejection is always a decision.
    const doubtLine = doubt(facts);
    const repairLine = anchoring(facts, true);
    const feedbackLine = feedbackStory(facts);
    const outcomeLine =
      /^repair/.test(facts.format) || facts.verified === 'repair' || facts.verified === 'failed'
        ? outcome(facts)
        : null;
    if (!doubtLine && !repairLine && !feedbackLine && !outcomeLine) return [];
    add('doubt', doubtLine);
    add('feedback', feedbackLine);
    add('anchoring', repairLine);
    add('outcome', outcomeLine);
  } else if (variant === 'medium') {
    add('arrival', arrival(facts));
    add('reasoning', reasoningStory(facts));
    add('progress', progressStory(facts));
    add('doubt', doubt(facts));
    add('feedback', feedbackStory(facts));
    add('certificate', certificateStory(facts));
    add('anchoring', anchoring(facts));
    add('api-impact', apiImpactStory(facts));
    add('outcome', outcome(facts));
    add('warnings', warningsStory(facts));
  } else {
    add('arrival', arrival(facts));
    add('reasoning', reasoningStory(facts));
    add('progress', progressStory(facts));
    add('doubt', doubt(facts));
    add('feedback', feedbackStory(facts));
    add('certificate', certificateStory(facts));
    add('anchoring', anchoring(facts));
    add('api-impact', apiImpactStory(facts));
    add('outcome', outcome(facts));
    add('warnings', warningsStory(facts));
    add('dial', dial(facts));
    add('budget', budget(facts));
    add('closing', CLOSING);
  }
  return sections;
}

/** The thinking block as one plain-text string, or null when there is nothing to say. */
export function buildThinking(result: Decision, opts: Opts = {}): string | null {
  const sections = thinkingSections(result, opts);
  if (!sections.length) return null;
  return sections.map((section) => section.text).join(' ');
}
