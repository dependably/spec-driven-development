/**
 * Spec format: parsing, validation, and chunking.
 *
 * The single source of truth for what a valid spec is. Ported from
 * `deploy/common/specfmt.py`, which it replaces — the Python ingest job now
 * calls `sdd parse --json` rather than parsing markdown itself.
 *
 * That seam matters more than validation alone: `chunkBody`'s H2 splitting and
 * character cap decide what actually gets embedded, and `oversizedSections`
 * warns authors about exactly that boundary. Two implementations would let the
 * warning describe one boundary while the index used another, which is a lie
 * that would be very hard to notice.
 */

import { parse as parseYaml } from 'yaml';

export const EDGE_TYPES: Record<string, string> = {
  supersedes: 'SUPERSEDES',
  'depends-on': 'DEPENDS_ON',
  references: 'REFERENCES',
  'conflicts-with': 'CONFLICTS_WITH',
  implements: 'IMPLEMENTS',
  amends: 'AMENDS'
};

/** kind -> the specs/ subdirectory it must live in. */
export const KIND_DIRS: Record<string, string> = {
  adr: 'adr',
  architecture: 'architecture',
  design: 'design',
  'work-item': 'work-items'
};

export const STATUSES = new Set(['draft', 'in-review', 'active', 'superseded', 'withdrawn']);
export const WORK_ITEM_TYPES = new Set(['bug', 'task', 'feature']);
/**
 * How the spec came to exist. "reconstructed" means sdd-backfill built it from
 * forge history rather than someone writing it at decision time — it must stay
 * visibly distinguishable all the way through to retrieval.
 */
export const PROVENANCES = new Set(['authored', 'reconstructed']);
export const STANDING_KINDS = new Set(['adr', 'architecture', 'design']);
export const CHUNK_MAX_CHARS = 3000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
/** Split before every `## ` at line start — the H2 retrieval boundary. */
const H2_SPLIT_RE = /^(?=## )/m;
const INVARIANTS_H2_RE = /^## +Invariants\b/im;

export interface Spec {
  id: string;
  title: string;
  kind: string;
  status: string;
  decided: string;
  reviewed_at: string;
  provenance: string;
  evidence: string[];
  components: string[];
  work_item_type: string;
  issue: string;
  mr: string;
  source_refs: string[];
  enforced_by: string[];
  corrections: string[];
  edges: Record<string, string[]>;
  body: string;
}

/** A spec that failed to parse, reported rather than thrown, so one bad file
 *  does not hide the other nine. */
export class SpecFormatError extends Error {}

function fail(message: string): never {
  throw new SpecFormatError(message);
}

function asString(v: unknown): string {
  return v === undefined || v === null ? '' : String(v);
}

/**
 * Controlled vocabulary for `components:`, from taxonomy.yml at the repo root.
 *
 * Groups are presentational; membership is flat. A term absent here is a
 * rejected spec, not a new tag — that is the whole point of the file.
 */
export function loadTaxonomy(text: string): Set<string> {
  const doc = parseYaml(text) ?? {};
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    fail('taxonomy.yml is not a mapping of group -> [terms]');
  }
  const terms = new Set<string>();
  for (const [name, group] of Object.entries(doc as Record<string, unknown>)) {
    if (group === null || group === undefined) continue;
    // A group written as a nested mapping instead of a list used to reach the
    // `for...of` below and throw a raw TypeError with a stack — an editing
    // mistake in a YAML file, reported as if the tool had broken.
    if (!Array.isArray(group)) {
      fail(`taxonomy.yml: group '${name}' must be a list of terms, not ${typeof group === 'object' ? 'a nested mapping' : typeof group}`);
    }
    for (const t of group) terms.add(String(t));
  }
  if (terms.size === 0) {
    // A freshly scaffolded repo ships this file fully commented out, on purpose:
    // the vocabulary is enforced at index time, so a plausible-looking default
    // would get baked into the `components:` of every spec written before anyone
    // noticed it was wrong. Failing here is the forcing function — so the message
    // has to name the next action, not just the symptom.
    fail(
      'taxonomy.yml defines no terms — uncomment and replace the example terms ' +
        'with this project\'s own vocabulary before writing the first spec'
    );
  }
  return terms;
}

/**
 * `path` or `path#Symbol` -> [path, symbol|null].
 *
 * `null` means "no anchor was written"; `''` means "an anchor was written and
 * is empty" — a trailing `#`, which is a typo for a symbol someone meant to
 * name. The distinction matters because only the second is an error, and
 * collapsing them (as the original Python did, via `symbol or None`) made that
 * error unreachable.
 */
export function splitSourceRef(ref: string): [string, string | null] {
  const i = ref.indexOf('#');
  if (i === -1) return [ref, null];
  return [ref.slice(0, i), ref.slice(i + 1)];
}

/**
 * @param relPath  path of the spec relative to specs/, e.g. `adr/ADR-foo.md`
 */
