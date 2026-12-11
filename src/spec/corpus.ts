/**
 * Reading a whole spec repo: walk specs/, parse each file, then apply the
 * corpus-level rules that a per-file parse cannot see.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  EDGE_TYPES,
  LEGACY_EDGE_FIX,
  LEGACY_EDGE_MESSAGE,
  idPrefixes,
  specMentions,
  Spec,
  SpecFormatError,
  Taxonomy,
  bodyOffset,
  chunkBody,
  loadTaxonomy,
  oversizedSections,
  parseSpec,
  policyWarnings
} from './format.js';
import { buildLinkMap, relatedIsCurrent, renderRelated } from './related.js';

export interface ParsedSpec extends Spec {
  /** Path relative to the repo root, e.g. `specs/adr/ADR-foo.md`. */
  path: string;
  /**
   * 1-based file line the body starts on, so a finding in the body can be
   * reported at the line an editor will jump to rather than an offset into a
   * string the author never sees.
   */
  bodyLine: number;
  chunks: string[];
}

export interface Corpus {
  specs: ParsedSpec[];
  /** Parse failures, `path: message`. A corpus with any of these is invalid. */
  errors: string[];
  /** Author-fixable gaps — policy, oversized sections, undeclared mentions,
   *  stale Relationships. `--strict` promotes these. */
  warnings: string[];
  /** Corpus-level informational findings — a coverage checklist, never a
   *  defect in any spec, never promoted by `--strict`. */
  info: string[];
}

