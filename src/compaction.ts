// Harness compaction requests (opencode v2 sends the conversation followed by
// a user prompt that demands a structured summary template). This service has
// no generative model, so it answers with a deterministic summary assembled
// from the conversation messages in the request and always emits the exact
// headings the harness validates.
import { stripHarnessRef } from './normalize.js';

export type CompactionPromptKind = 'summary' | 'update' | 'nudge';

export interface CompactionMessage {
  role?: unknown;
  content?: unknown;
  tool_calls?: unknown;
  [key: string]: unknown;
}

const SUMMARY_PROMPT_RE = /^You MUST summarize the conversation above into a structured summary\b/i;
const UPDATE_PROMPT_RE = /^Update the existing checkpoint in the conversation above into one consolidated summary\b/i;
const NUDGE_PROMPT_RE = /^The previous response did not fill in the required summary template\b/i;
const SUMMARY_TAG_RE = /<summary>([\s\S]*?)<\/summary>/i;

interface SummaryFields {
  objective: string[];
  requirements: string[];
  decisions: string[];
  completed: string[];
  active: string[];
  blocked: string[];
  nextMove: string[];
  files: string[];
  context: string[];
}

const emptyFields = (): SummaryFields => ({
  objective: [],
  requirements: [],
  decisions: [],
  completed: [],
  active: [],
  blocked: [],
  nextMove: [],
  files: [],
  context: [],
});

/**
 * Recognise the three user prompts opencode appends for a compaction turn:
 * the initial summary request, the consolidated update request, and the one
 * retry nudge after a non-conforming first reply.
 */
export function compactionPromptKind(input: unknown): CompactionPromptKind | null {
  const text = stripHarnessRef(String(input ?? '')).trim();
  if (!text) return null;
  if (NUDGE_PROMPT_RE.test(text)) return 'nudge';
  if (UPDATE_PROMPT_RE.test(text)) return 'update';
  if (SUMMARY_PROMPT_RE.test(text)) return 'summary';
  // Tolerate a prefixed instruction block as long as the template markers are
  // present; ordinary prose that merely mentions summaries is not a request.
  if (/^<template>\s*\n## Objective\b/m.test(text)
    && /Return only the (?:structured )?summary|required summary template/i.test(text)) {
    return 'update';
  }
  return null;
}

export function isCompactionPrompt(input: unknown): boolean {
  return compactionPromptKind(input) !== null;
}

function partText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => partText(part)).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
    if (Array.isArray(obj.content)) return partText(obj.content);
  }
  return '';
}

function messageText(message: CompactionMessage | null | undefined): string {
  if (!message || typeof message !== 'object') return '';
  return partText(message.content);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max = 240): string {
  const line = oneLine(text);
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

function isTrivialTurn(text: string): boolean {
  const t = oneLine(text).replace(/[!.?。！？\s]+$/u, '').toLowerCase();
  if (!t) return true;
  if (/^(?:hi|hello|hey|yo|ping|pong|ok|okay|thanks|thank you|yes|no|go ahead|continue|proceed|help|\?)$/u.test(t)) {
    return true;
  }
  return /^pong[.\s]/i.test(t);
}

function stripListMarker(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .trim();
}

function parsePriorSummary(summary: string): SummaryFields {
  const fields = emptyFields();
  type Section = keyof SummaryFields | 'work' | null;
  let section: Section = null;
  let work: 'completed' | 'active' | 'blocked' = 'active';

  for (const rawLine of summary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const name = heading[1].toLowerCase();
      if (name === 'objective') section = 'objective';
      else if (name === 'requirements') section = 'requirements';
      else if (name === 'decisions') section = 'decisions';
      else if (name === 'work state') {
        section = 'work';
        work = 'active';
      } else if (name === 'next move') section = 'nextMove';
      else if (name === 'relevant files') section = 'files';
      else if (name === 'important context') section = 'context';
      else section = null;
      continue;
    }
    const sub = /^###\s+(.+?)\s*$/.exec(line);
    if (sub) {
      const name = sub[1].toLowerCase();
      if (name === 'completed') work = 'completed';
      else if (name === 'active') work = 'active';
      else if (name === 'blocked') work = 'blocked';
      continue;
    }
    if (!section) continue;
    const item = stripListMarker(line);
    if (!item || /^\(none\)$/i.test(item)) continue;
    const key: keyof SummaryFields = section === 'work' ? work : section;
    if (!fields[key].includes(item)) fields[key].push(item);
  }
  return fields;
}

