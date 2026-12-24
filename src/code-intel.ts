// Symbolic codebase intelligence: an index over source structure and a
// deterministic natural-language answerer for code facts.
//
// The index is rebuilt from the current file contents on every query (parsed
// files are memoised by content hash), so edits, additions and deletions are
// reflected immediately. Resolution is scope-aware: lexical scopes, imports,
// exports, re-exports, namespaces, class members, overload groups and simple
// receiver types are followed. Anything that cannot be proved is reported as
// unresolved rather than guessed.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { walkTextFileStamps, repoRoot } from './resolve.js';
import {
  parseSourceFile,
  languageForPath,
  type AssignmentRecord,
  type ExportSpec,
  type FileAnalysis,
  type ImportRecord,
  type LanguageId,
  type RefRecord,
  type ScopeNode,
  type SourceLocation,
  type SymbolDef,
  type SymbolKind,
  type ValueExpr,
  type ValueInfo,
} from './code-parse.js';
import type { Opts } from './types.js';

/* --------------------------------- types ---------------------------------- */

export type Resolution = 'resolved' | 'unresolved' | 'ambiguous' | 'external' | 'declaration' | 'property';

export interface ImportTarget {
  status: 'local' | 'external' | 'unresolved' | 'namespace' | 'default-expression';
  specifier: string;
  file?: string;
  exportName?: string;
  symbolId?: string;
  reason?: string;
}

export interface IndexedSymbol extends SymbolDef {
  childrenIds: string[];
  parentId?: string;
  /** Signature-only declarations resolved to this implementation. */
  overloadIds?: string[];
  /** For a signature-only declaration: the implementation symbol id. */
  implementationId?: string;
  /** Logical symbol group id (implementation id, or first declaration for merges). */
  logicalGroupId?: string;
  /** Import binding target information. */
  importTarget?: ImportTarget;
  /** Value extracted from the declaration (literal, derived, depends or unknown). */
  value?: ValueInfo;
  /** True when another declaration in the same scope has the same name. */
  duplicate?: boolean;
  /** Number of assignments found to this binding (including the declaration). */
  assignmentCount?: number;
  /** Reassignment sites (when known). */
  reassignedAt?: SourceLocation[];
  /** Interface/namespace/class merge group ids. */
  mergedWith?: string[];
}

export interface IndexedRef extends RefRecord {
  /** Nearest enclosing callable symbol (function/method/constructor) or undefined. */
  callerId?: string;
  /** Resolved target symbol ids (may contain several for ambiguous/overloads). */
  targetIds?: string[];
}

export interface ExportEntry {
  exportedName: string;
  symbolId?: string;
  localName?: string;
  fromSpecifier?: string;
  importedName?: string;
  isStar?: boolean;
  isNamespace?: boolean;
  expression?: string;
  line: number;
  column: number;
}

export interface IndexedFile {
  path: string;
  lang: LanguageId;
  text: string;
  lineStarts: number[];
  symbols: IndexedSymbol[];
  refs: IndexedRef[];
  scopes: ScopeNode[];
  imports: ImportRecord[];
  exports: ExportSpec[];
  warnings: string[];
  digest: string;
  scopeById: Map<string, ScopeNode>;
  scopeSymbols: Map<string, Map<string, IndexedSymbol[]>>;
  moduleScopeId: string;
  exportMap: Map<string, ExportEntry>;
  starExports?: ExportEntry[];
  /** For Python: full dotted module name when derivable from the path. */
  moduleName?: string;
}

export interface CodeIndex {
  root: string;
  files: IndexedFile[];
  fileByPath: Map<string, IndexedFile>;
  symbols: IndexedSymbol[];
  symbolById: Map<string, IndexedSymbol>;
  refs: IndexedRef[];
  filesScanned: number;
  filesRecognized: number;
  unsupportedFiles: number;
  truncated: boolean;
  warnings: string[];
  languages: Record<string, number>;
  tsconfigPaths?: { baseUrl?: string; paths: Record<string, string[]> };
  moduleFiles?: Map<string, string>;
}

export type CodeQuestionKind =
  | 'definition'
  | 'declaration'
  | 'value'
  | 'type-signature'
  | 'references'
  | 'callers'
  | 'callees'
  | 'dependencies'
  | 'duplicates'
  | 'exports'
  | 'imports'
  | 'file-symbols'
  | 'call-resolution'
  | 'type-of'
  | 'enclosing'
  | 'call-graph'
  | 'change-impact'
  | 'test-coverage'
  | 'dead-code'
  | 'data-flow'
  | 'file-overview'
  | 'unknown';

export interface CodeQuestion {
  raw: string;
  kind: CodeQuestionKind;
  symbol?: string;
  qualified?: string;
  file?: string;
  line?: number;
  column?: number;
  callText?: string;
  calleeExpression?: string;
  transitive?: boolean;
  includeTypes?: boolean;
  direction?: 'dependents' | 'dependencies' | 'sources' | 'sinks';
  wantsAll?: boolean;
  language?: string;
}

export type EpistemicStatus =
  | 'confirmed'
  | 'statically-derived'
  | 'ambiguous'
  | 'unresolved'
  | 'incomplete'
  | 'partial';

/** Unified evidence model for every answer (facts vs. derived vs. hypothesis vs. unknown). */
export type EvidenceClass = 'fact' | 'derived-fact' | 'hypothesis' | 'unknown';

export function evidenceClassOf(status: EpistemicStatus): EvidenceClass {
  switch (status) {
    case 'confirmed':
    case 'ambiguous':
      return 'fact';
    case 'statically-derived':
    case 'partial':
      return 'derived-fact';
    default:
      return 'unknown';
  }
}

export interface EvidenceItem {
  kind: 'declaration' | 'reference' | 'call' | 'export' | 'import' | 'value' | 'note';
  file?: string;
  line?: number;
  column?: number;
  symbol?: string;
  code?: string;
  detail?: string;
}

export interface CodeAnswer {
  question: string;
  kind: CodeQuestionKind;
  text: string;
  status: EpistemicStatus;
  /** Unified evidence classification: fact, derived-fact, hypothesis or unknown. */
  evidenceClass: EvidenceClass;
  evidence: EvidenceItem[];
  data: Record<string, unknown>;
  warnings: string[];
  scope: {
    root: string;
    filesScanned: number;
    filesRecognized: number;
    unsupportedFiles: number;
    truncated: boolean;
    languages: Record<string, number>;
  };
}

/* ------------------------------ parse cache -------------------------------- */

const PARSE_CACHE = new Map<string, FileAnalysis>();
const MAX_PARSE_CACHE = 256;

interface IndexCacheEntry {
  stamp: string;
  index: CodeIndex;
}

const INDEX_CACHE = new Map<string, IndexCacheEntry>();
const MAX_INDEX_CACHE = 8;
const INDEX_CACHE_STATS = {
  hits: 0,
  misses: 0,
  builds: 0,
  evictions: 0,
  lastStampMs: 0,
  lastBuildMs: 0,
};

let ANSWER_CACHE = new WeakMap<CodeIndex, Map<string, CodeAnswer>>();
const MAX_ANSWER_CACHE_PER_INDEX = 64;
const ANSWER_CACHE_STATS = { hits: 0, misses: 0 };

export interface CodeAnswerCacheStats {
  hits: number;
  misses: number;
  maxEntriesPerIndex: number;
}

/** Observability for repeated deterministic questions answered from cache. */
export function codeAnswerCacheStats(): CodeAnswerCacheStats {
  return { ...ANSWER_CACHE_STATS, maxEntriesPerIndex: MAX_ANSWER_CACHE_PER_INDEX };
}

export interface CodeIndexCacheStats {
  hits: number;
  misses: number;
  builds: number;
  evictions: number;
  entries: number;
  maxEntries: number;
  parseEntries: number;
  maxParseEntries: number;
  lastStampMs: number;
  lastBuildMs: number;
}

/** Observability for the bounded index/parse caches (used by /state and tests). */
export function codeIndexCacheStats(): CodeIndexCacheStats {
  return {
    ...INDEX_CACHE_STATS,
    entries: INDEX_CACHE.size,
    maxEntries: MAX_INDEX_CACHE,
    parseEntries: PARSE_CACHE.size,
    maxParseEntries: MAX_PARSE_CACHE,
  };
}

export function invalidateCodeIndexCache(): void {
  PARSE_CACHE.clear();
  INDEX_CACHE.clear();
  ANSWER_CACHE = new WeakMap();
  INDEX_CACHE_STATS.hits = 0;
  INDEX_CACHE_STATS.misses = 0;
  INDEX_CACHE_STATS.builds = 0;
  INDEX_CACHE_STATS.evictions = 0;
  INDEX_CACHE_STATS.lastStampMs = 0;
  INDEX_CACHE_STATS.lastBuildMs = 0;
  ANSWER_CACHE_STATS.hits = 0;
  ANSWER_CACHE_STATS.misses = 0;
}

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

function parseCached(path: string, text: string, lang: LanguageId): FileAnalysis | null {
  const key = `${path}\u0000${lang}\u0000${sha1(text)}`;
  const hit = PARSE_CACHE.get(key);
  if (hit) {
    // Refresh LRU position.
    PARSE_CACHE.delete(key);
    PARSE_CACHE.set(key, hit);
    return hit;
  }
  const parsed = parseSourceFile(path, text);
  if (!parsed) return null;
  PARSE_CACHE.set(key, parsed);
  if (PARSE_CACHE.size > MAX_PARSE_CACHE) {
    const oldest = PARSE_CACHE.keys().next().value;
    if (oldest !== undefined) PARSE_CACHE.delete(oldest);
  }
  return parsed;
}

/* ------------------------------ index building ----------------------------- */

const CALLABLE_KINDS = new Set<SymbolKind>(['function', 'method', 'constructor']);
const CONTAINER_KINDS = new Set<SymbolKind>([
  'function', 'method', 'constructor', 'class', 'interface', 'namespace', 'enum', 'type',
]);

function readTsconfigPaths(root: string): { baseUrl?: string; paths: Record<string, string[]> } | undefined {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    try {
      let raw = readFileSync(file, 'utf8');
      raw = raw.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      raw = raw.replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(raw) as Record<string, any>;
      const co = parsed?.compilerOptions;
      if (co && typeof co === 'object') {
        const baseUrl = typeof co.baseUrl === 'string' ? co.baseUrl : undefined;
        const paths: Record<string, string[]> = {};
        if (co.paths && typeof co.paths === 'object') {
          for (const [k, v] of Object.entries(co.paths)) {
            if (Array.isArray(v)) paths[k] = v.map(String);
          }
        }
        if (baseUrl || Object.keys(paths).length) return { ...(baseUrl ? { baseUrl } : {}), paths };
      }
    } catch {
      // A malformed config is ignored; import resolution falls back to relative paths.
    }
  }
  return undefined;
}

function pythonModuleName(path: string): string {
  const clean = path.replace(/\.pyi?$/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts[parts.length - 1] === '__init__') parts.pop();
  return parts.join('.');
}

function cloneFile(raw: FileAnalysis): IndexedFile {
  const scopes = raw.scopes.map((s) => ({ ...s, symbolIds: [] as string[] }));
  const symbols: IndexedSymbol[] = raw.symbols.map((s) => ({
    ...s,
    childrenIds: [],
    ...(s.exportedNames ? { exportedNames: [...s.exportedNames] } : {}),
  }));
  const refs: IndexedRef[] = raw.refs.map((r) => ({ ...r, ...(r.targetIds ? { targetIds: [...r.targetIds] } : {}) }));
  const file: IndexedFile = {
    path: raw.path,
    lang: raw.lang,
    text: raw.text,
    lineStarts: raw.lineStarts,
    symbols,
    refs,
    scopes,
    imports: raw.imports.map((i) => ({ ...i, bindings: i.bindings.map((b) => ({ ...b })) })),
    exports: raw.exports.map((e) => ({ ...e })),
    warnings: [...raw.warnings],
    digest: raw.digest,
    scopeById: new Map(scopes.map((s) => [s.id, s])),
    scopeSymbols: new Map(),
    moduleScopeId: scopes.find((s) => s.kind === 'module')?.id ?? scopes[0]?.id ?? '',
    exportMap: new Map(),
    ...(raw.lang === 'python' ? { moduleName: pythonModuleName(raw.path) } : {}),
  };
  for (const scope of scopes) {
    const map = new Map<string, IndexedSymbol[]>();
    for (const sym of symbols) {
      if (sym.scopeId !== scope.id) continue;
      const list = map.get(sym.name) ?? [];
      list.push(sym);
      map.set(sym.name, list);
      scope.symbolIds?.push(sym.id);
    }
    file.scopeSymbols.set(scope.id, map);
  }
  return file;
}

export function buildCodeIndexFromFiles(
  input: Record<string, string> | Map<string, string>,
  opts: Opts = {},
  meta: { root?: string; filesScanned?: number; truncated?: boolean; warnings?: string[] } = {},
): CodeIndex {
  const root = meta.root ? resolve(meta.root) : (opts.root ? resolve(String(opts.root)) : '');
  const fileMap = new Map<string, string>();
  if (input instanceof Map) {
    for (const [p, text] of input) fileMap.set(normalizePath(p), text);
  } else {
    for (const [p, text] of Object.entries(input)) fileMap.set(normalizePath(p), text);
  }
  return buildIndex(root, fileMap, {
    filesScanned: meta.filesScanned ?? fileMap.size,
    truncated: meta.truncated ?? false,
    warnings: meta.warnings ?? [],
    opts,
  });
}

function indexScopeKey(root: string, opts: Opts): string {
  return [
    root,
    opts.repoSearchMaxFiles ?? '',
    opts.repoSearchMaxBytes ?? '',
    opts.repoSearchMaxFileBytes ?? '',
    opts.repoSearchMaxDepth ?? '',
    opts.repoSearchSkipDirs ?? '',
  ].join('\u0000');
}

export function buildCodeIndex(rootInput?: string, opts: Opts = {}): CodeIndex {
  const root = resolve(rootInput || repoRoot(opts));
  const warnings: string[] = [];
  if (!existsSync(root)) {
    return buildIndex(root, new Map(), {
      filesScanned: 0,
      truncated: false,
      warnings: [`project root does not exist: ${root}`],
      opts,
    });
  }
  const key = indexScopeKey(root, opts);
  const stampStart = Date.now();
  let walked;
  try {
    walked = walkTextFileStamps(opts, root);
  } catch (err) {
    INDEX_CACHE_STATS.misses += 1;
    return buildIndex(root, new Map(), {
      filesScanned: 0,
      truncated: false,
      warnings: [`could not walk the project root: ${(err as Error).message}`],
      opts,
    });
  }
  INDEX_CACHE_STATS.lastStampMs = Date.now() - stampStart;
  const cached = INDEX_CACHE.get(key);
  if (cached && cached.stamp === walked.stamp) {
    INDEX_CACHE_STATS.hits += 1;
    // Refresh LRU position.
    INDEX_CACHE.delete(key);
    INDEX_CACHE.set(key, cached);
    return cached.index;
  }
  INDEX_CACHE_STATS.misses += 1;
  const fileMap = new Map<string, string>();
  for (const entry of walked.files) {
    try {
      const text = readFileSync(entry.abs, 'utf8');
      if (text.includes('\0')) continue;
      fileMap.set(normalizePath(entry.rel), text);
    } catch {
      // A file that vanished or became unreadable is simply absent from this index.
    }
  }
  if (!walked.available && !fileMap.size) warnings.push(`project root is not readable: ${root}`);
  if (walked.truncated) warnings.push('the repository walk stopped at its file/byte budget; the index is partial');
  const buildStart = Date.now();
  const index = buildIndex(root, fileMap, {
    filesScanned: walked.filesCount,
    truncated: walked.truncated,
    warnings,
    opts,
  });
  INDEX_CACHE_STATS.builds += 1;
  INDEX_CACHE_STATS.lastBuildMs = Date.now() - buildStart;
  INDEX_CACHE.delete(key);
  INDEX_CACHE.set(key, { stamp: walked.stamp, index });
  while (INDEX_CACHE.size > MAX_INDEX_CACHE) {
    const oldest = INDEX_CACHE.keys().next().value;
    if (oldest === undefined) break;
    INDEX_CACHE.delete(oldest);
    INDEX_CACHE_STATS.evictions += 1;
  }
  return index;
}

function buildIndex(
  root: string,
  fileMap: Map<string, string>,
  meta: { filesScanned: number; truncated: boolean; warnings: string[]; opts: Opts },
): CodeIndex {
  const paths = [...fileMap.keys()].sort();
  const files: IndexedFile[] = [];
  const warnings = [...meta.warnings];
  const languages: Record<string, number> = {};
  let unsupportedFiles = 0;

  for (const path of paths) {
    const text = fileMap.get(path)!;
    const lang = languageForPath(path);
    if (!lang) { unsupportedFiles += 1; continue; }
    const raw = parseCached(path, text, lang);
    if (!raw) { unsupportedFiles += 1; continue; }
    const file = cloneFile(raw);
    files.push(file);
    languages[lang] = (languages[lang] ?? 0) + 1;
    for (const w of file.warnings) warnings.push(`${path}: ${w}`);
  }

  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const symbols: IndexedSymbol[] = files.flatMap((f) => f.symbols);
  const symbolById = new Map(symbols.map((s) => [s.id, s]));
  const refs: IndexedRef[] = files.flatMap((f) => f.refs);
  const tsconfigPaths = readTsconfigPaths(root);

  const index: CodeIndex = {
    root,
    files,
    fileByPath,
    symbols,
    symbolById,
    refs,
    filesScanned: meta.filesScanned,
    filesRecognized: files.length,
    unsupportedFiles,
    truncated: meta.truncated,
    warnings,
    languages,
    ...(tsconfigPaths ? { tsconfigPaths } : {}),
    ...(files.some((f) => f.lang === 'python')
      ? { moduleFiles: buildPythonModuleMap(files) }
      : {}),
  };

  finalizeSymbols(index);
  buildExportMaps(index);
  resolveImportsAndExports(index);
  indexRefsWithCallers(index);
  resolveReferences(index);
  evaluateValues(index);
  annotateAssignments(index);

  return index;
}

function buildPythonModuleMap(files: IndexedFile[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const f of files) {
    if (f.lang !== 'python' || !f.moduleName) continue;
    map.set(f.moduleName, f.path);
    // Also allow resolving a package submodule relative to a root prefix
    // (`src/pkg/mod.py` -> `pkg.mod`) by indexing suffixes.
  }
  // Suffix fallback for roots like `src/`: map suffixes when unambiguous.
  const ambiguous = new Set<string>();
  for (const f of files) {
    if (f.lang !== 'python' || !f.moduleName) continue;
    const parts = f.moduleName.split('.');
    for (let i = 1; i < parts.length; i += 1) {
      const suffix = parts.slice(i).join('.');
      if (map.has(suffix) && map.get(suffix) !== f.path) ambiguous.add(suffix);
      else if (!map.has(suffix)) map.set(suffix, f.path);
    }
  }
  for (const key of ambiguous) map.delete(key);
  return map;
}

function finalizeSymbols(index: CodeIndex): void {
  for (const file of index.files) {
    // Parents: owner hints first, then span containment.
    for (const sym of file.symbols) {
      let container: IndexedSymbol | undefined;
      const hint = sym.ownerClassId ?? sym.ownerEnumId ?? sym.ownerNamespaceId;
      if (hint) {
        container = index.symbolById.get(hint);
      }
      if (!container && sym.kind !== 'import') {
        let bestSpan = Infinity;
        for (const c of file.symbols) {
          if (c.id === sym.id || !CONTAINER_KINDS.has(c.kind)) continue;
          if (c.start > sym.start || c.end < sym.end) continue;
          if (c.start === sym.start && c.end === sym.end) continue;
          // A function/class declaration's own name is inside its own span, but
          // `c.id === sym.id` already excluded that case; nested items only.
          const span = c.end - c.start;
          if (span < bestSpan) { bestSpan = span; container = c; }
        }
      }
      if (container) {
        sym.parentId = container.id;
        sym.parent = container.name;
        container.childrenIds.push(sym.id);
      }
    }
    const qualifying = new Set<string>();
    const qualify = (sym: IndexedSymbol): string => {
      if (sym.qualifiedName) return sym.qualifiedName;
      if (qualifying.has(sym.id)) return sym.name;
      qualifying.add(sym.id);
      const parent = sym.parentId ? index.symbolById.get(sym.parentId) : undefined;
      sym.qualifiedName = parent ? `${qualify(parent)}.${sym.name}` : sym.name;
      qualifying.delete(sym.id);
      return sym.qualifiedName;
    };
    for (const sym of file.symbols) qualify(sym);

    // Group declarations in the same scope by name: overloads, merges, duplicates.
    const seenGroups = new Set<string>();
    for (const scope of file.scopes) {
      const map = file.scopeSymbols.get(scope.id);
      if (!map) continue;
      for (const [name, group] of map) {
        if (group.length <= 1) continue;
        const key = `${scope.id}\u0000${name}`;
        if (seenGroups.has(key)) continue;
        seenGroups.add(key);
        groupDeclarations(group);
      }
    }
  }
}

function groupDeclarations(group: IndexedSymbol[]): void {
  const callables = group.filter((s) => CALLABLE_KINDS.has(s.kind) && s.kind !== 'class');
  const interfaces = group.filter((s) => s.kind === 'interface');
  const namespaces = group.filter((s) => s.kind === 'namespace');
  const enums = group.filter((s) => s.kind === 'enum');
  const types = group.filter((s) => s.kind === 'type');
  const handled = new Set<IndexedSymbol>();

  if (interfaces.length > 1) {
    const ids = interfaces.map((s) => s.id);
    for (const s of interfaces) { s.mergedWith = ids.filter((id) => id !== s.id); s.logicalGroupId = ids[0]; handled.add(s); }
  }
  if (namespaces.length > 1) {
    const ids = namespaces.map((s) => s.id);
    for (const s of namespaces) { s.mergedWith = ids.filter((id) => id !== s.id); s.logicalGroupId = ids[0]; handled.add(s); }
  }
  if (enums.length > 1) {
    const ids = enums.map((s) => s.id);
    for (const s of enums) { s.mergedWith = ids.filter((id) => id !== s.id); s.logicalGroupId = ids[0]; handled.add(s); }
  }
  if (callables.length > 1) {
    const impls = callables.filter((s) => s.hasBody !== false);
    const sigs = callables.filter((s) => s.hasBody === false);
    if (impls.length === 1 && sigs.length >= 1) {
      const impl = impls[0]!;
      impl.overloadIds = sigs.map((s) => s.id);
      impl.logicalGroupId = impl.id;
      for (const sig of sigs) {
        sig.implementationId = impl.id;
        sig.logicalGroupId = impl.id;
        sig.isOverload = true;
        handled.add(sig);
      }
      handled.add(impl);
    } else if (impls.length > 1) {
      for (const s of callables) { s.duplicate = true; s.logicalGroupId = s.id; handled.add(s); }
    } else if (sigs.length > 1) {
      // Only signature declarations (ambient overloads / declarations).
      const first = sigs[0]!;
      for (const s of sigs) {
        s.logicalGroupId = first.id;
        s.isOverload = sigs.length > 1;
        if (s !== first) s.mergedWith = [first.id];
        handled.add(s);
      }
    }
  }
  if (types.length > 1) {
    for (const s of types) { s.duplicate = true; handled.add(s); }
  }
  // Remaining declarations sharing a name in the same scope are duplicates
  // (unless they are legitimate overload/merge groups handled above).
  for (const s of group) {
    if (handled.has(s)) continue;
    if (s.kind === 'import') continue;
    // A function overload signature and its implementation were handled; a
    // method signature and a method implementation too.
    s.duplicate = true;
  }
  // If a signature-only function saw a duplicate implementation, clear stale
  // implementation links.
  for (const s of group) {
    if (s.implementationId && s.duplicate) s.implementationId = undefined;
  }
}

