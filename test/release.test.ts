// Tests for deterministic version bumping and release preparation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  bumpSemver, compareSemver, parseSemver, summarizeCommit, inferBumpKind,
  parseReleaseRequest, isBumpRequest, isShipRequest,
  planBump, planShip, buildReleaseSections,
} from '../src/release.js';
import { applyOpsToDisk } from '../src/apply.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

function makeDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-release-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function applyPlan(root: string, plan: { ops: Parameters<typeof applyOpsToDisk>[0] }) {
  const result = applyOpsToDisk(plan.ops, { root });
  assert.deepEqual(result.errors, []);
  return result;
}

const GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/src/cli.js');

test('semver parsing, comparison and bumps follow SemVer rules', () => {
  assert.equal(parseSemver('v1.2.3-alpha.1+build.5')?.major, 1);
  assert.equal(parseSemver('1.2.3-alpha.1')?.prerelease.join('.'), 'alpha.1');
  assert.equal(parseSemver('01.2.3'), null);
  assert.equal(parseSemver('1.2'), null);
  assert.equal(parseSemver('1.2.3-'), null);

  assert.equal(bumpSemver('1.2.3', 'patch'), '1.2.4');
  assert.equal(bumpSemver('1.2.3', 'minor'), '1.3.0');
  assert.equal(bumpSemver('1.2.3', 'major'), '2.0.0');
  assert.equal(bumpSemver('v1.2.3', 'major'), '2.0.0');
  // A pre-release is released into the same version on patch/minor/major.
  assert.equal(bumpSemver('1.2.3-alpha.1', 'patch'), '1.2.3');
  assert.equal(bumpSemver('1.3.0-rc.1', 'minor'), '1.3.0');
  assert.equal(bumpSemver('2.0.0-rc.1', 'major'), '2.0.0');
  // Pre-release bumps keep or replace the pre-release id deterministically.
  assert.equal(bumpSemver('1.2.3', 'preminor', 'beta'), '1.3.0-beta.0');
  assert.equal(bumpSemver('1.3.0-beta.0', 'prerelease', 'beta'), '1.3.0-beta.1');
  assert.equal(bumpSemver('1.3.0-beta.1', 'prerelease'), '1.3.0-beta.2');
  assert.equal(bumpSemver('1.3.0-beta.1', 'prerelease', 'rc'), '1.3.0-rc.0');
  assert.equal(bumpSemver('1.2.3', 'patch', 'bad id'), null);
  assert.equal(bumpSemver('not-a-version', 'patch'), null);

  assert.ok(compareSemver('1.2.3', '1.2.4') < 0);
  assert.ok(compareSemver('1.3.0', '1.2.99') > 0);
  assert.ok(compareSemver('2.0.0-alpha.1', '2.0.0-beta.1') < 0);
  assert.ok(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta') < 0);
  assert.ok(compareSemver('1.0.0', '1.0.0-rc.1') > 0);
});

test('conventional commits drive bump inference (breaking > feature > patch)', () => {
  assert.equal(summarizeCommit('feat(api)!: add endpoint', '').breaking, true);
  assert.equal(summarizeCommit('fix: typo', 'BREAKING CHANGE: removed flag').breaking, true);
  assert.equal(summarizeCommit('feat: add thing').type, 'feat');
  assert.equal(inferBumpKind([]).kind, 'patch');
  assert.equal(inferBumpKind([summarizeCommit('feat: add thing')]).kind, 'minor');
  assert.equal(inferBumpKind([summarizeCommit('fix: bug')]).kind, 'patch');
  assert.equal(inferBumpKind([summarizeCommit('feat: add'), summarizeCommit('fix!: break')]).kind, 'major');
  assert.match(inferBumpKind([summarizeCommit('feat: x')]).reason, /feature commit/);
  const sections = buildReleaseSections([
    summarizeCommit('feat: add thing'),
    summarizeCommit('fix(ui): repair button'),
    summarizeCommit('chore: internal'),
    summarizeCommit('refactor!: drop old API'),
  ], '2.0.0');
  assert.ok(sections.includes('### Breaking Changes'));
  assert.ok(sections.includes('### Added'));
  assert.ok(sections.includes('### Fixed'));
  assert.ok(sections.some((line) => line.includes('drop old API')));
  assert.ok(!sections.some((line) => line.includes('internal')));
});

test('release request parsing separates commands from guides and validates arguments', () => {
  const parse = (s: string) => parseReleaseRequest(s);
  assert.deepEqual(parse('bump the version')?.request, { mode: 'bump' });
  assert.deepEqual(parse('bump minor')?.request, { mode: 'bump', kind: 'minor' });
  assert.deepEqual(parse('bump the minor version')?.request, { mode: 'bump', kind: 'minor' });
  assert.deepEqual(parse('bump to 2.0.0')?.request, { mode: 'bump', version: '2.0.0' });
  assert.deepEqual(parse('bump version --dry-run --patch')?.request, { mode: 'bump', dryRun: true, kind: 'patch' });
  assert.deepEqual(parse('ship it')?.request, { mode: 'ship', changelog: true });
  const ship = parse('ship it --dry-run --minor');
  assert.equal(ship?.request.mode, 'ship');
  assert.equal(ship?.request.dryRun, true);
  assert.equal(ship?.request.kind, 'minor');
  assert.equal(ship?.request.changelog, true);
  assert.deepEqual(parse('cut a release --to v3.0.0')?.request, {
    mode: 'ship', changelog: true, version: '3.0.0',
  });
  assert.equal(parse('升级版本号')?.request.mode, 'bump');
  assert.equal(parse('ship it --no-changelog')?.request.changelog, false);

  assert.equal(parse('how do I bump the version?'), null);
  assert.equal(parse('how do I release a new version?'), null);
  assert.equal(parse('ship this package to npm'), null);
  assert.equal(parse('publish this crate'), null);
  assert.match(parse('bump to nope')?.error || '', /valid semantic version/);
  assert.match(parse('bump minor to 2.0.0')?.error || '', /not both/);
  assert.match(parse('bump version --unknown')?.error || '', /unknown option/);

  assert.equal(isBumpRequest('bump version'), true);
  assert.equal(isBumpRequest('how do I bump version'), false);
  assert.equal(isShipRequest('ship it'), true);
  assert.equal(isShipRequest('how do we ship it'), false);
});

test('npm bump updates package.json and package-lock.json without touching dependencies', () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2),
    'package-lock.json': JSON.stringify({
      name: 'demo', version: '1.2.3', lockfileVersion: 3,
      packages: {
        '': { name: 'demo', version: '1.2.3' },
        'node_modules/dep': { version: '1.2.3' },
      },
    }, null, 2),
  });
  const plan = planBump(root, { kind: 'minor' });
  assert.equal(plan.ok, true);
  assert.equal(plan.currentVersion, '1.2.3');
  assert.equal(plan.nextVersion, '1.3.0');
  assert.equal(plan.bumpKind, 'minor');
  assert.deepEqual(plan.files.map((f) => f.path), ['package.json', 'package-lock.json']);
  assert.match(plan.reply, /1\.2\.3 → 1\.3\.0/);
  assert.match(plan.reply, /Updated files/);

  applyPlan(root, plan);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.3.0');
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, '1.3.0');
  assert.equal(lock.packages[''].version, '1.3.0');
  assert.equal(lock.packages['node_modules/dep'].version, '1.2.3');
});

