// `sdd validate` — the severity contract, exercised through the built CLI.
//
// The exit code is what a spec repo's pipeline gates on, and `--strict` is what
// it runs, so the question this file pins is which findings can turn CI red. A
// taxonomy term with no spec names work nobody has started; an active standing
// spec with no `reviewed_at` names something one MR did. Grading them the same
// made `--strict` structurally red on day one — and a gate nobody can clear is
// a gate that gets switched off, taking the actionable checks with it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * One clean spec, plus a taxonomy term nothing claims — so the corpus's only
 * finding is the coverage checklist. `warn: true` drops `reviewed_at`, which is
 * a policy warning an author can actually clear.
 */
function repo({ warn = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-val-'));
  writeFileSync(join(dir, 'taxonomy.yml'), 'area:\n  - storage\n  - orphaned\n');
  mkdirSync(join(dir, 'specs', 'adr'), { recursive: true });
  writeFileSync(
    join(dir, 'specs/adr/ADR-a.md'),
    ['---', 'id: ADR-a', 'title: "A"', 'kind: adr', 'status: active',
     'decided: 2026-01-01', ...(warn ? [] : ['reviewed_at: 2026-01-01']),
     'components: [storage]', 'source_refs: [src/a.cs]', '---', '',
     '## Context', '', 'x', ''].join('\n')
  );
  return dir;
}

test('--strict passes a corpus whose only finding is taxonomy coverage', () => {
  const dir = repo();
  const r = sdd(['validate', dir, '--strict']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^info {2}1 taxonomy term\(s\) have no spec at all: orphaned$/m);
  assert.match(r.out, /1 spec\(s\) parsed, 0 error\(s\), 0 warning\(s\), 1 informational/);
  rmSync(dir, { recursive: true, force: true });
});

test('one real warning alongside it is still a --strict failure', () => {
  // The info finding must not have made `--strict` toothless either.
  const dir = repo({ warn: true });
  const strict = sdd(['validate', dir, '--strict']);
  assert.equal(strict.code, 1, strict.out);
  assert.match(strict.out, /warn {2}.*has no reviewed_at/);
  assert.equal(sdd(['validate', dir]).code, 0, 'and without --strict it is only a report');
  rmSync(dir, { recursive: true, force: true });
});

test('info is printed above the warn lines — ascending severity', () => {
  const dir = repo({ warn: true });
  const out = sdd(['validate', dir]).out;
  const i = out.indexOf('info  ');
  const w = out.indexOf('warn  ');
  assert.ok(i >= 0 && w >= 0, out);
  assert.ok(i < w, out);
  rmSync(dir, { recursive: true, force: true });
});

test('--json carries info as its own array, never folded into warnings', () => {
  const dir = repo();
  const r = JSON.parse(sdd(['validate', dir, '--json']).out);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.info.length, 1);
  assert.match(r.info[0], /taxonomy term\(s\) have no spec at all: orphaned/);
  rmSync(dir, { recursive: true, force: true });
});

test('a corpus with nothing informational prints the summary line unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-val-clean-'));
  writeFileSync(join(dir, 'taxonomy.yml'), 'area:\n  - storage\n');
  mkdirSync(join(dir, 'specs', 'adr'), { recursive: true });
  writeFileSync(
    join(dir, 'specs/adr/ADR-a.md'),
    ['---', 'id: ADR-a', 'title: "A"', 'kind: adr', 'status: active',
     'decided: 2026-01-01', 'reviewed_at: 2026-01-01', 'components: [storage]',
     'source_refs: [src/a.cs]', '---', '', '## Context', '', 'x', ''].join('\n')
  );
  const r = sdd(['validate', dir, '--strict']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 spec\(s\) parsed, 0 error\(s\), 0 warning\(s\)\n/);
  assert.doesNotMatch(r.out, /informational/);
  rmSync(dir, { recursive: true, force: true });
});

// The verdict line: `0 errors, N warnings` used to read as a pass while
// `--strict` exited 1 on those same warnings. The exit code and the printed
// verdict now come from one shared computation, so they can never disagree.

/**
 * Two specs sharing an id — a corpus-level error `--strict` cannot silence,
 * unlike the policy warnings above.
 */
function repoWithError() {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-val-err-'));
  writeFileSync(join(dir, 'taxonomy.yml'), 'area:\n  - storage\n');
  mkdirSync(join(dir, 'specs', 'adr'), { recursive: true });
  for (const file of ['ADR-a.md', 'ADR-a-dup.md']) {
    writeFileSync(
      join(dir, 'specs/adr', file),
      ['---', 'id: ADR-a', 'title: "A"', 'kind: adr', 'status: active',
       'decided: 2026-01-01', 'reviewed_at: 2026-01-01', 'components: [storage]',
       'source_refs: [src/a.cs]', '---', '', '## Context', '', 'x', ''].join('\n')
    );
  }
  return dir;
}

test('a corpus with an error fails and says so in the verdict line', () => {
  const dir = repoWithError();
  const r = sdd(['validate', dir]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /verdict: FAIL — 1 error\(s\)$/m);
  rmSync(dir, { recursive: true, force: true });
});

test('--strict on a warnings-only corpus fails and says so as a strict verdict', () => {
  const dir = repo({ warn: true });
  const r = sdd(['validate', dir, '--strict']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /verdict: FAIL \(strict\) — 1 warning\(s\) treated as errors$/m);
  assert.match(r.out, /treated as errors/);
  rmSync(dir, { recursive: true, force: true });
});

test('the same warnings-only corpus without --strict passes but flags the risk', () => {
  const dir = repo({ warn: true });
  const r = sdd(['validate', dir]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /verdict: PASS — 1 warning\(s\) \(failures under --strict\)$/m);
  assert.match(r.out, /failures under --strict/);
  rmSync(dir, { recursive: true, force: true });
});

test('a fully clean corpus under --strict prints a bare PASS verdict', () => {
  const dir = repo();
  const r = sdd(['validate', dir, '--strict']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^verdict: PASS$/m);
  rmSync(dir, { recursive: true, force: true });
});

test('--json carries the same verdict, and prints no separate verdict: text line', () => {
  const errDir = repoWithError();
  const errOut = sdd(['validate', errDir, '--json']).out;
  const errJson = JSON.parse(errOut);
  assert.equal(errJson.verdict, 'fail');
  assert.doesNotMatch(errOut, /^verdict: /m);
  rmSync(errDir, { recursive: true, force: true });

  const warnDir = repo({ warn: true });
  const strictJson = JSON.parse(sdd(['validate', warnDir, '--strict', '--json']).out);
  assert.equal(strictJson.verdict, 'fail-strict');
  const relaxedOut = sdd(['validate', warnDir, '--json']).out;
  const relaxedJson = JSON.parse(relaxedOut);
  assert.equal(relaxedJson.verdict, 'pass');
  assert.doesNotMatch(relaxedOut, /^verdict: /m);
  rmSync(warnDir, { recursive: true, force: true });
});
