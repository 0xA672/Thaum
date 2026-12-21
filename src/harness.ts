// Harness detection and model-switch advice.
//
// When a request is beyond the symbolic engine, the reply tells the user to
// switch with `/model`. This module makes that advice concrete: it reads the
// harness identity from trusted system/developer messages, inspects the
// harness model config files that exist (project + common home locations), and
// lists the configured models without ever reading or printing apiKey values.
// It is deterministic lookup, not inference.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { replyLocale, type ReplyLocale } from './i18n.js';
import type { Opts } from './types.js';

// Bounded parse cache keyed by path + high-resolution mtime + size. Config
// files are read on every out-of-scope turn, but only re-parsed when changed.
const JSON_CONFIG_CACHE = new Map<string, { stamp: string; parsed: Record<string, any> | null }>();
const JSON_CONFIG_CACHE_MAX = 32;

function statStamp(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return null;
  }
}

export interface HarnessInfo {
  /** Stable id such as opencode, pi, claude-code, codex, cursor, unknown. */
  id: string;
  label: string;
  evidence: string[];
}

export interface HarnessModel {
  harness: string;
  provider: string;
  providerName: string;
  id: string;
  name: string;
  source: string;
  symbolic: boolean;
  reasoning?: boolean;
  current?: boolean;
}

export interface ModelSwitchInfo {
  harness: HarnessInfo;
  configFiles: string[];
  models: HarnessModel[];
  connectionistModels: HarnessModel[];
  symbolicModels: HarnessModel[];
  /** Known model families detected from config entries or provider env vars. */
  providersDetected: string[];
  /** Environment variable names that are set (never their values). */
  envPresent: string[];
}

export interface DiscoverOptions {
  root?: string | null;
  messages?: readonly unknown[];
  home?: string;
  env?: Record<string, string | undefined>;
}

interface ProviderFamily {
  label: string;
  env: readonly string[];
  match: RegExp;
}

const PROVIDER_FAMILIES: readonly ProviderFamily[] = [
  { label: 'OpenAI GPT', env: ['OPENAI_API_KEY'], match: /\b(?:openai|gpt|chatgpt|o1|o3|o4)\b/i },
  { label: 'Anthropic Claude', env: ['ANTHROPIC_API_KEY'], match: /\b(?:anthropic|claude)\b/i },
  { label: 'Google Gemini', env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'], match: /\b(?:google|gemini)\b/i },
  { label: 'DeepSeek', env: ['DEEPSEEK_API_KEY'], match: /\b(?:deepseek)\b/i },
  { label: 'Qwen', env: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'ALIBABA_CLOUD_API_KEY'], match: /\b(?:qwen|dashscope|alibaba)\b/i },
  { label: 'GLM', env: ['ZHIPUAI_API_KEY', 'GLM_API_KEY', 'ZHIPU_API_KEY'], match: /\b(?:glm|zhipu)\b/i },
  { label: 'Kimi', env: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'], match: /\b(?:kimi|moonshot)\b/i },
];

const FAMILY_ADVICE = 'GPT (OpenAI), Claude (Anthropic), Gemini (Google), DeepSeek, Qwen, GLM and Kimi';

const HARNESS_LABELS: Record<string, string> = {
  opencode: 'opencode',
  pi: 'pi',
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  cursor: 'Cursor',
  cline: 'Cline',
  aider: 'Aider',
  'gemini-cli': 'Gemini CLI',
  unknown: 'unknown harness',
};

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      const c = content as Record<string, unknown>;
      if (Array.isArray(c.content)) return contentText(c.content);
      return String(c.text ?? c.content ?? '');
    }
    return '';
  }
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const p = part as Record<string, unknown>;
      if (Array.isArray(p.content)) return contentText(p.content);
      return String(p.text ?? p.content ?? '');
    })
    .filter(Boolean)
    .join('\n');
}

function trustedMessageTexts(messages: readonly unknown[] | undefined): string[] {
  const list = Array.isArray(messages) ? messages : [];
  const out: string[] = [];
  for (const raw of list) {
    const message = raw as Record<string, unknown> | null;
    const role = String(message?.role ?? '');
    if (role !== 'system' && role !== 'developer') continue;
    const text = contentText(message?.content);
    if (text) out.push(text);
  }
  return out;
}