test('explicit versions validate, refuse downgrades and honor force', () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2),
  });
  const ok = planBump(root, { version: '2.0.0' });
  assert.equal(ok.ok, true);
  assert.equal(ok.nextVersion, '2.0.0');
  assert.equal(ok.bumpKind, null);
  assert.match(ok.bumpReason, /explicit target/);

  const same = planBump(root, { version: '1.2.3' });
  assert.equal(same.ok, false);
  assert.match(same.reply, /already 1\.2\.3/);

  const down = planBump(root, { version: '1.0.0' });
  assert.equal(down.ok, false);
  assert.match(down.reply, /refusing to downgrade/);

  const forced = planBump(root, { version: '1.0.0', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.nextVersion, '1.0.0');

  assert.match(planBump(root, { version: '1.2' }).reply, /valid semantic version/);

  const none = makeDir({ 'README.md': '# no package here\n' });
  const missing = planBump(none, { kind: 'patch' });
  assert.equal(missing.ok, false);
  assert.match(missing.reply, /no versioned package manifest/);

  const nonSemver = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.2' }, null, 2),
  });
  assert.match(planBump(nonSemver, { kind: 'patch' }).reply, /not a semantic version/);
});

test('bump discovers and updates Cargo, Python, Ruby, Maven, NuGet and VERSION files', () => {
  const cases: Array<{ files: Record<string, string>; check: (read: (p: string) => string) => void }> = [
    {
      files: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.3.0"\n',
        'Cargo.lock': '[[package]]\nname = "demo"\nversion = "0.3.0"\n\n[[package]]\nname = "dep"\nversion = "0.3.0"\n',
      },
      check: (read) => {
        assert.match(read('Cargo.toml'), /version = "0\.3\.1"/);
        const lock = read('Cargo.lock');
        assert.match(lock, /name = "demo"\nversion = "0\.3\.1"/);
        assert.match(lock, /name = "dep"\nversion = "0\.3\.0"/);
      },
    },
    {
      files: { 'pyproject.toml': '[project]\nname = "demo-py"\nversion = "2.0.0"\n' },
      check: (read) => assert.match(read('pyproject.toml'), /version = "2\.0\.1"/),
    },
    {
      files: { 'demo.gemspec': 'Gem::Specification.new do |spec|\n  spec.name = "demo-gem"\n  spec.version = "0.1.0"\nend\n' },
      check: (read) => assert.match(read('demo.gemspec'), /spec\.version = "0\.1\.1"/),
    },
    {
      files: { 'pom.xml': '<project>\n  <parent><version>9.9.9</version></parent>\n  <artifactId>demo</artifactId>\n  <version>1.0.0</version>\n</project>\n' },
      check: (read) => {
        const pom = read('pom.xml');
        assert.match(pom, /<parent><version>9\.9\.9<\/version><\/parent>/);
        assert.match(pom, /<version>1\.0\.1<\/version>/);
      },
    },
    {
      files: { 'Demo.csproj': '<Project>\n  <PropertyGroup>\n    <PackageId>Demo</PackageId>\n    <Version>1.0.0</Version>\n  </PropertyGroup>\n</Project>\n' },
      check: (read) => assert.match(read('Demo.csproj'), /<Version>1\.0\.1<\/Version>/),
    },
    {
      files: { 'VERSION': 'v1.2.3\n' },
      check: (read) => assert.equal(read('VERSION'), 'v1.2.4\n'),
    },
  ];
  for (const c of cases) {
    const root = makeDir(c.files);
    const plan = planBump(root, { kind: 'patch' });
    assert.equal(plan.ok, true, plan.reply);
    assert.equal(plan.nextVersion?.endsWith('.1') || plan.nextVersion?.endsWith('.4'), true);
    applyPlan(root, plan);
    c.check((p) => readFileSync(join(root, p), 'utf8'));
  }
});

