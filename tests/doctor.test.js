// `sdd doctor` — the checks exist to tell failures apart, so the regression net
// has to prove the distinctions, not just that the command runs. A 401 reported
// as "unreachable" sends someone to restart a stack that was never down.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

// Run from inside a git hook, GIT_DIR and GIT_INDEX_FILE name the enclosing repo,
// and the fixture repos below would be built in it — overwriting its index and
// flipping core.bare. git names the variables itself, so the list cannot drift.
for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) {
  if (name !== '') delete process.env[name];
}

// A real spec repo to compare against: `git ls-remote` reads a local path as
// happily as a URL, so the identity check runs end to end without a network.
const fixture = mkdtempSync(join(tmpdir(), 'sdd-spec-repo-'));
const git = (...args) =>
  execFileSync('git', ['-C', fixture, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
git('init', '-q', '-b', 'main');
// Identity and signing forced inline: the fixture must not depend on whatever
// this machine's global git config happens to say.
git('-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgSign=false',
  'commit', '-q', '--allow-empty', '-m', 'fixture');
const SPEC_HEAD = git('rev-parse', 'HEAD').trim();
const GIT_DIR = dirname(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
after(() => rmSync(fixture, { recursive: true, force: true }));

const SESSION = 'session-1';
// What the fake index claims to hold, chosen by path so the scenarios stay
// independent of test ordering.
const CORPUS = new Map([
  ['/mcp', { meta: { git_revision: SPEC_HEAD, ingested_at: '2026-08-29T00:00:00Z' }, neo4j_spec_count: 3, qdrant_chunk_count: 12, embedding_model: 'nomic-embed-text' }],
  ['/mcp/elsewhere', { meta: { git_revision: 'b'.repeat(40) }, neo4j_spec_count: 3, qdrant_chunk_count: 12 }],
  ['/mcp/empty', { meta: null, neo4j_spec_count: 0, qdrant_chunk_count: 0 }]
]);

/** Just enough FastMCP to answer one `index_status` call: JSON-RPC over
 *  streamable HTTP, a session id the client has to hand back, and an SSE
 *  `tools/call` reply — the shape the real query API responds with. */
function mcp(req, res, body, corpus) {
  const message = JSON.parse(body === '' ? '{}' : body);
  const json = (code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (message.method === 'initialize') {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': SESSION });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'spec-rag', version: '0' } } }));
    return;
  }
  if (message.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }
  // The session id is issued on `initialize` and required afterwards, so a
  // client that forgets to echo it back fails here rather than silently.
  if (req.headers['mcp-session-id'] !== SESSION) {
    json(400, { jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'missing session id' } });
    return;
  }
  if (message.method === 'tools/call' && message.params?.name === 'index_status') {
    const result = { content: [{ type: 'text', text: JSON.stringify(corpus) }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
    return;
  }
  json(404, { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32601, message: 'no such method' } });
}

// Answers 200 only for the one token, so "up" and "authorised" stay separable.
// GET is the reachability probe; POST is MCP, and only on the paths that are
// MCP servers — a port that answers a GET proves nothing about the second.
const server = createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer good-token') {
    res.writeHead(401);
    res.end('unauthorized');
    return;
  }
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if (req.method !== 'POST') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  const corpus = CORPUS.get(path);
  if (corpus === undefined) {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body>not an MCP server</body></html>');
    return;
  }
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => mcp(req, res, body, corpus));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const endpoint = `${base}/mcp`;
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
  // Only the shim (when given), node, and git — never the real `claude`. git is
  // on the list because the identity check reads the spec repo's HEAD with
  // `git ls-remote`; without it every comparison would resolve NO SIGNAL and
  // the tests below would assert nothing.
  env.PATH = [bin, dirname(process.execPath), GIT_DIR].filter(Boolean).join(':');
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

function setup(endpointOverride, token = 'good-token', specRepo = fixture) {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-doctor-'));
  execFileSync(process.execPath, [
    CLI, 'init', dir,
    '--rag-endpoint', endpointOverride,
    '--rag-token', token,
    '--scm-project', 'g/p',
    '--spec-repo', specRepo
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
  // A rejected token cannot answer `index_status` either, and a check that
  // could not run is never reported as one that found nothing wrong.
  const identity = check(out, 'index identity');
  assert.equal(identity.status, 'NO SIGNAL');
  assert.match(identity.detail, /rejected the token/);
});

test('an endpoint that never answers is unreachable, and says nothing about auth', async () => {
  // Port 1 on loopback: nothing listens, and it refuses rather than hanging.
  const dir = setup('http://127.0.0.1:1/mcp');
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration('http://127.0.0.1:1/mcp', 'good-token')) });
  assert.equal(code, 1);
  assert.equal(check(out, 'RAG endpoint reachable').status, 'FAIL');
  assert.equal(check(out, 'RAG authorisation').status, 'NO SIGNAL');
  assert.equal(check(out, 'index identity').status, 'NO SIGNAL');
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

test('the index is asked which corpus it holds, and the right one passes', async () => {
  const dir = setup(endpoint);
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'good-token')) });
  assert.equal(code, 0);
  const identity = check(out, 'index identity');
  assert.equal(identity.status, 'PASS');
  assert.match(identity.detail, /3 spec\(s\)/);
  assert.match(identity.detail, new RegExp(SPEC_HEAD.slice(0, 12)));
  assert.match(identity.detail, /current HEAD/);
});

