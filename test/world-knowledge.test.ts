// Tests for world knowledge: publishing guides per ecosystem, authentication
// guidance (never reading secrets) and authentication-failure reporting.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectPublishTargets, describePublishing, describeAuthentication,
  isPublishRequest, isAuthQuestion, isReleaseQuestion, authRequiringCommand, detectAuthIssue,
} from '../src/world-knowledge.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { decide } from '../src/respond.js';

const run = (s: string, opts: any = {}) => parseIntent(normalizeText(s), opts);

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function withEnv<T>(name: string, value: string | undefined, fn: () => T): T {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test('publish targets are detected from manifests across ecosystems', () => {
  const npmDir = tempDir('thaum-npm-pub-');
  writeFileSync(join(npmDir, 'package.json'), JSON.stringify({ name: 'demo-lib', version: '1.2.3' }));
  let targets = detectPublishTargets(npmDir);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]!.ecosystem, 'npm');
  assert.equal(targets[0]!.name, 'demo-lib');
  assert.equal(targets[0]!.version, '1.2.3');
  assert.equal(targets[0]!.publish, 'npm publish');
  assert.ok(targets[0]!.authEnv.includes('NPM_TOKEN'));

  const scopedDir = tempDir('thaum-npm-scoped-');
  writeFileSync(join(scopedDir, 'package.json'), JSON.stringify({ name: '@scope/demo', version: '1.0.0' }));
  assert.match(detectPublishTargets(scopedDir)[0]!.publish, /--access public/);

  const privateDir = tempDir('thaum-npm-private-');
  writeFileSync(join(privateDir, 'package.json'), JSON.stringify({ name: 'priv', version: '1.0.0', private: true }));
  assert.equal(detectPublishTargets(privateDir)[0]!.private, true);

  const crateDir = tempDir('thaum-crate-pub-');
  writeFileSync(join(crateDir, 'Cargo.toml'), '[package]\nname = "demo-crate"\nversion = "0.3.0"\ndescription = "demo"\nlicense = "MIT"\n');
  targets = detectPublishTargets(crateDir);
  assert.equal(targets[0]!.ecosystem, 'crates');
  assert.equal(targets[0]!.name, 'demo-crate');
  assert.equal(targets[0]!.publish, 'cargo publish');
  assert.ok(targets[0]!.authEnv.includes('CARGO_REGISTRY_TOKEN'));

  const pyDir = tempDir('thaum-py-pub-');
  writeFileSync(join(pyDir, 'pyproject.toml'), '[project]\nname = "demo-py"\nversion = "2.0.0"\n');
  targets = detectPublishTargets(pyDir);
  assert.equal(targets[0]!.ecosystem, 'pypi');
  assert.equal(targets[0]!.name, 'demo-py');
  assert.match(targets[0]!.publish, /twine upload/);

  const goDir = tempDir('thaum-go-pub-');
  writeFileSync(join(goDir, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');
  targets = detectPublishTargets(goDir);
  assert.equal(targets[0]!.ecosystem, 'go');
  assert.equal(targets[0]!.name, 'example.com/demo');
  assert.match(targets[0]!.publish, /git tag vX\.Y\.Z/);
});

test('publishing guide states steps, authentication and never leaks token values', () => {
  const dir = tempDir('thaum-pub-guide-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-lib', version: '1.2.3' }));

  withEnv('NPM_TOKEN', 'super-secret-token-value', () => {
    const guide = describePublishing(dir, 'how do I publish this package to npm?');
    assert.match(guide, /Publish demo-lib@1\.2\.3 to npm/);
    assert.match(guide, /npm publish --dry-run/);
    assert.match(guide, /npm publish/);
    assert.match(guide, /Authentication is required/);
    assert.match(guide, /NPM_TOKEN: set \(value hidden\)/);
    assert.match(guide, /Never paste a token/);
    assert.doesNotMatch(guide, /super-secret-token-value/);
    assert.match(guide, /I will not run the publish/);
  });

  const crateDir = tempDir('thaum-pub-crate-');
  writeFileSync(join(crateDir, 'Cargo.toml'), '[package]\nname = "demo-crate"\nversion = "0.1.0"\n');
  const crateGuide = describePublishing(crateDir, 'publish this crate');
  assert.match(crateGuide, /crates\.io/);
  assert.match(crateGuide, /cargo publish --dry-run/);
  assert.match(crateGuide, /cargo login/);
  assert.match(crateGuide, /CARGO_REGISTRY_TOKEN/);
  assert.match(crateGuide, /missing `license`/);

  // Asked ecosystem without a manifest still gets a general guide.
  const empty = tempDir('thaum-pub-empty-');
  assert.match(describePublishing(empty, 'publish to npm'), /package\.json/);
  assert.match(describePublishing(empty, 'publish'), /could not find a publishable package/);
});