/* ----------------------------- module resolution -------------------------- */

  type ModuleResolution =
    | { status: 'local'; path: string }
    | { status: 'external'; reason: string }
    | { status: 'unresolved'; reason: string };

  const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

  function resolveJsCandidate(index: CodeIndex, relPath: string): string | null {
    const clean = normalizePath(relPath).replace(/^\/+/, '');
    if (index.fileByPath.has(clean)) return clean;
    // TypeScript ESM convention: import './x.js' refers to './x.ts'.
    const extSwap: Array<[RegExp, string[]]> = [
      [/\.js$/, ['.ts', '.tsx']],
      [/\.jsx$/, ['.tsx']],
      [/\.mjs$/, ['.mts']],
      [/\.cjs$/, ['.cts']],
    ];
    for (const [re, exts] of extSwap) {
      if (re.test(clean)) {
        const base = clean.replace(re, '');
        for (const ext of exts) {
          if (index.fileByPath.has(base + ext)) return base + ext;
        }
      }
    }
    if (!/\.[A-Za-z0-9]+$/.test(clean)) {
      for (const ext of JS_EXTENSIONS) {
        if (index.fileByPath.has(clean + ext)) return clean + ext;
      }
      for (const ext of JS_EXTENSIONS) {
        if (index.fileByPath.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`;
      }
    } else {
      // e.g. `./dir` resolved already by extension; also try `./x.d.ts` via `.ts` candidate.
    }
    return null;
  }

  function resolveJsModule(index: CodeIndex, importer: IndexedFile, specifier: string): ModuleResolution {
    const spec = specifier.trim();
    if (!spec) return { status: 'unresolved', reason: 'empty module specifier' };
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
      const abs = resolve(index.root || process.cwd(), dirname(importer.path), spec);
      const rel = normalizePath(relative(index.root || process.cwd(), abs));
      if (rel.startsWith('..') || isAbsolute(rel)) {
        return { status: 'unresolved', reason: `relative specifier "${spec}" escapes the indexed root` };
      }
      const found = resolveJsCandidate(index, rel);
      if (found) return { status: 'local', path: found };
      return { status: 'unresolved', reason: `relative module "${spec}" was not found in the indexed files` };
    }
    // tsconfig/jsconfig path aliases.
    const cfg = index.tsconfigPaths;
    if (cfg) {
      for (const [pattern, targets] of Object.entries(cfg.paths)) {
        const star = pattern.indexOf('*');
        let matched: string | null = null;
        if (star >= 0) {
          const prefix = pattern.slice(0, star);
          const suffix = pattern.slice(star + 1);
          if (spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length) {
            matched = spec.slice(prefix.length, spec.length - suffix.length);
          }
        } else if (pattern === spec) {
          matched = '';
        }
        if (matched === null) continue;
        for (const target of targets) {
          const replaced = target.replace('*', matched);
          const baseDir = cfg.baseUrl ?? '.';
          const abs = resolve(index.root || process.cwd(), baseDir, replaced);
          const rel = normalizePath(relative(index.root || process.cwd(), abs));
          const found = resolveJsCandidate(index, rel);
          if (found) return { status: 'local', path: found };
        }
      }
      if (cfg.baseUrl) {
        const abs = resolve(index.root || process.cwd(), cfg.baseUrl, spec);
        const rel = normalizePath(relative(index.root || process.cwd(), abs));
        const found = resolveJsCandidate(index, rel);
        if (found) return { status: 'local', path: found };
      }
    }
    return {
      status: 'external',
      reason: `external module "${spec}" (not in the indexed source tree; package/standard-library resolution is not modelled)`,
    };
  }

  function resolvePythonModule(index: CodeIndex, importer: IndexedFile, specifier: string): ModuleResolution {
    const spec = specifier.trim();
    if (!spec) return { status: 'unresolved', reason: 'empty module specifier' };
    const leading = /^\.*/.exec(spec)?.[0] ?? '';
    const rest = spec.slice(leading.length);
    if (leading.length > 0) {
      const importerMod = importer.moduleName ?? '';
      const isInit = /(?:^|\/)__init__\.pyi?$/.test(importer.path);
      const parts = importerMod ? importerMod.split('.') : [];
      const pkg = isInit ? parts : parts.slice(0, Math.max(0, parts.length - 1));
      const up = leading.length - 1;
      const base = pkg.slice(0, Math.max(0, pkg.length - up));
      const full = [...base, ...(rest ? rest.split('.') : [])].filter(Boolean).join('.');
      const modMap = index.moduleFiles;
      if (modMap) {
        const hit = modMap.get(full);
        if (hit) return { status: 'local', path: hit };
      }
      // Direct path candidate: relative to the importer's directory.
      const abs = resolve(index.root || process.cwd(), dirname(importer.path), `${'../'.repeat(up)}${rest.replace(/\./g, '/')}`);
      const rel = normalizePath(relative(index.root || process.cwd(), abs));
      for (const cand of [rel + '.py', rel + '.pyi', `${rel}/__init__.py`]) {
        if (index.fileByPath.has(cand)) return { status: 'local', path: cand };
      }
      return { status: 'unresolved', reason: `relative Python module "${spec}" was not found in the indexed files` };
    }
    const modMap = index.moduleFiles;
    if (modMap) {
      const hit = modMap.get(spec);
      if (hit) return { status: 'local', path: hit };
    }
    // A module can also be imported from the importer's directory (script style).
    const dirRel = normalizePath(`${dirname(importer.path) === '.' ? '' : `${dirname(importer.path)}/`}${spec.replace(/\./g, '/')}`);
    for (const cand of [dirRel + '.py', dirRel + '.pyi', `${dirRel}/__init__.py`]) {
      if (index.fileByPath.has(cand)) return { status: 'local', path: cand };
    }
    return {
      status: 'external',
      reason: `external Python module "${spec}" (not in the indexed source tree; stdlib/site-packages are not modelled)`,
    };
  }

  function pickDeclaration(candidates: IndexedSymbol[]): IndexedSymbol | undefined {
    if (!candidates.length) return undefined;
    const nonImport = candidates.filter((c) => c.kind !== 'import');
    const pool = nonImport.length ? nonImport : candidates;
    const impl = pool.find((s) => CALLABLE_KINDS.has(s.kind) && s.hasBody !== false && !s.duplicate);
    if (impl) return impl;
    const first = pool.find((s) => !s.duplicate) ?? pool[0];
    return first;
  }

  /* ------------------------------- export maps ------------------------------- */

  function buildExportMaps(index: CodeIndex): void {
    for (const file of index.files) {
      const add = (entry: ExportEntry): void => {
        if (entry.isStar) {
          (file.starExports ??= []).push(entry);
          return;
        }
        const existing = file.exportMap.get(entry.exportedName);
        // Prefer a concrete declaration over an unresolved/expression entry.
        if (!existing || (!existing.symbolId && (entry.symbolId || entry.fromSpecifier || entry.localName))) {
          file.exportMap.set(entry.exportedName, entry);
        }
      };
      // Direct exported declarations in module scope.
      for (const sym of file.symbols) {
        if (sym.scopeId !== file.moduleScopeId) continue;
        if (sym.implementationId) continue; // signature-only overload; implementation carries the export
        if (sym.kind === 'import') {
          if (sym.exported && file.lang === 'python') {
            add({ exportedName: sym.name, localName: sym.name, line: sym.line, column: sym.column });
          }
          continue;
        }
        if (sym.kind === 'type-parameter' || sym.kind === 'parameter') continue;
        if (!sym.exported && !sym.defaultExport) continue;
        const name = sym.defaultExport ? 'default' : sym.name;
        add({
          exportedName: name,
          symbolId: sym.id,
          line: sym.line,
          column: sym.column,
        });
        if (sym.exportedNames) {
          for (const n of sym.exportedNames) {
            if (n !== name) add({ exportedName: n, symbolId: sym.id, line: sym.line, column: sym.column });
          }
        }
      }
      // Explicit export lists, default expressions and re-exports.
      for (const spec of file.exports) {
        if (spec.fromSpecifier) {
          add({
            exportedName: spec.exportedName,
            fromSpecifier: spec.fromSpecifier,
            importedName: spec.importedName ?? spec.localName ?? spec.exportedName,
            isStar: spec.isStar,
            isNamespace: spec.isNamespace,
            line: spec.line,
            column: spec.column,
          });
          continue;
        }
        if (spec.symbolId) {
          add({ exportedName: spec.exportedName, symbolId: spec.symbolId, line: spec.line, column: spec.column });
          continue;
        }
        if (spec.localName) {
          add({ exportedName: spec.exportedName, localName: spec.localName, line: spec.line, column: spec.column });
          continue;
        }
        // Default export expression: could still be a single identifier recorded
        // as `localName`; otherwise record the expression and leave resolution
        // honest (TODO: follow the expression only when it names a local).
        if (spec.expression !== undefined) {
          let expr = spec.expression.trim();
          // Strip surrounding parentheses.
          while (expr.startsWith('(') && expr.endsWith(')')) expr = expr.slice(1, -1).trim();
          if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
            add({ exportedName: spec.exportedName, localName: expr, line: spec.line, column: spec.column });
          } else {
            add({ exportedName: spec.exportedName, expression: spec.expression, line: spec.line, column: spec.column });
          }
        } else {
          add({ exportedName: spec.exportedName, line: spec.line, column: spec.column });
        }
      }
    }
  }

  interface ExportResolution {
    status: 'found' | 'external' | 'unresolved' | 'namespace' | 'ambiguous';
    symbolId?: string;
    file?: string;
    reason?: string;
    candidates?: string[];
  }

  function lookupExport(index: CodeIndex, file: IndexedFile, exportName: string, seen: Set<string>): ExportResolution {
    const seenKey = `${file.path}#${exportName}`;
    if (seen.has(seenKey)) return { status: 'unresolved', reason: `circular re-export while resolving "${exportName}" in ${file.path}` };
    seen.add(seenKey);
    try {
      const entry = file.exportMap.get(exportName);
      if (entry) {
        if (entry.symbolId) {
          const sym = index.symbolById.get(entry.symbolId);
          if (sym) return { status: 'found', symbolId: sym.id };
        }
        if (entry.fromSpecifier) {
          if (entry.isNamespace) {
            const mod = file.lang === 'python'
              ? resolvePythonModule(index, file, entry.fromSpecifier)
              : resolveJsModule(index, file, entry.fromSpecifier);
            if (mod.status === 'local') return { status: 'namespace', file: mod.path };
            return { status: mod.status, reason: mod.reason };
          }
          const mod = file.lang === 'python'
            ? resolvePythonModule(index, file, entry.fromSpecifier)
            : resolveJsModule(index, file, entry.fromSpecifier);
          if (mod.status !== 'local') return { status: mod.status, reason: mod.reason };
          const target = index.fileByPath.get(mod.path);
          if (!target) return { status: 'unresolved', reason: `resolved module ${mod.path} is not indexed` };
          if (entry.isStar) {
            return lookupExport(index, target, exportName, seen);
          }
          const importedName = entry.importedName ?? exportName;
          return lookupExport(index, target, importedName, seen);
        }
        if (entry.localName) {
          const map = file.scopeSymbols.get(file.moduleScopeId);
          const candidates = map?.get(entry.localName) ?? [];
          if (candidates.length) {
            const decl = pickDeclaration(candidates);
            if (decl) {
              if (decl.kind === 'import') {
                const target = resolveImportBinding(index, file, decl);
                if (target.status === 'local' && target.symbolId) return { status: 'found', symbolId: target.symbolId };
                if (target.status === 'namespace' && target.file) return { status: 'namespace', file: target.file };
                return { status: target.status === 'external' ? 'external' : 'unresolved', reason: target.reason ?? `import "${decl.name}" could not be resolved` };
              }
              return { status: 'found', symbolId: decl.id };
            }
          }
          return { status: 'unresolved', reason: `local name "${entry.localName}" is not declared in ${file.path}` };
        }
        // Default export expression that is not a plain identifier.
        return { status: 'unresolved', reason: `export "${exportName}" in ${file.path} is an expression, not a named declaration` };
      }
      // Star re-exports.
      const starResults: ExportResolution[] = [];
      for (const star of file.starExports ?? []) {
        if (!star.fromSpecifier) continue;
        const mod = file.lang === 'python'
          ? resolvePythonModule(index, file, star.fromSpecifier)
          : resolveJsModule(index, file, star.fromSpecifier);
        if (mod.status !== 'local') continue;
        const target = index.fileByPath.get(mod.path);
        if (!target) continue;
        const res = lookupExport(index, target, exportName, seen);
        if (res.status === 'found' || res.status === 'namespace') starResults.push(res);
      }
      if (starResults.length === 1) return starResults[0]!;
      if (starResults.length > 1) {
        const ids = [...new Set(starResults.map((r) => r.symbolId ?? r.file ?? ''))];
        if (ids.length === 1) return starResults[0]!;
        return { status: 'ambiguous', candidates: ids, reason: `"${exportName}" is re-exported by more than one module` };
      }
      // Python `from pkg import submodule`: a submodule of a package is importable.
      if (file.lang === 'python' && file.moduleName) {
        const sub = index.moduleFiles?.get(`${file.moduleName}.${exportName}`);
        if (sub) return { status: 'namespace', file: sub };
      }
      return { status: 'unresolved', reason: `"${exportName}" is not exported by ${file.path}` };
    } finally {
      seen.delete(seenKey);
    }
  }

  function resolveImportBinding(index: CodeIndex, file: IndexedFile, sym: IndexedSymbol): ImportTarget {
    if (sym.importTarget) return sym.importTarget;
    const spec = sym.importSpecifier ?? '';
    const mod = file.lang === 'python'
      ? resolvePythonModule(index, file, spec)
      : resolveJsModule(index, file, spec);
    let result: ImportTarget;
    if (mod.status === 'external') {
      result = { status: 'external', specifier: spec, reason: mod.reason };
    } else if (mod.status !== 'local') {
      result = { status: 'unresolved', specifier: spec, reason: mod.reason };
    } else if (sym.isNamespaceImport || sym.importName === '*') {
      // For `import a.b` without an alias Python binds the top-level package `a`;
      // point the namespace at the matching package/module when available.
      let targetPath = mod.path;
      if (file.lang === 'python' && !sym.importName?.includes('.')) {
        const binding = file.imports.flatMap((i) => i.bindings).find((b) => b.symbolId === sym.id);
        void binding;
      }
      result = { status: 'namespace', specifier: spec, file: targetPath, exportName: sym.importName };
    } else {
      const targetFile = index.fileByPath.get(mod.path);
      if (!targetFile) {
        result = { status: 'unresolved', specifier: spec, file: mod.path, reason: `module ${mod.path} is not indexed` };
      } else {
        const importName = sym.importName ?? sym.name;
        const found = lookupExport(index, targetFile, importName, new Set());
        if (found.status === 'found' && found.symbolId) {
          result = { status: 'local', specifier: spec, file: mod.path, exportName: importName, symbolId: found.symbolId };
        } else if (found.status === 'namespace' && found.file) {
          result = { status: 'namespace', specifier: spec, file: found.file, exportName: importName };
        } else if (found.status === 'external') {
          result = { status: 'external', specifier: spec, file: mod.path, exportName: importName, reason: found.reason };
        } else if (found.status === 'ambiguous') {
          result = { status: 'unresolved', specifier: spec, file: mod.path, exportName: importName, reason: found.reason };
        } else {
          // Python `from mod import x` where x is a submodule of a package.
          if (file.lang === 'python' && targetFile.moduleName) {
            const sub = index.moduleFiles?.get(`${targetFile.moduleName}.${importName}`);
            if (sub) {
              result = { status: 'namespace', specifier: spec, file: sub, exportName: importName };
            } else {
              result = { status: 'unresolved', specifier: spec, file: mod.path, exportName: importName, reason: `"${importName}" is not defined in ${mod.path}` };
            }
          } else {
            result = { status: 'unresolved', specifier: spec, file: mod.path, exportName: importName, reason: `"${importName}" is not exported by ${mod.path}` };
          }
        }
      }
    }
    sym.importTarget = result;
    return result;
  }

function resolveImportsAndExports(index: CodeIndex): void {
  for (const file of index.files) {
    for (const sym of file.symbols) {
      if (sym.kind === 'import') resolveImportBinding(index, file, sym);
    }
  }
}

/* ------------------------------ reference resolution ---------------------- */

const JS_GLOBALS = new Set([
  'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError',
  'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'Function', 'Proxy',
  'Reflect', 'Intl', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array',
  'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array',
  'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Atomics', 'Generator', 'AsyncGenerator',
  'AsyncFunction', 'Iterator', 'AsyncIterator', 'globalThis', 'window', 'document', 'navigator',
  'location', 'history', 'localStorage', 'sessionStorage', 'fetch', 'URL', 'URLSearchParams',
  'Request', 'Response', 'Headers', 'FormData', 'Blob', 'File', 'ReadableStream', 'WritableStream',
  'TransformStream', 'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal', 'Event',
  'EventTarget', 'CustomEvent', 'WebSocket', 'XMLHttpRequest', 'performance', 'crypto', 'atob', 'btoa',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
  'queueMicrotask', 'structuredClone', 'process', 'Buffer', 'require', 'module', 'exports', '__dirname',
  '__filename', 'global', 'undefined', 'NaN', 'Infinity', 'isNaN', 'isFinite', 'parseInt', 'parseFloat',
  'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent', 'escape', 'unescape', 'eval',
  'console', 'importScripts', 'Deno', 'Bun',
]);

const PY_BUILTINS = new Set([
  'print', 'len', 'range', 'int', 'float', 'str', 'bool', 'list', 'dict', 'set', 'tuple', 'frozenset',
  'bytes', 'bytearray', 'object', 'type', 'isinstance', 'issubclass', 'hasattr', 'getattr', 'setattr',
  'delattr', 'callable', 'iter', 'next', 'enumerate', 'zip', 'map', 'filter', 'sorted', 'reversed',
  'sum', 'min', 'max', 'abs', 'round', 'divmod', 'pow', 'all', 'any', 'open', 'input', 'id', 'hash',
  'repr', 'ascii', 'bin', 'oct', 'hex', 'ord', 'chr', 'format', 'vars', 'dir', 'globals', 'locals',
  'eval', 'exec', 'compile', 'help', 'super', 'property', 'staticmethod', 'classmethod', 'Exception',
  'BaseException', 'ValueError', 'TypeError', 'KeyError', 'IndexError', 'AttributeError', 'RuntimeError',
  'NotImplementedError', 'StopIteration', 'OSError', 'IOError', 'FileNotFoundError', 'PermissionError',
  'ImportError', 'ModuleNotFoundError', 'ZeroDivisionError', 'AssertionError', 'NameError',
  'UnboundLocalError', 'MemoryError', 'RecursionError', 'TimeoutError', 'True', 'False', 'None',
  'self', 'cls', 'object', 'dataclass', 'field', 'abstractmethod', 'Enum', 'IntEnum', 'auto',
  'Optional', 'Union', 'List', 'Dict', 'Set', 'Tuple', 'Callable', 'Any', 'Iterable', 'Iterator',
  'Sequence', 'Mapping', 'MutableMapping', 'TypeVar', 'Generic', 'Protocol', 'Literal', 'Final',
]);

const TS_BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'void', 'null', 'undefined', 'object',
  'bigint', 'symbol', 'true', 'false', 'this',
]);

function enclosingCallableForOffset(file: IndexedFile, offset: number): IndexedSymbol | undefined {
  let best: IndexedSymbol | undefined;
  let bestSpan = Infinity;
  for (const s of file.symbols) {
    if (!CALLABLE_KINDS.has(s.kind)) continue;
    if (s.start > offset || offset >= s.end) continue;
    const span = s.end - s.start;
    if (span < bestSpan) { bestSpan = span; best = s; }
  }
  return best;
}

function enclosingClassForOffset(file: IndexedFile, offset: number): IndexedSymbol | undefined {
  let best: IndexedSymbol | undefined;
  let bestSpan = Infinity;
  for (const s of file.symbols) {
    if (s.kind !== 'class') continue;
    if (s.start > offset || offset >= s.end) continue;
    const span = s.end - s.start;
    if (span < bestSpan) { bestSpan = span; best = s; }
  }
  return best;
}

function indexRefsWithCallers(index: CodeIndex): void {
  for (const file of index.files) {
    for (const ref of file.refs) {
      const caller = enclosingCallableForOffset(file, ref.start);
      ref.callerId = caller?.id;
      if (caller) ref.enclosingId = caller.id;
      if (!ref.scopeId) {
        const scope = file.scopes.find((s) => s.start <= ref.start && ref.start < s.end);
        if (scope) ref.scopeId = scope.id;
      }
    }
  }
}

function lookupLexical(
  index: CodeIndex,
  file: IndexedFile,
  name: string,
  scopeId: string | undefined,
): { symbols: IndexedSymbol[]; scopeId: string } | null {
  let scope = scopeId ? file.scopeById.get(scopeId) : undefined;
  if (!scope) scope = file.scopeById.get(file.moduleScopeId);
  const visited = new Set<string>();
  while (scope) {
    if (visited.has(scope.id)) break;
    visited.add(scope.id);
    const map = file.scopeSymbols.get(scope.id);
    const list = map?.get(name);
    if (list && list.length) {
      if (scope.kind === 'class' || scope.kind === 'interface') {
        // Members are not lexical bindings; only type parameters are visible.
        const typeParams = list.filter((s) => s.kind === 'type-parameter');
        if (typeParams.length) return { symbols: typeParams, scopeId: scope.id };
      } else {
        return { symbols: list, scopeId: scope.id };
      }
    }
    scope = scope.parentId ? file.scopeById.get(scope.parentId) : undefined;
  }
  return null;
}

function resolveImportSymbol(index: CodeIndex, file: IndexedFile, sym: IndexedSymbol): {
  status: 'resolved' | 'external' | 'unresolved';
  symbolId?: string;
  reason?: string;
} {
  const target = sym.importTarget ?? resolveImportBinding(index, file, sym);
  if (target.status === 'local' && target.symbolId) {
    const targetSym = index.symbolById.get(target.symbolId);
    const id = targetSym?.implementationId ?? target.symbolId;
    return { status: 'resolved', symbolId: id };
  }
  if (target.status === 'namespace') return { status: 'resolved', symbolId: sym.id };
  if (target.status === 'external') return { status: 'external', reason: target.reason };
  return { status: 'unresolved', reason: target.reason ?? 'import could not be resolved' };
}

function resolveCandidates(index: CodeIndex, file: IndexedFile, candidates: IndexedSymbol[]): {
  targetId?: string;
  targetIds?: string[];
  resolution: Resolution;
  reason?: string;
} {
  if (!candidates.length) return { resolution: 'unresolved' };
  const ids: string[] = [];
  let unresolvedReason: string | undefined;
  let externalReason: string | undefined;
  for (const cand of candidates) {
    if (cand.kind === 'import') {
      const res = resolveImportSymbol(index, file, cand);
      if (res.status === 'resolved' && res.symbolId) ids.push(res.symbolId);
      else if (res.status === 'external') externalReason = res.reason;
      else unresolvedReason = res.reason;
      continue;
    }
    const id = cand.implementationId ?? cand.id;
    ids.push(id);
  }
  if (!ids.length) {
    if (externalReason) return { resolution: 'external', reason: externalReason };
    return { resolution: 'unresolved', reason: unresolvedReason ?? 'symbol could not be resolved' };
  }
  const unique = [...new Set(ids)];
  const targetSyms = unique.map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s);
  if (targetSyms.some((s) => s.duplicate)) {
    return {
      targetId: unique[0], targetIds: unique,
      resolution: 'ambiguous',
      reason: `"${targetSyms[0]?.name ?? 'symbol'}" has multiple declarations in the same scope`,
    };
  }
  if (unique.length === 1) {
    return { targetId: unique[0], targetIds: unique, resolution: 'resolved' };
  }
  // Legitimate merge group (interface/namespace/enum) or overload signatures.
  const merged = targetSyms.every((s) => s.mergedWith?.length || s.isOverload || s.implementationId || s.overloadIds?.length);
  return {
    targetId: unique[0], targetIds: unique,
    resolution: merged ? 'resolved' : 'ambiguous',
    ...(merged ? {} : { reason: `"${targetSyms[0]?.name ?? 'symbol'}" resolves ambiguously` }),
  };
}

interface MemberResolution {
  status: 'resolved' | 'external' | 'unresolved' | 'ambiguous' | 'namespace';
  symbolId?: string;
  file?: string;
  reason?: string;
}

function namespaceMember(index: CodeIndex, file: IndexedFile, ns: IndexedSymbol, property: string): MemberResolution {
  const child = file.symbols.find((s) => s.parentId === ns.id && s.name === property && !s.implementationId);
  if (child) return { status: 'resolved', symbolId: child.id };
  // Namespace symbols might be references whose merged declarations live elsewhere.
  if (ns.mergedWith?.length) {
    for (const id of ns.mergedWith) {
      const other = index.symbolById.get(id);
      if (!other) continue;
      const otherFile = index.fileByPath.get(other.file);
      if (!otherFile) continue;
      const res = namespaceMember(index, otherFile, other, property);
      if (res.status === 'resolved') return res;
    }
  }
  return { status: 'unresolved', reason: `namespace ${ns.qualifiedName ?? ns.name} has no member "${property}"` };
}

function classMember(
  index: CodeIndex,
  file: IndexedFile,
  cls: IndexedSymbol,
  property: string,
  seen: Set<string> = new Set(),
): MemberResolution {
  if (seen.has(cls.id)) return { status: 'unresolved', reason: `circular base class while resolving "${property}"` };
  seen.add(cls.id);
  const direct = file.symbols.find((s) => s.parentId === cls.id && s.name === property && s.kind !== 'constructor');
  if (direct) return { status: 'resolved', symbolId: direct.implementationId ?? direct.id };
  // Interface members are part of class shape? check merged interfaces? skip.
  const bases = cls.extendsNames ?? [];
  for (const baseName of bases) {
    const clean = baseName.split('<')[0]!.trim();
    if (!clean) continue;
    const baseSym = resolveTypeName(index, file, clean, cls.scopeId, seen);
    if (!baseSym) continue;
    if (baseSym.status === 'resolved' && baseSym.symbolId) {
      const base = index.symbolById.get(baseSym.symbolId);
      const baseFile = base ? index.fileByPath.get(base.file) : undefined;
      if (base && baseFile && base.kind === 'class') {
        const found = classMember(index, baseFile, base, property, seen);
        if (found.status === 'resolved') return found;
      }
    } else if (baseSym.status === 'external') {
      return { status: 'external', reason: `member "${property}" may come from external base class "${clean}" (${baseSym.reason ?? ''})` };
    }
  }
  return { status: 'unresolved', reason: `class ${cls.qualifiedName ?? cls.name} has no member "${property}"` };
}

function enumMember(index: CodeIndex, file: IndexedFile, en: IndexedSymbol, property: string): MemberResolution {
  const member = file.symbols.find((s) => s.parentId === en.id && s.name === property && s.kind === 'enum-member');
  if (member) return { status: 'resolved', symbolId: member.id };
  return { status: 'unresolved', reason: `enum ${en.name} has no member "${property}"` };
}

function resolveTypeName(
  index: CodeIndex,
  file: IndexedFile,
  typeName: string,
  scopeId: string | undefined,
  seen: Set<string> = new Set(),
): { status: 'resolved' | 'external' | 'unresolved'; symbolId?: string; file?: string; reason?: string } {
  const clean = typeName.trim();
  if (!clean) return { status: 'unresolved', reason: 'empty type name' };
  if (TS_BUILTIN_TYPES.has(clean) || PY_BUILTINS.has(clean)) {
    return { status: 'external', reason: `builtin type "${clean}"` };
  }
  const parts = clean.split('.');
  const baseName = parts[0]!;
  const found = lookupLexical(index, file, baseName, scopeId);
  if (!found) {
    if (JS_GLOBALS.has(baseName)) return { status: 'external', reason: `builtin/global type "${baseName}"` };
    return { status: 'unresolved', reason: `type "${clean}" is not declared in scope` };
  }
  let baseSym: IndexedSymbol | undefined;
  for (const cand of found.symbols) {
    if (cand.kind === 'import') {
      const res = resolveImportSymbol(index, file, cand);
      if (res.status === 'external') return { status: 'external', reason: res.reason };
      if (res.status === 'resolved' && res.symbolId) {
        const t = index.symbolById.get(res.symbolId);
        if (t) { baseSym = t; break; }
      }
    } else {
      baseSym = found.symbols.find((s) => !s.implementationId) ?? cand;
      break;
    }
  }
  if (!baseSym) return { status: 'unresolved', reason: `type "${clean}" could not be resolved` };
  if (parts.length === 1) return { status: 'resolved', symbolId: baseSym.id };
  // Qualified type name: follow namespace/namespace-import chain.
  let current: IndexedSymbol | undefined = baseSym;
  let currentFile = file;
  for (let i = 1; i < parts.length; i += 1) {
    if (!current) return { status: 'unresolved', reason: `type "${clean}" could not be resolved` };
    const prop = parts[i]!;
    if (current.kind === 'import') {
      const target = current.importTarget;
      if (target?.status === 'namespace' && target.file) {
        const tf = index.fileByPath.get(target.file);
        if (!tf) return { status: 'unresolved', reason: `namespace module ${target.file} is not indexed` };
        const exp = lookupExport(index, tf, prop, new Set());
        if (exp.status === 'found' && exp.symbolId) { current = index.symbolById.get(exp.symbolId); currentFile = tf; continue; }
        return { status: 'unresolved', reason: exp.reason ?? `export "${prop}" not found` };
      }
      if (target?.status === 'local' && target.symbolId) {
        current = index.symbolById.get(target.symbolId);
        continue;
      }
      return { status: 'unresolved', reason: target?.reason ?? 'import could not be resolved' };
    }
    if (current.kind === 'namespace') {
      const res = namespaceMember(index, currentFile, current, prop);
      if (res.status === 'resolved' && res.symbolId) { current = index.symbolById.get(res.symbolId); continue; }
      return { status: 'unresolved', reason: res.reason };
    }
    if (current.kind === 'class' || current.kind === 'interface') {
      const res = classMember(index, currentFile, current, prop, seen);
      if (res.status === 'resolved' && res.symbolId) { current = index.symbolById.get(res.symbolId); continue; }
      return { status: 'unresolved', reason: res.reason };
    }
    return { status: 'unresolved', reason: `"${current.name}" has no member "${prop}"` };
  }
  return { status: 'resolved', symbolId: current?.id };
}

function calleeName(expr: ValueExpr | undefined): string | null {
  if (!expr) return null;
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind === 'member') return expr.property;
  if (expr.kind === 'call' || expr.kind === 'new') return calleeName(expr.callee);
  return null;
}

function receiverClassFromType(index: CodeIndex, file: IndexedFile, sym: IndexedSymbol): IndexedSymbol | undefined {
  const rawType = sym.declaredType;
  if (rawType) {
    // Take the head type of a union/intersection/generic; `Foo<T> | null` -> Foo.
    const first = rawType.split(/[|&]/)[0]!.trim();
    const head = first.replace(/<[\s\S]*?>$/, '').split('[')[0]!.trim();
    if (head && !/^(?:null|undefined|None|Optional|Union|Any|unknown|any)$/.test(head)) {
      const res = resolveTypeName(index, file, head, sym.scopeId);
      if (res.status === 'resolved' && res.symbolId) {
        const t = index.symbolById.get(res.symbolId);
        if (t && (t.kind === 'class' || t.kind === 'interface')) return t;
      }
    }
  }
  const expr = sym.initExpr;
  if (expr) {
    if (expr.kind === 'new') {
      const name = calleeName(expr.callee);
      if (name) {
        const res = resolveTypeName(index, file, name, sym.scopeId);
        if (res.status === 'resolved' && res.symbolId) {
          const t = index.symbolById.get(res.symbolId);
          if (t) return t;
        }
      }
    }
    if (expr.kind === 'call') {
      // Python/JS constructor call `Foo()` assigned to a variable.
      const name = calleeName(expr.callee);
      if (name) {
        const res = resolveTypeName(index, file, name, sym.scopeId);
        if (res.status === 'resolved' && res.symbolId) {
          const t = index.symbolById.get(res.symbolId);
          if (t && t.kind === 'class') return t;
        }
      }
    }
    if (expr.kind === 'ident') {
      const found = lookupLexical(index, file, expr.name, sym.scopeId);
      const other = found ? pickDeclaration(found.symbols) : undefined;
      if (other && other.id !== sym.id) return receiverClassFromType(index, file, other);
    }
  }
  return undefined;
}

function memberOnSymbol(
  index: CodeIndex,
  file: IndexedFile,
  sym: IndexedSymbol,
  property: string,
  scopeId: string | undefined,
  seen: Set<string> = new Set(),
): MemberResolution {
  if (sym.kind === 'import') {
    const target = sym.importTarget ?? resolveImportBinding(index, file, sym);
    if (target.status === 'namespace' && target.file) {
      const tf = index.fileByPath.get(target.file);
      if (!tf) return { status: 'unresolved', reason: `namespace module ${target.file} is not indexed` };
      const exp = lookupExport(index, tf, property, new Set());
      if (exp.status === 'found' && exp.symbolId) return { status: 'resolved', symbolId: exp.symbolId };
      if (exp.status === 'namespace' && exp.file) return { status: 'namespace', file: exp.file };
      if (exp.status === 'external') return { status: 'external', reason: exp.reason };
      if (exp.status === 'ambiguous') return { status: 'ambiguous', reason: exp.reason };
      return { status: 'unresolved', reason: exp.reason ?? `"${property}" is not exported by ${target.file}` };
    }
    if (target.status === 'local' && target.symbolId) {
      const t = index.symbolById.get(target.symbolId);
      if (t) {
        const tf = index.fileByPath.get(t.file) ?? file;
        return memberOnSymbol(index, tf, t, property, t.scopeId, seen);
      }
    }
    if (target.status === 'external') return { status: 'external', reason: target.reason };
    return { status: 'unresolved', reason: target.reason ?? 'import could not be resolved' };
  }
  if (sym.kind === 'namespace') return namespaceMember(index, file, sym, property);
  if (sym.kind === 'enum') return enumMember(index, file, sym, property);
  if (sym.kind === 'class' || sym.kind === 'interface') return classMember(index, file, sym, property, seen);
  if (sym.kind === 'property' || sym.kind === 'method') {
    // A property whose declared type is a class exposes that class's members.
    const cls = receiverClassFromType(index, file, sym);
    if (cls) {
      const cf = index.fileByPath.get(cls.file) ?? file;
      return classMember(index, cf, cls, property, seen);
    }
  }
  if (sym.kind === 'variable' || sym.kind === 'constant' || sym.kind === 'parameter') {
    const cls = receiverClassFromType(index, file, sym);
    if (cls) {
      const cf = index.fileByPath.get(cls.file) ?? file;
      return classMember(index, cf, cls, property, seen);
    }
    if (sym.declaredType || sym.initExpr) {
      return { status: 'unresolved', reason: `receiver type of "${sym.name}" is not statically known to have member "${property}"` };
    }
    return { status: 'unresolved', reason: `receiver "${sym.name}" has an unknown type (no declaration or constructor found)` };
  }
  return { status: 'unresolved', reason: `${sym.kind} "${sym.name}" has no static member "${property}"` };
}

function resolveMember(index: CodeIndex, file: IndexedFile, ref: IndexedRef): void {
  const info = ref.member;
  if (!info) return;
  const property = info.property;
  if (!info.chain.length) {
    ref.resolution = 'unresolved';
    ref.reason = `receiver of "${property}" is an expression whose type is not statically known`;
    return;
  }
  const base = info.chain[0]!;
  const rest = info.chain.slice(1);
  let currentFile = file;
  let currentSym: IndexedSymbol | undefined;
  let currentModuleFile: string | undefined;

  if (base === 'this' || base === 'self' || base === 'cls') {
    const cls = enclosingClassForOffset(file, ref.start)
      ?? (ref.callerId ? (() => {
        const caller = index.symbolById.get(ref.callerId!);
        return caller?.ownerClassId ? index.symbolById.get(caller.ownerClassId) : undefined;
      })() : undefined);
    if (!cls || cls.kind !== 'class') {
      ref.resolution = 'unresolved';
      ref.reason = `"${base}" is not inside a class whose members are known`;
      return;
    }
    currentSym = cls;
  } else if (base === 'super') {
    const cls = enclosingClassForOffset(file, ref.start);
    const baseName = cls?.extendsNames?.[0]?.split('<')[0]?.trim();
    if (!cls || !baseName) {
      ref.resolution = 'unresolved';
      ref.reason = 'super has no resolvable base class';
      return;
    }
    const baseRes = resolveTypeName(index, file, baseName, cls.scopeId);
    if (baseRes.status !== 'resolved' || !baseRes.symbolId) {
      ref.resolution = baseRes.status === 'external' ? 'external' : 'unresolved';
      ref.reason = baseRes.reason ?? `base class "${baseName}" could not be resolved`;
      return;
    }
    currentSym = index.symbolById.get(baseRes.symbolId);
  } else {
    const found = lookupLexical(index, file, base, ref.scopeId);
    if (!found) {
      if (file.lang === 'python' && PY_BUILTINS.has(base)) {
        ref.resolution = 'external';
        ref.reason = `"${base}" is a Python builtin`;
      } else if (file.lang !== 'python' && JS_GLOBALS.has(base)) {
        ref.resolution = 'external';
        ref.reason = `"${base}" is a JavaScript runtime/global API`;
      } else {
        ref.resolution = 'unresolved';
        ref.reason = `base "${base}" is not declared in scope`;
      }
      return;
    }
    const candidate = pickDeclaration(found.symbols);
    if (!candidate) {
      ref.resolution = 'unresolved';
      ref.reason = `base "${base}" could not be resolved`;
      return;
    }
    if (candidate.kind === 'import') {
      const target = candidate.importTarget ?? resolveImportBinding(index, file, candidate);
      if (target.status === 'namespace' && target.file) {
        currentModuleFile = target.file;
      } else if (target.status === 'local' && target.symbolId) {
        currentSym = index.symbolById.get(target.symbolId);
      } else if (target.status === 'external') {
        ref.resolution = 'external';
        ref.reason = `"${base}" is an external import: ${target.reason ?? target.specifier}`;
        return;
      } else {
        ref.resolution = 'unresolved';
        ref.reason = target.reason ?? `import "${base}" could not be resolved`;
        return;
      }
    } else {
      currentSym = candidate;
    }
  }

  // Walk intermediate chain segments.
  for (const seg of rest) {
    if (currentModuleFile) {
      const tf = index.fileByPath.get(currentModuleFile);
      if (!tf) { ref.resolution = 'unresolved'; ref.reason = `module ${currentModuleFile} is not indexed`; return; }
      const exp = lookupExport(index, tf, seg, new Set());
      if (exp.status === 'found' && exp.symbolId) { currentSym = index.symbolById.get(exp.symbolId); currentFile = tf; currentModuleFile = undefined; continue; }
      if (exp.status === 'namespace' && exp.file) { currentModuleFile = exp.file; continue; }
      ref.resolution = exp.status === 'external' ? 'external' : (exp.status === 'ambiguous' ? 'ambiguous' : 'unresolved');
      ref.reason = exp.reason ?? `"${seg}" is not exported by ${tf.path}`;
      return;
    }
    if (!currentSym) { ref.resolution = 'unresolved'; ref.reason = `member chain "${info.objectText}" could not be resolved`; return; }
    const res = memberOnSymbol(index, currentFile, currentSym, seg, ref.scopeId);
    if (res.status === 'resolved' && res.symbolId) {
      currentSym = index.symbolById.get(res.symbolId);
      currentFile = currentSym ? (index.fileByPath.get(currentSym.file) ?? currentFile) : currentFile;
      continue;
    }
    if (res.status === 'namespace' && res.file) { currentModuleFile = res.file; currentSym = undefined; continue; }
    ref.resolution = res.status === 'external' ? 'external' : (res.status === 'ambiguous' ? 'ambiguous' : 'unresolved');
    ref.reason = res.reason ?? `member "${seg}" could not be resolved`;
    return;
  }

  // Final property lookup.
  if (currentModuleFile) {
    const tf = index.fileByPath.get(currentModuleFile);
    if (!tf) { ref.resolution = 'unresolved'; ref.reason = `module ${currentModuleFile} is not indexed`; return; }
    const exp = lookupExport(index, tf, property, new Set());
    if (exp.status === 'found' && exp.symbolId) {
      const sym = index.symbolById.get(exp.symbolId);
      ref.resolution = 'resolved';
      ref.targetId = sym?.implementationId ?? exp.symbolId;
      ref.targetIds = [ref.targetId];
      return;
    }
    if (exp.status === 'namespace' && exp.file) {
      // A namespace/module object, not a single symbol; keep the export entry's file.
      ref.resolution = 'resolved';
      ref.targetId = null;
      ref.reason = `"${property}" is a module namespace from ${exp.file}`;
      return;
    }
    ref.resolution = exp.status === 'external' ? 'external' : (exp.status === 'ambiguous' ? 'ambiguous' : 'unresolved');
    ref.reason = exp.reason ?? `"${property}" is not exported by ${tf.path}`;
    return;
  }
  if (!currentSym) { ref.resolution = 'unresolved'; ref.reason = `member "${property}" could not be resolved`; return; }
  const res = memberOnSymbol(index, currentFile, currentSym, property, ref.scopeId);
  if (res.status === 'resolved' && res.symbolId) {
    const target = index.symbolById.get(res.symbolId);
    const id = target?.implementationId ?? res.symbolId;
    ref.resolution = 'resolved';
    ref.targetId = id;
    ref.targetIds = [id];
    return;
  }
  if (res.status === 'namespace' && res.file) {
    ref.resolution = 'resolved';
    ref.targetId = null;
    ref.reason = `"${property}" is a module namespace from ${res.file}`;
    return;
  }
  ref.resolution = res.status === 'external' ? 'external' : (res.status === 'ambiguous' ? 'ambiguous' : 'unresolved');
  ref.reason = res.reason ?? `member "${property}" could not be resolved`;
}

function resolveReferences(index: CodeIndex): void {
  for (const file of index.files) {
    for (const ref of file.refs) {
      if (ref.kind === 'property' || (ref.kind === 'call' && ref.member) || (ref.kind === 'type' && ref.member)) {
        resolveMember(index, file, ref);
        continue;
      }
      // Direct identifier reference (including declarations of imports etc).
      if (ref.isType && TS_BUILTIN_TYPES.has(ref.name)) {
        ref.resolution = 'external';
        ref.reason = `builtin type "${ref.name}"`;
        continue;
      }
      const found = lookupLexical(index, file, ref.name, ref.scopeId);
      if (!found) {
        if (file.lang === 'python' ? PY_BUILTINS.has(ref.name) : JS_GLOBALS.has(ref.name)) {
          ref.resolution = 'external';
          ref.reason = `${file.lang === 'python' ? 'Python builtin' : 'JavaScript runtime/global API'} "${ref.name}"`;
        } else {
          ref.resolution = 'unresolved';
          ref.reason = `no declaration named "${ref.name}" was found in the enclosing scopes or imports`;
        }
        continue;
      }
      const res = resolveCandidates(index, file, found.symbols);
      ref.resolution = res.resolution;
      ref.targetId = res.targetId ?? null;
      if (res.targetIds) ref.targetIds = res.targetIds;
      if (res.reason) ref.reason = res.reason;
    }
  }
}

/* ------------------------------ value extraction -------------------------- */

interface EvalResult {
  status: 'literal' | 'derived' | 'depends' | 'unknown';
  kind?: ValueInfo['kind'];
  value?: unknown;
  text?: string;
  reason?: string;
  derivation?: string[];
}

function formatLiteral(kind: ValueInfo['kind'] | undefined, value: unknown): string {
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'bigint') return `${String(value)}n`;
  if (kind === 'null') return 'null';
  if (kind === 'array' || kind === 'object') return JSON.stringify(value);
  return String(value);
}

function valueOfLiteral(expr: Extract<ValueExpr, { kind: 'literal' }>): EvalResult {
  const kind: ValueInfo['kind'] = expr.lit === 'bigint' ? 'bigint' : expr.lit;
  return {
    status: 'literal',
    kind,
    value: expr.value,
    text: expr.lit === 'string' ? JSON.stringify(String(expr.value)) : (expr.lit === 'bigint' ? `${String(expr.value)}n` : String(expr.value)),
  };
}

function isPrimitive(v: unknown): v is number | string | boolean | bigint | null {
  return v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'bigint';
}

function primitiveType(v: unknown): ValueInfo['kind'] | undefined {
  if (typeof v === 'number') return 'number';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'bigint') return 'bigint';
  if (v === null) return 'null';
  return undefined;
}

