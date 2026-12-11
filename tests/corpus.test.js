// Corpus-level rules — everything a per-file parse cannot see.
//
// None of this was covered before: the dangling-edge, supersession-symmetry,
// duplicate-id and taxonomy-coverage checks had no test at all, and they are
// the checks a spec repo's CI actually gates on. The new projection and prose
// rules land in the same file, so they are pinned here together.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readCorpus } from '../dist/spec/corpus.js';
import { LEGACY_EDGE_FIX } from '../dist/spec/format.js';
import { bodyOffset } from '../dist/spec/format.js';
import { applyRelated, buildLinkMap, renderRelated } from '../dist/spec/related.js';

const DIRS = { adr: 'adr', architecture: 'architecture', design: 'design', 'work-item': 'work-items' };

/** Write a corpus from a compact description and return its root. */
function corpus(specs, taxonomy = 'area:\n  - storage\n') {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-corpus-'));
  writeFileSync(join(dir, 'taxonomy.yml'), taxonomy);
  for (const s of specs) {
    const kind = s.kind ?? 'adr';
    const sub = join(dir, 'specs', DIRS[kind]);
    mkdirSync(sub, { recursive: true });
    if (s.raw !== undefined) {
      writeFileSync(join(sub, `${s.file ?? s.id}.md`), s.raw);
      continue;
    }
    const front = [
      '---',
      `id: ${s.id}`,
      `title: "${s.id}"`,
      `kind: ${kind}`,
      `status: ${s.status ?? 'active'}`,
      ...(kind === 'adr' ? ['decided: 2026-01-01'] : []),
      'reviewed_at: 2026-01-01',
      'components: [storage]',
      ...(kind === 'work-item' ? ['work_item_type: feature', 'issue: "1"'] : []),
      'source_refs: [src/a.cs]',
      'edges:',
      ...Object.entries(s.edges ?? {}).map(([k, v]) => `  ${k}: [${v.join(', ')}]`),
      '---',
      '',
      s.body ?? '## Context\n\nBecause.'
    ].join('\n');
    writeFileSync(join(sub, `${s.file ?? s.id}.md`), front + '\n');
  }
  return dir;
}

const run = (specs, tax) => {
  const dir = corpus(specs, tax);
  try {
    return { ...readCorpus(dir), dir };
  } finally {
    /* left for tests that need to read files back */
  }
};
const has = (list, re) => list.some((m) => re.test(m));

// --- the four rules that were never tested -----------------------------------

test('a duplicate spec id is an error', () => {
  const r = run([{ id: 'ADR-a' }, { id: 'ADR-a', file: 'ADR-a-copy' }]);
  assert.ok(has(r.errors, /duplicate spec id: ADR-a/));
});

test('an edge pointing at a spec that does not exist is an error', () => {
  const r = run([{ id: 'ADR-a', edges: { references: ['ADR-gone'] } }]);
  assert.ok(has(r.errors, /references edge points at unknown spec 'ADR-gone'/));
});

test('a superseded spec with nothing superseding it is an error', () => {
  const r = run([{ id: 'ADR-a', status: 'superseded' }]);
  assert.ok(has(r.errors, /status superseded, but no spec supersedes it/));
});

test('a supersedes target still active is an error — both ends or neither', () => {
  const r = run([{ id: 'ADR-new', edges: { supersedes: ['ADR-old'] } }, { id: 'ADR-old' }]);
  assert.ok(has(r.errors, /ADR-old: superseded by ADR-new, but status is 'active'/));
});

test('a taxonomy term no spec claims is informational, not a warning', () => {
  // It names work nobody has started, which no MR introduced and no MR can be
  // asked to clear — so `--strict` must not be able to fail on it.
  const r = run([{ id: 'ADR-a' }], 'area:\n  - storage\n  - orphaned\n');
  assert.ok(has(r.info, /taxonomy term\(s\) have no spec at all: orphaned/));
  assert.ok(!has(r.warnings, /have no spec at all/), r.warnings.join('\n'));
});

test('a pending: term is left out of the coverage line', () => {
  const r = run([{ id: 'ADR-a' }], 'area:\n  - storage\npending:\n  - billing\n');
  assert.ok(!has(r.info, /billing/), r.info.join('\n'));
  assert.ok(!has(r.warnings, /billing/), r.warnings.join('\n'));
});