test('authentication guidance reports env/config presence without reading secrets', () => {
  const dir = tempDir('thaum-auth-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
  withEnv('NPM_TOKEN', 'another-secret', () => {
    const reply = describeAuthentication(dir);
    assert.match(reply, /NPM_TOKEN: set \(value hidden\)/);
    assert.match(reply, /Authentication: I never handle your secrets/);
    assert.match(reply, /\.npmrc:/);
    assert.doesNotMatch(reply, /another-secret/);
  });
  const generic = describeAuthentication(null);
  assert.match(generic, /npm login/);
  assert.match(generic, /cargo login/);
  assert.match(generic, /401\/403/);
});

test('publish, auth and release detection separates tasks from unrelated input', () => {
  assert.equal(isPublishRequest('how do I publish this package to npm?'), true);
  assert.equal(isPublishRequest('cargo publish'), true);
  assert.equal(isPublishRequest('发布这个包到 npm'), true);
  assert.equal(isPublishRequest('replace "a" with "b"'), false);
  assert.equal(isPublishRequest('run npm test'), false);

  assert.equal(isAuthQuestion('how do I authenticate?'), true);
  assert.equal(isAuthQuestion('认证怎么配置'), true);
  assert.equal(isAuthQuestion('npm login'), true);
  assert.equal(isAuthQuestion('explain the auth module'), false);

  assert.equal(isReleaseQuestion('how do I release a new version?'), true);
  assert.equal(isReleaseQuestion('what is semantic versioning?'), true);
  assert.equal(isReleaseQuestion('read src/app.ts'), false);
});

test('auth-requiring commands are recognized while tests are not', () => {
  assert.equal(authRequiringCommand('npm publish')!.ecosystem, 'npm');
  assert.equal(authRequiringCommand('cargo publish')!.ecosystem, 'crates');
  assert.equal(authRequiringCommand('twine upload dist/*')!.ecosystem, 'pypi');
  assert.equal(authRequiringCommand('docker push ghcr.io/x/y:1')!.ecosystem, 'docker');
  assert.equal(authRequiringCommand('git push origin main')!.ecosystem, 'go');
  assert.equal(authRequiringCommand('npm test'), null);
  assert.equal(authRequiringCommand('cargo test'), null);
  assert.equal(authRequiringCommand('git status'), null);
});

test('auth issue detection is strict about real credential failures', () => {
  assert.match(detectAuthIssue('npm ERR! code E401\nnpm ERR! 401 Unauthorized')!, /401 Unauthorized|E401/);
  assert.match(detectAuthIssue('fatal: Authentication failed for repo')!, /Authentication failed/);
  assert.match(detectAuthIssue('Permission denied (publickey).')!, /Permission denied/);
  assert.match(detectAuthIssue('认证失败，请重新登录')!, /认证失败/);
  assert.match(detectAuthIssue('remote: You must be logged in to publish')!, /logged in/);
  assert.equal(detectAuthIssue('See docs/auth.md for the authentication design'), null);
  assert.equal(detectAuthIssue('all tests passed'), null);
});

test('publish, auth and release requests route through parseIntent', () => {
  const npmDir = tempDir('thaum-pub-intent-');
  writeFileSync(join(npmDir, 'package.json'), JSON.stringify({ name: 'demo-lib', version: '1.0.0' }));

  const publish = run('how do I publish this package to npm?', { root: npmDir });
  assert.equal(publish.intent, 'publish-guide');
  assert.match(publish.reply!, /demo-lib@1\.0\.0/);
  assert.match(publish.reply!, /Authentication is required/);

  const crateDir = tempDir('thaum-crate-intent-');
  writeFileSync(join(crateDir, 'Cargo.toml'), '[package]\nname = "demo-crate"\nversion = "0.1.0"\n');
  const crate = run('publish this crate', { root: crateDir });
  assert.equal(crate.intent, 'publish-guide');
  assert.match(crate.reply!, /crates\.io/);

  const auth = run('how do I authenticate?', { root: npmDir });
  assert.equal(auth.intent, 'auth-guide');
  assert.match(auth.reply!, /NPM_TOKEN/);

  const release = run('how do I release a new version?', { root: npmDir });
  assert.equal(release.intent, 'release-guide');
  assert.match(release.reply!, /Semantic versioning|semantic/i);
  assert.match(release.reply!, /npm publish/);

  // A network command that needs credentials tells the user about auth.
  const push = run('run git push origin main', { root: npmDir });
  assert.equal(push.intent, 'blocked');
  assert.match(push.reply!, /Refusing:/);
  assert.match(push.reply!, /needs authentication/);
  assert.match(push.reply!, /how do I authenticate/);
});

test('a tool result with an authentication failure is explained to the user', () => {
  const fn = (name: string, props: string[]) => ({
    type: 'function',
    function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, {}])) } },
  });
  const TOOLS = [fn('bash', ['command']), fn('read', ['path'])];
  const turn1 = decide({ model: 'symbolic-edit', tools: TOOLS, messages: [{ role: 'user', content: 'run npm test' }] }, { root: process.cwd() });
  const call = turn1.toolCalls[0]!;
  assert.equal(call.name, 'bash');
  const messages = [
    { role: 'user', content: 'run npm test' },
    { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
    { role: 'tool', tool_call_id: call.id, content: 'npm ERR! code E401\nnpm ERR! 401 Unauthorized - PUT https://registry.npmjs.org/demo' },
  ];
  const turn2 = decide({ model: 'symbolic-edit', tools: TOOLS, messages }, { root: process.cwd() });
  assert.equal(turn2.mode, 'text');
  assert.match(turn2.text, /Authentication required:/);
  assert.match(turn2.text, /401 Unauthorized/);
  assert.match(turn2.text, /never read or pass tokens/);
});
