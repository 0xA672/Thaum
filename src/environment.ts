// System environment and developer-tool detection.
//
// Thaum is a local service, so "what is installed here?" is a question it can
// answer honestly by looking at PATH — no command execution, no guessing.
// Tool knowledge lives as data so replies can recognize tools like bat
// (syntax-highlighted cat) and tokei (code line counter), explain what they do,
// and mention the ones that are actually available in passing.

import { readFileSync, statSync } from 'node:fs';
import { readdirSync as readdirEntries } from 'node:fs';
import { cpus, release, totalmem, type as osType } from 'node:os';
import { delimiter, join, resolve, relative } from 'node:path';
import { detectProfile, languageInfoForPath } from './lang-profile.js';
import type { Opts } from './types.js';

export type ToolCategory =
  | 'runtime' | 'compiler' | 'build' | 'package-manager' | 'vcs'
  | 'search' | 'viewer' | 'stats' | 'utility' | 'container' | 'linter';

export interface ToolSpec {
  /** Canonical name shown to the user. */
  name: string;
  category: ToolCategory;
  description: string;
  /** Executables that satisfy the tool (first found wins). */
  binaries: string[];
  /** Short install hint, shown when the tool is missing. */
  install?: string;
}

export interface ToolAvailability extends ToolSpec {
  available: boolean;
  path: string | null;
}

export interface EnvironmentInfo {
  platform: string;
  osName: string;
  arch: string;
  release: string;
  cpus: number;
  memoryGb: number;
  shell: string;
  ci: boolean;
  nodeVersion: string;
  pathEntries: number;
  tools: ToolAvailability[];
}

