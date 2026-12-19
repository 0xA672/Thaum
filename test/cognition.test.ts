import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSemantic, resolveCoreferenceText, buildSemanticFrame } from '../src/semantic.js';
import {
  appendDialogueEvent, dialogueState, dialogueEvents, dialogueEventCount,
  discourseContext, foldDialogueState, resetDialogue,
} from '../src/dialogue.js';
import { decide } from '../src/respond.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

test('semantic frame records entities, constraints and explicit evidence', () => {
  const frame = parseSemantic('replace all "foo" with "bar" in src/**/*.ts');
  assert.equal(frame.version, 1);
  assert.equal(frame.intent, 'replace-text');
  assert.ok(frame.entities.some((e) => e.kind === 'glob' && e.value === 'src/**/*.ts'));
  assert.ok(frame.entities.some((e) => e.kind === 'text' && e.role === 'old' && e.value === 'foo'));
  assert.ok(frame.entities.some((e) => e.kind === 'text' && e.role === 'new' && e.value === 'bar'));
  assert.ok(frame.constraints.some((c) => c.kind === 'replaceAll'));
  assert.ok(frame.constraints.some((c) => c.kind === 'scope'));
  assert.ok(frame.confidence.some((e) => e.source === 'parseIntent' && e.kind === 'explicit'));
});

test('Chinese constrained reuse request parses references, exclusion and proposed intent', () => {
  const text = '把刚才修改的那个函数也应用到另一个文件里，不过不要改测试';
  const frame = parseSemantic(text);
  assert.equal(frame.intent, 'reuse-previous-edit');
  assert.ok(frame.references.some((r) => r.kind === 'previous-edit'));
  assert.ok(frame.references.some((r) => r.kind === 'previous-target'));
  assert.ok(frame.constraints.some((c) => c.kind === 'exclude' && c.target === 'tests'));
  assert.ok(frame.confidence.some((e) => e.kind === 'hypothesis'));
});

test('coreference resolves demonstratives against the dialogue context only when proven', () => {
  const context = { sessionId: 's', turn: 2, lastIntent: 'read-file', lastTargets: ['src/a.ts'] };
  const en = resolveCoreferenceText('read it', context);
  assert.equal(en.text, 'read src/a.ts');
  assert.ok(en.references.some((r) => r.resolvedTo === 'src/a.ts'));
  const zh = resolveCoreferenceText('读刚才那个', context);
  assert.equal(zh.text, 'read src/a.ts');

  const unresolved = resolveCoreferenceText('read it', {});
  assert.equal(unresolved.text, 'read it', 'without a target the input is left untouched');
  assert.ok(unresolved.references.length > 0);
  assert.ok(unresolved.references.every((r) => !r.resolvedTo));
});

test('semantic checks strip the opencode @N@ tail before whole-message matching', () => {
  const context = { sessionId: 's', turn: 2, lastIntent: 'read-file', lastTargets: ['src/a.ts'] };
  assert.equal(resolveCoreferenceText('读刚才那个\n\n@1@', context).text, 'read src/a.ts');
  const frame = parseSemantic('读刚才那个\n\n@2@', {}, context);
  assert.equal(frame.text, '读刚才那个');
  assert.equal(frame.resolvedText, 'read src/a.ts');
  const replaced = parseSemantic('replace "a" with "b" in src/a.ts\n\n@3@');
  assert.equal(replaced.intent, 'replace-text');
  assert.ok(replaced.entities.some((e) => e.kind === 'path' && e.value === 'src/a.ts'));
});

test('dialogue state is an event-sourced fold over immutable events', () => {
  resetDialogue();
  const session = 'dialogue-fold';
  assert.equal(dialogueState(session).turn, 0);
  assert.equal(dialogueState(session).phase, 'idle');

  const frame1 = parseSemantic('read src/a.ts');
  appendDialogueEvent(session, {
    input: 'read src/a.ts',
    frame: frame1,
    decision: {
      mode: 'tools', format: 'nl:read-file', intent: 'read-file',
      ops: 1, targets: ['src/a.ts'], outcome: 'ok',
    },
  });
  const frame2 = parseSemantic('replace "a" with "b"');
  appendDialogueEvent(session, {
    input: 'replace "a" with "b"',
    frame: frame2,
    decision: {
      mode: 'tools', format: 'ask', intent: 'replace-text', ops: 1, targets: [],
      outcome: 'ask',
      question: { headers: ['Which file'], options: ['src/a.ts', 'src/b.ts'] },
    },
  });

  const state = dialogueState(session);
  assert.equal(state.turn, 2);
  assert.equal(state.phase, 'clarifying');
  assert.equal(state.lastIntent, 'replace-text');
  assert.deepEqual(state.lastTargets, []);
  assert.deepEqual(state.lastQuestion?.options, ['src/a.ts', 'src/b.ts']);
  assert.equal(state.counts['read-file'], 1);
  assert.equal(state.counts['replace-text'], 1);
  // Folding the same log yields the exact same state.
  assert.deepEqual(foldDialogueState(dialogueEvents(session), session), state);
  const ctx = discourseContext(session);
  assert.equal(ctx.sessionId, session);
  assert.equal(ctx.turn, 2);
  assert.deepEqual(ctx.lastQuestion?.headers, ['Which file']);
});

