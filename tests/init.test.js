// `sdd init` / `doctor` / `update` driven through the real binary, because the
// things worth protecting here are process-level: exit codes, idempotence on a
// second run, and the promise that a repo's own files come back byte-for-byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function sdd(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // `sdd init` writes the developer half to ~/.config/sdd/config. Without
      // an override these tests would write real entries — and read the
      // developer's real endpoints back as fixtures.
      env: { ...process.env, XDG_CONFIG_HOME: join(cwd, 'xdg') }
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

function scratch() {
  return mkdtempSync(join(tmpdir(), 'sdd-init-'));
}

const ARGS = [
  'init',
  '--scm-project',
  'group/project',
  '--spec-repo',
  'https://scm.example.com/group/project.spec.git'
];

test('init configures a repo and re-running changes nothing', () => {
  const dir = scratch();
  writeFileSync(join(dir, 'CLAUDE.md'), '# Project\n\nHand-written notes.\n');

  const first = sdd(ARGS, dir);
  assert.equal(first.code, 0, first.stderr);
  assert.ok(existsSync(join(dir, '.sddconfig')));
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\.sdd\/$/m);

  const afterFirst = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
  assert.ok(afterFirst.startsWith('# Project\n\nHand-written notes.\n'));

  const second = sdd(ARGS, dir);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), afterFirst);
  assert.match(second.stdout, /already current/);

  // --check on a configured repo is a clean no-op.
  assert.equal(sdd([...ARGS, '--check'], dir).code, 0);
});

test('--check reports drift and writes nothing', () => {
  const dir = scratch();
  const result = sdd([...ARGS, '--check'], dir);
  assert.equal(result.code, 1);
  assert.equal(existsSync(join(dir, '.sddconfig')), false);
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
  assert.equal(existsSync(join(dir, '.gitignore')), false);
});

test('--remove returns CLAUDE.md to its exact prior bytes', () => {
  const dir = scratch();
  const prior = '# Project\n\nBefore.\n';
  writeFileSync(join(dir, 'CLAUDE.md'), prior);
  assert.equal(sdd(ARGS, dir).code, 0);
  assert.notEqual(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), prior);
  assert.equal(sdd([...ARGS, '--remove'], dir).code, 0);
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), prior);
});

test('a corrupted marker is refused and the file is left alone', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  const corrupted = readFileSync(join(dir, 'CLAUDE.md'), 'utf8').replace('<!-- sdd:end -->', '');
  writeFileSync(join(dir, 'CLAUDE.md'), corrupted);

  const result = sdd(ARGS, dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /never closed/);
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), corrupted);

  // ...and removal refuses too, rather than deleting to the wrong boundary.
  assert.equal(sdd([...ARGS, '--remove'], dir).code, 2);
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), corrupted);
});

test('--no-claude-md leaves CLAUDE.md absent', () => {
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--no-claude-md'], dir).code, 0);
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
});

test('an existing config is kept unless --force', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  const hand = readFileSync(join(dir, '.sddconfig'), 'utf8').replace(
    'project: group/project',
    'project: group/hand-edited'
  );
  writeFileSync(join(dir, '.sddconfig'), hand);
  assert.equal(sdd([...ARGS, '--scm-project', 'group/other'], dir).code, 0);
  assert.equal(readFileSync(join(dir, '.sddconfig'), 'utf8'), hand);
  assert.equal(sdd([...ARGS, '--scm-project', 'group/other', '--force'], dir).code, 0);
  assert.match(readFileSync(join(dir, '.sddconfig'), 'utf8'), /project: group\/other/);
});

test('.gitignore gains the entry once, never twice', () => {
  const dir = scratch();
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
  sdd(ARGS, dir);
  sdd(ARGS, dir);
  const lines = readFileSync(join(dir, '.gitignore'), 'utf8').split('\n');
  assert.equal(lines.filter((l) => l.trim() === '.sdd/').length, 1);
  assert.equal(lines[0], 'node_modules/');
});

test('a missing spec-repo URL stops rather than inventing one', () => {
  const dir = scratch();
  const result = sdd(['init', '--scm-project', 'g/p'], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--spec-repo/);
});

test('a misspelt option is refused, not ignored', () => {
  const result = sdd(['init', '--spec-rep', 'x'], scratch());
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown option/);
});

