// `~/.config/sdd/config` — the developer half.
//
// Two things here are worth more than the round-trip: that a token never lands
// in a committed file, and that moving to the split does not silently repoint a
// repo at a default endpoint. Both are silent failures if they regress — the
// first leaks, the second retrieves the wrong index while looking healthy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseUserConfig, renderUserConfig } from '../dist/userconfig.js';
import { ConfigError } from '../dist/config.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function scratch() {
  return mkdtempSync(join(tmpdir(), 'sdd-user-'));
}

function sdd(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, XDG_CONFIG_HOME: join(cwd, 'xdg') }
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const userConfig = (dir) => join(dir, 'xdg', 'sdd', 'config');

const ARGS = [
  'init',
  '--scm-project',
  'group/project',
  '--spec-repo',
  'https://forge.example.com/group/project.spec.git'
];

test('rendered user config round-trips, and sorts repos so diffs stay small', () => {
  const config = {
    repos: {
      'z/last': { rag_endpoint: 'http://b.example/mcp', mcp_server: 'spec-rag' },
      'a/first': {
        rag_endpoint: 'http://a.example/mcp',
        mcp_server: 'other-rag',
        token: 'tok',
        poll_interval_seconds: 60,
        spec_repo_url: 'git@forge.example.com:a/first.spec.git'
      }
    }
  };
  const text = renderUserConfig(config);
  assert.deepEqual(parseUserConfig(text), config);
  assert.ok(text.indexOf('a/first') < text.indexOf('z/last'));
});

test('an absent file and an empty file are both "no repos", not corruption', () => {
  assert.deepEqual(parseUserConfig(''), { repos: {} });
  assert.deepEqual(parseUserConfig('repos:\n'), { repos: {} });
});

test('a malformed entry is named rather than half-read', () => {
  assert.throws(
    () => parseUserConfig('repos:\n  g/p:\n    mcp_server: spec-rag\n'),
    (e) => e instanceof ConfigError && /repos\.g\/p\.rag_endpoint is missing or empty/.test(e.message)
  );
  assert.throws(
    () => parseUserConfig('repos:\n  g/p:\n    rag_endpoint: x\n    mcp_server: y\n    poll_interval_seconds: soon\n'),
    (e) => e instanceof ConfigError && /positive number of seconds/.test(e.message)
  );
});

test('a token that would break YAML survives the round-trip', () => {
  // Real tokens contain characters plain scalars do not survive, and a token
  // that round-trips to something else fails as an auth rejection — the one
  // failure mode that looks like the server's fault.
  for (const token of ['#leading-hash', 'has: colon space', '12345', 'tab\there']) {
    const text = renderUserConfig({ repos: { 'g/p': { rag_endpoint: 'http://x/mcp', mcp_server: 's', token } } });
    assert.equal(parseUserConfig(text).repos['g/p'].token, token, token);
  }
});

test('init writes the token to the developer config and never to .sddconfig', () => {
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--rag-token', 'super-secret'], dir).code, 0);

  const project = readFileSync(join(dir, '.sddconfig'), 'utf8');
  assert.doesNotMatch(project, /super-secret/);
  assert.doesNotMatch(project, /^\s*token:/m);
  assert.doesNotMatch(project, /^\s*rag_endpoint:/m);

  const user = readFileSync(userConfig(dir), 'utf8');
  assert.match(user, /super-secret/);
  assert.match(user, /group\/project:/);
});

test('the developer config is created 0600 inside a 0700 directory', () => {
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--rag-token', 'super-secret'], dir).code, 0);
  if (process.platform === 'win32') return;
  assert.equal(statSync(userConfig(dir)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'xdg', 'sdd')).mode & 0o777, 0o700);
});

test('an already-loose file is tightened rather than left as it was found', () => {
  // writeFileSync's mode applies only on create, so a file that predates the
  // token would keep whatever bits it had — silently, forever.
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--rag-token', 'first'], dir).code, 0);
  execFileSync('chmod', ['644', userConfig(dir)]);
  assert.equal(sdd([...ARGS, '--rag-token', 'second', '--force'], dir).code, 0);
  if (process.platform === 'win32') return;
  assert.equal(statSync(userConfig(dir)).mode & 0o777, 0o600);
});

