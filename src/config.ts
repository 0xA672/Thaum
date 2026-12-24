// Zero-dependency runtime configuration.
// Every knob is an env var so the service can be dropped into any harness host.
// A `thaum.json` in the working directory (or SYMBOLIC_CONFIG) can override any
// of them, so per-project settings do not have to be exported in a shell.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import type { Opts } from './types.js';

const env = process.env;

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

function num(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Read a JSON config file, returning {} for a missing or malformed file. */
export function loadConfigFile(file: unknown): Record<string, any> {
  if (!file) return {};
  try {
    if (!existsSync(String(file))) return {};
    const raw = readFileSync(String(file), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    if (env.SYMBOLIC_LOG !== '0') console.warn(`[symbolic] ignoring config file ${file}: ${(err as Error).message}`);
    return {};
  }
}

const CONFIG_FILE = env.SYMBOLIC_CONFIG || resolve(process.cwd(), 'thaum.json');
const file = loadConfigFile(CONFIG_FILE);

/** env wins over thaum.json, which wins over the built-in default. */
function pick<T>(key: string, fallback: T): T {
  if (env[key] !== undefined && env[key] !== '') return env[key] as unknown as T;
  const camel = key.replace(/^SYMBOLIC_/, '').toLowerCase().replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
  if (file[camel] !== undefined) return file[camel] as T;
  return fallback;
}

// SYMBOLIC_BLOCK_DANGEROUS_SHELL=0 is the legacy way to turn shell policy off.
//
// The value is lower-cased and padded-free before validation: matching was
// case-sensitive, so `SYMBOLIC_SHELL_POLICY=BALANCED` silently became the
// fallback — and the fallback was `allowed[0]` ('strict'), not the documented
// default ('balanced'), i.e. the setting got *stricter* than anything asked for.
const SHELL_POLICY = !bool(pick('SYMBOLIC_BLOCK_DANGEROUS_SHELL', true), true)
  ? 'off'
  : String(pick('SYMBOLIC_SHELL_POLICY', 'balanced')).trim().toLowerCase();

export const config: Opts = {
  host: pick('SYMBOLIC_HOST', '127.0.0.1'),
  // The default bind port. A serve command that finds it busy falls back to
  // 8787 and then a random private port; see src/ports.ts.
  port: num(pick('SYMBOLIC_PORT', 44088), 44088),
  apiKey: String(pick('SYMBOLIC_API_KEY', '')),
  modelId: pick('SYMBOLIC_MODEL_ID', 'symbolic-edit'),
  maxBody: num(pick('SYMBOLIC_MAX_BODY', 4 * 1024 * 1024), 4 * 1024 * 1024),
  log: bool(pick('SYMBOLIC_LOG', true), true),
  logFormat: pick('SYMBOLIC_LOG_FORMAT', 'text'),
  // auto | patch | edit | bash -> how to render file changes into tool calls
  prefer: pick('SYMBOLIC_PREFER', 'auto'),
  // Some opencode builds require a read of a file before edit/write.
  // When enabled the service emits a read turn first, then the edits.
  preflightRead: bool(pick('SYMBOLIC_PREFLIGHT_READ', false), false),
  // After tool results, read the touched files back and confirm the patch landed.
  verify: bool(pick('SYMBOLIC_VERIFY', false), false),
  // After a successful edit, emit the project's test command and report the result.
  testAfterEdit: bool(pick('SYMBOLIC_TEST_AFTER_EDIT', false), false),
  // Explicit test command override (empty = detect from the project).
  testCommand: String(pick('SYMBOLIC_TEST_COMMAND', '')),
  defaultPath: pick('SYMBOLIC_DEFAULT_PATH', ''),
  // Repository root. When set, absolute paths inside it are rewritten to
  // relative paths instead of being rejected.
  root: pick('SYMBOLIC_ROOT', ''),
  keepTrailingWs: bool(pick('SYMBOLIC_KEEP_TRAILING_WS', false), false),
  stats: bool(pick('SYMBOLIC_STATS', true), true),
  statsFile: pick('SYMBOLIC_STATS_FILE', ''),
  cacheSize: num(pick('SYMBOLIC_CACHE_SIZE', 64), 64),
  // Refuse (not just warn about) writes to sensitive paths.
  blockSensitive: bool(pick('SYMBOLIC_BLOCK_SENSITIVE', false), false),
  // Scan added lines for credential-shaped strings.
  scanSecrets: bool(pick('SYMBOLIC_SCAN_SECRETS', true), true),
  // Refuse (not just warn about) diffs that would add a credential.
  blockSecrets: bool(pick('SYMBOLIC_BLOCK_SECRETS', false), false),
  // Cap the number of tool calls in one response; extra work collapses into one patch.
  maxCalls: num(pick('SYMBOLIC_MAX_CALLS', 0), 0),
  // Allow python3-based shell fallbacks in addition to the Node driver.
  shellFallback: bool(pick('SYMBOLIC_SHELL_FALLBACK', true), true),
  // node | python3 -> preferred shell fallback driver.
  shellDriver: pick('SYMBOLIC_SHELL_DRIVER', 'node'),
  // Refuse shell commands that match a destructive pattern (legacy alias: 0 = off).
  blockDangerousShell: bool(pick('SYMBOLIC_BLOCK_DANGEROUS_SHELL', true), true),
  // strict | balanced | off -> how unknown effects are treated.
  shellPolicy: SHELL_POLICY,
  // Allow network-touching shell commands.
  shellAllowNetwork: bool(pick('SYMBOLIC_SHELL_ALLOW_NETWORK', false), false),
  // Allow shell commands that write files inside the root.
  shellAllowWrites: bool(pick('SYMBOLIC_SHELL_ALLOW_WRITES', false), false),
  // Allow shell commands that delete files inside the root.
  shellAllowDeletes: bool(pick('SYMBOLIC_SHELL_ALLOW_DELETES', false), false),
  // Runners whose scripts may be opaque (comma-separated executables).
  shellOpaqueAllow: String(pick('SYMBOLIC_SHELL_OPAQUE_ALLOW', '')),
  // Comma-separated command prefixes; when set, only these may run.
  shellAllowlist: String(pick('SYMBOLIC_SHELL_ALLOWLIST', '')),
  // Opt-in fuzzy (token-level) re-anchoring; always warns when used.
  fuzzyReanchor: bool(pick('SYMBOLIC_REANCHOR_FUZZY', false), false),
  // Locate a pasted hunk that carries no path by searching the repository.
  // The walk is bounded by counts (never a timer) so it stays deterministic.
  repoSearch: bool(pick('SYMBOLIC_REPO_SEARCH', true), true),
  repoSearchMaxFiles: num(pick('SYMBOLIC_REPO_SEARCH_MAX_FILES', 2000), 2000),
  repoSearchMaxFileBytes: num(pick('SYMBOLIC_REPO_SEARCH_MAX_FILE_BYTES', 512 * 1024), 512 * 1024),
  repoSearchMaxBytes: num(pick('SYMBOLIC_REPO_SEARCH_MAX_BYTES', 32 * 1024 * 1024), 32 * 1024 * 1024),
  repoSearchMaxDepth: num(pick('SYMBOLIC_REPO_SEARCH_MAX_DEPTH', 16), 16),
  // Comma-separated extra directory names the walk skips.
  repoSearchSkipDirs: String(pick('SYMBOLIC_REPO_SEARCH_SKIP_DIRS', '')),
  // How many places one question may offer before it asks for a narrower scope.
  repoSearchMaxOptions: num(pick('SYMBOLIC_REPO_SEARCH_MAX_OPTIONS', 12), 12),
  // `replace all` over more files than this asks for confirmation first (0 = never ask).
  replaceAllConfirmAbove: num(pick('SYMBOLIC_REPLACE_ALL_CONFIRM_ABOVE', 10), 10),
  // Effort dial, overridable per request (body.variant / X-Symbolic-Variant /
  // `model#variant`). High adds the expensive passes; low keeps everything else.
  variant: String(pick('SYMBOLIC_VARIANT', 'medium')),
  // The context budget this model advertises, in tokens. opencode reads
  // `limit.context` from its own catalog for provider models; for a custom
  // provider the number is ours to state, so it is stated here and in
  // GET /v1/models.
  contextWindow: num(pick('SYMBOLIC_CONTEXT_WINDOW', 120115099), 120115099),
  // Whether that number was actually chosen (env var, thaum.json, or a header)
  // rather than inherited from the default above. Context reports use it so a
  // fallback budget is never reported as if the user had picked it.
  contextWindowExplicit: pick('SYMBOLIC_CONTEXT_WINDOW', '') !== '',
  // The provider's own advertised input budget, when a harness tells us about
  // it. Zero means "not advertised" and leaves the config/default in charge.
  advertisedContext: num(pick('SYMBOLIC_ADVERTISED_CONTEXT', 0), 0),
  maxOutput: num(pick('SYMBOLIC_MAX_OUTPUT', 8192), 8192),
  // Bounded local session memory (what the engine concluded, for undo/recall).
  memory: bool(pick('SYMBOLIC_MEMORY', true), true),
  // Where the applied-patch ring is persisted (defaults to .thaum/history.json).
  historyFile: pick('SYMBOLIC_HISTORY_FILE', ''),
  // PID file for `thaum start`; empty means .thaum/serve.json
  pidFile: pick('SYMBOLIC_PID_FILE', ''),
  // stdout/stderr of the detached server; empty means .thaum/serve.log
  logFile: pick('SYMBOLIC_LOG_FILE', ''),
  journalDir: pick('SYMBOLIC_JOURNAL_DIR', ''),
  // Token accounting: cl100k_base (default) | off (chars/4 estimate).
  tokenizer: String(pick('SYMBOLIC_TOKENIZER', 'cl100k_base')),
  // Where the apply journal and backups live.
  // Declarative per-project normalization rules.
  rules: Array.isArray(file.rules) ? file.rules : [],
  // Language profile: auto | off | js | py | go | rs | ...
  lang: String(pick('SYMBOLIC_LANG', 'auto')),
  // Extension -> profile overrides from thaum.json.
  languages: file.languages && typeof file.languages === 'object' ? file.languages : {},
  // Encrypted credential vault (secrets are never stored as plaintext config).
  vaultFile: String(pick('SYMBOLIC_VAULT_FILE', '')),
  vaultKeyFile: String(pick('SYMBOLIC_VAULT_KEY_FILE', '')),
  vaultPassphraseEnv: String(pick('SYMBOLIC_VAULT_PASSPHRASE_ENV', 'SYMBOLIC_VAULT_PASSPHRASE')),
  // Reply language: en (default) or zhcn. User prose in Chinese also selects
  // Chinese even when this is en; diffs/logs never count as Chinese input.
  i18n: String(pick('SYMBOLIC_I18N', 'en')),
  configFile: CONFIG_FILE,
};

const ENUMS = {
  prefer: ['auto', 'patch', 'edit', 'bash'],
  logFormat: ['text', 'json'],
  shellDriver: ['node', 'python3'],
  shellPolicy: ['strict', 'balanced', 'off'],
  tokenizer: ['cl100k_base', 'off'],
};

const KNOWN_KEYS = new Set([
  'host', 'port', 'apiKey', 'modelId', 'maxBody', 'log', 'logFormat', 'prefer',
  'preflightRead', 'verify', 'testAfterEdit', 'testCommand', 'defaultPath', 'root', 'keepTrailingWs', 'stats',
  'statsFile', 'cacheSize', 'blockSensitive', 'scanSecrets', 'blockSecrets',
  'maxCalls', 'shellFallback', 'shellDriver', 'blockDangerousShell',
  'shellPolicy', 'shellAllowNetwork', 'shellAllowWrites', 'shellAllowDeletes',
  'shellOpaqueAllow', 'shellAllowlist', 'fuzzyReanchor', 'historyFile',
  'repoSearch', 'repoSearchMaxFiles', 'repoSearchMaxFileBytes', 'repoSearchMaxBytes',
  'repoSearchMaxDepth', 'repoSearchSkipDirs', 'repoSearchMaxOptions',
  'replaceAllConfirmAbove', 'variant', 'contextWindow', 'contextWindowExplicit',
  'advertisedContext', 'maxOutput', 'memory',
  'pidFile', 'logFile',
  'journalDir', 'journalSegmentRows', 'tokenizer', 'rules', 'lang', 'languages',
  'vaultFile', 'vaultKeyFile', 'vaultPassphraseEnv', 'i18n',
]);

const QUIET = !bool(pick('SYMBOLIC_LOG', true), true);

for (const key of Object.keys(file)) {
  if (!KNOWN_KEYS.has(key) && !QUIET) {
    console.warn(`[symbolic] ${CONFIG_FILE}: unknown key "${key}" ignored`);
  }
}
/**
 * The documented default for each enum, which is not always `allowed[0]`:
 * `shellPolicy` lists 'strict' first for validation order but defaults to
 * 'balanced'. Falling back to the first allowed value changed behaviour instead
 * of restoring the default.
 */
const ENUM_DEFAULTS: Record<string, string> = {
  prefer: 'auto',
  logFormat: 'text',
  shellDriver: 'node',
  shellPolicy: 'balanced',
  tokenizer: 'cl100k_base',
};

for (const [key, allowed] of Object.entries(ENUMS)) {
  const current = String(config[key] ?? '').trim().toLowerCase();
  if (allowed.includes(current)) { config[key] = current; continue; }
  const fallback = ENUM_DEFAULTS[key] ?? allowed[0];
  if (!QUIET) console.warn(`[symbolic] invalid ${key} "${config[key]}"; using "${fallback}"`);
  config[key] = fallback;
}

export const MODELS = [
  { id: 'symbolic-edit', name: 'Symbolic Edit (tool calls)' },
  { id: 'symbolic-echo', name: 'Symbolic Echo (text only)' },
  { id: 'symbolic-review', name: 'Symbolic Review (deterministic diff lint)' },
];

/** Per-request overrides carried on headers, folded over the ambient config. */
export function mergeRequestConfig(base: Opts, headers: Record<string, unknown> = {}): Opts {
  const out: Opts = { ...base };
  const prefer = headers['x-symbolic-prefer'];
  if (prefer) out.prefer = String(prefer);
  const preflight = headers['x-symbolic-preflight'];
  if (preflight !== undefined) out.preflightRead = bool(preflight, out.preflightRead);
  const verify = headers['x-symbolic-verify'];
  if (verify !== undefined) out.verify = bool(verify, out.verify);
  const testAfter = headers['x-symbolic-test'] ?? headers['x-symbolic-test-after-edit'];
  if (testAfter !== undefined) out.testAfterEdit = bool(testAfter, out.testAfterEdit);
  const testCommand = headers['x-symbolic-test-command'];
  if (testCommand !== undefined && String(testCommand).trim()) out.testCommand = String(testCommand).trim();
  const rootHeaderKey = Object.keys(headers || {}).find((key) => key.toLowerCase() === 'x-symbolic-root');
  const hasRootHeader = rootHeaderKey !== undefined;
  const root = hasRootHeader ? headers[rootHeaderKey!] : undefined;
  let requestRoot: string | null = null;
  if (root) {
    const requested = String(root);
    if (!base.root) {
      out.root = requested;
      requestRoot = requested;
    } else {
      const baseRoot = resolve(String(base.root));
      const abs = resolve(baseRoot, requested);
      const rel = relative(baseRoot, abs);
      // A request may pick a root inside the configured one, never widen it.
      if (!rel.startsWith('..') && !isAbsolute(rel)) {
        out.root = abs;
        requestRoot = abs;
      }
    }
  }
  if (hasRootHeader) {
    // An explicit header (including an empty value) scopes the request: null
    // means "no per-request root", so resolution must not silently substitute a
    // server default. An absent header leaves requestRoot undefined so the
    // server can use the conversation environment or its default project root.
    out.requestRoot = requestRoot;
  } else {
    delete out.requestRoot;
  }
  const lang = headers['x-symbolic-lang'];
  if (lang) out.lang = String(lang);
  const variant = headers['x-symbolic-variant'];
  if (variant) out.variant = String(variant);
  const contextWindow = headers['x-symbolic-context-window'];
  if (contextWindow !== undefined) {
    out.contextWindow = Number(contextWindow);
    out.contextWindowExplicit = true;
  }
  const advertised = headers['x-symbolic-advertised-context'];
  if (advertised !== undefined) out.advertisedContext = Number(advertised);
  return out;
}
