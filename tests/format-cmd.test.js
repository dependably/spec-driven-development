// `sdd format` — the command contract, exercised through the built CLI.
//
// The exit codes are what a pipeline gates on, so they are pinned here rather
// than inferred: 0 clean or written, 1 `--check` found drift, 2 fatal. The
// refusal on a corpus that does not parse is the one worth having a test for —
// it is the difference between reporting a problem and writing a broken
// wikilink into a committed file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function sdd(args) {
  try {
    return { code: 0, out: execFileSync('node', [CLI, ...args], { encoding: 'utf8' }) };
  } catch (e) {
    return { code: e.status, out: (e.stdout ?? '') + (e.stderr ?? '') };
  }
}

/** Two specs, one edging the other, so there is exactly one block to write. */
function repo({ broken = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-fmt-'));
  writeFileSync(join(dir, 'taxonomy.yml'), 'area:\n  - storage\n');
  mkdirSync(join(dir, 'specs', 'adr'), { recursive: true });
  const one = (id, edges) =>
    ['---', `id: ${id}`, `title: "${id}"`, 'kind: adr', 'status: active',
     'decided: 2026-01-01', 'reviewed_at: 2026-01-01', 'components: [storage]',
     'source_refs: [src/a.cs]', 'edges:', ...edges, '---', '', '## Context', '', 'x', ''].join('\n');
  writeFileSync(join(dir, 'specs/adr/ADR-a.md'), one('ADR-a', ['  references: [ADR-b]']));
  writeFileSync(join(dir, 'specs/adr/ADR-b.md'), one('ADR-b', []));
  if (broken) writeFileSync(join(dir, 'specs/adr/ADR-c.md'), 'not a spec at all\n');
  return dir;
}

const snapshot = (dir) =>
  Object.fromEntries(
    readdirSync(join(dir, 'specs/adr')).map((f) => [f, readFileSync(join(dir, 'specs/adr', f), 'utf8')])
  );

test('--check reports drift and exits 1; writing then checking exits 0', () => {
  const dir = repo();
  const before = snapshot(dir);

  const check = sdd(['format', dir, '--check']);
  assert.equal(check.code, 1);
  assert.match(check.out, /1 out of date/);
  assert.deepEqual(snapshot(dir), before, '--check must not write');

  assert.equal(sdd(['format', dir]).code, 0);
  assert.match(readFileSync(join(dir, 'specs/adr/ADR-a.md'), 'utf8'), /\[\[ADR-b\]\]/);

  const after = sdd(['format', dir, '--check']);
  assert.equal(after.code, 0);
  assert.match(after.out, /0 out of date/);

  // ...and a second write changes nothing.
  const written = snapshot(dir);
  sdd(['format', dir]);
  assert.deepEqual(snapshot(dir), written, 'idempotent');
  rmSync(dir, { recursive: true, force: true });
});

test('a corpus that does not parse is refused, and nothing is written', () => {
  const dir = repo({ broken: true });
  const before = snapshot(dir);
  const r = sdd(['format', dir]);
  assert.equal(r.code, 2);
  assert.match(r.out, /failed to parse/);
  assert.match(r.out, /links cannot be rendered/);
  assert.deepEqual(snapshot(dir), before, 'a half-formatted corpus is worse than none');
  rmSync(dir, { recursive: true, force: true });
});

test('--check and --fix together is a usage error, not a silent preference', () => {
  const dir = repo();
  assert.equal(sdd(['format', dir, '--check', '--fix']).code, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('--fix is the default spelled out loud', () => {
  const dir = repo();
  assert.equal(sdd(['format', dir, '--fix']).code, 0);
  assert.match(readFileSync(join(dir, 'specs/adr/ADR-a.md'), 'utf8'), /## Relationships/);
  rmSync(dir, { recursive: true, force: true });
});

test('a repo with no specs/ is fatal, not an empty success', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-fmt-empty-'));
  assert.equal(sdd(['format', dir]).code, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('--json reports what changed', () => {
  const dir = repo();
  const r = sdd(['format', dir, '--check', '--json']);
  assert.deepEqual(JSON.parse(r.out), { specs: 2, changed: ['specs/adr/ADR-a.md'] });
  rmSync(dir, { recursive: true, force: true });
});
