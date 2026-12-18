// Harness feedback reasoning.
//
// A harness rejects an edit and says why. That message is the most specific
// ground truth the loop ever gets — usually more specific than anything the
// engine could infer on its own: "oldString applies 3 times", "File has been
// modified since read", "no such file or directory, did you mean src/a.ts".
// This module reads those words and decides what the engine can honestly do
// about them.
//
// The rules, in order:
//
//   1. The harness's own words are the evidence. Every diagnosis quotes the
//      message; nothing is inferred past it. If the message names nothing the
//      engine can act on, the action is `none` and the report says so.
//   2. A recovery is only chosen when the engine can carry it out: re-reading
//      needs a read tool, asking needs an ask tool, replace-all needs the user
//      to have asked for every occurrence. Otherwise the action falls back to
//      the one that can run and the rationale says why.
//   3. The rationale is what the thinking block repeats to the user. It is
//      written from the evidence, so it never claims a retry that did not
//      happen.
//   4. A retry that already failed is not repeated. When the engine already
//      re-read and re-emitted once (`attempted`), every recoverable action
//      collapses to `none` with a rationale that names the attempt.

/** What the engine can do about a rejected call. */
export type RecoveryAction =
  /** Read the failing file(s) again, re-anchor against the real bytes, retry. */
  | 'reread'
  /** Retry the edit with replace-all, because the user asked for every occurrence. */
  | 'replace-all'
  /** Re-read, rebuild, and ask the user which occurrence if it is still not unique. */
  | 'ask'
  /** The harness named an alternative path; retry the edit on that path. */
  | 'fix-path'
  /** The call changed nothing (identical old/new); there is no retry to make. */
  | 'skip'
  /** Nothing the engine can act on; report the harness's own words. */
  | 'none';

/** One rejected call, as the verdict reader recorded it. */
export interface FeedbackFailure {
  reason?: string;
  /** The harness's own message, already filtered to verdict-like text. */
  content?: string;
  path?: string | null;
}

/** What the engine knows about the turn around the failure. */
export interface FeedbackContext {
  /** Did the request ask for every occurrence ("replace all")? */
  replaceAll?: boolean;
  /** Is an ask tool (opencode `question`) available to put a choice to the user? */
  canAsk?: boolean;
  /** Is a read tool available? A recovery that re-reads needs one. */
  canRead?: boolean;
  /** Has the engine already retried this failure once and been rejected again? */
  attempted?: boolean;
}

export interface FailureInsight {
  reason: string;
  /** The path the rejected call named, when it named one. */
  path: string | null;
  action: RecoveryAction;
  /** The harness's own words, trimmed, or null when it sent none. */
  guidance: string | null;
  /** The occurrence count the harness named, when it named one. */
  count: number | null;
  /** An alternative path the harness suggested ("did you mean ..."), if any. */
  suggestedPath: string | null;
  /** True when a first recovery already ran and the harness rejected the retry. */
  tried: boolean;
  /**
   * One sentence saying why the action (or no action) follows from the
   * evidence. Truthful: it describes the decision, not a retry that did not run.
   */
  rationale: string;
}