function tryEvalBinary(op: string, a: EvalResult, b: EvalResult): EvalResult {
  if (a.kind === 'array' || a.kind === 'object' || b.kind === 'array' || b.kind === 'object') {
    return { status: 'unknown', reason: `operator "${op}" on aggregate values is not statically evaluated` };
  }
  const av = a.value;
  const bv = b.value;
  const numOps = new Set(['+', '-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>', '//']);
  if (!numOps.has(op) && !['==', '!=', '===', '!==', '<', '<=', '>', '>=', '&&', '||', '??', 'and', 'or', 'in', 'not in', 'is', 'is not'].includes(op)) {
    return { status: 'unknown', reason: `operator "${op}" is not evaluated` };
  }
  const combinedDerivation = [...(a.derivation ?? []), ...(b.derivation ?? [])];
  const base = (extra: Partial<EvalResult>): EvalResult => ({
    ...extra,
    status: extra.status ?? 'unknown',
    derivation: combinedDerivation,
  });
  // Logical short-circuit operators.
  if (op === '&&' || op === 'and' || op === '||' || op === 'or' || op === '??') {
    if (!isPrimitive(av) || !isPrimitive(bv)) return base({ status: 'unknown', reason: `operator "${op}" requires runtime truthiness` });
    const truthy = (v: unknown): boolean => !(v === null || v === false || v === 0 || v === 0n || v === '' || (typeof v === 'number' && Number.isNaN(v)));
    if (op === '??') return base({ status: 'derived', ...(av === null ? { kind: b.kind, value: bv, text: formatLiteral(b.kind, bv) } : { kind: a.kind, value: av, text: formatLiteral(a.kind, av) }) });
    if (op === '&&' || op === 'and') {
      return truthy(av)
        ? base({ status: 'derived', ...(b.kind ? { kind: b.kind, value: bv, text: formatLiteral(b.kind, bv) } : { value: bv, text: String(bv) }) })
        : base({ status: 'derived', ...(a.kind ? { kind: a.kind, value: av, text: formatLiteral(a.kind, av) } : { value: av, text: String(av) }) });
    }
    return truthy(av)
      ? base({ status: 'derived', ...(a.kind ? { kind: a.kind, value: av, text: formatLiteral(a.kind, av) } : { value: av, text: String(av) }) })
      : base({ status: 'derived', ...(b.kind ? { kind: b.kind, value: bv, text: formatLiteral(b.kind, bv) } : { value: bv, text: String(bv) }) });
  }
  // Comparisons/equality apply to every primitive pair and must run before
  // the numeric arithmetic switch, which otherwise intercepts `>`/`<`/`==`.
  if (['==', '!=', '===', '!==', '<', '<=', '>', '>='].includes(op)) {
    if (!isPrimitive(av) || !isPrimitive(bv)) return base({ status: 'unknown', reason: `comparison "${op}" on non-literal values` });
    let result: boolean;
    switch (op) {
      case '==': result = av == bv; break; // eslint-disable-line eqeqeq
      case '!=': result = av != bv; break; // eslint-disable-line eqeqeq
      case '===': result = av === bv; break;
      case '!==': result = av !== bv; break;
      case '<': result = (av as any) < (bv as any); break;
      case '<=': result = (av as any) <= (bv as any); break;
      case '>': result = (av as any) > (bv as any); break;
      default: result = (av as any) >= (bv as any); break;
    }
    return base({ status: 'derived', kind: 'boolean', value: result, text: String(result) });
  }
  // `+` with strings (or string + primitive) is a JS/Python string concatenation.
  if (op === '+' && (typeof av === 'string' || typeof bv === 'string')) {
    if (!isPrimitive(av) || !isPrimitive(bv)) return base({ status: 'depends', reason: 'string concatenation with a non-literal operand requires evaluation' });
    const value = `${String(av)}${String(bv)}`;
    return base({ status: 'derived', kind: 'string', value, text: JSON.stringify(value) });
  }
  if (op === '+' && typeof av === 'bigint' && typeof bv === 'number') return base({ status: 'unknown', reason: 'mixing BigInt and Number throws at runtime' });
  if (op === '+' && typeof av === 'number' && typeof bv === 'bigint') return base({ status: 'unknown', reason: 'mixing Number and BigInt throws at runtime' });
  const bothBig = typeof av === 'bigint' && typeof bv === 'bigint';
  if (typeof av === 'number' && typeof bv === 'number') {
    let value: number;
    switch (op) {
      case '+': value = av + bv; break;
      case '-': value = av - bv; break;
      case '*': value = av * bv; break;
      case '/': if (bv === 0) return base({ status: 'unknown', reason: 'division by zero' }); value = av / bv; break;
      case '//': if (bv === 0) return base({ status: 'unknown', reason: 'division by zero' }); value = Math.floor(av / bv); break;
      case '%': if (bv === 0) return base({ status: 'unknown', reason: 'modulo by zero' }); value = av % bv; break;
      case '**': value = av ** bv; break;
      case '|': value = av | bv; break;
      case '&': value = av & bv; break;
      case '^': value = av ^ bv; break;
      case '<<': value = av << bv; break;
      case '>>': value = av >> bv; break;
      case '>>>': value = av >>> bv; break;
      default: return base({ status: 'unknown', reason: `operator "${op}" is not evaluated for numbers` });
    }
    if (!Number.isFinite(value)) return base({ status: 'unknown', reason: 'arithmetic result is not a finite number' });
    return base({ status: 'derived', kind: 'number', value, text: String(value) });
  }
  if (bothBig) {
    let value: bigint;
    switch (op) {
      case '+': value = av + bv; break;
      case '-': value = av - bv; break;
      case '*': value = av * bv; break;
      case '/': if (bv === 0n) return base({ status: 'unknown', reason: 'division by zero' }); value = av / bv; break;
      case '%': if (bv === 0n) return base({ status: 'unknown', reason: 'modulo by zero' }); value = av % bv; break;
      case '**': value = av ** bv; break;
      case '|': value = av | bv; break;
      case '&': value = av & bv; break;
      case '^': value = av ^ bv; break;
      case '<<': value = av << bv; break;
      case '>>': value = av >> bv; break;
      default: return base({ status: 'unknown', reason: `operator "${op}" is not evaluated for BigInt` });
    }
    return base({ status: 'derived', kind: 'bigint', value, text: `${value}n` });
  }
  if (op === 'is' || op === 'is not') {
    if (!isPrimitive(av) || !isPrimitive(bv)) return base({ status: 'unknown', reason: 'identity comparison requires runtime evaluation' });
    const result = op === 'is' ? av === bv : av !== bv;
    return base({ status: 'derived', kind: 'boolean', value: result, text: String(result) });
  }
  if (op === 'in' || op === 'not in') {
    if ((typeof av === 'string' && typeof bv === 'string')) {
      const result = op === 'in' ? bv.includes(av) : !bv.includes(av);
      return base({ status: 'derived', kind: 'boolean', value: result, text: String(result) });
    }
    return base({ status: 'unknown', reason: `membership "${op}" on non-string values` });
  }
  return base({ status: 'unknown', reason: `operator "${op}" on these operand types` });
}

function evalExpr(
  index: CodeIndex,
  file: IndexedFile,
  ctxSym: IndexedSymbol,
  expr: ValueExpr,
  stack: Set<string>,
): EvalResult {
  switch (expr.kind) {
    case 'literal':
      return valueOfLiteral(expr);
    case 'opaque':
      return { status: 'depends', reason: expr.reason };
    case 'ident': {
      if (expr.name === 'undefined') return { status: 'depends', reason: 'the value undefined is not a serialisable literal' };
      if (expr.name === 'NaN' || expr.name === 'Infinity') return { status: 'derived', kind: 'number', value: expr.name === 'NaN' ? NaN : Infinity, text: expr.name };
      const found = lookupLexical(index, file, expr.name, ctxSym.scopeId);
      if (!found) {
        if (PY_BUILTINS.has(expr.name) || JS_GLOBALS.has(expr.name)) {
          return { status: 'depends', reason: `"${expr.name}" is a runtime/builtin symbol, not a local constant` };
        }
        return { status: 'unknown', reason: `identifier "${expr.name}" is not declared in scope` };
      }
      const cand = pickDeclaration(found.symbols);
      if (!cand) return { status: 'unknown', reason: `identifier "${expr.name}" could not be resolved` };
      if (cand.duplicate) return { status: 'unknown', reason: `identifier "${expr.name}" has multiple declarations in the same scope` };
      if (cand.id === ctxSym.id || stack.has(cand.id)) {
        return { status: 'unknown', reason: `circular constant reference through "${cand.name}"` };
      }
      if (cand.kind === 'import') {
        const res = resolveImportSymbol(index, file, cand);
        if (res.status === 'resolved' && res.symbolId) {
          const target = index.symbolById.get(res.symbolId);
          if (!target) return { status: 'unknown', reason: `import "${cand.name}" target is missing` };
          if (target.kind === 'import') return { status: 'unknown', reason: `import "${cand.name}" resolves to another import binding` };
          const tf = index.fileByPath.get(target.file) ?? file;
          stack.add(cand.id);
          try {
            const info = valueForSymbol(index, tf, target, stack);
            const site = `${target.name} at ${target.file}:${target.line}:${target.column}`;
            return {
              status: info.status === 'literal' || info.status === 'derived' ? 'derived' : (info.status === 'depends' ? 'depends' : 'unknown'),
              ...(info.kind ? { kind: info.kind } : {}),
              ...(info.value !== undefined ? { value: info.value } : {}),
              ...(info.text ? { text: info.text } : {}),
              ...(info.reason ? { reason: info.reason } : {}),
              derivation: [`imported from ${site}`, ...(info.derivation ?? [])],
            };
          } finally {
            stack.delete(cand.id);
          }
        }
        if (res.status === 'external') return { status: 'unknown', reason: res.reason ?? `"${cand.name}" is an external import` };
        return { status: 'unknown', reason: res.reason ?? `import "${cand.name}" could not be resolved` };
      }
      const cf = index.fileByPath.get(cand.file) ?? file;
      stack.add(cand.id);
      try {
        const info = valueForSymbol(index, cf, cand, stack);
        const site = `${cand.name} at ${cand.file}:${cand.line}:${cand.column}`;
        const derivedStatus: EvalResult['status'] = info.status === 'literal' || info.status === 'derived'
          ? 'derived'
          : (info.status === 'depends' ? 'depends' : 'unknown');
        return {
          status: derivedStatus,
          ...(info.kind ? { kind: info.kind } : {}),
          ...(info.value !== undefined ? { value: info.value } : {}),
          ...(info.text ? { text: info.text } : {}),
          ...(info.reason ? { reason: info.reason } : {}),
          derivation: [site, ...(info.derivation ?? [])],
        };
      } finally {
        stack.delete(cand.id);
      }
    }
    case 'member': {
      const objRes = evalExpr(index, file, ctxSym, expr.object, stack);
      if (objRes.status === 'depends' || objRes.status === 'unknown') {
        return { status: objRes.status, reason: objRes.reason ?? `member .${expr.property} requires runtime evaluation` };
      }
      // Enum member: `Enum.Member`.
      if (expr.object.kind === 'ident') {
        const found = lookupLexical(index, file, expr.object.name, ctxSym.scopeId);
        const base = found ? pickDeclaration(found.symbols) : undefined;
        if (base && base.kind === 'enum') {
          const ef = index.fileByPath.get(base.file) ?? file;
          const member = ef.symbols.find((s) => s.parentId === base.id && s.name === expr.property && s.kind === 'enum-member');
          if (member) {
            const info = valueForSymbol(index, ef, member, stack);
            return {
              status: info.status === 'literal' || info.status === 'derived' ? 'derived' : (info.status === 'depends' ? 'depends' : 'unknown'),
              ...(info.kind ? { kind: info.kind } : {}),
              ...(info.value !== undefined ? { value: info.value } : {}),
              ...(info.text ? { text: info.text } : {}),
              ...(info.reason ? { reason: info.reason } : {}),
              derivation: [`${base.name}.${member.name} at ${member.file}:${member.line}:${member.column}`, ...(info.derivation ?? [])],
            };
          }
        }
        if (base && base.kind === 'namespace') {
          const nf = index.fileByPath.get(base.file) ?? file;
          const child = nf.symbols.find((s) => s.parentId === base.id && s.name === expr.property);
          if (child) {
            const info = valueForSymbol(index, nf, child, stack);
            return {
              status: info.status === 'literal' || info.status === 'derived' ? 'derived' : (info.status === 'depends' ? 'depends' : 'unknown'),
              ...(info.kind ? { kind: info.kind } : {}),
              ...(info.value !== undefined ? { value: info.value } : {}),
              ...(info.text ? { text: info.text } : {}),
              ...(info.reason ? { reason: info.reason } : {}),
              derivation: [`${base.name}.${child.name} at ${child.file}:${child.line}:${child.column}`, ...(info.derivation ?? [])],
            };
          }
        }
      }
      if (objRes.kind === 'object' && objRes.value && typeof objRes.value === 'object' && !Array.isArray(objRes.value)) {
        const rec = objRes.value as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(rec, expr.property)) {
          const v = rec[expr.property];
          return {
            status: 'derived', kind: primitiveType(v), value: v, text: formatLiteral(primitiveType(v), v),
            derivation: objRes.derivation ?? [],
          };
        }
        return { status: 'unknown', reason: `property "${expr.property}" is not present in the object literal` };
      }
      return { status: 'depends', reason: `member access .${expr.property} requires runtime evaluation` };
    }
    case 'template': {
      let out = '';
      const deriv: string[] = [];
      let dependsReason: string | undefined;
      for (let i = 0; i < expr.quasis.length; i += 1) {
        out += expr.quasis[i] ?? '';
        if (i < expr.exprs.length) {
          const r = evalExpr(index, file, ctxSym, expr.exprs[i]!, stack);
          if (r.derivation) deriv.push(...r.derivation);
          if (r.status === 'literal' || r.status === 'derived') {
            if (!isPrimitive(r.value)) {
              if (r.kind === 'array' || r.kind === 'object') out += JSON.stringify(r.value);
              else dependsReason = 'template interpolation has a non-primitive value';
            } else out += String(r.value);
          } else {
            dependsReason = r.reason ?? 'template interpolation depends on runtime evaluation';
          }
        }
      }
      if (dependsReason) return { status: 'depends', reason: dependsReason, derivation: deriv };
      return { status: 'derived', kind: 'string', value: out, text: JSON.stringify(out), derivation: deriv };
    }
    case 'unary': {
      const arg = evalExpr(index, file, ctxSym, expr.arg, stack);
      if (arg.status === 'depends' || arg.status === 'unknown') return { status: arg.status, reason: arg.reason, derivation: arg.derivation };
      const v = arg.value;
      const deriv = arg.derivation ?? [];
      if (expr.op === '!') {
        if (!isPrimitive(v)) return { status: 'unknown', reason: 'logical not on a non-literal', derivation: deriv };
        const res = !(v === null || v === false || v === 0 || v === 0n || v === '');
        return { status: 'derived', kind: 'boolean', value: res, text: String(res), derivation: deriv };
      }
      if (expr.op === 'not') {
        if (!isPrimitive(v)) return { status: 'unknown', reason: 'logical not on a non-literal', derivation: deriv };
        const res = v === null || v === false || v === 0 || v === 0n || v === '';
        return { status: 'derived', kind: 'boolean', value: res, text: String(res), derivation: deriv };
      }
      if (expr.op === 'typeof') {
        if (!isPrimitive(v)) return { status: 'unknown', reason: 'typeof on a non-literal', derivation: deriv };
        const t = v === null ? 'object' : typeof v === 'bigint' ? 'bigint' : typeof v;
        return { status: 'derived', kind: 'string', value: t, text: JSON.stringify(t), derivation: deriv };
      }
      if (typeof v === 'number') {
        let res: number;
        if (expr.op === '-') res = -v;
        else if (expr.op === '+') res = +v;
        else if (expr.op === '~') res = ~v;
        else return { status: 'unknown', reason: `unary operator "${expr.op}" is not evaluated`, derivation: deriv };
        return { status: 'derived', kind: 'number', value: res, text: String(res), derivation: deriv };
      }
      if (typeof v === 'bigint') {
        if (expr.op === '-') return { status: 'derived', kind: 'bigint', value: -v, text: `${-v}n`, derivation: deriv };
        if (expr.op === '~') return { status: 'derived', kind: 'bigint', value: ~v, text: `${~v}n`, derivation: deriv };
        if (expr.op === '+') return { status: 'derived', kind: 'bigint', value: v, text: `${v}n`, derivation: deriv };
      }
      return { status: 'unknown', reason: `unary operator "${expr.op}" on ${arg.kind ?? 'value'}`, derivation: deriv };
    }
    case 'binary': {
      const left = evalExpr(index, file, ctxSym, expr.left, stack);
      const right = evalExpr(index, file, ctxSym, expr.right, stack);
      if (left.status === 'depends' || left.status === 'unknown') {
        return { status: left.status, reason: left.reason, derivation: [...(left.derivation ?? []), ...(right.derivation ?? [])] };
      }
      if (right.status === 'depends' || right.status === 'unknown') {
        return { status: right.status, reason: right.reason, derivation: [...(left.derivation ?? []), ...(right.derivation ?? [])] };
      }
      return tryEvalBinary(expr.op, left, right);
    }
    case 'conditional': {
      const test = evalExpr(index, file, ctxSym, expr.test, stack);
      if (test.status === 'depends' || test.status === 'unknown') return { status: test.status, reason: test.reason, derivation: test.derivation };
      if (!isPrimitive(test.value)) return { status: 'unknown', reason: 'conditional test is not a primitive literal' };
      const truthy = !(test.value === null || test.value === false || test.value === 0 || test.value === 0n || test.value === '');
      const branch = truthy ? expr.consequent : expr.alternate;
      const res = evalExpr(index, file, ctxSym, branch, stack);
      return {
        ...res,
        status: res.status === 'literal' ? 'derived' : res.status,
        derivation: [...(test.derivation ?? []), ...(res.derivation ?? [])],
      };
    }
    case 'array': {
      const values: unknown[] = [];
      const deriv: string[] = [];
      for (const item of expr.items) {
        const r = evalExpr(index, file, ctxSym, item, stack);
        if (r.derivation) deriv.push(...r.derivation);
        if (r.status !== 'literal' && r.status !== 'derived') return { status: r.status === 'depends' ? 'depends' : 'unknown', reason: r.reason, derivation: deriv };
        if (!isPrimitive(r.value) && r.kind !== 'array' && r.kind !== 'object') return { status: 'depends', reason: 'array element is not a literal value', derivation: deriv };
        values.push(r.value);
      }
      return { status: 'derived', kind: 'array', value: values, text: JSON.stringify(values), derivation: deriv };
    }
    case 'object': {
      const rec: Record<string, unknown> = {};
      const deriv: string[] = [];
      for (const prop of expr.properties) {
        const r = evalExpr(index, file, ctxSym, prop.value, stack);
        if (r.derivation) deriv.push(...r.derivation);
        if (r.status !== 'literal' && r.status !== 'derived') return { status: r.status === 'depends' ? 'depends' : 'unknown', reason: r.reason, derivation: deriv };
        rec[prop.key] = r.value;
      }
      return { status: 'derived', kind: 'object', value: rec, text: JSON.stringify(rec), derivation: deriv };
    }
    case 'call':
      return { status: 'depends', reason: `initializer calls a function or method; the value requires runtime evaluation` };
    case 'new':
      return { status: 'depends', reason: `initializer constructs an object with new; the value requires runtime evaluation` };
    default:
      return { status: 'unknown', reason: 'initializer expression was not analysed' };
  }
}

function valueForSymbol(index: CodeIndex, file: IndexedFile, sym: IndexedSymbol, stack: Set<string> = new Set()): ValueInfo {
  if (sym.value) return sym.value;
  if (sym.kind === 'import') {
    const res = resolveImportSymbol(index, file, sym);
    if (res.status === 'resolved' && res.symbolId && !stack.has(res.symbolId)) {
      const target = index.symbolById.get(res.symbolId);
      if (target) {
        const tf = index.fileByPath.get(target.file) ?? file;
        stack.add(sym.id);
        try {
          const info = valueForSymbol(index, tf, target, stack);
          const out: ValueInfo = {
            ...info,
            status: info.status === 'literal' ? 'derived' : info.status,
            derivation: [`imported by ${sym.file}:${sym.line}:${sym.column}`, ...(info.derivation ?? [])],
          };
          sym.value = out;
          return out;
        } finally {
          stack.delete(sym.id);
        }
      }
    }
    const out: ValueInfo = {
      status: 'depends',
      ...(sym.initializer !== undefined ? { raw: sym.initializer } : {}),
      reason: res.status === 'external'
        ? `imported from an external module (${sym.importSpecifier ?? ''}); its value is not in the indexed code`
        : (res.reason ?? `import "${sym.name}" could not be resolved`),
    };
    sym.value = out;
    return out;
  }
  if (sym.kind !== 'variable' && sym.kind !== 'constant' && sym.kind !== 'property' && sym.kind !== 'enum-member' && sym.kind !== 'parameter') {
    const out: ValueInfo = {
      status: 'not-a-value',
      ...(sym.initializer !== undefined ? { raw: sym.initializer } : {}),
      reason: `declaration is a ${sym.kind}, not a constant value`,
    };
    sym.value = out;
    return out;
  }
  if (sym.duplicate) {
    const out: ValueInfo = { status: 'unknown', ...(sym.initializer !== undefined ? { raw: sym.initializer } : {}), reason: `"${sym.name}" is declared more than once in the same scope` };
    sym.value = out;
    return out;
  }
  if (!sym.initExpr) {
    const out: ValueInfo = {
      status: 'unknown',
      ...(sym.initializer !== undefined ? { raw: sym.initializer } : {}),
      reason: sym.declaredType
        ? `binding declares type "${sym.declaredType}" but has no static initializer`
        : 'declaration has no initializer, so no value can be extracted statically',
    };
    sym.value = out;
    return out;
  }
  // Enum members without an explicit initializer auto-increment from the previous member.
  if (sym.kind === 'enum-member' && sym.initExpr && sym.initExpr.kind === 'literal' && sym.initExpr.lit === 'number') {
    const out: ValueInfo = {
      status: 'literal', kind: 'number', value: sym.initExpr.value, text: String(sym.initExpr.value),
      raw: sym.initializer,
    };
    sym.value = out;
    return out;
  }
  stack.add(sym.id);
  let res: EvalResult;
  try {
    res = evalExpr(index, file, sym, sym.initExpr, stack);
  } finally {
    stack.delete(sym.id);
  }
  const out: ValueInfo = {
    status: res.status === 'literal' ? 'literal' : res.status === 'derived' ? 'derived' : res.status === 'depends' ? 'depends' : 'unknown',
    ...(res.kind ? { kind: res.kind } : {}),
    ...(res.value !== undefined ? { value: res.value } : {}),
    ...(res.text !== undefined ? { text: res.text } : {}),
    ...(sym.initializer !== undefined ? { raw: sym.initializer } : {}),
    ...(res.reason ? { reason: res.reason } : {}),
    ...(res.derivation && res.derivation.length ? { derivation: res.derivation } : {}),
  };
  sym.value = out;
  return out;
}

function evaluateValues(index: CodeIndex): void {
  for (const file of index.files) {
    // Enum members without explicit initializers take previous + 1.
    const enumMembers = file.symbols.filter((s) => s.kind === 'enum-member');
    for (const sym of file.symbols) {
      if (sym.kind === 'enum-member' && !sym.initExpr && sym.ownerEnumId) {
        const siblings = enumMembers.filter((m) => m.ownerEnumId === sym.ownerEnumId).sort((a, b) => a.nameStart - b.nameStart);
        const idx = siblings.findIndex((m) => m.id === sym.id);
        let nextValue: number | undefined = 0;
        for (let i = 0; i <= idx; i += 1) {
          const prev = siblings[i]!;
          if (i === idx) {
            if (nextValue !== undefined) {
              sym.value = { status: 'derived', kind: 'number', value: nextValue, text: String(nextValue), reason: 'implicit enum member value (previous member + 1)' };
            } else {
              sym.value = { status: 'unknown', reason: 'implicit enum member value could not be computed because a previous member is not numeric' };
            }
            break;
          }
          if (prev.initExpr) {
            const tmpVal = valueForSymbol(index, file, prev, new Set());
            if (tmpVal.status === 'literal' || tmpVal.status === 'derived') {
              if (typeof tmpVal.value === 'number') nextValue = tmpVal.value + 1;
              else nextValue = undefined;
            } else nextValue = undefined;
          } else {
            nextValue = nextValue === undefined ? undefined : nextValue + 1;
          }
        }
      } else {
        valueForSymbol(index, file, sym, new Set());
      }
    }
  }
}

/* --------------------------- assignment annotations ------------------------ */

function annotateAssignments(index: CodeIndex): void {
  for (const file of index.files) {
    const assignByNameOffset = new Map<string, AssignmentRecord[]>();
    for (const a of (file as unknown as { assignments?: AssignmentRecord[] }).assignments ?? []) {
      // Assignment records are not kept on IndexedFile; rebuild from refs below.
      void a;
    }
    void assignByNameOffset;
  }
  // Reassignment count comes from references marked isWrite whose resolution is
  // known (the parser's assignment records are used for Python bindings that
  // were not emitted as references).
  const reassignmentsBySymbol = new Map<string, SourceLocation[]>();
  for (const file of index.files) {
    for (const ref of file.refs) {
      if (!ref.isWrite || ref.member) continue;
      if (!ref.targetId) continue;
      const list = reassignmentsBySymbol.get(ref.targetId) ?? [];
      list.push({ file: ref.file, line: ref.line, column: ref.column });
      reassignmentsBySymbol.set(ref.targetId, list);
    }
  }
  for (const sym of index.symbols) {
    const list = reassignmentsBySymbol.get(sym.id) ?? [];
    sym.assignmentCount = 1 + list.length;
    if (list.length) {
      sym.reassignedAt = list;
      // A reassigned binding has no single static value.
      if (sym.value && (sym.value.status === 'literal' || sym.value.status === 'derived')) {
        const firstText = sym.value.text;
        sym.value = {
          status: 'depends',
          ...(sym.value.kind ? { kind: sym.value.kind } : {}),
          ...(sym.value.raw !== undefined ? { raw: sym.value.raw } : {}),
          reason: `initialized to ${firstText ?? 'a static value'} but reassigned at ${list.map((l) => `${l.file}:${l.line}:${l.column}`).join(', ')}; the final value requires evaluation`,
        };
      } else if (sym.value && sym.value.status === 'unknown') {
        sym.value = {
          ...sym.value,
          status: 'depends',
          reason: `${sym.value.reason ?? 'value is not static'}; reassigned at ${list.map((l) => `${l.file}:${l.line}:${l.column}`).join(', ')}`,
        };
      }
    }
  }
}

/* ------------------------------ question parser ---------------------------- */

const KIND_WORDS = new Set([
  'function', 'fn', 'func', 'def', 'method', 'constant', 'const', 'variable', 'var', 'class', 'interface',
  'type', 'enum', 'namespace', 'module', 'symbol', 'property', 'field', 'parameter', 'export', 'import',
  '定义', '声明', '函数', '常量', '变量', '类', '接口', '类型', '枚举', '符号', '属性', '参数', '方法', '模块',
]);

const QUERY_STOPWORDS = new Set([
  'where', 'is', 'are', 'was', 'were', 'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'for', 'from',
  'by', 'with', 'and', 'or', 'what', 'which', 'who', 'whom', 'does', 'do', 'did', 'this', 'that', 'these',
  'those', 'it', 'its', 'be', 'been', 'being', 'can', 'could', 'would', 'should', 'will', 'shall',
  'defined', 'declared', 'define', 'declare', 'declaration', 'definition', 'located', 'location', 'value',
  'values', 'whats', 's', 'accept', 'accepts', 'return', 'returns', 'type', 'types', 'referenced',
  'reference', 'references', 'refer', 'refers', 'used', 'use', 'uses', 'usage', 'usages', 'call', 'calls',
  'called', 'caller', 'callers', 'callee', 'callees', 'depend', 'depends', 'dependent', 'dependents',
  'dependency', 'dependencies', 'multiple', 'locations', 'location', 'places', 'duplicate', 'declarations',
  'more', 'than', 'once', 'twice', 'implementation', 'implementations', 'resolve', 'resolves', 'resolved',
  'symbol', 'symbols', 'file', 'files', 'source', 'code', 'codebase', 'project', 'repo', 'repository',
  'find', 'show', 'list', 'tell', 'me', 'about', 'please', 'there', 'any', 'all', 'every', 'both',
  'written', 'given', 'following', 'signature', 'accepts', 'accepted', 'returns', 'returned', 'takes',
  'take', 'set', 'equal', 'equals', 'exported', 'export', 'exports', 'imported', 'import', 'imports',
  'contain', 'contains', 'inside', 'enclosing', 'containing', 'line', 'column', 'wherever', 'exists',
  'exist', 'determine', 'determined', 'statically', 'static', 'declared', 'called', 'defined',
  'functions', 'methods', 'classes', 'symbols', 'constants', 'variables', 'types', 'properties',
  'fields', 'parameters', 'arguments', 'sites', 'caller', 'callees', 'implementations', 'names',
  'declarations', 'definitions', 'occurrences', 'locations', 'places', 'times', 'does', 'do',
  'exactly', 'only', 'single', 'one', 'count', 'counts', 'number', 'each', 'these', 'those', 'get',
  'set', 'up', 'down', 'out', 'into', 'over', 'under', 'between', 'within', 'without', 'using',
  'ever', 'never', 'yes', 'no', 'ok', 'okay', 'please', 'thanks', 'tell', 'show', 'list', 'find',
  'check', 'confirm', 'determine', 'report', 'give', 'describe', 'explain', 'mention', 'called',
  'invoke', 'invokes', 'invoked', 'reference', 'references', 'referenced', 'referencing', 'usages',
  'usage', 'used', 'uses', 'use', 'dependent', 'dependents', 'dependencies', 'dependency', 'depends',
  'depend', 'impact', 'impacts', 'impacted', 'affected', 'affect', 'affects', 'change', 'changing',
  'implementation', 'implementations', 'implement', 'implements', 'resolve', 'resolves', 'resolved',
  'resolution', 'call', 'calls', 'calling', 'callee', 'callees', 'caller', 'callers', 'signature',
  'signatures', 'accept', 'accepts', 'accepted', 'return', 'returns', 'returned', 'take', 'takes',
  'taken', 'type', 'types', 'declared', 'defined', 'declaration', 'definitions', 'definition',
  'located', 'location', 'locations', 'multiple', 'many', 'several', 'more', 'than', 'once', 'twice',
  'duplicate', 'duplicates', 'export', 'exports', 'exported', 'exporting', 'import', 'imports',
  'imported', 'importing', 'source', 'sources', 'file', 'files', 'code', 'codebase', 'project',
  'repo', 'repository', 'value', 'values', 'constant', 'const', 'variable', 'var', 'function', 'fn',
  'func', 'def', 'method', 'class', 'interface', 'enum', 'namespace', 'module', 'symbol', 'property',
  'field', 'parameter', 'argument', 'argument', 'argument', 'where', 'what', 'which', 'who', 'whom',
  'whose', 'when', 'why', 'how', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do',
  'does', 'did', 'has', 'have', 'had', 'can', 'could', 'should', 'would', 'will', 'shall', 'may',
  'might', 'must', 'a', 'an', 'the', 'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them',
  'their', 'we', 'our', 'you', 'your', 'i', 'me', 'my', 'of', 'to', 'in', 'on', 'at', 'for', 'from',
  'by', 'with', 'about', 'as', 'into', 'onto', 'over', 'under', 'between', 'through', 'across',
  'against', 'during', 'before', 'after', 'above', 'below', 'up', 'down', 'out', 'off', 'and', 'or',
  'but', 'if', 'then', 'else', 'so', 'not', 'no', 'yes', 'here', 'there', 'all', 'any', 'every',
  'both', 'each', 'some', 'such', 'own', 'same', 'other', 'another', 'please', 'kindly', 'thanks',
  'thank', 'hi', 'hello', 'hey', 'ok', 'okay', 'sure', 'right', 'well', 'also', 'just', 'now', 'up',
  'dead', 'unused', 'unreferenced', 'unreachable', 'reachable', 'reachability', 'graph', 'callgraph',
  'eventually', 'ultimately', 'transitively', 'tests', 'test', 'spec', 'specs', 'covered', 'covers',
  'cover', 'covering', 'exercise', 'exercises', 'exercised', 'exercising', 'modify', 'modifies',
  'modified', 'modifying', 'editing', 'edited', 'update', 'updates', 'updated', 'updating', 'breaks',
  'break', 'changing', 'changes', 'changed', 'impact', 'impacted', 'impacts', 'affects', 'affected',
  'affecting', 'subsystem', 'subsystems', 'module', 'modules', 'assigned', 'assigns', 'assignment',
  'assignments', 'initialized', 'initialised', 'written', 'writes', 'wire', 'wired', 'source',
  'sources', 'come', 'comes', 'coming', 'flow', 'flows', 'origin', 'derived', 'transitive', 'indirect',
  'direct', 'hierarchy', 'whole', 'full', 'entire', 'database', 'data', '---',
]);

const PATH_RE = /(?:[A-Za-z0-9_@.+-]+\/)*[A-Za-z0-9_@.+-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|cc|cpp|hpp|cs|rb|php|swift|kt|kts|scala|sh|bash|zsh|lua|ex|exs|dart|vue|svelte|c)(?![A-Za-z0-9_])(?::(\d+)(?::(\d+))?)?/g;
const PATH_TEST_RE = new RegExp(PATH_RE.source);

