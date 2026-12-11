// Format rules — the regression net for the parser the whole system depends on.
// Each case is a rule that, if it silently stopped firing, would let bad data
// into the index or a lie into retrieval.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHUNK_MAX_CHARS,
  SpecFormatError,
  RELATED_BEGIN,
  RELATED_END,
  chunkBody,
  idPrefixes,
  loadTaxonomy,
  oversizedSections,
  parseSpec,
  policyWarnings,
  retrievableBody,
  specMentions,
  splitSourceRef
} from '../dist/spec/format.js';

const TAX = loadTaxonomy('concern:\n  - auth\n  - security\n');

function spec(front, body = '## Context\nx') {
  return `---\n${front}\n---\n\n${body}\n`;
}
const OK = 'id: ADR-x\ntitle: "X"\nkind: adr\nstatus: active\ndecided: 2026-01-01\nreviewed_at: 2026-01-02\ncomponents: [auth]';

function rejects(front, match, rel = 'adr/ADR-x.md') {
  assert.throws(() => parseSpec(spec(front), rel, TAX), (e) => {
    assert.ok(e instanceof SpecFormatError, 'should be a SpecFormatError');
    assert.match(e.message, match);
    return true;
  });
}

test('parses a well-formed spec', () => {
  const s = parseSpec(spec(OK), 'adr/ADR-x.md', TAX);
  assert.equal(s.id, 'ADR-x');
  assert.equal(s.reviewed_at, '2026-01-02');
  assert.equal(s.provenance, 'authored');
});

test('rejects frontmatter that is not valid YAML', () => {
  // The real-world case: an unquoted title containing a colon.
  rejects('id: ADR-x\ntitle: Auth stack: hybrid\nkind: adr\nstatus: active', /not valid YAML/);
});

test('rejects a filename that disagrees with the id', () => {
  rejects(OK, /does not start with id/, 'adr/ADR-different.md');
});

test('rejects a kind in the wrong directory', () => {
  rejects(OK, /belongs in specs\/adr\//, 'design/ADR-x.md');
});

test('rejects a component outside the taxonomy', () => {
  rejects(OK.replace('[auth]', '[nope]'), /not in taxonomy/);
});

test('an ADR requires a decided date', () => {
  rejects('id: ADR-x\ntitle: "X"\nkind: adr\nstatus: active\ncomponents: [auth]', /requires decided/);
});

// Provenance: a reconstruction must stay distinguishable from an authored spec.
test('reconstructed requires evidence', () => {
  rejects(OK.replace('status: active', 'status: draft') + '\nprovenance: reconstructed',
    /requires a non-empty evidence/);
});

test('reconstructed cannot be active — a human promotes it', () => {
  rejects(OK + '\nprovenance: reconstructed\nevidence: [commit:abc]', /cannot be status: active/);
});

test('evidence without reconstruction is rejected', () => {
  rejects(OK + '\nevidence: [commit:abc]', /only valid on provenance: reconstructed/);
});

test('implements/amends originate from work-item specs only', () => {
  rejects(OK + '\nedges:\n  amends: [ARCH-y]', /originate from work-item specs only/);
});

test('a corrections entry needs a date and what', () => {
  rejects(OK + '\ncorrections:\n  - why: no date or what', /needs at least/);
});

test('source_refs symbol anchors split, and an empty one is rejected', () => {
  assert.deepEqual(splitSourceRef('src/a.cs#Foo'), ['src/a.cs', 'Foo']);
  assert.deepEqual(splitSourceRef('src/a.cs'), ['src/a.cs', null]);
  rejects(OK + '\nsource_refs: ["src/a.cs#"]', /empty symbol anchor/);
});

test('enforced_by is rejected on a work-item spec', () => {
  rejects(
    'id: SPEC-1\ntitle: "X"\nkind: work-item\nstatus: active\ncomponents: [auth]\n' +
      'work_item_type: task\nissue: http://x/1\nenforced_by: [SomeGate]',
    /only valid on standing specs/,
    'work-items/SPEC-1-x.md'
  );
});

test('an empty enforced_by entry is rejected', () => {
  rejects(OK + '\nenforced_by: ["  "]', /enforced_by entry is empty/);
});

test('enforced_by parses onto the spec', () => {
  const s = parseSpec(spec(OK + '\nenforced_by: [GateA, GateB]'), 'adr/ADR-x.md', TAX);
  assert.deepEqual(s.enforced_by, ['GateA', 'GateB']);
});

// Policy gaps are warnings, never parse errors: refusing to index a corpus
// because one spec lacks a review date takes retrieval offline over metadata.
test('missing reviewed_at is a warning, not an error', () => {
  const s = parseSpec(spec(OK.replace('reviewed_at: 2026-01-02\n', '')), 'adr/ADR-x.md', TAX);
  assert.match(policyWarnings(s).join(' '), /no reviewed_at/);
});

// The direction that rots in silence: deleting a compliance test fails nothing,
// so an unenforced invariant has to be reportable from the spec side.
test('stated invariants with no enforced_by warn', () => {
  const body = '## Context\nx\n\n## Invariants\n**Rule**: async everywhere.';
  const s = parseSpec(spec(OK, body), 'adr/ADR-x.md', TAX);
  assert.match(policyWarnings(s).join(' '), /names no enforced_by gates/);

  const named = parseSpec(spec(OK + '\nenforced_by: [GateA]', body), 'adr/ADR-x.md', TAX);
  assert.equal(policyWarnings(named).join(' ').includes('enforced_by'), false);
});

test('no Invariants section means no enforced_by warning', () => {
  const s = parseSpec(spec(OK), 'adr/ADR-x.md', TAX);
  assert.equal(policyWarnings(s).join(' ').includes('enforced_by'), false);
});

test('chunks split on H2 and carry the title for context', () => {
  const s = parseSpec(spec(OK, '## Context\na\n\n## Decision\nb'), 'adr/ADR-x.md', TAX);
  const chunks = chunkBody(s);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((c) => c.startsWith('ADR-x: X\n\n')));
});