test('an endpoint serving another project\'s corpus fails while everything else passes', async () => {
  // The whole point: reachable, authorised, registered, agreeing with the MCP —
  // and answering about somebody else's specs. Only this line can see it.
  const elsewhere = `${base}/mcp/elsewhere`;
  const dir = setup(elsewhere);
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration(elsewhere, 'good-token')) });
  assert.equal(code, 1);
  assert.equal(check(out, 'RAG endpoint reachable').status, 'PASS');
  assert.equal(check(out, 'RAG authorisation').status, 'PASS');
  assert.equal(check(out, 'MCP URL agrees with your endpoint').status, 'PASS');
  const identity = check(out, 'index identity');
  assert.equal(identity.status, 'FAIL');
  assert.match(identity.detail, /different project's corpus/);
  assert.match(identity.detail, new RegExp(SPEC_HEAD.slice(0, 12)));
  assert.match(identity.next, /re-run ingest/);
});

test('an endpoint that answers but holds no index is a failure, not a pass', async () => {
  const empty = `${base}/mcp/empty`;
  const dir = setup(empty);
  const { code, out } = await doctor(dir, { bin: fakeClaude(dir, registration(empty, 'good-token')) });
  assert.equal(code, 1);
  const identity = check(out, 'index identity');
  assert.equal(identity.status, 'FAIL');
  assert.match(identity.detail, /holds no index/);
  assert.match(identity.next, new RegExp(fixture));
});

test('a spec repo git cannot read leaves the comparison NO SIGNAL, not a pass', async () => {
  // A path that does not exist rather than a URL: the check must never turn a
  // diagnostic into a name lookup against the real internet.
  const dir = setup(endpoint, 'good-token', '/nonexistent/spec.git');
  const { out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'good-token')) });
  const identity = check(out, 'index identity');
  assert.equal(identity.status, 'NO SIGNAL');
  assert.match(identity.detail, /could not be read to compare/);
  assert.match(identity.detail, new RegExp(SPEC_HEAD.slice(0, 12)));
});

test('a spec repo URL shaped like a git option is a repository, never an option', async () => {
  // .sddconfig is committed, so its URL is whatever the clone's author wrote.
  // Passed to `git ls-remote` without `--`, `--upload-pack=<cmd>` is an option
  // and git runs <cmd> for whoever runs doctor. The payload is shell builtins
  // only, so the test's narrow PATH cannot make it fail for an unrelated reason.
  const dir = setup(endpoint);
  const marker = join(dir, 'pwned');
  const config = join(dir, '.sddconfig');
  const url = `--upload-pack=echo pwned > ${marker};`;
  writeFileSync(config, readFileSync(config, 'utf8').replace(/^(\s*url:).*$/m, `$1 '${url}'`));
  const { out } = await doctor(dir, { bin: fakeClaude(dir, registration(endpoint, 'good-token')) });
  assert.equal(existsSync(marker), false, 'git ran the command smuggled in as the spec repo URL');
  assert.equal(check(out, 'index identity').status, 'NO SIGNAL');
});

test('an endpoint that answers HTTP but is not an MCP server reports NO SIGNAL', async () => {
  // A stray web server on the port answers the reachability probe perfectly.
  const notMcp = `${base}/not-mcp`;
  const dir = setup(notMcp);
  const { out } = await doctor(dir, { bin: fakeClaude(dir, registration(notMcp, 'good-token')) });
  assert.equal(check(out, 'RAG endpoint reachable').status, 'PASS');
  const identity = check(out, 'index identity');
  assert.equal(identity.status, 'NO SIGNAL');
  assert.match(identity.detail, /index_status/);
  assert.match(identity.detail, /404/);
});