/** Known developer tools. Recognition is data, not prose invented per request. */
export const TOOL_CATALOG: readonly ToolSpec[] = [
  // Runtimes
  { name: 'node', category: 'runtime', description: 'JavaScript/TypeScript runtime (Node.js)', binaries: ['node', 'nodejs'], install: 'https://nodejs.org' },
  { name: 'deno', category: 'runtime', description: 'TypeScript/JavaScript runtime with a built-in test runner', binaries: ['deno'], install: 'https://deno.com' },
  { name: 'bun', category: 'runtime', description: 'Fast JavaScript/TypeScript runtime, bundler and package manager', binaries: ['bun'], install: 'https://bun.sh' },
  { name: 'python', category: 'runtime', description: 'Python interpreter', binaries: ['python3', 'python', 'py'], install: 'https://www.python.org' },
  { name: 'ruby', category: 'runtime', description: 'Ruby interpreter', binaries: ['ruby'], install: 'https://www.ruby-lang.org' },
  { name: 'php', category: 'runtime', description: 'PHP interpreter', binaries: ['php'], install: 'https://www.php.net' },
  { name: 'java', category: 'runtime', description: 'Java runtime (JRE/JDK)', binaries: ['java'], install: 'https://adoptium.net' },
  { name: 'dotnet', category: 'runtime', description: '.NET runtime/SDK', binaries: ['dotnet'], install: 'https://dotnet.microsoft.com' },
  { name: 'lua', category: 'runtime', description: 'Lua interpreter', binaries: ['lua', 'lua5.4', 'lua5.3'], install: 'https://www.lua.org' },
  { name: 'dart', category: 'runtime', description: 'Dart SDK (Flutter)', binaries: ['dart'], install: 'https://dart.dev' },
  { name: 'elixir', category: 'runtime', description: 'Elixir runtime on the BEAM', binaries: ['elixir'], install: 'https://elixir-lang.org' },
  { name: 'julia', category: 'runtime', description: 'Julia runtime', binaries: ['julia'], install: 'https://julialang.org' },
  { name: 'perl', category: 'runtime', description: 'Perl interpreter', binaries: ['perl'], install: 'https://www.perl.org' },
  { name: 'rscript', category: 'runtime', description: 'R interpreter', binaries: ['Rscript'], install: 'https://www.r-project.org' },

  // Compilers and build toolchains
  { name: 'rustc', category: 'compiler', description: 'Rust compiler', binaries: ['rustc'], install: 'https://rustup.rs' },
  { name: 'go', category: 'compiler', description: 'Go toolchain (compiler and test runner)', binaries: ['go'], install: 'https://go.dev/dl' },
  { name: 'gcc', category: 'compiler', description: 'GNU C compiler', binaries: ['gcc', 'cc'], install: 'your package manager' },
  { name: 'g++', category: 'compiler', description: 'GNU C++ compiler', binaries: ['g++', 'c++'], install: 'your package manager' },
  { name: 'clang', category: 'compiler', description: 'Clang C compiler', binaries: ['clang'], install: 'https://llvm.org' },
  { name: 'clang++', category: 'compiler', description: 'Clang C++ compiler', binaries: ['clang++'], install: 'https://llvm.org' },
  { name: 'cl', category: 'compiler', description: 'Microsoft Visual C++ compiler', binaries: ['cl'], install: 'Build Tools for Visual Studio' },
  { name: 'javac', category: 'compiler', description: 'Java compiler', binaries: ['javac'], install: 'https://adoptium.net' },
  { name: 'kotlinc', category: 'compiler', description: 'Kotlin compiler', binaries: ['kotlinc'], install: 'https://kotlinlang.org' },
  { name: 'scalac', category: 'compiler', description: 'Scala compiler', binaries: ['scalac'], install: 'https://www.scala-lang.org' },
  { name: 'swiftc', category: 'compiler', description: 'Swift compiler', binaries: ['swiftc'], install: 'https://swift.org' },
  { name: 'tsc', category: 'compiler', description: 'TypeScript compiler', binaries: ['tsc'], install: 'npm install -g typescript' },
  { name: 'zig', category: 'compiler', description: 'Zig compiler', binaries: ['zig'], install: 'https://ziglang.org' },
  { name: 'make', category: 'build', description: 'GNU make build tool', binaries: ['make', 'gmake'], install: 'your package manager' },
  { name: 'cmake', category: 'build', description: 'CMake build-system generator', binaries: ['cmake'], install: 'https://cmake.org' },
  { name: 'ninja', category: 'build', description: 'Ninja build tool', binaries: ['ninja'], install: 'https://ninja-build.org' },
  { name: 'meson', category: 'build', description: 'Meson build system', binaries: ['meson'], install: 'pip install meson' },
  { name: 'bazel', category: 'build', description: 'Bazel build system', binaries: ['bazel'], install: 'https://bazel.build' },

  // Package managers
  { name: 'npm', category: 'package-manager', description: 'Node package manager', binaries: ['npm'], install: 'bundled with Node.js' },
  { name: 'pnpm', category: 'package-manager', description: 'Fast, disk-efficient Node package manager', binaries: ['pnpm'], install: 'npm install -g pnpm' },
  { name: 'yarn', category: 'package-manager', description: 'Node package manager (Yarn)', binaries: ['yarn'], install: 'npm install -g yarn' },
  { name: 'cargo', category: 'package-manager', description: 'Rust package manager and build tool', binaries: ['cargo'], install: 'https://rustup.rs' },
  { name: 'pip', category: 'package-manager', description: 'Python package installer', binaries: ['pip3', 'pip'], install: 'bundled with Python' },
  { name: 'uv', category: 'package-manager', description: 'Fast Python package/project manager', binaries: ['uv'], install: 'https://docs.astral.sh/uv' },
  { name: 'poetry', category: 'package-manager', description: 'Python dependency manager', binaries: ['poetry'], install: 'pip install poetry' },
  { name: 'gem', category: 'package-manager', description: 'RubyGems package manager', binaries: ['gem'], install: 'bundled with Ruby' },
  { name: 'bundle', category: 'package-manager', description: 'Bundler for Ruby dependencies', binaries: ['bundle', 'bundler'], install: 'gem install bundler' },
  { name: 'composer', category: 'package-manager', description: 'PHP dependency manager', binaries: ['composer'], install: 'https://getcomposer.org' },
  { name: 'mvn', category: 'package-manager', description: 'Apache Maven build tool', binaries: ['mvn'], install: 'https://maven.apache.org' },
  { name: 'gradle', category: 'package-manager', description: 'Gradle build tool', binaries: ['gradle'], install: 'https://gradle.org' },

  // Version control
  { name: 'git', category: 'vcs', description: 'Git version control', binaries: ['git'], install: 'https://git-scm.com' },
  { name: 'jj', category: 'vcs', description: 'Jujutsu version control', binaries: ['jj'], install: 'https://jj-vcs.github.io' },
  { name: 'hg', category: 'vcs', description: 'Mercurial version control', binaries: ['hg'], install: 'https://mercurial-scm.org' },
  { name: 'svn', category: 'vcs', description: 'Subversion version control', binaries: ['svn'], install: 'https://subversion.apache.org' },

  // Search and navigation
  { name: 'rg', category: 'search', description: 'ripgrep — fast recursive text search that honours .gitignore', binaries: ['rg'], install: 'cargo install ripgrep' },
  { name: 'fd', category: 'search', description: 'fd — fast, user-friendly find alternative', binaries: ['fd', 'fdfind'], install: 'cargo install fd-find' },
  { name: 'ast-grep', category: 'search', description: 'ast-grep — structural AST search and rewrite', binaries: ['ast-grep', 'sg'], install: 'cargo install ast-grep' },
  { name: 'fzf', category: 'search', description: 'fzf — interactive command-line fuzzy finder', binaries: ['fzf'], install: 'https://github.com/junegunn/fzf' },
  { name: 'ag', category: 'search', description: 'the_silver_searcher — fast code search', binaries: ['ag'], install: 'your package manager' },

  // File viewing
  { name: 'bat', category: 'viewer', description: 'bat — cat with syntax highlighting, line numbers and git integration', binaries: ['bat', 'batcat'], install: 'cargo install bat · brew install bat · winget install sharkdp.bat' },
  { name: 'eza', category: 'viewer', description: 'eza — modern ls replacement with icons and git status', binaries: ['eza', 'exa'], install: 'cargo install eza' },
  { name: 'lsd', category: 'viewer', description: 'lsd — modern ls alternative', binaries: ['lsd'], install: 'cargo install lsd' },
  { name: 'delta', category: 'viewer', description: 'delta — syntax-highlighting pager for git and diff output', binaries: ['delta'], install: 'cargo install git-delta' },
  { name: 'glow', category: 'viewer', description: 'glow — terminal Markdown reader', binaries: ['glow'], install: 'go install github.com/charmbracelet/glow@latest' },

  // Code statistics
  { name: 'tokei', category: 'stats', description: 'tokei — fast code line counter by language (code, comments, blanks)', binaries: ['tokei'], install: 'cargo install tokei · brew install tokei' },
  { name: 'scc', category: 'stats', description: 'scc — code counter with complexity estimates', binaries: ['scc'], install: 'https://github.com/boyter/scc' },
  { name: 'cloc', category: 'stats', description: 'cloc — count lines of code', binaries: ['cloc'], install: 'https://github.com/AlDanial/cloc' },
  { name: 'hyperfine', category: 'stats', description: 'hyperfine — command benchmarking tool', binaries: ['hyperfine'], install: 'cargo install hyperfine' },

  // Utilities
  { name: 'jq', category: 'utility', description: 'jq — command-line JSON processor', binaries: ['jq'], install: 'https://jqlang.github.io/jq' },
  { name: 'yq', category: 'utility', description: 'yq — command-line YAML/JSON processor', binaries: ['yq'], install: 'https://github.com/mikefarah/yq' },
  { name: 'sd', category: 'utility', description: 'sd — simpler find-and-replace CLI', binaries: ['sd'], install: 'cargo install sd' },
  { name: 'zoxide', category: 'utility', description: 'zoxide — smarter cd command', binaries: ['zoxide'], install: 'https://github.com/ajeetdsouza/zoxide' },
  { name: 'just', category: 'utility', description: 'just — command runner (Makefile-like)', binaries: ['just'], install: 'cargo install just' },
  { name: 'gh', category: 'utility', description: 'GitHub CLI', binaries: ['gh'], install: 'https://cli.github.com' },
  { name: 'lazygit', category: 'utility', description: 'lazygit — terminal UI for git', binaries: ['lazygit'], install: 'https://github.com/jesseduffield/lazygit' },
  { name: 'dust', category: 'utility', description: 'dust — intuitive disk usage viewer', binaries: ['dust'], install: 'cargo install du-dust' },
  { name: 'shellcheck', category: 'linter', description: 'shellcheck — static analysis for shell scripts', binaries: ['shellcheck'], install: 'https://www.shellcheck.net' },

  // Linters / formatters
  { name: 'eslint', category: 'linter', description: 'ESLint — JavaScript/TypeScript linter', binaries: ['eslint'], install: 'npm install -g eslint' },
  { name: 'prettier', category: 'linter', description: 'Prettier — opinionated code formatter', binaries: ['prettier'], install: 'npm install -g prettier' },
  { name: 'ruff', category: 'linter', description: 'Ruff — fast Python linter and formatter', binaries: ['ruff'], install: 'pip install ruff' },
  { name: 'black', category: 'linter', description: 'Black — Python code formatter', binaries: ['black'], install: 'pip install black' },
  { name: 'mypy', category: 'linter', description: 'mypy — static type checker for Python', binaries: ['mypy'], install: 'pip install mypy' },

  // Containers
  { name: 'docker', category: 'container', description: 'Docker container CLI', binaries: ['docker'], install: 'https://docs.docker.com/get-docker' },
  { name: 'podman', category: 'container', description: 'Podman — daemonless container engine', binaries: ['podman'], install: 'https://podman.io' },
  { name: 'kubectl', category: 'container', description: 'Kubernetes command-line tool', binaries: ['kubectl'], install: 'https://kubernetes.io/docs/tasks/tools' },
  { name: 'helm', category: 'container', description: 'Helm — Kubernetes package manager', binaries: ['helm'], install: 'https://helm.sh' },
];

