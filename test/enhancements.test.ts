import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
// A clean repository root: a path containing non-ASCII characters cannot be
// sent in an HTTP header, and the developer checkout lives under one.
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'thaum-enh-root-'));
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseIntent, helpFor } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';
import { buildStateSnapshot, describeState } from '../src/state.js';
import {
  requestPhaseOf, PHASE_DESCRIPTIONS, REQUEST_PHASES,
} from '../src/turn-phase.js';
import { decide } from '../src/respond.js';
import { resetPending, rememberPending } from '../src/pending.js';
import { resetHistory, rememberApplied, confirmApplied } from '../src/history.js';
import { resetMemory, remember } from '../src/memory.js';
import { resetDialogue, dialogueState } from '../src/dialogue.js';
import { buildDirectToolCall, planCalls } from '../src/tool-adapter.js';
import { grepRepo, globRepo, scanRepo } from '../src/resolve.js';
import { createAppServer } from '../src/server.js';
import { packageRoot } from '../src/paths.js';

const run = (s: string) => parseIntent(normalizeText(s));

test('help <topic> narrows to the matching section', () => {
  const full = run('help');
  assert.match(full.reply!, /Accepted: unified diff/);
  const undo = run('help undo');
  assert.match(undo.reply!, /undo/);
  assert.doesNotMatch(undo.reply!, /Accepted: unified diff/);
  assert.match(helpFor('help zzz-nothing'), /No help section matches/);
});

test('grep parses quoted patterns, path scope and include globs', () => {
  const quoted = run('grep for "timeout: 60" in src/');
  assert.equal(quoted.intent, 'grep');
  assert.deepEqual(quoted.directTool!.values, { pattern: 'timeout: 60', path: 'src/' });

  const globbed = run('grep for TODO in src/**/*.ts');
  assert.equal(globbed.intent, 'grep');
  assert.deepEqual(globbed.directTool!.values, { pattern: 'TODO', include: 'src/**/*.ts' });

  const both = run('grep for FIXME include "*.ts" in src/');
  assert.deepEqual(both.directTool!.values, { pattern: 'FIXME', path: 'src/', include: '*.ts' });

  const bare = run('grep for TODO');
  assert.deepEqual(bare.directTool!.values, { pattern: 'TODO' });
});

test('read accepts line ranges as direct tool values', () => {
  const range = run('read src/a.js lines 10-20');
  assert.equal(range.intent, 'read-file');
  assert.deepEqual(range.directTool!.values, { path: 'src/a.js', offset: 10, limit: 11 });
  const one = run('read src/a.js line 7');
  assert.deepEqual(one.directTool!.values, { path: 'src/a.js', offset: 7 });
  const plain = run('read src/a.js');
  assert.deepEqual(plain.directTool!.values, { path: 'src/a.js' });
});

test('read ranges forward offset/limit to a schema that declares them', () => {
  const tools = [{
    type: 'function',
    function: {
      name: 'read',
      parameters: {
        type: 'object',
        properties: { path: {}, offset: {}, limit: {} },
        required: ['path'],
      },
    },
  }];
  const values = run('read src/a.js lines 10-20').directTool!.values;
  const call = buildDirectToolCall({ kind: 'read', values }, tools, []);
  assert.deepEqual(call!.args, { path: 'src/a.js', offset: 10, limit: 11 });
});

test('append creates an end-of-file update op expressed by the patch tool', () => {
  const one = run('append "tail();" to src/a.js');
  assert.equal(one.intent, 'append-file');
  const op = one.ops[0];
  assert.equal(op.kind, 'update');
  assert.equal(op.path, 'src/a.js');
  const hunk = op.kind === 'update' ? op.hunks[0]! : null;
  assert.equal(hunk!.atEof, true);
  assert.deepEqual(hunk!.changes, [{ type: 'add', text: 'tail();' }]);

  const block = run('append to src/b.ts with content:\nline one\nline two');
  const opB = block.ops[0];
  assert.equal(opB.kind, 'update');
  const changes = opB.kind === 'update' ? opB.hunks[0]!.changes : [];
  assert.deepEqual(changes.map((c) => c.text), ['line one', 'line two']);

  const patchTool = [{
    type: 'function',
    function: { name: 'patch', parameters: { type: 'object', properties: { patchText: {} }, required: ['patchText'] } },
  }];
  const plan = planCalls(one.ops, patchTool, {});
  assert.equal(plan.calls.length, 1);
  const text = String((plan.calls[0]!.args as Record<string, unknown>).patchText);
  assert.match(text, /^\*\*\* Begin Patch/);
  assert.match(text, /\*\*\* End of File/);
});

