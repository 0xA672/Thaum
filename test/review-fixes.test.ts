// Regression tests for the multi-agent review batch: security fixes, correctness
// fixes, explicit state machines and performance-safe rewrites.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { packageRoot } from '../src/paths.js';
import { parseAny, hunkOld, hunkNew } from '../src/diff-parser.js';
import { normalizeText, builtinRules, customRules } from '../src/normalize.js';
import { parseReplace, parseIntent } from '../src/intents.js';
import { verifyOps, isTruncated } from '../src/anchors.js';
import { analyzeFailure } from '../src/feedback.js';
import { readVerdict } from '../src/verdict.js';
import { mergeRequestConfig } from '../src/config.js';
import { maskSecret } from '../src/safety.js';
import { applyOpsToDisk } from '../src/apply.js';
import { buildDirectToolCall } from '../src/tool-adapter.js';
import { applySelections, resolveUnresolved } from '../src/resolve.js';
import {
  rememberPending, peekPending, recentPending, settlePending, pendingSize,
  sweepExpired, resetPending,
} from '../src/pending.js';
import { callIdKind, turnPhaseOf, CallIdPrefix } from '../src/turn-phase.js';
import {
  rememberApplied, confirmLanded, undoTargets, resetHistory, lastConfirmed,
  recordLandings, landingFor,
} from '../src/history.js';
import { recall, memorySize, remember, resetMemory } from '../src/memory.js';
import { ledgerState, shouldFlush, takePending, record, reset as resetMetrics } from '../src/metrics.js';
import { shellVerdict } from '../src/shell-policy.js';
import { decide } from '../src/respond.js';
import { createAppServer } from '../src/server.js';

const ROOT = packageRoot();

function tempDir(prefix = 'thaum-fix-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function repo(files: Record<string, unknown>): string {
  const root = tempDir('thaum-fix-repo-');
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, String(content));
  }
  return root;
}

/* --------------------------------- pending -------------------------------- */

test('pending question lifecycle settles and expires explicitly', () => {
  resetPending();
  const op = { kind: 'update', path: 'a.js', hunks: [] } as any;
  const questions = [{
    kind: 'occurrence', opIndex: 0, header: 'Where', question: 'Where?',
    options: [{ label: 'line 3', description: '1', value: { line: 3 } }],
  }] as any;
  rememberPending({ id: 'sym_ask_a', ops: [op], questions });
  assert.equal(pendingSize(), 1);
  assert.ok(peekPending('sym_ask_a'));
  assert.ok(recentPending());
  assert.equal(settlePending('sym_ask_a', 'applied'), true);
  assert.equal(peekPending('sym_ask_a'), null, 'a settled record is not open');
  assert.equal(recentPending(), null);
  assert.equal(pendingSize(), 0);
  assert.equal(settlePending('sym_ask_a', 'dismissed'), false, 'cannot settle twice');

  rememberPending({ id: 'sym_ask_b', ops: [op], questions });
  const later = Date.now() + 31 * 60 * 1000;
  assert.equal(peekPending('sym_ask_b', later), null, 'peek is expiry-aware and pure');
  assert.equal(pendingSize(later), 0);
  assert.equal(sweepExpired(later), 1);
  resetPending();
});

/* ------------------------------- turn phase ------------------------------- */

test('call-id prefixes classify longest-first and phases keep their precedence', () => {
  assert.equal(callIdKind(`${CallIdPrefix.repairRead}_abc`), 'repairRead');
  assert.equal(callIdKind(`${CallIdPrefix.repairEdit}_abc`), 'repairEdit');
  assert.equal(callIdKind(`${CallIdPrefix.verifyRead}_abc`), 'verifyRead');
  assert.equal(callIdKind(`${CallIdPrefix.askText}_abc`), 'askText');
  assert.equal(callIdKind(`${CallIdPrefix.ask}_abc`), 'ask');
  assert.equal(callIdKind('call_abc'), 'ordinary');

  const base = {
    reviewModel: false, askTurn: false, verifyPending: false, fixAttempted: false,
    repairPending: false, repairAttempted: false, answeringAsk: false, settle: false,
    emitText: false, hasPendingOps: false,
  };
  assert.equal(turnPhaseOf({ ...base, verifyPending: true }), 'verify');
  assert.equal(turnPhaseOf({ ...base, verifyPending: true, fixAttempted: true, repairPending: true }), 'repair');
  assert.equal(turnPhaseOf({ ...base, repairPending: true, answeringAsk: true, settle: true }), 'settle');
  assert.equal(turnPhaseOf({ ...base, settle: true, emitText: true }), 'settle');
  assert.equal(turnPhaseOf({ ...base, emitText: true }), 'emit-text');
  assert.equal(turnPhaseOf({ ...base }), 'plan');
});

