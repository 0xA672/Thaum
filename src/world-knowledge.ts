// World knowledge for common development tasks, kept as data.
//
// The engine cannot know every project's release process, but it does know the
// public conventions of the ecosystems it edits: how npm, crates.io, PyPI,
// Go modules, RubyGems, Maven, NuGet and container registries publish, what
// authentication each one needs, and where credentials live. When publishing
// is requested the answer spells out the prerequisites and the login/token
// requirement — the engine never reads a token and never claims to have
// authenticated. Authentication failures found in tool output are surfaced to
// the user in plain language.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripHarnessRef } from './normalize.js';

export type Ecosystem = 'npm' | 'crates' | 'pypi' | 'go' | 'rubygems' | 'maven' | 'nuget' | 'docker';

export interface PublishTarget {
  ecosystem: Ecosystem;
  label: string;
  name: string | null;
  version: string | null;
  manifest: string;
  private?: boolean;
  authEnv: string[];
  authConfig: string;
  loginCommands: string[];
  dryRun: string;
  publish: string;
  notes: string[];
}

const HOME = (): string => homedir();
function expandHome(path: string): string {
  return path.startsWith('~/') || path === '~' ? join(HOME(), path.slice(2)) : path;
}

function safeRead(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function readJson(file: string): Record<string, any> | null {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/** First quoted/plain value of `key` inside a TOML `[section]` block. */
function tomlSectionValue(raw: string, section: string, key: string): string | null {
  const lines = raw.split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      inSection = trimmed === `[${section}]` || trimmed.startsWith(`[${section}.`);
      continue;
    }
    if (!inSection) continue;
    const m = new RegExp(`^${key}\\s*=\\s*(.+)$`).exec(trimmed);
    if (!m) continue;
    const v = m[1]!.replace(/\s+#.*$/, '').trim();
    const q = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(v);
    return q ? (q[1] ?? q[2] ?? null) : v;
  }
  return null;
}

function npmTarget(root: string, fallback = false): PublishTarget | null {
  const file = join(root, 'package.json');
  if (!existsSync(file) && !fallback) return null;
  const pkg = existsSync(file) ? readJson(file) : null;
  const name = typeof pkg?.name === 'string' ? pkg.name : null;
  const version = typeof pkg?.version === 'string' ? pkg.version : null;
  const priv = pkg?.private === true;
  const scoped = !!name && name.startsWith('@');
  const notes: string[] = [];
  if (priv) notes.push('package.json has "private": true, so npm will refuse to publish — remove it (or use `npm pack`) first.');
  if (!pkg) notes.push('No readable package.json found at the project root; add one with name, version, license and files before publishing.');
  if (!name) notes.push('package.json needs a "name" (and "version") before it can be published.');
  if (scoped) notes.push('Scoped packages default to private; use `--access public` for a public first publish.');
  if (pkg && !pkg.files && !pkg.main && !pkg.exports) notes.push('Declare "files" (or "main"/"exports") so the tarball contains what users need.');
  return {
    ecosystem: 'npm',
    label: 'npm',
    name,
    version,
    manifest: 'package.json',
    private: priv,
    authEnv: ['NPM_TOKEN', 'NODE_AUTH_TOKEN'],
    authConfig: '~/.npmrc',
    loginCommands: ['npm login', 'npm adduser'],
    dryRun: 'npm publish --dry-run',
    publish: scoped ? 'npm publish --access public' : 'npm publish',
    notes,
  };
}

function cratesTarget(root: string, fallback = false): PublishTarget | null {
  const file = join(root, 'Cargo.toml');
  if (!existsSync(file) && !fallback) return null;
  const raw = existsSync(file) ? safeRead(file) : '';
  const name = tomlSectionValue(raw, 'package', 'name');
  const version = tomlSectionValue(raw, 'package', 'version');
  const notes: string[] = [];
  if (!raw) notes.push('No Cargo.toml found at the project root; create one with [package] name, version, edition, license and description.');
  else {
    if (!tomlSectionValue(raw, 'package', 'license') && !tomlSectionValue(raw, 'package', 'license-file')) notes.push('Cargo.toml is missing `license` (or `license-file`) — crates.io requires it.');
    if (!tomlSectionValue(raw, 'package', 'description')) notes.push('Cargo.toml is missing `description` — crates.io requires it.');
    if (!tomlSectionValue(raw, 'package', 'repository')) notes.push('Add `repository` (and often `readme`) for a complete crates.io listing.');
    if (tomlSectionValue(raw, 'package', 'publish') === 'false') notes.push('`publish = false` is set; remove it to allow publishing.');
  }
  return {
    ecosystem: 'crates',
    label: 'crates.io (Cargo)',
    name,
    version,
    manifest: 'Cargo.toml',
    authEnv: ['CARGO_REGISTRY_TOKEN'],
    authConfig: '~/.cargo/credentials.toml',
    loginCommands: ['cargo login <API token from https://crates.io/settings/tokens>'],
    dryRun: 'cargo publish --dry-run',
    publish: 'cargo publish',
    notes,
  };
}

function pypiTarget(root: string, fallback = false): PublishTarget | null {
  const pyproject = join(root, 'pyproject.toml');
  const setup = join(root, 'setup.py');
  if (!existsSync(pyproject) && !existsSync(setup) && !fallback) return null;
  const raw = existsSync(pyproject) ? safeRead(pyproject) : '';
  const name = raw ? tomlSectionValue(raw, 'project', 'name') ?? tomlSectionValue(raw, 'tool.poetry', 'name') : null;
  const version = raw ? tomlSectionValue(raw, 'project', 'version') ?? tomlSectionValue(raw, 'tool.poetry', 'version') : null;
  const notes: string[] = [];
  if (!raw && existsSync(setup)) notes.push('Build metadata comes from setup.py; prefer PEP 621 [project] in pyproject.toml.');
  if (!existsSync(pyproject) && !existsSync(setup)) notes.push('No pyproject.toml or setup.py found; add packaging metadata before building.');
  if (raw && !/readme/i.test(raw)) notes.push('Add a `readme` field so PyPI shows a description.');
  return {
    ecosystem: 'pypi',
    label: 'PyPI',
    name,
    version,
    manifest: existsSync(pyproject) ? 'pyproject.toml' : 'setup.py',
    authEnv: ['TWINE_PASSWORD', 'PYPI_API_TOKEN', 'UV_PUBLISH_TOKEN'],
    authConfig: '~/.pypirc',
    loginCommands: [
      'twine upload with TWINE_USERNAME=__token__ and TWINE_PASSWORD=<API token>',
      'or `uv publish` with UV_PUBLISH_TOKEN / keyring credentials',
    ],
    dryRun: 'python -m build && twine check dist/*',
    publish: 'twine upload dist/*',
    notes,
  };
}

function goTarget(root: string, fallback = false): PublishTarget | null {
  const file = join(root, 'go.mod');
  if (!existsSync(file) && !fallback) return null;
  const raw = existsSync(file) ? safeRead(file) : '';
  const module = /^module\s+(\S+)/m.exec(raw)?.[1] ?? null;
  return {
    ecosystem: 'go',
    label: 'Go module (tagged release)',
    name: module,
    version: null,
    manifest: 'go.mod',
    authEnv: ['GOPRIVATE', 'GITHUB_TOKEN'],
    authConfig: '~/.gitconfig / SSH keys',
    loginCommands: ['git authentication (SSH key or HTTPS personal access token)'],
    dryRun: 'go test ./... && go vet ./...',
    publish: 'git tag vX.Y.Z && git push origin vX.Y.Z',
    notes: [
      'Go modules have no central publish step: pushing a semver tag (v1.2.3, or v2.0.0 with a /v2 module path) is the release.',
      'For private modules set GOPRIVATE and use SSH or a token for git.',
    ],
  };
}

function rubygemsTarget(root: string, fallback = false): PublishTarget | null {
  const file = existsSync(join(root, 'Gemfile')) ? join(root, 'Gemfile') : null;
  let gemspec = '';
  try {
    gemspec = readdirSync(root).find((f) => f.endsWith('.gemspec')) || '';
  } catch { /* ignore */ }
  if (!file && !gemspec && !fallback) return null;
  const raw = gemspec ? safeRead(join(root, gemspec)) : '';
  const name = /\.name\s*=\s*["']([^"']+)["']/.exec(raw)?.[1] ?? null;
  const version = /\.version\s*=\s*["']([^"']+)["']/.exec(raw)?.[1] ?? null;
  return {
    ecosystem: 'rubygems',
    label: 'RubyGems',
    name,
    version,
    manifest: gemspec || 'Gemfile',
    authEnv: ['GEM_HOST_API_KEY', 'RUBYGEMS_API_KEY'],
    authConfig: '~/.gem/credentials',
    loginCommands: ['gem signin'],
    dryRun: 'gem build *.gemspec',
    publish: 'gem push <name>-<version>.gem',
    notes: gemspec ? [] : ['No .gemspec file found; generate one with `bundle gem` before publishing.'],
  };
}

function mavenTarget(root: string, fallback = false): PublishTarget | null {
  const pom = join(root, 'pom.xml');
  const au = join(root, 'build.gradle');
  const auk = join(root, 'build.gradle.kts');
  if (!existsSync(pom) && !existsSync(au) && !existsSync(auk) && !fallback) return null;
  const file = existsSync(pom) ? 'pom.xml' : existsSync(au) ? 'build.gradle' : 'build.gradle.kts';
  const raw = safeRead(join(root, file));
  const artifact = /<artifactId>([^<]+)</.exec(raw)?.[1] ?? null;
  const version = /<version>([^<]+)</.exec(raw)?.[1] ?? null;
  return {
    ecosystem: 'maven',
    label: 'Maven Central / Gradle publishing',
    name: artifact,
    version,
    manifest: file,
    authEnv: ['MAVEN_CENTRAL_TOKEN', 'OSSRH_USERNAME', 'OSSRH_PASSWORD'],
    authConfig: '~/.m2/settings.xml',
    loginCommands: ['configure <server> credentials in ~/.m2/settings.xml (or Gradle publishing repositories)'],
    dryRun: existsSync(pom) ? 'mvn verify' : './gradlew build',
    publish: existsSync(pom) ? 'mvn deploy' : './gradlew publish',
    notes: ['Maven Central requires GPG signing and a staging repository; credentials never belong in the POM.'],
  };
}

function nugetTarget(root: string, fallback = false): PublishTarget | null {
  let project = '';
  try {
    project = readdirSync(root).find((f) => f.endsWith('.csproj') || f.endsWith('.fsproj')) || '';
  } catch { /* ignore */ }
  if (!project && !fallback) return null;
  const raw = project ? safeRead(join(root, project)) : '';
  const id = /<PackageId>([^<]+)</.exec(raw)?.[1] ?? (/<AssemblyName>([^<]+)</.exec(raw)?.[1] ?? null);
  const version = /<Version>([^<]+)</.exec(raw)?.[1] ?? null;
  return {
    ecosystem: 'nuget',
    label: 'NuGet',
    name: id,
    version,
    manifest: project || '*.csproj',
    authEnv: ['NUGET_API_KEY', 'NUGET_TOKEN'],
    authConfig: '~/.nuget/NuGet/NuGet.Config',
    loginCommands: ['dotnet nuget add source ... --username ... --password ... (or set NUGET_API_KEY)'],
    dryRun: 'dotnet pack -c Release',
    publish: 'dotnet nuget push bin/Release/*.nupkg --api-key <key> --source https://api.nuget.org/v3/index.json',
    notes: [],
  };
}

function dockerTarget(root: string, fallback = false): PublishTarget | null {
  const file = join(root, 'Dockerfile');
  if (!existsSync(file) && !fallback) return null;
  return {
    ecosystem: 'docker',
    label: 'Container registry (Docker/OCI)',
    name: null,
    version: null,
    manifest: 'Dockerfile',
    authEnv: ['DOCKER_PASSWORD', 'GHCR_TOKEN', 'CR_PAT'],
    authConfig: '~/.docker/config.json',
    loginCommands: ['docker login', 'or `docker login ghcr.io` for GitHub Container Registry'],
    dryRun: 'docker build -t <name>:<tag> .',
    publish: 'docker tag <name>:<tag> <registry>/<name>:<tag> && docker push <registry>/<name>:<tag>',
    notes: ['Tag the image with the registry and a semver tag before pushing.'],
  };
}

const TARGETS: Record<Ecosystem, (root: string, fallback?: boolean) => PublishTarget | null> = {
  npm: npmTarget,
  crates: cratesTarget,
  pypi: pypiTarget,
  go: goTarget,
  rubygems: rubygemsTarget,
  maven: mavenTarget,
  nuget: nugetTarget,
  docker: dockerTarget,
};

export const ECOSYSTEMS: readonly Ecosystem[] = ['npm', 'crates', 'pypi', 'go', 'rubygems', 'maven', 'nuget', 'docker'];

/** Detect every publishable ecosystem present at `root`. */
export function detectPublishTargets(root: string): PublishTarget[] {
  const base = resolve(root || process.cwd());
  const out: PublishTarget[] = [];
  for (const ecosystem of ECOSYSTEMS) {
    const target = TARGETS[ecosystem](base, false);
    if (target) out.push(target);
  }
  return out;
}

/** Which ecosystem a message names, if any. */
export function mentionedEcosystem(text: unknown): Ecosystem | null {
  const s = stripHarnessRef(String(text ?? ''));
  if (/\bnpm\b|\bnode\b|package\.json|npmjs/i.test(s)) return 'npm';
  if (/\bcrates?(?:\.io)?\b|\bcargo\b|rust/i.test(s)) return 'crates';
  if (/\bpypi\b|\bpython\b|twine|pip\b/i.test(s)) return 'pypi';
  if (/\brubygems?\b|\bgem\b|\bruby\b/i.test(s)) return 'rubygems';
  if (/\bmaven\b|\bgradle\b|\bjava\b/i.test(s)) return 'maven';
  if (/\bnuget\b|\.net|dotnet/i.test(s)) return 'nuget';
  if (/\bdocker\b|\bcontainer\b|\bregistry\b|\bghcr\b/i.test(s)) return 'docker';
  if (/\bgo\s+module\b|\bgolang\b|\bgo\.mod\b/i.test(s)) return 'go';
  return null;
}

function envStatus(names: readonly string[]): string {
  return names.map((n) => `${n}: ${process.env[n] ? 'set (value hidden)' : 'not set'}`).join(', ');
}

function configStatus(path: string): string {
  try {
    return `${path}: ${existsSync(expandHome(path)) ? 'present' : 'absent'}`;
  } catch {
    return `${path}: unknown`;
  }
}

/** How to authenticate for a target, without reading any secret. */
export function describeTargetAuth(target: PublishTarget): string {
  return [
    `Authentication is required to publish to ${target.label}.`,
    `- Login: ${target.loginCommands.join(' · ')}`,
    `- CI token environment variables: ${envStatus(target.authEnv)}`,
    `- Credential store: ${configStatus(target.authConfig)}`,
    '- Never paste a token into the chat; I do not read token values or credential files.',
  ].join('\n');
}

/** Full publishing guide for one target. */
export function describePublishTarget(target: PublishTarget): string {
  const title = target.name
    ? `Publish ${target.name}${target.version ? `@${target.version}` : ''} to ${target.label}`
    : `Publish to ${target.label}`;
  const lines: string[] = [];
  lines.push(title);
  lines.push(`Manifest: ${target.manifest}`);
  if (target.private) lines.push('Note: this package is marked private and cannot be published as-is.');
  if (target.notes.length) {
    lines.push('', 'Before you publish:');
    for (const note of target.notes) lines.push(`- ${note}`);
  }
  lines.push('', 'Commands:');
  lines.push(`- Check / dry run: ${target.dryRun}`);
  lines.push(`- Publish: ${target.publish}`);
  lines.push('', describeTargetAuth(target));
  lines.push('', 'I will not run the publish (it needs network access and your credentials) — run it in your own terminal, or ask me to prepare files (version bump, README, LICENSE, manifest fields) first. If it fails with a network error, ask `network help` for DNS/proxy/TLS checks.');
  return lines.join('\n');
}

/** Answer a publish request/question for the project at `root` (null = no project known). */
export function describePublishing(root: string | null, text?: unknown): string {
  const base = root ? resolve(root) : '';
  const asked = mentionedEcosystem(text);
  const detected = base ? detectPublishTargets(base) : [];
  if (asked) {
    const match = detected.find((t) => t.ecosystem === asked) || TARGETS[asked](base || '.', true)!;
    if (match) return describePublishTarget(match);
  }
  if (!detected.length) {
    return [
      'I could not find a publishable package at the project root.',
      'Looked for package.json (npm), Cargo.toml (crates.io), pyproject.toml/setup.py (PyPI), go.mod (Go modules), *.gemspec (RubyGems), pom.xml/build.gradle (Maven), *.csproj (NuGet) and Dockerfile (container registry).',
      'Tell me the ecosystem (for example `publish to npm`) or add the manifest first — I can also draft a README, LICENSE or manifest for you.',
    ].join('\n');
  }
  return detected.map(describePublishTarget).join('\n\n');
}

/** Generic authentication guidance, tailored to detected ecosystems. */
export function describeAuthentication(root: string | null): string {
  const detected = root ? detectPublishTargets(resolve(root)) : [];
  const lines: string[] = [
    'Authentication: I never handle your secrets. Set credentials in your own shell/CI or log in with the ecosystem CLI; I can only report whether the usual environment variables are present.',
  ];
  if (detected.length) {
    for (const target of detected) {
      lines.push('', `For ${target.label}:`);
      lines.push(`- Login: ${target.loginCommands.join(' · ')}`);
      lines.push(`- Environment variables: ${envStatus(target.authEnv)} (${target.authEnv.join(' / ')})`);
      lines.push(`- Credential store: ${configStatus(target.authConfig)}`);
    }
  } else {
    lines.push('- npm: `npm login` or NPM_TOKEN / NODE_AUTH_TOKEN (~/.npmrc).');
    lines.push('- crates.io: `cargo login <token>` or CARGO_REGISTRY_TOKEN (~/.cargo/credentials.toml).');
    lines.push('- PyPI: TWINE_USERNAME=__token__ + TWINE_PASSWORD (~/.pypirc).');
    lines.push('- git push: SSH key or HTTPS personal access token.');
  }
  lines.push('', 'If a command reports 401/403, "authentication required", "not logged in" or an invalid token, run the login step again or refresh the token in your environment — then retry.');
  return lines.join('\n');
}

/* --------------------------- intent recognition --------------------------- */

/** Does this message ask to publish/release a package or crate? */
export function isPublishRequest(text: unknown): boolean {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (/\b(?:publish|release|ship|deploy)\b/i.test(s) && /\b(?:package|library|crate|module|gem|wheel|nuget|image|registry|npm|crates(?:\.io)?|pypi|rubygems|maven|nuget|docker)\b/i.test(s)) return true;
  if (/^(?:how\s+(?:do|can|should)\s+i\s+)?publish\b/i.test(s)) return true;
  if (/^(?:npm|cargo|yarn|pnpm)\s+publish\b/i.test(s)) return true;
  if (/\b(?:publish|release)\s+(?:this|the|my|our)\s+(?:package|library|crate|app|tool|project)\b/i.test(s)) return true;
  if (/(?:发布|推送|上传)(?:这个|该|我的)?(?:包|库|crate|模块|gem|镜像|library|package)/iu.test(s)) return true;
  if (/^(?:怎么|如何|怎样)(?:发布|发布到|发布包)/u.test(s)) return true;
  return false;
}

/** Does this message ask about authentication / login / tokens? */
export function isAuthQuestion(text: unknown): boolean {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (/^(?:how\s+(?:do|can|should)\s+i\s+)?(?:authenticate|login|log\s+in|sign\s+in)\b/i.test(s)) return true;
  if (/\b(?:authentication|credentials?|api\s*key|access\s*token|npm\s+login|cargo\s+login|docker\s+login|gh\s+auth|twine\s+upload)\b/i.test(s) && /\b(?:how|what|where|need|require|set\s+up|configure|use|publish|login|token)\b/i.test(s)) return true;
  if (/^(?:认证|登录|鉴权|token|令牌|凭据|密钥)(?:怎么|如何|配置|设置|需要|用)?/u.test(s)) return true;
  if (/(?:怎么|如何)(?:登录|认证|配置\s*token|配置令牌|配置密钥)/u.test(s)) return true;
  return false;
}

/** Does this message ask about release/versioning/tagging? */
export function isReleaseQuestion(text: unknown): boolean {
  const s = String(text ?? '').trim();
  if (!s) return false;
  // A todo/plan item or an imperative command is not a release question even
  // when it mentions "changelog" or "version".
  if (/^(?:todo|todos|plan|tasks?|run|execute|replace|create|delete|read|grep|list|write|edit)\b/i.test(s)) return false;
  if (/^(?:how\s+(?:do|can|should)\s+i\s+)?(?:release|tag|version)\b/i.test(s)) return true;
  if (/\bhow\s+(?:do|can|should)\s+i\s+(?:cut|make|create|do|write)\s+(?:a\s+)?(?:release|version|tag|changelog)\b/i.test(s)) return true;
  if (/\b(?:semantic\s+versioning|semver|release\s+process|release\s+checklist)\b/i.test(s)) return true;
  return /(?:怎么|如何)(?:发布版本|发版|打标签|管理版本|写\s*changelog)/u.test(s);
}

/** Is a command one that needs user credentials (publish / push / login)? */
export function authRequiringCommand(command: unknown): { ecosystem: Ecosystem; action: string } | null {
  const cmd = String(command ?? '').trim();
  if (!cmd) return null;
  const patterns: Array<[Ecosystem, RegExp, string]> = [
    ['npm', /\b(?:npm|pnpm|yarn)\s+publish\b/i, 'publishing to npm'],
    ['npm', /\bnpm\s+(?:login|adduser|token)\b/i, 'npm login'],
    ['crates', /\bcargo\s+(?:login|publish|yank|owner)\b/i, 'publishing to crates.io'],
    ['pypi', /\btwine\s+upload\b|\buv\s+publish\b|\bpython\s+-m\s+twine\b/i, 'uploading to PyPI'],
    ['rubygems', /\bgem\s+(?:push|signin)\b/i, 'pushing to RubyGems'],
    ['maven', /\bmvn\s+deploy\b|\bgradlew?\s+publish\b/i, 'deploying Maven artifacts'],
    ['nuget', /\bdotnet\s+nuget\s+push\b/i, 'pushing a NuGet package'],
    ['docker', /\bdocker\s+(?:login|push)\b/i, 'docker registry push'],
    ['go', /\bgit\s+push\b/i, 'git push'],
  ];
  for (const [ecosystem, re, action] of patterns) {
    if (re.test(cmd)) return { ecosystem, action };
  }
  return null;
}

export const AUTH_ISSUE_PATTERNS: RegExp[] = [
  /\b401\s+Unauthorized\b/i,
  /\bE401\b|\bENEEDAUTH\b/i,
  /\bauthentication\s+(?:required|failed|error)\b/i,
  /\b(?:not|must\s+be)\s+(?:logged\s+in|authenticated)\b/i,
  /\b(?:login|sign[- ]?in)\s+required\b/i,
  /\bplease\s+(?:log\s?in|authenticate)\b/i,
  /\binvalid\s+(?:token|credentials|api\s*key)\b/i,
  /\b(?:token|credentials?)\s+(?:is\s+)?(?:invalid|expired|missing|rejected)\b/i,
  /\bbad\s+credentials\b/i,
  /\bpermission\s+denied\s+\(publickey\)/i,
  /\bcould\s+not\s+read\s+Username\b/i,
  /\bfatal:\s+Authentication\s+failed\b/i,
  /\bYou\s+must\s+be\s+logged\s+in\s+to\s+publish\b/i,
  /\b(?:authorization|access)\s+(?:failed|denied)\b/i,
  /\b403\s+Forbidden\b/i,
  /(?:认证失败|未登录|需要登录|请先登录|令牌无效|凭据无效|权限不足|鉴权失败)/u,
];

/**
 * Find a clear authentication failure in tool output. Returns a short snippet
 * naming what was said, or null. Kept strict so ordinary prose or grep results
 * that merely mention "authentication" do not trigger it.
 */
export function detectAuthIssue(content: unknown): string | null {
  const text = String(content ?? '');
  if (!text) return null;
  for (const re of AUTH_ISSUE_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      const start = Math.max(0, (m.index ?? 0) - 30);
      const end = Math.min(text.length, (m.index ?? 0) + m[0].length + 60);
      return text.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 140);
    }
  }
  return null;
}