test('dialogue log is bounded deterministically', () => {
  resetDialogue();
  const session = 'dialogue-bound';
  const frame = parseSemantic('read src/a.ts');
  for (let i = 0; i < 70; i += 1) {
    appendDialogueEvent(session, {
      input: `read src/${i}.ts`,
      frame,
      decision: {
        mode: 'tools', format: 'nl:read-file', intent: 'read-file',
        ops: 1, targets: [`src/${i}.ts`], outcome: 'ok',
      },
    });
  }
  assert.equal(dialogueEventCount(session), 64);
  const state = dialogueState(session);
  assert.equal(state.turn, 64);
  assert.deepEqual(state.lastTargets, ['src/69.ts']);
});

test('decide resolves "read it" from the previous dialogue turn and attaches the semantic frame', () => {
  resetDialogue();
  const TOOLS = [{
    type: 'function',
    function: {
      name: 'read',
      parameters: { type: 'object', properties: { path: {} }, required: ['path'] },
    },
  }];
  const sessionId = 'respond-coref';
  const first = decide({
    model: 'symbolic-edit',
    tools: TOOLS,
    messages: [{ role: 'user', content: 'read src/a.ts' }],
  }, { sessionId });
  assert.equal(first.mode, 'tools');
  assert.equal(first.toolCalls[0]!.name, 'read');
  assert.equal((first.toolCalls[0]!.args as any).path, 'src/a.ts');
  assert.equal((first.meta.semantic as any)?.intent, 'read-file');

  const second = decide({
    model: 'symbolic-edit',
    tools: TOOLS,
    messages: [
      { role: 'user', content: 'read src/a.ts' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_read', type: 'function', function: { name: 'read', arguments: '{"path":"src/a.ts"}' } }] },
      { role: 'tool', tool_call_id: 'call_read', content: '1: const a = 1;' },
      { role: 'user', content: 'read it' },
    ],
  }, { sessionId });
  assert.equal(second.mode, 'tools');
  assert.equal(second.toolCalls[0]!.name, 'read');
  assert.equal((second.toolCalls[0]!.args as any).path, 'src/a.ts');
  const frame = second.meta.semantic as any;
  assert.equal(frame.text, 'read it');
  assert.ok(frame.references.some((r: any) => r.resolvedTo === 'src/a.ts'));
  resetDialogue();
});

test('buildSemanticFrame works from an already-parsed intent result', () => {
  const intent = parseIntent(normalizeText('delete file src/x.ts'));
  const frame = buildSemanticFrame('delete file src/x.ts', intent);
  assert.equal(frame.intent, 'delete-file');
  assert.ok(frame.entities.some((e) => e.kind === 'path' && e.value === 'src/x.ts'));
});

test('buildSemanticFrame and decide strip the opencode @N@ tail', () => {
  const intent = parseIntent(normalizeText('delete file src/x.ts\n\n@4@'));
  const frame = buildSemanticFrame('delete file src/x.ts\n\n@4@', intent);
  assert.equal(frame.text, 'delete file src/x.ts');
  assert.equal(frame.intent, 'delete-file');
  assert.ok(frame.entities.some((e) => e.kind === 'path' && e.value === 'src/x.ts'));

  resetDialogue();
  const TOOLS = [{
    type: 'function',
    function: {
      name: 'read',
      parameters: { type: 'object', properties: { path: {} }, required: ['path'] },
    },
  }];
  const sessionId = 'respond-tail';
  const result = decide({
    model: 'symbolic-edit',
    tools: TOOLS,
    messages: [{ role: 'user', content: 'read src/a.ts\n\n@5@' }],
  }, { sessionId });
  assert.equal(result.mode, 'tools');
  const decided = result.meta.semantic as any;
  assert.equal(decided.text, 'read src/a.ts');
  assert.equal(decided.intent, 'read-file');
  assert.equal(dialogueState(sessionId).lastInput, 'read src/a.ts');
  resetDialogue();
});