/* -------------------------------- history --------------------------------- */

test('undo targets land only what was confirmed and legacy records keep working', () => {
  resetHistory();
  const a = { kind: 'update', path: 'a.js', hunks: [] } as any;
  const b = { kind: 'update', path: 'b.js', hunks: [] } as any;
  rememberApplied('patch text', [a, b]);
  recordLandings('patch text', [{ id: 'call_1', ops: [a] }]);
  assert.deepEqual(landingFor('patch text', 'call_1')!.map((o) => o.path), ['a.js']);
  confirmLanded('patch text', [a]);
  const last = lastConfirmed()!;
  assert.equal(last.landedOutcome, 'partial');
  assert.deepEqual(undoTargets(last).ops.map((o) => o.path), ['a.js']);
  assert.equal(undoTargets({ ...last, landedOutcome: undefined, landed: undefined }).outcome, 'all');
  assert.deepEqual(
    parseIntent(normalizeText('undo')).ops.map((o: any) => o.path),
    ['a.js'],
    'the chat undo uses the landed subset from the shared rule',
  );
  resetHistory();
});

/* -------------------------------- resolve --------------------------------- */

test('selecting all occurrences emits one replaceAll op, not N+1 conflicting ops', () => {
  const root = repo({ 'lib/repeat.js': 'drop();\nkeep();\ndrop();\nkeep();\ndrop();\n' });
  const op = parseIntent(normalizeText('replace "drop();" with "throw new Error();" in lib/repeat.js')).ops[0];
  const res = resolveUnresolved([op], { opts: { root, repoSearch: true } });
  const q = res.questions[0]!;
  const allIndex = q.options.findIndex((o) => o.value?.all === true);
  assert.ok(allIndex >= 0);
  const picks = new Map([[0, q.options.map((_, i) => i)]]);
  const out = applySelections([op], res.questions, picks);
  assert.equal(out.ops.length, 1);
  assert.equal(out.ops[0]!.replaceAll, true);
});

/* ------------------------------- verifyOps -------------------------------- */

test('verifyOps checks added/written content instead of mere existence', () => {
  const writeOp = { kind: 'write', path: 'x.js', content: 'new body\n' } as any;
  const ok = verifyOps([writeOp], new Map([['x.js', ['new body']]]));
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.confirmed, ['x.js']);
  const bad = verifyOps([writeOp], new Map([['x.js', ['other body']]]));
  assert.equal(bad.confirmed.length, 0);
  assert.match(bad.problems[0]!.reason, /does not match/);

  const addOp = { kind: 'add', path: 'y.js', content: 'fresh\n' } as any;
  assert.deepEqual(verifyOps([addOp], new Map([['y.js', ['fresh']]])).confirmed, ['y.js']);
  assert.equal(verifyOps([addOp], new Map([['y.js', ['stale']]])).problems.length, 1);
});

/* -------------------------------- feedback -------------------------------- */

test('feedback does not offer a re-read recovery when there is no read tool', () => {
  const failure = { reason: 'not_found', content: 'Error: oldString not found in file' };
  const insight = analyzeFailure(failure, { canRead: false, canAsk: false });
  assert.equal(insight.action, 'none');
  assert.match(insight.rationale, /no read tool/);
  const withRead = analyzeFailure(failure, { canRead: true, canAsk: false });
  assert.equal(withRead.action, 'reread');
});

/* --------------------------------- verdict -------------------------------- */

test('a success message echoing code is not misread as a failure', () => {
  const ok = readVerdict({ content: 'Updated src/x.ts\n+const invalid = true;\n-const error = false;' }, 'edit', 'c1', 'edit');
  assert.equal(ok.verdict, 'ok');
  const failed = readVerdict({ content: 'Error: oldString not found in file\n+const invalid = true;' }, 'edit', 'c2', 'edit');
  assert.equal(failed.verdict, 'failed');
  assert.equal(failed.reason, 'not_found');
});

