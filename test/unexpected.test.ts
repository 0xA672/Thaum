import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unexpectedReply, serverErrorReply } from '../src/unexpected.js';

function repoWithConfig(): string {
  const root = mkdtempSync(join(tmpdir(), 'thaum-unexpected-'));
  mkdirSync(join(root, '.pi', 'agent'), { recursive: true });
  writeFileSync(join(root, 'opencode.json'), JSON.stringify({
    providers: {
      openai: { name: 'OpenAI', models: { 'gpt-5': { name: 'GPT-5' } } },
      anthropic: { name: 'Anthropic', models: { 'claude-sonnet-4': { name: 'Claude Sonnet 4' } } },
    },
  }));
  return root;
}

test('unexpectedReply is English by default, honest, and names known model families', () => {
  const root = repoWithConfig();
  const text = unexpectedReply({
    what: 'server internal error',
    detail: 'cannot read state file',
    opts: { root },
    messages: [{ role: 'system', content: 'You are opencode.' }],
  });
  assert.match(text, /Uh, I don't know what just happened/);
  assert.match(text, /something is definitely off/);
  assert.match(text, /What I know is: cannot read state file/);
  assert.match(text, /\/model/);
  assert.match(text, /connectionist AI/);
  for (const family of ['GPT', 'Claude', 'Gemini', 'DeepSeek', 'Qwen', 'GLM', 'Kimi']) {
    assert.match(text, new RegExp(family));
  }
  assert.match(text, /Harness detected: opencode/);
  assert.match(text, /openai\/gpt-5/);
  assert.match(text, /anthropic\/claude-sonnet-4/);
});

test('unexpectedReply without details says what it does not know', () => {
  const text = unexpectedReply();
  assert.match(text, /I don't know what just happened/);
  assert.match(text, /don't have the cause yet/);
  assert.match(text, /won't make it up/);
  assert.match(text, /\/model/);
});

test('unexpectedReply uses Chinese when i18n=zhcn or the user prose is Chinese', () => {
  const configured = unexpectedReply({ detail: 'boom', opts: { i18n: 'zhcn' } });
  assert.match(configured, /额，我不知道具体发生了什么/);
  assert.match(configured, /我掌握的信息是：boom/);
  const byUser = unexpectedReply({ detail: 'boom', userText: '这个命令为什么突然失败了？' });
  assert.match(byUser, /额，我不知道具体发生了什么/);
  assert.match(byUser, /\/model/);
  const diffChinese = unexpectedReply({
    detail: 'boom',
    userText: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-// 中文注释\n+// 另一个中文注释\n',
  });
  assert.match(diffChinese, /I don't know what just happened/, 'Chinese inside a diff must not switch the reply language');
});

test('serverErrorReply carries only the clipped error detail and config advice', () => {
  const root = repoWithConfig();
  const long = `boom ${'x'.repeat(400)}`;
  const text = serverErrorReply(new Error(long), { root });
  assert.match(text, /server internal error/);
  assert.match(text, /What I know is: boom/);
  assert.ok(text.length < 2000, 'fallback stays bounded');
  assert.match(text, /openai\/gpt-5/);
  const zh = serverErrorReply(new Error('boom'), { root, i18n: 'zhcn' });
  assert.match(zh, /服务内部错误/);
  assert.match(zh, /我掌握的信息是：boom/);
});