/** Release / versioning / changelog guidance from public conventions. */
export function describeRelease(root: string | null): string {
  const targets = root ? detectPublishTargets(resolve(root)) : [];
  const lines: string[] = [
    'A normal release is: decide the version → update the manifest → update the changelog → run tests → tag → push → publish.',
    '- Semantic versioning: MAJOR for breaking changes, MINOR for features, PATCH for fixes (0.y.z is an unstable API).',
    '- Changelog: keep a `## [version] - date` section (Keep a Changelog style: Added / Changed / Fixed / Removed).',
    '- Tag: annotated tag `git tag -a vX.Y.Z -m "vX.Y.Z"` then `git push origin vX.Y.Z`.',
    '- Manifests to bump: package.json / Cargo.toml / pyproject.toml / *.csproj (keep lockfiles in sync).',
  ];
  if (targets.length) {
    lines.push('', `Detected release target${targets.length === 1 ? '' : 's'}:`);
    for (const target of targets) {
      lines.push(`- ${target.label}: bump ${target.manifest}${target.version ? ` (currently ${target.version})` : ''}, tag vX.Y.Z, then run \`${target.publish}\` (authentication required — see \`how do I authenticate?\`).`);
    }
  } else {
    lines.push('No package manifest was found at the root; tag and publish depends on where this project ships.');
  }
  lines.push('', 'I can prepare the version bump, changelog entry and README changes for you — publishing itself needs your credentials.');
  return lines.join('\n');
}