function extractQuotedSpans(text: string): string[] {
  const out: string[] = [];
  const re = /`([^`]+)`|"([^"]+)"|'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const s = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (s) out.push(s);
  }
  return out;
}

function looksLikeSymbol(text: string): boolean {
  return /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*|#[\w$]+|::[\w$]+)$/.test(text)
    || /^[A-Za-z_$][\w$]*(?:::[A-Za-z_$][\w$]*)+$/.test(text);
}

export function looksLikeCodeQuestion(input: string): boolean {
  const q = parseCodeQuestion(input);
  return !!q && q.kind !== 'unknown';
}

export function parseCodeQuestion(input: string): CodeQuestion | null {
  const raw = String(input ?? '').replace(/@\d+@\s*$/, '').trim();
  if (!raw) return null;
  const text = raw;
  const lower = text.toLowerCase();
  const q: CodeQuestion = { raw: text, kind: 'unknown' };

  // File / line extraction.
  PATH_RE.lastIndex = 0;
  const pathMatches = [...text.matchAll(PATH_RE)];
  if (pathMatches.length) {
    const m = pathMatches[0]!;
    const full = m[0];
    const lineM = /:(\d+)(?::(\d+))?$/.exec(full);
    if (lineM) {
      q.file = full.slice(0, full.length - lineM[0].length);
      q.line = Number(lineM[1]);
      if (lineM[2]) q.column = Number(lineM[2]);
    } else {
      q.file = full;
    }
  }
  if (q.file) q.file = normalizePath(q.file);
  const lineMention = /\b(?:line|L)\s*(\d+)\b/i.exec(text) || /第\s*(\d+)\s*行/.exec(text);
  if (q.line === undefined && lineMention) q.line = Number(lineMention[1]);

  // Quoted spans: classify as file, file:line, call expression, or symbol.
  const quoted = extractQuotedSpans(text);
  for (const span of quoted) {
    if (PATH_TEST_RE.test(span) && !q.file) {
      const clean = span.replace(/:\d+(?::\d+)?$/, '');
      q.file = normalizePath(clean);
      const lm = /:(\d+)(?::(\d+))?$/.exec(span);
      if (lm) { q.line = Number(lm[1]); if (lm[2]) q.column = Number(lm[2]); }
      continue;
    }
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.test(span)) {
      q.callText = span.trim();
      const callee = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/.exec(span.trim());
      if (callee && !q.calleeExpression) q.calleeExpression = callee[1];
      continue;
    }
    if (!q.symbol && (looksLikeSymbol(span) || /^[A-Za-z_$][\w$]*$/.test(span))) {
      q.symbol = span.replace(/^::/, '');
    } else if (!q.file && /[/\\]/.test(span) && /\.[A-Za-z0-9]+$/.test(span)) {
      q.file = normalizePath(span);
    }
  }
  // Symbol candidates from bare identifiers.
  const identMatches = [...text.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)].map((m) => m[0]);
  const filteredIdents = identMatches.filter((w) => {
    const lw = w.toLowerCase();
    if (QUERY_STOPWORDS.has(lw) || KIND_WORDS.has(lw)) return false;
    if (PATH_TEST_RE.test(w)) return false;
    if (q.file && (w === q.file || q.file.endsWith(`/${w}`) || q.file.split('/').includes(w))) return false;
    if (q.line !== undefined && /^\d+$/.test(w)) return false;
    // Ignore dotted phrases that are obviously paths/fragments of one.
    if (w.includes('.') && q.file && q.file.includes(w)) return false;
    return true;
  });
  if (!q.symbol) {
    // Prefer a candidate that appears after a kind keyword, e.g. "function foo".
    const afterKind = /\b(?:function|fn|func|def|method|constant|const|class|interface|type|enum|namespace|module|symbol|variable|property|field)\s+[`"']?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/i.exec(text);
    if (afterKind && !QUERY_STOPWORDS.has(afterKind[1]!.toLowerCase()) && !KIND_WORDS.has(afterKind[1]!.toLowerCase())) {
      q.symbol = afterKind[1];
    }
  }
  if (!q.symbol) {
    const SYM = "[`\"']?([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)";
    const phrasePatterns: RegExp[] = [
      new RegExp(`\\bdepend(?:s)?\\s+on\\s+${SYM}`, 'i'),
      new RegExp(`\\btests?\\s+(?:that\\s+)?(?:cover|covering|test|testing|exercise|exercising|call|calling)\\s+${SYM}`, 'i'),
      new RegExp(`\\bwhich\\s+tests?\\s+(?:cover|test|exercise|call)\\s+${SYM}`, 'i'),
      new RegExp(`\\btest\\s+coverage\\s+(?:of|for)\\s+${SYM}`, 'i'),
      new RegExp(`\\bcall\\s+graph\\s+(?:of|for|from|starting\\s+at)\\s+${SYM}`, 'i'),
      new RegExp(`\\breachable(?:\\s+functions?)?\\s+from\\s+${SYM}`, 'i'),
      new RegExp(`\\bwhat\\s+does\\s+(?:the\\s+)?(?:function\\s+|method\\s+)?${SYM}\\s+(?:eventually|ultimately|transitively)\\s+call\\b`, 'i'),
      new RegExp(`\\bif\\s+(?:i\\s+|we\\s+)?(?:change|modify|edit|update)\\s+${SYM}`, 'i'),
      new RegExp(`\\b(?:impact|effect|consequences?)\\s+of\\s+(?:changing|modifying|editing|updating)\\s+${SYM}`, 'i'),
      new RegExp(`\\bis\\s+${SYM}\\s+(?:dead|unused|unreferenced|unreachable)(?:\\s+code)?\\b`, 'i'),
      new RegExp(`\\bwhere\\s+does\\s+(?:the\\s+value\\s+of\\s+)?${SYM}\\s+(?:come\\s+from|get\\s+its\\s+value)`, 'i'),
      new RegExp(`\\bwhere\\s+is\\s+${SYM}\\s+(?:assigned|initialized|initialised|written|modified|updated)\\b`, 'i'),
      /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*的?(?:调用图|调用链)/u,
      /(?:哪些)?测试.*?(?:覆盖|测试|调用)\s*[`"']?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/u,
      /修改\s*[`"']?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)[`"']?\s*(?:会)?影响/u,
      /([A-Za-z_$][\w$]*)\s*(?:会)?影响哪些(?:模块|文件|函数|测试|子系统)/u,
      /([A-Za-z_$][\w$]*)\s*(?:最终|间接)可能?调用/u,
      /([A-Za-z_$][\w$]*)\s*(?:的值)?(?:从哪里来|从哪来|来源)/u,
      /(?:哪里|哪些地方).*?给?\s*[`"']?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)[`"']?\s*(?:赋值|修改)/u,
      new RegExp(`\\bcallers?\\s+of\\s+${SYM}`, 'i'),
      new RegExp(`\\bwho\\s+calls?\\s+${SYM}`, 'i'),
      new RegExp(`\\bwhat\\s+does\\s+(?:the\\s+)?(?:function\\s+|method\\s+)?${SYM}\\s+call\\b`, 'i'),
      new RegExp(`\\bwhat\\s+does\\s+${SYM}\\s+depend\\s+on\\b`, 'i'),
      new RegExp(`\\breferences?\\s+(?:to|of)\\s+${SYM}`, 'i'),
      new RegExp(`\\busages?\\s+of\\s+${SYM}`, 'i'),
      new RegExp(`\\bwhere\\s+is\\s+${SYM}\\s+(?:referenced|used|mentioned)\\b`, 'i'),
      new RegExp(`\\bvalue\\s+of\\s+(?:the\\s+)?(?:constant|const|variable)?\\s*${SYM}`, 'i'),
      new RegExp(`\\bwhat\\s+is\\s+${SYM}\\s+(?:set\\s+to|equal\\s+to|initiali[sz]ed\\s+to)\\b`, 'i'),
      new RegExp(`\\bsignature\\s+of\\s+(?:the\\s+)?(?:function\\s+|method\\s+)?${SYM}`, 'i'),
      new RegExp(`\\bwhat\\s+types\\s+does\\s+(?:the\\s+)?(?:function\\s+|method\\s+)?${SYM}\\s+accept\\b`, 'i'),
      new RegExp(`\\bwhat\\s+(?:parameters?|arguments?)\\s+does\\s+(?:the\\s+)?(?:function\\s+|method\\s+)?${SYM}\\s+take\\b`, 'i'),
      new RegExp(`\\breturn\\s+type\\s+of\\s+(?:the\\s+)?(?:function\\s+|method\\s+)?${SYM}`, 'i'),
      new RegExp(`\\btype\\s+of\\s+(?:variable\\s+|constant\\s+|const\\s+)?${SYM}`, 'i'),
      new RegExp(`\\b(?:is|was)\\s+${SYM}\\s+(?:declared|defined|exported)\\b`, 'i'),
      new RegExp(`\\bduplicate(?:s)?\\s+(?:declarations?|definitions?)\\s+(?:of|for)\\s+${SYM}`, 'i'),
      new RegExp(`\\b(?:definition|declaration)\\s+of\\s+(?:the\\s+)?(?:function\\s+|constant\\s+|const\\s+|class\\s+|variable\\s+|method\\s+)?${SYM}`, 'i'),
      new RegExp(`\\b(?:find|show|locate)\\s+(?:the\\s+|me\\s+)?(?:definition|declaration)\\s+of\\s+(?:the\\s+)?(?:function\\s+|constant\\s+|const\\s+|class\\s+|variable\\s+|method\\s+)?${SYM}`, 'i'),
      new RegExp(`\\bwhich\\s+implementation\\s+does\\s+${SYM}`, 'i'),
      new RegExp(`\\bresolve(?:s)?\\s+to\\s+${SYM}`, 'i'),
      /依赖(?:的函数|关系)?\s*[`"']?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/u,
      /([A-Za-z_$][\w$]*)\s*的?(?:值|类型|签名)(?:是什么|是多少|是啥)?/u,
      /(?:谁调用|调用者(?:是|为)?|被谁调用)\s*[`"']?([A-Za-z_$][\w$]*)/u,
      /([A-Za-z_$][\w$]*)\s*(?:调用了哪些|调用了什么|调用了谁)/u,
      /(?:在哪里被?引用|引用|哪里用到|哪里使用)\s*[`"']?([A-Za-z_$][\w$]*)/u,
      /(?:函数|常量|变量|类|接口|类型|枚举|方法)?\s*[`"']?([A-Za-z_$][\w$]*)[`"']?\s*(?:在)?(?:哪|哪里|哪儿)?(?:被)?(?:定义|声明|实现)/u,
    ];
    for (const re of phrasePatterns) {
      const m = re.exec(text);
      if (m && m[1]) { q.symbol = m[1]; break; }
    }
  }
  if (!q.symbol) {
    // Prefer a likely symbol over generic words; skip language words and file basenames.
    const interesting = filteredIdents.filter((w) => !['src', 'lib', 'test', 'dist', 'app', 'index', 'file', 'code', 'this', 'symbol', 'function', 'constant', 'value', 'type', 'method', 'class', 'defined', 'declared'].includes(w.toLowerCase()));
    if (interesting.length) q.symbol = interesting[0];
  }
  // Handle file#symbol or file:line:symbol forms.
  if (q.symbol && q.symbol.includes('#')) {
    const [f, s] = q.symbol.split('#');
    if (f && s) { q.file = normalizePath(f); q.symbol = s; }
  } else if (q.symbol && /^[A-Za-z0-9_./-]+:\d+$/.test(q.symbol)) {
    const [f, l] = q.symbol.split(':');
    q.file = normalizePath(f!);
    q.line = Number(l);
    q.symbol = undefined;
  }
  // Dotted call target or qualified symbol.
  if (!q.symbol && q.calleeExpression) q.symbol = q.calleeExpression;
  if (q.symbol && /\s/.test(q.symbol)) q.symbol = q.symbol.split(/\s+/)[0];

  // Kind recognition (more specific questions first).
  const has = (re: RegExp): boolean => re.test(text) || re.test(lower);

  // Test mapping: static tests that reach a symbol.
  if (has(/\b(?:which|what)\s+tests?\s+(?:cover|test|exercise|call)\b|\btests?\s+(?:that\s+)?(?:cover|covering|exercise|exercising|call|calling)\b|\btest\s+coverage\b|\bcovered\s+by\s+tests?\b|\bwhich\s+tests?\s+(?:are\s+)?affected\s+by\b|\btests?\s+for\b|哪些测试.*(?:覆盖|调用|测试)|测试覆盖|影响哪些测试|测试.*(?:覆盖|调用)/u)) {
    q.kind = 'test-coverage';
    return q;
  }
  // Call graph: transitive reachability (distinct from direct call hierarchy).
  if (has(/\bcall\s+graph\b|\btransitive(?:ly)?\s+call|\b(?:eventually|ultimately)\s+call|\breachable(?:\s+functions?)?\s+from\b|\bwhat\s+functions?\s+can\s+.+\s+reach\b|\breachability\b|\ball\s+functions?\s+called\b|\bcall\s+chain\b|调用图|调用链|最终(?:可能)?调用|间接调用|可达函数|可达的?函数|可达调用|能到达哪些函数/u)) {
    q.kind = 'call-graph';
    q.transitive = true;
    return q;
  }
  // Change impact: what is affected if a symbol/module changes.
  if (has(/\bchange\s+impact\b|\bimpact\s+of\s+(?:changing|modifying|editing|updating)\b|\b(?:what|which)\s+(?:is\s+|are\s+)?(?:affected|impacted)\s+(?:if|by|when)\b|\baffected\s+by\s+(?:changing|modifying|editing|updating)\b|\bwhat\s+(?:breaks|happens)\s+if\b|\bif\s+(?:i|we\s+)?(?:change|modify|edit|update)\b|修改.*(?:会)?影响|影响哪些(?:模块|文件|函数|子系统)|变更影响|改[动了]?.*会影响/u)) {
    q.kind = 'change-impact';
    q.transitive = true;
    return q;
  }
  // Local data flow: where a binding's value comes from or where it is written.
  if (has(/\bwhere\s+does\s+(?:the\s+value\s+of\s+)?[`"']?[A-Za-z_$][\w$]*[`"']?\s+(?:come\s+from|get\s+its\s+value)|\bwhere\s+(?:is|are)\s+[`"']?[A-Za-z_$][\w$]*[`"']?\s+(?:assigned|initialized|initialised|written|modified|updated)\b|\bwhat\s+(?:assigns?|writes?|sets?)\s+(?:to\s+)?[`"']?[A-Za-z_$][\w$]*|\b(?:sources?|origins?)\s+of\s+[`"']?[A-Za-z_$][\w$]*|的值从哪里来|从哪里来|从哪来|(?:哪里|哪些地方).*?(?:赋值|修改)|在哪里(?:被)?赋值/u)) {
    q.kind = 'data-flow';
    q.direction = /\bwhere\s+does\b|\bcome\s+from\b|\bsources?\b|\borigins?\b|从哪里来|从哪来|来源/u.test(text) ? 'sources' : 'sinks';
    return q;
  }
  if (has(/\bdead\s+code\b|\bunused\s+(?:definitions?|functions?|symbols?|code|variables?|methods?|classes?)\b|\bunreferenced\s+(?:definitions?|functions?|symbols?|code|variables?|methods?|classes?)\b|\bnot\s+(?:used|referenced)\s+anywhere\b|\bnever\s+(?:used|called|referenced)\b|\bis\s+[`"']?[A-Za-z_$][\w$]*[`"']?\s+(?:dead|unused|unreferenced|unreachable)\b|死代码|未使用(?:的)?(?:定义|函数|变量|符号|代码)?|未(?:被)?引用|没有(?:被)?引用|无用代码|无用定义|没有可达引用/u)) {
    q.kind = 'dead-code';
    return q;
  }
  if (has(/\b(?:declared|defined)\s+(?:in\s+)?(?:multiple|several)\s+(?:locations|places|files|times)\b|\bmultiple\s+(?:declarations?|definitions?)\b|\bduplicate\s+(?:declarations?|definitions?)\b|\bdeclared\s+more\s+than\s+once\b|\bdeclared\s+twice\b|\bwhere\s+else\s+is\s+.+\s+(?:declared|defined)\b|\bis\s+.+\s+declared\s+(?:in\s+)?(?:multiple|several|more\s+than\s+once|twice)\b|是否.{0,8}(?:多处|重复|多次).{0,4}(?:声明|定义)|重复(?:声明|定义)|多处(?:声明|定义)|(?:声明|定义)了?多次/u)) {
    q.kind = 'duplicates';
    return q;
  }
  if (has(/\bdepends?\s+on\b|\bdependents?\b|\bdependencies\s+of\b|\bimpact(?:ed)?\s+by\b|\baffected\s+by\b|依赖|受影响|影响范围/u)) {
    const isOwnDependencies = /\bwhat\s+(?:does|do)\s+[^?]+\s+depend\s+on\b|\bwhat\s+(?:functions?|symbols?)\s+does\s+.+\s+depend\s+on\b|依赖(?:什么|哪些|了哪些)|依赖于(?:什么|哪些)/iu.test(text);
    q.kind = 'dependencies';
    q.direction = isOwnDependencies ? 'dependencies' : 'dependents';
    q.transitive = /\btransitive(?:ly)?\b|\bindirect(?:ly)?\b|\ball\b|\beverything\b|间接|所有|全部/iu.test(text);
    return q;
  }
  if (has(/\bwho\s+calls?\b|\bcallers?\s+of\b|\bwhat\s+calls?\s+[`"']?[A-Za-z_$]|\bwhich\s+(?:functions?|methods?)\s+(?:call|invoke)\b|\bcalled\s+by\b|谁调用|调用者|哪些函数调用|被谁调用/u)) {
    q.kind = 'callers';
    q.transitive = /\btransitive(?:ly)?\b|\bindirect(?:ly)?\b|间接/iu.test(text);
    return q;
  }
  if (has(/\bwhat\s+(?:does|do)\s+(?:the\s+)?(?:function\s+|method\s+)?[A-Za-z_$`"'][^?]+\s+call\b|\bcallees?\s+of\b|\bwhich\s+(?:functions?|methods?)\s+does\s+.+\s+call\b|\bwhat\s+functions?\s+(?:does|do)\s+.+\s+call\b|调用了哪些|调用了什么|调用了谁/u)) {
    q.kind = 'callees';
    return q;
  }
  if (has(/\bwhich\s+implementation\b|\bresolv(?:e|es|ed|ing)\s+(?:this\s+|the\s+)?call\b|\bcall\s+resolv(?:e|es|ed|ing)\b|\bwhat\s+does\s+.+\s+resolve\s+to\b|\bwhere\s+does\s+(?:this|the)?\s*call\s+(?:go|resolve|point)\b|\bwhich\s+function\s+does\s+.+\s+(?:call|invoke|resolve)\b|调用.*(?:解析|指向|落到)|解析到哪个|哪个实现/u)) {
    q.kind = 'call-resolution';
    return q;
  }
  if (has(/\breferenc(?:e|es|ed|ing)\b|\busages?\b|\bus(?:e|es|ed)\s+(?:of|by|in)\b|\bwhere\s+is\s+.+\s+(?:used|referenced|mentioned)\b|\bwhere\s+is\s+this\s+symbol\b|在哪里被?引用|哪里引用|引用了|被引用|哪里用到|哪里使用|被使用|使用了/u)) {
    q.kind = 'references';
    return q;
  }
  if (has(/\bsignature\b|\bwhat\s+types?\b|\bparameter\s+types?\b|\breturn\s+type\b|\btype\s+signature\b|\baccept(?:s|ed)?\b.*\breturn(?:s|ed)?\b|\btakes?\s+(?:what|which)\s+(?:parameters?|arguments?)\b|\bwhat\s+parameters?\b|\bwhat\s+arguments?\b|参数.*(?:返回|类型)|返回.*类型|函数签名|签名是|接受.*返回|参数是什么|什么参数/u)) {
    q.kind = 'type-signature';
    return q;
  }
  if (has(/\bwhat\s+is\s+the\s+type\s+of\b|\btype\s+of\s+[`"']?[A-Za-z_$]|什么类型|类型是什么|类型是啥/u)) {
    q.kind = 'type-of';
    return q;
  }
  if (has(/\bwhat\s+(?:is\s+)?(?:the\s+)?value\s+of\b|\bvalue\s+of\s+[`"']?[A-Za-z_$]|\bwhat\s+is\s+[`"']?[A-Za-z_$][\w$]*[`"']?\s+(?:set\s+to|equal\s+to|initiali[sz]ed\s+to)\b|\bwhat\s+does\s+[`"']?[A-Za-z_$][\w$]*[`"']?\s+equal\b|\bconstant\s+value\b|的值(?:是什么|是多少|是啥|为多少)?|等于(?:什么|多少)|常量.*值|值是什么|值是多少/u)) {
    q.kind = 'value';
    return q;
  }
  if (has(/\bwhat\s+(?:does|do)\s+.+\s+import\b|\bimports?\s+of\b|\bwhere\s+is\s+.+\s+imported\s+from\b|\bimport\s+source\b|\bwhat\s+is\s+imported\b|导入了什么|导入了哪些|从哪里导入|导入来源/u)) {
    if (/\bwhat\s+(?:does|do)\s+.+\s+import\b|导入了什么|导入了哪些/u.test(text) && q.file) q.kind = 'imports';
    else q.kind = 'imports';
    return q;
  }
  if (has(/\bwhat\s+(?:does|do)\s+.+\s+export\b|\bexports?\s+of\b|\bwhat\s+(?:symbols?|functions?|classes?|is)\s+(?:are\s+)?exported\b|\blist\s+(?:the\s+)?exports?\b|\bexported\s+from\b|导出了什么|导出了哪些|导出列表|哪些导出/u)) {
    q.kind = 'exports';
    return q;
  }
  if (has(/\bwhat\s+symbols?\s+(?:are\s+|is\s+)?(?:defined|declared)\s+in\b|\bsymbols?\s+in\s+[`"']?[A-Za-z0-9_./-]+\.(?:ts|js|py)|\blist\s+(?:the\s+)?(?:functions?|classes?|symbols?|declarations?)\s+(?:in|of)\s+|(?:file\s+)?[`"']?[A-Za-z0-9_./-]+\.(?:ts|js|py)[`"']?\s+(?:中)?(?:有)?哪些(?:函数|符号|定义|声明)|列出.*(?:函数|符号|定义)/u)) {
    q.kind = 'file-symbols';
    return q;
  }
  // File overview: a structural summary of one file's declarations, exports,
  // imports and importers. More specific export/import/symbol questions above
  // keep their own kinds; this only answers the general "what does X do?".
  if (q.file && (
    has(/\b(?:what|how)\s+(?:does|do|is|to)\b[^?]*\b(?:do|work|contain|cover|overview|structured|organized)\b/i)
    || has(/\b(?:summari[sz]e|overview\s+of|explain|describe|tell\s+me\s+about|introduce)\s+(?:the\s+)?(?:file\s+)?[A-Za-z0-9_./`"'-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi)\b/i)
    || has(/\bwhat\s+is\s+(?:in\s+|inside\s+)?[`"']?[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi)[`"']?\s*(?:\?|$)/i)
    || /(?:介绍一下|介绍|讲解|梳理|概览|概述|总结)\s*[`"']?[A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|py)[`"']?/u.test(text)
    || /[`"']?[A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|py)[`"']?\s*(?:是做什么的|做什么的|有什么作用|概览|简介|有什么用)/u.test(text)
  )) {
    q.kind = 'file-overview';
    return q;
  }
  if (has(/\bwhat\s+(?:function|method|class|symbol|scope)\s+(?:contains|encloses|wraps)\b|\benclosing\s+(?:function|scope|class|symbol)\b|\bwhat\s+is\s+(?:this|the)\s+enclosing\b|哪个函数(?:包含|包住)|所在(?:的)?(?:函数|作用域|类)/u)) {
    q.kind = 'enclosing';
    return q;
  }
  if (has(/\bpossible\s+export|\bexported\s+symbols?\b/)) { q.kind = 'exports'; return q; }

  // Definition / declaration questions (broadest, last among semantic kinds).
  const definitional = has(/\bwhere\s+(?:is|are|was|were)\b.*\b(?:defined|declared|located|implemented|found)\b|\bwhere\s+is\s+the\s+(?:definition|declaration)\b|\b(?:find|show|locate|get)\s+(?:the\s+|me\s+)?(?:definition|declaration)\s+of\b|\bdefinition\s+of\b|\bdeclaration\s+of\b|\bwhere\s+can\s+i\s+find\b|\bwhich\s+file\s+(?:defines|declares|contains)\b|\blocate\s+[`"']?[A-Za-z_$]|在(?:哪|哪里|哪儿)(?:里)?(?:被)?(?:定义|声明|实现)|(?:定义|声明|实现)在(?:哪|哪里|哪儿)|在哪定义|在哪声明|哪里定义了|定义在哪|声明在哪/u);
  if (definitional) {
    if (/\bwhere\s+is\s+it\s+(?:defined|declared)\b|\bwhere\s+is\s+this\s+(?:symbol|function|constant|class)\b.*\b(?:defined|declared)\b/iu.test(text)) {
      // A demonstrative without a name; the caller may pass a file or context; leave symbol undefined.
    }
    q.kind = /\bdeclared\b|声明/u.test(text) && !/\bdefined\b|定义/u.test(text) ? 'declaration' : 'definition';
    return q;
  }
  // Chinese "function xxx 定义" without 在
  if (/^(?:查找?|找出?|显示|告诉我)?.*(?:定义|声明|实现)$/u.test(text.trim()) && q.symbol) {
    q.kind = /\bdeclared\b|声明/u.test(text) ? 'declaration' : 'definition';
    return q;
  }
  return null;
}

/* ------------------------------ answer helpers ----------------------------- */

function locationOf(sym: { file: string; line: number; column?: number }): string {
  return `${sym.file}:${sym.line}${sym.column !== undefined ? `:${sym.column}` : ''}`;
}

function excerptOf(sym: IndexedSymbol): string {
  return sym.sourceLine.trim();
}

function kindLabel(sym: IndexedSymbol): string {
  switch (sym.kind) {
    case 'function': return sym.isArrow ? 'arrow function' : (sym.isAsync ? 'async function' : 'function');
    case 'method': return 'method';
    case 'constructor': return 'constructor';
    case 'class': return 'class';
    case 'interface': return 'interface';
    case 'type': return 'type alias';
    case 'enum': return 'enum';
    case 'enum-member': return 'enum member';
    case 'namespace': return 'namespace';
    case 'constant': return 'constant';
    case 'variable': return 'variable';
    case 'parameter': return 'parameter';
    case 'property': return 'property';
    case 'import': return 'import binding';
    case 'type-parameter': return 'type parameter';
    default: return sym.kind;
  }
}

function modifiersOf(sym: IndexedSymbol): string[] {
  const out: string[] = [];
  if (sym.defaultExport) out.push('default-exported');
  else if (sym.exported) out.push('exported');
  if (sym.visibility && ['private', 'protected', 'public'].includes(sym.visibility) && (sym.kind === 'method' || sym.kind === 'property' || sym.kind === 'constructor')) {
    if (sym.visibility !== 'public' || sym.ownerClassId) out.push(sym.visibility);
  }
  if (sym.isStatic) out.push('static');
  if (sym.isAbstract) out.push('abstract');
  if (sym.isReadonly) out.push('readonly');
  if (sym.isAsync && !kindLabel(sym).includes('async')) out.push('async');
  if (sym.isGenerator) out.push('generator');
  if (sym.kind === 'variable') out.push(sym.isVar ? 'var' : (sym.lang === 'python' ? 'assignment' : 'let'));
  return out;
}

function scopeSummary(index: CodeIndex): string {
  const langs = Object.entries(index.languages).map(([k, v]) => `${k} ${v}`).join(', ');
  const folder = index.root ? ` under \`${index.root}\`` : '';
  return `${index.filesRecognized} source file(s)${folder}${langs ? ` (${langs})` : ''}; ${index.filesScanned} text file(s) scanned${index.unsupportedFiles ? `, ${index.unsupportedFiles} non-indexed` : ''}${index.truncated ? ', walk truncated' : ''}`;
}

function kindHintFromText(text: string): Set<SymbolKind> | null {
  const lower = text.toLowerCase();
  const hints = new Set<SymbolKind>();
  if (/\b(?:function|fn|func|def|method)\b|函数|方法/u.test(lower)) hints.add('function');
  if (/\b(?:constant|const)\b|常量/u.test(lower)) hints.add('constant');
  if (/\bvariable\b|变量/u.test(lower)) { hints.add('variable'); hints.add('constant'); }
  if (/\bclass\b|类/u.test(lower)) hints.add('class');
  if (/\binterface\b|接口/u.test(lower)) hints.add('interface');
  if (/\btype\b|类型/u.test(lower)) { hints.add('type'); hints.add('interface'); }
  if (/\benum\b|枚举/u.test(lower)) { hints.add('enum'); hints.add('enum-member'); }
  if (/\bnamespace\b|\bmodule\b|模块|命名空间/u.test(lower)) hints.add('namespace');
  if (/\bproperty\b|\bfield\b|属性|字段/u.test(lower)) { hints.add('property'); hints.add('method'); }
  if (/\bparameter\b|\bargument\b|参数/u.test(lower)) hints.add('parameter');
  if (!hints.size) return null;
  return hints;
}

function matchesKindHint(sym: IndexedSymbol, hint: Set<SymbolKind> | null): boolean {
  if (!hint) return true;
  if (hint.has(sym.kind)) return true;
  if (sym.kind === 'method' || sym.kind === 'constructor') return hint.has('function') || hint.has('property');
  if (sym.kind === 'constant') return hint.has('variable');
  if (sym.kind === 'variable') return hint.has('constant');
  if (sym.kind === 'enum-member') return hint.has('constant') || hint.has('enum');
  return false;
}

function isDefinitionCandidate(sym: IndexedSymbol): boolean {
  return sym.kind !== 'import' && sym.kind !== 'type-parameter';
}

interface CandidateSet {
  candidates: IndexedSymbol[];
  importAliases: IndexedSymbol[];
  notes: string[];
  unresolvedReason?: string;
  externalReason?: string;
}

function findCandidates(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CandidateSet {
  const notes: string[] = [];
  const importAliases: IndexedSymbol[] = [];
  const targetName = q.symbol ?? (opts.symbol ?? undefined);
  if (!q.file && opts.file) {
    const clean = normalizePath(String(opts.file));
    q = { ...q, file: clean, ...(q.line === undefined && opts.line !== undefined ? { line: Number(opts.line) } : {}) };
  }
  const fileFilter = q.file ? normalizePath(q.file) : undefined;

  if (!targetName) {
    // Context from file:line: find the symbol enclosing that location.
    if (fileFilter && q.line !== undefined) {
      const file = index.fileByPath.get(fileFilter);
      if (file) {
        let best: IndexedSymbol | undefined;
        let span = Infinity;
        for (const s of file.symbols) {
          if (!isDefinitionCandidate(s)) continue;
          if (s.start <= (q.line ?? 1) && (s.endLine ?? s.line) >= (q.line ?? 1)) {
            // Prefer the innermost declaration spanning that line.
            const size = s.end - s.start;
            if (size < span) { span = size; best = s; }
          }
        }
        if (best) return { candidates: [best], importAliases, notes: [`Resolved "this symbol" from the location ${fileFilter}:${q.line} to \`${best.name}\`.`] };
      }
    }
    return { candidates: [], importAliases, notes, unresolvedReason: 'no symbol name was given in the question' };
  }

  const name = targetName;
  const parts = name.split('.');
  const simpleName = parts[parts.length - 1]!;
  const searchPool = fileFilter
    ? (index.fileByPath.get(fileFilter)?.symbols ?? [])
    : index.symbols;

  // Collect exact declarations (non-import) and import bindings separately.
  for (const sym of searchPool) {
    if (sym.kind === 'import') {
      if (sym.name === simpleName || sym.name === name) {
        if (fileFilter && sym.file !== fileFilter) continue;
        // Follow the alias when possible.
        const tf = index.fileByPath.get(sym.file);
        if (tf) {
          const target = sym.importTarget ?? resolveImportBinding(index, tf, sym);
          if (target.status === 'local' && target.symbolId) {
            const targetSym = index.symbolById.get(target.symbolId);
            if (targetSym) {
              importAliases.push(sym);
              if (targetSym.file === fileFilter || !fileFilter) {
                if (!fileFilter || targetSym.file === fileFilter) {
                  // Add target only if it matches the requested name; it may have
                  // a different local name (aliased import).
                  if (!fileFilter || targetSym.file === fileFilter) {
                    // Keep separate from definitions; caller decides whether to use it.
                    if (targetSym.name === simpleName || sym.name === simpleName || targetSym.name === name) {
                      // store via closure below
                    }
                  }
                }
              }
            }
          } else if (target.status === 'external') {
            // Keep for alias reporting.
          }
        }
      }
      continue;
    }
    if (sym.kind === 'type-parameter') continue;
    if (sym.name !== simpleName) continue;
    if (fileFilter && sym.file !== fileFilter) continue;
    if (parts.length > 1) {
      const qn = sym.qualifiedName ?? sym.name;
      if (qn !== name && !qn.endsWith(`.${name}`)) continue;
    }
    // Filter the implementation's overload signature duplicates for definition
    // selection later; keep all here for duplicate queries.
    if (sym.implementationId) {
      // signature-only overload declaration: keep only as part of the group
    }
    if (!fileFilter && q.file) continue;
  }

  // `this.member` / `self.member` / `cls.member`: resolve to class members,
  // preferring the class that encloses the requested/context location.
  const thisSelf = /^(?:this|self|cls)\.([A-Za-z_$][\w$]*)$/.exec(name);
  if (thisSelf) {
    const prop = thisSelf[1]!;
    const memberPool = searchPool.filter((s) =>
      s.name === prop && (s.kind === 'property' || s.kind === 'method' || s.kind === 'variable')
      && (s.kind === 'property' || s.kind === 'method' ? !!s.parentId : false));
    let narrowed = memberPool;
    const ctxFile = fileFilter ? index.fileByPath.get(fileFilter) : undefined;
    const ctxLine = q.line ?? (opts.line !== undefined ? Number(opts.line) : undefined);
    if (ctxFile && ctxLine !== undefined) {
      const cls = enclosingClassForOffset(ctxFile, ctxFile.lineStarts[Math.min(ctxFile.lineStarts.length - 1, Math.max(0, ctxLine - 1))] ?? 0);
      if (cls) {
        const inCls = memberPool.filter((s) => s.parentId === cls.id);
        if (inCls.length) narrowed = inCls;
      }
    }
    if (!narrowed.length) {
      // Fall back to any member named `prop` across the pool (e.g. a class
      // member queried without a file context where only one class has it).
      narrowed = searchPool.filter((s) => s.name === prop && (s.kind === 'property' || s.kind === 'method'));
    }
    if (narrowed.length) {
      notes.push(`Resolved \`${name}\` to class member \`${prop}\`${narrowed.length === 1 ? ` in ${narrowed[0]!.parent ?? 'its class'}` : ' (multiple classes declare it)'}.`);
    }
    return { candidates: narrowed, importAliases, notes };
  }

  // Re-scan with a proper filter (the loop above only mutates aliases).
  const defs: IndexedSymbol[] = [];
  for (const sym of searchPool) {
    if (sym.kind === 'import' || sym.kind === 'type-parameter') continue;
    if (sym.name !== simpleName) continue;
    if (fileFilter && sym.file !== fileFilter) continue;
    if (parts.length > 1) {
      const qn = sym.qualifiedName ?? sym.name;
      if (qn !== name && !qn.endsWith(`.${name}`)) continue;
    }
    // Do not include type-parameter/parameter unless explicitly asked?
    defs.push(sym);
  }

  // Include the real target of a matching import alias when no local
  // declaration was found in the filtered file.
  if (!defs.length && !fileFilter) {
    for (const sym of index.symbols) {
      if (sym.kind !== 'import' || (sym.name !== simpleName && sym.name !== name)) continue;
      const tf = index.fileByPath.get(sym.file);
      if (!tf) continue;
      const target = sym.importTarget ?? resolveImportBinding(index, tf, sym);
      if (target.status === 'local' && target.symbolId) {
        const targetSym = index.symbolById.get(target.symbolId);
        if (targetSym && isDefinitionCandidate(targetSym)) {
          if (!importAliases.includes(sym)) importAliases.push(sym);
          defs.push(targetSym);
          notes.push(`\`${sym.name}\` in ${sym.file} is an import alias; the declaration is followed to ${locationOf(targetSym)}.`);
        }
      } else if (target.status === 'external') {
        notes.push(`\`${sym.name}\` in ${sym.file} is imported from external module "${sym.importSpecifier}" — its implementation is outside the indexed tree (${target.reason ?? ''}).`);
      } else if (target.status === 'unresolved') {
        notes.push(`\`${sym.name}\` in ${sym.file} is an import binding whose target was unresolved: ${target.reason ?? ''}`);
      }
    }
  } else if (!defs.length && fileFilter) {
    // Report if the name is imported in that file.
    const file = index.fileByPath.get(fileFilter);
    if (file) {
      for (const sym of file.symbols) {
        if (sym.kind !== 'import' || sym.name !== simpleName) continue;
        const target = sym.importTarget ?? resolveImportBinding(index, file, sym);
        if (target.status === 'local' && target.symbolId) {
          const targetSym = index.symbolById.get(target.symbolId);
          if (targetSym) {
            importAliases.push(sym);
            notes.push(`In ${fileFilter}, \`${sym.name}\` is an import binding for \`${targetSym.name}\` declared in ${locationOf(targetSym)}.`);
            defs.push(targetSym);
          }
        } else if (target.status === 'external') {
          notes.push(`\`${sym.name}\` in ${fileFilter} is imported from external module "${sym.importSpecifier}"; the declaration is outside the indexed tree.`);
        }
      }
    }
  }

  // De-duplicate by id.
  const seen = new Set<string>();
  const uniqueDefs = defs.filter((d) => {
    if (seen.has(d.id)) return false;
    seen.add(d.id);
    return true;
  });
  // Resolve namespace/type-qualified names such as `cfg.TIMEOUT` or
  // `Class.PROP` through import/module/member resolution when a plain name
  // lookup did not find the declaration.
  if (!uniqueDefs.length && parts.length > 1) {
    const files = fileFilter ? (index.fileByPath.get(fileFilter) ? [index.fileByPath.get(fileFilter)!] : []) : index.files;
    const resolved: IndexedSymbol[] = [];
    for (const f of files) {
      const first = f.scopeSymbols.get(f.moduleScopeId)?.get(parts[0]!) ?? [];
      for (const baseSym of first) {
        let current: IndexedSymbol | undefined = baseSym;
        let currentFile = f;
        let currentModuleFile: string | undefined;
        let ok = true;
        for (let pi = 1; pi < parts.length; pi += 1) {
          const part = parts[pi]!;
          if (currentModuleFile) {
            const tf = index.fileByPath.get(currentModuleFile);
            if (!tf) { ok = false; break; }
            const exp = lookupExport(index, tf, part, new Set());
            if (exp.status === 'found' && exp.symbolId) {
              current = index.symbolById.get(exp.symbolId);
              currentFile = tf;
              currentModuleFile = undefined;
              if (!current) { ok = false; break; }
            } else if (exp.status === 'namespace' && exp.file) {
              currentModuleFile = exp.file;
              current = undefined;
            } else { ok = false; break; }
            continue;
          }
          if (!current) { ok = false; break; }
          const res = memberOnSymbol(index, currentFile, current, part, refScopeOf(current));
          if (res.status === 'resolved' && res.symbolId) {
            const next = index.symbolById.get(res.symbolId);
            if (!next) { ok = false; break; }
            current = next;
            currentFile = index.fileByPath.get(next.file) ?? currentFile;
          } else if (res.status === 'namespace' && res.file) {
            currentModuleFile = res.file;
            current = undefined;
          } else { ok = false; break; }
        }
        if (ok) {
          if (currentModuleFile) {
            // The qualified chain ends at a module namespace rather than a symbol.
            continue;
          }
          if (current && isDefinitionCandidate(current)) {
            if (!resolved.includes(current)) resolved.push(current);
          }
        }
      }
    }
    if (resolved.length) {
      for (const r of resolved) {
        uniqueDefs.push(r);
        notes.push(`Resolved qualified name \`${name}\` to ${kindLabel(r)} \`${r.qualifiedName ?? r.name}\` at ${locationOf(r)}.`);
      }
    }
  }
  return { candidates: uniqueDefs, importAliases, notes };
}

function refScopeOf(sym: IndexedSymbol): string | undefined {
  return sym.scopeId;
}

export interface CodeIntelContext extends Opts {
  file?: string;
  line?: number;
  column?: number;
  symbol?: string;
  codeIndex?: CodeIndex;
}

interface SelectedSymbol {
  symbol?: IndexedSymbol;
  candidates: IndexedSymbol[];
  ambiguous: boolean;
  notes: string[];
  unresolvedReason?: string;
}

function selectSymbol(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext, options: { allowAmbiguous?: boolean; kindHint?: Set<SymbolKind> | null } = {}): SelectedSymbol {
  const found = findCandidates(index, q, opts);
  const notes = [...found.notes];
  let candidates = found.candidates;
  const kindHint = options.kindHint ?? kindHintFromText(q.raw);
  // Prefer declarations matching the asked-for kind if any do.
  if (kindHint && candidates.length > 1) {
    const hinted = candidates.filter((c) => matchesKindHint(c, kindHint));
    if (hinted.length) candidates = hinted;
  } else if (kindHint && candidates.length === 1 && !matchesKindHint(candidates[0]!, kindHint)) {
    // Keep it, but the answer will name its actual kind.
  }
  // Prefer implementation over overload signature declarations.
  if (candidates.length > 1) {
    const impls = candidates.filter((c) => !c.implementationId);
    if (impls.length && impls.length < candidates.length) candidates = impls;
  }
  // Exclude parameters/locals when a non-local declaration exists.
  if (candidates.length > 1) {
    const nonLocal = candidates.filter((c) => c.kind !== 'parameter');
    if (nonLocal.length) candidates = nonLocal;
  }
  // If a file was given and narrowed to one, or qualified name narrowed to one.
  if (candidates.length > 1 && q.symbol?.includes('.')) {
    const exact = candidates.filter((c) => c.qualifiedName === q.symbol);
    if (exact.length) candidates = exact;
  }
  if (candidates.length > 1) {
    // Exported/top-level symbols outrank deeply local ones when the query has
    // no other context? Do NOT silently pick; keep ambiguity unless one is a
    // class member and the name is qualified, which was handled above.
    const top = candidates.filter((c) => !c.parentId || c.exported);
    if (top.length === 1 && candidates.every((c) => c.kind === 'parameter' || c.parentId)) {
      candidates = top;
    }
  }
  if (!candidates.length) {
    return {
      candidates: [], ambiguous: false, notes,
      unresolvedReason: found.unresolvedReason
        ?? `no declaration named \`${q.symbol ?? '(unspecified)'}\` was found${q.file ? ` in \`${q.file}\`` : ''} among ${index.filesRecognized} indexed source file(s)`,
    };
  }
  if (candidates.length === 1) {
    return { symbol: candidates[0], candidates, ambiguous: false, notes };
  }
  // Multiple declarations: if they belong to one logical overload group, the
  // implementation is the symbol and signatures are supporting evidence.
  const logicalIds = new Set(candidates.map((c) => c.logicalGroupId ?? c.id));
  if (logicalIds.size === 1) {
    const impl = candidates.find((c) => CALLABLE_KINDS.has(c.kind) && c.hasBody !== false) ?? candidates.find((c) => !c.implementationId) ?? candidates[0];
    return { symbol: impl, candidates, ambiguous: false, notes };
  }
  if (options.allowAmbiguous) return { symbol: undefined, candidates, ambiguous: true, notes };
  return { symbol: undefined, candidates, ambiguous: true, notes };
}

function pushEvidence(evidence: EvidenceItem[], sym: IndexedSymbol, kind: EvidenceItem['kind'] = 'declaration', detail?: string): void {
  evidence.push({
    kind, file: sym.file, line: sym.line, column: sym.column,
    symbol: sym.qualifiedName ?? sym.name,
    code: excerptOf(sym),
    ...(detail ? { detail } : {}),
  });
}

function signatureText(sym: IndexedSymbol): string {
  const sig = sym.signature;
  if (!sig) return '';
  const params = sig.params.map((p) => {
    const name = (p.rest ? '...' : '') + p.name;
    const opt = p.optional && !p.hasDefault ? '?' : '';
    const type = p.type ? `: ${p.type}` : '';
    const def = p.hasDefault && p.defaultText !== undefined ? ` = ${p.defaultText}` : '';
    return `${name}${opt}${type}${def}`;
  }).join(', ');
  const tp = sig.typeParams ? `${sig.typeParams}` : '';
  const ret = sig.returnType ? `: ${sig.returnType}` : '';
  const prefix = sig.async ? 'async ' : '';
  return `${prefix}${sym.name}${tp}(${params})${ret}`;
}

function describeLocation(sym: IndexedSymbol): string {
  const parent = sym.parent ? `, inside \`${sym.parent}\`` : '';
  return `\`${sym.file}\` at line ${sym.line}, column ${sym.column}${parent} (${locationOf(sym)})`;
}

function epistemicLine(status: EpistemicStatus, reason?: string): string {
  switch (status) {
    case 'confirmed': return reason ?? 'Confirmed from the source declaration itself.';
    case 'statically-derived': return reason ?? 'Statically derived from source-level literals/annotations (no runtime execution).';
    case 'ambiguous': return reason ?? 'Ambiguous: more than one symbol matches and the question does not determine which one is meant.';
    case 'unresolved': return reason ?? 'Unresolved: no declaration or symbolic relationship was found in the indexed code.';
    case 'incomplete': return reason ?? 'Incomplete analysis: the index is partial (see warnings).';
    default: return reason ?? 'Partial result: some parts are confirmed and some are unresolved.';
  }
}

function scopeBlock(index: CodeIndex): CodeAnswer['scope'] {
  return {
    root: index.root,
    filesScanned: index.filesScanned,
    filesRecognized: index.filesRecognized,
    unsupportedFiles: index.unsupportedFiles,
    truncated: index.truncated,
    languages: index.languages,
  };
}

function candidateLine(sym: IndexedSymbol): string {
  const mods = modifiersOf(sym);
  const modText = mods.length ? `${mods.join(' ')} ` : '';
  const qn = sym.qualifiedName && sym.qualifiedName !== sym.name ? ` (\`${sym.qualifiedName}\`)` : '';
  return `- ${locationOf(sym)} — ${modText}${kindLabel(sym)} \`${sym.name}\`${qn}${sym.parent ? ` in \`${sym.parent}\`` : ''}\n  \`${excerptOf(sym)}\``;
}

function formatAmbiguous(index: CodeIndex, q: CodeQuestion, candidates: IndexedSymbol[], kind: CodeQuestionKind): CodeAnswer {
  const evidence: EvidenceItem[] = candidates.map((s) => {
    const item: EvidenceItem = { kind: 'declaration', file: s.file, line: s.line, column: s.column, symbol: s.qualifiedName ?? s.name, code: excerptOf(s) };
    return item;
  });
  const list = candidates.slice(0, 20).map(candidateLine).join('\n');
  const more = candidates.length > 20 ? `\n- …and ${candidates.length - 20} more declaration(s).` : '';
  const text = [
    `I found ${candidates.length} separate declarations matching \`${q.symbol}\`; the question does not determine which one you mean, so I am listing the candidates instead of picking one:`,
    list + more,
    'Qualify the name (for example `Class.method`) or name the file to disambiguate.',
    '',
    `${epistemicLine('ambiguous')} Index scope: ${scopeSummary(index)}.`,
  ].join('\n');
  return {
    question: q.raw, kind, text, status: 'ambiguous', evidenceClass: evidenceClassOf('ambiguous'), evidence,
    data: { candidates: candidates.map((s) => ({ symbol: s.qualifiedName ?? s.name, kind: s.kind, file: s.file, line: s.line, column: s.column })) },
    warnings: index.warnings.slice(0, 10), scope: scopeBlock(index),
  };
}

function makeAnswer(
  index: CodeIndex, q: CodeQuestion, kind: CodeQuestionKind, status: EpistemicStatus,
  text: string, evidence: EvidenceItem[], data: Record<string, unknown>, extraWarnings: string[] = [],
): CodeAnswer {
  const warnings = [...extraWarnings];
  if (index.truncated) warnings.unshift('the repository walk stopped at its budget; results may be incomplete');
  for (const w of index.warnings) if (!warnings.includes(w)) warnings.push(w);
  return {
    question: q.raw, kind, text, status, evidenceClass: evidenceClassOf(status), evidence,
    data: { ...data, scope: scopeBlock(index), evidenceClass: evidenceClassOf(status) },
    warnings: warnings.slice(0, 20),
    scope: scopeBlock(index),
  };
}

function describeValue(sym: IndexedSymbol): string {
  const info = sym.value;
  if (!info) return `the value of \`${sym.name}\` was not extracted`;
  switch (info.status) {
    case 'literal':
      return `The value of \`${sym.name}\` is ${info.text ?? String(info.value)} — a direct literal in the declaration.`;
    case 'derived': {
      const via = info.derivation && info.derivation.length ? ` (via ${info.derivation.join(' → ')})` : '';
      return `The value of \`${sym.name}\` is ${info.text ?? String(info.value)}, statically derived by evaluating its initializer${via}.`;
    }
    case 'depends':
      return `A value for \`${sym.name}\` cannot be determined statically: ${info.reason ?? 'the initializer requires runtime evaluation'}.`;
    case 'not-a-value':
      return `\`${sym.name}\` is not a constant value: ${info.reason ?? 'its declaration is not a value binding'}.`;
    default:
      return `The value of \`${sym.name}\` is unknown: ${info.reason ?? 'no static initializer was analysed'}.`;
  }
}

function evidenceForValue(evidence: EvidenceItem[], sym: IndexedSymbol): void {
  pushEvidence(evidence, sym, 'declaration');
  const info = sym.value;
  if (info?.derivation?.length) {
    for (const d of info.derivation) evidence.push({ kind: 'value', detail: d, symbol: sym.name });
  }
}

/* ------------------------------ answer routing ----------------------------- */

function answerDefinition(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, q.kind);
    const reason = sel.unresolvedReason ?? `no declaration named \`${q.symbol ?? '(missing)'}\` was found`;
    const extra = sel.notes.length ? `\n${sel.notes.join('\n')}` : '';
    const text = [
      `I could not find ${q.kind === 'declaration' ? 'a declaration' : 'a definition'} of \`${q.symbol ?? '(no symbol name)'}\`${q.file ? ` in \`${q.file}\`` : ''}. ${reason}.`,
      extra,
      '',
      `${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
    ].join('\n');
    return makeAnswer(index, q, q.kind, 'unresolved', text, evidence, { symbol: q.symbol ?? null, found: false }, warnings);
  }
  const sym = sel.symbol;
  for (const note of sel.notes) warnings.push(note);
  const kind = q.kind;
  const verb = kind === 'declaration' ? 'declared' : 'defined';
  const mods = modifiersOf(sym);
  const modText = mods.length ? ` (${mods.join(', ')})` : '';
  const lines: string[] = [];
  lines.push(`\`${sym.name}\` is ${verb} as a ${kindLabel(sym)}${modText} in ${describeLocation(sym)}.`);
  for (const note of sel.notes) lines.push(note);
  pushEvidence(evidence, sym);
  // Overload signatures are part of the same logical declaration.
  const overloads = (sym.overloadIds ?? []).map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s).sort((a, b) => a.line - b.line);
  if (overloads.length) {
    lines.push(`It has ${overloads.length} overload signature(s) in the same scope:`);
    for (const ov of overloads) {
      lines.push(`- ${locationOf(ov)} — \`${signatureText(ov) || excerptOf(ov)}\``);
      pushEvidence(evidence, ov, 'declaration', 'overload signature');
    }
  }
  if (sym.mergedWith?.length) {
    const merged = sym.mergedWith.map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s);
    lines.push(`This ${kindLabel(sym)} declaration merges with ${merged.length} other declaration(s):`);
    for (const m of merged) {
      lines.push(`- ${locationOf(m)} — \`${excerptOf(m)}\``);
      pushEvidence(evidence, m, 'declaration', 'merged declaration');
    }
  }
  if (sym.kind === 'import') {
    const t = sym.importTarget;
    if (t?.status === 'local' && t.symbolId) {
      const target = index.symbolById.get(t.symbolId);
      if (target) lines.push(`It aliases \`${target.name}\` declared in ${describeLocation(target)}.`);
    } else if (t?.status === 'external') {
      lines.push(`It comes from an external module: ${t.reason ?? t.specifier}.`);
    }
  }
  // A short excerpt for the one-line declaration.
  lines.push('');
  lines.push('```');
  lines.push(`${locationOf(sym)}  ${excerptOf(sym)}`);
  if (sym.signature && (sym.kind === 'function' || sym.kind === 'method' || sym.kind === 'constructor')) {
    lines.push(`signature: ${signatureText(sym)}`);
  }
  lines.push('```');
  if (sym.kind === 'import') lines.push('');
  // If declarations exist in other files with the same name, say so without
  // treating them as the answer (unless no file was given, in which case they
  // would already have been candidates/ambiguous).
  const elsewhere = index.symbols.filter((s) =>
    s.id !== sym.id && s.name === sym.name && isDefinitionCandidate(s) && s.file !== sym.file && !s.implementationId);
  if (elsewhere.length) {
    const sample = elsewhere.slice(0, 4).map((s) => `${locationOf(s)} (${kindLabel(s)})`).join(', ');
    lines.push(`Note: the name \`${sym.name}\` is also declared elsewhere — ${sample}${elsewhere.length > 4 ? `, and ${elsewhere.length - 4} more` : ''}. These are separate symbols, not the declaration above.`);
  }
  if (sym.kind === 'variable' || sym.kind === 'constant') {
    lines.push(`Value: ${describeValue(sym)}`);
  }
  lines.push('');
  lines.push(`${epistemicLine('confirmed', q.file ? `Confirmed from the declaration in ${sym.file}.` : undefined)} Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, kind, 'confirmed', lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName, kind: sym.kind, file: sym.file, line: sym.line, column: sym.column },
    overloads: overloads.map((o) => ({ file: o.file, line: o.line, column: o.column, signature: signatureText(o) })),
  }, warnings);
}

function answerValue(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const kindHint = new Set<SymbolKind>(['constant', 'variable', 'enum-member', 'property']);
  const sel = selectSymbol(index, q, opts, { kindHint });
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'value');
    const text = [
      `I could not locate a declaration for \`${q.symbol ?? '(missing)'}\`, so I cannot report its value. ${sel.unresolvedReason ?? ''}`.trim(),
      '',
      `${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
    ].join('\n');
    return makeAnswer(index, q, 'value', 'unresolved', text, evidence, { symbol: q.symbol ?? null });
  }
  const sym = sel.symbol;
  for (const note of sel.notes) warnings.push(note);
  evidenceForValue(evidence, sym);
  const info = sym.value;
  const lines: string[] = [];
  const mods = modifiersOf(sym);
  const declDesc = `${kindLabel(sym)}${mods.length ? ` (${mods.join(', ')})` : ''} declared in ${describeLocation(sym)}`;
  const base = describeValue(sym);
  lines.push(`${base} \`${sym.name}\` is a ${declDesc}.`);
  for (const note of sel.notes) lines.push(note);
  const mutable = sym.kind === 'variable' && !sym.isConst;
  if (mutable && info && (info.status === 'literal' || info.status === 'derived')) {
    lines.push(`Note: \`${sym.name}\` is a mutable ${sym.isVar ? 'var' : (sym.lang === 'python' ? 'Python assignment' : 'let')} binding${sym.assignmentCount && sym.assignmentCount > 1 ? '' : ' (no reassignment was found in the indexed code, but mutability is not proved)'}; the reported value is its initializer.`);
  }
  if (info?.raw !== undefined) {
    lines.push('');
    lines.push('```');
    lines.push(`${locationOf(sym)}  ${excerptOf(sym)}`);
    lines.push(`initializer: ${info.raw}`);
    if (info.derivation?.length) lines.push(`derivation: ${info.derivation.join(' -> ')}`);
    lines.push('```');
  }
  const status: EpistemicStatus = info?.status === 'literal' || info?.status === 'derived'
    ? (info.status === 'derived' ? 'statically-derived' : 'confirmed')
    : (info?.status === 'depends' ? 'partial' : 'unresolved');
  let epistemic: string;
  if (info?.status === 'literal') epistemic = `Confirmed: the initializer is a literal in the declaration at ${locationOf(sym)}.`;
  else if (info?.status === 'derived') epistemic = `Statically derived from the declaration at ${locationOf(sym)} by evaluating constants/literals; no runtime execution was performed.`;
  else if (info?.status === 'depends') epistemic = `Not statically determinable: ${info.reason ?? 'runtime evaluation is required'}.`;
  else if (info?.status === 'not-a-value') epistemic = `\`${sym.name}\` is not a constant value declaration (${kindLabel(sym)}).`;
  else epistemic = `Unknown value: ${info?.reason ?? 'no static initializer was available'}.`;
  lines.push('');
  lines.push(`${epistemic} Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'value', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName, kind: sym.kind, file: sym.file, line: sym.line, column: sym.column },
    value: info ? { status: info.status, kind: info.kind ?? null, value: info.value ?? null, text: info.text ?? null, raw: info.raw ?? null, reason: info.reason ?? null, derivation: info.derivation ?? [] } : null,
  }, warnings);
}

function answerTypeSignature(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const kindHint = new Set<SymbolKind>(['function', 'method', 'constructor', 'class', 'interface', 'type']);
  const sel = selectSymbol(index, q, opts, { kindHint });
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'type-signature');
    const text = [
      `I could not find a callable or type declaration named \`${q.symbol ?? '(missing)'}\`, so I cannot report its types. ${sel.unresolvedReason ?? ''}`.trim(),
      '',
      `${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
    ].join('\n');
    return makeAnswer(index, q, 'type-signature', 'unresolved', text, evidence, { symbol: q.symbol ?? null });
  }
  const sym = sel.symbol;
  pushEvidence(evidence, sym);
  const lines: string[] = [];
  const sig = sym.signature;
  if (sym.kind === 'interface' || sym.kind === 'type' || sym.kind === 'class') {
    lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}.`);
    if (sym.extendsNames?.length) lines.push(`It extends: ${sym.extendsNames.join(', ')}.`);
    if (sym.implementsNames?.length) lines.push(`It implements: ${sym.implementsNames.join(', ')}.`);
    if (sym.declaredType) lines.push(`Type definition: \`${sym.declaredType}\`.`);
    if (sym.note?.startsWith('type parameters')) lines.push(`It declares ${sym.note.replace('type parameters ', 'type parameters ')}.`);
  } else if (!sig) {
    lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}, but no parameter/return information is recorded for it.`);
  } else {
    lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}${sym.isAsync ? ' (async)' : ''}.`);
    const params = sig.params;
    if (params.length === 0) {
      lines.push('It accepts no parameters.');
    } else {
      lines.push('It accepts:');
      for (const p of params) {
        const parts: string[] = [];
        parts.push(`\`${(p.rest ? '...' : '')}${p.name}${p.optional && !p.hasDefault ? '?' : ''}\``);
        parts.push(p.type ? `of type \`${p.type}\`` : 'with no declared type');
        if (p.hasDefault && p.defaultText !== undefined) parts.push(`(default: \`${p.defaultText}\`)`);
        if (p.rest) parts.push('(rest parameter)');
        lines.push(`- ${parts.join(' ')}`);
      }
    }
    if (sig.returnType) lines.push(`It returns \`${sig.returnType}\`.`);
    else if (sym.lang === 'python' && !sig.returnType) lines.push('No return type annotation is present (Python annotations are optional); the return type is not statically known from the signature.');
    else if (sym.lang === 'python') lines.push('It has no return annotation.');
    else lines.push('No return type annotation is present; the return type is not statically declared.');
    if (sig.typeParams) lines.push(`Type parameters: \`${sig.typeParams}\`.`);
    if (sym.overloadIds?.length) {
      lines.push(`The implementation is accompanied by ${sym.overloadIds.length} overload signature(s); overload selection for a specific call is not modelled, so these are listed rather than guessed:`);
    }
  }
  const overloads = (sym.overloadIds ?? []).map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s).sort((a, b) => a.line - b.line);
  if (overloads.length) {
    for (const ov of overloads) {
      lines.push(`- ${locationOf(ov)} — \`${signatureText(ov) || excerptOf(ov)}\``);
      pushEvidence(evidence, ov, 'declaration', 'overload signature');
    }
  }
  lines.push('');
  lines.push('```');
  lines.push(`${locationOf(sym)}  ${excerptOf(sym)}`);
  if (sig) lines.push(`signature: ${signatureText(sym)}`);
  lines.push('```');
  lines.push('');
  const status: EpistemicStatus = sig || sym.declaredType || sym.extendsNames ? 'statically-derived' : 'partial';
  lines.push(`${epistemicLine(status, 'Statically derived from the declaration’s type annotations.')} Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'type-signature', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName, kind: sym.kind, file: sym.file, line: sym.line, column: sym.column },
    signature: sig ? { params: sig.params, returnType: sig.returnType ?? null, typeParams: sig.typeParams ?? null } : null,
    overloads: overloads.map((o) => ({ file: o.file, line: o.line, column: o.column, signature: signatureText(o) })),
  }, warnings);
}

function answerTypeOf(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'type-of');
    return makeAnswer(index, q, 'type-of', 'unresolved',
      `I could not find a declaration for \`${q.symbol ?? '(missing)'}\`. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')}`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  pushEvidence(evidence, sym);
  if (sym.signature && (sym.kind === 'function' || sym.kind === 'method')) {
    return answerTypeSignature(index, q, opts);
  }
  const lines: string[] = [];
  if (sym.declaredType) {
    lines.push(`\`${sym.name}\` has the declared type \`${sym.declaredType}\` in ${describeLocation(sym)}.`);
  } else if (sym.value?.kind && (sym.value.status === 'literal' || sym.value.status === 'derived')) {
    lines.push(`\`${sym.name}\` has no explicit type annotation; its initializer is a ${sym.value.kind} literal, so its inferred literal type is \`${sym.value.kind}\` (statically derived, not declared).`);
  } else if (sym.signature) {
    lines.push(`\`${sym.name}\` is a ${kindLabel(sym)}; its signature is \`${signatureText(sym)}\`.`);
  } else {
    lines.push(`No type annotation is present for \`${sym.name}\` (${kindLabel(sym)}) at ${describeLocation(sym)}; its type is not statically declared.`);
  }
  lines.push('');
  lines.push('```');
  lines.push(`${locationOf(sym)}  ${excerptOf(sym)}`);
  lines.push('```');
  const status: EpistemicStatus = sym.declaredType ? 'confirmed' : (sym.value ? 'statically-derived' : 'partial');
  lines.push('');
  lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'type-of', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, kind: sym.kind, file: sym.file, line: sym.line, column: sym.column },
    declaredType: sym.declaredType ?? null,
    inferred: sym.declaredType ? null : (sym.value?.kind ?? null),
  }, warnings);
}

/* ---------------------- references and dependency answers ------------------ */

function lineOfRef(index: CodeIndex, file: string, line: number): string {
  const f = index.fileByPath.get(file);
  if (!f) return '';
  const start = f.lineStarts[Math.max(0, line - 1)] ?? 0;
  const end = line < f.lineStarts.length ? f.lineStarts[line]! - 1 : f.text.length;
  return f.text.slice(start, end).replace(/\r$/, '').trim();
}

function targetGroupIds(index: CodeIndex, sym: IndexedSymbol): Set<string> {
  const ids = new Set<string>();
  const base = sym.implementationId ?? sym.id;
  ids.add(base);
  ids.add(sym.id);
  const impl = sym.implementationId ? index.symbolById.get(sym.implementationId) : sym;
  if (impl?.overloadIds) for (const id of impl.overloadIds) ids.add(id);
  for (const id of sym.mergedWith ?? []) ids.add(id);
  // If the symbol is a logical group representative, include group members.
  for (const s of index.symbols) {
    if (s.logicalGroupId && (s.logicalGroupId === sym.logicalGroupId || s.id === sym.logicalGroupId)) ids.add(s.id);
  }
  return ids;
}

function refTargetsMatch(ref: IndexedRef, ids: Set<string>): boolean {
  if (ref.targetId && ids.has(ref.targetId)) return true;
  if (ref.targetIds?.some((id) => ids.has(id))) return true;
  return false;
}

function relationshipOf(ref: IndexedRef): string {
  if (ref.isCall) return ref.isNew ? 'constructs' : 'calls';
  if (ref.kind === 'type') return 'type reference';
  if (ref.member) return 'property access';
  if (ref.kind === 'shorthand') return 'shorthand usage';
  return 'references';
}

function calleeDisplay(ref: IndexedRef): string {
  return ref.member ? `${ref.member.objectText}.${ref.name}` : ref.name;
}

function callerLabel(index: CodeIndex, ref: IndexedRef): string {
  if (ref.callerId) {
    const caller = index.symbolById.get(ref.callerId);
    if (caller) return `\`${caller.qualifiedName ?? caller.name}\` (${locationOf(caller)})`;
  }
  return `module-level code in \`${ref.file}\``;
}

function answerReferences(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'references');
    return makeAnswer(index, q, 'references', 'unresolved',
      `I could not locate the declaration of \`${q.symbol ?? '(missing)'}\`, so I cannot identify its references reliably. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  const refs = index.refs.filter((r) => refTargetsMatch(r, ids));
  // Same-name textual/symbolic occurrences resolving elsewhere or unresolved.
  const otherSameName = index.refs.filter((r) => r.name === sym.name && !refTargetsMatch(r, ids)
    && (r.resolution === 'unresolved' || r.resolution === 'ambiguous' || (r.targetId && !ids.has(r.targetId))));
  const unresolvedSameName = otherSameName.filter((r) => r.resolution === 'unresolved' || r.resolution === 'ambiguous');
  pushEvidence(evidence, sym);
  const lines: string[] = [];
  lines.push(`The declaration of \`${sym.name}\` is in ${describeLocation(sym)} (${kindLabel(sym)}).`);
  if (!refs.length) {
    lines.push(`No resolved ${q.kind === 'references' ? 'references' : 'usages'} to this declaration were found in the indexed files.`);
    if (unresolvedSameName.length) {
      lines.push(`There are ${unresolvedSameName.length} unresolved occurrence(s) of the same spelling that could not be proven to refer to it, e.g. ${unresolvedSameName.slice(0, 4).map((r) => `${locationOf(r)} (${relationshipOf(r)})`).join(', ')}.`);
      for (const r of unresolvedSameName.slice(0, 4)) {
        evidence.push({ kind: 'note', file: r.file, line: r.line, column: r.column, detail: `unresolved same-name occurrence (${r.reason ?? 'no symbol resolved'})` });
      }
    }
    lines.push(`Textual matches in comments/strings or referring to other symbols are not counted as references to this symbol.`);
    lines.push('');
    const status: EpistemicStatus = index.truncated ? 'incomplete' : (unresolvedSameName.length ? 'partial' : 'confirmed');
    lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'references', status, lines.join('\n'), evidence, {
      symbol: { name: sym.name, qualifiedName: sym.qualifiedName, file: sym.file, line: sym.line, column: sym.column },
      referenceCount: 0,
    }, warnings);
  }
  // Group by file for readability.
  const byFile = new Map<string, IndexedRef[]>();
  for (const r of refs) {
    const list = byFile.get(r.file) ?? [];
    list.push(r);
    byFile.set(r.file, list);
  }
  const files = [...byFile.keys()].sort();
  const callCount = refs.filter((r) => r.isCall).length;
  lines.push(`I found ${refs.length} resolved reference(s) to \`${sym.name}\`${callCount ? `, including ${callCount} call site(s)` : ''}${refs.length === 1 ? '' : ''} across ${files.length} file(s). They are references resolved by scope/import analysis, not raw text matches:`);
  let shown = 0;
  const maxShown = 60;
  for (const file of files) {
    const list = byFile.get(file)!.sort((a, b) => a.start - b.start);
    if (shown >= maxShown) break;
    lines.push('');
    lines.push(`In \`${file}\` (${list.length} reference${list.length === 1 ? '' : 's'}):`);
    for (const r of list) {
      if (shown >= maxShown) { lines.push(`- …and more references in this file and others (${refs.length - shown} not shown).`); break; }
      shown += 1;
      const rel = relationshipOf(r);
      const caller = callerLabel(index, r);
      lines.push(`- ${locationOf(r)} — ${rel} from ${caller}${r.callArgsText !== undefined ? ` — call \`${sym.name}(${r.callArgsText})\`` : ''}`);
      lines.push(`  \`${lineOfRef(index, r.file, r.line) || ''}\``);
      evidence.push({ kind: r.isCall ? 'call' : 'reference', file: r.file, line: r.line, column: r.column, symbol: sym.name, code: lineOfRef(index, r.file, r.line), detail: rel });
    }
  }
  if (otherSameName.length) {
    lines.push('');
    lines.push(`Excluded ${otherSameName.length} other occurrence(s) of the same spelling that resolve elsewhere or remain unresolved (not references to this symbol).`);
  }
  // Export/import alias sites.
  if (sym.exported || sym.defaultExport) {
    const f = index.fileByPath.get(sym.file);
    const exp = f?.exportMap.get(sym.defaultExport ? 'default' : sym.name);
    if (exp) lines.push(`It is exported from \`${sym.file}\`${sym.defaultExport ? ' as the default export' : ''} at ${exp.line}:${exp.column}.`);
  }
  for (const alias of sel.notes.length ? [] : []) void alias;
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Every reference above was resolved to the declaration at ${locationOf(sym)}; raw text matches alone were not counted. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'references', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName, file: sym.file, line: sym.line, column: sym.column },
    referenceCount: refs.length,
    callCount,
    references: refs.slice(0, 100).map((r) => ({ file: r.file, line: r.line, column: r.column, kind: relationshipOf(r), caller: r.callerId ?? null })),
  }, warnings);
}

interface GraphEdge {
  fromId?: string; // caller/enclosing symbol id; undefined = module top-level
  fromFile: string;
  toId: string;
  relation: 'calls' | 'references' | 'type-references' | 'constructs';
  ref: IndexedRef;
}

function buildGraph(index: CodeIndex): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (const file of index.files) {
    for (const ref of file.refs) {
      if (!ref.targetId) continue;
      if (ref.kind === 'declaration' || ref.kind === 'import-binding' || ref.kind === 'export') continue;
      let relation: GraphEdge['relation'];
      if (ref.isCall) relation = ref.isNew ? 'constructs' : 'calls';
      else if (ref.kind === 'type') relation = 'type-references';
      else relation = 'references';
      edges.push({
        fromId: ref.callerId,
        fromFile: ref.file,
        toId: ref.targetId,
        relation,
        ref,
      });
    }
  }
  return edges;
}

function answerCallers(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'callers');
    return makeAnswer(index, q, 'callers', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot report its callers. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  const graph = buildGraph(index);
  const callEdges = graph.filter((e) => e.toId && ids.has(e.toId) && e.relation === 'calls');
  const refOnly = graph.filter((e) => e.toId && ids.has(e.toId) && e.relation !== 'calls');
  pushEvidence(evidence, sym);
  const lines: string[] = [];
  lines.push(`The declaration of \`${sym.name}\` is in ${describeLocation(sym)} (${kindLabel(sym)}).`);
  if (!callEdges.length) {
    lines.push(`No call sites resolving to \`${sym.name}\` were found in the indexed files.${refOnly.length ? ` There are ${refOnly.length} non-call reference(s) (e.g. value/type references), which are not callers.` : ''}`);
    lines.push('');
    const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
    lines.push(`${epistemicLine(status, index.truncated ? undefined : 'Confirmed: no resolved call edge targets this symbol in the indexed code.')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'callers', status, lines.join('\n'), evidence, {
      symbol: { name: sym.name, file: sym.file, line: sym.line, column: sym.column }, callers: [],
    }, warnings);
  }
  interface CallerGroup { id?: string; file: string; refs: IndexedRef[] }
  const groups = new Map<string, CallerGroup>();
  for (const e of callEdges) {
    const key = e.fromId ?? `module:${e.fromFile}`;
    const g = groups.get(key) ?? { ...(e.fromId ? { id: e.fromId } : {}), file: e.fromFile, refs: [] };
    g.refs.push(e.ref);
    groups.set(key, g);
  }
  const directCallerIds = new Set<string>([...groups.values()].map((g) => g.id).filter((id): id is string => !!id));
  lines.push(`I found ${callEdges.length} call site(s) to \`${sym.name}\` from ${groups.size} caller(s):`);
  const sorted = [...groups.values()].sort((a, b) => (a.file === b.file ? (a.id ?? '' < (b.id ?? '') ? -1 : 1) : (a.file < b.file ? -1 : 1)));
  for (const g of sorted) {
    const caller = g.id ? index.symbolById.get(g.id) : undefined;
    const label = caller ? `\`${caller.qualifiedName ?? caller.name}\` (${kindLabel(caller)}) at ${locationOf(caller)}` : `module-level code in \`${g.file}\``;
    lines.push(`- ${label} — ${g.refs.length} call${g.refs.length === 1 ? '' : 's'} at ${g.refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
    if (caller) pushEvidence(evidence, caller, 'declaration', `caller (${g.refs.length} call site(s))`);
    for (const r of g.refs.slice(0, 3)) {
      const code = lineOfRef(index, r.file, r.line);
      if (code) lines.push(`  \`${code}\``);
    }
  }
  // Transitive callers.
  if (q.transitive && directCallerIds.size) {
    const callerEdges = new Map<string, Set<string>>();
    for (const e of graph) {
      if (e.relation !== 'calls' || !e.fromId) continue;
      const set = callerEdges.get(e.toId) ?? new Set<string>();
      set.add(e.fromId);
      callerEdges.set(e.toId, set);
    }
    const visited = new Set<string>(ids);
    let frontier = [...directCallerIds];
    let depth = 2;
    const indirect: Array<{ id: string; depth: number }> = [];
    while (frontier.length && depth <= 6) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const callerId of callerEdges.get(id) ?? []) {
          if (visited.has(callerId)) continue;
          visited.add(callerId);
          indirect.push({ id: callerId, depth });
          next.push(callerId);
        }
      }
      frontier = next;
      depth += 1;
    }
    if (indirect.length) {
      lines.push('');
      lines.push(`Transitively (indirect callers):`);
      for (const item of indirect.slice(0, 30)) {
        const s = index.symbolById.get(item.id);
        if (s) lines.push(`- depth ${item.depth}: \`${s.qualifiedName ?? s.name}\` at ${locationOf(s)}`);
      }
    }
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Call edges come from resolved call references; dispatch through unknown receivers or external modules is not guessed. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'callers', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, file: sym.file, line: sym.line, column: sym.column },
    callers: sorted.map((g) => ({ symbol: g.id ?? null, file: g.file, callSites: g.refs.map((r) => `${r.file}:${r.line}:${r.column}`) })),
  }, warnings);
}

