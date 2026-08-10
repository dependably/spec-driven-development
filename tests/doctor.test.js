// `sdd doctor` — the checks exist to tell failures apart, so the regression net
// has to prove the distinctions, not just that the command runs. A 401 reported
// as "unreachable" sends someone to restart a stack that was never down.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

// Answers 200 only for the one token, so "up" and "authorised" stay separable.
const server = createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer good-token') {
    res.writeHead(401);
    res.end('unauthorized');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
after(() => server.close());

/** A stand-in for `claude`, so the registration paths run without touching the
 *  user's real MCP config. */
function fakeClaude(dir, lines) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'claude');
  // `printf` only — the child's PATH holds nothing but this shim and node, so a
  // shim that shelled out to `cat` would fail in a way that looks like a check.
  const args = lines.map((l) => `'${l}'`).join(' ');
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' ${args}\n`);
  chmodSync(path, 0o755);
  return bin;
}

// Asynchronous on purpose: the probe target is this process's own HTTP server,
// and a synchronous child would block the event loop that has to answer it.
async function doctor(dir, { bin } = {}) {
  const env = { ...process.env };
  // Only the shim (when given) plus node itself — never the real `claude`.
  env.PATH = [bin, dirname(process.execPath)].filter(Boolean).join(':');
  // Never the developer's real config either: these tests store tokens, and
  // without this they would write them into ~/.config/sdd/config and read that
  // machine's endpoints back as if they were fixtures.
  env.XDG_CONFIG_HOME = join(dir, 'xdg');
  try {
    const { stdout } = await run(process.execPath, [CLI, 'doctor', '--json', dir], { env });
    return { code: 0, out: stdout };
  } catch (e) {
    return { code: e.code ?? 1, out: e.stdout ?? '' };
  }
}

function setup(endpointOverride, token = 'good-token') {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-doctor-'));
  execFileSync(process.execPath, [
    CLI, 'init', dir,
    '--rag-endpoint', endpointOverride,
    '--rag-token', token,
    '--scm-project', 'g/p',
    '--spec-repo', 'https://forge.example.com/g/p.spec.git'
  ], { stdio: 'ignore', env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'xdg') } });
  return dir;
}

const registration = (url, token) => [
  'spec-rag:',
  '  Scope: User config',
  '  Status: Connected',
  '  Type: http',
  `  URL: ${url}`,
  '  Headers:',
  `    Authorization: Bearer ${token}`
];

function check(out, label) {
  return JSON.parse(out).checks.find((c) => c.label === label);
}

test('a rejected token is reported as unauthorised, never as unreachable', async () => {
  // Stored AND registered as the same stale value: the point is that a wrong
  // token reads as an auth failure, not that the two copies disagree — that is
  // the next test's job.
  const dir = setup(endpoint, 'stale-token');
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'stale-token')) });
  assert.equal(code, 1);
  assert.equal(check(out, 'RAG endpoint reachable').status, 'PASS');
  const auth = check(out, 'RAG authorisation');
  assert.equal(auth.status, 'FAIL');
  assert.match(auth.detail, /401/);
  assert.match(auth.detail, /not an outage/);
});

test('an endpoint that never answers is unreachable, and says nothing about auth', async () => {
  // Port 1 on loopback: nothing listens, and it refuses rather than hanging.
  const dir = setup('http://127.0.0.1:1/mcp');
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration('http://127.0.0.1:1/mcp', 'good-token')) });
  assert.equal(code, 1);
  assert.equal(check(out, 'RAG endpoint reachable').status, 'FAIL');
  assert.equal(check(out, 'RAG authorisation').status, 'NO SIGNAL');
});

test('an MCP server pointing at another index fails on its own line', async () => {
  const dir = setup(endpoint);
  const bin = fakeClaude(dir, registration('https://rag.elsewhere.example/mcp', 'good-token'));
  const { code, out } = await doctor(dir, { bin });
  assert.equal(code, 1);
  assert.equal(check(out, 'MCP server registered').status, 'PASS');
  const agreement = check(out, 'MCP URL agrees with your endpoint');
  assert.equal(agreement.status, 'FAIL');
  assert.match(agreement.detail, /rag\.elsewhere\.example/);
});

test('an unregistered server fails, and the URL comparison reports NO SIGNAL', async () => {
  const dir = setup(endpoint);
  const bin = fakeClaude(dir, ['No MCP server named spec-rag. Configured servers: other']);
  const { code, out } = await doctor(dir, { bin });
  assert.equal(code, 1);
  assert.equal(check(out, 'MCP server registered').status, 'FAIL');
  assert.equal(check(out, 'MCP URL agrees with your endpoint').status, 'NO SIGNAL');
});

test('a healthy chain passes every check and exits 0', async () => {
  const dir = setup(endpoint);
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'good-token')) });
  assert.equal(code, 0);
  for (const c of JSON.parse(out).checks) assert.equal(c.status, 'PASS', `${c.label}: ${c.detail}`);
});

test('without `claude` on PATH the MCP checks are NO SIGNAL, not passes', async () => {
  const dir = setup(endpoint);
  const { out } = await doctor(dir);
  assert.equal(check(out, 'MCP server registered').status, 'NO SIGNAL');
  assert.equal(check(out, 'MCP URL agrees with your endpoint').status, 'NO SIGNAL');
  assert.equal(check(out, 'MCP token agrees with your stored one').status, 'NO SIGNAL');
  // Auth, by contrast, is now provable without the agent: the token is ours,
  // stored in the developer config, so we no longer have to read it back out of
  // a registration we cannot reach. Before the split this was NO SIGNAL.
  assert.equal(check(out, 'RAG authorisation').status, 'PASS');
});

test('a token that disagrees with the registration is its own finding', async () => {
  // Both copies are individually valid-looking and the endpoint accepts ours,
  // so every other check passes — this is the only line that can catch it.
  const dir = setup(endpoint, 'good-token');
  const bin = fakeClaude(dir, registration(endpoint, 'some-other-token'));
  const { code, out } = await doctor(dir, { bin });
  assert.equal(code, 1);
  assert.equal(check(out, 'RAG authorisation').status, 'PASS');
  assert.equal(check(out, 'MCP URL agrees with your endpoint').status, 'PASS');
  const drift = check(out, 'MCP token agrees with your stored one');
  assert.equal(drift.status, 'FAIL');
  assert.match(drift.detail, /different principals/);
});

test('the developer config is a separate check, and absent is not a default', async () => {
  const dir = setup(endpoint);
  // A fresh clone on a machine never set up for this repo: the committed half
  // survives, the developer half does not exist.
  rmSync(join(dir, 'xdg'), { recursive: true, force: true });
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'good-token')) });
  assert.equal(code, 1);
  assert.equal(check(out, '.sddconfig').status, 'PASS');
  const dev = check(out, 'developer config');
  assert.equal(dev.status, 'FAIL');
  assert.match(dev.detail, /never been set up for this repo/);
  assert.equal(dev.next, 'sdd init');
  // Nothing downstream is guessed at from a default endpoint.
  for (const label of ['RAG endpoint reachable', 'RAG authorisation', 'MCP server registered']) {
    assert.equal(check(out, label).status, 'NO SIGNAL', label);
  }
});

test('a world-readable developer config holding a token is reported', async () => {
  const dir = setup(endpoint, 'good-token');
  chmodSync(join(dir, 'xdg', 'sdd', 'config'), 0o644);
  const { out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'good-token')) });
  const dev = check(out, 'developer config');
  assert.equal(dev.status, 'FAIL');
  assert.match(dev.detail, /readable by other users/);
  assert.match(dev.next, /chmod 600/);
});
