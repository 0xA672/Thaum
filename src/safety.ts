// Content-level safety. Path shape alone (cleanPath) does not say whether an
// edit is dangerous, so this module inspects *what* is being touched and *what*
// bytes the diff would add. Everything is deterministic and zero-dependency.

import type { Op, Opts } from './types.js';

const SENSITIVE = [
  { re: /(^|\/)\.env(?:\.|$)/i, why: 'environment file' },
  { re: /(^|\/)\.git\/(?:hooks|config)(\/|$)/i, why: 'git internals' },
  { re: /(^|\/)\.github\/workflows\//i, why: 'CI workflow' },
  { re: /(^|\/)(?:id_rsa|id_ed25519|id_ecdsa)(?:\.|$)/i, why: 'private key' },
  { re: /\.(?:pem|key|p12|pfx|jks)$/i, why: 'key material' },
  { re: /(^|\/)(?:\.npmrc|\.netrc|\.pypirc|credentials|secrets)(?:\.|$)/i, why: 'credential store' },
  { re: /(^|\/)(?:Dockerfile|docker-compose[^/]*)$/i, why: 'container build' },
  { re: /(^|\/)package\.json$/i, why: 'package manifest (scripts)' },
  { re: /(^|\/)(?:Makefile|justfile)$/i, why: 'task runner' },
];

const SECRETS = [
  { re: /\bAKIA[0-9A-Z]{16}\b/, why: 'AWS access key id' },
  { re: /\bASIA[0-9A-Z]{16}\b/, why: 'AWS temporary access key id' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, why: 'GitHub token' },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/, why: 'Slack token' },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/, why: 'private key block' },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/, why: 'API secret key' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/, why: 'Google API key' },
  { re: /\b(?:api[_-]?key|apikey|secret|password|passwd|token|client[_-]?secret)\b\s*[:=]\s*["'][^"'\n]{8,}["']/i, why: 'inline credential assignment' },
  { re: /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/, why: 'Slack webhook URL' },
];

/** True when a repo-relative path points at something worth pausing over. */
export function sensitiveReason(path: unknown): string | null {
  const p = String(path || '').replace(/\\/g, '/');
  for (const { re, why } of SENSITIVE) if (re.test(p)) return why;
  return null;
}

/** Mask a matched secret so warnings never echo the credential itself. */
export function maskSecret(match: unknown): string {
  const s = String(match);
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-2)}`;
}

interface AddedLine {
  text: string;
  path: string | null;
}

function addedLines(op: Op): AddedLine[] {
  if (op.kind === 'add' || op.kind === 'write') {
    return String(op.content || '').split('\n').map((text) => ({ text, path: op.path }));
  }
  if (op.kind !== 'update') return [];
  const out = [];
  for (const h of op.hunks || []) {
    for (const c of h.changes) if (c.type === 'add') out.push({ text: c.text, path: op.path });
  }
  return out;
}

/**
 * @returns {{warnings: string[], blocking: string[], sensitive: Array<{path,why}>}}
 */
export function auditOps(ops: readonly Op[], opts: Opts = {}): {
  warnings: string[];
  blocking: string[];
  sensitive: Array<{ path: string; why: string }>;
} {
  const warnings: string[] = [];
  const blocking: string[] = [];
  const sensitive: Array<{ path: string; why: string }> = [];

  for (const op of ops || []) {
    const paths = op.kind === 'move' ? [op.from, op.to] : [op.path];
    for (const p of paths.filter((x): x is string => typeof x === 'string' && x.length > 0)) {
      const why = sensitiveReason(p);
      if (!why) continue;
      sensitive.push({ path: p, why });
      const msg = `sensitive path touched: ${p} (${why})`;
      if (opts.blockSensitive) blocking.push(msg);
      else warnings.push(msg);
    }
  }

  if (opts.scanSecrets !== false) {
    for (const line of addedLinesFrom(ops)) {
      for (const { re, why } of SECRETS) {
        const m = re.exec(line.text);
        if (!m) continue;
        const msg = `possible ${why} in ${line.path}: ${maskSecret(m[0])}`;
        if (opts.blockSecrets) blocking.push(msg);
        else warnings.push(msg);
        break;
      }
    }
  }

  return { warnings, blocking, sensitive };
}

function addedLinesFrom(ops: readonly Op[]): AddedLine[] {
  const out: AddedLine[] = [];
  for (const op of ops || []) out.push(...addedLines(op));
  return out;
}

export { SECRETS, SENSITIVE };
