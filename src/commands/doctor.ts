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
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ClaudeMdError } from '../claudemd.js';
import { ConfigError, SddConfig, readConfig } from '../config.js';
import { generateAgentFiles } from '../generate.js';
import { packageVersion } from '../paths.js';
import { sddIsIgnored } from '../repo.js';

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
  const bearer = /^\s*Authorization:\s*Bearer\s+(\S+)\s*$/im.exec(out)?.[1];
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
      const path = u.pathname.replace(/\/+$/, '');
      return `${u.protocol}//${u.host}${path}${u.search}`.toLowerCase();
    } catch {
      return raw.trim().replace(/\/+$/, '').toLowerCase();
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

async function runChecks(repo: string): Promise<Check[]> {
  const checks: Check[] = [];

  let config: SddConfig;
  try {
    config = readConfig(repo);
    checks.push({
      status: 'PASS',
      label: '.sddconfig',
      detail: `endpoint ${config.rag.endpoint}, mcp ${config.rag.mcp_server}, ${config.scm.type} ${config.scm.project}`
    });
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    checks.push({
      status: 'FAIL',
      label: '.sddconfig',
      detail: e.message,
      next: 'sdd init'
    });
    // Everything downstream reads this file. Reporting those as failures would
    // invent evidence we do not have.
    for (const label of [
      'RAG endpoint reachable',
      'RAG authorisation',
      'MCP server registered',
      'MCP URL agrees with rag.endpoint',
      'generated skills and CLAUDE.md block'
    ]) {
      checks.push({ status: 'NO SIGNAL', label, detail: 'no config to check against' });
    }
    checks.push(checkGitignore(repo));
    return checks;
  }

  const registration = readRegistration(config.rag.mcp_server);
  // The bearer token lives only in the MCP registration — never in the committed
  // config — so an authenticated probe is possible only when we can read it back.
  const token = registration.kind === 'found' ? registration.token : undefined;
  // Whether a token *exists* is a different fact from whether we could look:
  // "no token is registered" is a failure, "we could not read the registration"
  // is not, and collapsing them would report a healthy repo as broken.
  const tokenKnown: 'yes' | 'none' | 'unknown' =
    token !== undefined
      ? 'yes'
      : registration.kind === 'found' || registration.kind === 'missing'
        ? 'none'
        : 'unknown';
  const probe = await probeEndpoint(config.rag.endpoint, token);

  if (probe.kind === 'status') {
    checks.push({
      status: 'PASS',
      label: 'RAG endpoint reachable',
      detail: `answered HTTP ${probe.status}`
    });
  } else {
    checks.push({
      status: 'FAIL',
      label: 'RAG endpoint reachable',
      detail: `${config.rag.endpoint}: ${probe.message}`,
      next: 'start the stack (`docker compose up -d`) or fix rag.endpoint'
    });
  }

  if (probe.kind !== 'status') {
    checks.push({
      status: 'NO SIGNAL',
      label: 'RAG authorisation',
      detail: 'the endpoint never answered, so nothing can be said about the token'
    });
  } else if ((probe.status === 401 || probe.status === 403) && tokenKnown === 'unknown') {
    checks.push({
      status: 'NO SIGNAL',
      label: 'RAG authorisation',
      detail: `HTTP ${probe.status} — the endpoint requires a bearer token, and the '${config.rag.mcp_server}' registration holding it could not be read`
    });
  } else if (probe.status === 401 || probe.status === 403) {
    checks.push({
      status: 'FAIL',
      label: 'RAG authorisation',
      detail: probe.authenticated
        ? `HTTP ${probe.status} — the token in the '${config.rag.mcp_server}' registration was rejected. The endpoint is up; this is an auth failure, not an outage`
        : `HTTP ${probe.status} — the endpoint requires a bearer token and none is registered under '${config.rag.mcp_server}'`,
      next: `claude mcp remove ${config.rag.mcp_server} && claude mcp add --transport http ${config.rag.mcp_server} ${config.rag.endpoint} -H "Authorization: Bearer <token>"`
    });
  } else if (!probe.authenticated) {
    checks.push({
      status: 'NO SIGNAL',
      label: 'RAG authorisation',
      detail: `HTTP ${probe.status} to an unauthenticated probe — no token was available to test, so this is not proof the token works`
    });
  } else {
    checks.push({
      status: 'PASS',
      label: 'RAG authorisation',
      detail: `HTTP ${probe.status} with the registered token — not an auth rejection`
    });
  }

  switch (registration.kind) {
    case 'no-cli':
      checks.push({
        status: 'NO SIGNAL',
        label: 'MCP server registered',
        detail: '`claude` is not on PATH, so the registration could not be read'
      });
      checks.push({
        status: 'NO SIGNAL',
        label: 'MCP URL agrees with rag.endpoint',
        detail: 'no registration to compare against'
      });
      break;
    case 'no-signal':
      checks.push({
        status: 'NO SIGNAL',
        label: 'MCP server registered',
        detail: `\`claude mcp get ${config.rag.mcp_server}\` ${registration.reason}`
      });
      checks.push({
        status: 'NO SIGNAL',
        label: 'MCP URL agrees with rag.endpoint',
        detail: 'no registration to compare against'
      });
      break;
    case 'missing':
      checks.push({
        status: 'FAIL',
        label: 'MCP server registered',
        detail: `no MCP server named '${config.rag.mcp_server}' — skills have nothing to query`,
        next: `claude mcp add --transport http ${config.rag.mcp_server} ${config.rag.endpoint} -H "Authorization: Bearer <token>"`
      });
      checks.push({
        status: 'NO SIGNAL',
        label: 'MCP URL agrees with rag.endpoint',
        detail: 'the server is not registered, so there is no URL to compare'
      });
      break;
    case 'found': {
      checks.push({
        status: 'PASS',
        label: 'MCP server registered',
        detail:
          `'${config.rag.mcp_server}' is registered` +
          (registration.type ? ` (${registration.type})` : '') +
          (registration.connected === false ? ', but it is not connecting' : '')
      });
      if (!registration.url) {
        checks.push({
          status: 'NO SIGNAL',
          label: 'MCP URL agrees with rag.endpoint',
          detail: `the registration is ${registration.type ?? 'of an unknown type'} and exposes no URL to compare`
        });
      } else if (sameEndpoint(registration.url, config.rag.endpoint)) {
        checks.push({
          status: 'PASS',
          label: 'MCP URL agrees with rag.endpoint',
          detail: registration.url
        });
      } else {
        checks.push({
          status: 'FAIL',
          label: 'MCP URL agrees with rag.endpoint',
          detail: `the MCP server points at ${registration.url} but .sddconfig says ${config.rag.endpoint} — queries go to the first while every skill reasons about the second`,
          next: `re-point one of them: edit rag.endpoint, or re-register ${config.rag.mcp_server}`
        });
      }
      break;
    }
  }

  checks.push(checkGitignore(repo));
  checks.push(checkGenerated(repo, config));
  checks.push(checkVersion(config));
  return checks;
}

/**
 * The running CLI against the one that last wrote the config.
 *
 * Everything else in the toolchain pins a version — the ingest image builds
 * against a pinned CLI, the spec-repo CI job runs a pinned `npx`. A globally
 * installed `sdd` is the one link that floats, so a developer can render skills
 * and validate specs under format rules the index was never built with. Nothing
 * else in the system would notice, which is the whole reason this check exists.
 */
function checkVersion(config: SddConfig): Check {
  const running = packageVersion();
  const recorded = config.sdd_version;
  if (!recorded) {
    return {
      status: 'NO SIGNAL',
      label: 'CLI version matches the config',
      detail: `running ${running}; .sddconfig records none (written before versions were stamped)`,
      next: 'run `sdd update` to record the version this repo is configured against'
    };
  }
  if (recorded === running) {
    return {
      status: 'PASS',
      label: 'CLI version matches the config',
      detail: `${running}`
    };
  }
  return {
    status: 'FAIL',
    label: 'CLI version matches the config',
    detail: `running ${running}, but this repo was configured by ${recorded} — the format rules, rendered skills and chunk boundaries may differ from what the index was built with`,
    next: `install ${recorded}, or run \`sdd update\` to move the repo to ${running}`
  };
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
    const verdict =
      failed.length > 0
        ? `${failed.length} check(s) failed`
        : blind.length > 0
          ? `degraded — could not run: ${blind.map((c) => c.label).join(', ')}`
          : 'ready';
    console.log(`\nverdict: ${verdict}`);
  }
  return failed.length > 0 ? 1 : 0;
}
