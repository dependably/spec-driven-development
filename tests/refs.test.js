// `sdd validate --refs` — the spec -> code direction.
//
// The grading is the whole point and is what these tests pin: a missing path is
// an error, a missing symbol is a warning, and a vanished gate is a warning.
// Collapsing them would either block an MR on a legitimate rename or let a
// deleted compliance test go unreported — and the second is the one that rots
// silently, because deleting a test fails nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

// Run from inside a git hook, GIT_DIR and GIT_INDEX_FILE name the enclosing repo,
// and the fixture repos below would be built in it — overwriting its index and
// flipping core.bare. git names the variables itself, so the list cannot drift.
for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) {
  if (name !== '') delete process.env[name];
}

function git(dir, ...args) {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
}

/** A minimal but real spec repo: the validator refuses anything less. */
function specRepo({ refs = [], gates = [], status = 'active', kind = 'adr' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-refs-spec-'));
  writeFileSync(join(dir, 'taxonomy.yml'), 'area:\n  - storage\n');
  const kindDir = join(dir, 'specs', kind === 'work-item' ? 'work-items' : kind);
  mkdirSync(kindDir, { recursive: true });
  const id = kind === 'work-item' ? 'SPEC-1' : 'ADR-thing';
  const front = [
    '---',
    `id: ${id}`,
    `kind: ${kind}`,
    `status: ${status}`,
    'title: A thing',
    'decided: 2026-01-01',
    'reviewed_at: 2026-01-01',
    'provenance: authored',
    'components: [storage]',
    ...(kind === 'work-item' ? ['work_item_type: feature', 'issue: "1"'] : []),
    `source_refs: [${refs.map((r) => JSON.stringify(r)).join(', ')}]`,
    ...(kind === 'work-item' || gates.length === 0
      ? []
      : [`enforced_by: [${gates.map((g) => JSON.stringify(g)).join(', ')}]`]),
    '---',
    '',
    '## Context',
    '',
    'Because.',
    '',
    ...(gates.length && kind !== 'work-item' ? ['## Invariants', '', '- It holds.', ''] : [])
  ].join('\n');
  writeFileSync(join(kindDir, `${id}-a-thing.md`), front);
  return dir;
}

/** A source tree that is a real git repo, so the gate search can use git grep. */
function sourceRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-refs-src-'));
  git(dir, 'init', '-q');
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git(dir, 'add', '-A');
  execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], {
    stdio: 'ignore'
  });
  return dir;
}

function refs(spec, source, extra = []) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [CLI, 'validate', spec, '--refs', '--source', source, '--json', ...extra],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return { code: 0, ...JSON.parse(stdout) };
  } catch (e) {
    const out = e.stdout ?? '';
    return { code: e.status ?? 1, ...(out.trim() ? JSON.parse(out) : {}) };
  }
}

test('a source_refs path that no longer exists is an error', () => {
  const spec = specRepo({ refs: ['src/Gone.cs'] });
  const source = sourceRepo({ 'src/Present.cs': 'class Present {}' });
  const r = refs(spec, source);
  assert.equal(r.code, 1);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /source_refs 'src\/Gone\.cs' does not exist/);
});

test('a directory ref resolves — most real refs are directories, not files', () => {
  const spec = specRepo({ refs: ['src/Storage'] });
  const source = sourceRepo({ 'src/Storage/Thing.cs': 'class Thing {}' });
  const r = refs(spec, source);
  assert.equal(r.code, 0, JSON.stringify(r.errors));
  assert.equal(r.refs.source_refs_checked, 1);
});

test('a missing symbol is a warning, not an error — a rename looks identical', () => {
  const spec = specRepo({ refs: ['src/Thing.cs#OldName'] });
  const source = sourceRepo({ 'src/Thing.cs': 'class NewName {}' });
  const r = refs(spec, source);
  assert.equal(r.code, 0, 'must not block an MR on a rename');
  assert.equal(r.errors.length, 0);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /'OldName' does not appear/);
  // …but --strict is exactly how CI opts into treating it as a failure.
  assert.equal(refs(spec, source, ['--strict']).code, 1);
});

test('a symbol that is present passes', () => {
  const spec = specRepo({ refs: ['src/Thing.cs#Keeper'] });
  const source = sourceRepo({ 'src/Thing.cs': 'class Keeper {}' });
  assert.equal(refs(spec, source).code, 0);
});

