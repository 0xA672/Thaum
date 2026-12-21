import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  discoverModelSwitch, formatModelSwitchAdvice, modelSwitchAdvice,
} from '../src/harness.js';
import { parseIntent } from '../src/intents.js';
import { normalizeText } from '../src/normalize.js';

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

test('opencode is detected from the system prompt and its config models are listed', () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-harness-'));
  write(root, 'opencode.json', JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    model: 'anthropic/claude-sonnet-4',
    providers: {
      anthropic: {
        name: 'Anthropic',
        settings: { apiKey: 'do-not-print-this-secret' },
        models: { 'claude-sonnet-4': { modelID: 'claude-sonnet-4', name: 'Claude Sonnet 4' } },
      },
      symbolic: {
        name: 'Symbolic (local, no model)',
        settings: { baseURL: 'http://127.0.0.1:44088/v1', apiKey: 'symbolic-local' },
        models: { 'symbolic-edit': { modelID: 'symbolic-edit', name: 'Symbolic Edit' } },
      },
    },
  }, null, 2));
  const messages = [{ role: 'system', content: 'You are opencode build agent.\n<env>Working directory: ' + root + '</env>' }];
  const reply = parseIntent(normalizeText('explain how this parser works'), { root, messages }).reply || '';
  assert.match(reply, /Harness detected: opencode/);
  assert.match(reply, /Models available in your config: anthropic\/claude-sonnet-4/);
  assert.match(reply, /Use `\/model` to switch/);
  assert.match(reply, /current: anthropic\/claude-sonnet-4/);
  assert.equal(reply.includes('do-not-print-this-secret'), false, 'apiKey values are never printed');
});

test('pi models.json in home is discovered without reading secret values', () => {
  const home = mkdtempSync(join(tmpdir(), 'thaum-home-'));
  const root = mkdtempSync(join(tmpdir(), 'thaum-root-'));
  write(home, '.pi/agent/models.json', JSON.stringify({
    $schema: 'https://pi.dev/schemas/models.schema.json',
    providers: {
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        api: 'openai-completions',
        apiKey: 'sk-secret-value',
        models: [{ id: 'gpt-5', name: 'GPT-5', reasoning: true }],
      },
      symbolic: {
        baseUrl: 'http://127.0.0.1:44088/v1',
        api: 'openai-completions',
        apiKey: 'symbolic-local',
        models: [{ id: 'symbolic-edit', name: 'Symbolic Edit' }],
      },
    },
  }));
  const messages = [{ role: 'system', content: 'You are pi coding agent.' }];
  const info = discoverModelSwitch({
    root, home, messages, env: { DEEPSEEK_API_KEY: 'sk-deepseek-secret' },
  });
  assert.equal(info.harness.id, 'pi');
  assert.equal(info.connectionistModels.length, 1);
  assert.equal(info.connectionistModels[0]!.provider, 'openai');
  assert.equal(info.connectionistModels[0]!.id, 'gpt-5');
  assert.ok(info.providersDetected.includes('OpenAI GPT'));
  assert.ok(info.providersDetected.includes('DeepSeek'));
  assert.ok(info.envPresent.includes('DEEPSEEK_API_KEY'));
  const advice = formatModelSwitchAdvice(info);
  assert.match(advice, /Harness detected: pi/);
  assert.match(advice, /openai\/gpt-5/);
  assert.match(advice, /values hidden/);
  assert.equal(advice.includes('sk-secret-value'), false);
  assert.equal(advice.includes('sk-deepseek-secret'), false);
});

test('without a readable model config the advice still recommends recognizable connectionist families', () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-empty-'));
  const home = mkdtempSync(join(tmpdir(), 'thaum-empty-home-'));
  const advice = modelSwitchAdvice({ root, harnessHome: home });
  assert.match(advice, /could not tell which harness/);
  assert.match(advice, /\/model/);
  for (const name of ['GPT', 'Claude', 'Gemini', 'DeepSeek', 'Qwen', 'GLM', 'Kimi']) {
    assert.match(advice, new RegExp(name));
  }
});

test('out-of-scope replies include the dynamic advice', () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-oos-'));
  write(root, 'opencode.json', JSON.stringify({
    providers: { google: { name: 'Google', models: { 'gemini-2.5-pro': { name: 'Gemini 2.5 Pro' } } } },
  }));
  const reply = parseIntent(normalizeText('write a poem about cats'), {
    root,
    messages: [{ role: 'system', content: 'You are opencode.' }],
  }).reply || '';
  assert.match(reply, /beyond this symbolic engine/);
  assert.match(reply, /Harness detected: opencode/);
  assert.match(reply, /google\/gemini-2\.5-pro/);
  assert.match(reply, /\/model/);
});

test('harness config cache re-reads changed config files', () => {
  const root = mkdtempSync(join(tmpdir(), 'thaum-harness-cache-'));
  const file = join(root, 'opencode.json');
  write(root, 'opencode.json', JSON.stringify({
    providers: { openai: { name: 'OpenAI', models: { 'gpt-a': { name: 'GPT A' } } } },
  }));
  const first = discoverModelSwitch({
    root, home: mkdtempSync(join(tmpdir(), 'thaum-harness-cache-home-')),
    messages: [{ role: 'system', content: 'You are opencode.' }], env: {},
  });
  assert.ok(first.connectionistModels.some((m) => m.id === 'gpt-a'));
  writeFileSync(file, JSON.stringify({
    providers: {
      openai: { name: 'OpenAI', models: { 'gpt-a': { name: 'GPT A' }, 'gpt-b': { name: 'GPT B' } } },
    },
  }));
  const second = discoverModelSwitch({
    root, home: mkdtempSync(join(tmpdir(), 'thaum-harness-cache-home-')),
    messages: [{ role: 'system', content: 'You are opencode.' }], env: {},
  });
  assert.ok(second.connectionistModels.some((m) => m.id === 'gpt-b'), 'cache invalidates when config changes');
});