function answerCallees(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'callees');
    return makeAnswer(index, q, 'callees', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot report what it calls. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  pushEvidence(evidence, sym);
  const refs = index.refs.filter((r) => r.isCall && r.callerId && ids.has(r.callerId));
  const resolved = refs.filter((r) => r.targetId);
  const unresolved = refs.filter((r) => !r.targetId && r.resolution !== 'external');
  const external = refs.filter((r) => r.resolution === 'external');
  const lines: string[] = [];
  lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}.`);
  if (!refs.length) {
    lines.push(`No call sites inside \`${sym.name}\` were found in the indexed code.`);
  } else {
    lines.push(`Inside \`${sym.name}\` there are ${refs.length} call site(s): ${resolved.length} resolve to indexed symbols, ${external.length} call external/builtin APIs, and ${unresolved.length} could not be resolved.`);
    if (resolved.length) {
      const grouped = new Map<string, IndexedRef[]>();
      for (const r of resolved) {
        const key = r.targetId!;
        const list = grouped.get(key) ?? [];
        list.push(r);
        grouped.set(key, list);
      }
      lines.push('Resolved calls:');
      for (const [targetId, list] of grouped) {
        const target = index.symbolById.get(targetId);
        if (!target) continue;
        const rel = list[0]!.isNew ? 'constructs' : 'calls';
        lines.push(`- ${rel} \`${target.qualifiedName ?? target.name}\` (${kindLabel(target)}) declared at ${locationOf(target)} — ${list.length} call site(s) at ${list.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
        pushEvidence(evidence, target, 'call', `${rel} at ${list.map((r) => `${r.file}:${r.line}`).join(', ')}`);
      }
    }
    if (external.length) {
      const names = [...new Set(external.map((r) => r.name))].sort();
      lines.push(`External/builtin callees (implementation not in the indexed tree): ${names.map((n) => `\`${n}\``).join(', ')}.`);
    }
    if (unresolved.length) {
      lines.push(`Unresolved callees (receiver/type could not be proved; not guessed):`);
      for (const r of unresolved.slice(0, 12)) {
        lines.push(`- ${locationOf(r)} — \`${r.name}\`${r.member ? ` via receiver \`${r.member.objectText}\`` : ''}: ${r.reason ?? 'could not resolve'}`);
      }
      if (unresolved.length > 12) lines.push(`- …and ${unresolved.length - 12} more unresolved call site(s).`);
    }
  }
  lines.push('');
  const status: EpistemicStatus = unresolved.length || index.truncated ? 'partial' : 'confirmed';
  lines.push(`${epistemicLine(status, unresolved.length ? 'Resolved calls are confirmed; unresolved call sites are listed rather than guessed.' : undefined)} Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'callees', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, file: sym.file, line: sym.line, column: sym.column },
    callees: resolved.map((r) => ({ file: r.file, line: r.line, column: r.column, target: r.targetId ?? null, name: r.name })),
    external: [...new Set(external.map((r) => r.name))],
    unresolved: unresolved.slice(0, 50).map((r) => ({ file: r.file, line: r.line, column: r.column, name: r.name, reason: r.reason ?? null })),
  }, warnings);
}

