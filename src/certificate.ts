// Proof-carrying patch certificates.
//
// Drawing on proof-carrying code and the proof-carrying neuro-symbolic code
// line of work (Komendantskaya, 2025), an edit plan should not ask a harness to
// take its word for what it is about to write. Every emitted operation can carry
// a small certificate that says exactly what it claims: which file, what kind of
// edit rule (delete / insert / replace / mixed, following the edit-rule
// taxonomy of EditLord and PATCH), the sha256 of the removed and added text, and
// the anchor proof the engine actually holds — the tier, whether it was proved
// unique against the bytes read, how much context it had to grow, and how far it
// drifted from the @@ prior.
//
// A certificate is not a proof that the edit is *desirable*; it is a proof that
// the plan is the plan: change one byte of the old/new text, one path, one
// anchor claim, and the sha256 no longer matches. A harness, a CI job or a
// reviewer can re-derive the hash without trusting the engine's prose.
//
// Like every other mechanism here, this module is deterministic and invents
// nothing: a hunk without an anchor receipt gets `anchor: null`, not a guess.

import { createHash } from 'node:crypto';
import { hunkOld, hunkNew } from './diff-parser.js';
import type { Change, Hunk, Op } from './types.js';

/** What one hunk does, in the edit-rule taxonomy. */
export type EditRule = 'insert' | 'delete' | 'replace' | 'mixed' | 'noop';

/** What the engine can prove about where a hunk anchors. */
export interface AnchorProof {
  tier: string;
  /** True only when the anchor was proved unique against the read bytes. */
  unique: boolean;
  /** Context lines grown on each side to reach uniqueness. */
  pad: number;
  /** Distance from the @@ header line, when the header supplied a prior. */
  drift: number | null;
}

/** The certificate for one hunk of an update operation. */
export interface HunkCertificate {
  index: number;
  rule: EditRule;
  oldLines: number;
  newLines: number;
  /** sha256 of the oldString the harness will receive (empty string when none). */
  oldSha: string;
  /** sha256 of the newString the harness will receive. */
  newSha: string;
  anchor: AnchorProof | null;
}

/** The certificate for one planned operation. */
export interface PatchCertificate {
  /** Position of the operation in the emitted plan. */
  index: number;
  /** Target path; for a move this is `from -> to`. */
  path: string | null;
  kind: string;
  rules: EditRule[];
  /** sha256 of the file content for an add/write, otherwise null. */
  contentSha: string | null;
  hunks: HunkCertificate[];
  /** sha256 of the canonical body below; recomputed by verifyCertificate. */
  sha256: string;
}

/** The result of checking one serialized certificate. */
export interface CertificateCheck {
  ok: boolean;
  index?: number;
  reason?: string;
}

/** The result of checking a whole certificate list. */
export interface CertificateReport {
  ok: boolean;
  count: number;
  faults: CertificateCheck[];
  /** sha256 over all certificate hashes, or null when any certificate is broken. */
  digest: string | null;
}

const sha256 = (text: unknown): string => createHash('sha256').update(String(text ?? '')).digest('hex');
const lineCount = (text: string): number => (text ? text.split('\n').length : 0);

/**
 * Which edit rule does this hunk express?
 *
 *   insert  — adds lines, removes none
 *   delete  — removes lines, adds none
 *   replace — one contiguous edit block that both removes and adds
 *   mixed   — more than one edit block (e.g. a delete separated from an insert
 *             by context lines)
 *   noop    — neither adds nor removes anything
 */
export function classifyEditRule(changes: readonly Change[] | null | undefined): EditRule {
  let hasAdd = false;
  let hasDel = false;
  let blocks = 0;
  let inBlock = false;
  for (const c of changes || []) {
    if (c.type === 'ctx') { inBlock = false; continue; }
    if (c.type === 'add') hasAdd = true;
    else if (c.type === 'del') hasDel = true;
    else continue;
    if (!inBlock) { blocks += 1; inBlock = true; }
  }
  if (!hasAdd && !hasDel) return 'noop';
  if (hasAdd && !hasDel) return 'insert';
  if (hasDel && !hasAdd) return 'delete';
  return blocks > 1 ? 'mixed' : 'replace';
}

function hunkCertificate(hunk: Hunk, index: number): HunkCertificate {
  const old = hunkOld(hunk);
  const nw = hunkNew(hunk);
  const receipt = hunk.receipt;
  return {
    index,
    rule: classifyEditRule(hunk.changes),
    oldLines: lineCount(old),
    newLines: lineCount(nw),
    oldSha: sha256(old),
    newSha: sha256(nw),
    anchor: receipt
      ? {
        tier: String(receipt.tier ?? 'unknown'),
        unique: receipt.unique === true,
        pad: Number(receipt.pad) || 0,
        drift: receipt.drift == null ? null : Number(receipt.drift),
      }
      : null,
  };
}

