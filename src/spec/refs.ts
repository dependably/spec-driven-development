/**
 * The spec -> code direction: do the things a spec claims to describe still
 * exist?
 *
 * This is the one check that has to run somewhere the *source* is, which is why
 * it could not live in the spec repo's CI and why `sdd-housekeeping` approximated
 * it from outside by comparing commit dates. A CLI installed in the source
 * repo's pipeline can simply look.
 *
 * Two failure modes, deliberately graded differently, following
 * `sdd-housekeeping` checks 7 and 10:
 *
 *   path gone     -> ERROR.   The spec points at a file or directory that is not
 *                             there. Nothing about that is ambiguous.
 *   symbol gone   -> warning. The file exists but the named symbol does not. A
 *                             legitimate rename looks exactly like this, and
 *                             "must not read as corruption" — so it surfaces
 *                             under --strict and stays out of the way otherwise.
 *   gate gone     -> warning. A name in `enforced_by` that appears nowhere in
 *                             the source. This is the direction that rots
 *                             silently: deleting a compliance test fails
 *                             nothing, and the spec goes on asserting a rule is
 *                             binding long after the thing that bound it was
 *                             removed.
 *
 * Scope is standing specs that still claim to be current. A `superseded` or
 * `withdrawn` spec describes the past on purpose, and a work item records one
 * change at one moment — holding either to today's tree would produce findings
 * that can never be fixed, which is how a gate gets switched off.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Spec, splitSourceRef } from './format.js';

export interface RefsReport {
  errors: string[];
  warnings: string[];
  /** Specs actually examined, so a run that checked nothing cannot look clean. */
  checked: number;
  refs: number;
  gates: number;
}

/** Historical by design — see the scope note above. */
const HISTORICAL = new Set(['superseded', 'withdrawn']);

function isCurrentStanding(spec: Spec): boolean {
  return spec.kind !== 'work-item' && !HISTORICAL.has(spec.status);
}

/**
 * Whether `name` appears anywhere in the source tree.
 *
 * `git grep` rather than a manual walk: it is fast on a large checkout and it
 * searches tracked files only, which is what we want — a match inside
 * `node_modules/` or a build directory would be evidence of nothing.
 */
function makeSourceSearcher(source: string): (name: string) => boolean | undefined {
  let usable = true;
  try {
    execFileSync('git', ['-C', source, 'rev-parse', '--is-inside-work-tree'], {
      stdio: ['ignore', 'ignore', 'ignore']
    });
  } catch {
    usable = false;
  }
  return (name: string): boolean | undefined => {
    if (!usable) return undefined;
    try {
      execFileSync('git', ['-C', source, 'grep', '--quiet', '--fixed-strings', '--', name], {
        stdio: ['ignore', 'ignore', 'ignore']
      });
      return true;
    } catch (e) {
      // git grep exits 1 for "no match" and >1 for a real error. Only the first
      // is an answer; anything else must not be reported as "the gate vanished".
      const status = (e as { status?: number }).status;
      return status === 1 ? false : undefined;
    }
  };
}

function checkSourceRef(
  spec: Spec,
  ref: string,
  source: string,
  errors: string[],
  warnings: string[]
): void {
  const [refPath, symbol] = splitSourceRef(ref);
  const full = join(source, refPath);
  if (!existsSync(full)) {
    errors.push(
      `${spec.id}: source_refs '${ref}' does not exist in the source repo — ` +
        'the spec describes code that has moved or gone'
    );
    return;
  }
  if (symbol === null) return;

  // A symbol anchor on a directory is not a rename, it is a malformed ref:
  // there is no file to look in, so it can never resolve.
  if (statSync(full).isDirectory()) {
    errors.push(
      `${spec.id}: source_refs '${ref}' anchors a symbol on a directory — ` +
        'a symbol anchor needs a file'
    );
    return;
  }
  let text: string;
  try {
    text = readFileSync(full, 'utf8');
  } catch (e) {
    warnings.push(`${spec.id}: source_refs '${ref}' could not be read (${(e as Error).message})`);
    return;
  }
  if (!text.includes(symbol)) {
    warnings.push(
      `${spec.id}: source_refs '${ref}' — the file exists but '${symbol}' does not appear ` +
        'in it; a rename looks exactly like this, so confirm before editing the spec'
    );
  }
}

function checkGate(
  spec: Spec,
  gate: string,
  search: (name: string) => boolean | undefined,
  warnings: string[]
): void {
  const found = search(gate);
  // Not a git repo, or git failed. "We could not look" is not "it is gone".
  if (found === undefined) return;
  if (!found) {
    warnings.push(
      `${spec.id}: enforced_by '${gate}' appears nowhere in the source repo — ` +
        'the spec claims an invariant is binding, but the gate that bound it is gone'
    );
  }
}

export function checkRefs(specs: Spec[], sourceDir: string): RefsReport {
  const source = resolve(sourceDir);
  const errors: string[] = [];
  const warnings: string[] = [];
  const search = makeSourceSearcher(source);
  let checked = 0;
  let refs = 0;
  let gates = 0;

  for (const spec of specs) {
    if (!isCurrentStanding(spec)) continue;
    checked++;

    for (const ref of spec.source_refs) {
      refs++;
      checkSourceRef(spec, ref, source, errors, warnings);
    }

    for (const gate of spec.enforced_by) {
      gates++;
      checkGate(spec, gate, search, warnings);
    }
  }

  return { errors, warnings, checked, refs, gates };
}