test('request phase vocabulary is explicit and maps formats', () => {
  assert.equal(REQUEST_PHASES.length, Object.keys(PHASE_DESCRIPTIONS).length);
  assert.equal(requestPhaseOf('ask', 'tools'), 'ask');
  assert.equal(requestPhaseOf('api-sync', 'tools'), 'ask');
  assert.equal(requestPhaseOf('verify-repair', 'tools'), 'verify');
  assert.equal(requestPhaseOf('repair-read', 'tools'), 'repair');
  assert.equal(requestPhaseOf('terminal', 'text'), 'settle');
  assert.equal(requestPhaseOf('nl:undo', 'tools'), 'undo');
  assert.equal(requestPhaseOf('nl:help', 'text'), 'intent');
  assert.equal(requestPhaseOf('no-project', 'text'), 'blocked');
  assert.equal(requestPhaseOf('repair-failed', 'text'), 'error');
  assert.equal(requestPhaseOf('unknown', 'tools'), 'plan');
});

test('decisions carry a phase and the dialogue folds it into state', () => {
  resetDialogue();
  const sessionId = 'phase-session';
  const result = decide({
    model: 'symbolic-edit',
    messages: [{ role: 'user', content: 'help' }],
  }, { sessionId });
  assert.equal(result.meta.phase, 'intent');
  const state = dialogueState(sessionId);
  assert.equal(state.lastPhase, 'intent');
  assert.equal(state.lastFormat, 'nl:help');
});

test('state snapshot gathers every state machine and describes itself', () => {
  resetPending();
  resetHistory();
  resetMemory();
  resetDialogue();
  const sessionId = 'state-session';
  remember({ kind: 'fact', text: 'uses postgres', session: sessionId });
  rememberPending({
    id: 'sym_ask_state',
    ops: [],
    questions: [{ kind: 'file', header: 'Which file', question: 'Pick', options: [], multiple: false }],
    payload: 'x',
    source: 'test',
  });
  rememberApplied('patch-state', [{
    kind: 'update',
    path: 'src/a.ts',
    hunks: [{ changes: [{ type: 'del', text: 'a' }, { type: 'add', text: 'b' }], header: null, startOld: null, startNew: null }],
  }]);
  confirmApplied('patch-state');

  const snap = buildStateSnapshot({ sessionId, variant: 'high' });
  assert.equal(snap.session, sessionId);
  assert.equal(snap.machines.turn.current, 'unknown');
  assert.equal(snap.machines.pending.open, 1);
  assert.equal(snap.machines.pending.records[0]!.state, 'open');
  assert.deepEqual([...snap.machines.pending.states], ['open', 'answered', 'dismissed', 'expired']);
  assert.ok(snap.machines.pending.transitions.some((t) => t.from === 'absent' && t.event === 'rememberPending' && t.to === 'open'));
  assert.ok(snap.machines.pending.transitions.some((t) => t.from === 'open' && t.event === 'ttl' && t.to === 'expired'));
  assert.equal(snap.machines.memory.size, 1);
  assert.equal(snap.machines.history.entries.length, 1);
  assert.equal(snap.machines.history.entries[0]!.status, 'confirmed');
  assert.equal(snap.config.gates.verify, true);
  const text = describeState(snap);
  assert.match(text, /pending: 1 open/);
  assert.match(text, /7 transitions/);
  assert.match(text, /history: 1 patch/);
  assert.match(text, /dial: high/);
});

