/**
 * The two things every command needs to know about the source repo it is
 * pointed at: what SCM it came from, and whether `.sdd/` is ignored.
 *
 * Detection is only ever used to *offer* a value. Nothing here invents a SCM
 * project or a spec-repo URL and writes it unasked — a config full of plausible
 * guesses is worse than one that stopped and asked, because the guesses do not
 * announce themselves.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SDD_IGNORE_ENTRY = '.sdd/';

export interface RemoteInfo {
  /** The SCM host, e.g. `gitlab.com`. */
  host: string;
  /** The repo's path on the SCM, e.g. `group/project`. */
  project: string;
  /** The remote URL with its `.git` suffix stripped — a base for siblings. */
  stem: string;
}

export function gitRemote(repo: string): string | null {
  try {
    const out = execFileSync('git', ['-C', repo, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const url = out.trim();
    return url === '' ? null : url;
  } catch {
    // No git, no repo, or no `origin`. All three mean "cannot detect", which is
    // a normal state, not an error.
    return null;
  }
}

export function parseRemote(url: string | null): RemoteInfo | null {
  if (!url) return null;
  const stem = url.replace(/\.git$/, '');
  // scp-like syntax (`git@host:group/project`) is not a URL and never parses as one.
  const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(stem);
  if (scp && !stem.includes('://')) {
    return { host: scp[1], project: scp[2].replace(/^\/+/, ''), stem };
  }
  try {
    const parsed = new URL(stem);
    return { host: parsed.hostname, project: parsed.pathname.replace(/^\/+/, ''), stem };
  } catch {
    return null;
  }
}

/** gitlab | github, or undefined when the host says nothing — self-hosted instances
 *  are common and guessing one silently picks the wrong terminology and MCP. */
export function detectScmType(host: string): string | undefined {
  const h = host.toLowerCase();
  if (h.includes('gitlab')) return 'gitlab';
  if (h.includes('github')) return 'github';
  return undefined;
}

/** `<source-repo>.spec` is the naming convention; offered as a default only. */
export function suggestSpecRepoUrl(remote: RemoteInfo | null): string | undefined {
  return remote ? `${remote.stem}.spec.git` : undefined;
}

function ignoreLines(repo: string): string[] | null {
  const path = join(repo, '.gitignore');
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8').split('\n');
}

export function sddIsIgnored(repo: string): boolean {
  const lines = ignoreLines(repo);
  if (lines === null) return false;
  return lines.some((line) => {
    const entry = line.trim();
    return entry === '.sdd/' || entry === '.sdd' || entry === '/.sdd/' || entry === '/.sdd';
  });
}

export type IgnoreOutcome = 'present' | 'added' | 'would-add';

/** Append the entry if it is missing — never twice, and never rewriting the
 *  rest of a file whose ordering may be meaningful to its author. */
export function ensureSddIgnored(repo: string, check: boolean): IgnoreOutcome {
  if (sddIsIgnored(repo)) return 'present';
  if (check) return 'would-add';
  const path = join(repo, '.gitignore');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let prefix = '\n\n';
  if (current === '') prefix = '';
  else if (current.endsWith('\n')) prefix = '\n';
  writeFileSync(
    path,
    `${current}${prefix}# spec working state in source repos (methodology convention)\n${SDD_IGNORE_ENTRY}\n`
  );
  return 'added';
}
