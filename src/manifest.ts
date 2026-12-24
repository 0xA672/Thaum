// Project-manifest questions are lookup, not inference. Manifests are literal
// files in the target root; these helpers detect questions about the project's
// stack/setup and echo the configured values without inventing frameworks,
// versions or commands.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { stripHarnessRef } from './normalize.js';
import type { Opts } from './types.js';

export type ManifestQuestionKind = 'stack' | 'package' | 'tsconfig' | 'dependencies' | 'scripts' | 'description' | 'all';
type ManifestKind = 'json' | 'jsonc' | 'toml' | 'text';

interface ManifestFile {
  name: string;
  kind: ManifestKind;
  /** Questions that should read this file. */
  focuses: readonly ManifestQuestionKind[];
}

/** Files read for manifest questions, in display order. */
const MANIFESTS: readonly ManifestFile[] = [
  { name: 'package.json', kind: 'json', focuses: ['stack', 'package', 'dependencies', 'scripts', 'all'] },
  { name: 'tsconfig.json', kind: 'jsonc', focuses: ['stack', 'tsconfig', 'all'] },
  { name: 'Cargo.toml', kind: 'toml', focuses: ['stack', 'dependencies', 'all'] },
  { name: 'rust-toolchain.toml', kind: 'toml', focuses: ['stack', 'all'] },
  { name: 'pyproject.toml', kind: 'toml', focuses: ['stack', 'dependencies', 'scripts', 'all'] },
  { name: 'requirements.txt', kind: 'text', focuses: ['stack', 'dependencies', 'all'] },
  { name: 'go.mod', kind: 'text', focuses: ['stack', 'dependencies', 'all'] },
  { name: 'lean-toolchain', kind: 'text', focuses: ['stack', 'all'] },
  { name: 'lakefile.toml', kind: 'toml', focuses: ['stack', 'dependencies', 'all'] },
  { name: 'CMakeLists.txt', kind: 'text', focuses: ['stack', 'all'] },
  { name: 'meson.build', kind: 'text', focuses: ['stack', 'all'] },
  { name: 'vcpkg.json', kind: 'json', focuses: ['stack', 'dependencies', 'all'] },
];

