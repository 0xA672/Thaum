// Unified Semantic IR for natural-language input.
//
// Language understanding, symbolic reasoning and language generation are three
// separate problems. This module is the first one: it maps an input string (and
// the current discourse context) into a typed, serialisable SemanticFrame
// instead of letting every command branch parse ad-hoc regexes on its own.
//
// The parser is deliberately deterministic. It wraps the existing intent parser
// for actionable commands and layers structure on top:
//   - entities: paths, scopes, commands, URLs, patterns, quoted text;
//   - constraints: scope, replace-all, occurrence, exclusions ("do not touch
//     tests"), safety limits;
//   - references: demonstratives and anaphora ("刚才那个", "it", "another file")
//     resolved against the previous dialogue turn;
//   - evidence: every field says whether it came from explicit text, was
//     derived from the parsed operations, or is a hypothesis.
//
// No field is invented without evidence, and unresolved references stay
// unresolved instead of silently pointing at a guess.

import { parseIntent, type IntentResult } from './intents.js';
import { stripHarnessRef } from './normalize.js';
import type { Op, Opts } from './types.js';

export type EvidenceKind = 'explicit' | 'derived' | 'hypothesis';

/** Why the parser believes a field. `source` names the layer that produced it. */
export interface Evidence {
  source: string;
  kind: EvidenceKind;
  detail?: string;
  derivation?: string[];
}

export type EntityKind =
  | 'path'
  | 'directory'
  | 'glob'
  | 'command'
  | 'url'
  | 'query'
  | 'text'
  | 'number'
  | 'occurrence'
  | 'other';

/** A mention of a real-world or repository object. */
export interface EntityRef {
  kind: EntityKind;
  value: string;
  raw?: string;
  role?: string;
  unresolved?: boolean;
  evidence: Evidence[];
}

export type ConstraintKind =
  | 'scope'
  | 'replaceAll'
  | 'exclude'
  | 'path'
  | 'occurrence'
  | 'limit'
  | 'safety'
  | 'other';

/** A restriction the action must respect, separate from the action itself. */
export interface Constraint {
  kind: ConstraintKind;
  value?: string;
  target?: string;
  evidence: Evidence[];
}

export type ReferenceKind =
  | 'demonstrative'
  | 'previous-edit'
  | 'previous-target'
  | 'ordinal'
  | 'other';

/** An anaphoric mention, optionally resolved against the discourse context. */
export interface Reference {
  kind: ReferenceKind;
  surface: string;
  resolvedTo?: string;
  options?: string[];
  evidence: Evidence[];
}

/** The part of the dialogue state the semantic layer needs. */
export interface DiscourseContext {
  sessionId?: string;
  turn?: number;
  lastIntent?: string;
  lastTargets?: string[];
  lastQuestion?: { headers: string[]; options: string[] };
}

/** The one IR every language-understanding result enters. */
export interface SemanticFrame {
  version: 1;
  text: string;
  intent: string;
  entities: EntityRef[];
  constraints: Constraint[];
  references: Reference[];
  discourse: DiscourseContext;
  confidence: Evidence[];
  /** Input after resolved coreference, when a reference was replaced. */
  resolvedText?: string;
}

const ev = (source: string, kind: EvidenceKind = 'explicit', detail?: string, derivation?: string[]): Evidence => ({
  source,
  kind,
  ...(detail ? { detail } : {}),
  ...(derivation ? { derivation } : {}),
});

function addUniqueEntity(out: EntityRef[], item: EntityRef): void {
  const hit = out.find((e) => e.kind === item.kind && e.value === item.value && e.role === item.role);
  if (!hit) out.push(item);
}

