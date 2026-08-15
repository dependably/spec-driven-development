/**
 * The `## Relationships` block: a rendering of `edges:` into wikilinks, for
 * renderers that cannot see the graph.
 *
 * `edges:` stays the canonical model — bare ids, resolved by id and never by
 * path, which is what makes a spec file movable. But Obsidian builds graph
 * edges and backlinks only from `[[wikilinks]]`, and does not linkify anything
 * inside YAML frontmatter, so the relationships this corpus records are
 * invisible to every tool but this CLI and Neo4j.
 *
 * This block closes that gap without moving the truth. It is a **projection**:
 * generated, byte-compared, and regenerated from `edges:` whenever the two
 * disagree. It must never become a second place a relationship can be stated —
 * a hand edit inside it is drift to be overwritten, not input to be honoured.
 *
 * It is excluded from the vector index (`retrievableBody` in `format.ts`), so
 * none of these links compete with real prose on similarity. It still travels
 * in `spec.body` onto the graph node, so a human reading a retrieved spec sees
 * them — "excluded from the vector index", not "invisible".
 */

import { findMarkedBlock } from '../markers.js';
import { EDGE_TYPES, RELATED_BEGIN, RELATED_END, Spec } from './format.js';

/** Just enough of a spec to point a link at it. */
export interface LinkTarget {
  id: string;
  /** Path relative to the repo root, e.g. `specs/adr/ADR-foo.md`. */
  path: string;
}

const UNRECORDED_H2_RE = /^## +Unrecorded\b/im;

/**
 * id -> filename stem, built from the corpus.
 *
 * The renderer resolves `id -> path -> stem` and never guesses a filename from
 * an id. That is the same reason paths were rejected as canonical identity: the
 * id is the identity, and the only authority on where it currently lives is the
 * corpus. It also means there is no work-item special case here — `SPEC-542`
 * living in `SPEC-542-tenant-content-binding.md` falls out of the general rule,
 * because `format.ts` requires only that a stem *start with* its id.
 */
export function buildLinkMap(specs: LinkTarget[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of specs) {
    map.set(s.id, s.path.split('/').pop()!.replace(/\.md$/, ''));
  }
  return map;
}

/** Obsidian resolves a wikilink by filename across the vault, so the link stays
 *  independent of the `specs/<kind>/` layout — the same portability `edges:` has. */
function wikilink(id: string, links: Map<string, string>): string {
  const stem = links.get(id);
  return !stem || stem === id ? `[[${id}]]` : `[[${stem}|${id}]]`;
}

/**
 * The block, or null when the spec has no edges at all.
 *
 * Null rather than an empty section: CONVENTIONS already fixes that an absent
 * `edges` means no edges rather than unknown ones, and an empty `## Relationships`
 * heading reads as one somebody forgot to fill in. It would also make the first
 * `sdd format` touch every spec in the corpus to add nothing.
 *
 * Deliberately carries no version and no date. Spec files are committed, and a
 * stamp here would make every CLI release rewrite the whole corpus — the exact
 * churn `renderBlock` had to have its version taken out of in 0.6.1.
 */
export function renderRelated(spec: Spec, links: Map<string, string>): string | null {
  const lines: string[] = [];
  for (const key of Object.keys(EDGE_TYPES)) {
    const targets = spec.edges[key] ?? [];
    if (targets.length === 0) continue;
    lines.push(`- **${key}** — ${targets.map((t) => wikilink(t, links)).join(', ')}`);
  }
  if (lines.length === 0) return null;
  return [
    RELATED_BEGIN,
    '## Relationships',
    '',
    '*Generated from `edges:` — run `sdd format` after changing them. Excluded from retrieval.*',
    '',
    ...lines,
    RELATED_END,
    ''
  ].join('\n');
}

/**
 * Insert, replace, or remove the block in a body.
 *
 * A block that already exists is replaced **in place and never relocated**: the
 * author may have positioned it deliberately, and moving text you did not write
 * is how a tool loses the right to touch the file at all.
 *
 * A new block goes immediately before `## Unrecorded` where that heading exists,
 * and at the end otherwise. A reconstructed spec is required to *end* with
 * `## Unrecorded` — what the record could not supply — and appending past it
 * would quietly break that rule in 47 of the 67 specs in the reference corpus.
 */
export function applyRelated(body: string, block: string | null): string {
  const span = findMarkedBlock(body, RELATED_BEGIN, RELATED_END, 'sdd:related');

  if (block === null) {
    // Edges emptied: take the separator with the block, so removing the last
    // edge restores the file to what it was before `sdd format` ever ran.
    if (!span) return body;
    let before = body.slice(0, span.start);
    if (before.endsWith('\n\n')) before = before.slice(0, -1);
    return (before + body.slice(span.end)).trimEnd() + '\n';
  }

  if (span) return body.slice(0, span.start) + block + body.slice(span.end);

  const m = UNRECORDED_H2_RE.exec(body);
  if (m) return body.slice(0, m.index) + block + '\n' + body.slice(m.index);
  return body.trimEnd() + '\n\n' + block;
}

/**
 * Whether the body already holds exactly this block — the `--check` question,
 * and the one `validate` asks.
 *
 * Byte comparison, so any hand edit inside the markers counts as drift,
 * including whitespace. The single exception is the span's own trailing
 * newline: `parseSpec` trims the body, so a block sitting at the end of a file
 * arrives here already stripped of it. Comparing strictly would report those
 * specs as drifted on every run, forever, no matter how many times they were
 * written — which is how a `--check` gate stops meaning anything.
 */
export function relatedIsCurrent(body: string, block: string | null): boolean {
  const span = findMarkedBlock(body, RELATED_BEGIN, RELATED_END, 'sdd:related');
  if (block === null) return span === null;
  if (span === null) return false;
  const found = body.slice(span.start, span.end);
  return found.replace(/\n$/, '') === block.replace(/\n$/, '');
}
