// Symbolic Refactoring Algebra MVP.
//
// Refactorings are composable transforms with explicit preconditions, a
// certificate, an inverse when reversible, and postconditions verified against
// the resulting text. When a precondition cannot be proved (unsupported
// language, warning-bearing analysis, exported symbol with unseen importers,
// shadowing, free variables) the result is `unknown` — never a claimed success.
//
// Implemented transforms:
//   * renameSymbol  — single-file top-level symbol rename (function/class/
//                     interface/type/enum/namespace/const/let/var/import binding);
//   * extractFunction — extract a proven statement region into a new function
//                     (requires explicit params; refuses returns/this/await/etc.);
//   * inlineFunction — inline a trivial single-return function at its unique call
//                     site (requires the identifier to be reserved/otherwise
//                     unreferenced-safe; refuses on any other use).
//
// Each result carries:
//   * files (resulting contents), ops (write ops with `previous`, so every
//     transform is reversible), inverse ops + inverseClaim;
//   * certificate: hashes of inputs/outputs, pre/post claims, patch
//     certificates + digest, and a sha256 over the canonical body.

import { createHash } from 'node:crypto';
import type { Op } from './types.js';
import {
  type Claim,
  proven, unknown, contradicted, allOf,
} from './claim.js';
import {
  type LanguageProvider, type ProviderAnalysis, type ProviderFile,
  defaultRegistry,
} from './lang-provider.js';
import {
  buildCertificates, verifyCertificates, certificateDigest,
  type PatchCertificate, type CertificateReport,
} from './certificate.js';
import { canonicalJson } from './plan.js';
import { reverseOps } from './reverse.js';
import { invertOps } from './calculus.js';

const sha256 = (text: unknown): string => createHash('sha256').update(String(text ?? '')).digest('hex');

export type RefactorFiles =
  | Map<string, string>
  | Record<string, string>
  | readonly ProviderFile[];

export function normalizeRefactorFiles(input: RefactorFiles | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!input) return out;
  if (input instanceof Map) {
    for (const [path, text] of input) out.set(String(path), String(text ?? ''));
    return out;
  }
  if (Array.isArray(input)) {
    for (const file of input as readonly ProviderFile[]) {
      if (file && typeof file.path === 'string') out.set(file.path, String(file.text ?? ''));
    }
    return out;
  }
  for (const [path, text] of Object.entries(input as Record<string, string>)) {
    out.set(path, String(text ?? ''));
  }
  return out;
}

function sortedHashes(files: Map<string, string>): Array<{ path: string; sha256: string }> {
  return [...files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, text]) => ({ path, sha256: sha256(text) }));
}

/* ------------------------------- certificate ------------------------------- */

export interface RefactorCertificate {
  version: 1;
  transform: string;
  provider: string;
  inputs: Array<{ path: string; sha256: string }>;
  outputs: Array<{ path: string; sha256: string }>;
  preconditions: Claim<boolean>;
  postconditions: Claim<boolean>;
  certificates: PatchCertificate[];
  certificateDigest: string;
  meta?: Record<string, unknown>;
  /** sha256 over the canonical body without this field. */
  sha256: string;
}

function certificateBody(
  cert: RefactorCertificate | Omit<RefactorCertificate, 'sha256'>,
): Omit<RefactorCertificate, 'sha256'> {
  const copy: Record<string, unknown> = { ...(cert as Record<string, unknown>) };
  delete copy.sha256;
  return copy as Omit<RefactorCertificate, 'sha256'>;
}

export function refactorCertificateHash(
  cert: RefactorCertificate | Omit<RefactorCertificate, 'sha256'>,
): string {
  return sha256(canonicalJson(certificateBody(cert)));
}

export interface RefactorCertificateReport {
  ok: boolean;
  faults: string[];
  sha256: string;
  certificates: CertificateReport | null;
}