/* ----------------------------- network knowledge --------------------------- */

export type NetworkIssueKind =
  | 'dns' | 'connection-refused' | 'timeout' | 'reset' | 'tls'
  | 'proxy' | 'unreachable' | 'http-5xx' | 'offline' | 'unknown';

export interface NetworkIssue {
  kind: NetworkIssueKind;
  /** Short excerpt around the matched error, for quoting back. */
  excerpt: string;
}

interface NetworkRule {
  kind: NetworkIssueKind;
  re: RegExp;
}

// Ordered from most specific to most generic; patterns are strict enough that
// ordinary command output (test results, build logs) does not trigger them.
const NETWORK_RULES: NetworkRule[] = [
  { kind: 'dns', re: /\b(?:ENOTFOUND|EAI_AGAIN|getaddrinfo|nodename nor servname provided|could not resolve host|temporary failure in name resolution|name or service not known|dns lookup failed|server misbehaving)\b/i },
  { kind: 'dns', re: /(?:无法解析(?:主机|域名)?|域名解析失败)/u },
  { kind: 'tls', re: /\b(?:SSL certificate problem|self[- ]signed certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|certificate verify failed|TLS handshake|SSL routines|ERR_TLS_CERT|certificate is not yet valid|unable to get local issuer certificate)\b/i },
  { kind: 'tls', re: /(?:证书(?:错误|过期|无效|校验失败)|SSL\s*(?:错误|握手失败))/u },
  { kind: 'proxy', re: /\b(?:proxy\s+error|407\s+Proxy Authentication Required|tunneling socket could not be established|bad proxy|proxy connection (?:failed|refused|reset)|ETIMEDOUT.*proxy)\b/i },
  { kind: 'proxy', re: /(?:代理(?:错误|连接失败|认证失败)|代理服务器)/u },
  { kind: 'unreachable', re: /\b(?:ENETUNREACH|EHOSTUNREACH|network is unreachable|no route to host)\b/i },
  { kind: 'offline', re: /\b(?:ERR_INTERNET_DISCONNECTED|you are offline|offline mode|no internet(?: connection)?|network unavailable|internet connection (?:is )?(?:down|unavailable))\b/i },
  { kind: 'offline', re: /(?:当前离线|网络不可用|没有网络|无网络连接)/u },
  { kind: 'connection-refused', re: /\b(?:ECONNREFUSED|connection refused)\b/i },
  { kind: 'connection-refused', re: /连接被拒绝/u },
  { kind: 'timeout', re: /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_CONNECTION_TIMEOUT|request timed out|connection timed out|connect timeout|timed out after|socket timeout)\b/i },
  { kind: 'timeout', re: /(?:连接超时|请求超时|响应超时|网络超时)/u },
  { kind: 'reset', re: /\b(?:ECONNRESET|EPIPE|socket hang up|connection reset by peer|broken pipe|server closed the connection)\b/i },
  { kind: 'reset', re: /连接被重置/u },
  { kind: 'http-5xx', re: /(?:\b50[234]\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout)\b|\b(?:status(?:\s+code)?|HTTP\/[0-9.]+|error:?)\s*50[234]\b)/i },
  { kind: 'unknown', re: /\b(?:network error|npm ERR! network|network request to [^\n]* failed|failed to fetch|fetch failed|net::ERR_[A-Z_]+|ENETDOWN|EPROTO)\b/i },
  { kind: 'unknown', re: /(?:网络错误|网络异常|网络连接失败|无法连接(?:到)?(?:服务器|主机)?|连接失败)/u },
];

