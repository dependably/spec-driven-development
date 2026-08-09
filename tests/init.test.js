// `sdd init` / `doctor` / `update` driven through the real binary, because the
// things worth protecting here are process-level: exit codes, idempotence on a
// second run, and the promise that a repo's own files come back byte-for-byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
      stdio: ['ignore', 'pipe', 'pipe']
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
  'https://forge.example.com/group/project.spec.git'
];

test('init configures a repo and re-running changes nothing', () => {
  const dir = scratch();
  writeFileSync(join(dir, 'CLAUDE.md'), '# Project\n\nHand-written notes.\n');

  const first = sdd(ARGS, dir);
  assert.equal(first.code, 0, first.stderr);
  assert.ok(existsSync(join(dir, 'sdd.config.yml')));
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
  assert.equal(existsSync(join(dir, 'sdd.config.yml')), false);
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
  const hand = readFileSync(join(dir, 'sdd.config.yml'), 'utf8').replace(
    'mcp_server: spec-rag',
    'mcp_server: hand-edited'
  );
  writeFileSync(join(dir, 'sdd.config.yml'), hand);
  assert.equal(sdd([...ARGS, '--mcp-server', 'other'], dir).code, 0);
  assert.equal(readFileSync(join(dir, 'sdd.config.yml'), 'utf8'), hand);
  assert.equal(sdd([...ARGS, '--mcp-server', 'other', '--force'], dir).code, 0);
  assert.match(readFileSync(join(dir, 'sdd.config.yml'), 'utf8'), /mcp_server: other/);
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
  assert.match(result.stdout, /FAIL\s+sdd\.config\.yml/);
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
  } else {
    assert.equal(result.code, 2);
    assert.match(result.stderr, /ships no spec-repo template/);
  }
});
