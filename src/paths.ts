/**
 * Locating the package's own files at runtime.
 *
 * `sdd` is normally installed globally, so nothing the CLI ships may be
 * resolved against the current working directory — that directory is the user's
 * repo, not ours. Walking up from this module to the nearest package.json
 * survives every layout we actually get built into (`dist/` when published, a
 * `tsc --watch` tree locally, a nested `node_modules/@dependably/sdd`) without
 * hard-coding how deep the module sits.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let rootCache: string | undefined;

export function packageRoot(): string {
  if (rootCache !== undefined) return rootCache;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) {
      rootCache = dir;
      return dir;
    }
    const parent = dirname(dir);
    // Stop at the filesystem root rather than looping forever on a broken install.
    if (parent === dir) {
      throw new Error(
        'sdd: cannot locate the package root (no package.json above ' +
          `${dirname(fileURLToPath(import.meta.url))}) — the install looks damaged; reinstall @dependably/sdd`
      );
    }
    dir = parent;
  }
}

export function packageVersion(): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8'));
    const version = (pkg as { version?: unknown }).version;
    if (typeof version === 'string') return version;
  } catch {
    // fall through — a version string is never worth crashing a write for
  }
  return 'unknown';
}

/** A path inside the package's shipped `templates/` tree. */
export function templatePath(...parts: string[]): string {
  return join(packageRoot(), 'templates', ...parts);
}