function detectHarnessFromText(text: string): HarnessInfo | null {
  const checks: Array<[string, RegExp, string]> = [
    ['opencode', /\bopencode\b|@opencode\/ai/i, 'system prompt mentions opencode'],
    ['pi', /\bpi-coding-agent\b|@earendil-works\/pi\b|pi-ai\b|you are pi\b|\bpi coding agent\b/i, 'system prompt mentions pi'],
    ['claude-code', /\bclaude\s+code\b/i, 'system prompt mentions Claude Code'],
    ['codex', /\bcodex(?:\s+cli)?\b/i, 'system prompt mentions Codex'],
    ['cursor', /\bcursor\b/i, 'system prompt mentions Cursor'],
    ['cline', /\bcline\b/i, 'system prompt mentions Cline'],
    ['aider', /\baider\b/i, 'system prompt mentions Aider'],
    ['gemini-cli', /\bgemini\s+cli\b/i, 'system prompt mentions Gemini CLI'],
  ];
  for (const [id, re, evidence] of checks) {
    if (re.test(text)) return { id, label: HARNESS_LABELS[id] ?? id, evidence: [evidence] };
  }
  return null;
}

function stripJsonNoise(raw: string): string {
  const text = raw.replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonFile(path: string): Record<string, any> | null {
  const stamp = statStamp(path);
  if (!stamp) return null;
  const cached = JSON_CONFIG_CACHE.get(path);
  if (cached && cached.stamp === stamp) return cached.parsed;
  let parsed: Record<string, any> | null = null;
  try {
    const raw = readFileSync(path, 'utf8');
    const value = JSON.parse(stripJsonNoise(raw));
    parsed = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    parsed = null;
  }
  if (JSON_CONFIG_CACHE.size >= JSON_CONFIG_CACHE_MAX && !JSON_CONFIG_CACHE.has(path)) {
    const oldest = JSON_CONFIG_CACHE.keys().next().value;
    if (oldest !== undefined) JSON_CONFIG_CACHE.delete(oldest);
  }
  JSON_CONFIG_CACHE.set(path, { stamp, parsed });
  return parsed;
}

function readTextFile(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

function candidateConfigPaths(harness: string, root: string | null, home: string): Array<{ path: string; harness: string }> {
  const out: Array<{ path: string; harness: string }> = [];
  const add = (path: string, id: string): void => {
    if (!out.some((p) => p.path === path)) out.push({ path, harness: id });
  };
  const want = (id: string): boolean => harness === 'unknown' || harness === id;
  if (want('opencode')) {
    if (root) {
      add(join(root, 'opencode.json'), 'opencode');
      add(join(root, 'opencode.jsonc'), 'opencode');
      add(join(root, '.opencode', 'opencode.json'), 'opencode');
      add(join(root, '.opencode', 'opencode.jsonc'), 'opencode');
    }
    add(join(home, '.config', 'opencode', 'opencode.json'), 'opencode');
    add(join(home, '.config', 'opencode', 'opencode.jsonc'), 'opencode');
  }
  if (want('pi')) {
    if (root) {
      add(join(root, 'models.json'), 'pi');
      add(join(root, '.pi', 'models.json'), 'pi');
      add(join(root, '.pi', 'agent', 'models.json'), 'pi');
    }
    add(join(home, '.pi', 'agent', 'models.json'), 'pi');
    add(join(home, '.pi', 'models.json'), 'pi');
  }
  if (want('claude-code')) {
    if (root) add(join(root, '.claude', 'settings.json'), 'claude-code');
    add(join(home, '.claude', 'settings.json'), 'claude-code');
    add(join(home, '.claude.json'), 'claude-code');
  }
  if (want('codex')) {
    if (root) add(join(root, '.codex', 'config.toml'), 'codex');
    add(join(home, '.codex', 'config.toml'), 'codex');
  }
  return out;
}

function providerEntries(config: Record<string, any>): Array<{ id: string; data: Record<string, any> }> {
  const container = config.providers ?? config.provider;
  if (!container || typeof container !== 'object' || Array.isArray(container)) return [];
  return Object.entries(container)
    .filter(([, value]) => value && typeof value === 'object' && !Array.isArray(value))
    .map(([id, value]) => ({ id, data: value as Record<string, any> }));
}

function isSymbolicProvider(providerId: string, provider: Record<string, any>): boolean {
  const text = `${providerId} ${String(provider.name ?? '')} ${String(provider.package ?? provider.npm ?? '')}`;
  if (/symbolic/i.test(text)) return true;
  const settings = provider.settings ?? provider.options ?? {};
  const base = String(settings.baseURL ?? settings.baseUrl ?? provider.baseUrl ?? provider.baseURL ?? '');
  return /(?:127\.0\.0\.1|localhost):44088\b/.test(base) || /(?:127\.0\.0\.1|localhost):8787\b/.test(base);
}

function readModelsFromConfig(config: Record<string, any>, harness: string, source: string): HarnessModel[] {
  const out: HarnessModel[] = [];
  const current = typeof config.model === 'string'
    ? config.model
    : typeof config.defaultModel === 'string' ? config.defaultModel : null;
  const add = (providerId: string, provider: Record<string, any>, id: string, data: Record<string, any>): void => {
    if (!id) return;
    const providerName = String(provider.name ?? providerId);
    const fullRef = `${providerId}/${id}`;
    out.push({
      harness,
      provider: providerId,
      providerName,
      id,
      name: String(data.name ?? data.modelID ?? id),
      source,
      symbolic: isSymbolicProvider(providerId, provider),
      ...(typeof data.reasoning === 'boolean' ? { reasoning: data.reasoning } : {}),
      ...(current === fullRef || current === id || current === providerId ? { current: true } : {}),
    });
  };
  for (const { id: providerId, data: provider } of providerEntries(config)) {
    const models = provider.models;
    if (Array.isArray(models)) {
      for (const raw of models) {
        if (!raw || typeof raw !== 'object') continue;
        const m = raw as Record<string, any>;
        const id = String(m.id ?? m.modelID ?? m.model ?? '');
        add(providerId, provider, id, m);
      }
    } else if (models && typeof models === 'object') {
      for (const [key, raw] of Object.entries(models)) {
        const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : {};
        const id = String(m.modelID ?? m.id ?? key);
        add(providerId, provider, id, m);
      }
    }
  }
  return out;
}

function readModelsFromToml(text: string, harness: string, source: string): HarnessModel[] {
  const out: HarnessModel[] = [];
  const lines = text.split(/\r?\n/);
  let section = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const heading = /^\[(.+)\]$/.exec(line);
    if (heading) { section = heading[1]!.trim(); continue; }
    const kv = /^(model|model_id|default_model)\s*=\s*"([^"]+)"/.exec(line);
    if (!kv) continue;
    const ref = kv[2]!;
    const slash = ref.indexOf('/');
    const provider = slash > 0 ? ref.slice(0, slash) : (section || 'codex');
    const id = slash > 0 ? ref.slice(slash + 1) : ref;
    out.push({
      harness, provider, providerName: provider, id, name: id, source,
      symbolic: /symbolic/i.test(provider), current: true,
    });
  }
  return out;
}

