// Harness verdicts.
//
// A harness tells us, after every tool call, whether the call worked. That
// verdict is the most valuable signal in the whole loop: it is the difference
// between "I think this edit landed" and "the file said no". Today the engine
// reads it once, as a boolean, and then throws it away — which is why a failed
// edit and a successful one leave the same trace.
//
// This module is the single place where a tool result is turned into a verdict.
// The rules, in order:
//
//   1. A structured flag wins. opencode sends `isError`; the Responses and
//      Anthropic dialects carry `is_error`. Those are the harness saying so
//      outright, so nothing in the text can override them.
//   2. Only a tool whose output *is* a verdict is read as one. A `bash` call
//      whose output happens to contain the word "error" succeeded — it printed
//      the word. A file edit whose output says "oldString not found" failed.
//      Reading command output as a verdict is how a grep for "error" reports a
//      failed edit.
//   3. What the harness said is kept, in its own words. The engine paraphrases
//      nowhere; the message the user reads quotes the harness.
//
// Nothing here invents a verdict. If the harness says nothing, the result is
// `unknown`, and `unknown` is not a failure.
//
// The module also names what a call *lands*. A change is named by its content
// — the path and the text before and after it — not by its position in a list.
// That matters because the engine re-plans: a repair turn works from a narrowed
// list of ops, so the index of a change in that turn is not the index it had in
// the turn that first planned it. Content is the same change in every turn, so
// content is the name, and a verdict can be joined to the change it landed.

import type { Op } from './types.js';

/** How a tool result should be read. */
export type ToolKind =
  | 'read' | 'edit' | 'write' | 'patch' | 'bash' | 'grep' | 'glob' | 'ask' | 'other';

/** What the harness said about a call. */
export type Verdict = 'ok' | 'failed' | 'unknown';

/** One call's outcome, with the evidence kept. */
export interface ToolVerdict {
  /** The call's id, so the verdict can be joined back to the call. */
  id: string;
  /** The tool that ran. */
  tool: string;
  /** What kind of tool it was, which decides whether its output is a verdict. */
  kind: ToolKind;
  /** The harness's verdict. */
  verdict: Verdict;
  /** Why we read it that way: `flag`, `text`, or `silent`. */
  source: 'flag' | 'text' | 'silent';
  /** The harness's own words, when it said something. */
  message?: string;
  /** The path the call touched, when it named one. */
  path?: string | null;
  /** What kind of failure this is, when it is one. */
  reason?: string;
}

/**
 * A tool whose *output* is a verdict.
 *
 * Reads and searches print what was in the file; their output is data, and
 * treating "error" inside a file as a failed call is a bug, not a heuristic.
 * Mutations report on themselves, so their output is the harness's verdict.
 */
const VERDICT_KINDS = new Set<ToolKind>(['edit', 'write', 'patch']);