/** Independently check a refactoring certificate (optionally against files). */
export function verifyRefactorCertificate(
  cert: unknown,
  files: { input?: RefactorFiles; output?: RefactorFiles } = {},
): RefactorCertificateReport {
  const faults: string[] = [];
  if (!cert || typeof cert !== 'object') {
    return { ok: false, faults: ['certificate is not an object'], sha256: '', certificates: null };
  }
  const c = cert as RefactorCertificate;
  if (c.version !== 1) faults.push(`unsupported certificate version: ${String(c.version)}`);
  if (typeof c.transform !== 'string' || !c.transform) faults.push('missing transform name');
  if (typeof c.provider !== 'string' || !c.provider) faults.push('missing provider');
  if (!Array.isArray(c.inputs) || !Array.isArray(c.outputs)) faults.push('inputs/outputs must be arrays');
  if (!Array.isArray(c.certificates)) faults.push('certificates must be an array');

  let digest = '';
  if (typeof c.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(c.sha256)) {
    faults.push('missing or malformed sha256');
  } else {
    try {
      digest = refactorCertificateHash(c);
      if (digest !== c.sha256) faults.push('sha256 does not match the certificate body');
    } catch {
      faults.push('certificate body is not serializable');
    }
  }

  let certReport: CertificateReport | null = null;
  if (Array.isArray(c.certificates)) {
    certReport = verifyCertificates(c.certificates);
    if (!certReport.ok) {
      faults.push(`patch certificates invalid: ${certReport.faults.map((f) => f.reason || 'invalid').join('; ')}`);
    } else if (typeof c.certificateDigest !== 'string'
      || c.certificateDigest !== certificateDigest(c.certificates)) {
      faults.push('certificateDigest does not match the patch certificates');
    }
  }

  const check = (label: string, list: unknown, filesMap: Map<string, string> | null): void => {
    if (!filesMap) return;
    if (!Array.isArray(list)) return;
    for (const entry of list as Array<{ path?: string; sha256?: string }>) {
      const path = String(entry?.path ?? '');
      if (!filesMap.has(path)) {
        faults.push(`${label} file ${path} is missing from the supplied files`);
        continue;
      }
      const actual = sha256(filesMap.get(path));
      if (actual !== entry?.sha256) faults.push(`${label} hash mismatch for ${path}`);
    }
  };
  check('input', c.inputs, files.input ? normalizeRefactorFiles(files.input) : null);
  check('output', c.outputs, files.output ? normalizeRefactorFiles(files.output) : null);

  return { ok: faults.length === 0, faults, sha256: digest, certificates: certReport };
}

/* --------------------------------- result --------------------------------- */

export type RefactorStatus = 'proven' | 'unknown' | 'rejected';

export interface RefactorResult {
  transform: string;
  status: RefactorStatus;
  claim: Claim<boolean>;
  /** Resulting file contents (unchanged files included). */
  files: Map<string, string>;
  ops: Op[];
  inverse: Op[];
  inverseClaim: Claim<boolean>;
  certificate: RefactorCertificate;
  reasons: string[];
  meta?: Record<string, unknown>;
}

interface Draft {
  transform: string;
  providerId: string;
  input: Map<string, string>;
  output: Map<string, string>;
  claim: Claim<boolean>;
  postconditions?: Claim<boolean>;
  ops?: Op[];
  meta?: Record<string, unknown>;
  reasons?: string[];
}

function statusOf(claim: Claim<boolean>): RefactorStatus {
  if (claim.status === 'proven') return 'proven';
  if (claim.status === 'contradicted') return 'rejected';
  return 'unknown';
}

function finish(draft: Draft): RefactorResult {
  const ops = draft.ops || [];
  const inv = invertOps(ops);
  const reasons = draft.reasons
    || (draft.claim.reason ? [draft.claim.reason] : []);
  const postconditions = draft.postconditions
    || (draft.claim.status === 'proven'
      ? proven(true, [{ kind: 'refactor', id: 'derived-postcondition', note: 'transform constructed the output and verified it' }])
      : unknown<boolean>(draft.claim.reason || 'transform not proven'));
  const patchCertificates = buildCertificates(ops);
  const body: Omit<RefactorCertificate, 'sha256'> = {
    version: 1,
    transform: draft.transform,
    provider: draft.providerId,
    inputs: sortedHashes(draft.input),
    outputs: sortedHashes(draft.output),
    preconditions: draft.claim,
    postconditions,
    certificates: patchCertificates,
    certificateDigest: certificateDigest(patchCertificates),
    ...(draft.meta ? { meta: draft.meta } : {}),
  };
  const certificate: RefactorCertificate = { ...body, sha256: refactorCertificateHash(body) };
  return {
    transform: draft.transform,
    status: statusOf(draft.claim),
    claim: draft.claim,
    files: draft.output,
    ops,
    inverse: inv.inverse,
    inverseClaim: inv.invertible,
    certificate,
    reasons,
    ...(draft.meta ? { meta: draft.meta } : {}),
  };
}

function refusal(transform: string, providerId: string, input: Map<string, string>, claim: Claim<boolean>, reasons: string[]): RefactorResult {
  return finish({ transform, providerId, input, output: new Map(input), claim, reasons });
}