test('lockstep workspace packages follow the root; independent ones require --all', () => {
  const files = {
    'package.json': JSON.stringify({ name: 'root', version: '1.0.0', private: true, workspaces: ['packages/*'] }, null, 2),
    'packages/a/package.json': JSON.stringify({ name: '@demo/a', version: '1.0.0' }, null, 2),
    'packages/b/package.json': JSON.stringify({ name: '@demo/b', version: '2.0.0' }, null, 2),
  };

  const root = makeDir(files);
  const plan = planBump(root, { kind: 'patch' });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.files.map((f) => f.path).sort(), ['package.json', 'packages/a/package.json']);
  assert.ok(plan.warnings.some((w) => /independently versioned/.test(w)));
  applyPlan(root, plan);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.0.1');
  assert.equal(JSON.parse(readFileSync(join(root, 'packages/a/package.json'), 'utf8')).version, '1.0.1');
  assert.equal(JSON.parse(readFileSync(join(root, 'packages/b/package.json'), 'utf8')).version, '2.0.0');

  const all = makeDir(files);
  const allPlan = planBump(all, { kind: 'patch', all: true });
  assert.equal(allPlan.ok, true);
  assert.deepEqual(allPlan.files.map((f) => f.path).sort(), ['package.json', 'packages/a/package.json', 'packages/b/package.json']);
  applyPlan(all, allPlan);
  assert.equal(JSON.parse(readFileSync(join(all, 'packages/b/package.json'), 'utf8')).version, '2.0.1');
});