/**
 * Classify a network failure in command output or pasted text. Returns the
 * kind and a short excerpt, or null when nothing network-ish is present.
 */
export function classifyNetworkIssue(content: unknown): NetworkIssue | null {
  const text = String(content ?? '');
  if (!text) return null;
  for (const { kind, re } of NETWORK_RULES) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (!m) continue;
    const start = Math.max(0, (m.index ?? 0) - 30);
    const end = Math.min(text.length, (m.index ?? 0) + m[0].length + 60);
    const excerpt = text.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 140);
    return { kind, excerpt };
  }
  return null;
}

/** One-line actionable hint for a network failure kind. */
export function networkIssueHint(kind: NetworkIssueKind): string {
  const map: Record<NetworkIssueKind, string> = {
    dns: 'DNS resolution failed — check the hostname and VPN/DNS settings.',
    'connection-refused': 'Connection refused — check the host/port and proxy settings.',
    timeout: 'Request timed out — check firewall/VPN/proxy and retry.',
    reset: 'Connection reset — a proxy/firewall closed it; retry.',
    tls: 'TLS certificate problem — check the system clock and corporate CA trust (NODE_EXTRA_CA_CERTS).',
    proxy: 'Proxy problem — check HTTP_PROXY / HTTPS_PROXY / NO_PROXY.',
    unreachable: 'Host/network unreachable — check VPN or offline state.',
    'http-5xx': 'Registry returned 5xx — service outage or rate limit; retry later.',
    offline: 'Machine appears offline — reconnect network/VPN.',
    unknown: 'Network request failed — retry and check DNS/proxy/VPN/TLS.',
  };
  return map[kind] || map.unknown;
}

