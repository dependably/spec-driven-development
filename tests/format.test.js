// Format rules — the regression net for the parser the whole system depends on.
// Each case is a rule that, if it silently stopped firing, would let bad data
// into the index or a lie into retrieval.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHUNK_MAX_CHARS,
  SpecFormatError,
  chunkBody,
  loadTaxonomy,
  oversizedSections,
  parseSpec,
  policyWarnings,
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
  assert.deepEqual([...loadTaxonomy('a:\n  - x\nb:\n')], ['x']);
});