function resolveProvider(
  requested: string | undefined,
  file: string,
  registry = defaultRegistry(),
): LanguageProvider | null {
  if (requested) return registry.get(requested);
  return registry.forFile(file) || registry.get('typescript');
}

function fileWarnings(analysis: ProviderAnalysis, file: string): string[] {
  const prefix = `${file}: `;
  return analysis.warnings.filter((w) => w.startsWith(prefix)).map((w) => w.slice(prefix.length));
}

function changedFiles(input: Map<string, string>, output: Map<string, string>): string[] {
  const paths = new Set([...input.keys(), ...output.keys()]);
  const changed: string[] = [];
  for (const path of paths) {
    if ((input.get(path) ?? '') !== (output.get(path) ?? '')) changed.push(path);
  }
  return changed;
}

function writeOps(input: Map<string, string>, output: Map<string, string>): Op[] {
  const ops: Op[] = [];
  for (const path of changedFiles(input, output)) {
    ops.push({
      kind: 'write',
      path,
      content: output.get(path) ?? '',
      previous: input.get(path),
    });
  }
  return ops;
}

/* ------------------------------ 1. renameSymbol --------------------------- */

export interface RenameSymbolRequest {
  transform: 'rename';
  files: RefactorFiles;
  /** File that declares the symbol. Rename is scoped to this file. */
  file: string;
  from: string;
  to: string;
  provider?: string;
  /** Allow renaming an exported symbol (default false: unseen importers possible). */
  allowExported?: boolean;
  /** Allow renaming despite provider analysis warnings (default false). */
  allowWarnings?: boolean;
}

const UNSUPPORTED_KINDS = new Set(['method', 'property']);