/** Convenience wrapper matching detectAuthIssue: excerpt string or null. */
export function detectNetworkIssue(content: unknown): string | null {
  return classifyNetworkIssue(content)?.excerpt ?? null;
}

const NETWORK_ADVICE: Record<NetworkIssueKind, { title: string; steps: string[] }> = {
  dns: {
    title: 'DNS / name resolution failed',
    steps: [
      'Check the hostname or registry URL for typos (e.g. registry.npmjs.org, index.crates.io, pypi.org).',
      'Verify DNS and VPN: `nslookup registry.npmjs.org` (or `ping`); if a VPN/corporate DNS is required, connect it or point DNS at a working resolver.',
      'If you use a proxy, set HTTP_PROXY / HTTPS_PROXY / NO_PROXY so DNS/proxy lookups go through it.',
      'Try another network or resolver (e.g. 1.1.1.1) to tell a host issue from a local DNS issue.',
    ],
  },
  'connection-refused': {
    title: 'Connection refused',
    steps: [
      'Nothing is listening on that host/port: the service is down, the port is wrong, or a local proxy/DNS entry points at the wrong place.',
      'Check the URL/port (including any proxy configured in env vars or your registry config).',
      'If a local proxy is required, start it; if a proxy is stale, unset HTTP_PROXY/HTTPS_PROXY.',
    ],
  },
  timeout: {
    title: 'Connection or request timed out',
    steps: [
      'Usually a firewall, VPN, slow/unreachable registry, or a proxy that drops traffic.',
      'Retry once; then check whether a proxy is required or misconfigured (HTTP_PROXY / HTTPS_PROXY / NO_PROXY).',
      'Confirm the registry is reachable: `curl -I https://registry.npmjs.org` (or the crates.io / PyPI host).',
      'Use a cache/offline flow if available (e.g. `npm install --prefer-offline`) while the network is fixed.',
    ],
  },
  reset: {
    title: 'Connection reset / broken pipe',
    steps: [
      'A proxy, firewall or the remote service closed the connection mid-transfer.',
      'Retry with backoff; large uploads may need a longer timeout or a wired/stable network.',
      'Check corporate TLS-inspecting proxies and any VPN that drops long connections.',
    ],
  },
  tls: {
    title: 'TLS / certificate verification failed',
    steps: [
      'Check the system clock first (an incorrect date makes valid certificates look expired).',
      'Corporate TLS interception needs the company CA trusted by the tool — e.g. `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` for Node/npm, or the system trust store.',
      'Avoid disabling TLS verification (`strict-ssl=false`, `--insecure`) in production; fix the trust chain instead.',
    ],
  },
  proxy: {
    title: 'Proxy configuration problem',
    steps: [
      'HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY disagree or the proxy is unreachable/requires auth.',
      'NO_PROXY should list internal registries/hosts that must bypass the proxy.',
      'Proxy credentials belong in your environment or credential store — never paste them into chat.',
    ],
  },
  unreachable: {
    title: 'Network or host unreachable',
    steps: [
      'You are offline, a VPN is required, or a route/firewall blocks that destination.',
      'Check connectivity (`ping`/`curl`) and VPN state; confirm the host is reachable from this machine.',
    ],
  },
  'http-5xx': {
    title: 'Registry or service error (5xx)',
    steps: [
      'The remote service is failing or rate-limiting (502 Bad Gateway / 503 Service Unavailable / 504 Gateway Timeout).',
      'Wait and retry; check the registry status page; a proxy in front of the registry can also produce 5xx.',
    ],
  },
  offline: {
    title: 'Machine appears offline',
    steps: [
      'Reconnect the network/VPN and retry; if you must work offline use cached dependencies (offline flags / local mirrors).',
      'Confirm with a simple reachability check such as `curl -I https://registry.npmjs.org`.',
    ],
  },
  unknown: {
    title: 'Network request failed',
    steps: [
      'Retry once to rule out a transient failure.',
      'Check DNS, proxy environment variables (HTTP_PROXY / HTTPS_PROXY / NO_PROXY), VPN/firewall and TLS certificates.',
      'Verify the registry/service status and paste the full error if it persists.',
    ],
  },
};

