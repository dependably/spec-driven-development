// sdd.config.yml and forge detection. The config is committed and hand-edited,
// so what matters is that what we write parses back to what we meant, and that
// a malformed file is named precisely instead of half-read.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigError, parseConfig, renderConfig } from '../dist/config.js';
import { detectScmType, parseRemote, suggestSpecRepoUrl } from '../dist/repo.js';

const CONFIG = {
  rag: { endpoint: 'http://localhost:8080/mcp', mcp_server: 'spec-rag', poll_interval_seconds: 3600 },
  scm: { type: 'gitlab', project: 'group/project' },
  spec_repo: { url: 'https://forge.example.com/group/project.spec.git' }
};

test('rendered config round-trips', () => {
  assert.deepEqual(parseConfig(renderConfig(CONFIG)), CONFIG);
});

test('rendered config keeps the comments that explain the non-obvious keys', () => {
  const text = renderConfig(CONFIG);
  assert.match(text, /independent copies of the same fact/);
  assert.match(text, /No credentials live here/);
});

test('a value that would break YAML is quoted', () => {
  const odd = { ...CONFIG, scm: { type: 'gitlab', project: 'group: project #1' } };
  assert.equal(parseConfig(renderConfig(odd)).scm.project, 'group: project #1');
});

test('a missing section is named, not silently defaulted', () => {
  assert.throws(
    () => parseConfig('rag:\n  endpoint: x\n  mcp_server: y\n  poll_interval_seconds: 60\n'),
    (e) => e instanceof ConfigError && /no `scm:` section/.test(e.message)
  );
});

test('an empty required value fails', () => {
  const text = renderConfig(CONFIG).replace('endpoint: http://localhost:8080/mcp', 'endpoint: ""');
  assert.throws(
    () => parseConfig(text),
    (e) => e instanceof ConfigError && /rag\.endpoint is missing or empty/.test(e.message)
  );
});

test('a non-numeric poll interval fails', () => {
  const text = renderConfig(CONFIG).replace('poll_interval_seconds: 3600', 'poll_interval_seconds: soon');
  assert.throws(
    () => parseConfig(text),
    (e) => e instanceof ConfigError && /positive number of seconds/.test(e.message)
  );
});

test('remotes parse in both scp and URL form', () => {
  assert.deepEqual(parseRemote('git@gitlab.com:group/project.git'), {
    host: 'gitlab.com',
    project: 'group/project',
    stem: 'git@gitlab.com:group/project'
  });
  assert.deepEqual(parseRemote('https://forge.example.com/group/sub/project.git'), {
    host: 'forge.example.com',
    project: 'group/sub/project',
    stem: 'https://forge.example.com/group/sub/project'
  });
  assert.equal(parseRemote(null), null);
});

test('an unrecognised forge host yields no guess', () => {
  assert.equal(detectScmType('gitlab.example.com'), 'gitlab');
  assert.equal(detectScmType('github.com'), 'github');
  assert.equal(detectScmType('git.internal.example'), undefined);
});

test('the suggested spec repo follows the <source-repo>.spec convention', () => {
  assert.equal(
    suggestSpecRepoUrl(parseRemote('git@gitlab.com:group/project.git')),
    'git@gitlab.com:group/project.spec.git'
  );
  assert.equal(suggestSpecRepoUrl(null), undefined);
});
