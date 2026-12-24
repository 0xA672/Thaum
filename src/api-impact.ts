// Edit-time symbolic API-impact analysis.
//
// When a diff changes a callable's signature (parameters, defaults, return
// type), removes/renames a callable, or changes an exported type shape, this
// module compares the pre-edit and post-edit parses and looks up repository
// call sites through the symbolic index. The caller (respond.ts) can then ask
// the user through the harness's question tool before leaving call sites stale
// or applying an incompatible change. No call-site edits are invented here.

import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { applyOpsToText } from './anchors.js';
import { hunkOld } from './diff-parser.js';
import {
  parseSourceFile,
  type FileAnalysis,
  type ParamInfo,
  type SymbolDef,
  type SymbolKind,
} from './code-parse.js';
import {
  buildCodeIndex,
  findCallSitesForDeclaration,
  type CodeIndex,
  type CallSiteHit,
} from './code-intel.js';
import type { Op, Opts, Question } from './types.js';

export interface ApiCallSite {
  file: string;
  line: number;
  column: number;
  caller?: string | null;
  callText: string;
  argsText?: string;
  member?: string;
  isNew?: boolean;
}

export interface ApiChange {
  kind: 'signature-changed' | 'api-removed' | 'api-renamed' | 'type-changed';
  file: string;
  symbol: string;
  newSymbol?: string;
  line: number;
  column: number;
  oldSignatureText: string;
  newSignatureText?: string;
  details: string[];
  addedParams: Array<{ name: string; required: boolean; type?: string }>;
  removedParams: string[];
  changedParams: string[];
  returnTypeChanged?: { from: string | null; to: string | null };
  breaking: boolean;
  syncRecommended: boolean;
  callSites: ApiCallSite[];
}

export interface ApiImpactReport {
  root: string;
  changes: ApiChange[];
  callSiteCount: number;
  warnings: string[];
  indexReady: boolean;
  editedFiles: string[];
}

const API_KINDS = new Set<SymbolKind>([
  'function', 'method', 'constructor', 'class', 'interface', 'type',
]);

const CALLABLE_KINDS = new Set<SymbolKind>(['function', 'method', 'constructor']);