function proxyEnvStatus(): string {
  const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
  return names.map((n) => `${n}: ${process.env[n] ? 'set (value hidden)' : 'not set'}`).join(', ');
}

function registryEnvStatus(): string {
  const names = ['NPM_CONFIG_REGISTRY', 'npm_config_registry', 'PIP_INDEX_URL', 'CARGO_REGISTRY', 'CARGO_REGISTRIES_CRATES_IO_PROTOCOL'];
  return names.map((n) => `${n}: ${process.env[n] ? 'set' : 'not set'}`).join(', ');
}

/** Checklist for diagnosing network problems, with local env status (no secrets). */
export function describeNetworkHelp(issue?: NetworkIssue | null): string {
  const lines: string[] = [
    'Network troubleshooting (I never make network requests myself, and shell commands that touch the network are blocked unless `shellAllowNetwork` / SYMBOLIC_SHELL_ALLOW_NETWORK=1 is enabled).',
  ];
  if (issue) {
    const advice = NETWORK_ADVICE[issue.kind] || NETWORK_ADVICE.unknown;
    lines.push('', `Detected: ${issue.excerpt}`, `${advice.title}:`);
    for (const step of advice.steps) lines.push(`- ${step}`);
  }
  lines.push('', 'Quick checks, in order:');
  lines.push('1. Offline/VPN? Reconnect or connect the VPN, then retry.');
  lines.push('2. DNS: `nslookup <host>` (e.g. registry.npmjs.org, index.crates.io, pypi.org).');
  lines.push('3. Proxy: check HTTP_PROXY / HTTPS_PROXY / NO_PROXY; proxies can require credentials and NO_PROXY must include internal hosts.');
  lines.push('4. TLS: check the system clock and install corporate CAs (NODE_EXTRA_CA_CERTS for Node); avoid disabling verification.');
  lines.push('5. Registry/service status and rate limits: retry with backoff; use caches/offline mode if needed.');
  lines.push('6. Firewall/port: `curl -I https://<registry-host>` shows DNS, proxy, TLS and HTTP status in one step.');
  lines.push('', `Environment: ${proxyEnvStatus()}.`);
  lines.push(`Registry settings: ${registryEnvStatus()}.`);
  lines.push('', 'Common errors: ENOTFOUND/EAI_AGAIN → DNS; ECONNREFUSED → wrong host/port/proxy; ETIMEDOUT → firewall/registry; ECONNRESET → proxy/firewall reset; SSL certificate problem → trust chain or clock; 502/503/504 → service outage.');
  lines.push('Paste the exact error (for example `npm ERR! code ENOTFOUND`) or say `network help` for this checklist.');
  return lines.join('\n');
}