function priorCheckpoint(messages: readonly CompactionMessage[]): SummaryFields | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messageText(messages[i]);
    if (!raw || !raw.includes('<conversation-checkpoint>')) continue;
    const tagged = SUMMARY_TAG_RE.exec(raw);
    const summary = tagged ? tagged[1] : raw;
    if (summary && /^##\s+Objective\b/m.test(summary)) return parsePriorSummary(summary);
  }
  return null;
}

function addUnique(list: string[], value: string, cap: number): void {
  const item = clip(value, 280);
  if (!item) return;
  const exists = list.some((x) => x.toLowerCase() === item.toLowerCase());
  if (!exists && list.length < cap) list.push(item);
}

const FILE_EXT = '[A-Za-z][A-Za-z0-9]{0,11}';
const KNOWN_FILE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonl', 'md', 'mdx', 'txt',
  'py', 'rs', 'go', 'java', 'kt', 'kts', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs',
  'rb', 'php', 'sh', 'zsh', 'bash', 'yml', 'yaml', 'toml', 'lock', 'html',
  'css', 'scss', 'sql', 'xml', 'svg', 'csv', 'env', 'ini', 'cfg', 'conf',
  'gradle', 'swift', 'scala', 'ex', 'exs', 'lua', 'pl', 'ps1', 'bat', 'vue', 'svelte',
]);
const KNOWN_BARE_FILES = new Set([
  'dockerfile', 'containerfile', 'makefile', 'gnumakefile', 'justfile', 'procfile',
  'gemfile', 'rakefile', 'vagrantfile', 'brewfile', 'license', 'readme', 'changelog',
]);
const PATH_RE = new RegExp(
  `(?:^|[\\s\`'"(])((?:\\.{1,2}\\/|\\/)?(?:[\\w.-]+\\/)*[\\w.-]+(?:\\.${FILE_EXT})?)(?=$|[\\s\`'"),:;])`,
  'g',
);
const BACKTICK_PATH_RE = /`([^`\n]{1,180})`/g;

function cleanPathCandidate(raw: string): string | null {
  let path = raw.trim().replace(/^[("'`]+|[)"'`,.;:]+$/g, '');
  if (!path || path.length > 180) return null;
  if (path.startsWith('./')) path = path.slice(2);
  if (!path || path === '.' || path === '..') return null;
  if (/^@\d+@$/.test(path)) return null;
  if (/^(?:https?|file):\/\//i.test(path) || path.includes('://')) return null;
  if (/^[.\d]+$/.test(path)) return null;
  if (path.includes('*') || path.includes('?') || path.includes('<') || path.includes('>')) return null;
  const hasSlash = path.includes('/');
  const extMatch = new RegExp(`\\.(${FILE_EXT})$`).exec(path);
  if (!hasSlash) {
    if (KNOWN_BARE_FILES.has(path.toLowerCase())) return path;
    if (!extMatch || !KNOWN_FILE_EXTS.has(extMatch[1].toLowerCase())) return null;
  }
  if (path.startsWith('/') && path.split('/').filter(Boolean).length < 2) return null;
  return path;
}

function scanTextPaths(text: string, add: (path: string) => void): void {
  if (!text) return;
  const max = Math.min(text.length, 80_000);
  const slice = text.slice(0, max);
  // Explicit diff headers are the most reliable source.
  for (const m of slice.matchAll(/^(?:\*\*\* (?:Add|Update|Delete) File: |\+\+\+ [ab]\/|--- [ab]\/)(.+)$/gm)) {
    const p = cleanPathCandidate(m[1]);
    if (p) add(p);
  }
  for (const m of slice.matchAll(BACKTICK_PATH_RE)) {
    const raw = m[1].trim();
    if (!/[\w.-]/.test(raw) || /\s/.test(raw)) continue;
    const p = cleanPathCandidate(raw);
    if (p) add(p);
  }
  for (const m of slice.matchAll(PATH_RE)) {
    const raw = m[1];
    if (!raw || raw.includes('://')) continue;
    const p = cleanPathCandidate(raw);
    if (!p) continue;
    // Bare words with a dot are only paths when the suffix is a plausible
    // file extension and the stem is not just a version-like token.
    if (!p.includes('/') && /^\d/.test(p)) continue;
    add(p);
  }
}

