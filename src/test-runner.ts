// Test-command detection for the test-after-edit toggle.
//
// The engine never invents a test command: it reads the project's own
// configuration (package.json scripts, Cargo.toml, go.mod, pytest config, a
// Makefile `test` target) or uses an explicit `testCommand` override. When no
// trustworthy command exists it returns null and the caller reports that
// instead of guessing.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Opts } from './types.js';

export interface TestCommandInfo {
  command: string;
  /** Which file/override declared the command. */
  source: string;
  runner: string;
}

function safeRead(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function readJson(file: string): Record<string, any> | null {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * Detect the project's test command at `root`. Deterministic and read-only.
 * Order: explicit override → package.json → Cargo → Go → pytest → Makefile.
 */
export function detectTestCommand(root: string | null | undefined, opts: Opts = {}): TestCommandInfo | null {
  const override = String(opts.testCommand ?? '').trim();
  if (override) return { command: override, source: 'testCommand override', runner: 'custom' };
  if (!root) return null;
  const base = resolve(String(root));

  // Node / JS / TS projects.
  const pkgPath = join(base, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = readJson(pkgPath);
    if (pkg) {
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      const script = typeof scripts.test === 'string' ? scripts.test.trim() : '';
      if (script && !/no test specified/i.test(script)) {
        const pmRaw = typeof pkg.packageManager === 'string' ? pkg.packageManager : '';
        const pm = /^(pnpm|yarn|bun)/i.exec(pmRaw)?.[1]?.toLowerCase();
        const command = pm === 'pnpm' ? 'pnpm test' : pm === 'yarn' ? 'yarn test' : pm === 'bun' ? 'bun test' : 'npm test';
        return { command, source: 'package.json scripts.test', runner: pm || 'npm' };
      }
      const deps: Record<string, unknown> = {
        ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
        ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
      };
      if (deps.vitest) return { command: 'npx vitest run', source: 'package.json devDependencies (vitest)', runner: 'vitest' };
      if (deps.jest) return { command: 'npx jest', source: 'package.json devDependencies (jest)', runner: 'jest' };
      if (deps.mocha) return { command: 'npx mocha', source: 'package.json devDependencies (mocha)', runner: 'mocha' };
    }
  }

  // Rust.
  if (existsSync(join(base, 'Cargo.toml'))) {
    return { command: 'cargo test', source: 'Cargo.toml', runner: 'cargo' };
  }

  // Go.
  if (existsSync(join(base, 'go.mod'))) {
    return { command: 'go test ./...', source: 'go.mod', runner: 'go' };
  }

  // Python: only claim pytest when the project actually configures/depends on it.
  const pyConfigs = ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'setup.cfg', 'tox.ini'];
  const pyText = pyConfigs.filter((f) => existsSync(join(base, f))).map((f) => safeRead(join(base, f))).join('\n');
  if (existsSync(join(base, 'pytest.ini')) || /\bpytest\b/i.test(pyText)) {
    return { command: 'pytest', source: existsSync(join(base, 'pytest.ini')) ? 'pytest.ini' : 'Python dependencies', runner: 'pytest' };
  }

  // Deno task.
  for (const name of ['deno.json', 'deno.jsonc']) {
    if (!existsSync(join(base, name))) continue;
    const raw = safeRead(join(base, name));
    if (/["']?test["']?\s*:/.test(raw) && /tasks/i.test(raw)) {
      return { command: 'deno task test', source: `${name} tasks.test`, runner: 'deno' };
    }
  }

  // GNU make target.
  for (const name of ['Makefile', 'makefile', 'GNUmakefile']) {
    if (!existsSync(join(base, name))) continue;
    if (/^test\s*:/m.test(safeRead(join(base, name)))) {
      return { command: 'make test', source: `${name} test target`, runner: 'make' };
    }
  }
  return null;
}

/** Natural-language answer to "how do I run tests in this project?". */
export function describeTestCommand(root: string | null | undefined, opts: Opts = {}): string {
  const info = detectTestCommand(root, opts);
  const state = opts.testAfterEdit ? 'on' : 'off';
  if (!info) {
    const where = root ? ` (${resolve(String(root))})` : '';
    return `I could not determine a test command${where}: checked package.json scripts/dependencies, Cargo.toml, go.mod, pytest config and a Makefile test target.\nSet testCommand (thaum.json "testCommand" / SYMBOLIC_TEST_COMMAND) to declare one. Test-after-edit is ${state}.`;
  }
  return `Test command: \`${info.command}\` (from ${info.source}). Test-after-edit is ${state} — enable it with thaum.json "testAfterEdit": true, SYMBOLIC_TEST_AFTER_EDIT=1, or the X-Symbolic-Test: 1 header.`;
}