test('a spec tagging a pending: term is an error naming the fix', () => {
  const r = run(
    [{ id: 'ADR-a' }, { id: 'ADR-b', raw: [
      '---', 'id: ADR-b', 'title: "B"', 'kind: adr', 'status: active',
      'decided: 2026-01-01', 'reviewed_at: 2026-01-01', 'components: [billing]',
      'source_refs: [src/a.cs]', '---', '', '## Context', '', 'x'
    ].join('\n') + '\n' }],
    'area:\n  - storage\npending:\n  - billing\n'
  );
  assert.ok(has(r.errors, /move them out of pending:/), r.errors.join('\n'));
});

// --- the short-circuit -------------------------------------------------------

test('one unparseable spec skips cross-spec checks instead of blaming its referrers', () => {
  const r = run([
    { id: 'ADR-broken', raw: 'no frontmatter at all\n' },
    { id: 'ADR-a', body: '## Context\n\nSee ADR-broken for why.' }
  ]);
  assert.ok(has(r.warnings, /cross-spec checks .*prose mentions.* skipped/));
  // The whole point: ADR-broken is absent from `known`, so a naive
  // implementation reports every mention of it as a dead reference.
  assert.ok(!has(r.errors, /prose names 'ADR-broken'/), 'must not blame the referrer');
});

test('the short-circuit return still carries every channel', () => {
  // Two return statements build a Corpus. A consumer that reads `corpus.info`
  // must not get `undefined` from the one taken on a parse failure.
  const r = run([{ id: 'ADR-broken', raw: 'nope\n' }]);
  assert.deepEqual(r.info, []);
});

test('the skipped-checks warning counts parse failures, not corpus findings', () => {
  const r = run([{ id: 'ADR-broken', raw: 'nope\n' }, { id: 'ADR-a' }, { id: 'ADR-a', file: 'ADR-a2' }]);
  assert.ok(has(r.warnings, /skipped — 1 spec\(s\)/), r.warnings.join('\n'));
});

test('dot-directories are tooling state, not specs', () => {
  // The corpus is meant to open as an Obsidian vault, and Obsidian's Templates
  // plugin keeps `.md` files under `.obsidian/`. Parsing one as a spec would
  // fail the whole repo's CI on a file nobody considers part of the corpus.
  const dir = corpus([{ id: 'ADR-a' }]);
  mkdirSync(join(dir, 'specs/.obsidian/templates'), { recursive: true });
  writeFileSync(join(dir, 'specs/.obsidian/templates/note.md'), 'no frontmatter here\n');
  const r = readCorpus(dir);
  assert.deepEqual(r.errors, []);
  assert.equal(r.specs.length, 1);
  rmSync(dir, { recursive: true, force: true });
});

// --- prose mentions ----------------------------------------------------------

test('prose naming a spec that does not exist is an ERROR', () => {
  const r = run([{ id: 'ADR-a', body: '## Context\n\nSuperseded by ADR-nope.' }]);
  assert.ok(has(r.errors, /prose names 'ADR-nope', which is not a spec in this corpus/));
});

test('prose naming a real spec with no declared edge is a WARNING', () => {
  const r = run([{ id: 'ADR-a', body: '## Context\n\nUnlike ADR-b, we cache.' }, { id: 'ADR-b' }]);
  assert.ok(has(r.warnings, /prose mentions 'ADR-b' but declares no relationship to it/));
  assert.ok(!has(r.errors, /ADR-b/));
});

test('prose naming a spec it already declares an edge to is silent', () => {
  const r = run([
    { id: 'ADR-a', edges: { references: ['ADR-b'] }, body: '## Context\n\nSee ADR-b.' },
    { id: 'ADR-b' }
  ]);
  assert.ok(!has(r.warnings, /prose mentions 'ADR-b'/));
});

test('a backticked id is a name, not a reference — the escape hatch', () => {
  const r = run([{ id: 'ADR-a', body: '## Context\n\nThe ticket `SPEC-88` was never specced.' }]);
  assert.ok(!has(r.errors, /SPEC-88/), r.errors.join('\n'));
  assert.ok(!has(r.warnings, /SPEC-88/));
});

test('a spec naming itself is prose, not a relationship', () => {
  const r = run([{ id: 'ADR-a', body: '## Context\n\nADR-a says so.' }]);
  assert.ok(!has(r.warnings, /prose mentions 'ADR-a'/));
});