function collectArgPaths(value: unknown, add: (path: string) => void, depth = 0): void {
  if (depth > 4 || value == null) return;
  if (typeof value === 'string') {
    // A patch or diff passed as a tool argument names its target files in the
    // headers even when no dedicated path field exists.
    if (/^(?:\*\*\* (?:Add|Update|Delete) File: |\+\+\+ [ab]\/|--- [ab]\/)/m.test(value)) {
      scanTextPaths(value, add);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectArgPaths(item, add, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/^(?:path|filePath|file_path|file|from|to|target|destination|source|oldPath|newPath)$/i.test(key)
      && typeof item === 'string') {
      const p = cleanPathCandidate(item);
      if (p) add(p);
      continue;
    }
    if (/^(?:patch|diff|content|text|oldString|newString)$/i.test(key) && typeof item === 'string') {
      if (/^(?:oldString|newString)$/i.test(key)) continue;
      scanTextPaths(item, add);
      continue;
    }
    collectArgPaths(item, add, depth + 1);
  }
}

function collectToolPaths(message: CompactionMessage, add: (path: string) => void): void {
  if (!Array.isArray(message.tool_calls)) return;
  for (const rawCall of message.tool_calls) {
    const call = rawCall as Record<string, unknown>;
    const fn = (call?.function && typeof call.function === 'object'
      ? call.function as Record<string, unknown>
      : call) || {};
    let args: unknown = fn.arguments ?? fn.args ?? call?.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        collectArgPaths(args, add);
        args = null;
      }
    }
    if (args) collectArgPaths(args, add);
  }
}

