// Reply-language policy.
//
// Replies are English by default. Chinese is used only when:
//   1. the explicit i18n config is `zhcn` (thaum.json / SYMBOLIC_I18N), or
//   2. the user's actual prose request is in Chinese — Chinese text inside a
//      pasted diff, code fence, inline code, URL or log line does not count.
//
// The detector is deterministic and conservative: it strips non-prose regions
// first, then checks for Chinese function words, question punctuation, Chinese
// imperative openers, or a Chinese-dominant prose line.

import type { Opts } from './types.js';

export type ReplyLocale = 'en' | 'zhcn';

export function normalizeLocale(value: unknown): ReplyLocale {
  const v = String(value ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (v === 'zhcn' || v === 'zh-cn' || v === 'zh' || v === 'cn' || v === 'chinese') return 'zhcn';
  return 'en';
}

export function configuredLocale(opts: Opts = {}): ReplyLocale {
  if (opts.i18n !== undefined && opts.i18n !== null && String(opts.i18n).trim()) {
    return normalizeLocale(opts.i18n);
  }
  const env = process.env.SYMBOLIC_I18N;
  if (env !== undefined && String(env).trim()) return normalizeLocale(env);
  return 'en';
}

function stripInlineCode(line: string): string {
  return line
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ');
}

function isDiffStart(line: string): boolean {
  return /^(?:diff --git |--- (?:[ab]\/|dev\/null|\S+\.[A-Za-z0-9]+)|@@\s+-\d)/.test(line)
    || /^\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/.test(line)
    || /^<<<<<<< SEARCH\b/.test(line);
}

function isDiffLine(line: string): boolean {
  if (!line.trim()) return true;
  if (/^(?:diff --git |index [0-9a-f]+\.\.|--- |\+\+\+ |@@ |\*\*\* |<<<<<<< |=======|>>>>>>> )/.test(line)) return true;
  if (/^[ +\-]/.test(line)) return true;
  return false;
}

function isLogLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^(?:at\s+\S+\s+\(|Caused by:|Traceback \(most recent call last\)|File ".*", line \d+)/.test(t)) return true;
  if (/^(?:\[\d{2}:\d{2}:\d{2}\]|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b)/i.test(t)) return true;
  if (/^[A-Za-z0-9_./\\:-]+:\d+:\d+:\s*(?:error|warning)\b/i.test(t)) return true;
  return false;
}

/**
 * Return only the user's prose request: fenced code, unified/begin/search-replace
 * diffs, log/stack-trace lines and inline code are removed so Chinese comments
 * or log payloads cannot flip the reply language.
 */
export function proseOnly(input: unknown): string {
  let text = String(input ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/@\d+@\s*$/, '');
  const lines = text.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  let inDiff = false;
  let inSearch = false;
  let inBeginPatch = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/g, '');
    const trimmed = line.trim();
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!fence) { fence = marker; continue; }
      if (fence === marker) { fence = null; continue; }
    }
    if (fence) continue;
    if (/^\*\*\* Begin Patch\b/.test(trimmed)) { inBeginPatch = true; inDiff = true; continue; }
    if (/^\*\*\* End Patch\b/.test(trimmed)) { inBeginPatch = false; inDiff = false; continue; }
    if (/^<<<<<<< SEARCH\b/.test(trimmed)) { inSearch = true; inDiff = true; continue; }
    if (/^>>>>>>> REPLACE\b/.test(trimmed)) { inSearch = false; inDiff = false; continue; }
    if (inBeginPatch || inSearch) continue;
    if (!inDiff && isDiffStart(trimmed)) { inDiff = true; continue; }
    if (inDiff) {
      if (!trimmed) continue;
      if (isDiffLine(line)) continue;
      if (/^\[?File:\s*/.test(trimmed)) continue;
      // An ordinary prose line ends the diff block unless it still looks like a
      // hunk body line (handled above).
      inDiff = false;
    }
    if (!trimmed) { out.push(''); continue; }
    if (isLogLine(line)) continue;
    // Skip lines that are obviously source code (heavy punctuation, no prose).
    const withoutCode = stripInlineCode(line).trim();
    if (!withoutCode) continue;
    if (/[{};]\s*$/.test(withoutCode) && !/[\u3400-\u9fff]/.test(withoutCode)) continue;
    out.push(withoutCode);
  }
  return out.join('\n').trim();
}

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/g;
const HAN_FUNCTION_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|和|与|或|请|帮|把|将|在|是|有|不|要|能|会|用|我|你|他|她|它|这|那|哪|谁|什么|怎么|如何|为什么|哪些|哪里|这个|那个|一下|然后|并且|或者|一个|可以|需要|应该|不要|没有|不是|如果|但是|因为|所以|已经|正在|用于|关于)/;
const HAN_IMPERATIVE_START = /^(?:请|帮|把|将|给|看|读|写|改|创建|删除|运行|执行|解释|说明|总结|翻译|压缩|配置|设置|检查|修复|添加|新增|移除|替换|搜索|查找|列出|显示|打开|保存|测试)/;
const ASCII_WORD_RE = /[A-Za-z]{2,}/g;
const HAN_QUESTION_RE = /(?:什么|为什么|怎么|如何|哪(?:里|个|些)?|谁|是否|能不能|可不可以|请问|吗|呢|[?？])/;

/** True only when the cleaned prose looks like a Chinese request, not a diff/log. */
export function isChineseProse(input: unknown): boolean {
  const prose = proseOnly(input);
  if (!prose) return false;
  const han = (prose.match(HAN_RE) || []).length;
  if (!han) return false;
  const latin = (prose.match(ASCII_WORD_RE) || []).length;
  const hasZhPunct = /[？。！，；：]/.test(prose);
  if (HAN_FUNCTION_RE.test(prose) || hasZhPunct && /[？。！]/.test(prose)) return true;
  if (HAN_IMPERATIVE_START.test(prose)) return true;
  // Dominant Chinese prose without function words (e.g. a short Chinese title).
  return han >= 2 && han >= latin;
}

/**
 * True when the user is actually asking a question in Chinese prose. An
 * imperative reuse/edit instruction ("把刚才的修改应用到另一个文件") is not a
 * question, so semantic intent inference can still classify it.
 */
export function isChineseQuestionProse(input: unknown): boolean {
  const prose = proseOnly(input);
  if (!prose || !isChineseProse(prose)) return false;
  return HAN_QUESTION_RE.test(prose);
}

/** The locale the user's own request appears to be written in. */
export function inputLocale(input: unknown): ReplyLocale {
  return isChineseProse(input) ? 'zhcn' : 'en';
}

/**
 * Resolve the reply locale: explicit `i18n=zhcn` config wins; otherwise the
 * user's actual prose language decides; everything else is English.
 */
export function replyLocale(opts: Opts = {}, userText?: unknown): ReplyLocale {
  if (configuredLocale(opts) === 'zhcn') return 'zhcn';
  if (userText !== undefined && isChineseProse(userText)) return 'zhcn';
  return 'en';
}

export function isZhReply(opts: Opts = {}, userText?: unknown): boolean {
  return replyLocale(opts, userText) === 'zhcn';
}

/** Pick the English or Chinese variant by locale. */
export function pickLocale<T>(locale: ReplyLocale, values: { en: T; zhcn: T }): T {
  return locale === 'zhcn' ? values.zhcn : values.en;
}