test('buildDirectToolCall forwards read ranges and honors a missing root', () => {
  const readTools = [{
    type: 'function',
    function: {
      name: 'read',
      parameters: { type: 'object', properties: { path: {}, offset: {}, limit: {} }, required: ['path'] },
    },
  }];
  const missingRoot = buildDirectToolCall({ kind: 'read', values: { path: 'a.ts' } }, readTools, [], { rootUnavailable: true });
  assert.equal(missingRoot!.name, 'read');
});

test('local grep/glob fallbacks are bounded, filename-aware and root-fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thaum-fallback-'));
  writeFileSync(join(dir, 'a.ts'), 'const TODO = 1;\nconst keep = 2;\n');
  writeFileSync(join(dir, 'b.ts'), 'const TODO = 3;\nconst more = 4;\n');
  writeFileSync(join(dir, 'c.md'), '# docs\nconst TODO = 5;\n');

  const grep = grepRepo('TODO', { root: dir, repoSearchMaxFiles: 50 });
  assert.equal(grep.hits.length, 3);
  assert.deepEqual(grep.hits.map((h) => h.path), ['a.ts', 'b.ts', 'c.md']);

  const glob = globRepo('*.ts', { root: dir });
  assert.deepEqual(glob.files, ['a.ts', 'b.ts']);

  const scan = scanRepo(['const TODO = 1;'], { root: dir });
  assert.equal(scan.hits.get('const TODO = 1;')!.length, 1);

  const tools = [
    { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
  ];
  const grepCall = buildDirectToolCall({ kind: 'grep', values: { pattern: 'TODO', path: 'a.ts' } }, tools, [], { root: dir });
  assert.match(String(grepCall!.args.command), /local scan for "TODO" — 1 file\(s\)/);
  const globCall = buildDirectToolCall({ kind: 'glob', values: { pattern: '*.ts' } }, tools, [], { root: dir });
  assert.match(String(globCall!.args.command), /local glob scan for "\*\.ts" — 2 file\(s\)/);
  const blocked = buildDirectToolCall({ kind: 'grep', values: { pattern: 'TODO' } }, tools, [], { rootUnavailable: true });
  assert.match(String(blocked!.args.command), /unavailable: no project directory/);
});

let server: import('node:http').Server;
let baseUrl = '';

test('HTTP /state, /ui and X-Symbolic-Phase surface the new machinery', async () => {
  server = createAppServer({ log: false, port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    const state: any = await (await fetch(`${baseUrl}/state?session=demo`)).json();
    assert.equal(state.session, 'demo');
    assert.ok(Array.isArray(state.machines.turn.phases));
    assert.ok(state.machines.turn.phases.includes('plan'));

    const uiRes = await fetch(`${baseUrl}/ui`);
    assert.match(uiRes.headers.get('content-type') || '', /text\/html/);
    assert.match(uiRes.headers.get('content-security-policy') || '', /default-src 'self'/);
    const html = await uiRes.text();
    assert.match(html, /State machines/);
    assert.match(html, /\/state\?session=/);
    assert.doesNotMatch(html, /https?:\/\/(?!127\.0\.0\.1|localhost)/);

    const root: any = await (await fetch(`${baseUrl}/`)).json();
    assert.equal(root.ui, '/ui');
    assert.equal(root.state, '/state');
    assert.ok(root.endpoints.includes('GET /state'));

    const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-symbolic-root': TEST_ROOT },
      body: JSON.stringify({
        model: 'symbolic-edit',
        messages: [{ role: 'user', content: 'help' }],
      }),
    });
    assert.equal(chatRes.headers.get('x-symbolic-phase'), 'intent');
    const chat: any = await chatRes.json();
    assert.equal(chat.choices[0].finish_reason, 'stop');
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});

test('CLI `thaum state --json` reports the state machines', () => {
  const cli = join(packageRoot(), 'dist', 'src', 'cli.js');
  const res = spawnSync(process.execPath, [cli, 'state', '--session', 'cli-demo', '--json'], {
    encoding: 'utf8',
    cwd: packageRoot(),
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.session, 'cli-demo');
  assert.ok(parsed.machines.history.states.includes('confirmed'));
  const text = spawnSync(process.execPath, [cli, 'state', '--session', 'cli-demo'], {
    encoding: 'utf8',
    cwd: packageRoot(),
  });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /turn: phase=/);
});
