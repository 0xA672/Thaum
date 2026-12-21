// Harness compaction requests (opencode v2 sends the conversation followed by
// a user prompt that demands a structured summary template). This service has
// no generative model, so it answers with a deterministic summary assembled
// from the conversation messages in the request and always emits the exact
// headings the harness validates.
import { stripHarnessRef } from './normalize.js';
import { configuredLocale, isChineseProse, proseOnly, type ReplyLocale } from './i18n.js';
import type { Opts } from './types.js';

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
    // Diff header paths ("--- a/x" / "+++ b/x") are handled by the explicit
    // header pass above; skip the prefixed duplicate in the generic scan.
    const matchIndex = m.index ?? 0;
    const lineStart = slice.lastIndexOf('\n', matchIndex - 1) + 1;
    const prefix = slice.slice(lineStart, matchIndex).trim();
    if (/^(?:---|\+\+\+)$/.test(prefix)) continue;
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

function formatBullets(items: readonly string[], none = '(none)'): string[] {
  return items.length ? items.map((item) => `- ${item}`) : [`- ${none}`];
}

type ToolAction = 'edit' | 'delete' | 'move' | 'read' | 'search' | 'command' | 'other';

interface ToolCallInfo {
  id: string;
  name: string;
  args: Record<string, unknown> | null;
  rawArgs: string;
  paths: string[];
  command: string;
}

function locate(zh: boolean, en: string, cn: string): string {
  return zh ? cn : en;
}

function toolActionOf(name: string): ToolAction {
  const n = name.toLowerCase();
  if (/\b(?:delete|remove|unlink)\b/.test(n)) return 'delete';
  if (/\b(?:move|rename)\b/.test(n)) return 'move';
  if (/\b(?:edit|patch|replace|write|create|add|update|apply)\b/.test(n)) return 'edit';
  if (/\b(?:read|view|cat|open)\b/.test(n)) return 'read';
  if (/\b(?:grep|glob|search|find|list|ls)\b/.test(n)) return 'search';
  if (/\b(?:bash|shell|exec|run|command|terminal)\b/.test(n)) return 'command';
  return 'other';
}