function collectOps(ops: readonly Op[], entities: EntityRef[], constraints: Constraint[]): void {
  for (const op of ops || []) {
    const path = op.kind === 'move' ? op.to : op.path;
    if (path) {
      addUniqueEntity(entities, {
        kind: 'path',
        value: path,
        role: op.kind,
        unresolved: op.unresolved === true || op.path === null,
        evidence: [ev('ops', 'derived', `${op.kind} on ${path}`)],
      });
    }
    if (op.kind === 'move' && op.from) {
      addUniqueEntity(entities, {
        kind: 'path',
        value: op.from,
        role: 'from',
        evidence: [ev('ops', 'derived', 'move source')],
      });
    }
    if (op.scope !== undefined) {
      const scope = typeof op.scope === 'string'
        ? { kind: 'scope' as const, value: op.scope }
        : { kind: 'scope' as const, target: op.scope.glob || op.scope.dir || op.scope.path || 'repo' };
      constraints.push({ ...scope, evidence: [ev('ops', 'derived', `scope ${JSON.stringify(op.scope)}`)] });
      if (typeof op.scope === 'object') {
        if (op.scope.glob) {
          addUniqueEntity(entities, { kind: 'glob', value: op.scope.glob, role: 'scope', evidence: [ev('ops', 'derived', 'glob scope')] });
        }
        if (op.scope.dir) {
          addUniqueEntity(entities, { kind: 'directory', value: op.scope.dir, role: 'scope', evidence: [ev('ops', 'derived', 'directory scope')] });
        }
        if (op.scope.path) {
          addUniqueEntity(entities, { kind: 'path', value: op.scope.path, role: 'scope', evidence: [ev('ops', 'derived', 'path scope')] });
        }
      }
    }
    if (op.replaceAll === true) {
      constraints.push({ kind: 'replaceAll', evidence: [ev('ops', 'derived', 'operation replaces every occurrence')] });
    }
    if (op.askOccurrences === true) {
      constraints.push({ kind: 'occurrence', value: 'ask', evidence: [ev('ops', 'derived', 'repeated needle needs a choice')] });
    }
    if (op.kind === 'update') {
      for (const h of op.hunks || []) {
        if (!h || !Array.isArray(h.changes)) continue;
        const del = h.changes.filter((c) => c.type === 'del').map((c) => c.text).join('\n');
        const add = h.changes.filter((c) => c.type === 'add').map((c) => c.text).join('\n');
        if (del) {
          addUniqueEntity(entities, { kind: 'text', value: del, role: 'old', evidence: [ev('ops', 'derived', 'removed text')] });
        }
        if (add) {
          addUniqueEntity(entities, { kind: 'text', value: add, role: 'new', evidence: [ev('ops', 'derived', 'added text')] });
        }
      }
    }
  }
}

function collectDirectTool(
  direct: NonNullable<IntentResult['directTool']>,
  entities: EntityRef[],
  constraints: Constraint[],
): void {
  const { kind, values } = direct;
  const base = [ev('directTool', 'explicit', kind)];
  if (kind === 'bash') {
    if (values.command != null) {
      addUniqueEntity(entities, { kind: 'command', value: String(values.command), role: 'command', evidence: base });
    }
    if (values.url != null) {
      addUniqueEntity(entities, { kind: 'url', value: String(values.url), role: 'url', evidence: base });
    }
  } else if (kind === 'read') {
    if (values.path != null) {
      addUniqueEntity(entities, { kind: 'path', value: String(values.path), role: 'target', evidence: base });
    }
  } else if (kind === 'grep' || kind === 'glob') {
    if (values.pattern != null) {
      addUniqueEntity(entities, {
        kind: kind === 'glob' ? 'glob' : 'query',
        value: String(values.pattern),
        role: 'pattern',
        evidence: base,
      });
    }
    if (values.path != null) {
      addUniqueEntity(entities, { kind: 'directory', value: String(values.path), role: 'path', evidence: base });
    }
    if (values.include != null) {
      constraints.push({ kind: 'scope', value: String(values.include), evidence: base });
    }
  } else if (kind === 'webfetch') {
    if (values.url != null) {
      addUniqueEntity(entities, { kind: 'url', value: String(values.url), role: 'url', evidence: base });
    }
    if (values.format != null) {
      constraints.push({ kind: 'other', value: `format:${String(values.format)}`, evidence: base });
    }
  } else if (kind === 'websearch') {
    if (values.query != null) {
      addUniqueEntity(entities, { kind: 'query', value: String(values.query), role: 'query', evidence: base });
    }
  } else if (kind === 'todo') {
    if (values.todos != null) {
      addUniqueEntity(entities, {
        kind: 'other',
        value: typeof values.todos === 'string' ? values.todos : JSON.stringify(values.todos),
        role: 'todos',
        evidence: base,
      });
    }
  }
}

