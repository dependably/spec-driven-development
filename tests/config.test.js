// .sddconfig and forge detection. The config is committed and hand-edited, so
// what matters is that what we write parses back to what we meant, and that a
// malformed file is named precisely instead of half-read.
//
// Since 0.4.0 this file holds only project facts. Anything per-developer —
// endpoint, MCP registration, token — lives in ~/.config/sdd/config and is
// covered by userconfig.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigError, legacyRagBlock, parseConfig, renderConfig } from '../dist/config.js';
import { detectScmType, parseRemote, suggestSpecRepoUrl } from '../dist/repo.js';

const CONFIG = {
  scm: { type: 'gitlab', project: 'group/project' },
  spec_repo: { url: 'https://forge.example.com/group/project.spec.git' }
};

test('rendered config round-trips', () => {
  assert.deepEqual(parseConfig(renderConfig(CONFIG)), CONFIG);
});

test('rendered config keeps the comments that explain the non-obvious keys', () => {
  const text = renderConfig(CONFIG);
  assert.match(text, /No credentials here, ever/);
  // The file has to say where the missing half went, or the first developer to
  // look for `endpoint:` concludes the config is broken.
  assert.match(text, /~\/\.config\/sdd\/config/);
});

test('the rendered project config carries nothing per-developer', () => {
  const text = renderConfig(CONFIG);
  for (const key of ['rag:', 'endpoint:', 'mcp_server:', 'token:', 'poll_interval_seconds:']) {
    assert.doesNotMatch(text, new RegExp(`^\\s*${key}`, 'm'), key);
  }
});

test('a value that would break YAML is quoted', () => {
  const odd = { ...CONFIG, scm: { type: 'gitlab', project: 'group: project #1' } };
  assert.equal(parseConfig(renderConfig(odd)).scm.project, 'group: project #1');
});

test('a missing section is named, not silently defaulted', () => {
  assert.throws(
    () => parseConfig('spec_repo:\n  url: https://x.example/y.git\n'),
    (e) => e instanceof ConfigError && /no `scm:` section/.test(e.message)
  );
});

test('an empty required value fails', () => {
  const text = renderConfig(CONFIG).replace('project: group/project', 'project: ""');
  assert.throws(
    () => parseConfig(text),
    (e) => e instanceof ConfigError && /scm\.project is missing or empty/.test(e.message)
  );
});

// A pre-0.4.0 file. Detected so init can move the values rather than refuse:
// they are correct, they are just in the file that gets mirrored publicly.
test('a legacy rag: block is recognised so its values can be migrated, not lost', () => {
  const legacy = renderConfig(CONFIG) +
    'rag:\n  endpoint: http://localhost:8180/mcp\n  mcp_server: spec-rag\n  poll_interval_seconds: 60\n';
  assert.deepEqual(legacyRagBlock(legacy), {
    endpoint: 'http://localhost:8180/mcp',
    mcp_server: 'spec-rag',
    poll_interval_seconds: 60
  });
  // A current file has none, and that must not read as an empty migration.
  assert.equal(legacyRagBlock(renderConfig(CONFIG)), undefined);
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