test('a second repo is added without disturbing the first', () => {
  const dir = scratch();
  const one = join(dir, 'one');
  const two = join(dir, 'two');
  for (const d of [one, two]) execFileSync('mkdir', ['-p', d]);
  // Same XDG_CONFIG_HOME for both, which is the point: one file, many repos.
  const run = (cwd, project, token) =>
    execFileSync(
      process.execPath,
      [CLI, 'init', cwd, '--scm-project', project, '--spec-repo', `https://forge.example.com/${project}.spec.git`,
       '--rag-token', token, '--rag-endpoint', `http://${token}.example/mcp`],
      { stdio: 'ignore', env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'xdg') } }
    );
  run(one, 'group/one', 'token-one');
  run(two, 'group/two', 'token-two');

  const parsed = parseUserConfig(readFileSync(userConfig(dir), 'utf8'));
  assert.deepEqual(Object.keys(parsed.repos).sort(), ['group/one', 'group/two']);
  assert.equal(parsed.repos['group/one'].token, 'token-one');
  assert.equal(parsed.repos['group/two'].token, 'token-two');
  assert.equal(parsed.repos['group/one'].rag_endpoint, 'http://token-one.example/mcp');
});

// --- migrating off the pre-0.4.0 single file ---------------------------------

test('a legacy rag: block moves to the developer config and is stripped, values intact', () => {
  const dir = scratch();
  assert.equal(sdd(ARGS, dir).code, 0);

  // Recreate a pre-0.4.0 file: project keys plus the rag block that used to
  // live beside them, carrying a NON-default endpoint — the value that must
  // survive, because silently resetting it to localhost:8080 is the failure.
  const project = readFileSync(join(dir, '.sddconfig'), 'utf8');
  writeFileSync(
    join(dir, '.sddconfig'),
    project + '\nrag:\n  endpoint: http://localhost:8180/mcp\n  mcp_server: my-rag\n  poll_interval_seconds: 60\n'
  );
  execFileSync('rm', ['-rf', join(dir, 'xdg')]);

  const result = sdd(ARGS, dir);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /moving it to your developer config/);

  const after = readFileSync(join(dir, '.sddconfig'), 'utf8');
  assert.doesNotMatch(after, /^rag:/m);
  assert.doesNotMatch(after, /8180/);

  const moved = parseUserConfig(readFileSync(userConfig(dir), 'utf8')).repos['group/project'];
  assert.equal(moved.rag_endpoint, 'http://localhost:8180/mcp');
  assert.equal(moved.mcp_server, 'my-rag');
  assert.equal(moved.poll_interval_seconds, 60);
});

test('init on a configured repo still sets up a machine that has never seen it', () => {
  // The fresh-clone case: .sddconfig is committed and correct, the developer
  // half does not exist. init must fill in the missing half without rewriting
  // the project half it was given.
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--rag-token', 'tok'], dir).code, 0);
  const project = readFileSync(join(dir, '.sddconfig'), 'utf8');
  execFileSync('rm', ['-rf', join(dir, 'xdg')]);

  const result = sdd([...ARGS, '--rag-endpoint', 'http://fresh.example/mcp'], dir);
  assert.equal(result.code, 0);
  assert.equal(readFileSync(join(dir, '.sddconfig'), 'utf8'), project);
  assert.ok(existsSync(userConfig(dir)));
  assert.equal(
    parseUserConfig(readFileSync(userConfig(dir), 'utf8')).repos['group/project'].rag_endpoint,
    'http://fresh.example/mcp'
  );
});

test('migration re-asks for nothing the file already states', () => {
  // The failure this guards: migrating re-renders .sddconfig, so every project
  // value has to come from somewhere. Deriving them instead of reading them
  // makes a non-interactive migration die on the first one it cannot guess —
  // observed as `sdd: no spec repo URL` on a repo whose config named it.
  const dir = scratch();
  assert.equal(sdd([...ARGS, '--rag-token', 'tok'], dir).code, 0);

  // A pre-0.4.0 file whose project values are NOT derivable: no git remote
  // here, and a spec-repo URL that does not follow the <repo>.spec convention.
  writeFileSync(
    join(dir, '.sddconfig'),
    'scm:\n  type: gitlab\n  project: deep/nested/group\n' +
      'spec_repo:\n  url: https://forge.example.com/somewhere/else.git\n' +
      'rag:\n  endpoint: http://localhost:8180/mcp\n  mcp_server: spec-rag\n'
  );
  execFileSync('rm', ['-rf', join(dir, 'xdg')]);

  // No --scm-project, no --spec-repo, no --yes: exactly what a user re-running
  // `sdd init` after an upgrade types.
  const result = sdd(['init'], dir);
  assert.equal(result.code, 0, result.stderr);

  const after = readFileSync(join(dir, '.sddconfig'), 'utf8');
  assert.match(after, /project: deep\/nested\/group/);
  assert.match(after, /url: https:\/\/forge\.example\.com\/somewhere\/else\.git/);
  assert.doesNotMatch(after, /^rag:/m);

  const moved = parseUserConfig(readFileSync(userConfig(dir), 'utf8')).repos['deep/nested/group'];
  assert.equal(moved.rag_endpoint, 'http://localhost:8180/mcp');
});