function toolCallsOf(message: CompactionMessage): ToolCallInfo[] {
  if (!Array.isArray(message.tool_calls)) return [];
  const out: ToolCallInfo[] = [];
  for (const rawCall of message.tool_calls) {
    const call = rawCall as Record<string, unknown>;
    const fn = (call?.function && typeof call.function === 'object'
      ? call.function as Record<string, unknown>
      : call) || {};
    const name = String(fn.name ?? call?.name ?? 'tool');
    const rawArgsValue: unknown = fn.arguments ?? fn.args ?? call?.arguments;
    let args: Record<string, unknown> | null = null;
    let rawArgs = '';
    if (typeof rawArgsValue === 'string') {
      rawArgs = rawArgsValue;
      try {
        const parsed = JSON.parse(rawArgsValue);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch { /* raw text is still scanned for paths */ }
    } else if (rawArgsValue && typeof rawArgsValue === 'object' && !Array.isArray(rawArgsValue)) {
      args = rawArgsValue as Record<string, unknown>;
      rawArgs = JSON.stringify(rawArgsValue);
    }
    const paths: string[] = [];
    const addPath = (path: string): void => {
      if (!path || paths.includes(path) || paths.length >= 20) return;
      paths.push(path);
    };
    if (args) collectArgPaths(args, addPath);
    else if (rawArgs) scanTextPaths(rawArgs, addPath);
    const commandRaw = args?.command ?? args?.cmd ?? args?.script ?? args?.commandLine ?? args?.command_line;
    const command = typeof commandRaw === 'string' ? commandRaw : '';
    if (command) scanTextPaths(command, addPath);
    out.push({
      id: String(call?.id ?? fn?.id ?? ''),
      name, args, rawArgs, paths, command,
    });
  }
  return out;
}

function resultFailureText(result: string): string | null {
  const text = oneLine(result);
  if (!text) return null;
  if (/\b(?:0\s+errors?|no\s+errors?|without\s+errors?|errors?:\s*0|failed:\s*0)\b/i.test(text)) return null;
  if (/\b(?:error|failed|failure|refused|rejected|not found|permission denied|ambiguous|stale|cannot|unable|denied|exception|traceback)\b|(?:失败|错误|拒绝|找不到|权限不足|不能|异常)/i.test(text)) {
    return clip(text, 180);
  }
  return null;
}

const DECISION_RE = /\b(?:decided|decision|chose|chosen|will\s+use|we'?ll\s+use|i'?ll\s+use|going\s+to\s+use|plan\s+to|adopt(?:ed)?|reuse(?:d)?|switch(?:ed)?\s+to|prefer(?:red)?|keep(?:ing)?\s+the|preserve\s+the|avoid|instead\s+of)\b|(?:决定|选择|采用|保留|使用现有|改为|切换到|优先使用|避免使用)/i;

function extractDecisions(texts: readonly string[], zh: boolean): string[] {
  const out: string[] = [];
  for (const raw of texts.slice(-24)) {
    const prose = proseOnly(raw);
    if (!prose) continue;
    const parts = prose.slice(0, 12_000).split(/\r?\n|(?<=[.!?。！？])\s+/u);
    for (const part of parts) {
      const line = oneLine(part);
      if (!line || line.length < 8 || line.length > 320 || isTrivialTurn(line)) continue;
      if (!DECISION_RE.test(line)) continue;
      addUnique(out, line, 8);
      if (out.length >= 8) return out;
    }
  }
  return out;
}

function isTestCommand(command: string): boolean {
  return /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bpytest\b|\bcargo\s+test\b|\bgo\s+test\b|\bvitest\b|\bjest\b|\bnode\s+--test\b/i.test(command);
}

function fileDescription(actions: Set<string>, zh: boolean): string {
  const order = ['created', 'edited', 'deleted', 'moved', 'read', 'searched', 'referenced', 'used'];
  const words: string[] = [];
  for (const key of order) {
    if (!actions.has(key)) continue;
    if (zh) {
      const zhWord: Record<string, string> = {
        created: '已创建', edited: '已编辑', deleted: '已删除', moved: '已移动',
        read: '已读取', searched: '已搜索', referenced: '对话中引用', used: '工具中使用',
      };
      words.push(zhWord[key] || key);
    } else {
      words.push(key === 'referenced' ? 'referenced in the conversation' : key);
    }
  }
  return words.join('; ');
}

function addFileAction(map: Map<string, Set<string>>, path: string, action: string): void {
  if (!path) return;
  let set = map.get(path);
  if (!set) { set = new Set<string>(); map.set(path, set); }
  set.add(action);
}

function buildSummary(fields: SummaryFields, locale: ReplyLocale = 'en'): string {
  const zh = locale === 'zhcn';
  const none = locate(zh, '(none)', '（无）');
  const out = [
    '## Objective',
    ...formatBullets(fields.objective.slice(0, 1), none),
    '',
    '## Requirements',
    ...formatBullets(fields.requirements.slice(0, 8), none),
    '',
    '## Decisions',
    ...formatBullets(fields.decisions.slice(0, 6), none),
    '',
    '## Work State',
    '### Completed',
    ...formatBullets(fields.completed.slice(0, 6), none),
    '### Active',
    ...formatBullets(fields.active.slice(0, 4), none),
    '### Blocked',
    ...formatBullets(fields.blocked.slice(0, 4), none),
    '',
    '## Next Move',
    ...(fields.nextMove.length
      ? fields.nextMove.slice(0, 5).map((item, idx) => `${idx + 1}. ${item}`)
      : [`1. ${none}`]),
    '',
    '## Relevant Files',
    ...formatBullets(fields.files.slice(0, 15), none),
    '',
    '## Important Context',
    ...formatBullets(fields.context.slice(0, 10), none),
  ];
  return out.join('\n');
}

/**
 * Build a template-conforming deterministic summary from the wire messages
 * opencode sent with the compaction prompt. The output is knowledge-oriented:
 * requirements, decisions, completed/failed tool work, file actions, test
 * results and blockers are extracted as concise facts rather than raw prose.
 * System prompts and compaction prompts themselves are excluded; an existing
 * checkpoint's sections are carried forward when this is an update request.
 */
export function buildCompactionSummary(
  messages: readonly CompactionMessage[] = [],
  _kind: CompactionPromptKind = 'summary',
  opts: Opts = {},
): string {
  const fields = priorCheckpoint(messages) || emptyFields();
  const userTurns: string[] = [];
  const userProse: string[] = [];
  const assistantTurns: string[] = [];
  const assistantProse: string[] = [];
  const toolPaths: string[] = [];
  const textPaths: string[] = [];
  const addToolPath = (path: string) => {
    if (!toolPaths.includes(path) && toolPaths.length < 30) toolPaths.push(path);
  };
  const addTextPath = (path: string) => {
    if (!textPaths.includes(path) && textPaths.length < 40) textPaths.push(path);
  };
  const fileActions = new Map<string, Set<string>>();
  const toolUsage = new Map<string, number>();
  const testCommands = new Map<string, string>();
  const completedFromTools: string[] = [];
  const blockedFromTools: string[] = [];
  const pendingFromTools: string[] = [];

  const toolResults = new Map<string, string>();
  for (const message of messages) {
    if (String(message?.role || '') !== 'tool') continue;
    const id = String((message as any).tool_call_id ?? (message as any).id ?? '');
    if (id) toolResults.set(id, messageText(message));
  }

  // Classify every message once. The loop below asks about the current message
  // and, for assistant turns, about the *next* one; doing that inline ran the
  // whole template-marker battery over the same text twice.
  const kinds: Array<CompactionPromptKind | null> = messages.map((m) => compactionPromptKind(messageText(m)));
  const preUserProse: string[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (String(message?.role || '') !== 'user' || kinds[i]) continue;
    const raw = messageText(message);
    if (raw.includes('<conversation-checkpoint>')) continue;
    const text = stripHarnessRef(raw).trim();
    if (!text) continue;
    const prose = proseOnly(text);
    if (prose) preUserProse.push(prose);
  }
  const configured = configuredLocale(opts);
  const userChinese = preUserProse.some((text) => isChineseProse(text));
  const locale: ReplyLocale = configured === 'zhcn' || userChinese ? 'zhcn' : 'en';
  const zh = locale === 'zhcn';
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
        const prose = proseOnly(text);
        if (prose) userProse.push(prose);
      }
    } else if (role === 'assistant') {
      if (text) {
        assistantTurns.push(text);
        scanTextPaths(text, addTextPath);
        const prose = proseOnly(text);
        if (prose) assistantProse.push(prose);
      }
      for (const call of toolCallsOf(message)) {
        toolUsage.set(call.name, (toolUsage.get(call.name) || 0) + 1);
        const action = toolActionOf(call.name);
        const fileActionKey: Record<ToolAction, string | null> = {
          edit: 'edited', delete: 'deleted', move: 'moved', read: 'read',
          search: 'searched', command: null, other: null,
        };
        const actionKey = fileActionKey[action];
        for (const path of call.paths) addToolPath(path);
        const result = toolResults.get(call.id) ?? '';
        const failure = resultFailureText(result);
        const ok = result ? !failure : null;
        const label = call.paths.length
          ? call.paths.map((p) => `\`${p}\``).join(', ')
          : (call.command ? `\`${clip(call.command, 100)}\`` : '');
        if (failure) {
          for (const path of call.paths) addFileAction(fileActions, path, 'referenced');
          addUnique(blockedFromTools, zh
            ? `工具 \`${call.name}\`${label ? ` 在 ${label} ` : ''}失败：${failure}`
            : `Tool \`${call.name}\` failed${label ? ` on ${label}` : ''}: ${failure}`, 4);
          continue;
        }
        if (call.command && isTestCommand(call.command)) {
          testCommands.set(call.command, result ? clip(result, 180) : '');
        }
        if (ok === null) {
          for (const path of call.paths) addFileAction(fileActions, path, 'referenced');
          addUnique(pendingFromTools, `${call.name}${label ? ` ${label}` : ''}`, 3);
          continue;
        }
        for (const path of call.paths) {
          addFileAction(fileActions, path, actionKey ?? 'referenced');
        }
        if (action === 'edit') {
          if (call.paths.length) {
            for (const path of call.paths) {
              addUnique(completedFromTools, zh
                ? `已编辑 \`${path}\`（${call.name}）`
                : `Edited \`${path}\` via ${call.name}`, 6);
            }
          } else {
            addUnique(completedFromTools, zh ? `已运行 ${call.name}` : `Ran ${call.name}`, 6);
          }
        } else if (action === 'delete') {
          for (const path of call.paths) {
            addUnique(completedFromTools, zh ? `已删除 \`${path}\`` : `Deleted \`${path}\``, 6);
          }
        } else if (action === 'move') {
          for (const path of call.paths) {
            addUnique(completedFromTools, zh ? `已移动/重命名 \`${path}\`` : `Moved/renamed \`${path}\``, 6);
          }
        } else if (action === 'command') {
          const cmd = clip(call.command || call.name, 120);
          addUnique(completedFromTools, zh ? `已运行 \`${cmd}\`` : `Ran \`${cmd}\``, 6);
        }
      }
    }
  }

  const continueLabel = locate(zh, 'Continue with', '继续处理');
  const blockerLabel = locate(zh, 'Resolve blocker', '先解决阻塞');
  const pendingLabel = locate(zh, 'Pending tool call', '待完成的工具调用');
  const verifyLabel = locate(zh, 'Verify changes in', '验证以下文件的改动');
  const referenceText = locate(zh, 'referenced in the conversation', '对话中引用');
  const assistantContextLabel = locate(zh, 'Last assistant response', '上一条助手回复');
  const toolsLabel = locate(zh, 'Tools used', '使用过的工具');
  const testCommandLabel = locate(zh, 'Test command', '测试命令');
  const testResultLabel = locate(zh, 'Test result', '测试结果');

  const substantiveUsers = userProse.filter((text) => !isTrivialTurn(text));

  if (!fields.objective.length) {
    const first = substantiveUsers[0] || userProse[0];
    if (first) addUnique(fields.objective, clip(first, 260), 1);
  }
  for (const requirement of extractRequirements(userProse)) {
    addUnique(fields.requirements, requirement, 8);
  }
  const addDecision = (line: string): void => {
    const normalized = line.trim().toLowerCase();
    if (!normalized) return;
    if (fields.requirements.some((r) => r.toLowerCase() === normalized)) return;
    if (/^(?:keep|preserve|avoid|never|only|do not|don't|must|should)\b/i.test(line)) return;
    if (/^(?:保留|确保|不要|不能|必须|只)/.test(line)) return;
    addUnique(fields.decisions, line, 8);
  };
  for (const decision of extractDecisions([...userProse, ...assistantProse], zh)) {
    addDecision(decision);
  }

  if (substantiveUsers.length) {
    const latest = substantiveUsers[substantiveUsers.length - 1]!;
    addUnique(fields.active, clip(latest, 240), 4);
  }
  for (const pending of pendingFromTools) {
    addUnique(fields.active, `${pendingLabel}: ${pending}`, 4);
  }

  for (const item of completedFromTools) addUnique(fields.completed, item, 6);
  for (let i = assistantProse.length - 1; i >= 0; i -= 1) {
    const prose = assistantProse[i]!;
    if (isTrivialTurn(prose)) continue;
    if (/\b(?:applied|updated|created|deleted|renamed|fixed|implemented|added|removed|changed|wrote|resolved)\b/i.test(prose)) {
      addUnique(fields.completed, clip(prose, 240), 6);
    }
    if (/\b(?:cannot|can't|failed|blocked|unable|error|refused|rejected)\b/i.test(prose)
      && !/\b(?:no errors?|0 errors?|without errors?)\b/i.test(prose)) {
      addUnique(fields.blocked, clip(prose, 240), 4);
    }
    if (DECISION_RE.test(prose)) addDecision(clip(prose, 240));
  }
  for (const blocked of blockedFromTools) addUnique(fields.blocked, blocked, 4);

  const latestTask = substantiveUsers[substantiveUsers.length - 1];
  if (fields.blocked.length && fields.blocked[0] !== '(none)' && !/^\(none\)$/i.test(fields.blocked[0]!)) {
    addUnique(fields.nextMove, `${blockerLabel}: ${clip(fields.blocked[0]!, 220)}`, 5);
  }
  if (latestTask) {
    addUnique(fields.nextMove, `${continueLabel}: ${clip(latestTask, 220)}`, 5);
  } else if (fields.completed.length) {
    const files = [...fileActions.keys()].slice(0, 3);
    if (files.length) addUnique(fields.nextMove, `${verifyLabel} ${files.map((p) => `\`${p}\``).join(', ')}`, 5);
  }

  // Knowledge-focused context facts: tool usage, test commands/results, last
  // assistant summary — all grounded in the conversation, never invented.
  if (toolUsage.size) {
    const usage = [...toolUsage].map(([name, n]) => `${name} ×${n}`).join(', ');
    addUnique(fields.context, `${toolsLabel}: ${usage}`, 10);
  }
  for (const [command, result] of testCommands) {
    const cmd = clip(command, 140);
    addUnique(fields.context, `${testCommandLabel}: \`${cmd}\``, 10);
    if (result) addUnique(fields.context, `${testResultLabel} (${cmd}): ${result}`, 10);
  }
  if (fields.context.length < 6 && assistantTurns.length) {
    for (let i = assistantTurns.length - 1; i >= 0 && fields.context.length < 8; i -= 1) {
      const prose = assistantProse[i] || '';
      if (!prose || isTrivialTurn(prose)) continue;
      addUnique(fields.context, `${assistantContextLabel}: ${clip(prose, 240)}`, 10);
    }
  }

  // Preserve prior file reasons, then merge newly observed file actions and
  // paths referenced only in text.
  const seenFiles = new Set<string>();
  const mergedFiles: string[] = [];
  for (const item of fields.files) {
    const key = fileKey(item).toLowerCase();
    if (!key || seenFiles.has(key)) continue;
    seenFiles.add(key);
    mergedFiles.push(item);
    if (mergedFiles.length >= 15) break;
  }
  const observedPaths = [...new Set([...fileActions.keys(), ...toolPaths, ...textPaths])];
  for (const path of observedPaths) {
    const key = path.toLowerCase();
    if (!key || seenFiles.has(key)) continue;
    seenFiles.add(key);
    const actions = fileActions.get(path);
    const description = actions && actions.size ? fileDescription(actions, zh) : referenceText;
    mergedFiles.push(`\`${path}\`: ${description}`);
    if (mergedFiles.length >= 15) break;
  }
  fields.files = mergedFiles;

  // Keep only canonical headings in the carried-forward fields; buildSummary
  // emits the complete template regardless of the input shape.
  return buildSummary(fields, locale);
}
