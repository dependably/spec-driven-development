/**
 * `sdd doctor` — prove the chain works, or say precisely which link does not.
 *
 * This command exists because of a failure we lived: an install that reported
 * healthy while serving stale, partial content. So the rules here are strict.
 *
 * - Every line is PASS, FAIL or NO SIGNAL. A check that could not run is never
 *   folded into a pass; "we didn't look" and "we looked and it was fine" are
 *   different facts and only one of them is evidence.
 * - Two different failures never share a message. An unreachable endpoint and a
 *   rejected token have completely different fixes, and today they are
 *   indistinguishable to anyone reading "the RAG isn't working".
 * - The endpoint recorded in `.sddconfig` and the URL inside the MCP
 *   registration are independent copies of the same fact. If they disagree you
 *   query one index while every skill reasons about another — which is silent,
 *   and is the check nothing else performs.
 * - Reachable and authorised is not the same as *yours*. One stack serves one
 *   corpus and nothing in the query API namespaces by project, so a leftover or
 *   borrowed endpoint answers every other check perfectly while serving another
 *   project's specs. The index is therefore asked which revision it holds, and
 *   the answer is compared against the spec repo `.sddconfig` names.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ClaudeMdError } from '../claudemd.js';
import { ConfigError, SddConfig, readConfig } from '../config.js';
import { generateAgentFiles } from '../generate.js';
import { McpError, callTool } from '../mcp.js';
import { packageVersion } from '../paths.js';
import { sddIsIgnored } from '../repo.js';
import { trimTrailing } from '../text.js';
import {
  RepoUserConfig,
  readRepoUserConfig,
  userConfigIsExposed,
  userConfigPath
} from '../userconfig.js';

type Status = 'PASS' | 'FAIL' | 'NO SIGNAL';

interface Check {
  status: Status;
  label: string;
  detail: string;
  /** The command or action that would resolve it — a failure that doesn't name
   *  the next step just relocates the confusion. */
  next?: string;
}

export interface DoctorOptions {
  repo: string;
  json: boolean;
}

const PROBE_TIMEOUT_MS = 5000;
const MCP_TIMEOUT_MS = 20000;

type Probe =
  | { kind: 'status'; status: number; authenticated: boolean }
  | { kind: 'error'; message: string };

async function probeEndpoint(url: string, token?: string): Promise<Probe> {
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream' };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    return { kind: 'status', status: res.status, authenticated: token !== undefined };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    const code = err.cause?.code;
    return { kind: 'error', message: code ? `${code}` : err.message };
  }
}

const LS_REMOTE_TIMEOUT_MS = 10000;

/** HEAD of the spec repo as the SCM serves it, or undefined if unreadable. */
function remoteHead(url: string): string | undefined {
  try {
    // No terminal prompt: an unreadable repo is a NO SIGNAL, not an invitation
    // to block a diagnostic on a credential dialogue nobody is watching for.
    // `--` is load-bearing: the URL comes from the committed .sddconfig, and
    // without it `--upload-pack=<cmd>` there is an option, not a repository, and
    // git runs <cmd> for whoever runs `sdd doctor` in that clone.
    const out = execFileSync('git', ['ls-remote', '--', url, 'HEAD'], {
      encoding: 'utf8',
      timeout: LS_REMOTE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    });
    return /^([0-9a-f]{40})\s/.exec(out)?.[1];
  } catch {
    return undefined;
  }
}

/** Enough of a sha to identify a commit in prose, short enough to read. */
function short(sha: string): string {
  return sha.slice(0, 12);
}

type Registration =
  | { kind: 'no-cli' }
  | { kind: 'no-signal'; reason: string }
  | { kind: 'missing' }
  | { kind: 'found'; type?: string; url?: string; token?: string; connected?: boolean };

/**
 * `claude mcp get` exits 0 even for a name that does not exist, so the exit code
 * proves nothing and the output has to be read.
 */