function readHarnessConfig(harness: string, path: string): { models: HarnessModel[]; parsed: boolean } {
  if (!existsSync(path)) return { models: [], parsed: false };
  if (path.endsWith('.toml')) {
    const text = readTextFile(path);
    if (text === null) return { models: [], parsed: false };
    return { models: readModelsFromToml(text, harness, path), parsed: true };
  }
  const config = readJsonFile(path);
  if (!config) return { models: [], parsed: false };
  if (harness === 'claude-code') {
    const model = typeof config.model === 'string' ? config.model : '';
    if (!model) return { models: [], parsed: true };
    const slash = model.indexOf('/');
    const provider = slash > 0 ? model.slice(0, slash) : 'claude';
    const id = slash > 0 ? model.slice(slash + 1) : model;
    return {
      models: [{
        harness, provider, providerName: provider, id, name: id, source: path,
        symbolic: /symbolic/i.test(provider), current: true,
      }],
      parsed: true,
    };
  }
  return { models: readModelsFromConfig(config, harness, path), parsed: true };
}

function harnessFromConfig(candidates: Array<{ path: string; harness: string }>): HarnessInfo | null {
  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue;
    const config = candidate.path.endsWith('.toml') ? null : readJsonFile(candidate.path);
    if (candidate.harness === 'pi') {
      if (config && (String(config.$schema ?? '').includes('pi.dev') || Array.isArray(config.providers?.symbolic?.models) || Object.values(config.providers ?? {}).some((p: any) => p && typeof p.api === 'string'))) {
        return { id: 'pi', label: 'pi', evidence: [`config ${candidate.path}`] };
      }
      continue;
    }
    if (candidate.harness === 'opencode') {
      if (config && (config.providers || config.provider || String(config.$schema ?? '').includes('opencode'))) {
        return { id: 'opencode', label: 'opencode', evidence: [`config ${candidate.path}`] };
      }
      continue;
    }
    return { id: candidate.harness, label: HARNESS_LABELS[candidate.harness] ?? candidate.harness, evidence: [`config ${candidate.path}`] };
  }
  return null;
}