const CATALOG_BY_NAME = new Map<string, ToolSpec>();
for (const spec of TOOL_CATALOG) {
  CATALOG_BY_NAME.set(spec.name.toLowerCase(), spec);
  for (const bin of spec.binaries) CATALOG_BY_NAME.set(bin.toLowerCase(), spec);
}

/** The tools worth mentioning in passing when they are installed. */
export const NOTABLE_TOOLS = [
  'bat', 'tokei', 'rg', 'fd', 'jq', 'delta', 'eza', 'hyperfine', 'ast-grep', 'dust', 'zoxide', 'scc',
] as const;

/* ------------------------------- PATH index ------------------------------- */

interface DirIndex {
  dir: string;
  /** lowercased filename -> actual filename */
  files: Map<string, string>;
}

function readDirIndex(dir: string): DirIndex | null {
  try {
    const entries = readdirEntries(dir, { withFileTypes: true });
    const files = new Map<string, string>();
    for (const entry of entries) {
      if (entry.isFile() || entry.isSymbolicLink()) files.set(entry.name.toLowerCase(), entry.name);
    }
    return { dir, files };
  } catch {
    return null;
  }
}

function windowsExtensions(pathEnv: string): string[] {
  const raw = pathEnv.split(delimiter).join(';');
  void raw;
  const pathext = process.env.PATHEXT || process.env.Pathext || '.COM;.EXE;.BAT;.CMD';
  const list = pathext.split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return list.length ? list : ['.exe', '.cmd', '.bat', '.com'];
}