test('an oversized H2 is reported with its split count', () => {
  const big = '## Model\n' + 'x'.repeat(CHUNK_MAX_CHARS * 2);
  const s = parseSpec(spec(OK, big), 'adr/ADR-x.md', TAX);
  const [[heading, , n]] = oversizedSections(s);
  assert.equal(heading, '## Model');
  assert.ok(n >= 2);
  // The warning must describe the same boundary the index actually uses.
  assert.equal(chunkBody(s).length, n);
});

test('a taxonomy group written as a mapping is named, not a raw TypeError', () => {
  // Found while writing a fixture: an editing mistake in a YAML file used to
  // surface as `TypeError: (group ?? []) is not iterable` with a stack, which
  // reads as the tool being broken rather than the file.
  assert.throws(
    () => loadTaxonomy('area:\n  nested:\n    - storage\n'),
    (e) => e instanceof SpecFormatError && /group 'area' must be a list of terms/.test(e.message)
  );
  // A group left empty is a normal intermediate state, not a malformation.
  assert.deepEqual([...loadTaxonomy('a:\n  - x\nb:\n').terms], ['x']);
});

// --- pending: terms ----------------------------------------------------------
//
// The coverage checklist and the controlled vocabulary used to be one list, so
// naming a subsystem before speccing it meant accepting a permanent coverage
// finding. `pending:` is where a term waits, visibly, without being usable.

test('a term under pending: is parked, not vocabulary', () => {
  const t = loadTaxonomy('area:\n  - storage\npending:\n  - billing\n');
  assert.deepEqual([...t.terms], ['storage']);
  assert.deepEqual([...t.pending], ['billing']);
});

test('a term both live and pending is refused — the file must say one thing', () => {
  assert.throws(
    () => loadTaxonomy('area:\n  - storage\npending:\n  - storage\n'),
    (e) => e instanceof SpecFormatError && /'storage' is listed both as a live term/.test(e.message)
      && /pick one/.test(e.message)
  );
});

test('pending terms do not rescue a taxonomy that defines none', () => {
  // Nothing can be tagged with a pending term, so a file holding only those has
  // exactly as much vocabulary as an empty one — but it has visible terms in it,
  // so "defines no terms" reads as a bug unless it says why.
  assert.throws(
    () => loadTaxonomy('pending:\n  - billing\n  - search\n'),
    (e) => e instanceof SpecFormatError && /defines no terms/.test(e.message)
      && /the 2 pending: term\(s\) are placeholders, not yet usable/.test(e.message)
  );
});

test('a spec tagging a pending term is told to promote it, not that it does not exist', () => {
  // The generic "not in taxonomy.yml" would send the author to add a term the
  // file already contains.
  const tax = loadTaxonomy('concern:\n  - auth\npending:\n  - billing\n');
  assert.throws(
    () => parseSpec(spec(OK.replace('[auth]', '[billing]')), 'adr/ADR-x.md', tax),
    (e) => e instanceof SpecFormatError
      && /components lists pending taxonomy term\(s\): \["billing"\]/.test(e.message)
      && /move them out of pending:/.test(e.message)
  );
});

