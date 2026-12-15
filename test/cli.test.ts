import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageRoot } from '../src/paths.js';

const root = packageRoot();
const cli = join(root, 'dist', 'src', 'cli.js');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const run = (args: string[], opts: Record<string, any> = {}) => spawnSync(process.execPath, [cli, ...args], {
  encoding: 'utf8',
  cwd: root,
  ...opts,
});

const DIFF = '--- a/app.js\n+++ b/app.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n';

function tempFile(name: string, content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-cli-'));
  const file = join(dir, name);
  writeFileSync(file, content);
  return { dir, file };
}

test('apply locates a pathless diff, and --pick decides between matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-cli-'));
  const before = 'const only = 1;\nconst tail = 0;\n';
  writeFileSync(join(dir, 'a.js'), before);
  writeFileSync(join(dir, 'b.js'), before);
  const file = join(dir, 'p.diff');
  writeFileSync(file, '@@ -1,2 +1,2 @@\n const only = 1;\n-const tail = 0;\n+const tail = 5;\n');

  const refused = run(['apply', file, '--root', dir]);
  assert.equal(refused.status, 2, 'an ambiguous hunk is refused, not guessed');
  assert.match(refused.stderr, /--pick/);
  assert.match(refused.stderr, /a\.js/);
  assert.equal(readFileSync(join(dir, 'a.js'), 'utf8'), before, 'nothing was written');

  const applied = run(['apply', file, '--root', dir, '--pick', 'b.js']);
  assert.equal(applied.status, 0);
  assert.equal(readFileSync(join(dir, 'b.js'), 'utf8'), 'const only = 1;\nconst tail = 5;\n');
  assert.equal(readFileSync(join(dir, 'a.js'), 'utf8'), before);

  // A single match needs no pick at all.
  const unique = mkdtempSync(join(tmpdir(), 'thaum-cli-'));
  writeFileSync(join(unique, 'only.js'), before);
  const solo = join(unique, 'p.diff');
  writeFileSync(solo, '@@ -1,2 +1,2 @@\n const only = 1;\n-const tail = 0;\n+const tail = 7;\n');
  const direct = run(['apply', solo, '--root', unique]);
  assert.equal(direct.status, 0);
  assert.equal(readFileSync(join(unique, 'only.js'), 'utf8'), 'const only = 1;\nconst tail = 7;\n');
});

test('--version and --print-config', () => {
  const version = run(['--version']);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), pkg.version);

  const conf = run(['--print-config']);
  assert.equal(conf.status, 0);
  const parsed = JSON.parse(conf.stdout);
  assert.equal(parsed.version, pkg.version);
  assert.ok(parsed.config.port);
  assert.ok(parsed.models.some((m: any) => m.id === 'symbolic-edit'));
});

test('normalize, parse and review read from a file', () => {
  const { file } = tempFile('p.diff', `\`\`\`diff\n${DIFF}\`\`\``);
  const norm = run(['normalize', file]);
  assert.equal(norm.status, 0);
  assert.match(norm.stdout, /^--- a\/app\.js/m);

  const parsed = run(['parse', file]);
  assert.equal(parsed.status, 0);
  assert.match(parsed.stdout, /format: unified/);
  assert.match(parsed.stdout, /plan: 1 call for 1 operation/);
  assert.match(parsed.stdout, /edit app\.js — replace 2 line\(s\) with 2/);

  const review = run(['review', file]);
  assert.equal(review.status, 0);
  assert.match(review.stdout, /review:/);
});

test('apply writes the change on disk', () => {
  const { dir, file } = tempFile('p.diff', DIFF);
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  const result = run(['apply', file, '--root', dir]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const a = 1;\nconst b = 3;\n');
});

test('apply --dry-run reports without writing', () => {
  const { dir, file } = tempFile('p.diff', DIFF);
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  const result = run(['apply', file, '--root', dir, '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const a = 1;\nconst b = 2;\n');
});

test('reverse prints the inverse patch and handles adds', () => {
  const { file } = tempFile('p.diff', DIFF);
  const result = run(['reverse', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\*\*\* Begin Patch/);
  assert.match(result.stdout, /\+const b = 2;/);
  assert.match(result.stdout, /-const b = 3;/);

  const add = tempFile('a.diff', '*** Begin Patch\n*** Add File: new.js\n+x\n*** End Patch\n');
  const reversed = run(['reverse', add.file]);
  assert.match(reversed.stdout, /\*\*\* Delete File: new\.js/);
});

test('review exits non-zero when a hunk has no context', () => {
  const { file } = tempFile('p.diff', '--- a/x.js\n+++ b/x.js\n@@ -0,0 +1,1 @@\n+const extra = 1;\n');
  const result = run(['review', file, '--json']);
  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.report.issues.some((i: any) => i.code === 'no-context'));
});

test('the MCP server answers tools/list', () => {
  const mcp = join(root, 'dist', 'src', 'mcp.js');
  const result = spawnSync(process.execPath, [mcp], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
    encoding: 'utf8',
    cwd: root,
  });
  assert.equal(result.status, 0);
  const first = JSON.parse(result.stdout.trim().split('\n')[0]);
  assert.ok(first.result.tools.some((t: any) => t.name === 'apply_diff'));
});

test('apply --print-diff emits a git-apply-able unified diff', () => {
  const { file } = tempFile('p.diff', DIFF);
  const result = run(['apply', file, '--print-diff']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^--- a\/app\.js/m);
  assert.match(result.stdout, /^\+\+\+ b\/app\.js/m);
  assert.match(result.stdout, /^@@ -1,2 \+1,2 @@/m);
});

test('undo --apply inverts the last applied patch', () => {
  const { dir, file } = tempFile('p.diff', DIFF);
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  const env = { ...process.env, SYMBOLIC_HISTORY_FILE: join(dir, 'history.json') };
  const applied = run(['apply', file, '--root', dir], { env });
  assert.equal(applied.status, 0, applied.stderr);
  const undone = run(['undo', '--apply', '--root', dir], { env });
  assert.equal(undone.status, 0, undone.stderr);
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const a = 1;\nconst b = 2;\n');
});

test('recover restores the last apply from the journal', () => {
  const { dir, file } = tempFile('p.diff', DIFF);
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  const applied = run(['apply', file, '--root', dir]);
  assert.equal(applied.status, 0, applied.stderr);
  const recovered = run(['recover', '--root', dir]);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const a = 1;\nconst b = 2;\n');
});

test('init scaffolds thaum.json and ignores .thaum/', () => {
  const { dir } = tempFile('placeholder', '');
  const result = run(['init'], { cwd: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(dir, 'thaum.json')));
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /\.thaum\//);
});

test('audit verifies the journal hash chain', () => {
  const { dir, file } = tempFile('p.diff', DIFF);
  writeFileSync(join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  const applied = run(['apply', file, '--root', dir]);
  assert.equal(applied.status, 0, applied.stderr);
  const audit = run(['audit', '--root', dir, '--json']);
  assert.equal(audit.status, 0, audit.stderr);
  const parsed = JSON.parse(audit.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries, 1);
});