interface EditedFile {
  path: string;
  oldText: string;
  newText: string;
  oldRanges: Array<{ start: number; end: number }>;
  wholeFile: boolean;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

function containedRead(root: string, relPath: string): string {
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return '';
  try {
    return existsSync(abs) ? readFileSync(abs, 'utf8') : '';
  } catch {
    return '';
  }
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

function oldLineCount(hunk: { changes: Array<{ type: string }> }): number {
  return hunk.changes.filter((c) => c.type !== 'add').length;
}

function editedFileFor(op: Op, root: string, opts: Opts): EditedFile | null {
  if (op.kind === 'move') return null;
  const relPath = normalizePath(String(op.path ?? ''));
  if (!relPath) return null;
  const overrideMap = (opts as Record<string, unknown>).preEditTexts;
  let override: unknown;
  if (overrideMap instanceof Map) override = overrideMap.get(relPath);
  else if (overrideMap && typeof overrideMap === 'object') override = (overrideMap as Record<string, unknown>)[relPath];
  const oldText = typeof override === 'string' ? override : containedRead(root, relPath);
  if (op.kind === 'add') {
    // A brand-new file introduces APIs but cannot break existing call sites yet.
    return null;
  }
  if (op.kind === 'delete') {
    return { path: relPath, oldText, newText: '', oldRanges: [], wholeFile: true };
  }
  if (op.kind === 'write') {
    return { path: relPath, oldText, newText: op.content, oldRanges: [], wholeFile: true };
  }
  // update
  const applied = applyOpsToText(oldText, [op], opts);
  if (!applied.ok) return null;
  const ranges: Array<{ start: number; end: number }> = [];
  for (const h of op.hunks || []) {
    const oldCount = oldLineCount(h);
    if (oldCount <= 0) continue;
    if (Number.isFinite(h.startOld) && h.startOld != null) {
      ranges.push({ start: Number(h.startOld), end: Number(h.startOld) + oldCount - 1 });
      continue;
    }
    const needle = hunkOld(h);
    if (!needle) continue;
    const at = oldText.indexOf(needle);
    if (at >= 0) {
      const start = lineNumberAt(oldText, at);
      ranges.push({ start, end: start + oldCount - 1 });
    }
  }
  return { path: relPath, oldText, newText: applied.text, oldRanges: ranges, wholeFile: false };
}

function findContainer(symbols: SymbolDef[], sym: SymbolDef): SymbolDef | undefined {
  const hint = sym.ownerClassId ?? sym.ownerEnumId ?? sym.ownerNamespaceId;
  if (hint) {
    const hit = symbols.find((s) => s.id === hint);
    if (hit) return hit;
  }
  let best: SymbolDef | undefined;
  let bestSpan = Infinity;
  const containers = new Set<SymbolKind>(['class', 'interface', 'namespace', 'enum', 'function', 'method', 'constructor', 'type']);
  for (const c of symbols) {
    if (c.id === sym.id || !containers.has(c.kind)) continue;
    if (c.start > sym.start || c.end < sym.end) continue;
    if (c.start === sym.start && c.end === sym.end) continue;
    const span = c.end - c.start;
    if (span < bestSpan) { bestSpan = span; best = c; }
  }
  return best;
}

function qualifiedSymbolKey(symbols: SymbolDef[], sym: SymbolDef): { key: string; parent?: string } {
  const chain: string[] = [sym.name];
  const visited = new Set<string>([sym.id]);
  let cur: SymbolDef | undefined = sym;
  while (cur) {
    const parent = findContainer(symbols, cur);
    if (!parent || visited.has(parent.id)) break;
    visited.add(parent.id);
    chain.unshift(parent.name);
    cur = parent;
  }
  return {
    key: chain.join('.'),
    ...(chain.length > 1 ? { parent: chain.slice(0, -1).join('.') } : {}),
  };
}

interface ApiGroup {
  key: string;
  parent?: string;
  name: string;
  kind: SymbolKind;
  symbols: SymbolDef[];
  primary: SymbolDef;
}

function pickPrimary(symbols: SymbolDef[]): SymbolDef {
  const impl = symbols.find((s) => s.hasBody !== false);
  return impl ?? symbols[0]!;
}

function apiGroups(analysis: FileAnalysis): Map<string, ApiGroup> {
  const out = new Map<string, ApiGroup>();
  for (const sym of analysis.symbols) {
    if (!API_KINDS.has(sym.kind)) continue;
    if (sym.kind === 'class' && sym.ownerClassId) {
      // nested classes are still API-shaped; keep them.
    }
    const { key, parent } = qualifiedSymbolKey(analysis.symbols, sym);
    const existing = out.get(key);
    if (existing) {
      existing.symbols.push(sym);
      existing.primary = pickPrimary(existing.symbols);
    } else {
      out.set(key, {
        key, ...(parent ? { parent } : {}), name: sym.name, kind: sym.kind,
        symbols: [sym], primary: sym,
      });
    }
  }
  return out;
}

function paramText(p: ParamInfo): string {
  const rest = p.rest ? '...' : '';
  const opt = p.optional && !p.hasDefault ? '?' : '';
  const type = p.type ? `: ${p.type}` : '';
  const def = p.hasDefault && p.defaultText !== undefined ? ` = ${p.defaultText}` : '';
  return `${rest}${p.name}${opt}${type}${def}`;
}

function signatureText(sym: SymbolDef): string {
  if (!sym.signature) {
    if (sym.declaredType) return `${sym.name}: ${sym.declaredType}`;
    return sym.name;
  }
  const sig = sym.signature;
  const tp = sig.typeParams ? `[${sig.typeParams.replace(/^\[|\]$/g, '')}]` : '';
  const params = sig.params.map(paramText).join(', ');
  const ret = sig.returnType ? `: ${sig.returnType}` : '';
  const prefix = sig.async ? 'async ' : '';
  return `${prefix}${sym.kind === 'constructor' ? 'constructor' : sym.name}${tp}(${params})${ret}`;
}

interface SignatureDelta {
  details: string[];
  addedParams: Array<{ name: string; required: boolean; type?: string }>;
  removedParams: string[];
  changedParams: string[];
  returnTypeChanged?: { from: string | null; to: string | null };
  breaking: boolean;
}

function compareSignatures(oldSym: SymbolDef, newSym: SymbolDef): SignatureDelta {
  const details: string[] = [];
  const addedParams: Array<{ name: string; required: boolean; type?: string }> = [];
  const removedParams: string[] = [];
  const changedParams: string[] = [];
  let breaking = false;
  const oldSig = oldSym.signature;
  const newSig = newSym.signature;
  if (!oldSig && !newSig) {
    if ((oldSym.declaredType ?? '') !== (newSym.declaredType ?? '')) {
      details.push(`type changed: \`${oldSym.declaredType ?? '(none)'}\` → \`${newSym.declaredType ?? '(none)'}\``);
      breaking = true;
    }
    return { details, addedParams, removedParams, changedParams, breaking };
  }
  const oldParams = oldSig?.params ?? [];
  const newParams = newSig?.params ?? [];
  const max = Math.max(oldParams.length, newParams.length);
  for (let i = 0; i < max; i += 1) {
    const a = oldParams[i];
    const b = newParams[i];
    if (!a && b) {
      const required = !(b.optional || b.hasDefault || b.rest);
      addedParams.push({ name: b.name, required, ...(b.type ? { type: b.type } : {}) });
      details.push(`added parameter \`${b.name}\`${b.type ? `: ${b.type}` : ''}${required ? ' (required)' : ' (optional/with default)'}`);
      if (required) breaking = true;
      continue;
    }
    if (a && !b) {
      removedParams.push(a.name);
      details.push(`removed parameter \`${a.name}\`${a.type ? `: ${a.type}` : ''}`);
      breaking = true;
      continue;
    }
    if (!a || !b) continue;
    if (a.name !== b.name) {
      changedParams.push(`\`${a.name}\` → \`${b.name}\``);
      details.push(`parameter ${i + 1} renamed: \`${a.name}\` → \`${b.name}\``);
    }
    if ((a.type ?? '') !== (b.type ?? '')) {
      changedParams.push(`\`${b.name}\` type`);
      details.push(`parameter \`${b.name}\` type changed: \`${a.type ?? '(any)'}\` → \`${b.type ?? '(any)'}\``);
      breaking = true;
    }
    const oldOptional = !!(a.optional || a.hasDefault);
    const newOptional = !!(b.optional || b.hasDefault);
    if (oldOptional !== newOptional) {
      changedParams.push(`\`${b.name}\` optionality`);
      details.push(`parameter \`${b.name}\` became ${newOptional ? 'optional' : 'required'}`);
      if (!newOptional) breaking = true;
    }
    if (!!a.rest !== !!b.rest) {
      changedParams.push(`\`${b.name}\` rest`);
      details.push(`parameter \`${b.name}\` rest/variadic changed`);
      breaking = true;
    }
    if ((a.hasDefault ?? false) !== (b.hasDefault ?? false)
      || (a.hasDefault && b.hasDefault && a.defaultText !== b.defaultText)) {
      changedParams.push(`\`${b.name}\` default`);
      details.push(`parameter \`${b.name}\` default value changed: \`${a.defaultText ?? '(none)'}\` → \`${b.defaultText ?? '(none)'}\``);
    }
  }
  const oldRet = oldSig?.returnType ?? null;
  const newRet = newSig?.returnType ?? null;
  let returnTypeChanged: { from: string | null; to: string | null } | undefined;
  if (oldRet !== newRet) {
    returnTypeChanged = { from: oldRet, to: newRet };
    details.push(`return type changed: \`${oldRet ?? '(unannotated)'}\` → \`${newRet ?? '(unannotated)'}\``);
  }
  if (!!oldSig?.async !== !!newSig?.async) {
    details.push(`async modifier changed: ${oldSig?.async ? 'async' : 'sync'} → ${newSig?.async ? 'async' : 'sync'}`);
    breaking = true;
  }
  if ((oldSig?.typeParams ?? '') !== (newSig?.typeParams ?? '')) {
    details.push(`type parameters changed: \`${oldSig?.typeParams ?? '(none)'}\` → \`${newSig?.typeParams ?? '(none)'}\``);
    changedParams.push('type parameters');
  }
  return {
    details, addedParams, removedParams, changedParams, breaking,
    ...(returnTypeChanged ? { returnTypeChanged } : {}),
  };
}

function isCallSiteEdited(file: string, line: number, edited: Map<string, EditedFile>): boolean {
  const ed = edited.get(file);
  if (!ed) return false;
  if (ed.wholeFile) return true;
  if (!ed.oldRanges.length) return true;
  return ed.oldRanges.some((r) => line >= r.start && line <= r.end);
}

function toApiCallSite(hit: CallSiteHit): ApiCallSite {
  return {
    file: hit.file, line: hit.line, column: hit.column,
    ...(hit.callerQualifiedName || hit.callerName ? { caller: hit.callerQualifiedName ?? hit.callerName ?? null } : {}),
    callText: hit.callText,
    ...(hit.argsText !== undefined ? { argsText: hit.argsText } : {}),
    ...(hit.member ? { member: hit.member } : {}),
    ...(hit.isNew ? { isNew: true } : {}),
  };
}

/**
 * Compare the repository's pre-edit source with the post-op source for every
 * modified file, and collect repository call sites for changed API symbols.
 */
export function analyzeApiImpact(ops: readonly Op[], opts: Opts = {}): ApiImpactReport {
  const rootRaw = opts.root ?? opts.projectRoot;
  const warnings: string[] = [];
  if (!rootRaw) {
    return { root: '', changes: [], callSiteCount: 0, warnings, indexReady: false, editedFiles: [] };
  }
  const root = resolve(String(rootRaw));
  const edits = new Map<string, EditedFile>();
  for (const op of ops || []) {
    const ed = editedFileFor(op, root, opts);
    if (!ed || ed.oldText === ed.newText) continue;
    edits.set(ed.path, ed);
  }
  const editedFiles = [...edits.keys()].sort();
  if (!edits.size) {
    return { root, changes: [], callSiteCount: 0, warnings, indexReady: false, editedFiles };
  }
  const changes: ApiChange[] = [];
  const pendingSites: Array<{ change: ApiChange; file: string; name: string; key: string }> = [];
  for (const ed of edits.values()) {
    const oldAnalysis = parseSourceFile(ed.path, ed.oldText);
    const newAnalysis = parseSourceFile(ed.path, ed.newText);
    if (!oldAnalysis || !newAnalysis) continue;
    const oldApi = apiGroups(oldAnalysis);
    const newApi = apiGroups(newAnalysis);
    const oldOnly: Array<[string, ApiGroup]> = [];
    const newOnly: Array<[string, ApiGroup]> = [];

    const pushChange = (change: ApiChange, group?: ApiGroup): void => {
      changes.push(change);
      if (group && change.syncRecommended) {
        pendingSites.push({ change, file: ed.path, name: group.name, key: group.key });
      }
    };

    for (const [key, oldGroup] of oldApi) {
      const newGroup = newApi.get(key);
      if (!newGroup) {
        oldOnly.push([key, oldGroup]);
        continue;
      }
      if (oldGroup.kind !== newGroup.kind) {
        pushChange({
          kind: 'type-changed', file: ed.path, symbol: key, line: oldGroup.primary.line, column: oldGroup.primary.column,
          oldSignatureText: signatureText(oldGroup.primary), newSignatureText: signatureText(newGroup.primary),
          details: [`declaration kind changed: ${oldGroup.kind} → ${newGroup.kind}`],
          addedParams: [], removedParams: [], changedParams: [], breaking: true, syncRecommended: true, callSites: [],
        }, oldGroup);
        continue;
      }
      if (CALLABLE_KINDS.has(oldGroup.kind)) {
        const delta = compareSignatures(oldGroup.primary, newGroup.primary);
        if (!delta.details.length) continue;
        pushChange({
          kind: 'signature-changed',
          file: ed.path,
          symbol: key,
          line: newGroup.primary.line,
          column: newGroup.primary.column,
          oldSignatureText: signatureText(oldGroup.primary),
          newSignatureText: signatureText(newGroup.primary),
          details: delta.details,
          addedParams: delta.addedParams,
          removedParams: delta.removedParams,
          changedParams: delta.changedParams,
          ...(delta.returnTypeChanged ? { returnTypeChanged: delta.returnTypeChanged } : {}),
          breaking: delta.breaking,
          syncRecommended: true,
          callSites: [],
        }, oldGroup);
        continue;
      }
      // interface/type/class shape changes: compare exported signature text heuristically
      const before = oldGroup.primary.declaredType ?? oldGroup.primary.note ?? '';
      const after = newGroup.primary.declaredType ?? newGroup.primary.note ?? '';
      if (before !== after) {
        pushChange({
          kind: 'type-changed', file: ed.path, symbol: key, line: newGroup.primary.line, column: newGroup.primary.column,
          oldSignatureText: signatureText(oldGroup.primary), newSignatureText: signatureText(newGroup.primary),
          details: [`${oldGroup.kind} \`${oldGroup.name}\` shape changed`],
          addedParams: [], removedParams: [], changedParams: [], breaking: true, syncRecommended: false, callSites: [],
        });
      }
    }
    for (const [key, group] of newApi) {
      if (!oldApi.has(key)) newOnly.push([key, group]);
    }
    // Conservative rename detection: one removed callable/class and one added
    // callable/class with the same kind and containing parent in this file.
    const usedNew = new Set<string>();
    for (const [oldKey, oldGroup] of oldOnly) {
      if (!CALLABLE_KINDS.has(oldGroup.kind) && oldGroup.kind !== 'class') continue;
      const renameCandidates = newOnly.filter(([newKey, g]) =>
        !usedNew.has(newKey) && g.kind === oldGroup.kind && (g.parent ?? '') === (oldGroup.parent ?? '')
        && Math.abs(g.primary.line - oldGroup.primary.line) <= 5);
      if (renameCandidates.length === 1) {
        const [newKey, newGroup] = renameCandidates[0]!;
        usedNew.add(newKey);
        pushChange({
          kind: 'api-renamed', file: ed.path, symbol: oldKey, newSymbol: newKey,
          line: newGroup.primary.line, column: newGroup.primary.column,
          oldSignatureText: signatureText(oldGroup.primary), newSignatureText: signatureText(newGroup.primary),
          details: [`renamed \`${oldGroup.name}\` → \`${newGroup.name}\``],
          addedParams: [], removedParams: [], changedParams: [], breaking: true, syncRecommended: true, callSites: [],
        }, oldGroup);
      }
    }
    for (const [oldKey, oldGroup] of oldOnly) {
      if (!CALLABLE_KINDS.has(oldGroup.kind) && oldGroup.kind !== 'class') continue;
      if (changes.some((c) => c.kind === 'api-renamed' && c.symbol === oldKey && c.file === ed.path)) continue;
      pushChange({
        kind: 'api-removed', file: ed.path, symbol: oldKey, line: oldGroup.primary.line, column: oldGroup.primary.column,
        oldSignatureText: signatureText(oldGroup.primary),
        details: [`removed ${oldGroup.kind} \`${oldGroup.name}\``],
        addedParams: [], removedParams: [], changedParams: [], breaking: true, syncRecommended: true, callSites: [],
      }, oldGroup);
    }
    // New-only symbols need no call-site sync yet; they can have call sites
    // elsewhere only if another op already added them, which is not this turn's
    // responsibility.
  }
  // Only pay for a repository index when a real API change was found.
  let indexReady = false;
  if (pendingSites.length) {
    try {
      const index: CodeIndex = buildCodeIndex(root, opts);
      indexReady = true;
      for (const pending of pendingSites) {
        pending.change.callSites = findCallSitesForDeclaration(index, pending.file, pending.name, pending.key)
          .filter((h) => !isCallSiteEdited(h.file, h.line, edits))
          .map(toApiCallSite);
      }
    } catch (err) {
      warnings.push(`API impact: symbolic index could not be built (${(err as Error).message})`);
    }
  }
  changes.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
  const callSiteCount = changes.reduce((sum, c) => sum + c.callSites.length, 0);
  return { root, changes, callSiteCount, warnings, indexReady, editedFiles };
}

export function apiChangesNeedingAttention(report: ApiImpactReport): ApiChange[] {
  return report.changes.filter((c) => c.syncRecommended && c.callSites.length > 0);
}

function siteLabel(s: ApiCallSite): string {
  return `${s.file}:${s.line}:${s.column}`;
}

/** Compact natural-language note for warnings / text replies. */
export function describeApiImpact(report: ApiImpactReport, limit = 3): string {
  const interesting = apiChangesNeedingAttention(report);
  if (!interesting.length) return '';
  const parts: string[] = [];
  for (const c of interesting.slice(0, limit)) {
    const sites = c.callSites.slice(0, 3).map(siteLabel).join(', ');
    const more = c.callSites.length > 3 ? `, +${c.callSites.length - 3} more` : '';
    const arrow = c.newSymbol ? ` → \`${c.newSymbol}\`` : '';
    parts.push(`${c.kind} \`${c.symbol}\`${arrow} in \`${c.file}\`: ${c.details.join('; ')} — ${c.callSites.length} call site(s) (${sites}${more})`);
  }
  if (interesting.length > limit) parts.push(`+${interesting.length - limit} more API change(s)`);
  return parts.join(' | ');
}

/** Build the question shown through the harness question tool. */
export function buildApiImpactQuestion(report: ApiImpactReport): Question | null {
  const interesting = apiChangesNeedingAttention(report);
  if (!interesting.length) return null;
  const totalSites = interesting.reduce((sum, c) => sum + c.callSites.length, 0);
  const lines: string[] = [];
  for (const c of interesting.slice(0, 4)) {
    const arrow = c.newSymbol ? ` → \`${c.newSymbol}\`` : '';
    lines.push(`- \`${c.symbol}\`${arrow} in \`${c.file}:${c.line}\`: ${c.details.join('; ')}`);
    const sites = c.callSites.slice(0, 4).map((s) => `${s.file}:${s.line}`).join(', ');
    const more = c.callSites.length > 4 ? `, +${c.callSites.length - 4} more` : '';
    lines.push(`  Call sites: ${sites}${more}`);
  }
  if (interesting.length > 4) lines.push(`- …and ${interesting.length - 4} more API change(s)`);
  const question = [
    `This change alters ${interesting.length} API declaration(s) with ${totalSites} existing call site(s) in the repository:`,
    ...lines,
    'Call sites are not updated automatically (arguments are not invented). Apply the diff without syncing call sites, or cancel to update them first?',
  ].join('\n');
  return {
    kind: 'confirm',
    header: 'API change',
    question,
    options: [
      { label: 'Apply change only', description: 'apply this diff and leave the listed call sites unchanged', value: { apply: true } },
      { label: 'Cancel', description: 'apply nothing; update the call sites first', value: { apply: false } },
    ],
    multiple: false,
  };
}
