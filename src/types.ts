// Domain model for Thaum.
//
// The engine is a pipeline of small, plain-data transformations — parse to ops,
// anchor ops, plan tool calls — so the types here are the contracts between
// those stages rather than an object model. Everything is JSON-shaped on
// purpose: an op survives a round trip through the journal, the MCP wire and the
// HTTP body unchanged.

/* ------------------------------- diff model ------------------------------- */

export type ChangeType = 'ctx' | 'del' | 'add';

export interface Change {
  type: ChangeType;
  text: string;
}

/** One `+`/`-`/context/blank line of a body pasted without a `@@` header. */
export interface Run {
  type: ChangeType | 'blank';
  text?: string;
}

/** Certificate attached to an anchored hunk: what the anchor rests on. */
export interface Receipt {
  tier: string;
  pad?: number;
  anchorSha?: string;
  unique?: boolean;
  drift?: number | null;
  candidates?: number;
}

export interface Hunk {
  changes: Change[];
  header: string | null;
  startOld: number | null;
  startNew: number | null;
  oldCount?: number | null;
  newCount?: number | null;
  /** `*** End of File` marker from an apply_patch body. */
  atEof?: boolean;
  receipt?: Receipt;
  replaceAll?: boolean;
}

/** A `replace` scope: a glob, a directory, or one path. */
export interface ScopeObject {
  glob?: string;
  dir?: string;
  path?: string;
}

/**
 * A `replace` scope. The strings `repo`/`all` mean the whole repository; any
 * other string is a path, a directory or a glob (decided by `scopeMatcher`).
 */
export type Scope = string | ScopeObject;

export interface ResolvedTo {
  tier: string;
  source: string;
}

interface OpBase {
  /** Where a pathless op was located, and how. */
  unresolved?: boolean;
  resolved?: ResolvedTo;
  /** A `replace` command's search scope when it named no single file. */
  scope?: Scope;
  /** A bare body: `runs` keeps the paste order so it can be read two ways. */
  bare?: boolean;
  runs?: Run[];
  replaceAll?: boolean;
  askOccurrences?: boolean;
  intent?: string;
}

export interface UpdateOp extends OpBase {
  kind: 'update';
  path: string | null;
  hunks: Hunk[];
  modeChange?: { old?: string; new?: string };
  moveTo?: string;
}

export interface AddOp extends OpBase {
  kind: 'add';
  path: string;
  content: string;
  mode?: string;
}

export interface WriteOp extends OpBase {
  kind: 'write';
  path: string;
  content: string;
  /** File mode to apply, when the source op declared one. */
  mode?: string;
  /** The text this write replaced, when the caller knows it (used to reverse). */
  previous?: string;
}

export interface DeleteOp extends OpBase {
  kind: 'delete';
  path: string;
  /** The removed bytes, when known (a reversed add knows them). */
  content?: string;
  mode?: string;
}

export interface MoveOp extends OpBase {
  kind: 'move';
  from: string;
  to: string;
  /** Present when the source op carried a path too (a parsed rename). */
  path?: string;
}

export type Op = UpdateOp | AddOp | WriteOp | DeleteOp | MoveOp;

/* ------------------------------- tool calls ------------------------------- */

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** One entry of a harness tool list, normalised from either wire shape. */
export interface IndexedTool {
  name: string;
  props: string[];
  required: string[];
  schema: ToolSchema;
  raw: unknown;
}

export interface ToolSchema {
  properties?: Record<string, unknown>;
  required?: string[];
  [k: string]: unknown;
}

/* -------------------------------- questions ------------------------------- */

export type QuestionKind = 'file' | 'occurrence' | 'confirm';

export interface QuestionValue {
  path?: string;
  line?: number;
  all?: boolean;
  apply?: boolean;
  /** Select the alternative (rewritten) ops instead of the original ops. */
  optimized?: boolean;
  paths?: string[];
  hunks?: number[];
}

export interface QuestionOption {
  label: string;
  description?: string;
  value?: QuestionValue;
}

export interface Question {
  kind: QuestionKind;
  header: string;
  question: string;
  options: QuestionOption[];
  multiple?: boolean;
  /** Index of the op (or ops) this question resolves. */
  opIndex?: number;
  opIndexes?: number[];
  path?: string;
  /**
   * Alternative ops aligned by index with the original patch ops, used when a
   * confirm option chooses a rewritten variant (e.g. an optional optimization).
   * Internal to the engine and never serialized into harness tool arguments.
   */
  alternativeOps?: Op[];
}