test('update refuses without a config and is idempotent with one', () => {
  const dir = scratch();
  const bare = sdd(['update'], dir);
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /sdd init/);

  assert.equal(sdd(ARGS, dir).code, 0);
  const before = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
  assert.equal(sdd(['update'], dir).code, 0);
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), before);
  assert.equal(sdd(['update', '--check'], dir).code, 0);
});

test('doctor fails on a missing config and reports the rest as NO SIGNAL', () => {
  const dir = scratch();
  const result = sdd(['doctor'], dir);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /FAIL\s+\.sddconfig/);
  assert.match(result.stdout, /NO SIGNAL RAG endpoint reachable/);
  // A check that could not run must never be counted as a pass.
  assert.doesNotMatch(result.stdout, /PASS\s+RAG/);
  assert.match(result.stdout, /verdict: 2 check\(s\) failed/);
});

test('doctor reports an not gitignored .sdd/ as its own distinct failure', () => {
  const dir = scratch();
  const json = JSON.parse(sdd(['doctor', '--json'], dir).stdout);
  const ignore = json.checks.find((c) => c.label === '.sdd/ gitignored');
  assert.equal(ignore.status, 'FAIL');
  assert.match(ignore.next, /sdd init/);
});

test('the spec-repo scaffold either copies the template or says it is missing', () => {
  const dir = join(scratch(), 'new.spec');
  const result = sdd(['init', '--spec-repo-scaffold', dir], REPO_ROOT);
  if (existsSync(join(REPO_ROOT, 'templates', 'spec-repo'))) {
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(join(dir, 'taxonomy.yml')), 'scaffold must include taxonomy.yml');
    // GitLab's default leaves the scaffolded pipeline advisory — a red run
    // blocks nothing until "Pipelines must succeed" is turned on. The
    // scaffold's own "Next:" steps must say so, not just the template.
    assert.match(result.stdout, /Pipelines must succeed/);
    const ci = readFileSync(join(dir, '.gitlab-ci.yml'), 'utf8');
    assert.match(ci, /only_allow_merge_if_pipeline_succeeds/);
  } else {
    assert.equal(result.code, 2);
    assert.match(result.stderr, /ships no spec-repo template/);
  }
});

// The scaffolded CI job pins the CLI by version, and the only version it can
// honestly name is the one that wrote it. A literal in the template goes stale
// the moment the next release ships — and it went stale at 0.1.0, a version
// published to no registry at all, so every repo scaffolded from it failed on
// its first pipeline with `npm error notarget`.
//
// CONTRIBUTING states the rule this restores: the CLI owns the format, and a
// fact duplicated into a template is the bug.

test('the scaffolded CI job pins the version of the CLI that scaffolded it', () => {
  const dir = join(scratch(), 'new.spec');
  const result = sdd(['init', '--spec-repo-scaffold', dir], REPO_ROOT);
  if (!existsSync(join(REPO_ROOT, 'templates', 'spec-repo'))) return;
  assert.equal(result.code, 0, result.stderr);

  const version = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const ci = readFileSync(join(dir, '.gitlab-ci.yml'), 'utf8');

  assert.match(
    ci,
    new RegExp(`@dependably/sdd@${version.replace(/\./g, '\\.')}\\b`),
    `scaffolded CI must pin @dependably/sdd@${version}, got: ${
      /@dependably\/sdd@\S*/.exec(ci)?.[0] ?? '(no pin found)'
    }`
  );
  // The placeholder must not survive into the scaffold, and no hardcoded
  // version may reappear in the template.
  assert.ok(!ci.includes('__SDD_VERSION__'), 'placeholder left unsubstituted');
  assert.ok(
    !/@dependably\/sdd@0\.1\.0\b/.test(ci),
    'the unpublished 0.1.0 pin is back'
  );
});

// --- the version stamp, removed in 0.6.0 ------------------------------------
//
// `sdd_version:` recorded the CLI that last wrote the config so doctor could
// compare numbers. The rendered CLAUDE.md block and skills already embed the
// version, so `checkGenerated` detects any version difference by comparing the
// artefacts — the stronger signal, and the one that does not require writing to
// a committed file.

test('update never writes to the committed config', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  const before = readFileSync(join(dir, '.sddconfig'), 'utf8');
  assert.equal(sdd(['update'], dir).code, 0);
  assert.equal(readFileSync(join(dir, '.sddconfig'), 'utf8'), before);
});