export function renameSymbol(request: RenameSymbolRequest): RefactorResult {
  const input = normalizeRefactorFiles(request.files);
  const provider = resolveProvider(request.provider, request.file);
  if (!provider) {
    return refusal('rename', 'none', input, unknown<boolean>(`no language provider for ${request.file}`), [
      `no language provider for ${request.file}`,
    ]);
  }
  const providerId = provider.id;
  if (!input.has(request.file)) {
    return refusal('rename', providerId, input, contradicted(false, `${request.file} is not in the supplied files`), [
      `${request.file} is not in the supplied files`,
    ]);
  }
  const from = String(request.from ?? '');
  const to = String(request.to ?? '');
  if (!from) {
    return refusal('rename', providerId, input, contradicted(false, 'the old name is empty'), ['the old name is empty']);
  }
  if (from === to) {
    return refusal('rename', providerId, input, contradicted(false, 'the new name is identical to the old one'), [
      'the new name is identical to the old one',
    ]);
  }
  const valid = provider.validateName(to);
  if (!valid.ok) {
    return refusal('rename', providerId, input, contradicted(false, `invalid new name "${to}": ${valid.reason}`), [
      `invalid new name "${to}": ${valid.reason}`,
    ]);
  }

  const files: ProviderFile[] = [...input.entries()].map(([path, text]) => ({ path, text }));
  const analysis = provider.analyze(files);
  const targetFile = request.file;
  const warnings = fileWarnings(analysis, targetFile);
  if (warnings.length && !request.allowWarnings) {
    const reason = `the provider reported analysis warnings for ${targetFile} (${warnings.join('; ')}); set allowWarnings to accept the risk`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }

  const declarations = analysis.symbols.filter((s) => s.file === targetFile && s.name === from);
  const topLevel = declarations.filter((s) => !s.parent);
  if (!declarations.length) {
    return refusal('rename', providerId, input, contradicted(false, `symbol "${from}" is not declared in ${targetFile}`), [
      `symbol "${from}" is not declared in ${targetFile}`,
    ]);
  }
  if (topLevel.length !== 1) {
    const reason = topLevel.length > 1
      ? `symbol "${from}" has ${topLevel.length} top-level declarations in ${targetFile}; the target is ambiguous`
      : `symbol "${from}" in ${targetFile} is not a top-level declaration`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const target = topLevel[0]!;
  if (UNSUPPORTED_KINDS.has(target.kind)) {
    const reason = `renaming a ${target.kind} ("${from}") is not supported yet`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }
  if (target.exported && !request.allowExported) {
    const reason = `"${from}" is exported from ${targetFile}; importers outside the supplied files could not be updated (set allowExported to accept this)`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }
  // Any other declaration of the same name in the file (nested scope, parameter,
  // method, import alias) can shadow or collide with the rename.
  const others = declarations.filter((s) => s !== target);
  if (others.length) {
    const reason = `another declaration of "${from}" exists in ${targetFile} (${others.map((s) => `${s.kind}${s.parent ? ` in ${s.parent}` : ''} at line ${s.line}`).join(', ')}), so shadowing cannot be ruled out`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }
  // A declaration of the new name would collide with the rename.
  const collision = analysis.symbols.filter((s) => s.file === targetFile && s.name === to);
  if (collision.length) {
    const reason = `the new name "${to}" is already declared in ${targetFile} at line ${collision[0]!.line}`;
    return refusal('rename', providerId, input, contradicted(false, reason), [reason]);
  }
  // Object-literal shorthand `{ from }` binds the property key to the name;
  // renaming the variable alone would change the key too.
  const refs = analysis.references.filter((r) => r.file === targetFile && r.name === from);
  const shorthand = refs.filter((r) => r.kind === 'shorthand');
  if (shorthand.length) {
    const reason = `"${from}" appears in object shorthand at line ${shorthand.map((r) => r.line).join(', ')}; renaming would change the property key (not supported)`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const renameRefs = refs.filter((r) => r.kind === 'declaration' || r.kind === 'reference' || r.kind === 'import-binding');
  if (!renameRefs.length) {
    const reason = `no renameable occurrences of "${from}" were found in ${targetFile}`;
    return refusal('rename', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const original = input.get(targetFile)!;
  // Guard against overlapping/duplicate spans.
  const spans = [...new Map(renameRefs.map((r) => [`${r.start}:${r.end}`, r])).values()]
    .sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const ref of spans) {
    if (ref.start < cursor) {
      return refusal('rename', providerId, input, unknown<boolean>('overlapping identifier spans found'), [
        'overlapping identifier spans found',
      ]);
    }
    out += original.slice(cursor, ref.start) + to;
    cursor = ref.end;
  }
  out += original.slice(cursor);
  if (out === original) {
    return refusal('rename', providerId, input, unknown<boolean>('the text did not change'), ['the text did not change']);
  }

  // Postcondition: the old top-level declaration is gone and the new one exists
  // at the same location relative to the remaining text.
  const output = new Map(input);
  output.set(targetFile, out);
  const after = provider.analyze([...output.entries()].map(([path, text]) => ({ path, text })));
  const targetAfter = after.symbols.filter((s) => s.file === targetFile && s.name === to);
  const oldAfter = after.symbols.filter((s) => s.file === targetFile && s.name === from && !s.parent);
  const postOk = targetAfter.length === 1 && oldAfter.length === 0;
  const postClaim: Claim<boolean> = postOk
    ? proven(true, [{ kind: 'refactor', id: `rename:${targetFile}:${to}`, digest: sha256(out) }], { about: [targetFile] })
    : contradicted(false, 'postcondition failed: the renamed declaration is missing or the old name remains', undefined, { about: [targetFile] });
  if (!postOk) {
    return refusal('rename', providerId, input, postClaim, [
      'postcondition failed: the renamed declaration is missing or the old name remains',
    ]);
  }
  const claim = proven(true, [{
    kind: 'refactor',
    id: `rename:${targetFile}:${from}->${to}`,
    digest: sha256(original),
    note: `${spans.length} occurrence(s) renamed in ${targetFile}`,
  }], { about: [targetFile] });
  const ops = writeOps(input, output);
  return finish({
    transform: 'rename',
    providerId,
    input,
    output,
    claim,
    postconditions: postClaim,
    ops,
    reasons: [],
    meta: {
      file: targetFile,
      from,
      to,
      kind: target.kind,
      occurrences: spans.length,
      digest: analysis.digest,
    },
  });
}

/* --------------------------- 2. extractFunction --------------------------- */

export interface ExtractFunctionRequest {
  transform: 'extract';
  files: RefactorFiles;
  file: string;
  /** 1-based inclusive line range to extract. */
  startLine: number;
  endLine: number;
  name: string;
  /** Parameter names visible to the extracted lines (required to prove free variables). */
  params?: string[];
  provider?: string;
  allowWarnings?: boolean;
}

/** Identifiers that are globally available in regular script/module code. */
const GLOBALS = new Set([
  'console', 'Math', 'JSON', 'Date', 'Array', 'Object', 'String', 'Number', 'Boolean', 'BigInt',
  'Symbol', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'RegExp', 'Error', 'TypeError',
  'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'NaN', 'Infinity', 'undefined',
  'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'Buffer', 'process', 'globalThis', 'structuredClone', 'fetch', 'URL', 'URLSearchParams',
  'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal', 'crypto', 'performance',
  'require', 'module', 'exports', '__dirname', '__filename',
]);

const FORBIDDEN_IN_EXTRACT = [
  { re: /\breturn\b/, word: 'return' },
  { re: /\byield\b/, word: 'yield' },
  { re: /\bawait\b/, word: 'await' },
  { re: /\bbreak\b/, word: 'break' },
  { re: /\bcontinue\b/, word: 'continue' },
  { re: /\bthis\b/, word: 'this' },
  { re: /\bsuper\b/, word: 'super' },
  { re: /\barguments\b/, word: 'arguments' },
];

export function extractFunction(request: ExtractFunctionRequest): RefactorResult {
  const input = normalizeRefactorFiles(request.files);
  const provider = resolveProvider(request.provider, request.file);
  if (!provider) {
    return refusal('extract', 'none', input, unknown<boolean>(`no language provider for ${request.file}`), [
      `no language provider for ${request.file}`,
    ]);
  }
  const providerId = provider.id;
  const file = request.file;
  if (!input.has(file)) {
    return refusal('extract', providerId, input, contradicted(false, `${file} is not in the supplied files`), [
      `${file} is not in the supplied files`,
    ]);
  }
  const name = String(request.name ?? '');
  const valid = provider.validateName(name);
  if (!valid.ok) {
    return refusal('extract', providerId, input, contradicted(false, `invalid function name "${name}": ${valid.reason}`), [
      `invalid function name "${name}": ${valid.reason}`,
    ]);
  }
  const text = input.get(file)!;
  const lines = text.split('\n');
  const start = Number(request.startLine);
  const end = Number(request.endLine);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length) {
    const reason = `invalid line range ${String(request.startLine)}..${String(request.endLine)} for a ${lines.length}-line file`;
    return refusal('extract', providerId, input, contradicted(false, reason), [reason]);
  }
  const selected = lines.slice(start - 1, end);
  if (!selected.length || selected.every((l) => l.trim() === '')) {
    const reason = 'the selected range is empty';
    return refusal('extract', providerId, input, contradicted(false, reason), [reason]);
  }
  const body = selected.join('\n');

  // Preconditions for a safe extraction.
  for (const bad of FORBIDDEN_IN_EXTRACT) {
    if (bad.re.test(body)) {
      const reason = `the selected region contains \`${bad.word}\`, which changes meaning inside a separately extracted function`;
      return refusal('extract', providerId, input, unknown<boolean>(reason, { about: [file] }), [reason]);
    }
  }
  // Bracket balance of the selection.
  const counts = { '(': 0, '[': 0, '{': 0 } as Record<string, number>;
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  let depth = 0;
  for (const ch of body) {
    if (ch === '(' || ch === '[' || ch === '{') { counts[ch] = (counts[ch] || 0) + 1; depth += 1; }
    else if (ch === ')' || ch === ']' || ch === '}') {
      counts[pairs[ch]!] = (counts[pairs[ch]!] || 0) - 1;
      if (counts[pairs[ch]!]! < 0) depth -= 1;
      else depth -= 1;
    }
  }
  if (Object.values(counts).some((v) => v !== 0) || depth !== 0) {
    const reason = 'the selected region does not have balanced brackets';
    return refusal('extract', providerId, input, unknown<boolean>(reason, { about: [file] }), [reason]);
  }
  // The selected region must be able to stand as statements: each top-level
  // statement ends with `;` or `}` (ignoring trailing whitespace/comment-only).
  const trimmedBody = body.replace(/\/\/[^\n]*/g, '').trim();
  if (!trimmedBody || !(trimmedBody.endsWith(';') || trimmedBody.endsWith('}'))) {
    const reason = 'the selected region does not end at a statement boundary (expected `;` or `}`)';
    return refusal('extract', providerId, input, unknown<boolean>(reason, { about: [file] }), [reason]);
  }

  const params = [...new Set((request.params || []).map((p) => String(p)).filter(Boolean))];
  for (const p of params) {
    const pv = provider.validateName(p);
    if (!pv.ok) {
      return refusal('extract', providerId, input, contradicted(false, `invalid parameter "${p}": ${pv.reason}`), [
        `invalid parameter "${p}": ${pv.reason}`,
      ]);
    }
  }
  if (params.includes(name)) {
    return refusal('extract', providerId, input, contradicted(false, 'a parameter cannot have the same name as the function'), [
      'a parameter cannot have the same name as the function',
    ]);
  }

  // Free-variable analysis over the selection: every identifier use must be a
  // parameter, a global, or a property/keyword; local declarations inside the
  // selection are fine as long as they are declared before use within it.
  const files: ProviderFile[] = [...input.entries()].map(([path, t]) => ({ path, text: t }));
  const analysis = provider.analyze(files);
  const warnings = fileWarnings(analysis, file);
  if (warnings.length && !request.allowWarnings) {
    const reason = `the provider reported analysis warnings for ${file} (${warnings.join('; ')}); set allowWarnings to accept the risk`;
    return refusal('extract', providerId, input, unknown<boolean>(reason), [reason]);
  }
  // Collision with an existing declaration of the new function name in the file.
  if (analysis.symbols.some((s) => s.file === file && s.name === name)) {
    const reason = `a declaration named "${name}" already exists in ${file}`;
    return refusal('extract', providerId, input, contradicted(false, reason), [reason]);
  }
  const startOffset = lines.slice(0, start - 1).join('\n').length + (start > 1 ? 1 : 0);
  const endOffset = startOffset + body.length;
  const inside = analysis.references.filter((r) => r.file === file && r.start >= startOffset && r.end <= endOffset);
  const localDecls = new Set(inside.filter((r) => r.kind === 'declaration').map((r) => r.name));
  const allowed = new Set([...params, ...GLOBALS, ...localDecls]);
  const free: string[] = [];
  for (const ref of inside) {
    if (ref.kind === 'property' || ref.kind === 'shorthand') continue;
    if (ref.kind === 'declaration') continue;
    if (!allowed.has(ref.name) && !free.includes(ref.name)) free.push(ref.name);
  }
  if (free.length) {
    const reason = `the selected region references free identifier(s) not declared inside it or given as params: ${free.join(', ')}`;
    return refusal('extract', providerId, input, unknown<boolean>(reason, { about: [file] }), [reason]);
  }
  // A local declared inside the region and referenced outside it would lose its
  // binding when the declaration moves into the new function.
  const escaped = localDecls.size
    ? analysis.references.filter((r) => r.file === file
      && localDecls.has(r.name)
      && r.kind !== 'declaration'
      && r.kind !== 'property'
      && r.kind !== 'shorthand'
      && (r.start < startOffset || r.end > endOffset)).map((r) => r.name)
    : [];
  if (escaped.length) {
    const reason = `the selected region declares ${[...new Set(escaped)].join(', ')} which is referenced outside the region`;
    return refusal('extract', providerId, input, unknown<boolean>(reason, { about: [file] }), [reason]);
  }

  // Indentation: the call keeps the selection's own indent; the extracted
  // function is declared at module scope at the end of the file (its free
  // identifiers are proven to be params/globals only, so module scope is safe
  // and function hoisting keeps the call valid).
  const baseIndent = (/^\s*/.exec(selected[0]!) || [''])[0];
  const bodyLines = selected.map((l) => l);
  const nonEmpty = bodyLines.filter((l) => l.trim());
  const minIndent = nonEmpty.reduce((m, l) => Math.min(m, (/^\s*/.exec(l) || [''])[0].length), Infinity);
  const dedented = bodyLines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l));
  const innerIndent = '  ';
  const signature = `function ${name}(${params.join(', ')}) {`;
  const funcLines = [
    signature,
    ...dedented.map((l) => (l ? `${innerIndent}${l}` : l)),
    '}',
  ];
  const callLine = `${baseIndent}${name}(${params.join(', ')});`;
  const outLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i === start - 1) {
      outLines.push(callLine);
      i = end - 1;
      continue;
    }
    outLines.push(lines[i]!);
  }
  const outText = `${outLines.join('\n')}${outLines.length && outLines[outLines.length - 1] === '' ? '' : '\n'}\n${funcLines.join('\n')}\n`;
  const output = new Map(input);
  output.set(file, outText);
  const after = provider.analyze([...output.entries()].map(([path, t]) => ({ path, text: t })));
  const postOk = after.symbols.some((s) => s.file === file && s.name === name && s.kind === 'function');
  const postClaim: Claim<boolean> = postOk
    ? proven(true, [{ kind: 'refactor', id: `extract:${file}:${name}`, digest: sha256(outText) }], { about: [file] })
    : contradicted(false, 'postcondition failed: the extracted function is missing', undefined, { about: [file] });
  if (!postOk) {
    return refusal('extract', providerId, input, postClaim, ['postcondition failed: the extracted function is missing']);
  }
  const claim = proven(true, [{
    kind: 'refactor',
    id: `extract:${file}:${name}`,
    digest: sha256(text),
    note: `extracted lines ${start}-${end} into ${name}(${params.join(', ')})`,
  }], { about: [file] });
  return finish({
    transform: 'extract',
    providerId,
    input,
    output,
    claim,
    postconditions: postClaim,
    ops: writeOps(input, output),
    reasons: [],
    meta: { file, name, startLine: start, endLine: end, params },
  });
}