/** A probe hit: one file that contains a needle. */
export interface Candidate {
  path: string;
  tier: string;
  rank: number;
  lines: number[];
  count: number;
  /** Hunk indexes this file can host (set when building a file question). */
  hunks?: number[];
}

/** File text as the harness reported it: one or more readings per path. */
export type FileTexts =
  | Map<string, string | string[]>
  | Record<string, string | string[]>
  | null
  | undefined;

/* --------------------------------- verdicts ------------------------------- */

export type VerdictMode = 'tools' | 'text';

export interface DecisionMeta {
  model: string;
  source: string;
  format: string;
  intent: string;
  ops: number;
  warnings: string[];
  inTokens: number;
  outTokens: number;
  /** Prompt tokens served from the token cache (OpenAI `cached_tokens`). */
  cachedTokens?: number;
  /** Fraction of prompt tokens served from cache, 0..1. */
  cacheHitRate?: number;
  cache?: string;
  strategy?: string;
  /** Explicit lifecycle phase of this turn (see src/turn-phase.ts). */
  phase?: string;
  receipts?: ReceiptInfo[];
  questions?: QuestionBrief[];
  [k: string]: unknown;
}

export interface ReceiptInfo extends Receipt {
  path: string | null;
}

export interface QuestionBrief {
  header: string;
  question: string;
  options: string[];
}

export interface Decision {
  mode: VerdictMode;
  text: string;
  toolCalls: ToolCall[];
  meta: DecisionMeta;
  /**
   * The thinking block for this turn, already narrated in natural language, or
   * null/absent when the turn had nothing worth thinking about. The server
   * attaches it; the dialect converters decide how to render it.
   */
  thinking?: string | null;
}

/* ------------------------------- repository ------------------------------- */

export interface RepoFile {
  path: string;
  text: string;
}

export interface RepoHit extends Candidate {}

export interface ScanResult {
  hits: Map<string, RepoHit[]>;
  texts: Map<string, string>;
  files: number;
  bytes: number;
  truncated: boolean;
  available: boolean;
  root: string;
}

/* -------------------------------- variants -------------------------------- */

/**
 * A model variant is an effort dial. `low`/`medium`/`high` are the built-ins;
 * a harness may send any other name, which is treated as `high` (the most
 * capable behaviour) so an unknown variant never silently loses capability.
 */
export type Variant = 'off' | 'low' | 'medium' | 'high' | (string & {});

export const VARIANT_ORDER: Record<string, number> = { low: 1, medium: 2, high: 3 };

/** Everything a variant may switch on. `>= at` means "this level or above". */
export interface VariantGates {
  /** Repository probing of a pathless hunk (bounded walk). */
  repoSearch: boolean;
  /** Probe every reading of a bare body (joined + split). */
  bareReadings: boolean;
  /** Verify turn (read back and confirm) when the harness allows it. */
  verify: boolean;
  /** Session memory: remember conclusions across turns. */
  memory: boolean;
  /** Compaction of stale one-off memories. */
  compaction: boolean;
}

/* ----------------------------- language data ----------------------------- */

/** One string-literal rule: how it opens, closes, and what it allows. */
export interface LangStringRule {
  open: string;
  close: string;
  escape?: boolean;
  multiline?: boolean;
  /** Interpolation: the literal may contain `${…}` / `#{}`. */
  interp?: boolean;
  /** Doubled delimiter escape, as in SQL `''`. */
  escapedQuote?: string;
}

/** Per-language lexical facts. One of these per supported language. */
export interface LangProfile {
  id: string;
  lineComments: string[];
  blockComments: Array<[string, string]>;
  strings: LangStringRule[];
  brackets: Array<[string, string]>;
  regexLiterals: boolean;
  indentSignificant: boolean;
}

/** A delimiter or string that never closed, at the line it opened. */
export interface Unterminated {
  open: string;
  at: number;
}

/** Result of the comment/string-aware bracket scan. */
export interface SyntaxScan {
  counts: Record<string, number>;
  opens: Record<string, number>;
  closes: Record<string, number>;
  unterminated: Unterminated[];
  ok: boolean;
}

/* ------------------------------- normalization ---------------------------- */

/** What normalization did, in the user's own coordinates where it matters. */
export interface NormalizeStats {
  hadFences: boolean;
  dedented: boolean;
  strippedGutters: boolean;
  strippedQuotes: boolean;
  /** 1-based input line numbers whose trailing spaces were trimmed. */
  trimmedLines: number[];
  rewrites: Array<{ rule: string; count: number; pass: number }>;
}

export interface NormalizeResult {
  text: string;
  lines: string[];
  hadFences: boolean;
  warnings: string[];
  stats: NormalizeStats;
}