function answerDependencies(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'dependencies');
    return makeAnswer(index, q, 'dependencies', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot compute its dependency relationships. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  pushEvidence(evidence, sym);
  const graph = buildGraph(index);
  const lines: string[] = [];
  lines.push(`The declaration of \`${sym.name}\` is in ${describeLocation(sym)} (${kindLabel(sym)}).`);

  if (q.direction === 'dependencies') {
    const outgoing = graph.filter((e) => e.fromId && ids.has(e.fromId));
    if (!outgoing.length) {
      lines.push(`No statically resolved dependencies (calls, reads or type references) from the body of \`${sym.name}\` were found.`);
      lines.push('');
      const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
      lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
      return makeAnswer(index, q, 'dependencies', status, lines.join('\n'), evidence, { symbol: { name: sym.name, file: sym.file, line: sym.line }, dependencies: [] }, warnings);
    }
    const grouped = new Map<string, { target: IndexedSymbol; relations: Set<string>; refs: IndexedRef[] }>();
    for (const e of outgoing) {
      const target = index.symbolById.get(e.toId);
      if (!target) continue;
      const g = grouped.get(e.toId) ?? { target, relations: new Set<string>(), refs: [] };
      g.relations.add(e.relation);
      g.refs.push(e.ref);
      grouped.set(e.toId, g);
    }
    lines.push(`It depends on ${grouped.size} indexed symbol(s):`);
    for (const g of [...grouped.values()].sort((a, b) => (a.target.file < b.target.file ? -1 : a.target.file > b.target.file ? 1 : a.target.line - b.target.line))) {
      lines.push(`- \`${g.target.qualifiedName ?? g.target.name}\` (${kindLabel(g.target)}) at ${locationOf(g.target)} — ${[...g.relations].join(', ')} (${g.refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')})`);
      pushEvidence(evidence, g.target, 'reference', [...g.relations].join(', '));
    }
    if (q.transitive) {
      const outMap = new Map<string, Set<string>>();
      for (const e of graph) {
        if (!e.fromId) continue;
        const set = outMap.get(e.fromId) ?? new Set<string>();
        set.add(e.toId);
        outMap.set(e.fromId, set);
      }
      const visited = new Set<string>(ids);
      let frontier = [...ids];
      let depth = 2;
      const indirect: Array<{ id: string; depth: number }> = [];
      while (frontier.length && depth <= 6) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const to of outMap.get(id) ?? []) {
            if (visited.has(to)) continue;
            visited.add(to);
            indirect.push({ id: to, depth });
            next.push(to);
          }
        }
        frontier = next;
        depth += 1;
      }
      if (indirect.length) {
        lines.push('Transitive dependencies:');
        for (const item of indirect.slice(0, 40)) {
          const s = index.symbolById.get(item.id);
          if (s) lines.push(`- depth ${item.depth}: \`${s.qualifiedName ?? s.name}\` at ${locationOf(s)}`);
        }
      }
    }
    lines.push('');
    const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
    lines.push(`${epistemicLine(status)} Dependencies are resolved references/calls inside \`${sym.name}\`; unresolved calls to external APIs are not shown as symbol dependencies. Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'dependencies', status, lines.join('\n'), evidence, {
      symbol: { name: sym.name, file: sym.file, line: sym.line, column: sym.column },
      direction: 'dependencies',
      dependencies: [...grouped.values()].map((g) => ({ symbol: g.target.qualifiedName ?? g.target.name, file: g.target.file, line: g.target.line, column: g.target.column, relations: [...g.relations] })),
    }, warnings);
  }

  // Dependents: symbols/functions whose bodies reference or call this symbol.
  const incoming = graph.filter((e) => e.toId && ids.has(e.toId));
  interface DepGroup { id?: string; file: string; relations: Set<string>; refs: IndexedRef[] }
  const groups = new Map<string, DepGroup>();
  for (const e of incoming) {
    const key = e.fromId ?? `module:${e.fromFile}`;
    const g = groups.get(key) ?? { ...(e.fromId ? { id: e.fromId } : {}), file: e.fromFile, relations: new Set<string>(), refs: [] };
    g.relations.add(e.relation);
    g.refs.push(e.ref);
    groups.set(key, g);
  }
  const functionGroups = [...groups.values()].filter((g) => !!g.id && (() => {
    const s = index.symbolById.get(g.id!);
    return !!s && (CALLABLE_KINDS.has(s.kind) || s.kind === 'class');
  })());
  const moduleGroups = [...groups.values()].filter((g) => !g.id);
  if (!groups.size) {
    lines.push(`No indexed symbols or module-level code reference or call \`${sym.name}\`. Nothing depends on it in the statically resolved graph.`);
    lines.push('');
    const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
    lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'dependencies', status, lines.join('\n'), evidence, {
      symbol: { name: sym.name, file: sym.file, line: sym.line, column: sym.column }, direction: 'dependents', dependents: [],
    }, warnings);
  }
  lines.push(`Direct dependents of \`${sym.name}\` (symbols whose bodies or types reference/call it):`);
  for (const g of [...functionGroups, ...moduleGroups]) {
    if (g.id) {
      const s = index.symbolById.get(g.id);
      if (!s) continue;
      const relList = [...g.relations].join(', ');
      lines.push(`- \`${s.qualifiedName ?? s.name}\` (${kindLabel(s)}) at ${locationOf(s)} — ${relList} at ${g.refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
      pushEvidence(evidence, s, 'declaration', `dependent (${relList})`);
    } else {
      lines.push(`- module-level code in \`${g.file}\` — ${[...g.relations].join(', ')} at ${g.refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
      evidence.push({ kind: 'reference', file: g.file, line: g.refs[0]?.line, column: g.refs[0]?.column, detail: `module-level ${[...g.relations].join(', ')}` });
    }
  }
  // Compute transitive dependents (reverse edges) for call/reference edges.
  const reverse = new Map<string, Set<string>>();
  for (const e of graph) {
    if (!e.fromId) continue;
    const set = reverse.get(e.toId) ?? new Set<string>();
    set.add(e.fromId);
    reverse.set(e.toId, set);
  }
  const directIds = new Set(functionGroups.map((g) => g.id).filter((id): id is string => !!id));
  const visited = new Set<string>([...ids, ...directIds]);
  let frontier = [...directIds];
  let depth = 2;
  const indirect: Array<{ id: string; depth: number; relations: Set<string> }> = [];
  while (frontier.length && depth <= 6) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const dependent of reverse.get(id) ?? []) {
        if (visited.has(dependent)) continue;
        visited.add(dependent);
        const rels = new Set<string>();
        for (const e of graph) if (e.fromId === dependent && e.toId === id) rels.add(e.relation);
        indirect.push({ id: dependent, depth, relations: rels });
        next.push(dependent);
      }
    }
    frontier = next;
    depth += 1;
  }
  if (indirect.length) {
    lines.push('');
    lines.push(`Transitive dependents (${q.transitive ? 'indirect references' : 'indirect impact'}):`);
    for (const item of indirect.slice(0, 40)) {
      const s = index.symbolById.get(item.id);
      if (s) lines.push(`- depth ${item.depth}: \`${s.qualifiedName ?? s.name}\` at ${locationOf(s)}`);
    }
    if (indirect.length > 40) lines.push(`- …and ${indirect.length - 40} more.`);
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Direct dependents come from resolved references/calls; indirect dependents follow those edges up to 6 hops. Dynamic dispatch, reflection and external callers are not guessed. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'dependencies', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, file: sym.file, line: sym.line, column: sym.column },
    direction: 'dependents',
    dependents: [...groups.values()].map((g) => ({
      symbol: g.id ?? null,
      file: g.file,
      relations: [...g.relations],
      sites: g.refs.map((r) => `${r.file}:${r.line}:${r.column}`),
    })),
    transitive: indirect.map((i) => ({ symbol: i.id, depth: i.depth })),
  }, warnings);
}

/* ------------------------- duplicates / files / exports -------------------- */

function answerDuplicates(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const name = q.symbol ?? opts.symbol;
  if (!name) {
    return makeAnswer(index, q, 'duplicates', 'unresolved',
      'No symbol name was given, so I cannot check whether it is declared in multiple locations.',
      evidence, {}, []);
  }
  const fileFilter = q.file ? normalizePath(q.file) : undefined;
  const parts = name.split('.');
  const simple = parts[parts.length - 1]!;
  const matched = index.symbols.filter((s) => {
    if (s.name !== simple) return false;
    if (fileFilter && s.file !== fileFilter) return false;
    if (parts.length > 1) {
      const qn = s.qualifiedName ?? s.name;
      if (qn !== name && !qn.endsWith(`.${name}`)) return false;
    }
    return true;
  });
  const imports = matched.filter((s) => s.kind === 'import');
  const real = matched.filter((s) => s.kind !== 'import' && s.kind !== 'type-parameter');
  const lines: string[] = [];
  if (!real.length && !imports.length) {
    lines.push(`I did not find any declaration of \`${name}\`${fileFilter ? ` in \`${fileFilter}\`` : ''} in the indexed files.`);
    lines.push('');
    lines.push(`${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'duplicates', 'unresolved', lines.join('\n'), evidence, { symbol: name, declarations: [] }, warnings);
  }
  if (!real.length && imports.length) {
    lines.push(`\`${name}\` has no declaration of its own in the indexed code; it appears as ${imports.length} import binding(s):`);
    for (const s of imports) {
      const f = index.fileByPath.get(s.file);
      const target = f ? (s.importTarget ?? resolveImportBinding(index, f, s)) : undefined;
      const targetText = target?.status === 'local'
        ? `→ resolves to ${target.symbolId ? (() => { const t = index.symbolById.get(target.symbolId!); return t ? `${locationOf(t)}` : target.symbolId; })() : 'an indexed export'}`
        : target?.status === 'external' ? `→ external module (${target.reason ?? target.specifier})`
          : target?.status === 'unresolved' ? `→ unresolved (${target.reason ?? ''})`
            : '';
      lines.push(`- ${locationOf(s)} in \`${s.file}\` from "${s.importSpecifier}" ${targetText}`);
      pushEvidence(evidence, s, 'import');
      if (target?.status === 'local' && target.symbolId) {
        const t = index.symbolById.get(target.symbolId);
        if (t) pushEvidence(evidence, t);
      }
    }
    lines.push('');
    lines.push(`${epistemicLine('confirmed')} Import bindings are aliases, not separate declarations of the symbol. Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'duplicates', 'confirmed', lines.join('\n'), evidence, {
      symbol: name, declarations: [], imports: imports.map((s) => ({ file: s.file, line: s.line, column: s.column, specifier: s.importSpecifier })),
    }, warnings);
  }
  // Group by file+scope.
  const groups = new Map<string, IndexedSymbol[]>();
  for (const s of real) {
    const key = `${s.file}\u0000${s.scopeId ?? ''}\u0000${s.name}`;
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }
  const sameScopeDuplicateGroups: IndexedSymbol[][] = [];
  const legitGroups: Array<{ kind: string; symbols: IndexedSymbol[] }> = [];
  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const hasDuplicate = group.some((s) => s.duplicate);
    const callables = group.filter((s) => CALLABLE_KINDS.has(s.kind));
    const impls = callables.filter((s) => s.hasBody !== false);
    const interfaces = group.filter((s) => s.kind === 'interface');
    const namespaces = group.filter((s) => s.kind === 'namespace');
    const enums = group.filter((s) => s.kind === 'enum');
    if (hasDuplicate || (impls.length > 1)) {
      sameScopeDuplicateGroups.push(group);
    } else if (interfaces.length > 1) {
      legitGroups.push({ kind: 'interface merging', symbols: group });
    } else if (namespaces.length > 1) {
      legitGroups.push({ kind: 'namespace merging', symbols: group });
    } else if (enums.length > 1) {
      legitGroups.push({ kind: 'enum merging', symbols: group });
    } else if (callables.length > 1) {
      legitGroups.push({ kind: 'overload declarations', symbols: group });
    } else {
      sameScopeDuplicateGroups.push(group);
    }
  }
  // Presentation symbols: hide signature-only overload declarations (listed separately).
  const primary = real.filter((s) => !s.implementationId);
  const overloadSigs = real.filter((s) => !!s.implementationId);
  const distinctFiles = [...new Set(primary.map((s) => s.file))].sort();
  const distinctScopes = new Set(primary.map((s) => `${s.file}#${s.scopeId}`));
  const multipleLocations = primary.length > 1 || sameScopeDuplicateGroups.length > 0;
  if (!multipleLocations) {
    const sym = primary[0]!;
    lines.push(`No — \`${name}\` is declared in exactly one location${fileFilter ? ` in \`${fileFilter}\`` : ''}: ${describeLocation(sym)}, as a ${kindLabel(sym)}.`);
    pushEvidence(evidence, sym);
    if (overloadSigs.length) {
      lines.push(`It also has ${overloadSigs.length} overload signature declaration(s) (not separate competing definitions): ${overloadSigs.map((s) => locationOf(s)).join(', ')}.`);
      for (const s of overloadSigs) pushEvidence(evidence, s, 'declaration', 'overload signature');
    }
    lines.push('');
    lines.push(`${epistemicLine('confirmed')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'duplicates', 'confirmed', lines.join('\n'), evidence, {
      symbol: name, multipleLocations: false,
      declarations: [{ file: sym.file, line: sym.line, column: sym.column, kind: sym.kind }],
    }, warnings);
  }
  lines.push(`Yes — \`${name}\` is declared in multiple locations: ${primary.length} declaration(s) across ${distinctScopes.size} scope(s) in ${distinctFiles.length} file(s).`);
  if (sameScopeDuplicateGroups.length) {
    lines.push('');
    lines.push('Conflicting duplicates in the same scope (the engine does not pick one):');
    for (const group of sameScopeDuplicateGroups) {
      lines.push(`- Scope in \`${group[0]!.file}\` declares \`${name}\` ${group.length} times:`);
      for (const s of group) {
        lines.push(`  - ${locationOf(s)} — ${kindLabel(s)} \`${s.name}\`${s.qualifiedName ? ` (\`${s.qualifiedName}\`)` : ''}`);
        lines.push(`    \`${excerptOf(s)}\``);
        pushEvidence(evidence, s, 'declaration', 'duplicate declaration in the same scope');
      }
    }
  }
  if (legitGroups.length) {
    lines.push('');
    lines.push('Legitimate declaration groups (not conflicting duplicates):');
    for (const g of legitGroups) {
      lines.push(`- ${g.kind}: ${g.symbols.map((s) => `${locationOf(s)} (${kindLabel(s)})`).join(', ')}`);
      for (const s of g.symbols) pushEvidence(evidence, s, 'declaration', g.kind);
    }
  }
  lines.push('');
  lines.push('Separate declarations in different scopes/files:');
  for (const s of primary.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))) {
    const scopeLabel = s.parent ? `inside \`${s.parent}\`` : (s.exported ? 'exported top-level' : 'module/top-level');
    lines.push(`- ${locationOf(s)} — ${kindLabel(s)} \`${s.name}\`${s.qualifiedName && s.qualifiedName !== s.name ? ` (\`${s.qualifiedName}\`)` : ''}, ${scopeLabel}`);
    lines.push(`  \`${excerptOf(s)}\``);
    pushEvidence(evidence, s, 'declaration');
  }
  if (overloadSigs.length) {
    lines.push(`Overload signature declarations (belonging to an implementation, not competing definitions): ${overloadSigs.map((s) => locationOf(s)).join(', ')}.`);
  }
  if (fileFilter) {
    const elsewhere = index.symbols.filter((s) => s.name === simple && s.file !== fileFilter && s.kind !== 'import' && !s.implementationId).length;
    if (elsewhere) lines.push(`Note: this answer is restricted to \`${fileFilter}\`; ${elsewhere} further declaration(s) of the same name exist in other indexed files.`);
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Multiple declarations are reported exactly as found; no declaration is arbitrarily preferred. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'duplicates', status, lines.join('\n'), evidence, {
    symbol: name, multipleLocations: true, count: primary.length,
    declarations: primary.map((s) => ({ file: s.file, line: s.line, column: s.column, kind: s.kind, qualifiedName: s.qualifiedName ?? s.name, duplicateInScope: !!s.duplicate })),
  }, warnings);
}

function exportEntryDescription(index: CodeIndex, file: IndexedFile, entry: ExportEntry): { sentence: string; evidence: EvidenceItem; targetId?: string } | null {
  const name = entry.exportedName;
  if (entry.fromSpecifier) {
    const mod = file.lang === 'python'
      ? resolvePythonModule(index, file, entry.fromSpecifier)
      : resolveJsModule(index, file, entry.fromSpecifier);
    if (entry.isNamespace) {
      const targetPath = mod.status === 'local' ? mod.path : undefined;
      return {
        sentence: `\`${name}\` — namespace re-export (\`export * as ${name} from "${entry.fromSpecifier}"\`)${targetPath ? ` → module \`${targetPath}\`` : ` — ${mod.status === 'external' ? 'external module' : 'unresolved'}`}`,
        evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, detail: `export * as ${name} from "${entry.fromSpecifier}"` },
      };
    }
    if (mod.status === 'local') {
      const targetFile = index.fileByPath.get(mod.path);
      const importedName = entry.importedName ?? name;
      const found = targetFile ? lookupExport(index, targetFile, importedName, new Set()) : undefined;
      const targetSym = found?.status === 'found' && found.symbolId ? index.symbolById.get(found.symbolId) : undefined;
      return {
        sentence: `\`${name}\` — re-export from \`${mod.path}\`${entry.importedName && entry.importedName !== name ? ` (as \`${entry.importedName}\`)` : ''}${targetSym ? ` → ${kindLabel(targetSym)} \`${targetSym.qualifiedName ?? targetSym.name}\` at ${locationOf(targetSym)}` : ''}`,
        evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, detail: `re-export ${name} from "${entry.fromSpecifier}"` },
        ...(targetSym ? { targetId: targetSym.id } : {}),
      };
    }
    return {
      sentence: `\`${name}\` — re-export from "${entry.fromSpecifier}" (${mod.status === 'external' ? 'external module; not indexed' : `unresolved: ${mod.reason ?? ''}`})`,
      evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, detail: `re-export ${name} from "${entry.fromSpecifier}"` },
    };
  }
  if (entry.symbolId) {
    const sym = index.symbolById.get(entry.symbolId);
    if (sym) {
      return {
        sentence: `\`${name}\`${name !== sym.name ? ` (declared as \`${sym.name}\`)` : ''} — ${kindLabel(sym)} at ${locationOf(sym)}`,
        evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, symbol: sym.qualifiedName ?? sym.name, code: excerptOf(sym) },
        targetId: sym.id,
      };
    }
  }
  if (entry.localName) {
    const map = file.scopeSymbols.get(file.moduleScopeId);
    const candidates = map?.get(entry.localName) ?? [];
    const decl = pickDeclaration(candidates);
    if (decl) {
      return {
        sentence: `\`${name}\`${name !== decl.name ? ` (local \`${decl.name}\`)` : ''} — ${kindLabel(decl)} at ${locationOf(decl)}`,
        evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, symbol: decl.name, code: excerptOf(decl) },
        targetId: decl.implementationId ?? decl.id,
      };
    }
    return {
      sentence: `\`${name}\` — re-exports local name \`${entry.localName}\`, which is not declared in ${file.path}`,
      evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, detail: 'unresolved local re-export' },
    };
  }
  if (entry.expression !== undefined) {
    return {
      sentence: `\`${name}\` — default export expression \`${entry.expression.length > 120 ? `${entry.expression.slice(0, 117)}...` : entry.expression}\` (not a named declaration)`,
      evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column, detail: `export default ${entry.expression.slice(0, 120)}` },
    };
  }
  return {
    sentence: `\`${name}\` — exported name (declaration not resolved)`,
    evidence: { kind: 'export', file: file.path, line: entry.line, column: entry.column },
  };
}

function answerExports(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const fileFilter = q.file ? normalizePath(q.file) : undefined;
  // Symbol-export question: "is foo exported [from src/a.ts]?"
  const asksSymbolStatus = !!q.symbol && (/\bis\s+[`"']?[A-Za-z_$]|是否导出|\bexported\b.*\?/i.test(q.raw) ? !/\bexports?\s+of\b|\bwhat\s+(?:does|do)\b.*\bexport\b|导出了什么|导出了哪些/u.test(q.raw) : false)
    || (!!q.symbol && !!fileFilter && /\bexported\b|导出/u.test(q.raw));
  if (asksSymbolStatus && q.symbol) {
    const sel = selectSymbol(index, q, opts);
    if (!sel.symbol) {
      if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'exports');
      return makeAnswer(index, q, 'exports', 'unresolved',
        `I could not locate \`${q.symbol}\`, so I cannot say whether it is exported. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
        evidence, { symbol: q.symbol }, warnings);
    }
    const sym = sel.symbol;
    pushEvidence(evidence, sym);
    const file = index.fileByPath.get(sym.file);
    const exportNames: string[] = [];
    if (sym.defaultExport) exportNames.push('default');
    if (sym.exported) exportNames.push(sym.name);
    // Scan export maps for any entry pointing to this symbol.
    for (const f of index.files) {
      for (const entry of f.exportMap.values()) {
        if (entry.symbolId === sym.id || (entry.localName === sym.name && f.path === sym.file)) {
          if (!exportNames.includes(entry.exportedName)) exportNames.push(entry.exportedName);
          evidence.push({ kind: 'export', file: f.path, line: entry.line, column: entry.column, symbol: sym.name, detail: `exported as ${entry.exportedName}` });
        }
      }
    }
    if (!exportNames.length) {
      if (sym.kind === 'import') {
        const target = sym.importTarget ?? (file ? resolveImportBinding(index, file, sym) : undefined);
        lines.push(`\`${sym.name}\` in \`${sym.file}\` is an import binding, not an exported declaration${target ? ` (${target.status === 'local' ? 'resolves to an indexed symbol' : target.status})` : ''}.`);
      } else {
        lines.push(`No — \`${sym.name}\` is declared in ${describeLocation(sym)} but is not exported from \`${sym.file}\` (it is module-local${sym.parentId ? `, inside \`${sym.parent}\`` : ''}).`);
      }
    } else {
      lines.push(`Yes — \`${sym.name}\` in ${describeLocation(sym)} is exported from \`${sym.file}\` as: ${exportNames.map((n) => n === 'default' ? 'the default export' : `\`${n}\``).join(', ')}.`);
    }
    lines.push('');
    const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
    lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'exports', status, lines.join('\n'), evidence, {
      symbol: sym.name, file: sym.file, exported: exportNames.length > 0, exportNames,
    }, warnings);
  }
  if (!fileFilter) {
    return makeAnswer(index, q, 'exports', 'unresolved',
      'Name a file to list its exports — for example: `what does src/index.ts export?`.',
      evidence, {}, warnings);
  }
  const file = index.fileByPath.get(fileFilter);
  if (!file) {
    lines.push(`\`${fileFilter}\` is not one of the indexed source files (${scopeSummary(index)}).`);
    return makeAnswer(index, q, 'exports', 'unresolved', lines.join('\n'), evidence, { file: fileFilter, exports: [] }, warnings);
  }
  const entries = [...file.exportMap.values()].sort((a, b) => (a.line - b.line) || (a.exportedName < b.exportedName ? -1 : 1));
  const stars = file.starExports ?? [];
  if (!entries.length && !stars.length) {
    lines.push(`\`${file.path}\` has no exports that resolve to a declaration in the indexed code.`);
    return makeAnswer(index, q, 'exports', 'confirmed', lines.join('\n'), evidence, { file: file.path, exports: [] }, warnings);
  }
  lines.push(`\`${file.path}\` exports ${entries.length} name(s)${stars.length ? ` plus ${stars.length} star re-export(s)` : ''}:`);
  for (const entry of entries.slice(0, 80)) {
    const desc = exportEntryDescription(index, file, entry);
    if (!desc) continue;
    lines.push(`- ${desc.sentence}`);
    evidence.push(desc.evidence);
  }
  if (entries.length > 80) lines.push(`- …and ${entries.length - 80} more export(s).`);
  for (const star of stars) {
    const mod = file.lang === 'python'
      ? resolvePythonModule(index, file, star.fromSpecifier ?? '')
      : resolveJsModule(index, file, star.fromSpecifier ?? '');
    lines.push(`- \`*\` — all exports re-exported from "${star.fromSpecifier}" (${mod.status === 'local' ? `module \`${mod.path}\`` : mod.status === 'external' ? 'external module; not indexed' : `unresolved: ${mod.reason ?? ''}`})`);
    evidence.push({ kind: 'export', file: file.path, line: star.line, column: star.column, detail: `export * from "${star.fromSpecifier}"` });
  }
  if (file.lang === 'python') lines.push('(Python does not have explicit export keywords; top-level names are importable. `__all__` entries, when present, are included.)');
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Exports are listed from the file's export declarations/re-exports, with re-export targets resolved where possible. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'exports', status, lines.join('\n'), evidence, {
    file: file.path,
    exports: entries.map((e) => ({ name: e.exportedName, local: e.localName ?? null, from: e.fromSpecifier ?? null, line: e.line, column: e.column })),
    stars: stars.map((s) => ({ from: s.fromSpecifier ?? null, line: s.line, column: s.column })),
  }, warnings);
}

function answerImports(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const fileFilter = q.file ? normalizePath(q.file) : undefined;
  const symbolName = q.symbol;
  const records: Array<{ file: IndexedFile; record: ImportRecord }> = [];
  for (const file of index.files) {
    if (fileFilter && file.path !== fileFilter) continue;
    for (const record of file.imports) {
      if (symbolName) {
        const matches = record.bindings.some((b) => b.local === symbolName || b.imported === symbolName);
        if (!matches) continue;
      }
      records.push({ file, record });
    }
  }
  if (!records.length) {
    if (symbolName) {
      lines.push(`I found no import binding named \`${symbolName}\`${fileFilter ? ` in \`${fileFilter}\`` : ''} in the indexed files.`);
    } else if (fileFilter) {
      const f = index.fileByPath.get(fileFilter);
      if (!f) lines.push(`\`${fileFilter}\` is not one of the indexed source files (${scopeSummary(index)}).`);
      else lines.push(`\`${f.path}\` has no import statements that name a local binding.`);
    } else {
      lines.push('Name a file or symbol to inspect imports — for example: `what does src/app.ts import?`');
    }
    lines.push('');
    const status: EpistemicStatus = index.truncated ? 'incomplete' : (fileFilter && !index.fileByPath.has(fileFilter) ? 'unresolved' : 'confirmed');
    lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'imports', status, lines.join('\n'), evidence, { imports: [] }, warnings);
  }
  if (symbolName && !fileFilter) lines.push(`Import bindings matching \`${symbolName}\`: ${records.length} record(s) across ${new Set(records.map((r) => r.file.path)).size} file(s):`);
  else lines.push(`\`${fileFilter}\` imports from ${new Set(records.map((r) => r.record.specifier)).size} module(s):`);
  for (const { file, record } of records) {
    const mod = file.lang === 'python'
      ? resolvePythonModule(index, file, record.specifier)
      : resolveJsModule(index, file, record.specifier);
    const targetDesc = mod.status === 'local'
      ? `→ local module \`${mod.path}\``
      : mod.status === 'external' ? `→ external (${mod.reason})` : `→ unresolved (${mod.reason})`;
    lines.push(`- ${file.path}:${record.line}:${record.column} — \`import ... from "${record.specifier}"\` ${targetDesc}`);
    evidence.push({ kind: 'import', file: file.path, line: record.line, column: record.column, detail: `from "${record.specifier}" (${mod.status})` });
    for (const b of record.bindings) {
      if (symbolName && b.local !== symbolName && b.imported !== symbolName) continue;
      const sym = b.symbolId ? index.symbolById.get(b.symbolId) : undefined;
      const target = sym?.importTarget;
      let targetText = '';
      if (target) {
        if (target.status === 'local' && target.symbolId) {
          const tsym = index.symbolById.get(target.symbolId);
          targetText = tsym ? ` → ${kindLabel(tsym)} \`${tsym.qualifiedName ?? tsym.name}\` at ${locationOf(tsym)}` : ' → local symbol';
          if (tsym) evidence.push({ kind: 'declaration', file: tsym.file, line: tsym.line, column: tsym.column, symbol: tsym.qualifiedName ?? tsym.name, code: excerptOf(tsym) });
        } else if (target.status === 'namespace' && target.file) {
          targetText = ` → module namespace \`${target.file}\``;
        } else if (target.status === 'external') {
          targetText = ` → external module (${target.reason ?? record.specifier})`;
        } else if (target.status === 'unresolved') {
          targetText = ` → unresolved export (${target.reason ?? 'not exported'})`;
        }
      } else if (mod.status === 'local') {
        const targetFile = index.fileByPath.get(mod.path);
        if (targetFile) {
          const res = lookupExport(index, targetFile, b.imported, new Set());
          if (res.status === 'found' && res.symbolId) {
            const tsym = index.symbolById.get(res.symbolId);
            if (tsym) targetText = ` → ${kindLabel(tsym)} \`${tsym.qualifiedName ?? tsym.name}\` at ${locationOf(tsym)}`;
          } else if (res.status === 'namespace' && res.file) targetText = ` → module namespace \`${res.file}\``;
          else targetText = ` → unresolved export (${res.reason ?? 'not exported'})`;
        }
      }
      lines.push(`  - local \`${b.local}\` ← imported \`${b.imported}\` (${b.kind})${targetText}`);
    }
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Import targets are resolved by module/path rules; external packages are named but their internals are not indexed. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'imports', status, lines.join('\n'), evidence, {
    file: fileFilter ?? null,
    symbol: symbolName ?? null,
    records: records.map(({ file, record }) => ({
      file: file.path, specifier: record.specifier, line: record.line, column: record.column,
      bindings: record.bindings.map((b) => ({ local: b.local, imported: b.imported, kind: b.kind })),
    })),
  }, warnings);
}