const trim = (text: unknown, max = 300): string => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}…` : s;
};

/** "3 matches" in whatever plural form the harness used. */
function occurrenceCount(said: string): number | null {
  const m = /(\d+)\s+(?:matches?|times|regions?|places?|occurrences?|instances?|results?)/i.exec(said)
    || /appears?\s+(\d+)\s+times?/i.exec(said)
    || /matches\s+(\d+)/i.exec(said);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** A path the harness offers as the one it meant. */
function suggestedPathOf(said: string): string | null {
  const m = /did you mean(?:\s+(?:file|path))?\s*[:]?\s*['"`]?([A-Za-z0-9_@./\\-]+(?:\.[A-Za-z0-9]+)?)['"`]?/i.exec(said)
    || /(?:use|try)\s+['"`]([^'"`]+)['"`]\s+instead/i.exec(said);
  if (!m) return null;
  const p = m[1].replace(/[.,;:]+$/, '');
  return p || null;
}

const AMBIGUOUS_RE = /\b(?:not unique|non-unique|ambiguous|multiple matches|matches multiple|more than one match|several matches|multiple occurrences|found \d+ matches|appears? \d+\s*times?|matches \d+\s*(?:regions?|times|places?|occurrences?))\b/i;
const IDENTICAL_RE = /\b(?:identical|no changes?|nothing to (?:change|replace|edit)|edit is a no-?op|old\s*(?:string|String)?\s*(?:and|equals?|===?)\s*new\s*(?:string|String)?\s*(?:are\s+)?(?:the\s+)?(?:same|identical))\b/i;
const READ_FIRST_RE = /\b(?:must|need(?:s)?|have to|has to|should)\s+(?:to\s+)?read\b|\bread\s+(?:the\s+|it\s+)?(?:file\s+)?(?:first|before)\b|\b(?:has not|hasn't|was not|wasn't)\s+been\s+read\b|\bnot read(?: yet| before)?\b|\bunread\b/i;
const MODIFIED_RE = /\b(?:modified since|has been modified|changed since|out of date|stale|file (?:was|has been) changed|concurrent(?:ly)? (?:modified|changed)|read it again before)\b/i;
const PERMISSION_RE = /\b(?:permission denied|EACCES|EPERM|read-only file system|operation not permitted|access denied|EROFS)\b/i;
const DIRECTORY_RE = /\b(?:is a directory|EISDIR)\b/i;
const MISSING_FILE_RE = /\b(?:no such file|does not exist|ENOENT|file not found|path not found)\b/i;
const NOT_FOUND_RE = /\b(?:not found|no match|could not find|cannot find|does not contain|failed to find|string to replace|search text)\b/i;
const INVALID_RE = /\b(?:invalid|malformed|bad request|schema|missing (?:required )?(?:parameter|argument|property|field)|unknown (?:tool|parameter|argument)|unexpected (?:parameter|argument)|required (?:property|parameter|argument))\b/i;

function ambiguityTail(ctx: FeedbackContext, count: number | null): { action: RecoveryAction; rationale: string } {
  const scale = count
    ? `the same text occurs ${count} times`
    : 'the same text matches more than once';
  if (ctx.replaceAll) {
    return {
      action: 'replace-all',
      rationale: `${scale}, and the request asked for every occurrence, so I retry with replace-all instead of asking.`,
    };
  }
  if (ctx.canAsk) {
    return {
      action: 'ask',
      rationale: `${scale}, so a single edit cannot pick one by itself; I re-read the file, widen the context around the hunk, and ask which occurrence if it is still not unique.`,
    };
  }
  return {
    action: 'reread',
    rationale: `${scale}, so a single edit cannot pick one by itself; I re-read the file and widen the context around the hunk to make the match unique.`,
  };
}

/**
 * Reason about one harness rejection.
 *
 * Specific guidance in the harness's message always beats the generic reason
 * the verdict reader assigned: "oldString and newString are identical" is a
 * no-op even though the message contains "oldString".
 */
export function analyzeFailure(failure: FeedbackFailure, ctx: FeedbackContext = {}): FailureInsight {
  const said = trim(failure.content);
  const guidance = said || null;
  const base: FailureInsight = {
    reason: String(failure.reason ?? 'unknown'),
    path: failure.path ? String(failure.path) : null,
    action: 'none',
    guidance,
    count: null,
    suggestedPath: null,
    tried: false,
    rationale: '',
  };

  let action: RecoveryAction = 'none';
  let rationale: string;
  let count: number | null = null;
  let suggestedPath: string | null = null;

  if (!said) {
    rationale = 'the harness rejected the call without saying why, so there is nothing specific to act on; I report it rather than retrying blindly.';
  } else if (IDENTICAL_RE.test(said)) {
    action = 'skip';
    rationale = 'the old and new text are the same, so there is nothing to write and resending the edit would be rejected the same way.';
  } else if (PERMISSION_RE.test(said)) {
    rationale = 'that is the filesystem refusing the write, not a problem with the hunk, so resending the edit would fail the same way.';
  } else if (DIRECTORY_RE.test(said)) {
    rationale = 'the path is a directory, and an edit tool can only change a file.';
  } else if (READ_FIRST_RE.test(said)) {
    action = 'reread';
    rationale = 'the harness wants a fresh read of the file before the edit, so I read it again and re-anchor the hunk against the current bytes.';
  } else if (MODIFIED_RE.test(said)) {
    action = 'reread';
    rationale = 'the harness says the file changed since it was read, so I re-read it and re-anchor the hunk against what is there now.';
  } else if (AMBIGUOUS_RE.test(said)) {
    count = occurrenceCount(said);
    const picked = ambiguityTail(ctx, count);
    action = picked.action;
    rationale = picked.rationale;
  } else if (MISSING_FILE_RE.test(said)) {
    suggestedPath = suggestedPathOf(said);
    if (suggestedPath) {
      action = 'fix-path';
      rationale = `the harness named ${suggestedPath} as the file it meant, so I read that path and retry the edit there.`;
    } else {
      rationale = 'the path does not exist and the error names no alternative, so retrying would hit the same missing path.';
    }
  } else if (INVALID_RE.test(said)) {
    rationale = 'the harness rejected the call\'s own arguments or shape, and resending the same arguments would be rejected the same way.';
  } else if (NOT_FOUND_RE.test(said)) {
    action = 'reread';
    rationale = 'the removed lines are not in the file as that call presented them, so I re-read the file and re-anchor the edit against its real bytes.';
  } else {
    rationale = 'the message does not name anything specific the engine can act on, so I report it rather than retrying blindly.';
  }

  const reason = base.reason;

  // Without a read tool the engine cannot re-read the file, so a recovery that
  // depends on that must not be claimed; the report says why instead.
  if (ctx.canRead === false && (action === 'reread' || action === 'ask' || action === 'replace-all' || action === 'fix-path')) {
    return {
      ...base,
      reason,
      action: 'none',
      count,
      suggestedPath,
      tried: false,
      rationale: 'there is no read tool exposed by the harness, so I cannot re-read the file to repair this; re-send the change with more context or read the file yourself.',
    };
  }

  // A retry that already ran and was rejected again is not repeated.
  if (ctx.attempted && action !== 'none' && action !== 'skip') {
    const retried = action === 'fix-path'
      ? 'I already tried the path the harness named and the harness rejected the edit there too'
      : 'I already re-read the file and re-emitted the edit from its current bytes, and the harness rejected it again';
    return {
      ...base,
      reason,
      action: 'none',
      count,
      suggestedPath,
      tried: true,
      rationale: `${retried}, so I report it instead of looping.`,
    };
  }

  return { ...base, reason, action, count, suggestedPath, rationale };
}

/** Reason about every rejected call in the turn, in order. */
export function analyzeFailures(
  failures: readonly FeedbackFailure[] | null | undefined,
  ctx: FeedbackContext = {},
): FailureInsight[] {
  return (failures || []).map((f) => analyzeFailure(f, ctx));
}

/** Trim a harness message for quoting in a thinking sentence. */
export function quoteGuidance(insight: FailureInsight, max = 200): string {
  if (!insight.guidance) return 'without a message';
  return `"${trim(insight.guidance, max)}"`;
}