/* ----------------------------- 3. inlineFunction -------------------------- */

export interface InlineFunctionRequest {
  transform: 'inline';
  files: RefactorFiles;
  file: string;
  name: string;
  provider?: string;
  allowWarnings?: boolean;
}

/**
 * Inline a simple function: a single `return <expr>;` body, no parameters
 * referenced in a way requiring renaming (zero parameters only in this MVP),
 * and exactly one call site in the same file. The call site is replaced with
 * `(<expr>)`, and the declaration is removed.
 */
export function inlineFunction(request: InlineFunctionRequest): RefactorResult {
  const input = normalizeRefactorFiles(request.files);
  const provider = resolveProvider(request.provider, request.file);
  if (!provider) {
    return refusal('inline', 'none', input, unknown<boolean>(`no language provider for ${request.file}`), [
      `no language provider for ${request.file}`,
    ]);
  }
  const providerId = provider.id;
  const file = request.file;
  if (!input.has(file)) {
    return refusal('inline', providerId, input, contradicted(false, `${file} is not in the supplied files`), [
      `${file} is not in the supplied files`,
    ]);
  }
  const name = String(request.name ?? '');
  const text = input.get(file)!;
  const files: ProviderFile[] = [...input.entries()].map(([path, t]) => ({ path, text: t }));
  const analysis = provider.analyze(files);
  const warnings = fileWarnings(analysis, file);
  if (warnings.length && !request.allowWarnings) {
    const reason = `the provider reported analysis warnings for ${file} (${warnings.join('; ')}); set allowWarnings to accept the risk`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const decls = analysis.symbols.filter((s) => s.file === file && s.name === name);
  const top = decls.filter((s) => !s.parent);
  if (top.length !== 1 || decls.length !== 1) {
    const reason = decls.length === 0
      ? `function "${name}" is not declared in ${file}`
      : `"${name}" has multiple declarations in ${file}; inlining is ambiguous`;
    return refusal('inline', providerId, input, decls.length === 0
      ? contradicted(false, reason) : unknown<boolean>(reason), [reason]);
  }
  const decl = top[0]!;
  if (decl.kind !== 'function') {
    const reason = `"${name}" is a ${decl.kind}, not a function`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  if (decl.exported) {
    const reason = `"${name}" is exported; callers outside the supplied files may exist`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const declText = text.slice(decl.start, decl.end);
  if (/^async\b/.test(declText.trim())) {
    const reason = `"${name}" is async; inlining it would change the call from a Promise to a direct value`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  // Only simple `function name() { return <expr>; }` with no nested braces.
  const m = /^function\s+[A-Za-z_$][\w$]*\s*\(\s*\)\s*\{\s*return\s+([^;]*?)\s*;?\s*\}$/s.exec(declText.trim());
  if (!m) {
    const reason = `function "${name}" is not a zero-parameter single-return function that can be inlined safely`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const expr = m[1]!.trim();
  if (!expr || /\b(?:return|yield|await|this|super|arguments)\b/.test(expr)) {
    const reason = `the return expression of "${name}" uses constructs that cannot be inlined safely`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const refs = analysis.references.filter((r) => r.file === file && r.name === name);
  const calls = refs.filter((r) => r.kind === 'reference');
  if (calls.length !== 1) {
    const reason = calls.length === 0
      ? `"${name}" has no call site to inline in ${file}`
      : `"${name}" has ${calls.length} reference(s) in ${file}; only a unique call site is inlined`;
    return refusal('inline', providerId, input, calls.length === 0
      ? contradicted(false, reason) : unknown<boolean>(reason), [reason]);
  }
  const call = calls[0]!;
  // The reference must be followed by '(' and ')' with no args.
  const afterCall = text.slice(call.end);
  const callMatch = /^\s*\(\s*\)/.exec(afterCall);
  if (!callMatch) {
    const reason = `the reference to "${name}" at line ${call.line} is not a zero-argument call`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  // Remove the declaration and replace the call, applying both edits as sorted
  // non-overlapping ranges over the original offsets.
  const callStart = call.start;
  const callEnd = call.end + callMatch[0].length;
  const replacement = `(${expr})`;
  if (callStart >= decl.start && callEnd <= decl.end) {
    const reason = `the call to "${name}" is inside its own declaration`;
    return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
  }
  const ranges = [
    { start: callStart, end: callEnd, text: replacement },
    {
      start: decl.start,
      end: text[decl.end] === '\n' ? decl.end + 1 : decl.end,
      text: '',
    },
  ].sort((a, b) => a.start - b.start);
  let rebuilt = '';
  let pos = 0;
  for (const r of ranges) {
    if (r.start < pos) {
      const reason = 'the call site and declaration overlap';
      return refusal('inline', providerId, input, unknown<boolean>(reason), [reason]);
    }
    rebuilt += text.slice(pos, r.start) + r.text;
    pos = r.end;
  }
  rebuilt += text.slice(pos);
  const out = rebuilt;
  if (out === text) {
    return refusal('inline', providerId, input, unknown<boolean>('the text did not change'), ['the text did not change']);
  }
  const output = new Map(input);
  output.set(file, out);
  const after = provider.analyze([...output.entries()].map(([path, t]) => ({ path, text: t })));
  const remainingDecl = after.symbols.some((s) => s.file === file && s.name === name && !s.parent);
  const remainingRefs = after.references.some((r) => r.file === file && r.name === name);
  const postOk = !remainingDecl && !remainingRefs;
  const postClaim: Claim<boolean> = postOk
    ? proven(true, [{ kind: 'refactor', id: `inline:${file}:${name}`, digest: sha256(out) }], { about: [file] })
    : contradicted(false, 'postcondition failed: the inlined function or a reference to it remains', undefined, { about: [file] });
  if (!postOk) {
    return refusal('inline', providerId, input, postClaim, [
      'postcondition failed: the inlined function or a reference to it remains',
    ]);
  }
  const claim = proven(true, [{
    kind: 'refactor',
    id: `inline:${file}:${name}`,
    digest: sha256(text),
    note: `inlined ${name}() at line ${call.line}`,
  }], { about: [file] });
  return finish({
    transform: 'inline',
    providerId,
    input,
    output,
    claim,
    postconditions: postClaim,
    ops: writeOps(input, output),
    reasons: [],
    meta: { file, name, expression: expr, line: call.line },
  });
}

/* ------------------------------- composition ------------------------------ */

export type RefactorStep =
  | { kind: 'rename'; request: RenameSymbolRequest }
  | { kind: 'extract'; request: ExtractFunctionRequest }
  | { kind: 'inline'; request: InlineFunctionRequest };

export interface ComposedRefactorResult {
  status: RefactorStatus;
  claim: Claim<boolean>;
  steps: RefactorResult[];
  files: Map<string, string>;
  ops: Op[];
  inverseClaim: Claim<boolean>;
}

/**
 * Compose refactorings sequentially: each step's output becomes the next step's
 * input. The composed result is proven only when every step is proven; each
 * step keeps its own certificate in `steps`.
 */
export function composeRefactors(steps: readonly RefactorStep[]): ComposedRefactorResult {
  let files: Map<string, string> | null = null;
  const results: RefactorResult[] = [];
  const claims: Claim<boolean>[] = [];
  for (const step of steps) {
    let res: RefactorResult;
    if (step.kind === 'rename') {
      const request: RenameSymbolRequest = files ? { ...step.request, files } : step.request;
      res = renameSymbol(request);
    } else if (step.kind === 'extract') {
      const request: ExtractFunctionRequest = files ? { ...step.request, files } : step.request;
      res = extractFunction(request);
    } else {
      const request: InlineFunctionRequest = files ? { ...step.request, files } : step.request;
      res = inlineFunction(request);
    }
    results.push(res);
    claims.push(res.claim);
    files = res.files;
    if (res.status !== 'proven') break;
  }
  const combined = claims.length ? allOf(claims) : proven(true, [{ kind: 'refactor', id: 'empty', note: 'no steps' }]);
  const finalFiles = files || new Map<string, string>();
  const inputFiles = normalizeRefactorFiles(steps[0]?.request.files);
  const ops = files ? writeOps(inputFiles, finalFiles) : [];
  const inv = invertOps(ops);
  return {
    status: statusOf(combined),
    claim: combined,
    steps: results,
    files: finalFiles,
    ops,
    inverseClaim: inv.invertible,
  };
}

export { reverseOps };