/* --------------------------------- parsing -------------------------------- */

test('a pathless SEARCH/REPLACE block is kept unresolved for content resolution', () => {
  const parsed = parseAny(normalizeText('<<<<<<< SEARCH\nconst old = 1;\n=======\nconst older = 1;\n>>>>>>> REPLACE'));
  assert.equal(parsed.format, 'search-replace');
  assert.equal(parsed.ops.length, 1);
  assert.equal(parsed.ops[0]!.unresolved, true);
  assert.equal(parsed.ops[0]!.path, null);
});

test('hunkOld/hunkNew memoize per hunk and invalidate when changes grow', () => {
  const hunk: any = {
    changes: [{ type: 'ctx', text: 'a' }, { type: 'del', text: 'b' }],
    header: null, startOld: null, startNew: null,
  };
  assert.equal(hunkOld(hunk), 'a\nb');
  assert.equal(hunkNew(hunk), 'a');
  // Adding a line changes only the new-text projection; the old text is intact.
  hunk.changes.push({ type: 'add', text: 'c' });
  assert.equal(hunkOld(hunk), 'a\nb');
  assert.equal(hunkNew(hunk), 'a\nc');
  // Deleting another line changes the old-text projection.
  hunk.changes.push({ type: 'del', text: 'd' });
  assert.equal(hunkOld(hunk), 'a\nb\nd');
  assert.equal(hunkNew(hunk), 'a\nc');
});

test('an existing extension-less file is a replace target, not a directory', () => {
  const root = tempDir('thaum-make-');
  writeFileSync(join(root, 'Makefile'), 'all:\n\techo hi\n');
  const intent = parseReplace('replace "echo hi" with "echo bye" in Makefile', root);
  assert.equal(intent!.ops[0]!.path, 'Makefile');
  assert.equal((intent!.ops[0] as any).scope, undefined);
  const dirIntent = parseReplace('replace "x" with "y" in missingdir', root);
  assert.equal(dirIntent!.ops[0]!.path, null);
  assert.deepEqual((dirIntent!.ops[0] as any).scope, { dir: 'missingdir' });
});

/* ------------------------------- normalize -------------------------------- */

test('normalize caches rule tables without changing output', () => {
  const a = builtinRules();
  const b = builtinRules();
  assert.notEqual(a, b, 'callers still get their own array');
  assert.deepEqual(a.map((r) => r.name), b.map((r) => r.name));
  const custom = [{ match: '^> ', replace: '', name: 'x' }];
  const c1 = customRules(custom);
  const c2 = customRules(custom);
  assert.deepEqual(c1.map((r) => r.name), ['x']);
  assert.deepEqual(c2.map((r) => r.name), ['x']);
  const messy = 'Sure!\n```diff\n  > --- a/x.js   \n  > +++ b/x.js\n  > @@ -1 +1 @@\n  > -old  \n  > +new\n```';
  assert.equal(normalizeText(messy).text, normalizeText(messy).text);
});

/* ------------------------------ truncation -------------------------------- */

test('isTruncated keeps matching tail markers and rejects ordinary brackets', () => {
  assert.equal(isTruncated('const a = arr[0];'), false);
  assert.equal(isTruncated('value = (a + b)'), false);
  assert.equal(isTruncated('x < y > z'), false);
  assert.equal(isTruncated('lines\n... [truncated]\n'), true);
  assert.equal(isTruncated('shown ... (3 more lines)'), true);
  assert.equal(isTruncated('output ... (2 additional lines)'), true);
  assert.equal(isTruncated('<truncated>'), true);
  assert.equal(isTruncated('data [output truncated: 10 lines]'), true);
});

/* ----------------------------- tool adapter ------------------------------- */