function answerFileSymbols(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const fileFilter = q.file ? normalizePath(q.file) : undefined;
  const lines: string[] = [];
  if (!fileFilter) {
    return makeAnswer(index, q, 'file-symbols', 'unresolved',
      'Name the file whose symbols you want — for example: `what symbols are defined in src/app.ts?`.',
      evidence, {}, warnings);
  }
  const file = index.fileByPath.get(fileFilter);
  if (!file) {
    lines.push(`\`${fileFilter}\` is not one of the indexed source files (${scopeSummary(index)}).`);
    return makeAnswer(index, q, 'file-symbols', 'unresolved', lines.join('\n'), evidence, { file: fileFilter, symbols: [] }, warnings);
  }
  const hint = kindHintFromText(q.raw);
  let symbols = file.symbols.filter((s) => s.kind !== 'import' && s.kind !== 'type-parameter' && s.kind !== 'parameter');
  if (hint) {
    const hinted = symbols.filter((s) => matchesKindHint(s, hint));
    if (hinted.length) symbols = hinted;
  }
  // Hide overload signature declarations by default (the implementation is shown).
  const primary = symbols.filter((s) => !s.implementationId);
  if (!primary.length) {
    lines.push(`No matching symbols were found in \`${file.path}\`${hint ? ' for the requested kind' : ''}.`);
    lines.push('');
    lines.push(`${epistemicLine('confirmed')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'file-symbols', 'confirmed', lines.join('\n'), evidence, { file: file.path, symbols: [] }, warnings);
  }
  lines.push(`\`${file.path}\` (${file.lang}) declares ${primary.length} symbol(s)${hint ? ' matching the requested kind' : ''}:`);
  for (const s of primary.slice(0, 120)) {
    const mods = modifiersOf(s);
    const exportText = mods.length ? ` [${mods.join(', ')}]` : '';
    const qn = s.qualifiedName && s.qualifiedName !== s.name ? ` — \`${s.qualifiedName}\`` : '';
    lines.push(`- ${locationOf(s)} — ${kindLabel(s)} \`${s.name}\`${qn}${exportText}`);
    if (evidence.length < 40) pushEvidence(evidence, s );
  }
  if (primary.length > 120) lines.push(`- …and ${primary.length - 120} more.`);
  const imports = file.symbols.filter((s) => s.kind === 'import');
  if (imports.length) {
    lines.push('');
    lines.push(`Imports (bindings, not local declarations): ${imports.map((s) => `\`${s.name}\``).join(', ')}.`);
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} Symbols are listed from declarations in the file; members are included with their qualified names. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'file-symbols', status, lines.join('\n'), evidence, {
    file: file.path,
    symbols: primary.map((s) => ({ name: s.name, qualifiedName: s.qualifiedName ?? s.name, kind: s.kind, line: s.line, column: s.column, exported: s.exported || !!s.defaultExport })),
  }, warnings);
}

function answerFileOverview(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const fileFilter = q.file ? normalizePath(q.file) : undefined;
  if (!fileFilter) {
    return makeAnswer(index, q, 'file-overview', 'unresolved',
      'Name the file you want an overview of — for example: `what does src/state.ts do?`.',
      evidence, {}, warnings);
  }
  let file = index.fileByPath.get(fileFilter);
  if (!file) {
    const matches = index.files.filter((f) => f.path === fileFilter
      || f.path.endsWith(`/${fileFilter}`)
      || f.path.split('/').pop() === fileFilter);
    if (matches.length === 1) {
      file = matches[0]!;
    } else if (matches.length > 1) {
      const listing = matches.slice(0, 20).map((f) => `\`${f.path}\``).join(', ');
      lines.push(`More than one indexed file matches \`${fileFilter}\`: ${listing}. Name the full path for an unambiguous overview.`);
      for (const f of matches.slice(0, 20)) {
        evidence.push({ kind: 'note', file: f.path, line: 1, detail: 'matching file candidate' });
      }
      return makeAnswer(index, q, 'file-overview', 'ambiguous', lines.join('\n'), evidence, {
        file: fileFilter, candidates: matches.map((f) => f.path),
      }, warnings);
    }
  }
  if (!file) {
    return makeAnswer(index, q, 'file-overview', 'unresolved',
      `\`${fileFilter}\` is not one of the indexed source files (${scopeSummary(index)}).`,
      evidence, { file: fileFilter }, warnings);
  }

  const lineCount = file.text ? file.text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
  const top = file.symbols.filter((s) => !s.parentId
    && s.kind !== 'import' && s.kind !== 'type-parameter' && s.kind !== 'parameter'
    && !s.implementationId);
  const counts: Record<string, number> = {
    functions: 0, classes: 0, types: 0, constants: 0, variables: 0, other: 0,
  };
  for (const s of top) {
    if (s.kind === 'function' || s.kind === 'method') counts.functions! += 1;
    else if (s.kind === 'class' || s.kind === 'namespace') counts.classes! += 1;
    else if (s.kind === 'interface' || s.kind === 'type' || s.kind === 'enum') counts.types! += 1;
    else if (s.kind === 'constant') counts.constants! += 1;
    else if (s.kind === 'variable') counts.variables! += 1;
    else counts.other! += 1;
  }
  const summaryParts = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  const entries = [...file.exportMap.values()]
    .sort((a, b) => (a.line - b.line) || (a.exportedName < b.exportedName ? -1 : 1));
  const stars = file.starExports ?? [];
  const exportNames = entries.map((e) => e.exportedName);
  const importRecords = file.imports.slice().sort((a, b) => (a.line - b.line) || (a.specifier < b.specifier ? -1 : 1));
  const importDetails: Array<{ specifier: string; status: string; target: string | null; line: number }> = [];
  for (const record of importRecords) {
    const mod = file.lang === 'python'
      ? resolvePythonModule(index, file, record.specifier)
      : resolveJsModule(index, file, record.specifier);
    importDetails.push({
      specifier: record.specifier,
      status: mod.status,
      target: mod.status === 'local' ? mod.path : null,
      line: record.line,
    });
    evidence.push({
      kind: 'import', file: file.path, line: record.line, column: record.column,
      detail: `imports "${record.specifier}" (${mod.status === 'local' ? `local module ${mod.path}` : mod.status})`,
    });
  }
  const importedBy: string[] = [];
  for (const other of index.files) {
    if (other.path === file.path) continue;
    let hit = false;
    for (const record of other.imports) {
      const mod = other.lang === 'python'
        ? resolvePythonModule(index, other, record.specifier)
        : resolveJsModule(index, other, record.specifier);
      if (mod.status === 'local' && mod.path === file.path) { hit = true; break; }
    }
    if (hit) importedBy.push(other.path);
  }
  importedBy.sort();

  lines.push(`\`${file.path}\` is a ${file.lang} source file with ${lineCount} line(s).`);
  if (top.length) {
    lines.push(`It has ${top.length} top-level declaration(s): ${summaryParts.join(', ')}.`);
  } else {
    lines.push('It has no top-level declarations in the indexed structure.');
  }
  if (entries.length || stars.length) {
    lines.push(`Exports: ${entries.length} name(s)${stars.length ? ` plus ${stars.length} star re-export(s)` : ''}${exportNames.length ? ` — ${exportNames.slice(0, 16).map((n) => `\`${n}\``).join(', ')}${exportNames.length > 16 ? `, +${exportNames.length - 16} more` : ''}` : ''}.`);
    for (const entry of entries.slice(0, 12)) {
      const desc = exportEntryDescription(index, file, entry);
      if (!desc) continue;
      lines.push(`- ${desc.sentence}`);
      evidence.push(desc.evidence);
    }
    if (entries.length > 12) lines.push(`- …and ${entries.length - 12} more export(s).`);
    for (const star of stars.slice(0, 8)) {
      const mod = file.lang === 'python'
        ? resolvePythonModule(index, file, star.fromSpecifier ?? '')
        : resolveJsModule(index, file, star.fromSpecifier ?? '');
      lines.push(`- \`*\` — re-exported from "${star.fromSpecifier}" (${mod.status === 'local' ? `module \`${mod.path}\`` : mod.status === 'external' ? 'external module; not indexed' : `unresolved: ${mod.reason ?? ''}`})`);
    }
  } else {
    lines.push('It has no exports that resolve to a declaration in the indexed code.');
  }
  const locals = top.filter((s) => !s.exported && !s.defaultExport);
  if (locals.length) {
    lines.push(`Other top-level declarations (not exported directly): ${locals.slice(0, 12).map((s) => `\`${s.name}\` (${kindLabel(s)} at line ${s.line})`).join(', ')}${locals.length > 12 ? `, +${locals.length - 12} more` : ''}.`);
  }
  if (importDetails.length) {
    const formatted = importDetails.slice(0, 10).map((i) => {
      const target = i.status === 'local' ? `local \`${i.target}\`` : i.status === 'external' ? 'external package' : 'unresolved';
      return `\`${i.specifier}\` (${target})`;
    });
    lines.push(`Imports ${importDetails.length} module(s): ${formatted.join(', ')}${importDetails.length > 10 ? `, +${importDetails.length - 10} more` : ''}.`);
  } else {
    lines.push('It has no import statements in the indexed structure.');
  }
  if (importedBy.length) {
    lines.push(`Imported by ${importedBy.length} indexed file(s): ${importedBy.slice(0, 10).map((p) => `\`${p}\``).join(', ')}${importedBy.length > 10 ? `, +${importedBy.length - 10} more` : ''}.`);
    for (const p of importedBy.slice(0, 10)) {
      evidence.push({ kind: 'reference', file: p, line: 1, detail: `imports \`${file.path}\`` });
    }
  } else {
    lines.push('No indexed file directly imports this module.');
  }
  for (const s of top.slice(0, 16)) pushEvidence(evidence, s, 'declaration', 'top-level declaration');
  if (lines.length) lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'confirmed';
  lines.push(`${epistemicLine(status)} This overview lists declarations, exports, imports and direct importers from the symbolic index; it does not infer runtime behaviour beyond those structural facts. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'file-overview', status, lines.join('\n'), evidence, {
    file: file.path,
    lang: file.lang,
    lineCount,
    symbolCounts: counts,
    declarations: top.map((s) => ({ name: s.name, kind: s.kind, line: s.line, column: s.column, exported: s.exported || !!s.defaultExport })),
    exports: entries.map((e) => ({ name: e.exportedName, line: e.line, column: e.column, from: e.fromSpecifier ?? null })),
    imports: importDetails,
    importedBy,
  }, warnings);
}

/* ----------------------------- call resolution ----------------------------- */

function formatCallRefResolution(index: CodeIndex, q: CodeQuestion, ref: IndexedRef): CodeAnswer {
  const evidence: EvidenceItem[] = [{
    kind: 'call', file: ref.file, line: ref.line, column: ref.column, symbol: ref.name,
    code: lineOfRef(index, ref.file, ref.line),
    detail: `call expression${ref.callArgsText !== undefined ? ` (${ref.callArgsText})` : ''}`,
  }];
  const lines: string[] = [];
  const callDesc = `\`${ref.name}${ref.callArgsText !== undefined ? `(${ref.callArgsText})` : '(...)'}\` at ${locationOf(ref)}`;
  if (ref.resolution === 'resolved' && ref.targetId) {
    const target = index.symbolById.get(ref.targetId);
    if (target) {
      lines.push(`The call ${callDesc} resolves to \`${target.qualifiedName ?? target.name}\` (${kindLabel(target)}), declared at ${describeLocation(target)}.`);
      pushEvidence(evidence, target, 'declaration', 'resolved call target');
      const overloads = (target.overloadIds ?? []).map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s).sort((a, b) => a.line - b.line);
      if (overloads.length) {
        lines.push(`The symbol has ${overloads.length} overload signature(s); the call resolves to the implementation, and overload selection for these argument types is not performed (no argument type-checker).`);
        for (const ov of overloads) {
          lines.push(`- ${locationOf(ov)} — \`${signatureText(ov) || excerptOf(ov)}\``);
          pushEvidence(evidence, ov, 'declaration', 'overload signature');
        }
      }
      const basis = ref.member
        ? `resolved through the receiver's statically known type/member chain \`${ref.member.objectText}.${ref.member.property}\``
        : 'resolved through lexical scope and import bindings';
      lines.push(`Resolution basis: ${basis}.`);
      lines.push('');
      const status: EpistemicStatus = ref.member ? 'statically-derived' : 'confirmed';
      lines.push(`${epistemicLine(status)} Index scope: ${scopeSummary(index)}.`);
      return makeAnswer(index, q, 'call-resolution', status, lines.join('\n'), evidence, {
        call: { name: ref.name, file: ref.file, line: ref.line, column: ref.column, member: ref.member ?? null },
        target: { name: target.name, qualifiedName: target.qualifiedName ?? target.name, kind: target.kind, file: target.file, line: target.line, column: target.column },
        overloads: overloads.map((o) => ({ file: o.file, line: o.line, column: o.column, signature: signatureText(o) })),
      }, []);
    }
  }
  if (ref.resolution === 'ambiguous') {
    const ids = ref.targetIds ?? [];
    const targets = ids.map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s);
    lines.push(`The call ${callDesc} is ambiguous: it matches ${targets.length || ids.length} declarations and the context does not determine a single implementation:`);
    for (const t of targets) {
      lines.push(`- \`${t.qualifiedName ?? t.name}\` (${kindLabel(t)}) at ${locationOf(t)}`);
      pushEvidence(evidence, t, 'declaration', 'ambiguous call candidate');
    }
    lines.push(`Reason: ${ref.reason ?? 'multiple declarations share the callee name in scope.'}`);
    lines.push('');
    lines.push(`${epistemicLine('ambiguous')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'call-resolution', 'ambiguous', lines.join('\n'), evidence, {
      call: { name: ref.name, file: ref.file, line: ref.line, column: ref.column },
      candidates: targets.map((t) => ({ name: t.qualifiedName ?? t.name, file: t.file, line: t.line, column: t.column, kind: t.kind })),
    }, []);
  }
  if (ref.resolution === 'external') {
    lines.push(`The call ${callDesc} does not resolve to a symbol in the indexed code: ${ref.reason ?? 'it targets an external module or builtin API'}. Its implementation is outside the indexed source tree, so I cannot point to a source definition for it.`);
    lines.push('');
    lines.push(`${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'call-resolution', 'unresolved', lines.join('\n'), evidence, {
      call: { name: ref.name, file: ref.file, line: ref.line, column: ref.column },
      external: true, reason: ref.reason ?? null,
    }, []);
  }
  lines.push(`The call ${callDesc} could not be resolved to a statically known implementation: ${ref.reason ?? 'no matching declaration was found'}.`);
  if (ref.targetIds?.length) {
    const targets = ref.targetIds.map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s);
    if (targets.length) {
      lines.push('Unresolved candidates (not selected):');
      for (const t of targets) lines.push(`- \`${t.qualifiedName ?? t.name}\` at ${locationOf(t)}`);
    }
  }
  lines.push('');
  lines.push(`${epistemicLine('unresolved')} I do not guess a target when the receiver/callee cannot be proved; Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'call-resolution', 'unresolved', lines.join('\n'), evidence, {
    call: { name: ref.name, file: ref.file, line: ref.line, column: ref.column, member: ref.member ?? null },
    reason: ref.reason ?? null,
  }, []);
}

function answerCallResolution(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const fileFilter = q.file ? normalizePath(q.file) : undefined;
  const line = q.line;
  let candidates: IndexedRef[] = [];
  if (fileFilter && line !== undefined) {
    const file = index.fileByPath.get(fileFilter);
    if (!file) {
      return makeAnswer(index, q, 'call-resolution', 'unresolved',
        `\`${fileFilter}\` is not one of the indexed source files (${scopeSummary(index)}), so the call at line ${line} cannot be resolved.`,
        evidence, {}, warnings);
    }
    const calls = file.refs.filter((r) => r.isCall && !r.member === !(q.calleeExpression ?? '').includes('.'));
    // Prefer calls on the exact line (or the nearest call on that line).
    candidates = calls.filter((r) => r.line === line);
    if (!candidates.length) {
      candidates = calls.filter((r) => Math.abs(r.line - line) <= 2).sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line));
    }
    if (q.column !== undefined) {
      const exact = candidates.filter((r) => r.column === q.column);
      if (exact.length) candidates = exact;
    }
  }
  const calleeExpr = (q.calleeExpression ?? q.callText?.replace(/\(.*$/s, '') ?? q.symbol ?? '').trim();
  if (!candidates.length && calleeExpr) {
    const parts = calleeExpr.split('.');
    const simple = parts[parts.length - 1]!.replace(/[^\w$#]/g, '');
    const matching = index.refs.filter((r) => r.isCall && r.name === simple && (!fileFilter || r.file === fileFilter));
    let narrowed = matching;
    if (parts.length > 1) {
      const memberMatch = matching.filter((r) => r.member && r.member.objectText === parts.slice(0, -1).join('.'));
      if (memberMatch.length) narrowed = memberMatch;
    }
    if (!narrowed.length && matching.length) narrowed = matching;
    candidates = narrowed;
  }
  if (candidates.length) {
    // Deduplicate by target resolution; if all call sites resolve to the same
    // target, report that target; otherwise report the candidates.
    const withTarget = candidates.filter((r) => r.targetId || r.resolution === 'ambiguous' || r.resolution === 'external');
    if (withTarget.length) {
      const first = withTarget[0]!;
      const targets = new Set(withTarget.map((r) => r.targetId ?? `${r.resolution}:${r.name}:${r.reason ?? ''}`));
      if (targets.size === 1) {
        const answer = formatCallRefResolution(index, q, first);
        if (candidates.length > 1) {
          answer.text += `\n(${candidates.length} call site(s) with the same callee name resolve the same way; showing the first at ${locationOf(first)}.)`;
        }
        return answer;
      }
      // Multiple different targets: list each call site's result.
      lines.push(`The callee expression \`${calleeExpr || first.name}\` appears at ${withTarget.length} call site(s) and does not resolve to a single implementation:`);
      for (const r of withTarget.slice(0, 20)) {
        const target = r.targetId ? index.symbolById.get(r.targetId) : undefined;
        const result = target ? `→ \`${target.qualifiedName ?? target.name}\` at ${locationOf(target)}` : `→ ${r.resolution ?? 'unresolved'}${r.reason ? ` (${r.reason})` : ''}`;
        lines.push(`- ${locationOf(r)} \`${r.name}${r.callArgsText !== undefined ? `(${r.callArgsText})` : '(...)'}\` ${result}`);
        evidence.push({ kind: 'call', file: r.file, line: r.line, column: r.column, code: lineOfRef(index, r.file, r.line), detail: result });
        if (target) pushEvidence(evidence, target, 'declaration');
      }
      lines.push('');
      lines.push(`${epistemicLine('ambiguous')} ${withTarget.length > 20 ? `Only the first 20 of ${withTarget.length} call sites are shown. ` : ''}Index scope: ${scopeSummary(index)}.`);
      return makeAnswer(index, q, 'call-resolution', 'ambiguous', lines.join('\n'), evidence, {
        callee: calleeExpr,
        sites: withTarget.slice(0, 50).map((r) => ({ file: r.file, line: r.line, column: r.column, target: r.targetId ?? null, resolution: r.resolution ?? null })),
      }, warnings);
    }
    // Call sites exist but none resolved/external/ambiguous (unresolved).
    return formatCallRefResolution(index, q, candidates[0]!);
  }
  // No call site found: if the question names a symbol, resolve its declaration
  // and implementation (useful for "which implementation does foo resolve to?").
  const targetName = calleeExpr || q.symbol;
  if (!targetName) {
    return makeAnswer(index, q, 'call-resolution', 'unresolved',
      `I could not find a call expression to resolve${fileFilter && line !== undefined ? ` at ${fileFilter}:${line}` : ''}. Include the call (for example \`foo()\`) or a file:line location.`,
      evidence, {}, warnings);
  }
  const sel = selectSymbol(index, { ...q, symbol: targetName.split('.').pop() }, opts, {
    kindHint: new Set<SymbolKind>(['function', 'method', 'constructor', 'class']),
  });
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, { ...q, symbol: targetName }, sel.candidates, 'call-resolution');
    return makeAnswer(index, q, 'call-resolution', 'unresolved',
      `I found no call site referencing \`${targetName}\` and no declaration named \`${targetName}\` in the indexed files. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { callee: targetName }, warnings);
  }
  const sym = sel.symbol;
  pushEvidence(evidence, sym);
  const overloads = (sym.overloadIds ?? []).map((id) => index.symbolById.get(id)).filter((s): s is IndexedSymbol => !!s).sort((a, b) => a.line - b.line);
  lines.push(`No call site was found for \`${targetName}\`, so I resolved the declaration itself: \`${sym.qualifiedName ?? sym.name}\` is a ${kindLabel(sym)} at ${describeLocation(sym)}.`);
  if (overloads.length) {
    lines.push(`This is the implementation for ${overloads.length} overload signature(s):`);
    for (const ov of overloads) {
      lines.push(`- ${locationOf(ov)} — \`${signatureText(ov) || excerptOf(ov)}\``);
      pushEvidence(evidence, ov, 'declaration', 'overload signature');
    }
  }
  lines.push('');
  lines.push(`${epistemicLine('confirmed')} A declaration is not a call site; if you meant a specific call, include its file:line or expression. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'call-resolution', 'confirmed', lines.join('\n'), evidence, {
    callee: targetName,
    note: 'no call site matched; resolved callee declaration',
    target: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, kind: sym.kind, file: sym.file, line: sym.line, column: sym.column },
    overloads: overloads.map((o) => ({ file: o.file, line: o.line, column: o.column, signature: signatureText(o) })),
  }, warnings);
}

function answerEnclosing(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const fileFilter = q.file ? normalizePath(q.file) : (opts.file ? normalizePath(String(opts.file)) : undefined);
  const line = q.line ?? (opts.line !== undefined ? Number(opts.line) : undefined);
  if (!fileFilter || line === undefined) {
    return makeAnswer(index, q, 'enclosing', 'unresolved',
      'Give a file and line (for example `src/app.ts:42`) so I can find the enclosing symbol.',
      evidence, {}, warnings);
  }
  const file = index.fileByPath.get(fileFilter);
  if (!file) {
    return makeAnswer(index, q, 'enclosing', 'unresolved',
      `\`${fileFilter}\` is not one of the indexed source files (${scopeSummary(index)}).`,
      evidence, {}, warnings);
  }
  let best: IndexedSymbol | undefined;
  let bestSpan = Infinity;
  for (const s of file.symbols) {
    if (!['function', 'method', 'constructor', 'class', 'namespace', 'interface', 'enum', 'type'].includes(s.kind)) continue;
    if (s.line > line) continue;
    if ((s.endLine ?? s.line) < line) continue;
    const span = s.end - s.start;
    if (span < bestSpan) { bestSpan = span; best = s; }
  }
  const lineCode = lineOfRef(index, fileFilter, line);
  const lines: string[] = [];
  if (!best) {
    lines.push(`Line ${line} of \`${fileFilter}\` is not inside an indexed declaration — it is at module/top level.`);
    lines.push(`\`${lineCode}\``);
    evidence.push({ kind: 'note', file: fileFilter, line, code: lineCode });
    lines.push('');
    lines.push(`${epistemicLine('confirmed')} Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'enclosing', 'confirmed', lines.join('\n'), evidence, { file: fileFilter, line, enclosing: null }, warnings);
  }
  lines.push(`Line ${line} of \`${fileFilter}\` is inside \`${best.qualifiedName ?? best.name}\` (${kindLabel(best)}), declared at ${describeLocation(best)}.`);
  if (lineCode) lines.push(`\`${lineCode}\``);
  pushEvidence(evidence, best, 'declaration', `enclosing symbol for line ${line}`);
  lines.push('');
  lines.push(`${epistemicLine('confirmed')} Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'enclosing', 'confirmed', lines.join('\n'), evidence, {
    file: fileFilter, line,
    enclosing: { name: best.name, qualifiedName: best.qualifiedName ?? best.name, kind: best.kind, file: best.file, line: best.line, column: best.column },
  }, warnings);
}

/* ------------------- call graph / impact / tests / dead code ---------------- */

function isTestPath(path: string): boolean {
  const p = path.toLowerCase();
  const base = p.split('/').pop() ?? p;
  if (/(^|\/)(__tests__|tests?|specs?)\//.test(p)) return true;
  if (/\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(base)) return true;
  if (/^(?:test_.+\.py|.+_test\.py)$/.test(base)) return true;
  if (/^(?:test_.+|.+[._-](?:test|spec))\.(?:js|mjs|cjs|jsx|ts|tsx)$/.test(base)) return true;
  return false;
}

interface CallGraphData {
  outgoing: Map<string, Array<{ toId: string; ref: IndexedRef }>>;
  incoming: Map<string, Array<{ fromKey: string; ref: IndexedRef }>>;
  unresolvedByCaller: Map<string, IndexedRef[]>;
  externalByCaller: Map<string, IndexedRef[]>;
  reachableCache?: Map<string, string[]>;
}

function moduleNodeId(file: string): string {
  return `module:${file}`;
}

function isSymbolNode(id: string): boolean {
  return !id.startsWith('module:');
}

function nodeDisplay(index: CodeIndex, id: string): string {
  if (id.startsWith('module:')) return `module-level code in \`${id.slice('module:'.length)}\``;
  const s = index.symbolById.get(id);
  return s ? `\`${s.qualifiedName ?? s.name}\` (${kindLabel(s)})` : `\`${id}\``;
}

function buildCallGraph(index: CodeIndex): CallGraphData {
  const outgoing = new Map<string, Array<{ toId: string; ref: IndexedRef }>>();
  const incoming = new Map<string, Array<{ fromKey: string; ref: IndexedRef }>>();
  const unresolvedByCaller = new Map<string, IndexedRef[]>();
  const externalByCaller = new Map<string, IndexedRef[]>();
  for (const file of index.files) {
    for (const ref of file.refs) {
      if (!ref.isCall) continue;
      const fromKey = ref.callerId ?? moduleNodeId(ref.file);
      if (ref.targetId) {
        const out = outgoing.get(fromKey) ?? [];
        out.push({ toId: ref.targetId, ref });
        outgoing.set(fromKey, out);
        const inc = incoming.get(ref.targetId) ?? [];
        inc.push({ fromKey, ref });
        incoming.set(ref.targetId, inc);
      } else if (ref.resolution === 'external') {
        const list = externalByCaller.get(fromKey) ?? [];
        list.push(ref);
        externalByCaller.set(fromKey, list);
      } else {
        const list = unresolvedByCaller.get(fromKey) ?? [];
        list.push(ref);
        unresolvedByCaller.set(fromKey, list);
      }
    }
  }
  return { outgoing, incoming, unresolvedByCaller, externalByCaller };
}

interface ReachEntry {
  id: string;
  depth: number;
  path: string[];
}

function reachableFrom(graph: CallGraphData, startIds: Iterable<string>, maxDepth = 8, maxNodes = 400): ReachEntry[] {
  const visited = new Set<string>(startIds);
  const queue: Array<{ id: string; depth: number; path: string[] }> = [];
  for (const id of visited) queue.push({ id, depth: 0, path: [id] });
  const found: ReachEntry[] = [];
  while (queue.length && found.length < maxNodes) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    for (const edge of graph.outgoing.get(cur.id) ?? []) {
      if (visited.has(edge.toId)) continue;
      visited.add(edge.toId);
      const entry: ReachEntry = { id: edge.toId, depth: cur.depth + 1, path: [...cur.path, edge.toId] };
      found.push(entry);
      queue.push({ id: edge.toId, depth: entry.depth, path: entry.path });
    }
  }
  return found;
}

function reverseReachable(graph: CallGraphData, targetIds: Iterable<string>, maxDepth = 8, maxNodes = 400): ReachEntry[] {
  const visited = new Set<string>(targetIds);
  const queue: Array<{ id: string; depth: number; path: string[] }> = [];
  for (const id of visited) queue.push({ id, depth: 0, path: [id] });
  const found: ReachEntry[] = [];
  while (queue.length && found.length < maxNodes) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    for (const edge of graph.incoming.get(cur.id) ?? []) {
      if (visited.has(edge.fromKey)) continue;
      visited.add(edge.fromKey);
      const entry: ReachEntry = { id: edge.fromKey, depth: cur.depth + 1, path: [edge.fromKey, ...cur.path] };
      found.push(entry);
      queue.push({ id: edge.fromKey, depth: entry.depth, path: entry.path });
    }
  }
  return found;
}

function pathLabels(index: CodeIndex, path: string[]): string {
  return path.map((id) => nodeDisplay(index, id)).join(' → ');
}

function testEntryPoints(index: CodeIndex, graph: CallGraphData, targetIds: Set<string>): {
  tests: Array<{ id?: string; file: string; name?: string; depth: number; path: string[] }>;
  truncated: boolean;
} {
  // A test covers a symbol when a test file or a test declaration in a test
  // file reaches it through statically resolved calls/references.
  const rev = reverseReachable(graph, targetIds, 10, 800);
  const tests = new Map<string, { id?: string; file: string; name?: string; depth: number; path: string[] }>();
  for (const entry of rev) {
    if (isSymbolNode(entry.id)) {
      const s = index.symbolById.get(entry.id);
      if (!s || !isTestPath(s.file)) continue;
      const isTestDecl = CALLABLE_KINDS.has(s.kind) || s.kind === 'class';
      const key = isTestDecl ? s.id : `file:${s.file}`;
      const existing = tests.get(key);
      if (!existing || entry.depth < existing.depth) {
        tests.set(key, {
          ...(isTestDecl ? { id: s.id, name: s.qualifiedName ?? s.name } : {}),
          file: s.file, depth: entry.depth, path: entry.path,
        });
      }
    } else if (entry.id.startsWith('module:')) {
      const file = entry.id.slice('module:'.length);
      if (!isTestPath(file)) continue;
      const key = `file:${file}`;
      const existing = tests.get(key);
      if (!existing || entry.depth < existing.depth) {
        tests.set(key, { file, depth: entry.depth, path: entry.path });
      }
    }
  }
  // Also: if target is referenced directly by module-level test code (no
  // enclosing function/method), include the test file as a module-level entry.
  for (const file of index.files) {
    if (!isTestPath(file.path)) continue;
    const direct = file.refs.some((r) => r.targetId && targetIds.has(r.targetId) && !r.callerId);
    if (!direct) continue;
    const key = `file:${file.path}`;
    if (!tests.has(key)) {
      tests.set(key, { file: file.path, depth: 1, path: [`module:${file.path}`, ...targetIds] });
    }
  }
  return { tests: [...tests.values()].sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file)), truncated: rev.length >= 800 };
}