test('the rendered config carries no version key', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  assert.doesNotMatch(readFileSync(join(dir, '.sddconfig'), 'utf8'), /^sdd_version:/m);
});

test('init strips a pre-0.6.0 sdd_version and leaves everything else intact', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  const path = join(dir, '.sddconfig');
  const clean = readFileSync(path, 'utf8');
  writeFileSync(path, clean + 'sdd_version: 0.4.1\n');

  const result = sdd(ARGS, dir);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /dropped obsolete sdd_version/);
  assert.equal(readFileSync(path, 'utf8'), clean);
});

test('every generated skill carries the version that rendered it', () => {
  // This is what lets checkGenerated see a CLI upgrade in a repo that has no
  // CLAUDE.md block to carry it.
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--no-claude-md'], dir).code, 0);
  const version = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const skill = readFileSync(join(dir, '.claude', 'skills', 'sdd-spec-review', 'SKILL.md'), 'utf8');
  assert.match(skill, new RegExp(`@dependably/sdd ${version.replace(/\./g, '\\.')}`));
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
});

// --- the 0.2.0 rename --------------------------------------------------------
//
// Hard break: the old name is not read. It is detected only so the refusal
// names the real cause — "run `sdd init`" would send someone to re-answer
// questions they already answered, and init against a config it cannot see is
// exactly how a correct endpoint gets replaced by a default.

test('a repo still on sdd.config.yml is refused by name, not silently reconfigured', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  const config = readFileSync(join(dir, '.sddconfig'), 'utf8');
  writeFileSync(join(dir, 'sdd.config.yml'), config);
  rmSync(join(dir, '.sddconfig'));

  for (const argv of [ARGS, ['update'], ['doctor']]) {
    const result = sdd(argv, dir);
    assert.notEqual(result.code, 0, `${argv[0]} should refuse`);
    assert.match(result.stdout + result.stderr, /git mv sdd\.config\.yml \.sddconfig/);
  }
  // Refused means refused: no second config was invented beside the old one.
  assert.equal(existsSync(join(dir, '.sddconfig')), false);
  assert.equal(readFileSync(join(dir, 'sdd.config.yml'), 'utf8'), config);
});

// --- doctor sees the generated half ------------------------------------------
//
// The failure this whole project moved off a versioned plugin for: an install
// reporting healthy while serving stale, partial content. Version-matching
// alone does not catch it, because `.claude/` is gitignored in the repos that
// use this — a fresh clone has a current config, a correct version stamp, and
// no skills whatsoever.

test('doctor fails when the generated skills are absent, as in a fresh clone', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);

  const healthy = sdd(['doctor'], dir);
  assert.match(healthy.stdout, /PASS\s+generated skills and CLAUDE\.md block/);

  // A fresh clone: everything committed survives, `.claude/` does not.
  rmSync(join(dir, '.claude'), { recursive: true, force: true });

  const result = sdd(['doctor'], dir);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /FAIL\s+generated skills and CLAUDE\.md block/);
  assert.match(result.stdout, /fresh clone has none/);
  assert.match(result.stdout, /next: sdd init/);
  // The committed config is untouched and passes, which is exactly why no other
  // check would have caught this — and since 0.6.0 there is no version number
  // to fall back on either, so this check is the only thing standing between a
  // fresh clone and a silently inert methodology.
  assert.match(result.stdout, /PASS\s+\.sddconfig/);
  assert.doesNotMatch(result.stdout, /CLI version matches the config/);
});

test('doctor distinguishes stale generated files from absent ones', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  const skill = join(dir, '.claude', 'skills', 'sdd-spec-review', 'SKILL.md');
  writeFileSync(skill, readFileSync(skill, 'utf8') + '\nedited by hand\n');

  const result = sdd(['doctor'], dir);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /FAIL\s+generated skills and CLAUDE\.md block/);
  assert.match(result.stdout, /differs from what this CLI version renders/);
  assert.match(result.stdout, /next: sdd update/);
  assert.doesNotMatch(result.stdout, /fresh clone has none/);
});

test('the committed CLAUDE.md block tells a fresh clone how to get the skills', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);
  // CLAUDE.md is the only sdd artifact a fresh clone has, so the bootstrap
  // instruction has to survive there or it reaches nobody.
  const block = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
  assert.match(block, /npm i -g @dependably\/sdd/);
  assert.match(block, /sdd init/);
  assert.match(block, /generated, not committed/);
});