test('the local-scan bash channel quotes its payload as one printf argument', () => {
  const tools = [
    { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
  ];
  const call = buildDirectToolCall({ kind: 'grep', values: { pattern: 'SYMBOLIC_CONTEXT_WINDOW', root: ROOT } }, tools, []);
  assert.equal(call!.name, 'bash');
  const cmd = String(call!.args.command);
  assert.ok(cmd.startsWith("printf '%s\\n' '"), `unexpected channel command: ${cmd.slice(0, 40)}`);
  assert.match(cmd, /local scan for "SYMBOLIC_CONTEXT_WINDOW"/);

  const hostile = "x'; touch /tmp/pwned; echo '";
  const sneaky = buildDirectToolCall({ kind: 'grep', values: { pattern: hostile, root: ROOT } }, tools, []);
  const sneakyCmd = String(sneaky!.args.command);
  assert.ok(sneakyCmd.includes("'\\''"), 'single quotes in the payload are escaped, never closing the argument');
  assert.ok(!sneakyCmd.includes(`'${hostile}'`));
});

/* ---------------------------------- apply --------------------------------- */

test('the apply lock is never stolen while its pid is alive or the lock is unreadable', () => {
  const root = repo({ 'x.js': 'const a = 1;\n' });
  mkdirSync(join(root, '.thaum'), { recursive: true });
  const op: any = {
    kind: 'update', path: 'x.js',
    hunks: [{ changes: [{ type: 'del', text: 'const a = 1;' }, { type: 'add', text: 'const a = 2;' }], header: null, startOld: null, startNew: null }],
  };
  writeFileSync(join(root, '.thaum', 'lock'), String(process.pid));
  assert.throws(() => applyOpsToDisk([op], { root }), /another apply is running/);
  writeFileSync(join(root, '.thaum', 'lock'), '');
  assert.throws(() => applyOpsToDisk([op], { root }), /another apply is running/);
});

/* ---------------------------------- config -------------------------------- */

test('X-Symbolic-Root can narrow but never widen a configured root', () => {
  const base = tempDir('thaum-root-');
  const sub = join(base, 'sub');
  const outside = resolve(base, '..', 'outside-root');
  assert.equal(mergeRequestConfig({ root: base } as any, { 'x-symbolic-root': sub }).root, resolve(sub));
  assert.equal(mergeRequestConfig({ root: base } as any, { 'x-symbolic-root': outside }).root, base);
  assert.equal(mergeRequestConfig({ root: '' } as any, { 'x-symbolic-root': sub }).root, sub);
});

/* --------------------------------- memory --------------------------------- */

test('recalling or describing memory never creates a session entry', () => {
  resetMemory();
  assert.deepEqual(recall('ghost'), []);
  assert.equal(memorySize('ghost'), 0);
  remember({ kind: 'fact', text: 'kept', session: 'real' });
  assert.equal(memorySize('real'), 1);
  assert.equal(memorySize('ghost'), 0);
  resetMemory();
});

/* -------------------------------- metrics --------------------------------- */

test('the pending ledger exposes an explicit take/flush state', () => {
  resetMetrics();
  assert.equal(ledgerState().pending, 0);
  assert.equal(shouldFlush(), false);
  record('response', { format: 'update' });
  assert.equal(ledgerState().pending, 1);
  const rows = takePending();
  assert.equal(rows.length, 1);
  assert.equal(ledgerState().pending, 0);
  assert.equal(ledgerState().dropped, 0);
  resetMetrics();
});

/* ------------------------------ shell policy ------------------------------ */

test('inline-code shell flags with attached quotes are refused', () => {
  const cfg: any = { root: process.cwd(), shellPolicy: 'on', shellOpaqueAllow: 'node,python' };
  const attached = shellVerdict("node -e'console.log(1)'", cfg);
  assert.ok(attached, 'attached-quote -e must not slip through');
  const requireFlag = shellVerdict('node --require=./x.js app.js', cfg);
  assert.ok(requireFlag);
  const allowed = shellVerdict('node scripts/build.js', cfg);
  assert.equal(allowed, null);
});

test('maskSecret reveals nothing about the matched secret', () => {
  assert.equal(maskSecret('sk-abcdefgh12345678'), '***');
  assert.equal(maskSecret('shh'), '***');
});

/* ------------------------------- ask turns -------------------------------- */

const QUESTION_TOOL = {
  type: 'function',
  function: {
    name: 'question',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' }, header: { type: 'string' },
              options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } } } },
              multiple: { type: 'boolean' },
            },
            required: ['question', 'header', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
};
const EDIT_TOOL = {
  type: 'function',
  function: {
    name: 'edit',
    parameters: {
      type: 'object',
      properties: { path: {}, oldString: {}, newString: {}, replaceAll: {} },
      required: ['path', 'oldString', 'newString'],
    },
  },
};
const PATHLESS_A = ['@@ -1,3 +1,3 @@', ' const alpha = 1;', '-const shared = 2;', '+const shared = 20;', ' const omega = 3;'].join('\n');
const pathlessB = (token: string) => ['@@ -1,3 +1,3 @@', ' const alpha = 1;', `-const ${token} = 2;`, `+const ${token} = 9;`, ' const omega = 3;'].join('\n');