export function parseSpec(text: string, relPath: string, taxonomy: Set<string>): Spec {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) fail('no YAML frontmatter');

  let meta: unknown;
  try {
    meta = parseYaml(m[1]);
  } catch (e) {
    // Almost always an unquoted value containing a colon. Report it as a named
    // finding next to every other malformed spec, not as a stack trace.
    const detail = (e instanceof Error ? e.message : String(e)).replace(/\n/g, ' ');
    fail(`frontmatter is not valid YAML: ${detail}`);
  }
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    fail('frontmatter is not a mapping');
  }
  const meta_ = meta as Record<string, unknown>;

  for (const field of ['id', 'title', 'kind', 'status']) {
    if (!meta_[field]) fail(`missing required frontmatter field '${field}'`);
  }

  const specId = String(meta_.id);
  const kind = String(meta_.kind);
  if (!(kind in KIND_DIRS)) {
    fail(`unknown kind '${kind}'; valid: ${Object.keys(KIND_DIRS).sort().join(', ')}`);
  }
  const status = String(meta_.status);
  if (!STATUSES.has(status)) {
    fail(`unknown status '${status}'; valid: ${[...STATUSES].sort().join(', ')}`);
  }
  const decided = asString(meta_.decided);
  if (kind === 'adr' && !DATE_RE.test(decided)) {
    fail('kind: adr requires decided: YYYY-MM-DD');
  }

  // Layout checks. Both catch the same error — a spec copied as a starting
  // point and only half re-edited — which is otherwise invisible until someone
  // retrieves the wrong document.
  const parts = relPath.split('/');
  const subdir = parts.length > 1 ? parts[0] : '';
  if (subdir !== KIND_DIRS[kind]) {
    fail(`kind '${kind}' belongs in specs/${KIND_DIRS[kind]}/, found in specs/${subdir}/`);
  }
  const stem = parts[parts.length - 1].replace(/\.md$/, '');
  if (!stem.startsWith(specId)) {
    fail(`filename '${stem}' does not start with id '${specId}'`);
  }

  const provenance = asString(meta_.provenance) || 'authored';
  if (!PROVENANCES.has(provenance)) {
    fail(`unknown provenance '${provenance}'; valid: ${[...PROVENANCES].sort().join(', ')}`);
  }
  const evidence = ((meta_.evidence as unknown[]) ?? []).map(String);
  if (provenance === 'reconstructed') {
    // A reconstruction with no citations is indistinguishable from invention,
    // which is the one thing backfill must never put in the corpus.
    if (evidence.length === 0) {
      fail('provenance: reconstructed requires a non-empty evidence: list');
    }
    if (status === 'active') {
      fail(
        'provenance: reconstructed cannot be status: active — a human promotes ' +
          'a reconstruction after reviewing it'
      );
    }
  } else if (evidence.length > 0) {
    fail('evidence: is only valid on provenance: reconstructed');
  }

  // `reviewed_at` is the drift baseline. It must be a date the author set
  // deliberately, never the spec file's git mtime: a repo-wide cosmetic commit
  // would otherwise reset every spec's clock at once and silently disarm the
  // whole drift audit.
  const reviewedAt = asString(meta_.reviewed_at);
  if (reviewedAt && !DATE_RE.test(reviewedAt)) {
    fail(`reviewed_at must be YYYY-MM-DD, got '${reviewedAt}'`);
  }

  const components = (meta_.components as unknown[]) ?? [];
  if (!Array.isArray(components) || components.length === 0) {
    fail('components: must list at least one taxonomy term');
  }
  const unknown = components.map(String).filter((c) => !taxonomy.has(c));
  if (unknown.length > 0) {
    fail(`components not in taxonomy.yml: ${JSON.stringify(unknown)}`);
  }

  const workItemType = asString(meta_.work_item_type);
  if (kind === 'work-item') {
    if (!WORK_ITEM_TYPES.has(workItemType)) {
      fail(`kind: work-item requires work_item_type in ${[...WORK_ITEM_TYPES].sort().join(', ')}`);
    }
    if (!meta_.issue) fail('kind: work-item requires an issue: URL');
  } else if (workItemType) {
    fail(`work_item_type is only valid on kind: work-item (kind: ${kind})`);
  }

  const sourceRefs = ((meta_.source_refs as unknown[]) ?? []).map(String);
  for (const ref of sourceRefs) {
    const [refPath, symbol] = splitSourceRef(ref);
    if (!refPath) fail(`source_refs entry has no path: '${ref}'`);
    if (symbol !== null && symbol.trim() === '') {
      fail(`source_refs entry has an empty symbol anchor: '${ref}'`);
    }
  }

  // `enforced_by` names the gates that make an invariant binding. CONVENTIONS
  // §4 already says "a rule with no enforcement mechanism is an aspiration",
  // but in prose only — nothing could report an invariant with no gate, or a
  // gate deleted while the spec still claims it. Naming them in frontmatter
  // turns both into a grep, the same trick the `path#Symbol` anchor plays.
  const enforcedBy = ((meta_.enforced_by as unknown[]) ?? []).map(String);
  if (!Array.isArray(meta_.enforced_by ?? [])) fail('enforced_by: must be a list');
  for (const gate of enforcedBy) {
    if (!gate.trim()) fail('enforced_by entry is empty');
  }
  if (kind === 'work-item' && enforcedBy.length > 0) {
    // A work item records one change; the invariant it introduces belongs to
    // the standing spec it amends, which is where anyone would look for it.
    fail('enforced_by is only valid on standing specs — record it on the spec it amends');
  }

  const rawCorrections = (meta_.corrections as unknown[]) ?? [];
  if (!Array.isArray(rawCorrections)) fail('corrections: must be a list');
  const corrections: string[] = [];
  for (const entry of rawCorrections) {
    const e = entry as Record<string, unknown> | null;
    if (typeof e !== 'object' || e === null || Array.isArray(e) || !e.date || !e.what) {
      fail(
        'each corrections entry needs at least `date:` and `what:` — a ' +
          'correction with no record of what changed is not a log'
      );
    }
    if (!DATE_RE.test(String(e.date))) {
      fail(`corrections date must be YYYY-MM-DD, got '${String(e.date)}'`);
    }
    corrections.push(`${String(e.date)}: ${String(e.what)}`);
  }

  const edges = (meta_.edges as Record<string, unknown[]>) ?? {};
  const unknownEdges = Object.keys(edges)
    .filter((k) => !(k in EDGE_TYPES))
    .sort();
  if (unknownEdges.length > 0) {
    fail(`unknown edge types: ${JSON.stringify(unknownEdges)}`);
  }
  if (kind !== 'work-item') {
    for (const k of ['implements', 'amends']) {
      if (edges[k] && edges[k].length > 0) {
        fail(`'${k}' edges originate from work-item specs only`);
      }
    }
  }

  const outEdges: Record<string, string[]> = {};
  for (const k of Object.keys(EDGE_TYPES)) {
    outEdges[k] = ((edges[k] as unknown[]) ?? []).map(String);
  }

  return {
    id: specId,
    title: String(meta_.title),
    kind,
    status,
    decided,
    reviewed_at: reviewedAt,
    provenance,
    evidence,
    components: components.map(String),
    work_item_type: workItemType,
    issue: asString(meta_.issue),
    mr: asString(meta_.mr),
    source_refs: sourceRefs,
    enforced_by: enforcedBy,
    corrections,
    edges: outEdges,
    body: m[2].trim()
  };
}