// --- the retrieval boundary --------------------------------------------------
//
// The generated `## Relationships` block is machine-owned presentation, and it
// must never reach the index. What makes that hold is that machine-owned ranges
// are removed *before* the H2 split, so the splitter never learns what a marker
// is — there is no boundary exception for the two consumers to disagree about.

const RELATED = [RELATED_BEGIN, '## Relationships', '', '- **references** — [[ADR-b]]', RELATED_END].join('\n');

test('the generated block is not a chunk, and its links never reach the index', () => {
  const s = parseSpec(spec(OK, `## Context\na\n\n## Decision\nb\n\n${RELATED}`), 'adr/ADR-x.md', TAX);
  const chunks = chunkBody(s);
  assert.equal(chunks.length, 2, 'still two prose sections');
  assert.ok(!chunks.some((c) => c.includes('[[')), 'no wikilink is ever embedded');
  assert.ok(!chunks.some((c) => c.includes('Relationships')));
});

test('chunkBody and oversizedSections still agree with a block present', () => {
  // The paired assertion above, repeated across the boundary change: if a skip
  // were added to one function and not the other, this is what would catch it.
  const big = '## Model\n' + 'x'.repeat(CHUNK_MAX_CHARS * 2);
  const s = parseSpec(spec(OK, `${big}\n\n${RELATED}`), 'adr/ADR-x.md', TAX);
  const [[, , n]] = oversizedSections(s);
  assert.equal(chunkBody(s).length, n);
});

test('an oversized block is skipped whole — the exclusion is total, not partial', () => {
  const fat = [RELATED_BEGIN, '## Relationships', '', '- ' + 'x'.repeat(CHUNK_MAX_CHARS * 2), RELATED_END].join('\n');
  const s = parseSpec(spec(OK, `## Context\na\n\n${fat}`), 'adr/ADR-x.md', TAX);
  assert.deepEqual(oversizedSections(s), [], 'never reported');
  assert.equal(chunkBody(s).length, 1, 'never split');
});

test('a body that is only a generated block falls back to the title', () => {
  const s = parseSpec(spec(OK, RELATED), 'adr/ADR-x.md', TAX);
  assert.deepEqual(chunkBody(s), ['ADR-x: X\n\nX']);
});

test('a body with no block is returned byte-identical — no gratuitous reformat', () => {
  const body = '## Context\n\na\n\n## Decision\n\nb';
  assert.equal(retrievableBody(body), body);
});

test('malformed markers are refused, never guessed', () => {
  for (const [body, match] of [
    [`## A\nx\n${RELATED_BEGIN}\nunclosed`, /never closed/],
    [`## A\nx\n${RELATED_END}\n`, /with no/],
    [`## A\n${RELATED_END}\ny\n${RELATED_BEGIN}\n`, /appears before/],
    [`${RELATED_BEGIN}\na\n${RELATED_END}\n${RELATED_BEGIN}\nb\n${RELATED_END}`, /nested or duplicated/],
    [`## A\ntext ${RELATED_BEGIN} more\nx\n${RELATED_END}`, /alone on its line/]
  ]) {
    assert.throws(
      () => parseSpec(spec(OK, body), 'adr/ADR-x.md', TAX),
      (e) => e instanceof SpecFormatError && /## Relationships/.test(e.message) && match.test(e.message),
      `expected ${match} for: ${body.slice(0, 40)}`
    );
  }
});

test('a hand-written `## Relationships` outside the block is a warning', () => {
  const s = parseSpec(spec(OK, '## Context\na\n\n## Relationships\n\n- see ADR-b'), 'adr/ADR-x.md', TAX);
  assert.ok(policyWarnings(s).some((w) => /`## Relationships` is generated/.test(w)));
  // ...and the generated one does not trip it.
  const g = parseSpec(spec(OK, `## Context\na\n\n${RELATED}`), 'adr/ADR-x.md', TAX);
  assert.ok(!policyWarnings(g).some((w) => /Relationships/.test(w)));
});

// --- prose mention detection -------------------------------------------------

const KNOWN = new Set(['ADR-foo', 'ADR-b', 'SPEC-542']);
const mentions = (body, known = KNOWN, prefixes = idPrefixes([...known])) =>
  specMentions(body, { prefixes, known }).map((m) => m.id);