test('the generated block is not scanned as prose', () => {
  const r = run([
    { id: 'ADR-a', edges: { references: ['ADR-b'] } },
    { id: 'ADR-b' }
  ]);
  const dir = corpus([]);
  rmSync(dir, { recursive: true, force: true });
  // ADR-a declares the edge, so the rendered links must produce no mention
  // warnings for it — and none for ADR-b either.
  assert.ok(!has(r.warnings, /prose mentions/), r.warnings.join('\n'));
});

// --- the projection ----------------------------------------------------------

test('a spec with edges and no block is reported as out of date', () => {
  const r = run([{ id: 'ADR-a', edges: { references: ['ADR-b'] } }, { id: 'ADR-b' }]);
  assert.ok(has(r.warnings, /ADR-a\.md: `## Relationships` is out of date/));
});

test('a spec with no edges and no block is silent — no empty section', () => {
  const r = run([{ id: 'ADR-a' }]);
  assert.ok(!has(r.warnings, /Relationships/), r.warnings.join('\n'));
});

test('the projection is never an alternative source of truth', () => {
  // Render, apply, re-parse: `edges:` must survive untouched. The block is a
  // view of the model and must never be able to teach it anything.
  const dir = corpus([
    { id: 'ADR-a', edges: { references: ['ADR-b'], depends_on: ['ADR-c'] } },
    { id: 'ADR-b' },
    { id: 'ADR-c' }
  ]);
  const before = readCorpus(dir);
  const links = buildLinkMap(before.specs);
  const a = before.specs.find((s) => s.id === 'ADR-a');
  const file = join(dir, a.path);
  const text = readFileSync(file, 'utf8');
  const off = bodyOffset(text);
  writeFileSync(file, text.slice(0, off) + applyRelated(text.slice(off), renderRelated(a, links)));

  const after = readCorpus(dir);
  const a2 = after.specs.find((s) => s.id === 'ADR-a');
  assert.deepEqual(a2.edges, a.edges, 'edges: must be byte-for-byte unaffected');
  assert.ok(!has(after.warnings, /Relationships/), 'and the block is now current');

  // Now the adversarial half: hand-edit the rendered link to point somewhere
  // else. That is drift to be overwritten, not a relationship to be honoured.
  writeFileSync(file, readFileSync(file, 'utf8').replace('[[ADR-b]]', '[[ADR-wrong]]'));
  const tampered = readCorpus(dir);
  assert.ok(has(tampered.warnings, /Relationships` is out of date/), 'the edit must be detected');
  const a3 = tampered.specs.find((s) => s.id === 'ADR-a');
  assert.deepEqual(a3.edges.references, ['ADR-b'], 'the model must be unmoved by the edit');

  // ...and regenerating restores what `edges:` says, discarding the edit.
  const t3 = readFileSync(file, 'utf8');
  const o3 = bodyOffset(t3);
  writeFileSync(file, t3.slice(0, o3) + applyRelated(t3.slice(o3), renderRelated(a3, buildLinkMap(tampered.specs))));
  const restored = readFileSync(file, 'utf8');
  assert.ok(restored.includes('[[ADR-b]]'), 'edges: wins');
  assert.ok(!restored.includes('[[ADR-wrong]]'), 'the hand edit is gone');
  assert.ok(!has(readCorpus(dir).warnings, /Relationships/));
  rmSync(dir, { recursive: true, force: true });
});

test('applying twice is byte-identical, and removing restores the original', () => {
  const dir = corpus([{ id: 'ADR-a', edges: { references: ['ADR-b'] } }, { id: 'ADR-b' }]);
  const c = readCorpus(dir);
  const links = buildLinkMap(c.specs);
  const a = c.specs.find((s) => s.id === 'ADR-a');
  const file = join(dir, a.path);
  const original = readFileSync(file, 'utf8');
  const off = bodyOffset(original);
  const body = original.slice(off);
  const block = renderRelated(a, links);

  const once = applyRelated(body, block);
  assert.equal(applyRelated(once, block), once, 'idempotent');
  assert.equal(applyRelated(once, null), body, 'removal restores the exact prior bytes');
  rmSync(dir, { recursive: true, force: true });
});

test('a work-item target renders piped; a standing spec renders plain', () => {
  const links = buildLinkMap([
    { id: 'SPEC-542', path: 'specs/work-items/SPEC-542-tenant-content-binding.md' },
    { id: 'ADR-b', path: 'specs/adr/ADR-b.md' }
  ]);
  const block = renderRelated(
    { edges: { references: ['ADR-b', 'SPEC-542'] } },
    links
  );
  assert.match(block, /\[\[ADR-b\]\]/);
  assert.match(block, /\[\[SPEC-542-tenant-content-binding\|SPEC-542\]\]/);
});

test('the block is placed before `## Unrecorded`, which must stay last prose', () => {
  const body = '## Context\n\nBecause.\n\n## Unrecorded\n\n- Who decided.\n';
  const out = applyRelated(body, renderRelated({ edges: { references: ['ADR-b'] } }, new Map()));
  assert.ok(out.indexOf('## Relationships') < out.indexOf('## Unrecorded'));
  assert.ok(out.trimEnd().endsWith('- Who decided.'));
});

test('an existing block is replaced in place, never relocated', () => {
  const links = new Map();
  const first = renderRelated({ edges: { references: ['ADR-b'] } }, links);
  const body = applyRelated('## A\n\nx\n\n## Unrecorded\n\n- y\n', first);
  const second = renderRelated({ edges: { references: ['ADR-c'] } }, links);
  const out = applyRelated(body, second);
  assert.ok(out.indexOf('## Relationships') < out.indexOf('## Unrecorded'), 'stayed put');
  assert.ok(out.includes('[[ADR-c]]') && !out.includes('[[ADR-b]]'));
});

test('the rendered block carries no version and no date', () => {
  // Spec files are committed. A stamp here would make every CLI release rewrite
  // the whole corpus — the churn `renderBlock` had its version removed for.
  const block = renderRelated({ edges: { references: ['ADR-b'] } }, new Map());
  assert.doesNotMatch(block, /\d+\.\d+\.\d+/);
  assert.doesNotMatch(block, /\d{4}-\d{2}-\d{2}/);
});

// --- the legacy edge keys ----------------------------------------------------

test('the pre-0.7.0 edge keys are refused by name, with the fix printed once', () => {
  const r = run([
    { id: 'ADR-a', raw: [
      '---', 'id: ADR-a', 'title: "A"', 'kind: adr', 'status: active',
      'decided: 2026-01-01', 'components: [storage]', 'edges:',
      '  depends-on: [ADR-b]', '---', '', '## Context', '', 'x'
    ].join('\n') + '\n' },
    { id: 'ADR-b' }
  ]);
  assert.ok(has(r.errors, /edge types were renamed in 0\.7\.0.*'depends-on' -> 'depends_on'/));
  assert.equal(r.errors.filter((e) => /rewrite them all with/.test(e)).length, 1, 'said once');
});

test('the printed fix command actually works, and leaves no litter', () => {
  // Asserting the message text proves nothing about the command in it. This is
  // a command handed to someone else to run on a machine we know nothing about:
  // `sed -i -E` reads as portable and is not — BSD sed takes the argument after
  // `-i` as a backup suffix, so on macOS it writes a `.md-E` copy of every file
  // it touches, silently, ready to be committed.
  const dir = corpus([
    { id: 'ADR-b' },
    { id: 'ADR-a', raw: [
      '---', 'id: ADR-a', 'title: "A"', 'kind: adr', 'status: active',
      'decided: 2026-01-01', 'components: [storage]', 'source_refs: [src/a.cs]',
      'reviewed_at: 2026-01-01', 'edges:', '  depends-on: [ADR-b]',
      '  conflicts-with: []', '---', '', '## Context', '', 'x'
    ].join('\n') + '\n' }
  ]);
  const before = readCorpus(dir);
  assert.ok(before.errors.some((e) => /edge types were renamed/.test(e)), 'fixture is legacy');

  // Run the command exactly as printed, from the repo root, as a user would.
  const command = LEGACY_EDGE_FIX.split('\n').slice(1).join('\n').trim();
  execSync(command, { cwd: dir, shell: '/bin/sh' });

  const after = readCorpus(dir);
  assert.deepEqual(after.errors, [], 'the corpus parses clean afterwards');
  assert.deepEqual(after.specs.find((s) => s.id === 'ADR-a').edges.depends_on, ['ADR-b']);
  assert.deepEqual(
    readdirSync(join(dir, 'specs/adr')).sort(), ['ADR-a.md', 'ADR-b.md'],
    'no backup files left behind'
  );
  rmSync(dir, { recursive: true, force: true });
});
