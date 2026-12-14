// Where the package lives.
//
// Source runs from `src/`, the build emits into `dist/src/`, and both have to
// find the same repo-level files (package.json, examples/). Walking up to the
// nearest package.json is the one rule that holds for a test in `test/`, a
// compiled test in `dist/test/` and an installed CLI.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | null = null;

/** Nearest ancestor directory that holds a package.json. */
export function packageRoot(start?: string): string {
  if (cached) return cached;
  let dir = resolve(start ?? dirname(fileURLToPath(import.meta.url)));
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, 'package.json'))) {
      cached = dir;
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cached = process.cwd();
  return cached;
}

/** Absolute path to a repo-level file (`examples/messy-diff.txt`, `package.json`). */
export function repoFile(...parts: string[]): string {
  return join(packageRoot(), ...parts);
}

/** Test hook: forget the cached root. */
export function resetPackageRoot(): void {
  cached = null;
}
