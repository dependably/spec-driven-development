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

import { MarkerError, findMarkedBlock } from '../markers.js';

export const EDGE_TYPES: Record<string, string> = {
  supersedes: 'SUPERSEDES',
  depends_on: 'DEPENDS_ON',
  references: 'REFERENCES',
  conflicts_with: 'CONFLICTS_WITH',
  implements: 'IMPLEMENTS',
  amends: 'AMENDS'
};

/** Substring `readCorpus` matches to print the corpus-wide fix once. */
export const LEGACY_EDGE_MESSAGE = 'edge types were renamed in 0.7.0';

/**
 * The one command that rewrites a whole corpus, printed once per run.
 *
 * `perl -pi`, not `sed -i`. BSD sed takes the backup suffix as `-i`'s argument
 * and GNU sed does not, so there is no `sed -i` spelling that edits in place on
 * both — `sed -i -E` on macOS silently writes a `.md-E` copy of all 49 files
 * next to the originals, ready to be committed by anyone who trusted the
 * instruction. This is a command we hand to someone else to run on a machine we
 * know nothing about, and `tests/corpus.test.js` executes this exact string.
 */
export const LEGACY_EDGE_FIX =
  "every spec above uses the pre-0.7.0 edge keys — rewrite them all with:\n" +
  "    grep -rlE '^  (depends-on|conflicts-with):' specs \\\n" +
  "      | xargs perl -pi -e 's/^  depends-on:/  depends_on:/; " +
  "s/^  conflicts-with:/  conflicts_with:/'";

/** Renamed in 0.7.0. Present only so the parser can refuse the old spelling by
 *  name — never to accept it. */