test('lockfiles with a mismatched version are reported, not rewritten', () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2),
    'package-lock.json': JSON.stringify({
      name: 'demo', version: '0.0.1', lockfileVersion: 3,
      packages: { '': { name: 'demo', version: '0.0.1' } },
    }, null, 2),
  });
  const plan = planBump(root, { kind: 'patch' });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.files.map((f) => f.path), ['package.json']);
  assert.ok(plan.warnings.some((w) => /package-lock\.json records version 0\.0\.1/.test(w)));
  applyPlan(root, plan);
  assert.equal(JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).version, '0.0.1');
});

test('ship it prepares changelog and release steps without running git or publish', () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2),
    'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n- pending\n',
  });
  const plan = planShip(root, { kind: 'minor' });
  assert.equal(plan.ok, true);
  assert.equal(plan.nextVersion, '1.1.0');
  assert.deepEqual(plan.files.map((f) => f.path), ['package.json']);
  assert.equal(plan.changelog?.existed, true);
  assert.match(plan.changelog!.content, /# Changelog\n\n## \[1\.1\.0\] - \d{4}-\d{2}-\d{2}/);
  assert.match(plan.changelog!.content, /## \[Unreleased\]/);
  assert.equal(plan.testCommand?.command, 'npm test');
  assert.match(plan.reply, /Release prepared: 1\.0\.0 → 1\.1\.0/);
  assert.match(plan.reply, /Release steps/);
  assert.match(plan.reply, /npm test/);
  assert.match(plan.reply, /git tag -a v1\.1\.0/);
  assert.match(plan.reply, /git push && git push origin v1\.1\.0/);
  assert.match(plan.reply, /npm publish/);
  assert.match(plan.reply, /not committed, tagged, pushed or published/i);
  assert.equal(plan.warnings.some((w) => /no git\/jj repository/.test(w)), true);

  applyPlan(root, plan);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.1.0');
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /^# Changelog\n\n## \[1\.1\.0\]/);
  assert.match(changelog, /## \[Unreleased\]/);
  assert.equal(existsSync(join(root, '.git')), false);

  const created = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2),
  });
  const createPlan = planShip(created, { kind: 'patch' });
  assert.equal(createPlan.changelog?.created, true);
  applyPlan(created, createPlan);
  const createdLog = readFileSync(join(created, 'CHANGELOG.md'), 'utf8');
  assert.match(createdLog, /^# Changelog\n\n## \[1\.0\.1\]/);
  assert.match(createdLog, /### Changed/);

  const noLog = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2),
  });
  const noLogPlan = planShip(noLog, { kind: 'patch', changelog: false });
  assert.equal(noLogPlan.changelog, null);
  assert.deepEqual(noLogPlan.files.map((f) => f.path), ['package.json']);
});

