import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { describeProjectManifests, manifestQuestionKind, projectRootFromMessages, requestProjectRoot } from '../src/manifest.js';
import { parseIntent } from '../src/intents.js';
import { decide } from '../src/respond.js';
import { normalizeText } from '../src/normalize.js';
import { resetDialogue } from '../src/dialogue.js';

const PACKAGE_JSON = `{
  "name": "demo-app",
  "version": "2.4.1",
  "description": "URL https://example.com/a,b and // not a comment",
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "node --test",
    "start": "node dist/server.js"
  },
  "dependencies": {
    "left-pad": "^1.3.0"
  },
  "devDependencies": {
    "typescript": "^5.4.0"
  }
}`;

const TSCONFIG_JSON = `{
  // compiler settings for the fixture
  "compilerOptions": {
    "target": "ES2022",
    "module": "nodenext",
    "strict": true,
    "lib": ["ES2022",], // trailing comma stays valid
    "paths": {
      "@app/*": ["src/*"], // inline comment
    },
  },
  /* block comment before include */
  "include": ["src/**/*.ts",],
  "exclude": ["dist"],
}`;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function manifestProject(): string {
  const dir = tempDir('thaum-manifest-');
  writeFileSync(join(dir, 'package.json'), PACKAGE_JSON);
  writeFileSync(join(dir, 'tsconfig.json'), TSCONFIG_JSON);
  return dir;
}

test('manifest questions are separated from general non-reasoning questions', () => {
  const cases: Array<[string, string]> = [
    ['What is the tech stack of this project?', 'stack'],
    ["What's the stack?", 'stack'],
    ['What language is this project written in?', 'stack'],
    ['What does this project use?', 'stack'],
    ['What node version does this project need?', 'stack'],
    ['What is in package.json?', 'package'],
    ['What scripts are in package.json?', 'scripts'],
    ['What dependencies are in package.json?', 'dependencies'],
    ['What is in tsconfig.json?', 'tsconfig'],
    ['What is the TypeScript config?', 'tsconfig'],
    ['Which dependencies are declared?', 'dependencies'],
    ['What scripts are available?', 'scripts'],
    ['What packages does this project use?', 'dependencies'],
    ['How do I build this project?', 'scripts'],
    ['What does package.json and tsconfig.json say?', 'all'],
    ['project manifests', 'all'],
  ];
  for (const [question, kind] of cases) {
    assert.equal(manifestQuestionKind(question), kind, question);
  }
  assert.equal(manifestQuestionKind('explain how this parser works'), null);
  assert.equal(manifestQuestionKind('what is the stack trace?'), null);
  assert.equal(manifestQuestionKind('replace "a" with "b" in package.json'), null);
  assert.equal(manifestQuestionKind('explain how scripts work'), null);
  assert.equal(manifestQuestionKind('run npm run build'), null);
});