const QUESTION_START = /^(?:what(?:['’]s|\s+(?:is|are|does|do))?|which|how|show|list|tell|describe|explain|summari[sz]e|give|display|report|can\s+you|could\s+you|do\s+you|does)\b/i;
const SHORT_TOPIC = /^(?:tech(?:nology)?\s+stack|project\s+stack|stack|manifests?|project\s+manifests?|package\.json|tsconfig(?:\.json)?|dependencies|devdependencies|scripts)$/i;
const STACK_TRACE = /\bstack\s*trace\b/i;

const STACK_PACKAGE_FIELDS = [
  'name', 'version', 'description', 'type', 'packageManager', 'engines',
  'scripts', 'dependencies', 'devDependencies', 'peerDependencies',
  'optionalDependencies', 'workspaces',
];
const DEPENDENCY_FIELDS = [
  'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies',
];
const STACK_TSCONFIG_FIELDS = ['extends', 'compilerOptions', 'include', 'exclude', 'references', 'files'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recognise questions that project manifests can answer literally. Returns
 * null for general reasoning questions so they keep the existing reply.
 */
export function manifestQuestionKind(input: unknown): ManifestQuestionKind | null {
  const text = stripHarnessRef(String(input ?? '')).trim();
  if (!text) return null;
  const clean = text.replace(/\s+/g, ' ');
  const questionCue = QUESTION_START.test(clean)
    || /[?？]\s*$/.test(clean)
    || SHORT_TOPIC.test(clean)
    || /(?:什么|怎么|如何|哪个|哪些|吗|呢)[的]?\s*[?？。.!！]?\s*$/u.test(clean)
    || /(?:做什么|干什么|干嘛|介绍(?:一下)?)/u.test(clean);
  if (!questionCue) return null;

  const projectContext = /\b(?:this|the|your|our)\s+(?:project|repo(?:sitory)?|codebase|app|package)\b|\b(?:package\.json|npm|node)\b/i.test(clean);
  const mentionsPackage = /\bpackage\.json\b/i.test(clean);
  const mentionsTsconfig = /\btsconfig(?:[\w.-]*)\b/i.test(clean)
    || /\b(?:typescript|ts)\s+(?:config(?:uration)?|settings?|compiler\s+options?)\b/i.test(clean)
    || /\bcompiler\s*options?\b/i.test(clean);
  const mentionsManifest = /\bproject\s+manifests?\b|\bmanifests?\b/i.test(clean);
  const mentionsDescription = /\bwhat\s+(?:does|do)\s+(?:the\s+|this\s+|your\s+|our\s+)?(?:project|repo(?:sitory)?|codebase|app|package)\s+do(?:es)?\b/i.test(clean)
    || /\bwhat(?:['’]s|\s+is)\s+(?:the\s+|this\s+|your\s+|our\s+)?(?:project|repo(?:sitory)?|codebase|app|package)\s+(?:about|for)\b/i.test(clean)
    || /\b(?:describe|introduce)\s+(?:the\s+|this\s+|your\s+|our\s+)?(?:project|repo(?:sitory)?|codebase|app|package)\b/i.test(clean)
    || /(?:这个)?项目(?:是)?(?:做什么|干什么|干嘛)|项目介绍|介绍一下(?:这个)?项目/u.test(clean);
  const mentionsDependencies = /\b(?:devdependencies|peer\s+dependencies|optional\s+dependencies|dev\s+dependencies)\b/i.test(clean)
    || (/\bdependencies\b/i.test(clean)
      && (projectContext || /^(?:what|which|list|show|tell|describe)\b.*\bdependencies\b/i.test(clean)))
    || (/\bpackages?(?!\.json)\b/i.test(clean)
      && /\b(?:what|which|list|show)\b/i.test(clean)
      && /\b(?:project|repo(?:sitory)?|app|package|node|npm|depend(?:s|encies)?|use|uses)\b/i.test(clean));
  const mentionsScripts = /\b(?:build|test|start)\s+command\b/i.test(clean)
    || (/\bscripts?\b/i.test(clean)
      && (projectContext
        || /^(?:what|which|list|show|tell|describe)\b.*\bscripts?\b/i.test(clean)
        || /\b(?:available|defined|configured|declared|npm)\b/i.test(clean)))
    || /\bnpm\s+run\b/i.test(clean)
    || /\bwhat\s+does\s+npm\s+(?:run\s+)?[a-z0-9:_-]+\s+(?:do|run)\b/i.test(clean)
    || /\bhow\s+(?:do\s+i|to|can\s+i)\s+(?:build|run\s+tests?|test|start)\s+(?:this|the)\s+(?:project|repo(?:sitory)?|app|package)\b/i.test(clean);

  const mentionsStack = !STACK_TRACE.test(clean) && (
    (/(?:技术栈|什么语言|用什么语言|什么框架|什么依赖|用的什么)/u.test(clean) && /项目/u.test(clean))
    || /\btech(?:nology)?\s+stack\b/i.test(clean)
    || /\bwhat(?:['’]s|\s+(?:is|are))?\s+(?:the\s+)?(?:project\s+)?stack\b/i.test(clean)
    || (/\bstack\b/i.test(clean) && /\b(?:this|the)\s+(?:project|repo(?:sitory)?|codebase|app|package)\b/i.test(clean))
    || (/\b(?:built|written|implemented|made)\s+with\b/i.test(clean)
      && /\b(?:project|repo(?:sitory)?|codebase|app|package|this)\b/i.test(clean))
    || (/\b(?:what|which)\s+(?:language|runtime|framework|toolchain|build\s+tools?|compiler|module\s+system)\b/i.test(clean)
      && /\b(?:this|the|your)\s+(?:project|repo(?:sitory)?|codebase|app|package)\b/i.test(clean))
    || (/\b(?:what|which)\s+(?:does|do)\s+(?:this|the)\s+(?:project|repo(?:sitory)?|codebase|app|package)\s+(?:use|depend\s+on|need|run\s+on)\b/i.test(clean))
    || /\b(?:engines?|node|runtime|typescript)\s+versions?\b/i.test(clean)
    || /\bpackage\s+manager\b/i.test(clean)
  );

  if (mentionsDescription) return 'description';
  if (mentionsPackage && mentionsTsconfig) return 'all';
  if (mentionsPackage) {
    if (mentionsDependencies) return 'dependencies';
    if (mentionsScripts) return 'scripts';
    return 'package';
  }
  if (mentionsTsconfig) return 'tsconfig';
  if (mentionsScripts) return 'scripts';
  if (mentionsDependencies) return 'dependencies';
  if (mentionsStack) return 'stack';
  if (mentionsManifest) return 'all';
  return null;
}

/* ------------------------ conversation project root ------------------------ */

// Common harness environment labels, anchored to line starts (or simple XML
// tags for Codex-style environment blocks). Only system/developer messages are
// ever inspected, so a path pasted into user/tool chatter cannot choose a root.
const ENV_DIR_PATTERNS: RegExp[] = [
  /(?:^|\n)[ \t]*(?:[-*]\s*)?(?:\*\*)?(?:Working directory|Current working directory|Current directory|Primary working directory|Project directory|Project root|Repository root|Repo root|Workspace directory)(?:\*\*)?[ \t]*:[ \t]*(?:\*\*)?[ \t]*([^\n]+)/i,
  /(?:^|\n)[ \t]*(?:[-*]\s*)?(?:\*\*)?Workspace root folder(?:\*\*)?[ \t]*:[ \t]*(?:\*\*)?[ \t]*([^\n]+)/i,
  /(?:^|\n)[ \t]*(?:[-*]\s*)?(?:\*\*)?(?:CWD|PWD)(?:\*\*)?[ \t]*[:=][ \t]*(?:\*\*)?[ \t]*([^\n]+)/i,
  /<cwd>\s*([^<\n]+?)\s*<\/cwd>/i,
  /<working[_-]?directory>\s*([^<\n]+?)\s*<\/working[_-]?directory>/i,
  /<workspace[_-]?root>\s*([^<\n]+?)\s*<\/workspace[_-]?root>/i,
  /(?:^|\n)[ \t]*(?:The\s+)?(?:user'?s\s+)?(?:current\s+)?working\s+directory\s+is[ \t]+([^\n]+)/i,
];

/** Expand a leading `~` the way a shell would; other paths pass through. */
export function expandHomePath(value: string): string {
  const raw = String(value ?? '').trim();
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2));
  return raw;
}

/**
 * A directory named by an environment block: absolute, existing and a
 * directory. `~` is expanded, quotes around the path are dropped, and a
 * Windows drive path is accepted only on Windows (it cannot be probed here).
 */
function usableDirectory(value: string): string | null {
  const raw = expandHomePath(value).replace(/^[`"']+|[`"']+$/g, '').trim();
  if (!raw) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    return process.platform === 'win32' ? directoryOf(raw) : null;
  }
  if (!isAbsolute(raw)) return null;
  return directoryOf(raw);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      const c = content as Record<string, unknown>;
      if (Array.isArray(c.content)) return contentText(c.content);
      return String(c.text ?? c.content ?? '');
    }
    return '';
  }
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const p = part as Record<string, unknown>;
      if (Array.isArray(p.content)) return contentText(p.content);
      return String(p.text ?? p.content ?? '');
    })
    .filter(Boolean)
    .join('\n');
}

function directoryOf(candidate: string): string | null {
  if (!candidate) return null;
  const abs = resolve(candidate);
  try {
    return statSync(abs).isDirectory() ? abs : null;
  } catch {
    return null;
  }
}

/**
 * The client's project directory as declared in the conversation's environment
 * block (`Working directory:` / `Workspace root folder:`). Only system /
 * developer messages are trusted, and the newest environment block wins: old
 * history (or a path pasted into a user log) must not hijack the current
 * project. `~` is expanded, paths with spaces stay whole, and a non-absolute
 * or non-existent path fails closed instead of falling back.
 */
function projectRootLookup(messages: readonly unknown[]): { declared: boolean; root: string | null } {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i] as Record<string, unknown> | null;
    const role = String(message?.role ?? '');
    if (role !== 'system' && role !== 'developer') continue;
    const text = contentText(message?.content);
    if (!text) continue;
    const candidates: string[] = [];
    for (const re of ENV_DIR_PATTERNS) {
      const m = re.exec(text);
      if (m?.[1]) candidates.push(m[1]);
    }
    if (!candidates.length) continue;
    // The latest environment block is authoritative. If none of its paths are
    // usable, fail closed rather than resurrect an older block from another project.
    for (const candidate of candidates) {
      const dir = usableDirectory(candidate);
      if (dir) return { declared: true, root: dir };
    }
    return { declared: true, root: null };
  }
  return { declared: false, root: null };
}

export function projectRootFromMessages(messages: readonly unknown[]): string | null {
  return projectRootLookup(messages).root;
}

/**
 * The project root for one request.
 *
 *   - server requests (`opts.requestRoot` is present, even when null): the
 *     per-request X-Symbolic-Root wins over the conversation; the static
 *     configured root is deliberately ignored.
 *   - direct library/CLI use: an explicit `opts.root` behaves like a
 *     per-request root; otherwise the conversation root is used.
 *
 * `{ root: null, scoped: true }` means the request names no project at all, so
 * callers fail closed instead of using the service's own cwd.
 */
export function requestProjectRoot(
  opts: Opts,
  messages: readonly unknown[],
): { root: string | null; scoped: boolean } {
  const lookup = projectRootLookup(messages);
  const conversation = lookup.root;
  const scoped = opts.requestRoot !== undefined;
  // Server requests carry the service's cwd as a fallback. A header-less
  // request with no environment block uses the directory `thaum serve` was
  // started from (or the configured root); an explicit header (even empty)
  // still scopes resolution and never falls back.
  const serverCwd = !scoped && typeof opts.serverRoot === 'string' && opts.serverRoot.trim()
    ? directoryOf(resolve(String(opts.serverRoot)))
    : null;
  const raw = scoped ? String(opts.requestRoot ?? '') : String(opts.root ?? '');
  if (!raw.trim()) {
    if (scoped) return { root: conversation, scoped };
    // A declared-but-unusable environment block fails closed; a missing block
    // may fall back to the server's default project directory.
    return { root: conversation ?? (lookup.declared ? null : serverCwd), scoped };
  }
  const expanded = expandHomePath(raw);
  const abs = isAbsolute(expanded)
    ? expanded
    : conversation ? resolve(conversation, expanded)
      : serverCwd ? resolve(serverCwd, expanded) : null;
  if (!abs) return { root: null, scoped };
  if (scoped) {
    // A header root must name a real directory; otherwise the conversation
    // (if any) stays authoritative.
    return { root: directoryOf(abs) || conversation, scoped };
  }
  // For a server request with no root header, a valid conversation environment
  // describes the client's project and wins over the configured/server default.
  if (serverCwd && lookup.declared) return { root: conversation, scoped };
  return { root: abs, scoped };
}

/* ------------------------------ manifest IO ------------------------------- */

interface ManifestLoad {
  status: 'ok' | 'missing' | 'error';
  text?: string;
  data?: Record<string, unknown>;
  error?: string;
}

function stripJsonComments(source: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        i += 1;
        out += source[i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i += 1;
      i -= 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(source.length - 1, i + 1);
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function stripTrailingCommas(source: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        i += 1;
        out += source[i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < source.length && /\s/.test(source[j]!)) j += 1;
      if (source[j] === '}' || source[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function parseManifest(raw: string, allowJsonc: boolean): unknown {
  const text = raw.replace(/^\uFEFF/, '');
  if (!allowJsonc) return JSON.parse(text);
  return JSON.parse(stripTrailingCommas(stripJsonComments(text)));
}

function loadManifest(root: string, file: ManifestFile): ManifestLoad {
  let raw: string;
  try {
    raw = readFileSync(join(root, file.name), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error', error: `cannot read (${code || 'error'})` };
  }
  if (file.kind === 'text' || file.kind === 'toml') return { status: 'ok', text: raw };
  try {
    const parsed = parseManifest(raw, file.kind === 'jsonc');
    if (!isRecord(parsed)) return { status: 'error', error: 'top-level value is not an object' };
    return { status: 'ok', data: parsed };
  } catch (err) {
    return { status: 'error', error: `invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** Nearest ancestor that holds at least one recognised manifest. */
function manifestBase(start: string, ancestors: boolean): string {
  const origin = resolve(start || process.cwd());
  if (!ancestors) return origin;
  let dir = origin;
  for (let depth = 0; depth < 32; depth += 1) {
    if (MANIFESTS.some((file) => existsSync(join(dir, file.name)))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return origin;
}

/* ------------------------------- formatting ------------------------------- */

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    if (!value || /[\u0000-\u001f]/.test(value) || /^\s|\s$/.test(value)) return JSON.stringify(value);
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return JSON.stringify(value) ?? String(value);
}

function appendEntries(lines: string[], value: Record<string, unknown>, indent: string, depth: number): void {
  for (const [key, item] of Object.entries(value)) {
    if (isRecord(item) && depth < 3) {
      if (!Object.keys(item).length) {
        lines.push(`${indent}${key}: {}`);
        continue;
      }
      lines.push(`${indent}${key}:`);
      appendEntries(lines, item, `${indent}  `, depth + 1);
    } else {
      lines.push(`${indent}${key}: ${formatValue(item)}`);
    }
  }
}

function selectedFields(data: Record<string, unknown>, allowed: readonly string[] | null): Record<string, unknown> | null {
  if (!allowed) return data;
  const entries = Object.entries(data).filter(([key]) => allowed.includes(key));
  return entries.length ? Object.fromEntries(entries) : null;
}

function jsonAllowedFields(name: string, focus: ManifestQuestionKind): readonly string[] | null {
  if (name === 'package.json') {
    if (focus === 'stack') return STACK_PACKAGE_FIELDS;
    if (focus === 'dependencies') return DEPENDENCY_FIELDS;
    if (focus === 'scripts') return ['scripts'];
    return null;
  }
  // tsconfig.json is only read for stack/tsconfig/all questions.
  if (name === 'tsconfig.json') return focus === 'stack' ? STACK_TSCONFIG_FIELDS : null;
  // Other JSON manifests (vcpkg.json, …) are read literally.
  return null;
}

function tomlSectionName(line: string): string | null {
  const m = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
  return m ? m[1]!.trim() : null;
}

const TOML_KEEP: Record<'stack' | 'dependencies' | 'scripts' | 'all', RegExp | null> = {
  stack: /^(?:package|workspace|project|build-system|toolchain)$|^tool\.(?:uv|poetry|pdm|hatch|setuptools|maturin|pixi)$/,
  dependencies: /(?:^|\.)(?:dev-|build-)?dependencies$|^project$|^dependency-groups$|^workspace\.dependencies$/,
  scripts: /(?:^|\.)scripts$/,
  all: null,
};

function tomlSections(raw: string, keep: RegExp | null): string[] {
  const out: string[] = [];
  let keeping = keep === null;
  for (const line of raw.split(/\r?\n/)) {
    const name = tomlSectionName(line);
    if (name !== null) {
      keeping = keep === null || keep.test(name);
      if (keeping) out.push(line.trimEnd());
      continue;
    }
    if (keeping) out.push(line.trimEnd());
  }
  return out;
}

function capLines(lines: readonly string[], max: number): string[] {
  if (lines.length <= max) return lines.slice();
  return [...lines.slice(0, max), '… (truncated)'];
}

function trimBlankTail(lines: string[]): string[] {
  const out = lines.slice();
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  return out;
}

function textLines(raw: string): string[] {
  return raw.split(/\r?\n/).map((line) => line.trimEnd());
}

function formatManifestFile(file: ManifestFile, load: ManifestLoad, focus: ManifestQuestionKind): string[] {
  if (load.status === 'error') return [`${file.name}: unreadable (${load.error})`];

  if (file.kind === 'text') {
    const rows = trimBlankTail(capLines(textLines(load.text!), focus === 'stack' ? 40 : 80));
    return rows.length ? [`${file.name}:`, ...rows] : [];
  }

  if (file.kind === 'toml') {
    const keep = focus === 'all' ? null : (TOML_KEEP[focus as 'stack' | 'dependencies' | 'scripts'] ?? null);
    let rows = trimBlankTail(capLines(tomlSections(load.text!, keep), 80));
    // A file whose sections do not match the filter still says something
    // useful on its first lines; never invent content beyond the file.
    if (!rows.length && focus === 'stack') rows = trimBlankTail(capLines(textLines(load.text!), 40));
    return rows.length ? [`${file.name}:`, ...rows] : [];
  }

  const fields = selectedFields(load.data!, jsonAllowedFields(file.name, focus));
  if (!fields) {
    const note = focus === 'dependencies'
      ? 'no dependency sections declared'
      : focus === 'scripts' ? 'no scripts declared' : 'no stack fields declared';
    return [`${file.name}:`, `  ${note}`];
  }
  const lines = [`${file.name}:`];
  appendEntries(lines, fields, '  ', 0);
  return lines;
}

/* ---------------------------- natural summary ---------------------------- */

// The engine has no generative model, but a question deserves an answer, not a
// file dump. These templates compose fixed sentences from values that were
// literally read from the manifests: the language is natural, and nothing is
// ever inferred beyond what a manifest declares.

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface TomlBlock {
  name: string;
  lines: string[];
}

function tomlBlocks(raw: string): TomlBlock[] {
  const out: TomlBlock[] = [];
  let current: TomlBlock | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const name = tomlSectionName(line);
    if (name !== null) {
      current = { name, lines: [] };
      out.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return out;
}

function tomlBlock(blocks: readonly TomlBlock[], name: string): TomlBlock | undefined {
  return blocks.find((block) => block.name === name);
}

function tomlEntry(block: TomlBlock | undefined, key: string): string | null {
  if (!block) return null;
  const re = new RegExp(`^\\s*${escapeRe(key)}\\s*=\\s*(.+?)\\s*$`);
  for (const line of block.lines) {
    const m = re.exec(line);
    if (m) return m[1]!.replace(/\s+#.*$/, '').trim();
  }
  return null;
}

function tomlString(block: TomlBlock | undefined, key: string): string | null {
  const value = tomlEntry(block, key);
  if (!value) return null;
  const m = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(value);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function tomlStrings(block: TomlBlock | undefined, key: string): string[] {
  if (!block) return [];
  const idx = block.lines.findIndex((line) => new RegExp(`^\\s*${escapeRe(key)}\\s*=`).test(line));
  if (idx < 0) return [];
  let text = block.lines[idx]!.slice(block.lines[idx]!.indexOf('=') + 1);
  for (let i = idx + 1; i < block.lines.length && !text.includes(']'); i += 1) text += `\n${block.lines[i]!}`;
  return [...text.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]!).filter(Boolean);
}

function quoteList(items: readonly string[], cap = 8): string {
  const shown = items.slice(0, cap);
  const rest = items.length - shown.length;
  return `${shown.join(', ')}${rest > 0 ? `, … (+${rest})` : ''}`;
}

function listSentence(label: string, items: readonly string[], cap = 8): string | null {
  if (!items.length) return null;
  return `${label}: ${quoteList(items, cap)}.`;
}

const asString = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const asRecord = (value: unknown): Record<string, unknown> | null => (isRecord(value) ? value : null);
const asNames = (value: unknown): string[] => (isRecord(value) ? Object.keys(value) : []);

function packageSentences(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  const name = asString(data.name);
  const version = asString(data.version);
  const type = asString(data.type);
  const node = asString(asRecord(data.engines)?.node);
  let head = 'Node.js project';
  if (name) head += ` "${name}"`;
  if (version) head += ` ${version}`;
  const details: string[] = [];
  if (type) details.push(type === 'module' ? 'ES module' : type === 'commonjs' ? 'CommonJS' : type);
  if (node) details.push(`Node ${node}`);
  if (details.length) head += ` (${details.join(', ')})`;
  out.push(`${head}.`);

  for (const [label, value, cap] of [
    ['Scripts', data.scripts, 8],
    ['Dependencies', data.dependencies, 6],
    ['Dev dependencies', data.devDependencies, 6],
    ['Peer dependencies', data.peerDependencies, 6],
    ['Optional dependencies', data.optionalDependencies, 6],
  ] as const) {
    const line = listSentence(label, asNames(value), cap);
    if (line) out.push(line);
  }
  return out;
}

function tsconfigSentences(data: Record<string, unknown>): string[] {
  const co = asRecord(data.compilerOptions) ?? {};
  const bits: string[] = [];
  const target = asString(co.target);
  if (target) bits.push(`target ${target}`);
  const module = asString(co.module);
  if (module) bits.push(`module ${module}`);
  const resolution = asString(co.moduleResolution);
  if (resolution) bits.push(`module resolution ${resolution}`);
  if (co.strict === true) bits.push('strict');
  else if (co.strict === false) bits.push('non-strict');
  return bits.length ? [`TypeScript config: ${bits.join(', ')}.`] : [];
}

function cargoSentences(raw: string): string[] {
  const blocks = tomlBlocks(raw);
  const pkg = tomlBlock(blocks, 'package');
  const workspace = tomlBlock(blocks, 'workspace');
  const out: string[] = [];
  if (pkg) {
    const name = tomlString(pkg, 'name');
    const version = tomlString(pkg, 'version');
    const edition = tomlString(pkg, 'edition');
    const rust = tomlString(pkg, 'rust-version');
    let head = 'Rust project';
    if (name) head += ` "${name}"`;
    if (version) head += ` ${version}`;
    const details: string[] = [];
    if (edition) details.push(`edition ${edition}`);
    if (rust) details.push(`Rust ${rust}+`);
    if (details.length) head += ` (${details.join(', ')})`;
    out.push(`${head}.`);
  } else if (workspace) {
    out.push('Rust workspace (Cargo.toml).');
  }
  const members = listSentence('Workspace members', tomlStrings(workspace, 'members'), 6);
  if (members) out.push(members);
  return out;
}

function rustToolchainSentences(raw: string): string[] {
  const toolchain = tomlBlock(tomlBlocks(raw), 'toolchain');
  const channel = tomlString(toolchain, 'channel');
  const components = tomlStrings(toolchain, 'components');
  const bits: string[] = [];
  if (channel) bits.push(channel);
  if (components.length) bits.push(`components ${quoteList(components, 6)}`);
  return bits.length ? [`Rust toolchain: ${bits.join(', ')}.`] : [];
}

function pyprojectSentences(raw: string, pythonDominant = true): string[] {
  const blocks = tomlBlocks(raw);
  const project = tomlBlock(blocks, 'project');
  const build = tomlBlock(blocks, 'build-system');
  const out: string[] = [];
  if (project || build) {
    const name = tomlString(project, 'name');
    const version = tomlString(project, 'version');
    const requires = tomlString(project, 'requires-python');
    const backend = tomlStrings(build, 'requires')[0] ?? null;
    // A root pyproject in a C++/Rust monorepo usually configures developer
    // tooling, not the project itself; say so instead of mislabelling it.
    let head = pythonDominant ? 'Python project' : 'Python tooling';
    if (name) head += ` "${name}"`;
    if (version) head += ` ${version}`;
    const details: string[] = [];
    if (requires) details.push(`requires Python ${requires}`);
    if (backend) details.push(`build backend ${backend}`);
    if (details.length) head += ` (${details.join(', ')})`;
    out.push(`${head}.`);
  }
  const tools = [...new Set(blocks
    .filter((block) => block.name.startsWith('tool.'))
    .map((block) => block.name.split('.')[1]!)
    .filter(Boolean))];
  const toolLine = listSentence('Python tools', tools);
  if (toolLine) out.push(toolLine);
  return out;
}

function requirementsSentences(raw: string): string[] {
  const names = raw.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('-'))
    .map((line) => /^([A-Za-z0-9_.-]+)/.exec(line)?.[1])
    .filter((name): name is string => !!name);
  return names.length ? [`Python requirements: ${quoteList(names, 8)}.`] : [];
}

function goModSentences(raw: string): string[] {
  const module = /^module\s+(\S+)/m.exec(raw)?.[1] ?? null;
  const go = /^go\s+(\S+)/m.exec(raw)?.[1] ?? null;
  if (!module && !go) return [];
  let head = 'Go project';
  if (module) head += ` ${module}`;
  if (go) head += ` (Go ${go})`;
  return [`${head}.`];
}

function leanToolchainSentences(raw: string): string[] {
  const line = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  return line ? [`Lean toolchain: ${line}.`] : [];
}

function lakefileSentences(raw: string): string[] {
  const name = tomlString(tomlBlock(tomlBlocks(raw), 'package'), 'name');
  return [name ? `Lean project "${name}" (lakefile.toml).` : 'Lean project (lakefile.toml).'];
}

function vcpkgSentences(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  const name = asString(data.name);
  const version = asString(data.version);
  let head = 'C/C++ project';
  if (name) head += ` "${name}"`;
  if (version) head += ` ${version}`;
  head += ' (vcpkg)';
  out.push(`${head}.`);
  const deps = Array.isArray(data.dependencies)
    ? data.dependencies
      .map((dep) => (typeof dep === 'string' ? dep : asString(asRecord(dep)?.name)))
      .filter((dep): dep is string => !!dep)
    : [];
  const line = listSentence('C/C++ dependencies', deps);
  if (line) out.push(line);
  return out;
}

function cmakeSentences(raw: string): string[] {
  const project = /project\s*\(\s*([^\s)]+)/i.exec(raw)?.[1] ?? null;
  const minimum = /cmake_minimum_required\s*\(\s*VERSION\s+([\d.]+)/i.exec(raw)?.[1] ?? null;
  let head = 'C/C++ build: CMake';
  if (project) head += ` project "${project}"`;
  if (minimum) head += ` (minimum ${minimum})`;
  return [`${head}.`];
}

function mesonSentences(raw: string): string[] {
  const project = /project\s*\(\s*['"]([^'"]+)['"]/i.exec(raw)?.[1] ?? null;
  return [`C/C++ build: Meson${project ? ` project "${project}"` : ''}.`];
}

/* ---------------------------- bounded tree probe --------------------------- */

// A manifest alone can misdescribe a monorepo: llvm-project's root holds only a
// pyproject.toml for developer tooling while the code is C++ built by CMake in
// subdirectories. This probe samples the tree in deterministic order, bounded
// in directories and files, counting source languages and noticing build files
// below the root. It reports only what it saw, and always states sample size.

const PROBE_MAX_DIRS = 160;
const PROBE_MAX_FILES = 4096;

const PROBE_SKIP = new Set([
  '.git', '.jj', '.hg', '.svn', 'node_modules', 'target', 'dist', 'build', 'out',
  'vendor', 'third-party', 'third_party', 'bazel-out', 'CMakeFiles', '.cache',
]);

const LANGUAGE_BY_EXT: Record<string, string> = {
  c: 'C', h: 'C/C++', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', hh: 'C++', hxx: 'C++', ipp: 'C++',
  rs: 'Rust', py: 'Python', pyi: 'Python', go: 'Go',
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  java: 'Java', kt: 'Kotlin', kts: 'Kotlin', lean: 'Lean', rb: 'Ruby', php: 'PHP', cs: 'C#',
  swift: 'Swift', scala: 'Scala', lua: 'Lua', pl: 'Perl', sh: 'Shell', bash: 'Shell', zsh: 'Shell',
  m: 'Objective-C', mm: 'Objective-C++', cu: 'CUDA', s: 'Assembly', asm: 'Assembly',
  f: 'Fortran', f90: 'Fortran', f95: 'Fortran', ml: 'OCaml', ex: 'Elixir', exs: 'Elixir',
  dart: 'Dart', hs: 'Haskell', clj: 'Clojure', vue: 'Vue', svelte: 'Svelte', sql: 'SQL', tex: 'TeX',
};

const BUILD_FILE_NAMES = new Set([
  'CMakeLists.txt', 'meson.build', 'Cargo.toml', 'go.mod', 'package.json',
  'pyproject.toml', 'Makefile', 'vcpkg.json', 'pom.xml', 'build.gradle', 'build.gradle.kts',
]);

interface TreeProbe {
  sampledFiles: number;
  languages: Array<{ name: string; count: number }>;
  buildFiles: Array<{ name: string; paths: string[] }>;
}

function probeProjectTree(base: string): TreeProbe {
  const languages = new Map<string, number>();
  const builds = new Map<string, string[]>();
  const queue: string[] = [base];
  let dirs = 0;
  let files = 0;
  while (queue.length && dirs < PROBE_MAX_DIRS && files < PROBE_MAX_FILES) {
    const dir = queue.shift()!;
    dirs += 1;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (PROBE_SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
        queue.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      const rel = relative(base, join(dir, entry.name)).replace(/\\/g, '/') || entry.name;
      if (BUILD_FILE_NAMES.has(entry.name)) {
        const list = builds.get(entry.name) ?? [];
        list.push(rel);
        builds.set(entry.name, list);
      }
      const dot = entry.name.lastIndexOf('.');
      if (dot >= 0) {
        const language = LANGUAGE_BY_EXT[entry.name.slice(dot + 1).toLowerCase()];
        if (language) languages.set(language, (languages.get(language) ?? 0) + 1);
      }
      if (files >= PROBE_MAX_FILES) break;
    }
  }
  const languageList = [...languages.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1))
    .slice(0, 5);
  const buildList = [...builds.entries()]
    .map(([name, paths]) => ({ name, paths }))
    .sort((a, b) => b.paths.length - a.paths.length || (a.name < b.name ? -1 : 1));
  return { sampledFiles: files, languages: languageList, buildFiles: buildList };
}

function probeSentences(probe: TreeProbe): string[] {
  const out: string[] = [];
  if (probe.languages.length) {
    const listed = probe.languages.map((language) => `${language.name} ${language.count}`).join(', ');
    out.push(`Source sample (${probe.sampledFiles} files): ${listed}.`);
  }
  const builds = probe.buildFiles
    .map((build) => ({ name: build.name, paths: build.paths.filter((path) => path.includes('/')) }))
    .filter((build) => build.paths.length);
  if (builds.length) {
    const parts = builds.slice(0, 4).map((build) => {
      const dirs = build.paths.map((path) => path.split('/').slice(0, -1).join('/'));
      return `${build.name} in ${build.paths.length} director${build.paths.length === 1 ? 'y' : 'ies'} (${quoteList(dirs, 3)})`;
    });
    out.push(`Build files below the root: ${parts.join('; ')}.`);
  }
  return out;
}

function stackSummary(base: string): string {
  const probe = probeProjectTree(base);
  const pythonDominant = !probe.languages.length || probe.languages[0]!.name === 'Python';
  const loads = new Map<string, ManifestLoad>();
  for (const file of MANIFESTS) {
    if (file.focuses.includes('stack')) loads.set(file.name, loadManifest(base, file));
  }
  const sentences: string[] = [];
  for (const [name, load] of loads) {
    if (load.status === 'missing') continue;
    if (load.status === 'error') {
      sentences.push(`${name} is unreadable (${load.error}).`);
      continue;
    }
    switch (name) {
      case 'package.json': sentences.push(...packageSentences(load.data!)); break;
      case 'tsconfig.json': sentences.push(...tsconfigSentences(load.data!)); break;
      case 'Cargo.toml': sentences.push(...cargoSentences(load.text!)); break;
      case 'rust-toolchain.toml': sentences.push(...rustToolchainSentences(load.text!)); break;
      case 'pyproject.toml': sentences.push(...pyprojectSentences(load.text!, pythonDominant)); break;
      case 'requirements.txt': sentences.push(...requirementsSentences(load.text!)); break;
      case 'go.mod': sentences.push(...goModSentences(load.text!)); break;
      case 'lean-toolchain': sentences.push(...leanToolchainSentences(load.text!)); break;
      case 'lakefile.toml': sentences.push(...lakefileSentences(load.text!)); break;
      case 'vcpkg.json': sentences.push(...vcpkgSentences(load.data!)); break;
      case 'CMakeLists.txt': sentences.push(...cmakeSentences(load.text!)); break;
      case 'meson.build': sentences.push(...mesonSentences(load.text!)); break;
      default: break;
    }
  }
  sentences.push(...probeSentences(probe));
  return sentences.join(' ');
}

function noManifest(base: string, focus: ManifestQuestionKind): string {
  const looked = MANIFESTS.filter((file) => file.focuses.includes(focus)).map((file) => file.name).join(', ');
  return `No recognized project manifest found in ${base}.\nLooked for: ${looked}.`;
}

/**
 * The opening prose of a README (front matter, badges, images, code fences and
 * HTML stripped). Literal excerpt, never generated: the caller can check it.
 */
function readmeSummary(base: string): string | null {
  for (const name of ['README.md', 'README.markdown', 'README.txt', 'readme.md', 'Readme.md']) {
    const file = join(base, name);
    if (!existsSync(file)) continue;
    try {
      const raw = readFileSync(file, 'utf8').slice(0, 65536);
      const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
      let heading = '';
      const para: string[] = [];
      for (const line of body.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) { if (para.length) break; continue; }
        if (/^#{1,6}\s+/.test(t)) {
          if (!heading) { heading = t.replace(/^#{1,6}\s+/, '').trim(); continue; }
          if (para.length) break;
          continue;
        }
        if (/^(!\[|\[!\[|<|\||```|~~~|<!--)/.test(t)) continue;
        if (/^[-=]{3,}$/.test(t)) continue;
        para.push(t.replace(/^>\s*/, ''));
        if (para.join(' ').length > 320) break;
      }
      let summary = para.join(' ')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_`]/g, '')
        .trim();
      if (summary.length > 400) summary = `${summary.slice(0, 397)}…`;
      if (!summary && heading) summary = heading;
      if (summary) return summary;
    } catch { /* unreadable README: keep looking */ }
  }
  return null;
}

/** Answer "what does this project do?" from declared descriptions and README. */
function descriptionSummary(base: string): string {
  const parts: string[] = [];
  const seen: string[] = [];
  const add = (text: string) => {
    if (text && !seen.includes(text)) { seen.push(text); parts.push(text); }
  };

  try {
    const pkgFile = MANIFESTS.find((f) => f.name === 'package.json')!;
    const load = loadManifest(base, pkgFile);
    if (load.status === 'ok') {
      const data = load.data as Record<string, unknown>;
      const name = asString(data.name);
      const version = asString(data.version);
      const desc = asString(data.description);
      if (desc) {
        const label = name ? `"${name}"${version ? ` ${version}` : ''}` : 'This project';
        add(`${label}: ${desc}`);
      }
    }
  } catch { /* ignore */ }

  for (const [name, section] of [['Cargo.toml', 'package'], ['pyproject.toml', 'project'], ['lakefile.toml', 'package']] as const) {
    const file = join(base, name);
    if (!existsSync(file)) continue;
    try {
      const raw = readFileSync(file, 'utf8');
      const desc = tomlString(tomlBlock(tomlBlocks(raw), section), 'description');
      if (desc) add(`${name} description: ${desc}`);
    } catch { /* ignore */ }
  }

  const readme = readmeSummary(base);
  if (readme) add(`README: ${readme}`);

  if (parts.length) return parts.join(' ');
  return `I found no project description in ${base}.\nLooked for a description in package.json, Cargo.toml, pyproject.toml and README.md.`;
}

/* --------------------------------- public --------------------------------- */

/**
 * Answer a manifest question from the target project's own files. A stack
 * question gets composed natural-language sentences; a question naming a file
 * or section gets the literal values. Missing or malformed files are reported
 * as such; no value is inferred from file names.
 * `ancestors` searches parent directories for a manifest (used for the
 * client's project directory, never for an explicitly configured root).
 */
export function describeProjectManifests(
  root: string = process.cwd(),
  focus: ManifestQuestionKind = 'stack',
  options: { ancestors?: boolean } = {},
): string {
  const start = resolve(root || process.cwd());
  const base = manifestBase(start, options.ancestors === true);
  if (focus === 'stack') {
    const summary = stackSummary(base);
    return summary || noManifest(base, focus);
  }
  if (focus === 'description') return descriptionSummary(base);
  const lines: string[] = [];

  for (const file of MANIFESTS) {
    if (!file.focuses.includes(focus)) continue;
    const load = loadManifest(base, file);
    if (load.status === 'missing') {
      // An explicitly named file is answered even when absent; stack/deps
      // questions stay quiet about formats the project does not use.
      if (focus === 'package' && file.name === 'package.json') lines.push('package.json: not found');
      if (focus === 'tsconfig' && file.name === 'tsconfig.json') lines.push('tsconfig.json: not found');
      continue;
    }
    const block = formatManifestFile(file, load, focus);
    if (!block.length) continue;
    if (lines.length) lines.push('');
    lines.push(...block);
  }

  if (!lines.length) return noManifest(base, focus);
  // A fenced block keeps the manifest's own indentation visible in Markdown
  // renderers, which would otherwise collapse it into a flat paragraph.
  return ['```', ...lines, '```'].join('\n');
}