function answerCallGraph(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'call-graph');
    return makeAnswer(index, q, 'call-graph', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot compute its call graph. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  const graph = buildCallGraph(index);
  const reachable = reachableFrom(graph, ids, 8, 400);
  pushEvidence(evidence, sym);
  const lines: string[] = [];
  lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}.`);
  lines.push('Call graph (transitive reachability over statically resolved calls; maximum depth 8):');
  if (!reachable.length) {
    lines.push(`No statically resolved outgoing calls are reachable from \`${sym.name}\` in the indexed code.`);
  } else {
    lines.push(`From \`${sym.name}\`, ${reachable.length} symbol(s) are reachable via resolved calls:`);
    const byDepth = new Map<number, ReachEntry[]>();
    for (const r of reachable) {
      const list = byDepth.get(r.depth) ?? [];
      list.push(r);
      byDepth.set(r.depth, list);
    }
    let shown = 0;
    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
      for (const entry of byDepth.get(depth)!) {
        if (shown >= 80) { lines.push(`- …and ${reachable.length - shown} more reachable symbol(s).`); break; }
        shown += 1;
        const target = index.symbolById.get(entry.id);
        if (!target) continue;
        lines.push(`- depth ${depth}: \`${target.qualifiedName ?? target.name}\` (${kindLabel(target)}) at ${locationOf(target)} — path: ${pathLabels(index, entry.path)}`);
        if (evidence.length < 50) pushEvidence(evidence, target, 'call', `reachable at depth ${depth} via ${pathLabels(index, entry.path)}`);
      }
    }
  }
  // Unresolved / external calls inside reachable nodes are not guessed.
  const visitedNodes = new Set<string>([...ids, ...reachable.map((r) => r.id)]);
  const unresolved: IndexedRef[] = [];
  const external: IndexedRef[] = [];
  for (const node of visitedNodes) {
    unresolved.push(...(graph.unresolvedByCaller.get(node) ?? []));
    external.push(...(graph.externalByCaller.get(node) ?? []));
  }
  const externalNames = [...new Set(external.map(calleeDisplay))].sort();
  if (externalNames.length) {
    lines.push('');
    lines.push(`External/builtin calls encountered (implementations not in the indexed tree, not expanded): ${externalNames.map((n) => `\`${n}\``).join(', ')}.`);
  }
  if (unresolved.length) {
    lines.push('');
    lines.push(`Unresolved call sites in reachable code (not guessed, and not expanded):`);
    for (const r of unresolved.slice(0, 12)) {
      lines.push(`- ${locationOf(r)} — \`${calleeDisplay(r)}\`: ${r.reason ?? 'receiver/type could not be proved'}`);
    }
    if (unresolved.length > 12) lines.push(`- …and ${unresolved.length - 12} more unresolved call site(s).`);
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : (unresolved.length ? 'partial' : 'statically-derived');
  lines.push(`${epistemicLine(status, unresolved.length ? 'The resolved part of the call graph is derived; unresolved call sites are listed rather than guessed.' : undefined)} Call hierarchy (direct callers/callees) is answered separately; this is transitive closure. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'call-graph', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, file: sym.file, line: sym.line, column: sym.column },
    reachable: reachable.map((r) => {
      const s = index.symbolById.get(r.id);
      return { symbol: s?.qualifiedName ?? s?.name ?? r.id, kind: s?.kind ?? null, file: s?.file ?? null, line: s?.line ?? null, column: s?.column ?? null, depth: r.depth, path: r.path.map((id) => nodeDisplay(index, id)) };
    }),
    external: externalNames,
    unresolved: unresolved.map((r) => ({ file: r.file, line: r.line, column: r.column, name: calleeDisplay(r), reason: r.reason ?? null })),
  }, warnings);
}

function answerDataFlow(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'data-flow');
    return makeAnswer(index, q, 'data-flow', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot trace its value flow. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  pushEvidence(evidence, sym);
  const graph = buildGraph(index);
  const lines: string[] = [];
  const direction = q.direction === 'sources' ? 'sources' : 'sinks';
  const readRefs = index.refs.filter((r) => refTargetsMatch(r, ids) && !r.isWrite);
  const writeRefs = index.refs.filter((r) => refTargetsMatch(r, ids) && r.isWrite && !r.member);
  const incomingEdges = graph.filter((e) => e.toId && ids.has(e.toId) && e.relation === 'references');
  const outgoingEdges = graph.filter((e) => e.fromId && ids.has(e.fromId));
  lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}.`);
  if (direction === 'sources') {
    lines.push(`Value sources for \`${sym.name}\` (static local analysis):`);
    const val = sym.value;
    if (sym.declaredType) lines.push(`- Declared type: \`${sym.declaredType}\``);
    if (sym.initializer !== undefined) {
      lines.push(`- Initializer in the declaration: \`${sym.initializer}\`${val?.text ? ` → ${val.text}` : ''}${val?.status ? ` (${val.status})` : ''}`);
    } else if (sym.kind === 'parameter') {
      lines.push('- It is a parameter, so its value comes from callers (not a single local definition).');
    } else {
      lines.push('- No initializer is present in the declaration.');
    }
    if (val?.derivation?.length) {
      lines.push(`- Derivation chain: ${val.derivation.join(' → ')}`);
      for (const d of val.derivation) evidence.push({ kind: 'value', detail: d, symbol: sym.name });
    }
    if (writeRefs.length) {
      lines.push(`- Reassignment/write sites (${writeRefs.length}):`);
      for (const r of writeRefs.slice(0, 20)) {
        lines.push(`  - ${locationOf(r)} in ${callerLabel(index, r)}: \`${lineOfRef(index, r.file, r.line)}\``);
        evidence.push({ kind: 'reference', file: r.file, line: r.line, column: r.column, symbol: sym.name, code: lineOfRef(index, r.file, r.line), detail: 'write/reassignment' });
      }
    }
    if (incomingEdges.length) {
      lines.push(`- Data passed in by other symbols referencing \`${sym.name}\` (${incomingEdges.length}):`);
      for (const e of incomingEdges.slice(0, 12)) {
        lines.push(`  - ${e.ref.file}:${e.ref.line}:${e.ref.column} from ${e.fromId ? nodeDisplay(index, e.fromId) : nodeDisplay(index, moduleNodeId(e.fromFile))}`);
      }
    }
    if (val?.status === 'depends' && val.reason) lines.push(`- Final value is not statically fixed: ${val.reason}`);
    lines.push('');
    const status: EpistemicStatus = val?.status === 'literal' || val?.status === 'derived' ? 'statically-derived' : 'partial';
    lines.push(`${epistemicLine(status)} Tracks the declaration initializer, alias derivation and local writes; interprocedural mutation and runtime data are not guessed. Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'data-flow', status, lines.join('\n'), evidence, {
      symbol: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, file: sym.file, line: sym.line, column: sym.column },
      direction: 'sources',
      initializer: sym.initializer ?? null,
      value: val ? { status: val.status, text: val.text ?? null, reason: val.reason ?? null, derivation: val.derivation ?? [] } : null,
      writes: writeRefs.map((r) => ({ file: r.file, line: r.line, column: r.column, caller: r.callerId ?? null })),
      incoming: incomingEdges.slice(0, 50).map((e) => ({ from: e.fromId ?? null, file: e.ref.file, line: e.ref.line, column: e.ref.column })),
    }, warnings);
  }
  // Sinks: where the symbol is written and where its value flows to.
  lines.push(`Writes and uses of \`${sym.name}\` (static local analysis):`);
  if (writeRefs.length) {
    lines.push(`Assignment/write sites (${writeRefs.length}):`);
    for (const r of writeRefs.slice(0, 30)) {
      lines.push(`- ${locationOf(r)} in ${callerLabel(index, r)}: \`${lineOfRef(index, r.file, r.line)}\``);
      evidence.push({ kind: 'reference', file: r.file, line: r.line, column: r.column, symbol: sym.name, code: lineOfRef(index, r.file, r.line), detail: 'write/assignment' });
    }
  } else {
    lines.push('- No reassignment or write sites were resolved (the declaration initializer is the only assignment).');
  }
  if (readRefs.length) {
    lines.push(`Read/reference sites (${readRefs.length}):`);
    for (const r of readRefs.slice(0, 30)) {
      const rel = relationshipOf(r);
      lines.push(`- ${locationOf(r)} — ${rel} from ${callerLabel(index, r)}${r.callArgsText !== undefined ? `: \`${sym.name}(${r.callArgsText})\`` : ''}`);
      evidence.push({ kind: r.isCall ? 'call' : 'reference', file: r.file, line: r.line, column: r.column, symbol: sym.name, code: lineOfRef(index, r.file, r.line), detail: rel });
    }
    if (readRefs.length > 30) lines.push(`- …and ${readRefs.length - 30} more reference(s).`);
  } else {
    lines.push('- No resolved read/reference sites were found.');
  }
  const outgoingTargets = new Map<string, IndexedRef[]>();
  for (const e of outgoingEdges) {
    const list = outgoingTargets.get(e.toId) ?? [];
    list.push(e.ref);
    outgoingTargets.set(e.toId, list);
  }
  if (outgoingTargets.size) {
    lines.push(`Values derived from \`${sym.name}\` (outgoing references) (${outgoingTargets.size} symbol(s)):`);
    for (const [targetId, refs] of [...outgoingTargets.entries()].slice(0, 20)) {
      const t = index.symbolById.get(targetId);
      if (!t) continue;
      lines.push(`- \`${t.qualifiedName ?? t.name}\` (${kindLabel(t)}) at ${locationOf(t)} — ${refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
      if (evidence.length < 50) pushEvidence(evidence, t, 'reference', `derived from ${sym.name}`);
    }
  } else {
    lines.push('No downstream symbols derive from it in the resolved graph.');
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : (writeRefs.length || readRefs.length ? 'statically-derived' : 'partial');
  lines.push(`${epistemicLine(status)} Data flow here is based on resolved lexical/member references and assignments; pointer aliasing, dynamic properties and interprocedural mutation are not modelled. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'data-flow', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, file: sym.file, line: sym.line, column: sym.column },
    direction: 'sinks',
    writes: writeRefs.map((r) => ({ file: r.file, line: r.line, column: r.column, caller: r.callerId ?? null })),
    reads: readRefs.slice(0, 100).map((r) => ({ file: r.file, line: r.line, column: r.column, relation: relationshipOf(r), caller: r.callerId ?? null })),
    outgoing: [...outgoingTargets.entries()].map(([id, refs]) => ({ symbol: index.symbolById.get(id)?.qualifiedName ?? index.symbolById.get(id)?.name ?? id, sites: refs.map((r) => `${r.file}:${r.line}:${r.column}`) })),
  }, warnings);
}

function answerTestCoverage(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'test-coverage');
    return makeAnswer(index, q, 'test-coverage', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot map tests to it. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  const graph = buildCallGraph(index);
  const mapping = testEntryPoints(index, graph, ids);
  pushEvidence(evidence, sym);
  const lines: string[] = [];
  lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}.`);
  const testFiles = index.files.filter((f) => isTestPath(f.path)).map((f) => f.path);
  if (!mapping.tests.length) {
    lines.push(`No test files/declarations in the indexed code reach \`${sym.name}\` through statically resolved references or calls.`);
    if (testFiles.length) {
      lines.push(`(${testFiles.length} test file(s) were indexed; a test could still exercise this symbol dynamically, via external test frameworks, or through unresolved calls — that is not claimed here.)`);
    } else {
      lines.push('No test files were identified in the indexed tree (patterns: *.test.*, *.spec.*, __tests__/, test_*.py, *_test.py, tests/).');
    }
  } else {
    lines.push(`Static test mapping: ${mapping.tests.length} test entry point(s) reach \`${sym.name}\` through resolved references/calls:`);
    for (const t of mapping.tests.slice(0, 60)) {
      const label = t.name ? `\`${t.name}\` in \`${t.file}\`` : `test/module code in \`${t.file}\``;
      lines.push(`- ${label} — path: ${pathLabels(index, t.path)}`);
      if (t.id) {
        const s = index.symbolById.get(t.id);
        if (s) pushEvidence(evidence, s, 'declaration', `test entry point (depth ${t.depth})`);
      } else {
        evidence.push({ kind: 'note', file: t.file, line: 1, detail: `test entry point (depth ${t.depth})` });
      }
    }
    if (mapping.tests.length > 60) lines.push(`- …and ${mapping.tests.length - 60} more test entry point(s).`);
  }
  const reachedUntested = new Map<string, IndexedRef[]>();
  for (const id of ids) {
  for (const ref of graph.unresolvedByCaller.get(id) ?? []) {
    const list = reachedUntested.get(calleeDisplay(ref)) ?? [];
    list.push(ref);
    reachedUntested.set(calleeDisplay(ref), list);
  }
}
  if (reachedUntested.size) {
    lines.push('');
    lines.push('Unresolved calls inside the target (dynamic callers/tests cannot be proven through them):');
    for (const [name, refs] of [...reachedUntested.entries()].slice(0, 8)) {
      lines.push(`- \`${name}\` at ${refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
    }
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : (mapping.truncated ? 'partial' : 'statically-derived');
  lines.push(`${epistemicLine(status)} "Covers" here means static call/reference reachability from a test file/declaration — it is not runtime coverage, not proof that assertions check the behaviour, and does not account for dynamic dispatch or external test runners. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'test-coverage', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, file: sym.file, line: sym.line, column: sym.column },
    tests: mapping.tests.map((t) => ({ symbol: t.id ?? null, name: t.name ?? null, file: t.file, depth: t.depth, path: t.path.map((id) => nodeDisplay(index, id)) })),
    testFilesIndexed: testFiles,
    caveat: 'static reachability, not runtime line/branch coverage',
  }, warnings);
}

function answerDeadCode(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  // Focused question about one named symbol.
  const named = q.symbol ?? opts.symbol;
  if (named) {
    const sel = selectSymbol(index, q, opts);
    if (!sel.symbol) {
      if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'dead-code');
      return makeAnswer(index, q, 'dead-code', 'unresolved',
        `I could not locate \`${named}\`, so I cannot classify it as dead code. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
        evidence, { symbol: named }, warnings);
    }
    const sym = sel.symbol;
    const ids = targetGroupIds(index, sym);
    pushEvidence(evidence, sym);
    const refs = index.refs.filter((r) => refTargetsMatch(r, ids));
    const graph = buildGraph(index);
    const incoming = graph.filter((e) => e.toId && ids.has(e.toId));
    const exported = !!(sym.exported || sym.defaultExport);
    lines.push(`\`${sym.name}\` is a ${kindLabel(sym)} declared in ${describeLocation(sym)}.`);
    if (incoming.length || refs.length) {
      lines.push(`No — it has ${refs.length} resolved reference(s) (${incoming.length} graph edge(s)) inside the indexed code, so it is not statically unreferenced.`);
      for (const r of refs.slice(0, 8)) {
        lines.push(`- ${locationOf(r)} — ${relationshipOf(r)} in ${callerLabel(index, r)}`);
      }
    } else if (exported) {
      lines.push(`It has no resolved references inside the indexed repository, and it is exported${sym.defaultExport ? ' as the default export' : ''}: it may be public API or an entry point used outside the indexed tree, so it cannot be proven dead from this repository alone.`);
    } else {
      lines.push(`Yes — within the indexed files, \`${sym.name}\` has no resolved references and is not exported, so it is a dead-code candidate.`);
    }
    const isEntryHeuristic = sym.kind === 'class' || sym.kind === 'constructor' || CALLABLE_KINDS.has(sym.kind) && sym.exported;
    if (sym.kind === 'parameter' || sym.kind === 'type-parameter' || sym.kind === 'import') {
      lines.push(`Note: it is a ${kindLabel(sym)}, not a standalone definition; dead-code classification applies mainly to declarations.`);
    }
    if (isEntryHeuristic && exported && !incoming.length) {
      lines.push('Exported symbols/entry points are treated as live by convention; external callers, reflection and dynamic imports cannot be ruled out.');
    }
    lines.push('');
    const dead = !incoming.length && !refs.length && !exported && sym.kind !== 'parameter' && sym.kind !== 'import' && sym.kind !== 'type-parameter';
    const status: EpistemicStatus = index.truncated ? 'incomplete' : 'statically-derived';
    lines.push(`${epistemicLine(status)} Dead-code detection is repository-local static reachability; exported/public symbols and dynamically accessed code are not declared dead without qualification. Index scope: ${scopeSummary(index)}.`);
    return makeAnswer(index, q, 'dead-code', status, lines.join('\n'), evidence, {
      symbol: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, file: sym.file, line: sym.line, column: sym.column },
      deadCandidate: dead,
      exported,
      referenceCount: refs.length,
      caveat: 'repository-local static references only; exports/entry points may be used externally',
    }, warnings);
  }
  // Repository-wide dead-code candidates.
  const graph = buildGraph(index);
  const referencedIds = new Set<string>();
  for (const e of graph) referencedIds.add(e.toId);
  const interestingKinds = new Set<SymbolKind>(['function', 'method', 'constant', 'variable', 'class', 'interface', 'type', 'enum', 'property', 'namespace']);
  const primary = index.symbols.filter((s) => !s.implementationId && !s.duplicate && interestingKinds.has(s.kind));
  const candidates: IndexedSymbol[] = [];
  const exportedUnreferenced: IndexedSymbol[] = [];
  const groupCandidates = new Map<string, IndexedSymbol[]>();
  for (const s of primary) {
    const ids = targetGroupIds(index, s);
    const isRef = [...ids].some((id) => referencedIds.has(id));
    if (isRef) continue;
    if (s.exported || s.defaultExport) {
      exportedUnreferenced.push(s);
      continue;
    }
    if (s.kind === 'method' || s.kind === 'property') {
      // A non-exported class member is only dead if the class itself is dead
      // or nothing references the member; report conservatively as a candidate.
      const parent = s.parentId ? index.symbolById.get(s.parentId) : undefined;
      void parent;
    }
    candidates.push(s);
    const key = s.file;
    const list = groupCandidates.get(key) ?? [];
    list.push(s);
    groupCandidates.set(key, list);
  }
  lines.push('Dead-code candidates in the indexed repository (static, non-exported declarations with no resolved references):');
  if (!candidates.length) {
    lines.push('None found: every non-exported declaration of function/class/variable/etc. kind has at least one resolved reference in the indexed files.');
  } else {
    lines.push(`${candidates.length} candidate(s) across ${groupCandidates.size} file(s) (not declared dead if referenced dynamically or intended as entry points):`);
    for (const s of candidates.slice(0, 80)) {
      lines.push(`- ${locationOf(s)} — ${kindLabel(s)} \`${s.qualifiedName ?? s.name}\` (not exported; no resolved references)`);
      if (evidence.length < 40) pushEvidence(evidence, s, 'declaration', 'dead-code candidate');
    }
    if (candidates.length > 80) lines.push(`- …and ${candidates.length - 80} more candidate(s).`);
  }
  if (exportedUnreferenced.length) {
    lines.push('');
    lines.push(`Exported/public declarations with no references inside this repository (${exportedUnreferenced.length}); listed separately because external consumers may use them:`);
    for (const s of exportedUnreferenced.slice(0, 40)) {
      lines.push(`- ${locationOf(s)} — ${kindLabel(s)} \`${s.qualifiedName ?? s.name}\` (exported${s.defaultExport ? ' default' : ''}, no internal references)`);
    }
    if (exportedUnreferenced.length > 40) lines.push(`- …and ${exportedUnreferenced.length - 40} more exported declaration(s).`);
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'statically-derived';
  lines.push(`${epistemicLine(status)} Static reachability only: dynamically imported modules, reflection, string-keyed access, tests/frameworks calling by convention, and external API consumers are not visible; exported declarations are never labelled dead without that qualification. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'dead-code', status, lines.join('\n'), evidence, {
    candidates: candidates.slice(0, 200).map((s) => ({ symbol: s.qualifiedName ?? s.name, kind: s.kind, file: s.file, line: s.line, column: s.column, exported: false })),
    exportedUnreferenced: exportedUnreferenced.slice(0, 200).map((s) => ({ symbol: s.qualifiedName ?? s.name, kind: s.kind, file: s.file, line: s.line, column: s.column, exported: true })),
    caveat: 'static repository-local reachability; dynamic and external use cannot be ruled out',
  }, warnings);
}

function answerChangeImpact(index: CodeIndex, q: CodeQuestion, opts: CodeIntelContext): CodeAnswer {
  const sel = selectSymbol(index, q, opts);
  const evidence: EvidenceItem[] = [];
  const warnings: string[] = [...sel.notes];
  if (!sel.symbol) {
    if (sel.ambiguous) return formatAmbiguous(index, q, sel.candidates, 'change-impact');
    return makeAnswer(index, q, 'change-impact', 'unresolved',
      `I could not locate \`${q.symbol ?? '(missing)'}\`, so I cannot compute change impact. ${sel.unresolvedReason ?? ''}\n\n${epistemicLine('unresolved')} Index scope: ${scopeSummary(index)}.`,
      evidence, { symbol: q.symbol ?? null }, warnings);
  }
  const sym = sel.symbol;
  const ids = targetGroupIds(index, sym);
  pushEvidence(evidence, sym);
  const graph = buildGraph(index);
  const outgoing = graph.filter((e) => e.fromId && ids.has(e.fromId));
  const incoming = graph.filter((e) => e.toId && ids.has(e.toId));
  // Reverse symbol closure with relation/site tracking.
  const directGroups = new Map<string, { refs: IndexedRef[]; relations: Set<string> }>();
  for (const e of incoming) {
    const key = e.fromId ?? moduleNodeId(e.fromFile);
    const g = directGroups.get(key) ?? { refs: [], relations: new Set<string>() };
    g.refs.push(e.ref);
    g.relations.add(e.relation);
    directGroups.set(key, g);
  }
  const reverse = new Map<string, Set<string>>();
  for (const e of graph) {
    if (!e.fromId) continue;
    const set = reverse.get(e.toId) ?? new Set<string>();
    set.add(e.fromId);
    reverse.set(e.toId, set);
  }
  const visited = new Set<string>([...ids, ...directGroups.keys()].filter(isSymbolNode));
  let frontier = [...directGroups.keys()].filter(isSymbolNode);
  const indirect: Array<{ id: string; depth: number; relations: Set<string> }> = [];
  let depth = 2;
  while (frontier.length && depth <= 8) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const dependent of reverse.get(id) ?? []) {
        if (visited.has(dependent)) continue;
        visited.add(dependent);
        const rels = new Set<string>();
        for (const e of graph) if (e.fromId === dependent && e.toId === id) rels.add(e.relation);
        indirect.push({ id: dependent, depth, relations: rels });
        next.push(dependent);
      }
    }
    frontier = next;
    depth += 1;
  }
  // Reverse import closure at file level.
  const importers = new Map<string, Set<string>>();
  for (const file of index.files) {
    for (const record of file.imports) {
      let targetPath: string | undefined;
      if (file.lang === 'python') {
        const mod = resolvePythonModule(index, file, record.specifier);
        if (mod.status === 'local') targetPath = mod.path;
      } else {
        const mod = resolveJsModule(index, file, record.specifier);
        if (mod.status === 'local') targetPath = mod.path;
      }
      if (!targetPath) continue;
      const set = importers.get(targetPath) ?? new Set<string>();
      set.add(file.path);
      importers.set(targetPath, set);
    }
  }
  const affectedFiles = new Map<string, { depth: number; reasons: Set<string>; via?: string }>();
  const addFile = (path: string, depthVal: number, reason: string, via?: string): void => {
    const existing = affectedFiles.get(path);
    if (!existing || depthVal < existing.depth) {
      affectedFiles.set(path, { depth: depthVal, reasons: new Set([...(existing?.reasons ?? []), reason]), ...(via ? { via } : {}) });
    } else {
      existing.reasons.add(reason);
    }
  };
  addFile(sym.file, 0, 'declares the changed symbol');
  for (const e of incoming) addFile(e.fromFile, 1, e.relation === 'calls' ? 'calls the changed symbol' : 'references the changed symbol');
  for (const [key] of directGroups) {
    if (key.startsWith('module:')) addFile(key.slice('module:'.length), 1, 'module-level reference');
  }
  for (const item of indirect) {
    const s = index.symbolById.get(item.id);
    if (s) addFile(s.file, item.depth, `indirectly depends on changed symbol via ${[...item.relations].join(', ')}`);
  }
  // File-level reverse import closure from all affected files.
  let fileFrontier = [...affectedFiles.keys()];
  let fileDepth = 1;
  while (fileFrontier.length && fileDepth <= 8) {
    const next: string[] = [];
    for (const file of fileFrontier) {
      for (const imp of importers.get(file) ?? []) {
        const existing = affectedFiles.get(imp);
        if (existing && existing.depth <= fileDepth) continue;
        addFile(imp, fileDepth, `imports affected module \`${file}\``, file);
        next.push(imp);
      }
    }
    fileFrontier = next;
    fileDepth += 1;
  }
  // Tests that statically reach the symbol or live in an affected test file.
  const callGraph = buildCallGraph(index);
  const testMapping = testEntryPoints(index, callGraph, ids);
  const testFiles = new Set<string>(testMapping.tests.map((t) => t.file));
  for (const [file] of affectedFiles) if (isTestPath(file)) testFiles.add(file);

  const lines: string[] = [];
  lines.push(`Change impact for \`${sym.name}\` (${kindLabel(sym)}) declared in ${describeLocation(sym)}:`);
  const directSymbols = [...directGroups.entries()].filter(([key]) => isSymbolNode(key));
  const moduleRefs = [...directGroups.entries()].filter(([key]) => !isSymbolNode(key));
  if (directSymbols.length) {
    lines.push(`Directly affected symbols (${directSymbols.length}):`);
    for (const [id, g] of directSymbols.slice(0, 30)) {
      const s = index.symbolById.get(id);
      if (!s) continue;
      lines.push(`- \`${s.qualifiedName ?? s.name}\` (${kindLabel(s)}) at ${locationOf(s)} — ${[...g.relations].join(', ')} at ${g.refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
      pushEvidence(evidence, s, 'declaration', `direct impact (${[...g.relations].join(', ')})`);
    }
    if (directSymbols.length > 30) lines.push(`- …and ${directSymbols.length - 30} more directly affected symbol(s).`);
  } else if (moduleRefs.length) {
    lines.push('No directly affected enclosing symbols; module-level code references it.');
  } else {
    lines.push('No resolved direct dependents were found in the indexed files.');
  }
  if (moduleRefs.length) {
    lines.push(`Direct module-level references (${moduleRefs.length}):`);
    for (const [key, g] of moduleRefs.slice(0, 20)) {
      const file = key.slice('module:'.length);
      lines.push(`- module-level code in \`${file}\` — ${[...g.relations].join(', ')} at ${g.refs.map((r) => `${r.file}:${r.line}:${r.column}`).join(', ')}`);
      evidence.push({ kind: 'reference', file, line: g.refs[0]?.line, column: g.refs[0]?.column, detail: 'module-level impact' });
    }
  }
  if (indirect.length) {
    lines.push(`Indirectly affected symbols (${indirect.length}, up to depth 8):`);
    for (const item of indirect.slice(0, 30)) {
      const s = index.symbolById.get(item.id);
      if (!s) continue;
      lines.push(`- depth ${item.depth}: \`${s.qualifiedName ?? s.name}\` (${kindLabel(s)}) at ${locationOf(s)} — ${[...item.relations].join(', ')}`);
      if (evidence.length < 50) pushEvidence(evidence, s, 'declaration', `indirect impact at depth ${item.depth}`);
    }
    if (indirect.length > 30) lines.push(`- …and ${indirect.length - 30} more indirectly affected symbol(s).`);
  }
  lines.push('');
  const fileList = [...affectedFiles.entries()].sort((a, b) => a[1].depth - b[1].depth || a[0].localeCompare(b[0]));
  lines.push(`Affected files/modules (${fileList.length}):`);
  for (const [file, info] of fileList.slice(0, 60)) {
    const tag = isTestPath(file) ? ' [test file]' : '';
    lines.push(`- depth ${info.depth}: \`${file}\`${tag} — ${[...info.reasons].join('; ')}${info.via ? ` (via \`${info.via}\`)` : ''}`);
    evidence.push({ kind: 'note', file, line: 1, detail: `affected file (depth ${info.depth}): ${[...info.reasons].join('; ')}` });
  }
  if (fileList.length > 60) lines.push(`- …and ${fileList.length - 60} more file(s).`);
  if (testFiles.size) {
    lines.push('');
    lines.push(`Potentially affected test files (static reachability, ${testFiles.size}):`);
    for (const file of [...testFiles].sort().slice(0, 40)) lines.push(`- \`${file}\``);
  } else {
    lines.push('');
    lines.push('No test files were statically linked to this symbol (this does not prove no test exercises it dynamically).');
  }
  if (outgoing.length) {
    lines.push('');
    lines.push(`Note: \`${sym.name}\` itself has ${outgoing.length} outgoing resolved reference/call edge(s); changing its internals may also affect behaviour it depends on.`);
  }
  lines.push('');
  const status: EpistemicStatus = index.truncated ? 'incomplete' : 'statically-derived';
  lines.push(`${epistemicLine(status)} Impact is derived from resolved references, call edges and import relationships. Dynamic dispatch, reflection, string-based module loading, external consumers and runtime-only effects are not guessed. Index scope: ${scopeSummary(index)}.`);
  return makeAnswer(index, q, 'change-impact', status, lines.join('\n'), evidence, {
    symbol: { name: sym.name, qualifiedName: sym.qualifiedName ?? sym.name, file: sym.file, line: sym.line, column: sym.column },
    directSymbols: directSymbols.map(([id, g]) => ({ symbol: index.symbolById.get(id)?.qualifiedName ?? id, relations: [...g.relations], sites: g.refs.map((r) => `${r.file}:${r.line}:${r.column}`) })),
    indirectSymbols: indirect.map((i) => ({ symbol: index.symbolById.get(i.id)?.qualifiedName ?? i.id, depth: i.depth, relations: [...i.relations] })),
    affectedFiles: fileList.map(([file, info]) => ({ file, depth: info.depth, reasons: [...info.reasons], isTest: isTestPath(file) })),
    affectedTests: [...testFiles].sort(),
    caveat: 'static resolved references/imports only; dynamic and external effects not modelled',
  }, warnings);
}

/* -------------------------------- entry point ------------------------------ */

export function answerCodeQuestion(question: string, opts: Opts = {}): CodeAnswer | null {
  const q = parseCodeQuestion(question);
  if (!q || q.kind === 'unknown') return null;
  const ctx = opts as CodeIntelContext;
  if (opts.file && !q.file) {
    const rawFile = String(opts.file);
    const lm = /:(\d+)(?::(\d+))?$/.exec(rawFile);
    if (lm) {
      q.file = normalizePath(rawFile.slice(0, rawFile.length - lm[0].length));
      q.line = Number(lm[1]);
      if (lm[2]) q.column = Number(lm[2]);
    } else q.file = normalizePath(rawFile);
  }
  if (opts.line !== undefined && q.line === undefined) q.line = Number(opts.line);
  if (opts.column !== undefined && q.column === undefined) q.column = Number(opts.column);
  if (!q.symbol && opts.symbol) q.symbol = String(opts.symbol);

  let index: CodeIndex;
  if (ctx.codeIndex) {
    index = ctx.codeIndex;
  } else {
    const root = opts.root
      ? resolve(String(opts.root))
      : (opts.projectRoot ? resolve(String(opts.projectRoot)) : repoRoot(opts));
    index = buildCodeIndex(root, opts);
  }
  const warningPrefix: string[] = [];
  if (index.filesRecognized === 0) warningPrefix.push('no supported source files (TypeScript/JavaScript/Python) were found in the indexed root');

  const cacheKey = [
    question,
    String(opts.file ?? ''),
    String(opts.line ?? ''),
    String(opts.column ?? ''),
    String(opts.symbol ?? ''),
  ].join('\u0000');
  const cachedAnswer = ANSWER_CACHE.get(index)?.get(cacheKey);
  if (cachedAnswer) {
    ANSWER_CACHE_STATS.hits += 1;
    return cachedAnswer;
  }
  ANSWER_CACHE_STATS.misses += 1;

  let answer: CodeAnswer;
  switch (q.kind) {
    case 'definition':
    case 'declaration': answer = answerDefinition(index, q, ctx); break;
    case 'value': answer = answerValue(index, q, ctx); break;
    case 'type-signature': answer = answerTypeSignature(index, q, ctx); break;
    case 'type-of': answer = answerTypeOf(index, q, ctx); break;
    case 'references': answer = answerReferences(index, q, ctx); break;
    case 'callers': answer = answerCallers(index, q, ctx); break;
    case 'callees': answer = answerCallees(index, q, ctx); break;
    case 'dependencies': answer = answerDependencies(index, q, ctx); break;
    case 'duplicates': answer = answerDuplicates(index, q, ctx); break;
    case 'exports': answer = answerExports(index, q, ctx); break;
    case 'imports': answer = answerImports(index, q, ctx); break;
    case 'file-symbols': answer = answerFileSymbols(index, q, ctx); break;
    case 'file-overview': answer = answerFileOverview(index, q, ctx); break;
    case 'call-resolution': answer = answerCallResolution(index, q, ctx); break;
    case 'enclosing': answer = answerEnclosing(index, q, ctx); break;
    case 'call-graph': answer = answerCallGraph(index, q, ctx); break;
    case 'change-impact': answer = answerChangeImpact(index, q, ctx); break;
    case 'test-coverage': answer = answerTestCoverage(index, q, ctx); break;
    case 'dead-code': answer = answerDeadCode(index, q, ctx); break;
    case 'data-flow': answer = answerDataFlow(index, q, ctx); break;
    default:
      return null;
  }
  if (warningPrefix.length) {
    answer.warnings = [...new Set([...warningPrefix, ...answer.warnings])];
  }
  let cacheMap = ANSWER_CACHE.get(index);
  if (!cacheMap) {
    cacheMap = new Map<string, CodeAnswer>();
    ANSWER_CACHE.set(index, cacheMap);
  }
  if (cacheMap.size >= MAX_ANSWER_CACHE_PER_INDEX) {
    const oldest = cacheMap.keys().next().value;
    if (oldest !== undefined) cacheMap.delete(oldest);
  }
  cacheMap.set(cacheKey, answer);
  return answer;
}

/** Build an index for a root lazily/for callers that want to inspect it directly. */
export function codeIndexFor(root: string, opts: Opts = {}): CodeIndex {
  return buildCodeIndex(root, opts);
}

export interface CallSiteHit {
  file: string;
  line: number;
  column: number;
  targetId: string;
  targetName: string;
  targetQualifiedName?: string;
  targetFile: string;
  callerId?: string;
  callerName?: string;
  callerQualifiedName?: string;
  callText: string;
  argsText?: string;
  member?: string;
  isNew?: boolean;
}

/**
 * Call sites that resolve to a declaration in `filePath`. Used by edit-time
 * API-impact checks to warn/ask before a signature change leaves callers stale.
 */
export function findCallSitesForDeclaration(
  index: CodeIndex,
  filePath: string,
  symbolName: string,
  qualifiedName?: string,
): CallSiteHit[] {
  const path = normalizePath(filePath);
  const file = index.fileByPath.get(path);
  if (!file) return [];
  const matches = file.symbols.filter((s) => {
    if (s.kind === 'import' || s.kind === 'type-parameter' || s.kind === 'parameter') return false;
    if (s.name !== symbolName) return false;
    if (qualifiedName && s.qualifiedName && s.qualifiedName !== qualifiedName && !s.qualifiedName.endsWith(`.${qualifiedName}`)) return false;
    return CALLABLE_KINDS.has(s.kind) || s.kind === 'class';
  });
  if (!matches.length) return [];
  const targetIds = new Set<string>();
  for (const sym of matches) {
    for (const id of targetGroupIds(index, sym)) targetIds.add(id);
  }
  const targetSym = matches.find((s) => !s.implementationId) ?? matches[0]!;
  const out: CallSiteHit[] = [];
  for (const f of index.files) {
    for (const ref of f.refs) {
      if (!ref.isCall || !ref.targetId || !targetIds.has(ref.targetId)) continue;
      const caller = ref.callerId ? index.symbolById.get(ref.callerId) : undefined;
      out.push({
        file: ref.file,
        line: ref.line,
        column: ref.column,
        targetId: ref.targetId,
        targetName: targetSym.name,
        ...(targetSym.qualifiedName ? { targetQualifiedName: targetSym.qualifiedName } : {}),
        targetFile: targetSym.file,
        ...(caller ? { callerId: caller.id, callerName: caller.name, ...(caller.qualifiedName ? { callerQualifiedName: caller.qualifiedName } : {}) } : {}),
        callText: lineOfRef(index, ref.file, ref.line),
        ...(ref.callArgsText !== undefined ? { argsText: ref.callArgsText } : {}),
        ...(ref.member ? { member: `${ref.member.objectText}.${ref.member.property}` } : {}),
        ...(ref.isNew ? { isNew: true } : {}),
      });
    }
  }
  out.sort((a, b) => (a.file === b.file ? a.line - b.line || a.column - b.column : a.file.localeCompare(b.file)));
  return out;
}

/** A compact structured view for CLI/MCP/HTTP JSON responses. */
export function codeAnswerJson(answer: CodeAnswer): Record<string, unknown> {
  return {
    question: answer.question,
    kind: answer.kind,
    status: answer.status,
    evidenceClass: answer.evidenceClass,
    answer: answer.text,
    evidence: answer.evidence,
    data: answer.data,
    warnings: answer.warnings,
    scope: answer.scope,
  };
}