/**
 * Find an executable on PATH without running anything. On Windows the PATHEXT
 * extensions are considered; on POSIX the name must be exact (we do not test
 * the execute bit for speed, a file in a PATH dir named like the tool is the
 * conventional signal).
 */
export function findExecutableOnPath(
  binary: string,
  pathEnv: string = process.env.PATH || '',
  platform: string = process.platform,
): string | null {
  const dirs = pathEnv.split(delimiter).map((d) => d.trim()).filter(Boolean);
  if (!dirs.length) return null;
  const lower = binary.toLowerCase();
  const exts = platform === 'win32' ? ['', ...windowsExtensions(pathEnv)] : [''];
  for (const dir of dirs) {
    const index = readDirIndex(dir);
    if (!index) continue;
    for (const ext of exts) {
      const key = `${lower}${ext}`;
      const actual = index.files.get(key);
      if (actual) {
        const full = join(dir, actual);
        try {
          if (statSync(full).isFile()) return full;
        } catch {
          /* unreadable entry: keep looking */
        }
      }
    }
  }
  return null;
}

/* ------------------------------ detection -------------------------------- */

function specByName(name: string): ToolSpec | null {
  return CATALOG_BY_NAME.get(String(name || '').toLowerCase()) || null;
}

/** Resolve one catalog tool's availability (or an arbitrary binary name). */
export function detectTool(
  name: string,
  opts: { pathEnv?: string; platform?: string } = {},
): ToolAvailability {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? '';
  const platform = opts.platform ?? process.platform;
  const spec = specByName(name);
  if (spec) {
    for (const bin of spec.binaries) {
      const found = findExecutableOnPath(bin, pathEnv, platform);
      if (found) return { ...spec, available: true, path: found };
    }
    return { ...spec, available: false, path: null };
  }
  const found = findExecutableOnPath(name, pathEnv, platform);
  return {
    name,
    category: 'utility',
    description: '',
    binaries: [name],
    available: !!found,
    path: found,
  };
}

