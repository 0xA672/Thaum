// Honest, slightly cute fallback for unexpected failures.
//
// An unexpected internal error must not pretend to be a normal refusal and must
// not invent a cause. This reply says plainly that something abnormal happened,
// states only the short detail we actually have, and points the user at the
// logs/input or a connectionist model via `/model` (preferring models found in
// the harness config when it is readable). English is the default; Chinese is
// used only when i18n=zhcn is configured or the triggering user prose is Chinese.

import { discoverModelSwitch, formatModelSwitchAdvice } from './harness.js';
import { replyLocale, type ReplyLocale } from './i18n.js';
import type { Opts } from './types.js';

export interface UnexpectedOptions {
  /** Short non-secret detail about what went wrong, if known. */
  detail?: string;
  /** Optional context label, e.g. "server internal error". */
  what?: string;
  opts?: Opts;
  messages?: readonly unknown[];
  /** The triggering user input, used only to detect Chinese prose. */
  userText?: string;
}

const KNOWN_FAMILIES = 'GPT, Claude, Gemini, DeepSeek, Qwen, GLM, Kimi';

function cleanDetail(detail: unknown): string {
  const text = String(detail ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

export function unexpectedReply(input: string | UnexpectedOptions = {}): string {
  const o: UnexpectedOptions = typeof input === 'string' ? { detail: input } : input;
  const opts = o.opts ?? {};
  const msgs = Array.isArray(opts.messages) ? (opts.messages as any[]) : [];
  const lastUser = [...msgs].reverse().find((m: any) => m?.role === 'user');
  const fallbackUserText = lastUser && typeof lastUser.content === 'string' ? lastUser.content : undefined;
  const locale: ReplyLocale = replyLocale(opts, o.userText ?? fallbackUserText);
  const detail = cleanDetail(o.detail);
  const whatZh = o.what === 'server internal error' ? '服务内部错误' : o.what;
  const what = whatZh ? `（${whatZh}）` : '';
  const whatEn = o.what ? ` (${o.what})` : '';
  const info = discoverModelSwitch({
    root: (opts.root ?? opts.projectRoot) ? String(opts.root ?? opts.projectRoot) : null,
    messages: Array.isArray(o.messages) ? o.messages : (Array.isArray(opts.messages) ? opts.messages : undefined),
    home: opts.harnessHome ? String(opts.harnessHome) : (opts.home ? String(opts.home) : undefined),
  });
  const advice = formatModelSwitchAdvice(info, locale);
  if (locale === 'zhcn') {
    const infoZh = detail
      ? `我掌握的信息是：${detail}。`
      : '我掌握的信息是：这次请求没有按正常流程走完，具体原因还没拿到；我不能凭空补全它。';
    return [
      `额，我不知道具体发生了什么${what}，但这肯定不正常。`,
      infoZh,
      '你要不自己看看日志或刚才的输入，或者用 `/model` 换个联结主义 AI 来解决——比如 GPT、Claude、Gemini、DeepSeek、Qwen、GLM、Kimi 这些知名模型里，挑你 harness 里可用的那个。',
      advice,
    ].join(' ');
  }
  const infoEn = detail
    ? `What I know is: ${detail}.`
    : "What I know is: this request did not finish normally and I don't have the cause yet; I won't make it up.";
  return [
    `Uh, I don't know what just happened${whatEn}, but something is definitely off.`,
    infoEn,
    `You might want to check the logs or your input yourself, or use \`/model\` to switch to a connectionist AI — one of the well-known models such as ${KNOWN_FAMILIES}, whichever your harness has available.`,
    advice,
  ].join(' ');
}

/** Known model families named in every unexpected fallback. */
export const UNEXPECTED_MODEL_FAMILIES = KNOWN_FAMILIES;

/** Build the message used for HTTP 500 responses. */
export function serverErrorReply(err: unknown, opts: Opts = {}): string {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return unexpectedReply({ what: 'server internal error', detail: message, opts });
}