test('stack reply speaks naturally from package.json and tsconfig.json', () => {
  const dir = manifestProject();
  const reply = describeProjectManifests(dir, 'stack');
  assert.match(reply, /^Node\.js project "demo-app" 2\.4\.1 \(ES module, Node >=20\)\./);
  assert.match(reply, /Scripts: build, test, start\./);
  assert.match(reply, /Dependencies: left-pad\./);
  assert.match(reply, /Dev dependencies: typescript\./);
  assert.match(reply, /TypeScript config: target ES2022, module nodenext, strict\./);
  assert.doesNotMatch(reply, /^package\.json:$/m, 'a stack question gets prose, not a config dump');
  assert.doesNotMatch(reply, /reasoning model|I don't explain/);
  assert.doesNotMatch(reply, /compiler settings|block comment/);
});

test('focused questions include only the relevant manifest fields', () => {
  const dir = manifestProject();

  const deps = describeProjectManifests(dir, 'dependencies');
  assert.match(deps, /^  dependencies:\n    left-pad: \^1\.3\.0$/m);
  assert.match(deps, /^  devDependencies:\n    typescript: \^5\.4\.0$/m);
  assert.doesNotMatch(deps, /^  name:/m);
  assert.doesNotMatch(deps, /build: tsc/);
  assert.doesNotMatch(deps, /tsconfig\.json:/);

  const scripts = describeProjectManifests(dir, 'scripts');
  assert.match(scripts, /^  scripts:\n    build: tsc -p tsconfig\.json$/m);
  assert.match(scripts, /^    test: node --test$/m);
  assert.doesNotMatch(scripts, /left-pad|devDependencies|tsconfig\.json:/);
  assert.doesNotMatch(scripts, /^  name:/m);

  const tsconfig = describeProjectManifests(dir, 'tsconfig');
  assert.match(tsconfig, /^tsconfig\.json:$/m);
  assert.match(tsconfig, /target: ES2022/);
  assert.doesNotMatch(tsconfig, /package\.json:/);
  assert.doesNotMatch(tsconfig, /demo-app/);

  const pkg = describeProjectManifests(dir, 'package');
  assert.match(pkg, /^package\.json:$/m);
  assert.match(pkg, /name: demo-app/);
  assert.match(pkg, /build: tsc -p tsconfig\.json/);
  assert.doesNotMatch(pkg, /^tsconfig\.json:$/m);
  assert.doesNotMatch(pkg, /target: ES2022/);

  const all = describeProjectManifests(dir, 'all');
  assert.match(all, /package\.json:/);
  assert.match(all, /tsconfig\.json:/);
  assert.match(all, /description: URL/);
  assert.match(all, /exclude: \["dist"\]/);
});

test('missing, malformed and empty manifests are reported without invented values', () => {
  const empty = tempDir('thaum-manifest-empty-');
  const none = describeProjectManifests(empty, 'stack');
  assert.match(none, /^No recognized project manifest found in /);
  assert.match(none, /Looked for: package\.json, tsconfig\.json, Cargo\.toml/);
  assert.doesNotMatch(none, /name:|version:|dependencies:/);
  assert.match(describeProjectManifests(empty, 'scripts'), /^No recognized project manifest found in /);

  const bad = tempDir('thaum-manifest-bad-');
  writeFileSync(join(bad, 'package.json'), '{ not json');
  writeFileSync(join(bad, 'tsconfig.json'), '{ "compilerOptions": ');
  const reply = describeProjectManifests(bad, 'stack');
  assert.match(reply, /package\.json is unreadable \(invalid JSON/);
  assert.match(reply, /tsconfig\.json is unreadable \(invalid JSON/);
  assert.doesNotMatch(reply, /type: module|target: ES2022|demo-app/);

  const emptyFields = tempDir('thaum-manifest-fields-');
  writeFileSync(join(emptyFields, 'package.json'), '{"private": true}');
  assert.match(describeProjectManifests(emptyFields, 'dependencies'), /no dependency sections declared/);
  assert.match(describeProjectManifests(emptyFields, 'scripts'), /no scripts declared/);

  assert.equal(describeProjectManifests(empty, 'package'), '```\npackage.json: not found\n```');
  assert.equal(describeProjectManifests(empty, 'tsconfig'), '```\ntsconfig.json: not found\n```');
});

test('parseIntent answers manifest questions directly, strips @N@, and keeps generic questions non-reasoning', () => {
  const dir = manifestProject();
  const stack = parseIntent(normalizeText('What is the tech stack of this project?'), { root: dir });
  assert.equal(stack.intent, 'manifest');
  assert.equal(stack.ops.length, 0);
  assert.equal(stack.directTool, null);
  assert.match(stack.reply!, /"demo-app"/);
  assert.match(stack.reply!, /strict/);
  assert.doesNotMatch(stack.reply!, /not a reasoning model/);

  const tailed = parseIntent('What is the tech stack of this project?\n\n@14@', { root: dir });
  assert.equal(tailed.intent, 'manifest');
  assert.equal(tailed.reply, stack.reply);

  const deps = parseIntent('What dependencies are in package.json?', { root: dir });
  assert.equal(deps.intent, 'manifest');
  assert.match(deps.reply!, /left-pad: \^1\.3\.0/);
  assert.doesNotMatch(deps.reply!, /build: tsc/);

  const repeated = parseIntent('What is the tech stack of this project?', { root: dir, repeatStreak: 2 });
  assert.match(repeated.reply!, /"demo-app"/);
  assert.match(repeated.reply!, /\n\nSame input again; same result\.$/);

  const question = parseIntent(normalizeText('Explain how the parser resolves edits.'), { root: dir });
  assert.equal(question.intent, 'question');
  assert.match(question.reply!, /not a reasoning model/);

  const gitDir = tempDir('thaum-manifest-git-');
  mkdirSync(join(gitDir, '.git'));
  writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(gitDir, 'package.json'), PACKAGE_JSON);
  const stackAndVcs = parseIntent('What is the tech stack of this project?', { root: gitDir });
  assert.equal(stackAndVcs.intent, 'manifest');
  assert.match(stackAndVcs.reply!, /"demo-app"/);
  assert.equal(parseIntent('git status', { root: gitDir }).intent, 'vcs');
});

test('decide returns manifest text without tool calls or semantic refusal', () => {
  resetDialogue();
  const dir = manifestProject();
  const result = decide({
    model: 'symbolic-edit',
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: {} } } } }],
    messages: [{ role: 'user', content: 'What is the tech stack of this project?\n\n@1@' }],
  }, { root: dir, sessionId: 'manifest-session' });
  assert.equal(result.mode, 'text');
  assert.equal(result.toolCalls.length, 0);
  assert.equal(result.meta.intent, 'manifest');
  assert.equal(result.meta.ops, 0);
  assert.match(result.text, /Node\.js project "demo-app"/);
  assert.match(result.text, /target ES2022/);
  assert.doesNotMatch(result.text, /reasoning model/);
  resetDialogue();
});