/** Detect every known tool. PATH is scanned once into per-directory indexes. */
export function detectTools(opts: { pathEnv?: string; platform?: string } = {}): ToolAvailability[] {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? '';
  const platform = opts.platform ?? process.platform;
  return TOOL_CATALOG.map((spec) => detectTool(spec.name, { pathEnv, platform }));
}

function osName(platform: string, rel: string): string {
  switch (platform) {
    case 'win32': return 'Windows';
    case 'darwin': return 'macOS' + (rel ? ` ${rel}` : '');
    case 'linux': return /Microsoft|WSL/i.test(rel) ? 'Linux (WSL)' : 'Linux';
    default: return platform || osType();
  }
}

const ENV_CACHE = new Map<string, EnvironmentInfo>();

/** Detect the system environment and installed developer tools. Cached per PATH. */
export function detectEnvironment(opts: { pathEnv?: string; platform?: string } = {}): EnvironmentInfo {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? '';
  const platform = opts.platform ?? process.platform;
  const key = `${platform}\u0000${pathEnv}`;
  const cached = ENV_CACHE.get(key);
  if (cached) return cached;
  const rel = platform === process.platform ? release() : '';
  const shell = process.env.SHELL || process.env.ComSpec || process.env.COMSPEC || (platform === 'win32' ? 'powershell/cmd' : '');
  const info: EnvironmentInfo = {
    platform,
    osName: osName(platform, rel),
    arch: process.arch,
    release: rel,
    cpus: cpus().length,
    memoryGb: Math.round((totalmem() / (1024 ** 3)) * 10) / 10,
    shell,
    ci: !!(process.env.CI || process.env.GITHUB_ACTIONS || process.env.GITLAB_CI),
    nodeVersion: process.version,
    pathEntries: pathEnv.split(delimiter).filter(Boolean).length,
    tools: detectTools({ pathEnv, platform }),
  };
  ENV_CACHE.set(key, info);
  return info;
}