test('a symbol anchored on a directory is an error, not a rename', () => {
  const spec = specRepo({ refs: ['src/Storage#Thing'] });
  const source = sourceRepo({ 'src/Storage/Thing.cs': 'class Thing {}' });
  const r = refs(spec, source);
  assert.equal(r.code, 1);
  assert.match(r.errors[0], /anchors a symbol on a directory/);
});

test('a vanished enforced_by gate is reported — the direction that rots silently', () => {
  const spec = specRepo({ refs: ['src/Thing.cs'], gates: ['MissingComplianceTests'] });
  const source = sourceRepo({ 'src/Thing.cs': 'class Thing {}' });
  const r = refs(spec, source);
  // A warning: deleting a test is not always wrong, but it must not be silent.
  assert.equal(r.code, 0);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /enforced_by 'MissingComplianceTests' appears nowhere/);
  assert.equal(r.refs.gates_checked, 1);
  assert.equal(refs(spec, source, ['--strict']).code, 1);
});

test('a gate that exists in the source passes', () => {
  const spec = specRepo({ refs: ['src/Thing.cs'], gates: ['RealComplianceTests'] });
  const source = sourceRepo({
    'src/Thing.cs': 'class Thing {}',
    'tests/RealComplianceTests.cs': 'class RealComplianceTests {}'
  });
  const r = refs(spec, source);
  assert.equal(r.code, 0, JSON.stringify(r.warnings));
});

test('superseded and work-item specs are out of scope, so the gate stays fixable', () => {
  // Both describe the past on purpose. Holding them to today's tree would
  // produce findings nobody can ever clear, which is how a gate gets disabled.
  const source = sourceRepo({ 'src/Present.cs': 'class Present {}' });
  for (const opts of [
    { refs: ['src/Gone.cs'], status: 'withdrawn' },
    { refs: ['src/Gone.cs'], kind: 'work-item' }
  ]) {
    const r = refs(specRepo(opts), source);
    assert.equal(r.code, 0, JSON.stringify(opts) + ' -> ' + JSON.stringify(r.errors));
    assert.equal(r.refs.specs_checked, 0);
  }
});

test('the run reports what it checked, so pointing at the wrong tree cannot look clean', () => {
  const spec = specRepo({ refs: ['src/Thing.cs'], gates: ['RealComplianceTests'] });
  const source = sourceRepo({
    'src/Thing.cs': 'class Thing {}',
    'tests/RealComplianceTests.cs': 'class RealComplianceTests {}'
  });
  const r = refs(spec, source);
  assert.equal(r.refs.specs_checked, 1);
  assert.equal(r.refs.source_refs_checked, 1);
  assert.equal(r.refs.gates_checked, 1);
});

test('--source pointing nowhere is fatal, never a clean run', () => {
  const spec = specRepo({ refs: ['src/Thing.cs'] });
  const r = refs(spec, join(tmpdir(), 'sdd-does-not-exist-' + process.pid));
  assert.equal(r.code, 2);
  assert.match(r.fatal, /does not exist/);
});

test('--source without --refs is refused rather than silently ignored', () => {
  const spec = specRepo({ refs: [] });
  try {
    execFileSync(process.execPath, [CLI, 'validate', spec, '--source', '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.fail('should have been refused');
  } catch (e) {
    assert.equal(e.status, 2);
    assert.match(e.stderr.toString(), /--source only means something with --refs/);
  }
});

test('without --refs nothing is checked against source, and the counts are absent', () => {
  const spec = specRepo({ refs: ['src/Gone.cs'] });
  const stdout = execFileSync(process.execPath, [CLI, 'validate', spec, '--json'], { encoding: 'utf8' });
  const r = JSON.parse(stdout);
  assert.equal(r.errors.length, 0, 'a missing path is invisible without --refs, by design');
  assert.equal(r.refs, undefined);
});

test('a non-git source tree reports NO answer on gates rather than a false one', () => {
  // git grep is the search; without a repo there is no search, and "we could
  // not look" must never be rendered as "the gate is gone".
  const spec = specRepo({ refs: ['src/Thing.cs'], gates: ['SomeComplianceTests'] });
  const plain = mkdtempSync(join(tmpdir(), 'sdd-refs-plain-'));
  mkdirSync(join(plain, 'src'), { recursive: true });
  writeFileSync(join(plain, 'src', 'Thing.cs'), 'class Thing {}');
  rmSync(join(plain, '.git'), { recursive: true, force: true });
  const r = refs(spec, plain);
  assert.equal(r.code, 0);
  assert.equal(r.warnings.length, 0);
});