/** Diagnose pasted error text; null when it does not look like a network failure. */
export function describeNetworkDiagnosis(content: unknown): string | null {
  const issue = classifyNetworkIssue(content);
  if (!issue) return null;
  return describeNetworkHelp(issue);
}

/** Does this message ask about network problems/settings? */
export function isNetworkQuestion(text: unknown): boolean {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (/^(?:todo|todos|plan|tasks?|run|execute|replace|create|delete|read|grep|list|write|edit|publish)\b/i.test(s)) return false;
  if (/^network(?:\s+(?:help|issues?|problems?|troubleshooting|guide|settings?))?[?.!]*$/i.test(s)) return true;
  if (/^(?:help|check|diagnose)\s+(?:my\s+|the\s+)?(?:network|connectivity|proxy|dns)[?.!]*$/i.test(s)) return true;
  const mentions = /\b(?:network|networking|connectivity|dns|proxy|ssl|tls|certificate|offline|timeout|timed out|timing out|times out|connection|connect(?:ed|ing)?|reach)\b/i.test(s)
    || /(?:网络|代理|dns|证书|连接|离线|超时)/iu.test(s);
  const asks = /\b(?:help|issue|issues|problem|problems|error|errors|fail|failed|failing|cannot|can't|can not|unable|refused|timeout|timed out|timing out|not working|why|how)\b/i.test(s)
    || /(?:怎么|如何|为什么|无法|失败|不行|超时|连不上|连不了|问题|错误)/u.test(s);
  if (mentions && asks && /\?|怎么|如何|为什么|help|problem|issue|error|fail|cannot|can't|unable|not working/iu.test(s)) return true;
  if (/(?:网络|代理|证书|连接)(?:问题|错误|异常|失败|超时|设置|配置)/u.test(s)) return true;
  if (/\b(?:npm|pnpm|yarn|cargo|pip|git|curl|docker)\b/i.test(s) && /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|timed out|timeout|offline|proxy|SSL certificate|TLS)\b/i.test(s)) return true;
  return false;
}