/* ------------------------------- rendering ------------------------------- */

const GROUP_LABEL: Record<ToolCategory, string> = {
  runtime: 'Runtimes',
  compiler: 'Compilers',
  build: 'Build tools',
  'package-manager': 'Package managers',
  vcs: 'Version control',
  search: 'Search & navigation',
  viewer: 'File viewers & diff',
  stats: 'Code statistics & benchmarks',
  utility: 'Utilities',
  container: 'Containers',
  linter: 'Linters & formatters',
};

function names(avail: readonly ToolAvailability[]): string {
  return avail.map((t) => t.name).join(', ');
}

/** Natural-language system + toolchain summary. */
export function describeEnvironment(info: EnvironmentInfo = detectEnvironment()): string {
  const available = info.tools.filter((t) => t.available);
  const missing = info.tools.filter((t) => !t.available);
  const lines: string[] = [];
  lines.push(`System: ${info.osName} (${info.platform} ${info.arch}), ${info.cpus} CPU${info.cpus === 1 ? '' : 's'}, ${info.memoryGb} GB RAM, Node ${info.nodeVersion}${info.shell ? `, shell ${info.shell}` : ''}${info.ci ? ', CI environment' : ''}.`);
  const order: ToolCategory[] = ['compiler', 'build', 'runtime', 'package-manager', 'vcs', 'search', 'viewer', 'stats', 'container', 'linter', 'utility'];
  for (const category of order) {
    const list = available.filter((t) => t.category === category);
    if (list.length) lines.push(`${GROUP_LABEL[category]}: ${names(list)}.`);
  }
  const notableAvailable = NOTABLE_TOOLS
    .map((name) => available.find((t) => t.name === name))
    .filter((t): t is ToolAvailability => !!t);
  if (notableAvailable.length) lines.push(`Notable tools: ${names(notableAvailable)}.`);
  const notableMissing = NOTABLE_TOOLS
    .map((name) => missing.find((t) => t.name === name))
    .filter((t): t is ToolAvailability => !!t);
  if (notableMissing.length) lines.push(`Notable tools not on PATH: ${names(notableMissing)}.`);
  if (!available.length) lines.push('No known developer tools were found on PATH.');
  lines.push('Ask `is <tool> installed?` (for example `is bat installed?`) or `which <tool>` for details on one tool.');
  return lines.join('\n');
}

/** Describe one tool: what it is, whether it is installed, and how to get it. */
export function describeTool(
  name: string,
  opts: { pathEnv?: string; platform?: string; includePath?: boolean } = {},
): string {
  const info = detectTool(name, opts);
  const spec = specByName(name);
  if (!spec) {
    if (info.available) return `${name} was found on PATH${info.path ? ` at ${info.path}` : ''} — I don't have a built-in description for it.`;
    return `I don't recognize "${name}" and it is not on PATH.`;
  }
  if (info.available) {
    const where = opts.includePath && info.path ? ` at ${info.path}` : '';
    return `${info.name} is installed${where} — ${info.description}.`;
  }
  const hint = info.install ? ` Install: ${info.install}.` : '';
  return `${info.name} is not on PATH. It is ${info.description}.${hint}`;
}

/**
 * Recognize "is <tool> installed?" / "do I have <tool>?" or a bare tool name.
 * Returns null when the text is not a tool question. An explicitly phrased
 * availability question gets an honest answer even for an unknown name; a
 * loose "which <word>" only matches a known or PATH-found binary.
 */