export const LEGACY_EDGE_KEYS: Record<string, string> = {
  'depends-on': 'depends_on',
  'conflicts-with': 'conflicts_with'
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
 * SCM history rather than someone writing it at decision time — it must stay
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
const RELATED_H2_RE = /^## +Relationships\b/im;

/**
 * The generated `## Relationships` block — the projection of `edges:` into
 * wikilinks that Obsidian can build a graph from.
 *
 * The marked span encloses the whole H2 section, heading included: the section
 * is machine-owned in its entirety, not an H2 with a marker wrapped around it.
 * That is what lets the H2 splitter below stay ignorant of markers entirely.
 */
export const RELATED_BEGIN = '<!-- sdd:related:begin -->';
export const RELATED_END = '<!-- sdd:related:end -->';

/**
 * The body minus machine-owned blocks — what actually gets embedded.
 *
 * Responsible for *marker-delimited* blocks only, never for content guessed to
 * be generated from its heading or shape. That narrowness is what buys the
 * invariant the projection rests on: anything inside a machine-owned block is
 * presentation metadata, never retrieval content.
 *
 * Never throws. `parseSpec` has already refused a body whose markers do not
 * pair, so a parsed Spec cannot reach here malformed; an out-of-band caller
 * that does gets its body back unchanged rather than taking ingest down over a
 * marker typo.
 */
export function retrievableBody(body: string): string {
  let span;
  try {
    span = findMarkedBlock(body, RELATED_BEGIN, RELATED_END);
  } catch {
    return body;
  }
  if (!span) return body;
  return (body.slice(0, span.start).replace(/\n+$/, '\n') + body.slice(span.end)).trim();
}

/**
 * The single H2 split. Every consumer of the retrieval boundary goes through
 * here, so there is exactly one expression that decides where a retrieval unit
 * starts and ends.
 *
 * Two `spec.body.split(H2_SPLIT_RE)` calls used to sit twenty lines apart, and
 * adding a skip to one and not the other is precisely the divergence the header
 * of this file forbids — a warning describing one boundary while the index used
 * another.
 *
 * Order matters: machine-owned ranges are removed *before* the split, so the
 * splitter never has to know what a marker is. `## Relationships` is not an H2
 * that gets specially skipped; it is text that was never presented here.
 */
export function retrievalSections(body: string): string[] {
  return retrievableBody(body).split(H2_SPLIT_RE);
}

/**
 * Byte offset where the body starts, so a writer and the parser cannot disagree
 * about it.
 *
 * Exported because anything rewriting a spec file must *splice the original
 * text*, never rebuild it from `frontmatter + spec.body`: `parseSpec` trims the
 * body and re-parses the YAML, so a rebuild would attach whitespace and
 * YAML-restyling churn to every one-line edge change.
 */
export function bodyOffset(text: string): number | null {
  const m = FRONTMATTER_RE.exec(text);
  return m ? text.length - m[2].length : null;
}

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
  // The two kebab-case keys were renamed in 0.7.0 so the whole envelope reads
  // in one style (`source_refs`, `enforced_by`, `work_item_type` were already
  // snake_case). The old spelling is *refused by name* rather than quietly
  // accepted: a fallback would leave two spellings of the same key valid
  // indefinitely, and the one thing worse than a rename is a rename that never
  // finishes — the same call 0.2.0 made for `sdd.config.yml` -> `.sddconfig`.
  // Generic `unknown edge types: ["depends-on"]` would tell an author nothing,
  // so this names the new key and the command that rewrites a whole corpus.
  const legacy = Object.keys(edges).filter((k) => k in LEGACY_EDGE_KEYS).sort();
  if (legacy.length > 0) {
    const pairs = legacy.map((k) => `'${k}' -> '${LEGACY_EDGE_KEYS[k]}'`).join(', ');
    // Deliberately short. A whole corpus trips this at once, so the command that
    // fixes all of it is printed once by `readCorpus`, not 49 times here.
    fail(`${LEGACY_EDGE_MESSAGE}: ${pairs}`);
  }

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

  const body = m[2].trim();
  // The generated block is machine-owned, so its boundary has to be unambiguous
  // before anything downstream trusts it. A half-marker means a hand edit or a
  // bad merge: repairing it would silently destroy someone's text, and guessing
  // would let a hand-written section be embedded or dropped at random. A parse
  // error rather than a warning, because until it is fixed we cannot say what
  // should be embedded.
  try {
    findMarkedBlock(body, RELATED_BEGIN, RELATED_END);
  } catch (e) {
    if (e instanceof MarkerError) {
      fail(
        `generated \`## Relationships\` block: ${e.message} — fix the markers by ` +
          'hand; `sdd format` will not guess where the block ends'
      );
    }
    throw e;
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
    body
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
  // A hand-written `## Relationships` would sit alongside the generated block
  // rather than being replaced by it, leaving two sections claiming to say what
  // this spec relates to — and only one of them true. Checked against
  // `retrievableBody`, so the generated block never trips it.
  if (RELATED_H2_RE.test(retrievableBody(spec.body))) {
    out.push(
      '`## Relationships` is generated from `edges:` — rename this section, or ' +
        'delete it and let `sdd format` write it'
    );
  }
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
  const sections = retrievalSections(spec.body);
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
  for (const raw of retrievalSections(spec.body)) {
    const section = raw.trim();
    if (section.length <= CHUNK_MAX_CHARS) continue;
    const heading = section.split('\n')[0].trim();
    over.push([heading, section.length, Math.ceil(section.length / CHUNK_MAX_CHARS)]);
  }
  return over;
}

/**
 * Spec ids named in prose.
 *
 * `edges:` is the only place a *relationship* is declared, but prose names specs
 * constantly, and nothing has ever checked those names: a renamed or deleted
 * spec leaves dead text behind silently, and a relationship stated only in a
 * sentence never reaches the graph.
 *
 * A known-id set alone cannot find a *dead* reference — an id that is not in the
 * corpus is by definition not in the set. So a prefix pattern finds candidates
 * and the known set classifies them.
 *
 * The escape hatch is backticks, and it is the reason the masking below is not
 * optional: `ADR-foo` in prose means "this is a reference to that spec" and is
 * checked; `` `ADR-foo` `` means "I am naming this identifier" and is not. An
 * HTML comment would have been worse — invisible in rendered markdown, which is
 * the self-disarming-audit failure `reviewed_at` exists to prevent.
 */
export interface Mention {
  id: string;
  /** 1-based, into the body. */
  line: number;
}

/** The id namespaces CONVENTIONS fixes. */
export const ID_PREFIXES = ['ADR', 'ARCH', 'DESIGN', 'SPEC'];

/**
 * The defaults plus whatever namespaces this corpus actually uses, so a team
 * with its own prefix gets it checked as soon as one such spec exists — without
 * this file having to know about it, and without inventing an id grammar the
 * format does not otherwise have.
 */
export function idPrefixes(ids: string[]): string[] {
  const out = new Set(ID_PREFIXES);
  for (const id of ids) {
    const i = id.indexOf('-');
    if (i > 0) out.add(id.slice(0, i));
  }
  return [...out];
}

/** Replace every character but newlines, so offsets and line numbers survive. */
function blank(s: string): string {
  return s.replace(/[^\n]/g, ' ');
}

/**
 * Blank the generated block *in place*.
 *
 * `retrievableBody` deletes it, which is right for chunking and wrong here: a
 * block sitting above a mention would shift every line below it, and the
 * finding would be reported at a line the reader has to hunt around. Same rule
 * as the code and URL masks — mask, never delete, so an offset into this string
 * is still an offset into the body.
 */
function maskMarkedBlocks(body: string): string {
  let span;
  try {
    span = findMarkedBlock(body, RELATED_BEGIN, RELATED_END);
  } catch {
    return body;
  }
  if (!span) return body;
  return body.slice(0, span.start) + blank(body.slice(span.start, span.end)) + body.slice(span.end);
}

/**
 * Fenced code blocks.
 *
 * Indented (4-space) blocks are deliberately *not* treated as code: list
 * continuations in this corpus are indented two to four spaces, and masking
 * them would swallow real mentions.
 */
function maskFences(text: string): string {
  let fence: string | null = null;
  return text
    .split('\n')
    .map((line) => {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (fence === null) {
        if (open) fence = open[1];
        return open ? blank(line) : line;
      }
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      return blank(line);
    })
    .join('\n');
}

/** Inline code spans: a run of N backticks closes on the next run of exactly N. */
function maskInlineCode(text: string): string {
  const out = [...text];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    let n = 0;
    while (text[i + n] === '`') n++;
    let j = i + n;
    let close = -1;
    while (j < text.length) {
      if (text[j] !== '`') {
        j++;
        continue;
      }
      let k = 0;
      while (text[j + k] === '`') k++;
      if (k === n) {
        close = j;
        break;
      }
      j += k;
    }
    if (close === -1) {
      i += n;
      continue;
    }
    for (let p = i; p < close + n; p++) if (out[p] !== '\n') out[p] = ' ';
    i = close + n;
  }
  return out.join('');
}

