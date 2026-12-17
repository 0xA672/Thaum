// Measure -> propose -> sign -> data -> behaviour.
//
// This module never infers anything from free text. It counts rows in the local
// metrics ledger, turns thresholds into concrete configuration proposals, and
// writes an accepted proposal into `thaum.json` as data. A human signs; the
// next process reads the same deterministic config it always did.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMetrics } from './metrics.js';
import type { Opts } from './types.js';

/** One config change the ledger justifies, with its evidence. */
export interface Proposal {
  id: number;
  kind: 'set-config';
  key: string;
  value: unknown;
  evidence: number;
  reason: string;
}

function configPath(root: string): string {
  return join(root, 'thaum.json');
}

/** Read thaum.json as a plain object (empty when absent). */
export function readConfig(root: string): Record<string, unknown> {
  const file = configPath(root);
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object`);
  }
  return parsed;
}

/**
 * Deterministic proposals from the metrics ledger. No model, no sampling:
 * the same ledger always yields the same list.
 * @returns {Array<{id:number, kind:string, key:string, value:any, evidence:number, reason:string}>}
 */
export function propose(root: string, opts: Opts = {}): Proposal[] {
  const rows = readMetrics(root, opts);
  const min = Number.isFinite(opts.minEvidence) ? Number(opts.minEvidence) : 2;
  const current = (opts.currentConfig as Record<string, unknown>) || readConfig(root);

  const count = (pred: (r: Record<string, any>) => boolean): number => rows.filter(pred).length;
  const badClean = count((r) => r.name === 'feedback'
    && r.tags?.ok === 'bad'
    && r.tags?.warnings === '0');
  const stale = count((r) => r.name === 'anchor'
    && (r.tags?.tier === 'stale' || r.tags?.outcome === 'not-unique'));
  // The harness's own verdicts. A rejected edit is ground truth about the
  // plan: the harness refused it, and it said why.
  const failed = (reason?: string): number => count((r) => r.name === 'tool_verdict'
    && r.tags?.verdict === 'failed'
    && (reason == null || r.tags?.reason === reason));
  const failedAny = failed();
  const notFound = failed('not_found') + failed('missing_file');
  const ambiguous = failed('ambiguous');

  const out: Array<Omit<Proposal, 'id'>> = [];
  if (badClean >= min && current.verify !== true) {
    out.push({
      kind: 'set-config',
      key: 'verify',
      value: true,
      evidence: badClean,
      reason: `${badClean} 'bad' feedback row(s) arrived with no warnings: the service was confidently wrong. `
        + 'Verifying the touched files after applying closes that gap.',
    });
  }
  if (stale >= min && current.preflightRead !== true) {
    out.push({
      kind: 'set-config',
      key: 'preflightRead',
      value: true,
      evidence: stale,
      reason: `${stale} anchor(s) were stale or ambiguous. Reading the file before planning makes the anchor come from real bytes.`,
    });
  }
  if (notFound >= min && current.preflightRead !== true) {
    out.push({
      kind: 'set-config',
      key: 'preflightRead',
      value: true,
      evidence: notFound,
      reason: `The harness rejected ${notFound} edit(s) because the removed lines were not in the file. `
        + 'Reading the file before planning anchors the change to the bytes that are actually there.',
    });
  }
  if (ambiguous >= min && current.preflightRead !== true) {
    out.push({
      kind: 'set-config',
      key: 'preflightRead',
      value: true,
      evidence: ambiguous,
      reason: `The harness rejected ${ambiguous} edit(s) because the removed lines matched more than one place. `
        + 'Reading the file first turns "matches in three files" into one concrete choice.',
    });
  }
  if (failedAny >= min && current.verify !== true) {
    out.push({
      kind: 'set-config',
      key: 'verify',
      value: true,
      evidence: failedAny,
      reason: `The harness rejected ${failedAny} of the calls it was given. `
        + 'Reading the touched files back after applying shows exactly which change landed.',
    });
  }

  out.sort((a, b) => b.evidence - a.evidence || a.key.localeCompare(b.key));
  return out.map((p, i) => ({ id: i + 1, ...p }));
}

/**
 * Write one proposal into thaum.json. Only `set-config` proposals are
 * applicable; anything else is refused rather than guessed.
 */
export function accept(root: string, id: unknown, opts: Opts = {}): Proposal & { file: string } {
  const proposals = propose(root, opts);
  const chosen = proposals.find((p) => p.id === Number(id));
  if (!chosen) throw new Error(`no proposal ${id}; run \`thaum learn\` to list them`);
  if (chosen.kind !== 'set-config') throw new Error(`proposal ${id} is not auto-applicable`);

  const file = configPath(root);
  const cfg = readConfig(root);
  cfg[chosen.key] = chosen.value;
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return { ...chosen, file };
}

/** Render proposals as terse text for the CLI. */
export function learnText(proposals: readonly Proposal[], totalRows: number): string {
  if (!proposals.length) {
    return `learn: no proposals (${totalRows} ledger row(s), nothing above threshold)`;
  }
  const lines = [`learn: ${proposals.length} proposal(s) from ${totalRows} ledger row(s)`];
  for (const p of proposals) {
    lines.push(`  ${p.id}. ${p.kind} ${p.key}=${JSON.stringify(p.value)}  evidence: ${p.evidence}`);
    lines.push(`     ${p.reason}`);
  }
  return lines.join('\n');
}