function readRegistration(name: string): Registration {
  let out: string;
  try {
    out = execFileSync('claude', ['mcp', 'get', name], {
      encoding: 'utf8',
      timeout: MCP_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (e) {
    const err = e as Error & { code?: string; signal?: string; stdout?: string };
    if (err.code === 'ENOENT') return { kind: 'no-cli' };
    if (typeof err.stdout === 'string' && err.stdout.includes('No MCP server named')) {
      return { kind: 'missing' };
    }
    return { kind: 'no-signal', reason: err.signal === 'SIGTERM' ? 'timed out' : err.message };
  }
  if (out.includes('No MCP server named')) return { kind: 'missing' };

  const field = (label: string): string | undefined =>
    new RegExp(`^\\s*${label}:\\s*(.+)$`, 'im').exec(out)?.[1]?.trim();
  const bearer = /^[ \t]*Authorization:[ \t]*Bearer[ \t]+(\S+)[ \t]*$/im.exec(out)?.[1];
  const status = field('Status');
  return {
    kind: 'found',
    type: field('Type')?.toLowerCase(),
    url: field('URL'),
    token: bearer,
    connected: status === undefined ? undefined : status.includes('Connected')
  };
}

/** Compare two endpoint URLs the way a server would, not the way strings do. */
function sameEndpoint(a: string, b: string): boolean {
  const normalise = (raw: string): string => {
    try {
      const u = new URL(raw);
      const path = trimTrailing(u.pathname, '/');
      return `${u.protocol}//${u.host}${path}${u.search}`.toLowerCase();
    } catch {
      return trimTrailing(raw.trim(), '/').toLowerCase();
    }
  };
  return normalise(a) === normalise(b);
}

function checkGitignore(repo: string): Check {
  return sddIsIgnored(repo)
    ? { status: 'PASS', label: '.sdd/ gitignored', detail: 'drafts stay out of the source repo' }
    : {
        status: 'FAIL',
        label: '.sdd/ gitignored',
        detail: 'no `.sdd/` entry in .gitignore — working drafts can be committed by accident',
        next: 'sdd init  (adds the entry)'
      };
}

/**
 * Do the files this CLI generates actually exist, and match what it would write
 * now?
 *
 * This is the check the whole move off a versioned plugin was justified by, and
 * it was the one missing: the cache sat at 0.1.0 holding 5 of 7 skills with 4
 * stale while `/plugin` reported healthy. Version-matching alone does not catch
 * it — `.claude/` is gitignored in the repos that use this, so a fresh clone has
 * a perfectly current `.sddconfig`, a correct version stamp, and no skills at
 * all. Every other check here would pass and the methodology would be inert.
 *
 * The comparison is the same render `sdd update --check` performs, so the two
 * can never disagree about what "current" means.
 */
function checkGenerated(repo: string, config: SddConfig): Check {
  const label = 'generated skills and CLAUDE.md block';
  const skillsDir = join(repo, '.claude', 'skills');
  let result;
  try {
    result = generateAgentFiles(repo, config, { check: true, claudeMd: true });
  } catch (e) {
    if (e instanceof ClaudeMdError) {
      return {
        status: 'FAIL',
        label,
        detail: `CLAUDE.md markers are malformed: ${e.message}`,
        next: 'fix the markers by hand; sdd will not guess where the block ends'
      };
    }
    throw e;
  }
  if (!result.changed) {
    return { status: 'PASS', label, detail: `current for ${packageVersion()}` };
  }
  // Absent and stale are different problems with the same fix, but a fresh
  // clone is the common case and deserves to be named as such rather than
  // reported as drift.
  const absent = !existsSync(skillsDir);
  return {
    status: 'FAIL',
    label,
    detail: absent
      ? 'no .claude/skills/ in this repo — generated files are not committed, so a fresh clone has none and every sdd-* skill an agent invokes will not resolve'
      : 'what is on disk differs from what this CLI version renders',
    next: absent ? 'sdd init' : 'sdd update  (`sdd update --check` shows the drift)'
  };
}

/** Named once so the label in the check and the label in the NO SIGNAL fan-out
 *  below cannot drift apart. */
const INDEX_IDENTITY = 'index identity';

/** Checks that exist only once there is something to check them against. Named
 *  in one place so a NO SIGNAL branch can never silently omit one. */
const DOWNSTREAM_LABELS = [
  'RAG endpoint reachable',
  'RAG authorisation',
  INDEX_IDENTITY,
  'MCP server registered',
  'MCP URL agrees with your endpoint',
  'MCP token agrees with your stored one'
];

/** The identity half of what `index_status` reports; the rest is not our business. */
interface IndexStatus {
  meta?: { git_revision?: unknown } | null;
  neo4j_spec_count?: unknown;
}

/**
 * The index answered — does what it holds match the corpus this repo names?
 *
 * `git ls-remote` runs only on this path, so a stack that never answered, a
 * rejected token, or an endpoint that is not an MCP server all resolve without
 * a second network call.
 */
function compareRevision(config: SddConfig, dev: RepoUserConfig, rev: string, count: number): Check {
  const cloneUrl = dev.spec_repo_url ?? config.spec_repo.url;
  const head = remoteHead(cloneUrl);
  if (head === undefined) {
    return {
      status: 'NO SIGNAL',
      label: INDEX_IDENTITY,
      detail: `the index holds ${count} spec(s) from revision ${short(rev)}, but ${cloneUrl} could not be read to compare — verify this is the right corpus yourself`
    };
  }
  if (head === rev) {
    return {
      status: 'PASS',
      label: INDEX_IDENTITY,
      detail: `the index holds ${count} spec(s) from ${short(rev)} — the current HEAD of ${cloneUrl}`
    };
  }
  // Behind and wrong are the same evidence, so both are named: a stale index
  // catches up on its own, a foreign one never will, and the poll interval is
  // what tells the reader how long to wait before believing the second.
  const lag = dev.poll_interval_seconds ? ` (poll interval ${dev.poll_interval_seconds}s)` : '';
  return {
    status: 'FAIL',
    label: INDEX_IDENTITY,
    detail: `the index was built from ${short(rev)} but ${cloneUrl} is at ${short(head)} — ingest has not caught up${lag}, or this endpoint serves a different project's corpus`,
    next: `re-run ingest (docker compose run --rm ingest); if it never converges, rag_endpoint in ${userConfigPath()} points at another project's stack`
  };
}

/**
 * Ask the index which corpus it is serving.
 *
 * Every other RAG check here is satisfied by *any* healthy stack. This is the
 * one that can tell yours from someone else's — and the failure it exists for
 * is silent by construction, because a wrong corpus returns confident,
 * well-formed answers about another project's design.
 */
async function checkIndexIdentity(
  config: SddConfig,
  dev: RepoUserConfig,
  probe: Probe
): Promise<Check> {
  if (probe.kind !== 'status' || probe.status === 401 || probe.status === 403) {
    return {
      status: 'NO SIGNAL',
      label: INDEX_IDENTITY,
      detail:
        'the endpoint is unreachable or rejected the token, so the index could not be asked what it holds'
    };
  }

  let status: unknown;
  try {
    status = await callTool(dev.rag_endpoint, 'index_status', { token: dev.token });
  } catch (e) {
    if (!(e instanceof McpError)) throw e;
    return {
      status: 'NO SIGNAL',
      label: INDEX_IDENTITY,
      detail: `the endpoint answered HTTP but the \`index_status\` MCP call failed: ${e.message} — cannot say which corpus it serves`
    };
  }

  const reported = (status ?? {}) as IndexStatus;
  const meta = reported.meta;
  const count = Number(reported.neo4j_spec_count ?? 0);
  if (!meta || !Number.isFinite(count) || count === 0) {
    return {
      status: 'FAIL',
      label: INDEX_IDENTITY,
      detail: 'the endpoint answers but holds no index — nothing has been ingested',
      next: `run ingest against ${config.spec_repo.url} (docker compose run --rm ingest), or fix rag_endpoint in ${userConfigPath()}`
    };
  }
  // An index that cannot name its revision cannot be compared to one, and
  // guessing which corpus it is would be the failure this check exists for.
  if (typeof meta.git_revision !== 'string' || meta.git_revision.trim() === '') {
    return {
      status: 'NO SIGNAL',
      label: INDEX_IDENTITY,
      detail: `the index holds ${count} spec(s) but reports no ingested revision — cannot say which corpus it serves`
    };
  }
  return compareRevision(config, dev, meta.git_revision.trim(), count);
}

function noSignal(labels: string[], detail: string): Check[] {
  return labels.map((label) => ({ status: 'NO SIGNAL', label, detail }));
}

function checkDeveloperConfig(config: SddConfig, dev: RepoUserConfig): Check {
  // A token is the one thing here worth leaking, and the file mode is the only
  // thing protecting it — reported on the same line that confirms it is stored.
  const exposed = dev.token !== undefined && userConfigIsExposed();
  return {
    status: exposed ? 'FAIL' : 'PASS',
    label: 'developer config',
    detail:
      `${config.scm.project} -> ${dev.rag_endpoint}, mcp ${dev.mcp_server}, ` +
      (dev.token ? 'token stored' : 'no token') +
      (exposed ? ` — but ${userConfigPath()} is readable by other users` : ''),
    ...(exposed ? { next: `chmod 600 ${userConfigPath()}` } : {})
  };
}

function checkReachable(dev: RepoUserConfig, probe: Probe): Check {
  if (probe.kind === 'status') {
    return {
      status: 'PASS',
      label: 'RAG endpoint reachable',
      detail: `answered HTTP ${probe.status}`
    };
  } else {
    return {
      status: 'FAIL',
      label: 'RAG endpoint reachable',
      detail: `${dev.rag_endpoint}: ${probe.message}`,
      next: 'start the stack (`docker compose up -d`) or fix rag_endpoint in your developer config'
    };
  }
}

function checkAuthorisation(config: SddConfig, probe: Probe): Check {
  if (probe.kind !== 'status') {
    return {
      status: 'NO SIGNAL',
      label: 'RAG authorisation',
      detail: 'the endpoint never answered, so nothing can be said about the token'
    };
  } else if (probe.status === 401 || probe.status === 403) {
    return {
      status: 'FAIL',
      label: 'RAG authorisation',
      detail: probe.authenticated
        ? `HTTP ${probe.status} — your stored token was rejected. The endpoint is up; this is an auth failure, not an outage`
        : `HTTP ${probe.status} — the endpoint requires a bearer token and none is stored for ${config.scm.project}`,
      next: 'sdd init  (re-enter the token; it is stored 0600, never committed)'
    };
  } else if (!probe.authenticated) {
    return {
      status: 'NO SIGNAL',
      label: 'RAG authorisation',
      detail: `HTTP ${probe.status} to an unauthenticated probe — no token is stored, so this is not proof the endpoint is open to you`
    };
  } else {
    return {
      status: 'PASS',
      label: 'RAG authorisation',
      detail: `HTTP ${probe.status} with your stored token — not an auth rejection`
    };
  }
}

type FoundRegistration = Extract<Registration, { kind: 'found' }>;

function checkRegisteredUrl(registration: FoundRegistration, dev: RepoUserConfig): Check {
  if (!registration.url) {
    return {
      status: 'NO SIGNAL',
      label: 'MCP URL agrees with your endpoint',
      detail: `the registration is ${registration.type ?? 'of an unknown type'} and exposes no URL to compare`
    };
  } else if (sameEndpoint(registration.url, dev.rag_endpoint)) {
    return {
      status: 'PASS',
      label: 'MCP URL agrees with your endpoint',
      detail: registration.url
    };
  } else {
    return {
      status: 'FAIL',
      label: 'MCP URL agrees with your endpoint',
      detail: `the MCP server points at ${registration.url} but your developer config says ${dev.rag_endpoint} — your agent queries the first while the CLI reasons about the second`,
      next: `re-point one of them: edit rag_endpoint in ${userConfigPath()}, or re-register ${dev.mcp_server}`
    };
  }
}

function checkRegisteredToken(
  registration: FoundRegistration,
  config: SddConfig,
  dev: RepoUserConfig
): Check {
  const token = dev.token;
  // Two copies of one secret, which is the cost of sdd owning a token at
  // all. Whichever way they drift, the agent and the CLI are then talking
  // to the index with different credentials — and the failure shows up as
  // retrieval that works from one and 401s from the other.
  if (registration.token === undefined && token === undefined) {
    return {
      status: 'PASS',
      label: 'MCP token agrees with your stored one',
      detail: 'neither holds a token — consistent with an endpoint that needs none'
    };
  } else if (registration.token === undefined) {
    return {
      status: 'FAIL',
      label: 'MCP token agrees with your stored one',
      detail: `you have a token stored but the '${dev.mcp_server}' registration sends none — your agent queries unauthenticated`,
      next: `claude mcp remove ${dev.mcp_server} && claude mcp add --transport http ${dev.mcp_server} ${dev.rag_endpoint} -H "Authorization: Bearer <your stored token>"`
    };
  } else if (token === undefined) {
    return {
      status: 'FAIL',
      label: 'MCP token agrees with your stored one',
      detail: `the '${dev.mcp_server}' registration sends a token but none is stored for ${config.scm.project} — the CLI cannot check auth the way your agent experiences it`,
      next: 'sdd init  (store the same token)'
    };
  } else if (registration.token === token) {
    return {
      status: 'PASS',
      label: 'MCP token agrees with your stored one',
      detail: 'the agent and the CLI authenticate as the same principal'
    };
  } else {
    return {
      status: 'FAIL',
      label: 'MCP token agrees with your stored one',
      detail: `the '${dev.mcp_server}' registration sends a different token from the one stored for ${config.scm.project} — the agent and the CLI authenticate as different principals, so a probe here proves nothing about what retrieval actually sees`,
      next: 'sdd init  (store the token the registration uses), or re-register with the stored one'
    };
  }
}

function noRegistration(why: string): Check[] {
  return noSignal(
    ['MCP URL agrees with your endpoint', 'MCP token agrees with your stored one'],
    why
  );
}

function checkRegistration(
  registration: Registration,
  config: SddConfig,
  dev: RepoUserConfig
): Check[] {
  switch (registration.kind) {
    case 'no-cli':
      return [
        {
          status: 'NO SIGNAL',
          label: 'MCP server registered',
          detail: '`claude` is not on PATH, so the registration could not be read'
        },
        ...noRegistration('no registration to compare against')
      ];
    case 'no-signal':
      return [
        {
          status: 'NO SIGNAL',
          label: 'MCP server registered',
          detail: `\`claude mcp get ${dev.mcp_server}\` ${registration.reason}`
        },
        ...noRegistration('no registration to compare against')
      ];
    case 'missing':
      return [
        {
          status: 'FAIL',
          label: 'MCP server registered',
          detail: `no MCP server named '${dev.mcp_server}' — skills have nothing to query`,
          next: `claude mcp add --transport http ${dev.mcp_server} ${dev.rag_endpoint}` +
            (dev.token ? ' -H "Authorization: Bearer <your stored token>"' : '')
        },
        ...noRegistration('the server is not registered, so there is nothing to compare')
      ];
    case 'found':
      return [
        {
          status: 'PASS',
          label: 'MCP server registered',
          detail:
            `'${dev.mcp_server}' is registered` +
            (registration.type ? ` (${registration.type})` : '') +
            (registration.connected === false ? ', but it is not connecting' : '')
        },
        checkRegisteredUrl(registration, dev),
        checkRegisteredToken(registration, config, dev)
      ];
  }
}

function withoutDeveloperConfig(
  repo: string,
  config: SddConfig,
  failure: Check,
  detail: string
): Check[] {
  return [
    failure,
    ...noSignal(DOWNSTREAM_LABELS, detail),
    checkGitignore(repo),
    checkGenerated(repo, config)
  ];
}

function readDeveloperConfig(
  config: SddConfig
): { dev: RepoUserConfig } | { failure: Check; detail: string } {
  // The developer half. Its absence is the normal state of a fresh clone on a
  // machine that has never been set up for this repo, and it is a hard failure
  // rather than a default: guessing an endpoint produces a repo that looks
  // configured and retrieves nothing.
  let dev;
  try {
    dev = readRepoUserConfig(config.scm.project);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return {
      failure: {
        status: 'FAIL',
        label: 'developer config',
        detail: e.message,
        next: `fix ${userConfigPath()} by hand, or re-run \`sdd init\``
      },
      detail: 'developer config is unreadable'
    };
  }
  if (dev === undefined) {
    return {
      failure: {
        status: 'FAIL',
        label: 'developer config',
        detail: `no entry for ${config.scm.project} in ${userConfigPath()} — this machine has never been set up for this repo, so nothing knows which index to query`,
        next: 'sdd init'
      },
      detail: 'no developer config for this repo'
    };
  }
  return { dev };
}

async function runChecks(repo: string): Promise<Check[]> {
  const checks: Check[] = [];

  let config: SddConfig;
  try {
    config = readConfig(repo);
    checks.push({
      status: 'PASS',
      label: '.sddconfig',
      detail: `${config.scm.type} ${config.scm.project}, specs in ${config.spec_repo.url}`
    });
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    checks.push({ status: 'FAIL', label: '.sddconfig', detail: e.message, next: 'sdd init' });
    // Everything downstream reads this file. Reporting those as failures would
    // invent evidence we do not have.
    checks.push(
      ...noSignal(
        ['developer config', ...DOWNSTREAM_LABELS, 'generated skills and CLAUDE.md block'],
        'no project config to check against'
      )
    );
    checks.push(checkGitignore(repo));
    return checks;
  }

  const developer = readDeveloperConfig(config);
  if ('failure' in developer) {
    return [...checks, ...withoutDeveloperConfig(repo, config, developer.failure, developer.detail)];
  }
  const dev = developer.dev;
  checks.push(checkDeveloperConfig(config, dev));

  const registration = readRegistration(dev.mcp_server);
  // sdd owns the token now, so the probe uses ours rather than borrowing the
  // agent's. That is what makes the two comparable at all — see the drift check
  // below.
  const probe = await probeEndpoint(dev.rag_endpoint, dev.token);

  checks.push(checkReachable(dev, probe));
  checks.push(checkAuthorisation(config, probe));
  checks.push(await checkIndexIdentity(config, dev, probe));
  checks.push(...checkRegistration(registration, config, dev));

  checks.push(checkGitignore(repo));
  checks.push(checkGenerated(repo, config));
  return checks;
}

function verdictLine(failed: Check[], blind: Check[]): string {
  if (failed.length > 0) return `${failed.length} check(s) failed`;
  if (blind.length > 0) return `degraded — could not run: ${blind.map((c) => c.label).join(', ')}`;
  return 'ready';
}

export async function doctor(opts: DoctorOptions): Promise<number> {
  // Absolute paths throughout: a `next:` step naming a relative path is useless
  // to anyone reading the output from somewhere else.
  const checks = await runChecks(resolve(opts.repo));
  const failed = checks.filter((c) => c.status === 'FAIL');
  const blind = checks.filter((c) => c.status === 'NO SIGNAL');

  if (opts.json) {
    console.log(JSON.stringify({ checks, failed: failed.length, noSignal: blind.length }, null, 2));
  } else {
    for (const c of checks) {
      console.log(`${c.status.padEnd(9)} ${c.label} — ${c.detail}`);
      if (c.next) console.log(`${' '.repeat(10)}next: ${c.next}`);
    }
    console.log(`\nverdict: ${verdictLine(failed, blind)}`);
  }
  return failed.length > 0 ? 1 : 0;
}