export function toolQuestion(input: unknown): { name: string } | null {
  const text = String(input ?? '').trim();
  if (!text) return null;
  const explicitPatterns: RegExp[] = [
    /^(?:is|are)\s+(?:the\s+)?(?:tool\s+)?([A-Za-z0-9_+.-]+)\s+(?:installed|available|present|on\s+(?:my\s+)?path)[?.!]*$/i,
    /^(?:do\s+i\s+have|have\s+i\s+got|check\s+(?:if|whether))\s+(?:the\s+)?(?:tool\s+)?([A-Za-z0-9_+.-]+)(?:\s+(?:installed|available|present|on\s+my\s+path))?[?.!]*$/i,
    /^(?:有没有|是否安装(?:了)?|检测|检查|查看)\s*(?:一下)?\s*([A-Za-z0-9_+.-]+)(?:\s*(?:装了吗|安装了吗|在吗|有没有|是否安装|可用吗))?[?.!。！？]*$/u,
    /^([A-Za-z0-9_+.-]+)\s*(?:装了吗|安装了吗|有没有|可用吗|在吗)[?.!。！？]*$/u,
  ];
  const loosePatterns: RegExp[] = [
    /^(?:which|where\s+is|where's|find)\s+(?:the\s+)?(?:tool\s+)?([A-Za-z0-9_+.-]+)(?:\s+(?:installed|available|on\s+my\s+path|present))?[?.!]*$/i,
    /^(?:check)\s+(?:the\s+)?(?:tool\s+)?([A-Za-z0-9_+.-]+)[?.!]*$/i,
  ];
  const stop = /^(?:this|that|it|the|project|package|node|a|an)$/i;
  for (const re of explicitPatterns) {
    const m = re.exec(text);
    if (m && m[1] && !stop.test(m[1])) return { name: m[1].toLowerCase() };
  }
  for (const re of loosePatterns) {
    const m = re.exec(text);
    if (!m || !m[1]) continue;
    const word = m[1].toLowerCase();
    if (stop.test(word)) continue;
    if (specByName(word) || findExecutableOnPath(word)) return { name: word };
  }
  return null;
}

/** A short incidental sentence about installed notable tools, or ''. */
export function passingToolMention(
  context: 'view' | 'search' | 'stats' | 'diff' | 'general' = 'general',
  opts: { pathEnv?: string; platform?: string } = {},
): string {
  const prefByContext: Record<string, string[]> = {
    view: ['bat', 'eza'],
    search: ['rg', 'fd', 'ast-grep'],
    stats: ['tokei', 'scc', 'hyperfine'],
    diff: ['delta'],
    general: ['bat', 'tokei', 'rg'],
  };
  const preferred = prefByContext[context] || prefByContext.general;
  const have: string[] = [];
  for (const name of preferred) {
    if (detectTool(name, opts).available) have.push(name);
  }
  if (!have.length) {
    // Fall back to any installed notable tool so the mention is still true.
    for (const name of NOTABLE_TOOLS) {
      if (have.length >= 2) break;
      if (detectTool(name, opts).available) have.push(name);
    }
  }
  if (!have.length) return '';
  if (context === 'view' && have.includes('bat')) return 'By the way, bat is installed here, so `bat <path>` gives a syntax-highlighted view.';
  if (context === 'stats' && have.includes('tokei')) return 'By the way, tokei is installed here if you want a full per-language line count (`run tokei`).';
  if (context === 'search' && have.includes('rg')) return 'By the way, rg (ripgrep) is installed here for fast searches.';
  if (context === 'diff' && have.includes('delta')) return 'By the way, delta is installed here for syntax-highlighted diffs.';
  return `By the way, ${have.join(' and ')} ${have.length === 1 ? 'is' : 'are'} installed here.`;
}

/* --------------------------- local tokei-style stats --------------------- */

export interface LineStats {
  path: string;
  files: number;
  code: number;
  comments: number;
  blanks: number;
  total: number;
  byLanguage: Array<{ language: string; files: number; code: number; comments: number; blanks: number }>;
  truncated: boolean;
}

const STATS_SKIP = new Set(['.git', '.hg', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', '.thaum', 'coverage', '.next', '.cache']);

function isCommentLine(line: string, profile: ReturnType<typeof detectProfile>): boolean {
  if (!profile) return false;
  const t = line.trim();
  if (!t) return false;
  for (const c of profile.lineComments || []) if (t.startsWith(c)) return true;
  for (const [open, close] of profile.blockComments || []) {
    if (t.startsWith(open) && (close === open || t.endsWith(close) || t.includes(close))) return true;
  }
  return false;
}

/**
 * Deterministic line counter used when the user asks for code stats and tokei
 * is unavailable (or just as a local answer): counts code/comment/blank lines
 * per language profile with a bounded walk.
 */
export function countLinesByLanguage(root: string, opts: Opts = {}): LineStats {
  const base = resolve(root || process.cwd());
  const maxFiles = Number(opts.repoSearchMaxFiles) || 2000;
  const maxBytes = Number(opts.repoSearchMaxBytes) || 32 * 1024 * 1024;
  const maxFileBytes = Number(opts.repoSearchMaxFileBytes) || 512 * 1024;
  const stats: LineStats = { path: base, files: 0, code: 0, comments: 0, blanks: 0, total: 0, byLanguage: [], truncated: false };
  const byLang = new Map<string, { language: string; files: number; code: number; comments: number; blanks: number }>();
  let bytes = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }];
  const maxDepth = Number(opts.repoSearchMaxDepth) || 16;
  outer: while (queue.length) {
    const { dir, depth } = queue.shift()!;
    if (depth > maxDepth) continue;
    let entries;
    try {
      entries = readdirEntries(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (stats.files >= maxFiles || bytes >= maxBytes) { stats.truncated = true; break outer; }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (STATS_SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
        queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(base, full).replace(/\\/g, '/');
      const profile = detectProfile(rel, '', opts);
      if (!profile) continue;
      const langName = languageInfoForPath(rel, opts)?.name || profile.id;
      let size = 0;
      try { size = statSync(full).size; } catch { continue; }
      if (size > maxFileBytes) continue;
      bytes += size;
      let text: string;
      try { text = readFileSync(full, 'utf8'); } catch { continue; }
      if (text.includes('\u0000')) continue; // binary
      const lines = text.split(/\r?\n/);
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      let code = 0; let comments = 0; let blanks = 0;
      for (const line of lines) {
        if (!line.trim()) blanks += 1;
        else if (isCommentLine(line, profile)) comments += 1;
        else code += 1;
      }
      const row = byLang.get(langName) || { language: langName, files: 0, code: 0, comments: 0, blanks: 0 };
      row.files += 1; row.code += code; row.comments += comments; row.blanks += blanks;
      byLang.set(langName, row);
      stats.files += 1; stats.code += code; stats.comments += comments; stats.blanks += blanks;
      stats.total += lines.length;
    }
  }
  stats.byLanguage = [...byLang.values()].sort((a, b) => b.code - a.code || a.language.localeCompare(b.language));
  return stats;
}

/** Format a LineStats result in the spirit of tokei's table. */
export function describeLineStats(stats: LineStats, opts: { pathEnv?: string; platform?: string } = {}): string {
  if (!stats.files) return `No recognized source files found under ${stats.path}.`;
  const lines: string[] = [];
  const width = Math.max(8, ...stats.byLanguage.map((r) => r.language.length));
  lines.push(`${'Language'.padEnd(width)}  Files    Code  Comments  Blanks`);
  for (const row of stats.byLanguage) {
    lines.push(`${row.language.padEnd(width)}  ${String(row.files).padStart(5)}  ${String(row.code).padStart(6)}  ${String(row.comments).padStart(8)}  ${String(row.blanks).padStart(6)}`);
  }
  lines.push(`${'Total'.padEnd(width)}  ${String(stats.files).padStart(5)}  ${String(stats.code).padStart(6)}  ${String(stats.comments).padStart(8)}  ${String(stats.blanks).padStart(6)}`);
  if (stats.truncated) lines.push('(walk hit its file/byte budget; counts are partial)');
  const mention = passingToolMention('stats', opts);
  if (mention) lines.push(mention);
  return lines.join('\n');
}
