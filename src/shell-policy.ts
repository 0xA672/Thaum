// Effect-based shell policy.
//
// The old policy was a denylist of destructive regexes, which by construction
// misses the command nobody thought of. This module asks `shell-effects` what a
// command actually does (files read/written/deleted, network use, executables)
// and decides against a small, explicit policy:
//
//   * anything the analyzer could not resolve is refused (fail closed), except
//     `opaque-execution` by allowlisted build/test runners;
//   * reads, writes and deletes must stay inside the configured root;
//   * network, writes and deletes are each opt-in;
//   * inline-code flags (`-e`, `-c`, `--eval`, …) are always refused, so
//     `node -e …` and `sh -c …` cannot hide behind an allowlisted runner.
//
// The verdict is a reason string or null (allowed). No heuristics about intent.

import { resolve, relative, isAbsolute } from 'node:path';
import { shellEffects } from 'shell-effects';
import { config } from './config.js';
import type { Opts } from './types.js';

// Runners whose own scripts are opaque but expected: a test/build invocation is
// normal agent behaviour. Anything else that is opaque is refused.
const DEFAULT_OPAQUE = 'npm,pnpm,yarn,bun,node,nodejs,python,python3,pytest,make,cargo,go,tsc,vitest,jest';

const INLINE_CODE = /(?:^|\s)(?:-e|-c|-p|-m|-r|-E|--eval|--exec|--print|--require|--import|--input-type)(?:\s|=|['"`]|$)/;

function listOf(value: unknown, fallback = ''): string[] {
  return String(value || fallback || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function allowlisted(command: string, cfg: Opts): boolean {
  const list = listOf(cfg.shellAllowlist);
  if (!list.length) return true;
  return list.some((prefix) => command === prefix || command.startsWith(`${prefix} `));
}

function normalizePath(p: unknown): string {
  const abs = resolve(String(p));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function insideRoot(p: unknown, root: unknown): boolean {
  const base = normalizePath(root);
  const abs = normalizePath(p);
  const rel = relative(base, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function analyzeCommand(command: string, cfg: Opts = config) {
  const root = resolve(cfg.root || process.cwd());
  try {
    return { root, effects: shellEffects(String(command), { cwd: root }) };
  } catch (err) {
    return { root, error: (err as Error).message };
  }
}

/**
 * @returns {string|null} null when the command is allowed, otherwise the reason.
 */
export function shellVerdict(command: string, cfg: Opts = config): string | null {
  const cmd = String(command || '').trim();
  if (!cmd) return 'empty command';
  if (cfg.shellPolicy === 'off') return null;
  if (!allowlisted(cmd, cfg)) return 'command is not in SYMBOLIC_SHELL_ALLOWLIST';

  const analysis = analyzeCommand(cmd, cfg);
  if (analysis.error) return `shell analysis failed: ${analysis.error}`;
  const e = analysis.effects;
  if (!e || typeof e !== 'object') return 'shell analysis returned no result';

  const paths = [...(e.reads || []), ...(e.writes || []), ...(e.deletes || [])];
  const outside = paths.find((p) => !insideRoot(p, analysis.root));
  if (outside) return `command touches a path outside the root: ${outside}`;

  if (cfg.shellPolicy === 'strict' && (e.unknown || []).length) {
    const u = e.unknown[0];
    return `command effects are not fully known (${u.reason}: ${u.text})`;
  }

  const blocking = (e.unknown || []).find((u) => u.reason !== 'opaque-execution');
  if (blocking) return `command effects are not fully known (${blocking.reason}: ${blocking.text})`;

  const opaque = (e.unknown || []).filter((u) => u.reason === 'opaque-execution');
  if (opaque.length) {
    const allowed = new Set(listOf(cfg.shellOpaqueAllow, DEFAULT_OPAQUE));
    const bad = opaque.find((u) => {
      const exe = String(u.text || '').trim().split(/\s+/)[0];
      return !allowed.has(exe) || INLINE_CODE.test(String(u.text || ''));
    });
    if (bad) return `refusing opaque execution (${bad.text})`;
  }

  if (e.network && !cfg.shellAllowNetwork) return 'command uses the network';
  if ((e.deletes || []).length && !cfg.shellAllowDeletes) return `command deletes ${e.deletes.length} path(s)`;
  if ((e.writes || []).length && !cfg.shellAllowWrites) return `command writes ${e.writes.length} path(s)`;
  return null;
}

/** Human-readable summary of what the analyzer saw (used by tools/explain). */
export function describeEffects(command: string, cfg: Opts = config): Record<string, unknown> {
  const analysis = analyzeCommand(command, cfg);
  if (analysis.error) return { error: analysis.error };
  return {
    root: analysis.root,
    ...analysis.effects,
    verdict: shellVerdict(command, cfg),
  };
}