test('the project root is read from the conversation environment', () => {
  const dir = manifestProject();
  const env = `You are an agent.\n\n<env>\n  Working directory: ${dir}\n  Workspace root folder: ${dir}\n  Platform: linux\n</env>`;
  assert.equal(projectRootFromMessages([{ role: 'system', content: env }]), dir);
  assert.equal(
    projectRootFromMessages([{ role: 'system', content: [{ type: 'text', text: `Workspace root folder: ${dir}` }] }]),
    dir,
  );
  assert.equal(projectRootFromMessages([]), null);
  assert.equal(projectRootFromMessages([{ role: 'system', content: 'Working directory: relative/path' }]), null);
  assert.equal(projectRootFromMessages([{ role: 'system', content: 'Working directory: /definitely/not/here' }]), null);
});

test('decide describes the client project, never the service package', () => {
  resetDialogue();
  const dir = manifestProject();
  const result = decide({
    model: 'symbolic-edit',
    tools: [],
    messages: [
      {
        role: 'system',
        content: `You are opencode running in the user's project.\n\n<env>\n  Working directory: ${dir}\n  Workspace root folder: ${dir}\n</env>`,
      },
      { role: 'user', content: 'What is the tech stack of this project?\n\n@3@' },
    ],
  }, { sessionId: 'client-project-root' });
  assert.equal(result.meta.intent, 'manifest');
  assert.match(result.text, /"demo-app"/);
  assert.doesNotMatch(result.text, /@0xa672\/thaum/);
  resetDialogue();
});

test('only the newest trusted environment block decides the project root', () => {
  const dir = manifestProject();
  const other = tempDir('thaum-manifest-other-');
  // Newest block wins over an older one.
  assert.equal(
    projectRootFromMessages([
      { role: 'system', content: `Working directory: ${other}` },
      { role: 'system', content: `Working directory: ${dir}` },
    ]),
    dir,
  );
  // An unusable newest block fails closed; older blocks are stale history.
  assert.equal(
    projectRootFromMessages([
      { role: 'system', content: `Working directory: ${dir}` },
      { role: 'system', content: 'Working directory: /definitely/not/here' },
    ]),
    null,
  );
  // A pasted log is not an environment block.
  for (const role of ['user', 'assistant', 'tool']) {
    assert.equal(projectRootFromMessages([{ role, content: `Working directory: ${dir}` }]), null, role);
  }
  // Developer messages are trusted like system messages.
  assert.equal(projectRootFromMessages([{ role: 'developer', content: `Working directory: ${dir}` }]), dir);
});

test('environment paths handle spaces, ~, Windows forms and missing directories', () => {
  const spaced = mkdtempSync(join(tmpdir(), 'thaum manifest space-'));
  assert.equal(projectRootFromMessages([{ role: 'system', content: `Working directory: ${spaced}` }]), spaced);
  assert.equal(projectRootFromMessages([{ role: 'system', content: 'Working directory: ~' }]), homedir());
  assert.equal(projectRootFromMessages([{ role: 'system', content: 'Working directory: C:\\Users\\someone\\proj' }]), null);
  assert.equal(projectRootFromMessages([{ role: 'system', content: 'Working directory: /definitely/not/here' }]), null);
  assert.equal(projectRootFromMessages([{ role: 'system', content: 'Working directory: relative/path' }]), null);
});

test('common harness environment working-directory formats are recognized', () => {
  const dir = manifestProject();
  for (const text of [
    `Current working directory: ${dir}`,
    `Primary working directory: ${dir}`,
    `Project root: ${dir}`,
    `- Working directory: ${dir}`,
    `**Working directory:** ${dir}`,
    `cwd: ${dir}`,
    `PWD=${dir}`,
    `<environment_context>\n  <cwd>${dir}</cwd>\n</environment_context>`,
    `The user's current working directory is ${dir}`,
  ]) {
    assert.equal(projectRootFromMessages([{ role: 'system', content: text }]), dir, text);
  }
});