/**
 * Non-structural gaps: the spec parses, but something is missing.
 *
 * Kept separate from parse errors on purpose. Ingest must not refuse to build
 * the whole index because one spec lacks a review date — that is a metadata
 * gap, not corruption, and taking retrieval offline over it is worse than the
 * gap. CI treats these as failures, where the cost lands on the one MR that
 * introduced them; ingest reports them and carries on.
 */
export function policyWarnings(spec: Spec): string[] {
  const out: string[] = [];
  if (STANDING_KINDS.has(spec.kind) && spec.status === 'active') {
    if (!spec.reviewed_at) {
      out.push('active standing spec has no reviewed_at — it has opted out of drift detection');
    }
    if (spec.source_refs.length === 0) {
      out.push(
        'active standing spec has no source_refs — nothing links it to the code it describes'
      );
    }
    // Only warn where the spec has actually claimed some rule is load-bearing.
    // A design doc with no `## Invariants` is not missing anything.
    if (INVARIANTS_H2_RE.test(spec.body) && spec.enforced_by.length === 0) {
      out.push(
        'active standing spec states `## Invariants` but names no enforced_by gates — ' +
          'an unenforced invariant is an aspiration, and nothing can report it as one'
      );
    }
  }
  return out;
}

/** Split on ## headings, then cap chunk size. Title prefixed for context. */
export function chunkBody(spec: Spec): string[] {
  const sections = spec.body.split(H2_SPLIT_RE);
  const chunks: string[] = [];
  for (const raw of sections) {
    let section = raw.trim();
    if (!section) continue;
    while (section.length > CHUNK_MAX_CHARS) {
      let cut = section.lastIndexOf('\n', CHUNK_MAX_CHARS);
      cut = cut > Math.floor(CHUNK_MAX_CHARS / 2) ? cut : CHUNK_MAX_CHARS;
      chunks.push(section.slice(0, cut));
      section = section.slice(cut).trim();
    }
    if (section) chunks.push(section);
  }
  if (chunks.length === 0) chunks.push(spec.title);
  return chunks.map((c) => `${spec.id}: ${spec.title}\n\n${c}`);
}

/**
 * H2 sections that exceed the chunk cap, as [heading, chars, chunks].
 *
 * A section over the cap is split mid-prose — often mid-table — so half of it
 * retrieves without the heading that gives it meaning. CONVENTIONS says H2s are
 * the retrieval unit; this is what tells an author when one stopped being one.
 */
export function oversizedSections(spec: Spec): Array<[string, number, number]> {
  const over: Array<[string, number, number]> = [];
  for (const raw of spec.body.split(H2_SPLIT_RE)) {
    const section = raw.trim();
    if (section.length <= CHUNK_MAX_CHARS) continue;
    const heading = section.split('\n')[0].trim();
    over.push([heading, section.length, Math.ceil(section.length / CHUNK_MAX_CHARS)]);
  }
  return over;
}
