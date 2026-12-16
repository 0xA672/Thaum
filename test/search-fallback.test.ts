import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDirectToolCall } from '../src/tool-adapter.js';

// A harness that exposes no grep tool gets a local scan, not a failure:
// the same bounded walk the resolver uses, reported through a bash or read
// channel.
//
// NOTE: Thaum's repo scanner enforces a minimum probe length (minProbeChars=8
// in resolve.ts) so that short words never become repository-wide probes. The
// tests below use patterns long enough to satisfy that guard.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const OPENCODE_TOOLS = [
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: {} }, required: ['path'] } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: {} }, required: ['command'] } } },
];

test('a grep request with no grep tool degrades to a local scan in the bash channel', () => {
  const notes: string[] = [];
  const pattern = 'SYMBOLIC_CONTEXT_WINDOW';
  const call = buildDirectToolCall({ kind: 'grep', values: { pattern, root: ROOT } }, OPENCODE_TOOLS, notes);
  assert.ok(call, 'the fallback must produce a call, not null');
  assert.equal(call!.name, 'bash');
  assert.match(String(call!.args.command), /local scan for "SYMBOLIC_CONTEXT_WINDOW"/);
});

test('a glob request with no glob tool degrades to a local scan in the bash channel', () => {
  const notes: string[] = [];
  const pattern = 'package.json';
  const call = buildDirectToolCall({ kind: 'glob', values: { pattern, root: ROOT } }, OPENCODE_TOOLS, notes);
  assert.ok(call, 'the fallback must produce a call, not null');
  assert.equal(call!.name, 'bash');
  assert.match(String(call!.args.command), /local glob scan for "package\.json"/);
});

test('a grep request with no text channel at all is a reported, not silent, failure', () => {
  const notes: string[] = [];
  const call = buildDirectToolCall({ kind: 'grep', values: { pattern: 'SYMBOLIC_CONTEXT_WINDOW', root: ROOT } }, [
    { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: {}, oldString: {}, newString: {} }, required: ['path', 'oldString', 'newString'] } } },
  ], notes);
  assert.equal(call, null);
  assert.ok(notes.length, 'the failure is reported, not silent');
});

test('a present grep tool still wins over the fallback', () => {
  const tools = [
    ...OPENCODE_TOOLS,
    { type: 'function', function: { name: 'grep', parameters: { type: 'object', properties: { pattern: {} }, required: ['pattern'] } } },
  ];
  const call = buildDirectToolCall({ kind: 'grep', values: { pattern: 'SYMBOLIC_CONTEXT_WINDOW', root: ROOT } }, tools, []);
  assert.equal(call!.name, 'grep');
});