/** Discover the harness identity, config files and available models. */
export function discoverModelSwitch(options: DiscoverOptions = {}): ModelSwitchInfo {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const rootRaw = options.root ? String(options.root) : '';
  const root = rootRaw ? resolve(rootRaw) : null;

  let harness: HarnessInfo | null = null;
  const evidence: string[] = [];
  for (const text of trustedMessageTexts(options.messages)) {
    const hit = detectHarnessFromText(text);
    if (hit) {
      harness = hit;
      evidence.push(...hit.evidence);
      break;
    }
  }
  const candidates = candidateConfigPaths(harness?.id ?? 'unknown', root, home);
  if (!harness) {
    const fromConfig = harnessFromConfig(candidates);
    if (fromConfig) {
      harness = fromConfig;
      evidence.push(...fromConfig.evidence);
    }
  } else {
    // Add config evidence for the detected harness when present.
    for (const candidate of candidates) {
      if (candidate.harness === harness.id && existsSync(candidate.path)) {
        evidence.push(`config ${candidate.path}`);
        break;
      }
    }
  }
  const resolvedHarness: HarnessInfo = harness
    ? { ...harness, evidence: [...new Set(evidence)] }
    : { id: 'unknown', label: HARNESS_LABELS.unknown, evidence: [] };

  const configFiles: string[] = [];
  const models: HarnessModel[] = [];
  const seen = new Set<string>();
  const paths = candidateConfigPaths(resolvedHarness.id, root, home);
  for (const candidate of paths) {
    if (!existsSync(candidate.path)) continue;
    const read = readHarnessConfig(candidate.harness, candidate.path);
    if (!read.parsed) continue;
    configFiles.push(candidate.path);
    for (const model of read.models) {
      const key = `${model.harness}:${model.provider}:${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(model);
    }
  }
  const symbolicModels = models.filter((m) => m.symbolic);
  const connectionistModels = models.filter((m) => !m.symbolic);

  const envPresent: string[] = [];
  const providersDetected = new Set<string>();
  const modelText = models.map((m) => `${m.provider} ${m.providerName} ${m.id} ${m.name}`).join('\n');
  for (const family of PROVIDER_FAMILIES) {
    const hasEnv = family.env.some((name) => {
      if (typeof env[name] === 'string' && env[name]) {
        envPresent.push(name);
        return true;
      }
      return false;
    });
    if (hasEnv || family.match.test(modelText)) providersDetected.add(family.label);
  }
  return {
    harness: resolvedHarness,
    configFiles,
    models,
    connectionistModels,
    symbolicModels,
    providersDetected: [...providersDetected],
    envPresent: [...new Set(envPresent)],
  };
}

function modelLabel(m: HarnessModel): string {
  return `${m.provider}/${m.id}`;
}

function listCap(items: string[], max = 8): string {
  const shown = items.slice(0, max);
  return `${shown.join(', ')}${items.length > max ? `, +${items.length - max} more` : ''}`;
}

/** Natural-language advice appended to beyond-engine / non-reasoning replies. */
export function formatModelSwitchAdvice(info: ModelSwitchInfo, locale: ReplyLocale = 'en'): string {
  const zh = locale === 'zhcn';
  const family = zh
    ? 'GPT（OpenAI）、Claude（Anthropic）、Gemini（Google）、DeepSeek、Qwen、GLM 和 Kimi'
    : FAMILY_ADVICE;
  const lines: string[] = [];
  if (info.harness.id !== 'unknown') {
    const proof = info.harness.evidence.length ? `${zh ? ' — ' : ' — '}${info.harness.evidence.slice(0, 2).join('; ')}` : '';
    lines.push(zh ? `检测到 harness：${info.harness.label}${proof}。` : `Harness detected: ${info.harness.label}${proof}.`);
  } else {
    lines.push(zh
      ? '我无法从对话或本地配置判断你正在使用哪个 harness。'
      : 'I could not tell which harness you are using from the conversation or local config.');
  }
  if (info.connectionistModels.length) {
    const current = info.connectionistModels.find((m) => m.current);
    lines.push(zh
      ? `配置中可用的模型：${listCap(info.connectionistModels.map(modelLabel))}${current ? `（当前：${modelLabel(current)}）` : ''}。`
      : `Models available in your config: ${listCap(info.connectionistModels.map(modelLabel))}${current ? ` (current: ${modelLabel(current)})` : ''}.`);
    lines.push(zh
      ? '用 `/model` 切换到这些联结主义模型来完成开放式推理、解释、总结或生成，然后再回来处理 diff、命令和精确算术。'
      : 'Use `/model` to switch to one of these connectionist models for open-ended reasoning, explanation, summarization or generation, then come back here for diffs, commands and exact arithmetic.');
  } else if (info.symbolicModels.length) {
    lines.push(zh
      ? `你的 harness 配置目前只列出了 Thaum 的符号模型：${listCap(info.symbolicModels.map(modelLabel))}（配置：${listCap(info.configFiles, 2)}）。`
      : `Your harness config only lists Thaum's symbolic model(s): ${listCap(info.symbolicModels.map(modelLabel))} (config: ${listCap(info.configFiles, 2)}).`);
    lines.push(zh
      ? `在 harness 配置中添加联结主义 provider，并用 \`/model\` 切换；不错的选择包括 ${family}。`
      : `Add a connectionist provider in your harness config and switch to it with \`/model\`; good choices include ${family}.`);
  } else if (info.configFiles.length) {
    lines.push(zh
      ? `我读取了 ${info.configFiles[0]}，但里面没有可解析的模型条目。`
      : `I read ${info.configFiles[0]} but found no readable model entries there.`);
    lines.push(zh
      ? `用 \`/model\` 在 harness 中选择一个联结主义模型；不错的选择包括 ${family}。`
      : `Use \`/model\` to pick a connectionist model in your harness; good choices include ${family}.`);
  } else {
    lines.push(zh
      ? '我在项目目录和已知的常见用户目录中没有找到 harness 模型配置（opencode.json、~/.config/opencode/opencode.json、~/.pi/agent/models.json、~/.claude/settings.json、~/.codex/config.toml）。'
      : 'I did not find a harness model config in the project or the common home locations I know (opencode.json, ~/.config/opencode/opencode.json, ~/.pi/agent/models.json, ~/.claude/settings.json, ~/.codex/config.toml).');
    lines.push(zh
      ? `用 \`/model\` 从你的 harness 中选择一个联结主义模型；不错的选择包括 ${family}。`
      : `Use \`/model\` to pick a connectionist model from your harness; good choices include ${family}.`);
  }
  if (info.providersDetected.length) {
    lines.push(zh
      ? `发现的 provider 线索（只有配置键/条目，值隐藏）：${info.providersDetected.join('、')}。`
      : `Provider hints I found (keys/entries only, values hidden): ${info.providersDetected.join(', ')}.`);
  } else if (info.envPresent.length) {
    lines.push(zh
      ? `检测到 API key 环境变量（值隐藏）：${info.envPresent.join('、')}。`
      : `Provider API-key environment variables present (values hidden): ${info.envPresent.join(', ')}.`);
  } else {
    lines.push(zh
      ? '我没有发现 provider 凭据或已配置的联结主义模型，因此无法为你指定具体模型——请用 `/model` 查看你的 harness 目录。'
      : 'I found no provider credentials or configured connectionist models, so I cannot name a specific model for you — use `/model` to see your harness catalog.');
  }
  return lines.join(zh ? '' : ' ');
}

/** Convenience wrapper used by intent replies, with optional root/messages/user text. */
export function modelSwitchAdvice(opts: Opts = {}, userText?: unknown): string {
  return formatModelSwitchAdvice(discoverModelSwitch({
    root: (opts.root ?? opts.projectRoot) ? String(opts.root ?? opts.projectRoot) : null,
    messages: Array.isArray(opts.messages) ? opts.messages : undefined,
    home: opts.harnessHome ? String(opts.harnessHome) : (opts.home ? String(opts.home) : undefined),
  }), replyLocale(opts, userText));
}