test('header-less server requests fall back to the server root while explicit scope stays fail-closed', () => {
  const dir = manifestProject();
  const other = tempDir('thaum-manifest-other-');
  // No header and no environment block: use the server's project directory.
  assert.deepEqual(requestProjectRoot({ root: '', serverRoot: dir }, []), { root: dir, scoped: false });
  // A relative configured root resolves against the server directory.
  assert.deepEqual(requestProjectRoot({ root: '.', serverRoot: dir }, []), { root: dir, scoped: false });
  // A conversation environment wins over the server default.
  assert.deepEqual(
    requestProjectRoot({ root: '', serverRoot: dir }, [{ role: 'system', content: `Working directory: ${other}` }]),
    { root: other, scoped: false },
  );
  // An explicit environment block with an unusable path still fails closed.
  assert.deepEqual(
    requestProjectRoot({ root: '', serverRoot: dir }, [{ role: 'system', content: 'Working directory: /definitely/not/here' }]),
    { root: null, scoped: false },
  );
  // An explicit X-Symbolic-Root scope (even empty) never falls back.
  assert.deepEqual(requestProjectRoot({ root: dir, requestRoot: null, serverRoot: dir }, []), { root: null, scoped: true });
  // A configured root without a header is used when no environment block exists.
  assert.deepEqual(requestProjectRoot({ root: other, serverRoot: dir }, []), { root: other, scoped: false });
});