/** Phrases a harness uses to report a rejected call. */
const FAILURE_RE = /\b(?:error|failed|failure|not found|no such file|does not exist|permission denied|refused|rejected|invalid|not unique|ambiguous|cannot|unable to|could not|couldn't|did not|does not match|no match|has not been read|not been read|read (?:it|the file) first|must read|must be read|has been modified|modified since|identical|not applied|not saved|not written|not updated|not edited)\b/i;

/** Phrases a harness uses to report success. */
const SUCCESS_RE = /\b(?:ok|success(?:ful(?:ly)?)?|succeed(?:ed|s|ing)?|applied|done|written|wrote|created|updated|deleted|renamed|patched|edited?|modif(?:y|ied)|saved|changed|replaced?)\b/i;

/**
 * The harness's structured error flag, if it sent one.
 *
 * opencode's MCP tools use `isError`; the Responses and Anthropic dialects use
 * `is_error`. A harness that says "this failed" is believed outright.
 */
export function structuredFlag(message: Record<string, any> | null | undefined): boolean | null {
  if (!message) return null;
  if (typeof message.isError === 'boolean') return message.isError;
  if (typeof message.is_error === 'boolean') return message.is_error;
  if (typeof message.error === 'string') return message.error.length > 0;
  if (message.error && typeof message.error === 'object') return true;
  if (typeof message.status === 'string') return /error|fail|reject/i.test(message.status);
  return null;
}

/**
 * What kind of failure does this message describe?
 *
 * These names are the ones the repair flow already knows how to act on:
 * `not_found` and `ambiguous` can be re-anchored, `permission` and
 * `missing_file` cannot and are reported as they are.
 */
export function classifyFailure(content: unknown): string | null {
  const s = String(content || '');
  if (/permission denied|EACCES|EPERM|read-only file system|operation not permitted|access denied/i.test(s)) return 'permission';
  if (/ambiguous|multiple matches|matches multiple|more than one match/i.test(s)) return 'ambiguous';
  if (/not found in file|oldString|old_string|no match|could not find|does not contain|failed to find|string to replace|search text|not unique/i.test(s)) return 'not_found';
  if (/no such file|does not exist|ENOENT/i.test(s)) return 'missing_file';
  if (/conflict|stale|out of date|has been modified/i.test(s)) return 'conflict';
  if (/invalid|malformed|bad request|schema/i.test(s)) return 'invalid';
  return 'unknown';
}

/** Extract text from the string/array/object shapes tool results use. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const p = part as Record<string, unknown>;
        if (Array.isArray(p.content)) return contentText(p.content);
        return String(p.text ?? p.content ?? p.output_text ?? '');
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (Array.isArray(c.content)) return contentText(c.content);
    return String(c.text ?? c.content ?? c.output_text ?? '');
  }
  return '';
}

/** The harness's message, trimmed to something worth showing a person. */
function messageOf(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  return trimmed.length > 300 ? `${trimmed.slice(0, 297)}…` : trimmed;
}

/**
 * Read one tool result.
 *
 * @param message the tool result message, as the harness sent it
 * @param kind what kind of tool produced it
 * @param id the call's id
 * @param tool the tool's name
 * @param path the path the call named, when it named one
 */
export function readVerdict(
  message: Record<string, any> | null | undefined,
  kind: ToolKind,
  id = '',
  tool = '',
  path: string | null = null,
): ToolVerdict {
  const text = contentText(message?.content) || contentText(message?.output ?? message?.output_text);
  const base: ToolVerdict = { id, tool, kind, verdict: 'unknown', source: 'silent', path };

  // 1. A structured flag is the harness telling us outright.
  const flag = structuredFlag(message);
  if (flag === true) {
    // The flag says the call failed. The text beside it is usually the
    // reason, but it is not always: a harness may send the file content, or
    // any other payload, next to the flag. So the text is quoted only when it
    // reads like a failure — otherwise it would be reported to the user as the
    // harness's explanation when it is not one.
    const said = messageOf(text);
    const spoken = said && FAILURE_RE.test(said) ? said : undefined;
    return {
      ...base,
      verdict: 'failed',
      source: 'flag',
      message: spoken,
      reason: classifyFailure(text) ?? 'unknown',
    };
  }
  if (flag === false) {
    return { ...base, verdict: 'ok', source: 'flag' };
  }

  // 2. Only a tool whose output is a verdict is read as one.
  if (!VERDICT_KINDS.has(kind)) return base;

  const said = messageOf(text);
  if (!said) return base;
  // The verdict lives on the status line. A harness that echoes the new file
  // or diff body after "Updated …" must not be read as a failure just because
  // the echoed code contains a word like "invalid" or "identical".
  const statusLine = messageOf(text.split('\n').find((l) => l.trim()) || '') || said;
  if (FAILURE_RE.test(statusLine)) {
    return {
      ...base,
      verdict: 'failed',
      source: 'text',
      message: said,
      reason: classifyFailure(said) ?? 'unknown',
    };
  }
  if (SUCCESS_RE.test(statusLine)) {
    return { ...base, verdict: 'ok', source: 'text', message: said };
  }
  // Some harnesses (notably opencode) report a successful edit by returning
  // the unified diff they applied rather than a prose confirmation. A diff
  // header/hunk with no failure phrase is a report that the edit landed.
  if (/^(?:diff --git\b|---\s|\+\+\+\s|@@\s|Index:)/m.test(text)) {
    return { ...base, verdict: 'ok', source: 'text', message: said };
  }
  // 3. Silence is not a verdict. A harness that says nothing has told us
  // nothing, and reporting that as success would be a lie we cannot afford.
  return base;
}

/**
 * The kind to judge a call by, or null when the call is not a mutation.
 *
 * Only `edit`, `write` and `patch` mutate. A `bash` call mutates only when it
 * is one of the engine's own edit fallbacks — an ordinary command's output is
 * data, and `npm test` failing is not a failed edit.
 */
export function mutationKind(
  kind: ToolKind,
  args: Record<string, any> | null | undefined,
): ToolKind | null {
  if (kind === 'edit' || kind === 'write' || kind === 'patch') return kind;
  if (kind === 'bash') {
    const edit = shellEdit(args?.command);
    return edit ? 'edit' : null;
  }
  return null;
}

/** The edit a shell command performs, when the command is one of the engine's own. */
export interface ShellEdit {
  op: string;
  path: string;
  old?: string;
  new?: string;
  lines?: string[];
  line?: number;
  to?: string;
  content?: string;
}

/**
 * The edit a shell command performs, when the command is one of the engine's
 * own fallbacks.
 *
 * When a harness has no `edit` tool, the engine falls back to a `bash` call
 * that carries a base64 payload (`write`, `replace`, `insert`, `delete`,
 * `move`) or to a plain `rm`/`mv`. Those are real edits and their output is a
 * verdict; an ordinary command's output is not. The payload is decoded here so
 * the distinction is exact rather than a guess.
 */
export function shellEdit(command: unknown): ShellEdit | null {
  const cmd = String(command ?? '');
  if (!cmd) return null;

  // The scripted fallbacks: `node -e "..." '<base64>'` / `python3 -c "..." '<base64>'`.
  const quoted = /'([A-Za-z0-9+/=]{16,})'\s*$/.exec(cmd);
  if (quoted) {
    try {
      const decoded = Buffer.from(quoted[1], 'base64').toString('utf8');
      const json = /\{[\s\S]*\}/.exec(decoded);
      if (!json) return null;
      const payload = JSON.parse(json[0]) as Record<string, any>;
      const op = String(payload.op ?? '');
      if (!['write', 'replace', 'insert', 'delete', 'move'].includes(op)) return null;
      const path = op === 'move' ? String(payload.to ?? payload.p ?? '') : String(payload.p ?? '');
      if (!path) return null;
      const lines = Array.isArray(payload.lines) ? payload.lines.map((l: unknown) => String(l)) : undefined;
      return {
        op,
        path,
        old: payload.old == null ? undefined : String(payload.old),
        new: payload.new == null ? undefined : String(payload.new),
        content: payload.content == null ? undefined : String(payload.content),
        lines,
        line: Number.isFinite(Number(payload.line)) ? Number(payload.line) : undefined,
        to: payload.to == null ? undefined : String(payload.to),
      };
    } catch {
      return null;
    }
  }

  // The plain shell fallbacks: `rm -f -- '<path>'` and `mv -- '<a>' '<b>'`.
  const rm = /^rm -f -- '(.+)'$/.exec(cmd.trim());
  if (rm) return { op: 'delete', path: rm[1] };
  const mv = /&& mv -- '(.+)' '(.+)'$/.exec(cmd.trim());
  if (mv) return { op: 'move', path: mv[1], to: mv[2] };
  return null;
}

/**
 * The identity of a change: what it writes, ignoring indentation.
 *
 * This is not the join key — the plan's landing table is — it is what tells
 * one change from another when landed changes are merged, so that a change
 * is neither counted twice nor left behind in an older form.
 *
 * Indentation is ignored because re-anchoring changes it: the same edit is
 * emitted with the file's own tabs in a repair turn and without them in the
 * turn that first planned it, and those are one change, not two.
 */
export function changeIdentity(op: Op): string {
  const flat = (text: string): string => text.split('\n').map((l) => l.trim()).join('\n');
  if (op.kind === 'update') {
    const hunks = (op.hunks || [])
      .map((h) => `${flat(h.changes.filter((c) => c.type !== 'add').map((c) => c.text).join('\n'))}\u0000${flat(h.changes.filter((c) => c.type !== 'del').map((c) => c.text).join('\n'))}`)
      .join('\u0001');
    return `update:${op.path ?? ''}:${hunks}`;
  }
  if (op.kind === 'move') return `move:${op.from}:${op.to}`;
  if (op.kind === 'delete') return `delete:${op.path}`;
  return `write:${op.path}:${flat(op.content)}`;
}

/**
 * The one-line summary of a failure, in the harness's own words.
 *
 * The engine never paraphrases a rejection: the harness said something
 * specific, and the user should read that specific thing.
 */
export function describeVerdict(v: ToolVerdict): string {
  if (v.verdict !== 'failed') return '';
  const said = v.message ? `the harness said: ${v.message}` : 'the harness reported an error';
  return v.path ? `${said} (${v.path})` : said;
}