/**
 * The canonical serialization the hash is taken over.
 *
 * Built field by field rather than with JSON.stringify(cert) so a certificate
 * that was serialized out and parsed back verifies identically regardless of
 * object key order, and so the anchor tuple is fixed and compact.
 */
function canonicalBody(cert: Omit<PatchCertificate, 'sha256'> | PatchCertificate): string {
  return JSON.stringify({
    index: cert.index,
    path: cert.path,
    kind: cert.kind,
    rules: cert.rules,
    contentSha: cert.contentSha,
    hunks: (cert.hunks || []).map((h) => ({
      index: h.index,
      rule: h.rule,
      oldLines: h.oldLines,
      newLines: h.newLines,
      oldSha: h.oldSha,
      newSha: h.newSha,
      anchor: h.anchor ? [h.anchor.tier, h.anchor.unique, h.anchor.pad, h.anchor.drift] : null,
    })),
  });
}

/** sha256 over a certificate's canonical body. */
export function certificateHash(cert: Omit<PatchCertificate, 'sha256'> | PatchCertificate): string {
  return sha256(canonicalBody(cert));
}

/** Build the certificates for the operations about to be emitted. */
export function buildCertificates(ops: readonly Op[] | null | undefined): PatchCertificate[] {
  return (ops || []).map((op, index) => {
    const path = op.kind === 'move' ? `${op.from} -> ${op.to}` : (op.path ?? null);
    const hunks: HunkCertificate[] = op.kind === 'update'
      ? (op.hunks || []).map((h, hi) => hunkCertificate(h, hi))
      : [];
    const rules: EditRule[] = op.kind === 'update'
      ? [...new Set(hunks.map((h) => h.rule))]
      : op.kind === 'add' || op.kind === 'write'
        ? ['insert']
        : op.kind === 'delete' ? ['delete'] : [];
    const contentSha = op.kind === 'add' || op.kind === 'write'
      ? sha256(op.content ?? '')
      : null;
    const body = { index, path, kind: op.kind, rules, contentSha, hunks };
    return { ...body, sha256: certificateHash(body) };
  });
}

/** Check one certificate: its hash must match its own body. */
/** The operation kinds a certificate may describe. */
const KNOWN_KINDS = new Set(['update', 'add', 'write', 'delete', 'move']);

export function verifyCertificate(cert: unknown): CertificateCheck {
  if (!cert || typeof cert !== 'object') return { ok: false, reason: 'not a certificate object' };
  const c = cert as PatchCertificate;
  const index = typeof c.index === 'number' ? c.index : undefined;
  if (typeof c.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(c.sha256)) {
    return { ok: false, index, reason: 'missing or malformed sha256' };
  }
  if (index == null || typeof c.path !== 'string' && c.path !== null
    || typeof c.kind !== 'string' || !Array.isArray(c.rules) || !Array.isArray(c.hunks)) {
    return { ok: false, index, reason: 'malformed certificate body' };
  }
  // A certificate pins a plan. An unknown kind (a typo, or an operation this
  // build cannot emit) has no rules and would otherwise verify against an empty
  // list, i.e. "prove" an operation nobody understands.
  if (!KNOWN_KINDS.has(c.kind)) {
    return { ok: false, index, reason: `unknown operation kind "${c.kind}"` };
  }
  let expected: string;
  try {
    expected = certificateHash(c);
  } catch {
    return { ok: false, index, reason: 'malformed certificate body' };
  }
  if (expected !== c.sha256) {
    return { ok: false, index, reason: 'sha256 does not match the certificate body' };
  }
  for (const h of c.hunks) {
    if (!h || typeof h.oldSha !== 'string' || typeof h.newSha !== 'string') {
      return { ok: false, index, reason: 'hunk certificate is missing its text hashes' };
    }
  }
  return { ok: true, index };
}

/** sha256 over the ordered certificate hashes: one value that pins a whole plan. */
export function certificateDigest(certs: readonly PatchCertificate[] | null | undefined): string {
  return sha256((certs || []).map((c) => String(c?.sha256 ?? '')).join('\n'));
}

/** Check a certificate list; any broken certificate fails the whole report. */
export function verifyCertificates(certs: unknown): CertificateReport {
  if (!Array.isArray(certs)) {
    return { ok: false, count: 0, faults: [{ ok: false, reason: 'certificates must be an array' }], digest: null };
  }
  const faults = certs.map((c) => verifyCertificate(c)).filter((r) => !r.ok);
  return {
    ok: faults.length === 0,
    count: certs.length,
    faults,
    digest: faults.length ? null : certificateDigest(certs as PatchCertificate[]),
  };
}