test('server-scoped requests fail closed instead of using a static root', () => {
  resetDialogue();
  const explicit = tempDir('thaum-manifest-static-');
  writeFileSync(join(explicit, 'package.json'), JSON.stringify({ name: 'static-app' }));
  const body = {
    model: 'symbolic-edit',
    tools: [],
    messages: [{ role: 'user', content: 'What is the tech stack of this project?' }],
  };

  const noProject = decide(body, { root: explicit, requestRoot: null, sessionId: 'fail-closed' });
  assert.match(noProject.text, /can't determine the current project directory/);
  assert.doesNotMatch(noProject.text, /static-app/);

  // The per-request root is the one override that may name the project.
  const scoped = decide(body, { root: explicit, requestRoot: explicit, sessionId: 'request-root' });
  assert.match(scoped.text, /static-app/);
  resetDialogue();
});

test('C++ manifests are read literally', () => {
  const dir = tempDir('thaum-manifest-cpp-');
  writeFileSync(join(dir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\nproject(demo CXX)\n');
  writeFileSync(join(dir, 'meson.build'), "project('demo', 'cpp')\n");
  writeFileSync(join(dir, 'vcpkg.json'), JSON.stringify({ name: 'demo', dependencies: ['fmt'] }));
  const stack = describeProjectManifests(dir, 'stack');
  assert.match(stack, /C\/C\+\+ build: CMake project "demo" \(minimum 3\.20\)\./);
  assert.match(stack, /C\/C\+\+ build: Meson project "demo"\./);
  assert.match(stack, /C\/C\+\+ project "demo" \(vcpkg\)\./);
  assert.match(stack, /C\/C\+\+ dependencies: fmt\./);
  const deps = describeProjectManifests(dir, 'dependencies');
  assert.match(deps, /^vcpkg\.json:$/m);
  assert.match(deps, /fmt/);
  assert.doesNotMatch(deps, /CMakeLists/);
});

test('an explicitly configured root wins over the conversation environment', () => {
  const client = manifestProject();
  const explicit = tempDir('thaum-manifest-explicit-');
  writeFileSync(join(explicit, 'package.json'), JSON.stringify({ name: 'explicit-app' }));
  const reply = parseIntent('What is the tech stack of this project?', { root: explicit, projectRoot: client });
  assert.equal(reply.intent, 'manifest');
  assert.match(reply.reply!, /"explicit-app"/);
  assert.doesNotMatch(reply.reply!, /demo-app/);
});

test('the client project directory searches ancestors for its manifest', () => {
  const dir = manifestProject();
  const nested = join(dir, 'src', 'deep');
  mkdirSync(nested, { recursive: true });
  assert.match(describeProjectManifests(nested, 'stack', { ancestors: true }), /"demo-app"/);
  assert.match(describeProjectManifests(nested, 'stack'), /^No recognized project manifest found in /);
});

test('Rust, Python and Lean manifests are read literally', () => {
  const dir = tempDir('thaum-manifest-cargo-');
  writeFileSync(join(dir, 'Cargo.toml'), [
    '[package]',
    'name = "ponent"',
    'version = "0.0.0"',
    'edition = "2024"',
    'rust-version = "1.92"',
    '',
    '[dependencies]',
    'serde = { version = "1", features = ["derive"] }',
    '',
    '[dev-dependencies]',
    'proptest = "1"',
    '',
  ].join('\n'));
  const stack = describeProjectManifests(dir, 'stack');
  assert.match(stack, /^Rust project "ponent" 0\.0\.0 \(edition 2024, Rust 1\.92\+\)\./);
  assert.doesNotMatch(stack, /serde|proptest/);

  const deps = describeProjectManifests(dir, 'dependencies');
  assert.match(deps, /^\[dependencies\]$/m);
  assert.match(deps, /^serde = /m);
  assert.match(deps, /^\[dev-dependencies\]$/m);
  assert.match(deps, /^proptest = "1"$/m);
  assert.doesNotMatch(deps, /^\[package\]$/m);
  assert.doesNotMatch(deps, /rust-version/);

  const py = tempDir('thaum-manifest-py-');
  writeFileSync(join(py, 'pyproject.toml'), [
    '[build-system]',
    'requires = ["hatchling"]',
    '',
    '[project]',
    'name = "demo"',
    'dependencies = ["requests>=2"]',
    '',
    '[tool.ruff]',
    'line-length = 100',
    '',
  ].join('\n'));
  writeFileSync(join(py, 'lean-toolchain'), 'leanprover/lean4:v4.12.0\n');
  const pyStack = describeProjectManifests(py, 'stack');
  assert.match(pyStack, /^Python project "demo" \(build backend hatchling\)\./);
  assert.match(pyStack, /Python tools: ruff\./);
  assert.doesNotMatch(pyStack, /line-length/);
  assert.match(pyStack, /Lean toolchain: leanprover\/lean4:v4\.12\.0\./);
});

test('a monorepo root manifest is qualified by the sampled source tree', () => {
  const dir = tempDir('thaum-manifest-monorepo-');
  writeFileSync(join(dir, 'pyproject.toml'), [
    '[build-system]',
    'requires = ["hatchling"]',
    '',
    '[project]',
    'name = "LLVM"',
    'requires-python = ">=3.8"',
    '',
  ].join('\n'));
  mkdirSync(join(dir, 'llvm', 'lib'), { recursive: true });
  writeFileSync(join(dir, 'llvm', 'CMakeLists.txt'), 'project(LLVM CXX)\n');
  writeFileSync(join(dir, 'llvm', 'lib', 'a.cpp'), 'int a() { return 1; }\n');
  writeFileSync(join(dir, 'llvm', 'lib', 'b.cpp'), 'int b() { return 2; }\n');
  writeFileSync(join(dir, 'llvm', 'lib', 'c.c'), 'int c(void) { return 3; }\n');

  const stack = describeProjectManifests(dir, 'stack');
  // The root pyproject describes tooling, not a Python codebase.
  assert.match(stack, /^Python tooling "LLVM"/);
  assert.doesNotMatch(stack, /^Python project/);
  assert.match(stack, /Source sample \(5 files\): C\+\+ 2, C 1\./);
  assert.match(stack, /Build files below the root: CMakeLists\.txt in 1 directory \(llvm\)/);
});

test('description questions answer from declared description and README', () => {
  const dir = tempDir('thaum-desc-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'demo-app', version: '1.0.0', description: 'A tiny demo.',
  }));
  writeFileSync(join(dir, 'README.md'), '# Demo\n\n[![badge](x)](y)\n\nA tiny demo project for testing.\n');
  assert.equal(manifestQuestionKind('what does this project do?'), 'description');
  assert.equal(manifestQuestionKind('describe this project'), 'description');
  assert.equal(manifestQuestionKind('这个项目是做什么的'), 'description');
  assert.equal(manifestQuestionKind('这个项目用什么语言写的？'), 'stack');

  const reply = describeProjectManifests(dir, 'description');
  assert.match(reply, /A tiny demo\./);
  assert.match(reply, /README: A tiny demo project for testing\./);

  const intent = parseIntent('what does this project do?', { root: dir });
  assert.equal(intent.intent, 'manifest');
  assert.match(intent.reply!, /A tiny demo/);
  assert.doesNotMatch(intent.reply!, /not a reasoning model/);
});