/** One `rules` entry from `thaum.json`. */
export interface CustomRuleInput {
  name?: string;
  match: string;
  replace: string;
  flags?: string;
  priority?: number;
  description?: string;
}

/* --------------------------------- rewrite -------------------------------- */

/** A term-rewriting rule; `match`/`rewrite` are the repo's own JSON shape. */
export interface RewriteRule {
  name: string;
  priority?: number;
  kind?: 'line' | 'lines';
  precondition?: (lines: string[], ctx: RewriteContext) => boolean;
  match?: RegExp;
  rewrite?: (line: string, m: RegExpExecArray, ctx: RewriteContext) => string | null | undefined;
  apply?: (lines: string[], ctx: RewriteContext) => string[] | null;
  provenance?: Record<string, unknown>;
  [k: string]: unknown;
}

/** The per-run context passed to rule hooks (mutated as rules fire). */
export interface RewriteContext {
  opts: Opts;
  state: Record<string, unknown>;
  /** Current pass number, 0-based. */
  pass: number;
  /** The lines as they stand when the rule runs. */
  lines: string[];
  /** Present for line rules: the line's index. */
  index?: number;
  [k: string]: unknown;
}

export interface RewriteStep {
  pass: number;
  rule: string;
  count: number;
  provenance?: Record<string, unknown> | null;
}

export interface RewriteResult {
  lines: string[];
  steps: RewriteStep[];
  changed: boolean;
  exhausted: boolean;
  state: Record<string, unknown>;
}

/* ----------------------------------- cache -------------------------------- */

/** A fixed-size LRU. `T` is whatever the caller memoizes. */
export interface Lru<T = any> {
  get(key: string): T | undefined;
  set(key: string, value: T): T;
  /** Remove one key without disturbing recency of the others. */
  delete(key: string): void;
  clear(): void;
  readonly size: number;
}

/* --------------------------------- options -------------------------------- */

/**
 * Runtime options: the ambient config, overlaid per request.
 *
 * Known knobs are typed below; the index signature keeps the door open for
 * per-module extras (a `startOld` prior, a `profile`) without a cast at every
 * call site. Field-by-field tightening of each module's options is tracked in
 * tsconfig.strict.json, which type-checks the typed core strictly.
 */
export interface Opts extends Record<string, any> {
  root?: string;
  prefer?: string;
  force?: boolean | string | null;
  verify?: boolean;
  testAfterEdit?: boolean;
  testCommand?: string;
  preflightRead?: boolean;
  defaultPath?: string;
  keepTrailingWs?: boolean;
  blockSensitive?: boolean;
  scanSecrets?: boolean;
  blockSecrets?: boolean;
  maxCalls?: number;
  shellFallback?: boolean;
  shellDriver?: string;
  shellPolicy?: string;
  shellAllowNetwork?: boolean;
  shellAllowWrites?: boolean;
  shellAllowDeletes?: boolean;
  shellOpaqueAllow?: string;
  shellAllowlist?: string;
  fuzzyReanchor?: boolean;
  fuzzy?: boolean;
  repairStale?: boolean;
  repoSearch?: boolean;
  repoSearchMaxFiles?: number;
  repoSearchMaxFileBytes?: number;
  repoSearchMaxBytes?: number;
  repoSearchMaxDepth?: number;
  repoSearchSkipDirs?: string;
  repoSearchMaxOptions?: number;
  replaceAllConfirmAbove?: number;
  historyFile?: string;
  journalDir?: string;
  vaultFile?: string;
  vaultKeyFile?: string;
  vaultPassphraseEnv?: string;
  secretScope?: 'user' | 'project';
  i18n?: string;
  lang?: string;
  languages?: Record<string, string>;
  rules?: unknown[];
  tokenizer?: string;
  variant?: Variant;
  explain?: boolean;
  // CLI flags
  _?: string[];
  dryRun?: boolean;
  json?: boolean;
  printDiff?: boolean;
  printConfig?: boolean;
  version?: boolean;
  help?: boolean;
  pick?: string[];
  accept?: number;
}

/** Where a needle was found: the tier that matched and the placements. */
export interface LocateResult {
  kind: string;
  count: number;
  /** 0-based line numbers of each placement. */
  indices: number[];
  candidates?: number;
  prior?: boolean;
  drift?: number | null;
}

/** One rewritten hunk region (re-anchored, grown, repaired or appended). */
export interface Rewrite {
  changes: Change[];
  old: string;
  new: string;
  expanded?: boolean;
  unique?: boolean;
  append?: boolean;
  pad?: number;
  kind?: string;
  drift?: number | null;
  prior?: boolean;
}

