/**
 * Reading a whole spec repo: walk specs/, parse each file, then apply the
 * corpus-level rules that a per-file parse cannot see.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  EDGE_TYPES,
  Spec,
  SpecFormatError,
  chunkBody,
  loadTaxonomy,
  oversizedSections,
  parseSpec,
  policyWarnings
} from './format.js';

export interface ParsedSpec extends Spec {
  /** Path relative to the repo root, e.g. `specs/adr/ADR-foo.md`. */
  path: string;
  chunks: string[];
}

export interface Corpus {
  specs: ParsedSpec[];
  /** Parse failures, `path: message`. A corpus with any of these is invalid. */
  errors: string[];
  /** Non-fatal gaps — policy, oversized sections, taxonomy coverage. */
  warnings: string[];
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

export function readCorpus(repo: string): Corpus {
  const specsDir = join(repo, 'specs');
  if (!existsSync(specsDir)) {
    throw new SpecFormatError(`no specs/ directory under ${repo}`);
  }
  const taxonomyPath = join(repo, 'taxonomy.yml');
  if (!existsSync(taxonomyPath)) {
    throw new SpecFormatError(
      'spec-repo has no taxonomy.yml at its root (required for components:)'
    );
  }
  const taxonomy = loadTaxonomy(readFileSync(taxonomyPath, 'utf8'));

  const specs: ParsedSpec[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const file of walk(specsDir)) {
    const relFromRepo = relative(repo, file).split(sep).join('/');
    const relFromSpecs = relative(specsDir, file).split(sep).join('/');
    try {
      const spec = parseSpec(readFileSync(file, 'utf8'), relFromSpecs, taxonomy);
      const parsed: ParsedSpec = { ...spec, path: relFromRepo, chunks: chunkBody(spec) };
      specs.push(parsed);
      for (const w of policyWarnings(spec)) warnings.push(`${relFromRepo}: ${w}`);
      for (const [heading, chars, n] of oversizedSections(spec)) {
        warnings.push(
          `${relFromRepo}: \`${heading}\` is ${chars} chars and will split into ` +
            `${n} chunks — the tail retrieves without its heading`
        );
      }
    } catch (e) {
      if (e instanceof SpecFormatError) errors.push(`${relFromRepo}: ${e.message}`);
      else throw e;
    }
  }

  // --- corpus-level rules ---
  const ids = specs.map((s) => s.id);
  for (const dup of [...new Set(ids.filter((i) => ids.indexOf(i) !== ids.lastIndexOf(i)))].sort()) {
    errors.push(`duplicate spec id: ${dup}`);
  }

  // Cross-spec checks are only meaningful once every spec parsed. A spec that
  // failed to parse is absent from `ids`, so everything referencing it looks
  // like a dangling edge, and anything it supersedes looks as though it was never retired — second
  // errors that send an author to the wrong file. Report the parse failures and
  // say the rest was skipped, rather than burying one real finding in artifacts.
  if (errors.length > 0) {
    warnings.push(
      `cross-spec checks (edges, supersession) skipped — ${errors.length} spec(s) ` +
        'failed to parse, which would make unrelated specs look broken'
    );
    return { specs, errors, warnings };
  }

  const known = new Set(ids);
  const supersededBy = new Map<string, string>();
  for (const s of specs) for (const t of s.edges.supersedes) supersededBy.set(t, s.id);

  for (const spec of specs) {
    for (const key of Object.keys(EDGE_TYPES)) {
      for (const target of spec.edges[key]) {
        if (!known.has(target)) {
          errors.push(`${spec.id}: ${key} edge points at unknown spec '${target}'`);
        }
      }
    }
    // Supersession must be stated on both ends, or retrieval keeps serving the
    // replaced spec alongside its replacement — similarity has no sense of
    // "newer wins".
    if (spec.status === 'superseded' && !supersededBy.has(spec.id)) {
      errors.push(`${spec.id}: status superseded, but no spec supersedes it`);
    }
    const by = supersededBy.get(spec.id);
    if (by && spec.status !== 'superseded') {
      errors.push(`${spec.id}: superseded by ${by}, but status is '${spec.status}'`);
    }
  }

  // Every other check runs spec -> code. Nothing runs code -> spec, so the
  // corpus can say a spec is stale but never that one is missing. taxonomy.yml
  // is the team's own list of subsystems worth naming, so it doubles as a
  // coverage checklist.
  const covered = new Set(specs.flatMap((s) => s.components));
  const uncovered = [...taxonomy].filter((t) => !covered.has(t)).sort();
  if (uncovered.length > 0) {
    warnings.push(
      `${uncovered.length} taxonomy term(s) have no spec at all: ${uncovered.join(', ')}`
    );
  }

  return { specs, errors, warnings };
}