function fileKey(item: string): string {
  const tick = /^`([^`]+)`/.exec(item.trim());
  if (tick) return tick[1].trim();
  const colon = item.indexOf(':');
  return (colon > 0 ? item.slice(0, colon) : item).trim();
}

function extractRequirements(userTurns: readonly string[]): string[] {
  const out: string[] = [];
  const requestRe = /\b(?:must|should(?:\s+not)?|never|only|do\s+not|don't|ensure|preserve|keep|avoid|required?|cannot|can't)\b|(?:必须|不要|不能|保留|确保|只)/i;
  for (const turn of userTurns.slice(-24)) {
    if (out.length >= 8) break;
    const bounded = turn.slice(0, 12_000);
    const parts = bounded.split(/\r?\n|(?<=[.!?。！？])\s+/u);
    for (const part of parts) {
      const line = oneLine(part);
      if (!line || line.length < 8 || !requestRe.test(line)) continue;
      addUnique(out, line, 8);
      if (out.length >= 8) break;
    }
  }
  return out;
}

function formatBullets(items: readonly string[]): string[] {
  return items.length ? items.map((item) => `- ${item}`) : ['- (none)'];
}

function buildSummary(fields: SummaryFields): string {
  const out = [
    '## Objective',
    ...formatBullets(fields.objective.slice(0, 1)),
    '',
    '## Requirements',
    ...formatBullets(fields.requirements.slice(0, 8)),
    '',
    '## Decisions',
    ...formatBullets(fields.decisions.slice(0, 6)),
    '',
    '## Work State',
    '### Completed',
    ...formatBullets(fields.completed.slice(0, 5)),
    '### Active',
    ...formatBullets(fields.active.slice(0, 3)),
    '### Blocked',
    ...formatBullets(fields.blocked.slice(0, 4)),
    '',
    '## Next Move',
    ...(fields.nextMove.length
      ? fields.nextMove.slice(0, 5).map((item, idx) => `${idx + 1}. ${item}`)
      : ['1. (none)']),
    '',
    '## Relevant Files',
    ...formatBullets(fields.files.slice(0, 15)),
    '',
    '## Important Context',
    ...formatBullets(fields.context.slice(0, 8)),
  ];
  return out.join('\n');
}

/**
 * Build a template-conforming deterministic summary from the wire messages
 * opencode sent with the compaction prompt. System prompts and compaction
 * prompts themselves are excluded; an existing checkpoint's sections are
 * carried forward when this is an update request.
 */
export function buildCompactionSummary(
  messages: readonly CompactionMessage[] = [],
  _kind: CompactionPromptKind = 'summary',
): string {
  const fields = priorCheckpoint(messages) || emptyFields();
  const userTurns: string[] = [];
  const assistantTurns: string[] = [];
  const toolPaths: string[] = [];
  const textPaths: string[] = [];
  const addToolPath = (path: string) => {
    if (!toolPaths.includes(path) && toolPaths.length < 30) toolPaths.push(path);
  };
  const addTextPath = (path: string) => {
    if (!textPaths.includes(path) && textPaths.length < 40) textPaths.push(path);
  };

  // Classify every message once. The loop below asks about the current message
  // and, for assistant turns, about the *next* one; doing that inline ran the
  // whole template-marker battery over the same text twice.
  const kinds: Array<CompactionPromptKind | null> = messages.map((m) => compactionPromptKind(messageText(m)));
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const role = String(message?.role || '');
    if (!role || role === 'system' || role === 'tool') continue;
    const raw = messageText(message);
    if (role === 'user' && raw.includes('<conversation-checkpoint>')) continue;
    if (kinds[i]) continue;
    // The nudge follows a reply that ignored the template; that failed reply
    // is conversation noise, not part of the work being summarized.
    if (role === 'assistant') {
      const next = messages[i + 1];
      if (next && String(next?.role || '') === 'user' && kinds[i + 1] === 'nudge') continue;
    }
    const text = stripHarnessRef(raw).trim();
    if (role === 'user') {
      if (text) {
        userTurns.push(text);
        scanTextPaths(text, addTextPath);
      }
    } else if (role === 'assistant') {
      if (text) {
        assistantTurns.push(text);
        scanTextPaths(text, addTextPath);
      }
      collectToolPaths(message, addToolPath);
    }
  }

  const substantiveUsers = userTurns.filter((text) => !isTrivialTurn(text));

  if (!fields.objective.length) {
    const first = substantiveUsers[0] || userTurns.find((text) => !compactionPromptKind(text));
    if (first) fields.objective.push(clip(first, 260));
  }
  for (const requirement of extractRequirements(userTurns)) {
    addUnique(fields.requirements, requirement, 8);
  }
  if (substantiveUsers.length) {
    const latest = substantiveUsers[substantiveUsers.length - 1];
    addUnique(fields.active, clip(latest, 240), 3);
    addUnique(fields.nextMove, `Continue with: ${clip(latest, 220)}`, 5);
  }
  if (!fields.context.length && assistantTurns.length) {
    for (let i = assistantTurns.length - 1; i >= 0 && fields.context.length < 2; i -= 1) {
      if (isTrivialTurn(assistantTurns[i])) continue;
      addUnique(fields.context, `Last assistant response: ${clip(assistantTurns[i], 240)}`, 8);
    }
  }

  // Preserve any existing file reasons, then append newly referenced paths.
  const seenFiles = new Set<string>();
  const mergedFiles: string[] = [];
  for (const item of fields.files) {
    const key = fileKey(item).toLowerCase();
    if (!key || seenFiles.has(key)) continue;
    seenFiles.add(key);
    mergedFiles.push(item);
    if (mergedFiles.length >= 15) break;
  }
  for (const path of [...toolPaths, ...textPaths]) {
    const key = path.toLowerCase();
    if (!key || seenFiles.has(key)) continue;
    seenFiles.add(key);
    mergedFiles.push(`\`${path}\`: referenced in the conversation`);
    if (mergedFiles.length >= 15) break;
  }
  fields.files = mergedFiles;

  // Keep only canonical headings in the carried-forward fields; buildSummary
  // emits the complete template regardless of the input shape.
  return buildSummary(fields);
}