test('an old answered question does not hijack a later turn', () => {
  resetPending();
  const root = repo({
    'src/a.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
    'src/b.js': 'const alpha = 1;\nconst shared = 2;\nconst omega = 3;\n',
  });
  const runtime = { root, repoSearch: true };
  const asked = decide({ model: 'symbolic-edit', messages: [{ role: 'user', content: PATHLESS_A }], tools: [QUESTION_TOOL, EDIT_TOOL] }, runtime);
  assert.equal(asked.meta.format, 'ask');
  const askCall = asked.toolCalls[0];
  const callMessage = { role: 'assistant', content: null, tool_calls: [{ id: askCall.id, type: 'function', function: { name: askCall.name, arguments: JSON.stringify(askCall.args) } }] };
  const answer = {
    role: 'tool', tool_call_id: askCall.id,
    content: `User has answered your questions: "${(askCall.args as any).questions[0].question}"="src/b.js".`,
  };
  const answerTurn = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: PATHLESS_A }, callMessage, answer],
    tools: [QUESTION_TOOL, EDIT_TOOL],
  }, runtime);
  assert.equal(answerTurn.meta.format, 'ask-answer');

  // A later unrelated diff arrives: the answered question must not be replayed.
  const laterRoot = repo({ 'src/new.js': 'const alpha = 1;\nconst token = 2;\nconst omega = 3;\n' });
  const later = decide({
    model: 'symbolic-edit',
    messages: [
      { role: 'user', content: PATHLESS_A },
      callMessage,
      { role: 'tool', tool_call_id: askCall.id, content: 'Asked 1 question' },
      { role: 'user', content: pathlessB('token') },
    ],
    tools: [QUESTION_TOOL, EDIT_TOOL],
  }, { root: laterRoot, repoSearch: true });
  assert.notEqual(later.meta.format, 'ask-answer');
  assert.notEqual(later.meta.format, 'ask-clarify');
  assert.equal(later.toolCalls[0].name, 'edit');
  assert.equal(later.toolCalls[0].args.path, 'src/new.js');
  resetPending();
});

/* --------------------------------- server --------------------------------- */

test('cross-origin browser requests without an API key are refused; ops must be arrays', async () => {
  const root = tempDir('thaum-server-');
  const server = createAppServer({ log: false, root, port: 0, host: '127.0.0.1' });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res(undefined)));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const evil = await fetch(`${base}/health`, { headers: { origin: 'http://evil.example' } });
    assert.equal(evil.status, 403);
    const local = await fetch(`${base}/health`, { headers: { origin: 'http://localhost:3000' } });
    assert.equal(local.status, 200);
    const badOps = await fetch(`${base}/reverse`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: 'not-an-array' }),
    });
    assert.equal(badOps.status, 400);
  } finally {
    await new Promise((res) => server.close(() => res(undefined)));
  }
});

/* ---------------------------------- MCP ----------------------------------- */

test('MCP answers malformed requests with -32600 and negotiates a known protocol version', () => {
  const mcp = join(ROOT, 'dist', 'src', 'mcp.js');
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1 }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: 'bogus' } }),
  ].join('\n');
  const result = spawnSync(process.execPath, [mcp], { input: `${input}\n`, encoding: 'utf8', cwd: ROOT });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const first = lines.find((m) => m.id === 1);
  assert.equal(first.error.code, -32600);
  const second = lines.find((m) => m.id === 2);
  assert.equal(second.result.protocolVersion, '2024-11-05');
});

/* ---------------------------------- CLI ----------------------------------- */

test('--print-config redacts the API key', () => {
  const cli = join(ROOT, 'dist', 'src', 'cli.js');
  const secret = 'super-secret-api-key-value';
  const result = spawnSync(process.execPath, [cli, '--print-config'], {
    encoding: 'utf8', cwd: ROOT, env: { ...process.env, SYMBOLIC_API_KEY: secret },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(secret), 'the secret must not appear in output');
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.config.apiKey, '***');
});