/** Detect constraints that are not represented by an operation yet. */
function detectConstraints(text: string, constraints: Constraint[]): void {
  const add = (c: Constraint) => {
    const hit = constraints.find((x) => x.kind === c.kind && x.value === c.value && x.target === c.target);
    if (!hit) constraints.push(c);
  };

  // "do not change tests" / "except tests" / "不要改测试"
  const excludeRe = /\b(?:do\s+not|don't|never|without|except(?:\s+for)?|excluding|not)\s+(?:touch(?:ing)?|chang(?:e|ing)|edit(?:ing)?|modify(?:ing)?|updat(?:e|ing))?\s*(?:the\s+)?(test(?:s|ing)?|spec(?:s|s?|ification)?|docs?|readme|lock ?files?)\b|(?:不要|别|不用|勿)(?:改|修改|动|编辑|碰)\s*(?:测试|test(?:s)?|specs?|文档|readme)/iu;
  const em = excludeRe.exec(text);
  if (em) {
    const rawTarget = (em[1] || em[2] || 'tests').toLowerCase();
    const target = /test|spec|测试/.test(rawTarget) ? 'tests'
      : /doc|readme|文档/.test(rawTarget) ? 'docs'
        : /lock/.test(rawTarget) ? 'lockfiles' : rawTarget;
    add({ kind: 'exclude', target, evidence: [ev('text', 'explicit', `exclusion phrase: ${em[0].slice(0, 60)}`)] });
  }

  const limit = /\b(?:only|first|limit|at most)\s+(\d{1,4})\b/i.exec(text) || /(?:只|最多|前)\s*(\d{1,4})\s*(?:个|处|次|行)?/u.exec(text);
  if (limit) {
    add({ kind: 'limit', value: limit[1], evidence: [ev('text', 'explicit', `limit phrase: ${limit[0]}`)] });
  }
}

function detectReferences(text: string): Reference[] {
  const out: Reference[] = [];
  const push = (ref: Reference) => {
    if (!out.some((r) => r.kind === ref.kind && r.surface === ref.surface)) out.push(ref);
  };

  // Previous edit / change / function (English and Chinese).
  const prevRe = /\b(?:the\s+)?(?:same|previous|last)\s+(?:edit|change|patch|diff|function)\b|\bwhat\s+you\s+(?:just\s+)?(?:changed|edited|applied)\b/gi;
  for (const m of text.matchAll(prevRe)) {
    push({ kind: 'previous-edit', surface: m[0], evidence: [ev('text', 'explicit', 'anaphoric previous-edit phrase')] });
  }
  const zhPrev = /刚才(?:修改|改过?|编辑过?|应用过?|那个|的)(?:那个|的)?(?:函数|文件|修改|编辑|补丁|diff)?/gu;
  for (const m of text.matchAll(zhPrev)) {
    if (m[0].length >= 2) {
      push({ kind: 'previous-edit', surface: m[0], evidence: [ev('text', 'explicit', '中文“刚才…”指代')] });
    }
  }

  // Another / other file or place.
  const otherRe = /\b(?:another|the\s+other|a\s+different)\s+(?:file|place|one)\b|(?:另一个|其他|别的)(?:文件|地方)?/giu;
  for (const m of text.matchAll(otherRe)) {
    push({ kind: 'previous-target', surface: m[0], evidence: [ev('text', 'explicit', 'alternative-target phrase')] });
  }

  // Demonstratives.
  const demoRe = /\b(?:it|that(?:\s+file)?|this(?:\s+file)?|the\s+same\s+file|those|these)\b|(?:它|它们|那个文件?|这个文件?|刚才那个文件?)/giu;
  for (const m of text.matchAll(demoRe)) {
    push({ kind: 'demonstrative', surface: m[0], evidence: [ev('text', 'explicit', 'demonstrative/anaphoric mention')] });
  }

  // Ordinals ("the second one", "第二种", "second file").
  const ordRe = /\b(?:the\s+)?(first|second|third|fourth|fifth|last)\s+(?:one|file|option|match)?\b|第[一二三四五]个|第[1-5]个|最后(?:一个|那个)?/giu;
  for (const m of text.matchAll(ordRe)) {
    push({ kind: 'ordinal', surface: m[0], evidence: [ev('text', 'explicit', 'ordinal reference')] });
  }
  return out;
}

function ordinalIndex(surface: string): number | null {
  const s = surface.toLowerCase();
  if (/^(?:the\s+)?first\b/.test(s) || /第[一1]个/.test(surface)) return 0;
  if (/^(?:the\s+)?second\b/.test(s) || /第[二2]个/.test(surface)) return 1;
  if (/^(?:the\s+)?third\b/.test(s) || /第[三3]个/.test(surface)) return 2;
  if (/^(?:the\s+)?fourth\b/.test(s) || /第[四4]个/.test(surface)) return 3;
  if (/^(?:the\s+)?fifth\b/.test(s) || /第[五5]个/.test(surface)) return 4;
  if (/^(?:the\s+)?last\b/.test(s) || /最后/.test(surface)) return -1;
  return null;
}

/** Fill in what the discourse context proves; leave the rest unresolved. */
export function resolveReferences(
  references: Reference[],
  context: DiscourseContext = {},
): Reference[] {
  const targets = (context.lastTargets || []).filter(Boolean);
  const options = (context.lastQuestion?.options || []).filter(Boolean);
  return references.map((ref) => {
    if (ref.kind === 'demonstrative' || ref.kind === 'previous-edit' || ref.kind === 'previous-target') {
      if (ref.kind === 'previous-target') {
        const alternate = targets.length > 1 ? targets[1]
          : options.find((o) => !targets.includes(o));
        if (alternate) return { ...ref, resolvedTo: alternate, evidence: [...ref.evidence, ev('dialogue', 'derived', `alternate target ${alternate}`)] };
      } else if (targets.length) {
        return { ...ref, resolvedTo: targets[0], evidence: [...ref.evidence, ev('dialogue', 'derived', `last target ${targets[0]}`)] };
      }
      return { ...ref, ...(options.length ? { options: [...options] } : {}) };
    }
    if (ref.kind === 'ordinal') {
      const idx = ordinalIndex(ref.surface);
      if (idx !== null && options.length) {
        const pick = idx === -1 ? options[options.length - 1] : options[idx];
        if (pick) return { ...ref, resolvedTo: pick, evidence: [...ref.evidence, ev('dialogue', 'derived', `option ${pick}`)] };
      }
      if (idx !== null && !options.length && targets.length) {
        const pick = idx === -1 ? targets[targets.length - 1] : targets[idx];
        if (pick) return { ...ref, resolvedTo: pick, evidence: [...ref.evidence, ev('dialogue', 'derived', `last target ${pick}`)] };
      }
    }
    return ref;
  });
}

/**
 * Resolve simple anaphoric commands against the last turn.
 *
 * Only whole-command references are rewritten: "read it" / "read that file" /
 * "读刚才那个" become the concrete path command. Anything ambiguous keeps its
 * original text and is reported in `references`, so the caller can ask instead
 * of guessing.
 */
export function resolveCoreferenceText(
  text: string,
  context: DiscourseContext = {},
): { text: string; references: Reference[] } {
  text = stripHarnessRef(text);
  const references = resolveReferences(detectReferences(text), context);
  const targets = (context.lastTargets || []).filter(Boolean);
  const options = (context.lastQuestion?.options || []).filter(Boolean);
  const last = targets[0];
  const alternate = targets.length > 1 ? targets[1] : options.find((o) => !targets.includes(o));
  let resolved = text;
  let applied = false;

  const pickAlt = (verb: string, rest: string, target: string) => {
    resolved = `${verb} ${target}${rest}`;
    applied = true;
  };

  if (last) {
    const m = /^(please\s+)?(read|show|open|view|cat|display)\s+(?:it|that(?:\s+file)?|this(?:\s+file)?|the\s+same\s+file)\b([\s\S]*)$/i.exec(text.trim());
    if (m) pickAlt(`${m[1] || ''}${m[2]}`, m[3] || '', last);
    const d = /^(please\s+)?(delete|remove)\s+(?:it|that(?:\s+file)?|this(?:\s+file)?|the\s+same\s+file)\b([\s\S]*)$/i.exec(text.trim());
    if (!applied && d) pickAlt(`${d[1] || ''}delete file`, d[2] || '', last);
    if (!applied) {
      const zh = /^(?:请)?(?:读取|读|打开|显示|查看)\s*(?:刚才那个(?:文件)?|那个文件?|它|这个文件?)[。.!！?？]*$/u.exec(text.trim());
      if (zh && last) {
        resolved = `read ${last}`;
        applied = true;
      }
    }
    if (!applied) {
      const zhDel = /^(?:请)?(?:删除|删掉|移除)\s*(?:刚才那个(?:文件)?|那个文件?|它|这个文件?)[。.!！?？]*$/u.exec(text.trim());
      if (zhDel && last) {
        resolved = `delete file ${last}`;
        applied = true;
      }
    }
    if (!applied) {
      const inIt = /\b(in|to|at)\s+(?:it|that(?:\s+file)?|this(?:\s+file)?|the\s+same\s+file)\b/i;
      if (inIt.test(text) && last) {
        resolved = text.replace(inIt, (_all, prep: string) => `${prep} ${last}`);
        applied = true;
      }
    }
  }
  if (!applied && alternate) {
    const other = /^(please\s+)?(read|show|open|view|cat|display)\s+(?:the\s+)?(?:other|another)\s+file([\s\S]*)$/i.exec(text.trim());
    if (other) pickAlt(`${other[1] || ''}${other[2]}`, other[3] || '', alternate);
  }
  return { text: resolved, references };
}

function inferProposedIntent(text: string, references: Reference[], constraints: Constraint[]): string | null {
  const hasPrev = references.some((r) => r.kind === 'previous-edit');
  const hasOther = references.some((r) => r.kind === 'previous-target');
  if (hasPrev && hasOther) return 'reuse-previous-edit';
  if (hasPrev && /(?:apply|use|reuse|same edit|copy)/i.test(text)) return 'reuse-previous-edit';
  const hasExclude = constraints.some((c) => c.kind === 'exclude');
  if (hasExclude && /\b(?:apply|edit|change|replace|refactor)\b|改|应用|重构/u.test(text)) return 'constrained-edit';
  return null;
}

/** Build a frame from an already-parsed intent result (avoids parsing twice). */
export function buildSemanticFrame(
  text: string,
  result: IntentResult,
  _opts: Opts = {},
  context: DiscourseContext = {},
): SemanticFrame {
  const cleanText = stripHarnessRef(text);
  const entities: EntityRef[] = [];
  const constraints: Constraint[] = [];
  collectOps(result.ops || [], entities, constraints);
  if (result.directTool) collectDirectTool(result.directTool, entities, constraints);
  detectConstraints(cleanText, constraints);

  const { text: resolvedText, references } = resolveCoreferenceText(cleanText, context);
  const rawReferences = detectReferences(cleanText);
  const resolvedRefs = references;
  const proposed = result.intent === 'unknown' ? inferProposedIntent(cleanText, resolvedRefs, constraints) : null;

  const confidence: Evidence[] = [
    ev('parseIntent', 'explicit', `intent ${result.intent}`),
  ];
  if (proposed) confidence.push(ev('semantic-inference', 'hypothesis', `proposed intent ${proposed}`));

  return {
    version: 1,
    text: cleanText,
    intent: proposed || result.intent,
    entities,
    constraints,
    references: resolvedRefs.length ? resolvedRefs : rawReferences,
    discourse: { ...context },
    confidence,
    ...(resolvedText !== cleanText ? { resolvedText } : {}),
  };
}

/** Parse an input string into the unified SemanticFrame. */
export function parseSemantic(
  input: unknown,
  opts: Opts = {},
  context: DiscourseContext = {},
): SemanticFrame {
  const text = stripHarnessRef(typeof input === 'string' ? input : String((input as any)?.text ?? ''));
  const result = parseIntent(text, opts);
  return buildSemanticFrame(text, result, opts, context);
}
