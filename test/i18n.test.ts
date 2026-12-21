import test from 'node:test';
import assert from 'node:assert/strict';
import {
  configuredLocale, inputLocale, isChineseProse, normalizeLocale, proseOnly,
  replyLocale,
} from '../src/i18n.js';

test('default reply locale is English; i18n=zhcn forces Chinese', () => {
  assert.equal(configuredLocale({}), 'en');
  assert.equal(replyLocale({}, 'explain this parser'), 'en');
  assert.equal(configuredLocale({ i18n: 'zhcn' }), 'zhcn');
  assert.equal(configuredLocale({ i18n: 'zh-CN' }), 'zhcn');
  assert.equal(normalizeLocale('ZH_CN'), 'zhcn');
  assert.equal(replyLocale({ i18n: 'zhcn' }, 'explain this parser'), 'zhcn');
});

test('real Chinese requests select Chinese; diff/code/log Chinese does not', () => {
  assert.equal(inputLocale('帮我解释一下这个函数'), 'zhcn');
  assert.equal(inputLocale('这个文件是做什么的？'), 'zhcn');
  assert.equal(inputLocale('读 src/app.ts'), 'zhcn');
  assert.equal(replyLocale({}, '解释一下为什么这个测试失败'), 'zhcn');

  assert.equal(inputLocale('explain how this parser works'), 'en');
  assert.equal(inputLocale('read src/中文.txt'), 'en');
  const diff = [
    'Please review this diff:',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    '-// 中文注释：这是旧逻辑',
    '+// 中文注释：这是新逻辑',
    ' const x = 1;',
  ].join('\n');
  assert.equal(isChineseProse(diff), false);
  assert.equal(inputLocale(diff), 'en');
  const fenced = 'summarize this:\n```ts\n// 中文注释\nconst x = 1;\n```\nthanks';
  assert.equal(isChineseProse(fenced), false);
  const log = '2026-12-21 10:00:00 ERROR 中文日志输出失败\nplease check this';
  assert.equal(isChineseProse(log), false);
});

test('proseOnly removes diff, fenced code, inline code and logs', () => {
  const mixed = [
    'Fix this bug please:',
    '```ts',
    'const a = "中文";',
    '```',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1 +1 @@',
    '-// 中文',
    '+// 中文2',
    'INFO 中文日志',
    'and mention `中文变量` in the report',
  ].join('\n');
  const prose = proseOnly(mixed);
  assert.match(prose, /Fix this bug please/);
  assert.match(prose, /and mention/);
  assert.doesNotMatch(prose, /中文/);
});