/** Blank lines `parseSpec`'s trim removed from the front of the body. */
function leadingBlank(text: string, offset: number): number {
  const body = text.slice(offset);
  return body.length - body.replace(/^\n+/, '').length;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    // Dot-directories are tooling state, not specs. `.obsidian/` is the one that
    // matters now that the corpus is meant to open as a vault: Obsidian's own
    // Templates plugin keeps `.md` files in there, and a template parsed as a
    // spec fails with `no YAML frontmatter` — taking the spec repo's CI down
    // over a file nobody thinks of as part of the corpus.
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

function parseFile(
  file: string,
  relFromRepo: string,
  relFromSpecs: string,
  taxonomy: Taxonomy,
  specs: ParsedSpec[],
  warnings: string[]
): void {
  const text = readFileSync(file, 'utf8');
  const spec = parseSpec(text, relFromSpecs, taxonomy);
  const offset = bodyOffset(text);
  const parsed: ParsedSpec = {
    ...spec,
    path: relFromRepo,
    // `parseSpec` trims the body, so the trimmed text can start below where
    // the frontmatter ends; count to the first non-blank line to stay exact.
    bodyLine: offset === null ? 1 : text.slice(0, offset).split('\n').length + leadingBlank(text, offset),
    chunks: chunkBody(spec)
  };
  specs.push(parsed);
  for (const w of policyWarnings(spec)) warnings.push(`${relFromRepo}: ${w}`);
  for (const [heading, chars, n] of oversizedSections(spec)) {
    warnings.push(
      `${relFromRepo}: \`${heading}\` is ${chars} chars and will split into ` +
        `${n} chunks — the tail retrieves without its heading`
    );
  }
}

function parseAll(
  repo: string,
  specsDir: string,
  taxonomy: Taxonomy,
  out: { specs: ParsedSpec[]; errors: string[]; warnings: string[] }
): void {
  for (const file of walk(specsDir)) {
    const relFromRepo = relative(repo, file).split(sep).join('/');
    const relFromSpecs = relative(specsDir, file).split(sep).join('/');
    try {
      parseFile(file, relFromRepo, relFromSpecs, taxonomy, out.specs, out.warnings);
    } catch (e) {
      if (!(e instanceof SpecFormatError)) throw e;
      out.errors.push(`${relFromRepo}: ${e.message}`);
    }
  }
}

function supersessions(specs: ParsedSpec[]): Map<string, string> {
  const supersededBy = new Map<string, string>();
  for (const s of specs) for (const t of s.edges.supersedes) supersededBy.set(t, s.id);
  return supersededBy;
}

function checkEdges(
  spec: ParsedSpec,
  known: Set<string>,
  supersededBy: Map<string, string>,
  errors: string[]
): void {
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

function checkProse(
  spec: ParsedSpec,
  declared: Set<string>,
  scope: { prefixes: ReturnType<typeof idPrefixes>; known: Set<string> },
  errors: string[],
  warnings: string[]
): void {
  for (const { id, line } of specMentions(spec.body, scope)) {
    // A spec naming itself is prose, not a relationship — nothing edges to itself.
    if (id === spec.id) continue;
    if (!scope.known.has(id)) {
      // Unconditional error, never gated on --strict: this is the same finding
      // as a dangling edge, reached through prose instead of frontmatter. And
      // retrieval makes it worse than it would be in a wiki — an agent reading
      // a chunk that says "see ADR-nope" will search, find something adjacent,
      // and carry on.
      errors.push(
        `${spec.path}:${spec.bodyLine + line - 1}: prose names '${id}', which is not a spec in ` +
          'this corpus — fix the id, or backtick it. Hyphenated English that ' +
          'starts with a namespace ("an ADR-style record") lands here too, and ' +
          'is not distinguishable from a dead id: backtick those as well.'
      );
    } else if (!declared.has(id)) {
      // Warning, because a mention is not necessarily a relationship. "Unlike
      // ADR-x, we..." is a passing reference, and promoting every one of these
      // would inflate `references:` — the edge CONVENTIONS calls the weakest
      // and says not to inflate. The author decides; nothing decides for them.
      warnings.push(
        `${spec.path}:${spec.bodyLine + line - 1}: prose mentions '${id}' but declares no ` +
          'relationship to it — add it to edges: (references: at least), or backtick it'
      );
    }
  }
}

function reportSkippedCrossChecks(errors: string[], warnings: string[], parseFailures: number): void {
  warnings.push(
    `cross-spec checks (edges, supersession, prose mentions) skipped — ${parseFailures} spec(s) ` +
      'failed to parse, which would make unrelated specs look broken'
  );
  // A repo that has not migrated trips the legacy-key refusal on every spec at
  // once. The per-file errors name which key is wrong; this names the one
  // command that fixes the whole corpus, and says it a single time. Last, so
  // it is the line still on screen when the run ends.
  if (errors.some((e) => e.includes(LEGACY_EDGE_MESSAGE))) {
    errors.push(LEGACY_EDGE_FIX);
  }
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
  const info: string[] = [];

  parseAll(repo, specsDir, taxonomy, { specs, errors, warnings });

  // --- corpus-level rules ---

  // Counted before anything below adds to `errors`: the skip warning says "spec(s)
  // failed to parse", and only these did. Corpus-level findings are not parse
  // failures and must not inflate it.
  const parseFailures = errors.length;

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
    reportSkippedCrossChecks(errors, warnings, parseFailures);
    return { specs, errors, warnings, info };
  }

  const known = new Set(ids);
  const supersededBy = supersessions(specs);

  for (const spec of specs) checkEdges(spec, known, supersededBy, errors);

  // --- the projection, and what prose claims ---
  //
  // Both need the complete corpus, so they sit below the short-circuit above:
  // a spec that failed to parse is absent from `known`, and every prose mention
  // of it in every *other* spec would report as a dead reference.
  const links = buildLinkMap(specs);
  const prefixes = idPrefixes(ids);

  for (const spec of specs) {
    // Warning, not an error: the block is excluded from the vector index by
    // construction, so a stale one cannot poison retrieval — it can only
    // mislead a reader, and one command fixes it. `--strict` promotes it, which
    // is the same contract `sdd update --check` has.
    if (!relatedIsCurrent(spec.body, renderRelated(spec, links))) {
      warnings.push(
        `${spec.path}: \`## Relationships\` is out of date with \`edges:\` — run \`sdd format\``
      );
    }

    const declared = new Set(Object.keys(EDGE_TYPES).flatMap((k) => spec.edges[k]));
    checkProse(spec, declared, { prefixes, known }, errors, warnings);
  }

  // Every other check runs spec -> code. Nothing runs code -> spec, so the
  // corpus can say a spec is stale but never that one is missing. taxonomy.yml
  // is the team's own list of subsystems worth naming, so it doubles as a
  // coverage checklist.
  //
  // Informational, not a warning: it names work nobody has done yet, which no MR
  // introduced and no MR can be asked to clear. As a `--strict` warning it made
  // the gate structurally red — every spec repo starts with more vocabulary than
  // specs — and a gate that is red for a reason nobody can act on is a gate that
  // gets switched off. Pending terms are excluded: parking a term under
  // `pending:` is the deliberate way to say "named, not yet specced".
  const covered = new Set(specs.flatMap((s) => s.components));
  const uncovered = [...taxonomy.terms].filter((t) => !covered.has(t)).sort();
  if (uncovered.length > 0) {
    info.push(
      `${uncovered.length} taxonomy term(s) have no spec at all: ${uncovered.join(', ')}`
    );
  }

  return { specs, errors, warnings, info };
}