test('ship it uses conventional commit history for auto bump, changelog and tag checks', { skip: !GIT }, () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2),
  });
  const git = (...args: string[]) => {
    const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-q', '-m', 'feat: add release workflow');

  const bump = planBump(root, {});
  assert.equal(bump.ok, true);
  assert.equal(bump.bumpKind, 'minor');
  assert.equal(bump.inferred, true);
  assert.equal(bump.nextVersion, '1.1.0');
  assert.match(bump.bumpReason, /feature commit/);

  const ship = planShip(root, {});
  assert.equal(ship.ok, true);
  assert.equal(ship.nextVersion, '1.1.0');
  assert.ok(ship.changelog?.sections.some((line) => line.includes('add release workflow')));
  assert.match(ship.reply, /v1\.1\.0/);

  // A tag collision and a dirty tree are warnings, not silent rewrites.
  git('tag', 'v1.1.0');
  writeFileSync(join(root, 'more.txt'), 'more\n');
  git('add', '.');
  git('commit', '-q', '-m', 'feat: another feature');
  writeFileSync(join(root, 'dirty.txt'), 'dirty\n');
  const warned = planShip(root, {});
  assert.equal(warned.ok, true);
  assert.equal(warned.nextVersion, '1.1.0');
  assert.ok(warned.warnings.some((w) => /tag v1\.1\.0 already exists/.test(w)));
  assert.ok(warned.warnings.some((w) => /working tree has/.test(w)));

  // Breaking changes outrank features.
  const root2 = makeDir({ 'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2) });
  const git2 = (...args: string[]) => spawnSync('git', ['-C', root2, ...args], { encoding: 'utf8' });
  git2('init', '-q');
  git2('config', 'user.email', 'test@example.com');
  git2('config', 'user.name', 'Test');
  git2('add', '.');
  git2('commit', '-q', '-m', 'fix: initial');
  git2('commit', '-q', '--allow-empty', '-m', 'feat!: break API');
  const breaking = planBump(root2, {});
  assert.equal(breaking.bumpKind, 'major');
  assert.equal(breaking.nextVersion, '2.0.0');
  assert.match(breaking.bumpReason, /breaking change/);
});

test('bump/ship route through parseIntent without hijacking release guides', () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2),
  });

  const dry = parseIntent(normalizeText('bump the version --dry-run'), { root });
  assert.equal(dry.intent, 'bump-version');
  assert.equal(dry.ops.length, 0);
  assert.match(dry.reply!, /1\.0\.0 → 1\.0\.1/);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.0.0');

  const bump = parseIntent(normalizeText('bump minor'), { root });
  assert.equal(bump.intent, 'bump-version');
  assert.ok(bump.ops.length > 0);
  applyPlan(root, bump);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.1.0');

  const ship = parseIntent(normalizeText('ship it'), { root });
  assert.equal(ship.intent, 'ship-it');
  assert.ok(ship.ops.some((op) => op.kind === 'add' || (op.kind === 'update' && op.path === 'CHANGELOG.md')));
  assert.match(ship.reply!, /Release steps/);
  applyPlan(root, ship);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.1.1');
  assert.equal(existsSync(join(root, 'CHANGELOG.md')), true);

  const zhRoot = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2),
  });
  const zh = parseIntent(normalizeText('升级版本号'), { root: zhRoot });
  assert.equal(zh.intent, 'bump-version');
  assert.match(zh.reply!, /版本升级/);
  assert.match(zh.reply!, /1\.0\.0 → 1\.0\.1/);

  const releaseGuide = parseIntent(normalizeText('how do I release a new version?'), { root });
  assert.equal(releaseGuide.intent, 'release-guide');
  const publishGuide = parseIntent(normalizeText('how do I publish this package to npm?'), { root });
  assert.equal(publishGuide.intent, 'publish-guide');
  const crate = parseIntent(normalizeText('publish this crate'), { root });
  assert.equal(crate.intent, 'publish-guide');

  const empty = makeDir({ 'README.md': '# none\n' });
  const missing = parseIntent(normalizeText('bump version'), { root: empty });
  assert.equal(missing.intent, 'bump-version');
  assert.equal(missing.ops.length, 0);
  assert.match(missing.reply!, /no versioned package manifest/);

  const bad = parseIntent(normalizeText('bump version to nope'), { root });
  assert.equal(bad.intent, 'bump-version');
  assert.equal(bad.ops.length, 0);
  assert.match(bad.reply!, /valid semantic version/);
});

test('thaum bump and ship CLI commands apply release changes and support dry-run/json', { skip: !existsSync(CLI) }, () => {
  const root = makeDir({
    'package.json': JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2),
  });
  const bump = spawnSync(process.execPath, [CLI, 'bump', '--root', root, '--minor'], { encoding: 'utf8' });
  assert.equal(bump.status, 0, bump.stderr);
  assert.match(bump.stdout, /Version bumped: 1\.2\.3 → 1\.3\.0/);
  assert.match(bump.stdout, /Applied 1 file update/);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.3.0');

  const dry = spawnSync(process.execPath, [CLI, 'ship', '--root', root, '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const json = JSON.parse(dry.stdout);
  assert.equal(json.ok, true);
  assert.equal(json.nextVersion, '1.3.1');
  assert.equal(json.dryRun, true);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.3.0');
  assert.equal(existsSync(join(root, 'CHANGELOG.md')), false);

  const bad = spawnSync(process.execPath, [CLI, 'bump', '--root', root, '--to', '1.0.0'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /refusing to downgrade/);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.3.0');
});