test('a bare id in prose is a mention, with the line it is on', () => {
  const found = specMentions('## A\n\nsee ADR-foo here\n', { prefixes: idPrefixes([...KNOWN]), known: KNOWN });
  assert.deepEqual(found, [{ id: 'ADR-foo', line: 3 }]);
});

test('code is not prose — fences and inline spans are the escape hatch', () => {
  for (const body of [
    '```\nADR-foo\n```',
    '```yaml\nreferences: [ADR-foo]\n```',
    '~~~\nADR-foo\n~~~',
    'the id `ADR-foo` names it',
    'a ``literal `ADR-foo` `` span'
  ]) {
    assert.deepEqual(mentions(body), [], `should be masked: ${body}`);
  }
});

test('paths and URLs are citations, not claims', () => {
  for (const body of [
    'see specs/adr/ADR-foo.md',
    'at ADR-foo.md',
    'https://scm.example.com/wiki/ADR-foo',
    '[the one](./ADR-foo.md)',
    '[r]: /adr/ADR-foo',
    '<https://x/ADR-foo>'
  ]) {
    assert.deepEqual(mentions(body), [], `should be masked: ${body}`);
  }
  // ...but a sentence that merely ends in a full stop is prose.
  assert.deepEqual(mentions('replaced by ADR-foo.'), ['ADR-foo']);
});

test('a hand-written wikilink to a dead spec is still reported', () => {
  assert.deepEqual(mentions('see [[ADR-nope]]'), ['ADR-nope']);
  // A piped link yields both halves, deduped to the id.
  assert.deepEqual(mentions('see [[SPEC-542-slug|SPEC-542]]'), ['SPEC-542']);
});

test('the longest known id wins, and a dead id is never truncated to its namespace', () => {
  const known = new Set(['ADR-foo', 'ADR-foo-bar']);
  const p = idPrefixes([...known]);
  assert.deepEqual(mentions('ADR-foo-bar', known, p), ['ADR-foo-bar'], 'both known -> longest');
  assert.deepEqual(mentions('the ADR-foo-driven rollout', new Set(['ADR-foo']), p), ['ADR-foo'],
    'only the prefix is real -> that is the mention');
  assert.deepEqual(mentions('ADR-nope-at-all', new Set(['ADR-foo']), p), ['ADR-nope-at-all'],
    'nothing known -> report it whole, never as `ADR`');
});

test('the generated block is masked, not deleted — a mention below it keeps its line', () => {
  // Deleting the block would shift every line under it, so the finding would be
  // reported somewhere the reader has to hunt around for. Found by running the
  // checker over a corpus that had already been formatted.
  const body = ['## A', '', 'intro', '', RELATED, '', 'later text naming ADR-foo here'].join('\n');
  const [m] = specMentions(body, { prefixes: idPrefixes([...KNOWN]), known: KNOWN });
  assert.equal(m.id, 'ADR-foo');
  assert.equal(body.split('\n')[m.line - 1], 'later text naming ADR-foo here');
  // ...and the block's own link is still not a mention.
  assert.deepEqual(mentions(RELATED), []);
});

test('a repeated mention is one finding, at its first line', () => {
  const found = specMentions('## A\n\nADR-foo\n\nADR-foo again\n', {
    prefixes: idPrefixes([...KNOWN]), known: KNOWN
  });
  assert.deepEqual(found, [{ id: 'ADR-foo', line: 3 }]);
});

test('hyphenated English starting with a namespace is reported — a known cost', () => {
  // "an ADR-style record" yields `ADR-style`, which resolves to nothing and so
  // is graded an error. This is NOT separable from a genuinely dead id: the
  // corpus has 21 single-segment ids (`ARCH-overview`, `SPEC-542`), so no shape
  // rule tells `ADR-style` from `ADR-nope`. Pinned deliberately so the first
  // real occurrence is a decision about grading, not a surprise in CI. The
  // escape hatch is the same one everything else uses: backticks.
  const known = new Set(['ADR-foo']);
  const p = idPrefixes([...known]);
  assert.deepEqual(mentions('an ADR-style record', known, p), ['ADR-style']);
  assert.deepEqual(mentions('an `ADR-style` record', known, p), [], 'backticks exempt it');
});

test('a namespace no spec uses is invisible until one exists', () => {
  assert.deepEqual(mentions('see RFC-x', new Set(['ADR-foo']), idPrefixes(['ADR-foo'])), []);
  assert.deepEqual(mentions('see RFC-x', new Set(['RFC-y']), idPrefixes(['RFC-y'])), ['RFC-x']);
});