/**
 * Link destinations, reference definitions, autolinks and bare URLs — an id in
 * a URL is a citation, not a claim that the spec exists here.
 *
 * Wikilinks are deliberately left alone: `[[ADR-nope]]` written by hand is a
 * dead reference and should be reported as one.
 */
function maskLinkTargets(text: string): string {
  const out = [...text];
  for (const re of [/\]\([^)]*\)/g, /^[ \t]*\[[^\]]+\]:[ \t]*\S+/gm, /<[^>\s]+>/g, /\b\w+:\/\/\S+/g]) {
    for (const m of text.matchAll(re)) {
      for (let p = m.index; p < m.index + m[0].length; p++) if (out[p] !== '\n') out[p] = ' ';
    }
  }
  return out.join('');
}

/**
 * Longest known id at a hyphen boundary; the full greedy candidate if none.
 *
 * This is what settles `ADR-foo` against `ADR-foo-bar`. The pattern is greedy,
 * so prose like "the ADR-foo-driven rollout" arrives here as one candidate; if
 * only `ADR-foo` is a real spec, that is the mention. The loop stops before the
 * bare namespace, so a genuinely dead id is reported in full and never as `ADR`.
 *
 * The cost is a one-segment typo — `ADR-foo-bra` where `ADR-foo` exists —
 * resolving to `ADR-foo` and going unreported. Taken deliberately, on the same
 * grading `refs.ts` uses: a false ERROR on ordinary English is what gets a gate
 * switched off; a false negative is not.
 */
function resolveMention(candidate: string, known: Set<string>): string {
  for (let s = candidate; s.includes('-'); s = s.slice(0, s.lastIndexOf('-'))) {
    if (known.has(s)) return s;
  }
  return candidate;
}

export function specMentions(
  body: string,
  opts: { prefixes: string[]; known: Set<string> }
): Mention[] {
  // The generated block is masked, not removed: it is a projection of `edges:`,
  // so scanning it would report every link it contains as a prose mention of
  // the edge it was rendered from — but deleting it would shift the line number
  // of every mention below it.
  const text = maskLinkTargets(maskInlineCode(maskFences(maskMarkedBlocks(body))));
  const re = new RegExp(
    `(?<![\\w/-])(?:${opts.prefixes.join('|')})-[A-Za-z0-9][A-Za-z0-9-]*`,
    'g'
  );
  const seen = new Map<string, number>();
  for (const m of text.matchAll(re)) {
    const after = text.slice(m.index + m[0].length);
    // `ADR-foo.md` is a path; `see ADR-foo.` is a sentence.
    if (/^\.[A-Za-z0-9]{1,4}\b/.test(after) || after.startsWith('/')) continue;
    const id = resolveMention(m[0].replace(/-+$/, ''), opts.known);
    if (!seen.has(id)) {
      seen.set(id, text.slice(0, m.index).split('\n').length);
    }
  }
  return [...seen].map(([id, line]) => ({ id, line }));
}
