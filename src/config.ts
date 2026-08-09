/**
 * `.sddconfig` — the one committed file that tells every skill and command
 * where this repo's RAG, forge and spec repo are.
 *
 * The rendered file carries its comments with it: this file is read by humans
 * far more often than it is read by us, and a bare five-key YAML gives no clue
 * why `mcp_server` is recorded next to `endpoint` (they are independent copies
 * of the same fact, and `sdd doctor` exists to compare them).
 *
 * No credential ever lands here — the file is committed. The RAG bearer token
 * lives in the MCP server registration only.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse as parseYaml } from 'yaml';

export const CONFIG_FILENAME = '.sddconfig';

export interface SddConfig {
  rag: {
    endpoint: string;
    mcp_server: string;
    poll_interval_seconds: number;
  };
  scm: {
    /** gitlab | github — anything else is reported as untested, never assumed. */
    type: string;
    project: string;
  };
  spec_repo: {
    url: string;
  };
  /**
   * The CLI version that last wrote this file. Recorded because everything else
   * in the toolchain pins one — the ingest image, the spec-repo CI job — and a
   * globally installed `sdd` does not. Without this, a developer on a newer CLI
   * renders skills and validates specs under different format rules than the
   * index was built with, and nothing notices.
   */
  sdd_version?: string;
}

export const CONFIG_DEFAULTS = {
  endpoint: 'http://localhost:8080/mcp',
  mcpServer: 'spec-rag',
  pollIntervalSeconds: 3600,
  scmType: 'gitlab'
} as const;

/** A config that is missing, unreadable or structurally wrong — distinct from a
 *  config whose *values* fail a health check, which is `sdd doctor`'s business. */
export class ConfigError extends Error {}

export function configPath(repo: string): string {
  return join(repo, CONFIG_FILENAME);
}

/**
 * YAML plain scalars swallow a surprising amount, but not everything: a value
 * containing `: `, a leading `#`, or a quote needs quoting or the file we write
 * will not parse back to what we meant.
 */
function scalar(value: string): string {
  return /^[A-Za-z0-9._~/:@+-]+$/.test(value) && value.length > 0 ? value : JSON.stringify(value);
}

export function renderConfig(config: SddConfig): string {
  return `# Spec-driven development config. Commit this at the root of every source
# repo that uses the sdd-* skills. The skills read it first and stop with a
# clear message if it is missing — they never guess endpoints.
#
# \`sdd init\` writes this file and \`sdd doctor\` verifies it. Hand-editing is
# fine; run \`sdd doctor\` afterwards to check the result actually works.
#
# No credentials live here — this file is committed. The RAG bearer token lives
# in the MCP server registration; forge credentials are the forge MCP's problem.

rag:
  # Where the query API is. Team instance by default; a personal mirror is a
  # localhost override.
  endpoint: ${scalar(config.rag.endpoint)}

  # Name of the registered MCP server pointing at that endpoint. Recorded so
  # \`sdd doctor\` can verify the registration exists AND agrees with \`endpoint\` —
  # otherwise the two are independent copies of the same fact, and a repo can
  # query the team instance while believing it is on a mirror.
  mcp_server: ${scalar(config.rag.mcp_server)}

  # How often the ingest-scheduler re-indexes, mirroring INGEST_INTERVAL_SECONDS
  # in the deployment's .env. The index is eventually consistent with spec-repo;
  # this is what lets sdd-housekeeping tell normal lag from a stalled refresher.
  poll_interval_seconds: ${config.rag.poll_interval_seconds}

scm:
  # gitlab | github. GitLab is the tested path: skills use this to pick
  # terminology (MR vs PR, iid vs number) and which forge MCP to look for.
  # Any other value and a skill will say the path is untested rather than
  # quietly behave as if it were GitLab.
  type: ${scalar(config.scm.type)}

  # Path of THIS source repo on the forge.
  project: ${scalar(config.scm.project)}

spec_repo:
  # Where finalised specs are committed and what the RAG indexes.
  url: ${scalar(config.spec_repo.url)}

# The CLI version that last wrote this file. \`sdd doctor\` compares it against
# the CLI you are running: the ingest image and the spec-repo CI job both pin a
# version, so a developer on a different one renders skills and validates specs
# under format rules the index was not built with. Bump it with \`sdd update\`.
${config.sdd_version ? `sdd_version: ${scalar(config.sdd_version)}\n` : ''}`;
}

function requireString(source: Record<string, unknown>, section: string, key: string): string {
  const value = source[key];
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number') return String(value);
  throw new ConfigError(`${CONFIG_FILENAME}: ${section}.${key} is missing or empty`);
}

function section(root: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = root[name];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError(`${CONFIG_FILENAME}: no \`${name}:\` section`);
  }
  return value as Record<string, unknown>;
}

export function parseConfig(text: string): SddConfig {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new ConfigError(`${CONFIG_FILENAME} is not valid YAML: ${(e as Error).message}`);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ConfigError(`${CONFIG_FILENAME} is empty or not a YAML mapping`);
  }
  const root = doc as Record<string, unknown>;
  const rag = section(root, 'rag');
  const scm = section(root, 'scm');
  const specRepo = section(root, 'spec_repo');

  const rawInterval = rag['poll_interval_seconds'];
  const interval = typeof rawInterval === 'number' ? rawInterval : Number(rawInterval);
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new ConfigError(
      `${CONFIG_FILENAME}: rag.poll_interval_seconds must be a positive number of seconds`
    );
  }

  return {
    rag: {
      endpoint: requireString(rag, 'rag', 'endpoint'),
      mcp_server: requireString(rag, 'rag', 'mcp_server'),
      poll_interval_seconds: interval
    },
    scm: {
      type: requireString(scm, 'scm', 'type'),
      project: requireString(scm, 'scm', 'project')
    },
    spec_repo: { url: requireString(specRepo, 'spec_repo', 'url') },
    // Absent on a config written before versions were recorded — that is a
    // missing datum, not a malformed file, so doctor reports it as unknown
    // rather than failing the parse.
    // Spread rather than assign `undefined`: an absent key and a key explicitly
    // set to undefined are the same fact, and only one of them survives a
    // round-trip through YAML. An empty value counts as absent too — it must not
    // become a version string that can never match anything.
    ...(typeof root['sdd_version'] === 'string' && root['sdd_version'].trim() !== ''
      ? { sdd_version: root['sdd_version'].trim() }
      : {})
  };
}

/**
 * The pre-0.2.0 name. Not read — a repo holding it is refused exactly as if it
 * held nothing. It is detected only so the refusal can name the real cause:
 * "run `sdd init`" would send someone to re-answer questions they have already
 * answered, and re-running init against a repo whose config it cannot see is
 * how a correct endpoint gets replaced by a default.
 */
export const LEGACY_CONFIG_FILENAME = 'sdd.config.yml';

export function readConfig(repo: string): SddConfig {
  const path = configPath(repo);
  if (!existsSync(path)) {
    const legacy = join(repo, LEGACY_CONFIG_FILENAME);
    if (existsSync(legacy)) {
      throw new ConfigError(
        `found ${LEGACY_CONFIG_FILENAME} at ${legacy}, but this version reads ${CONFIG_FILENAME} — ` +
          `run \`git mv ${LEGACY_CONFIG_FILENAME} ${CONFIG_FILENAME}\` (the contents are unchanged)`
      );
    }
    throw new ConfigError(`no ${CONFIG_FILENAME} at ${path} — run \`sdd init\` in this repo`);
  }
  return parseConfig(readFileSync(path, 'utf8'));
}

/**
 * Rewrite just the `sdd_version:` key, leaving every other byte alone.
 *
 * Deliberately not a `renderConfig()` round-trip. This file is committed and
 * hand-edited — a repo's copy carries comments explaining *its* endpoint choice
 * ("personal mirror on this machine"), and re-rendering would silently replace
 * them with the generic template text. A version stamp is not a reason to
 * rewrite someone's prose.
 *
 * The key is matched only at column 0, so an indented `sdd_version:` nested
 * under another section, or one mentioned inside a `#` comment, is left as-is
 * rather than being mistaken for the real one.
 */
export function stampVersionText(text: string, version: string): string {
  const line = `sdd_version: ${scalar(version)}`;
  const existing = /^sdd_version:[ \t]*.*$/m;
  if (existing.test(text)) return text.replace(existing, line);
  // Appended with no blank-line separator, so stamping a freshly rendered config
  // reproduces `renderConfig`'s own layout byte for byte — there, the key sits
  // directly under the comment block that explains it. It also keeps the
  // promise this function exists for: the only new bytes are the key itself.
  const prefix = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${prefix}${line}\n`;
}
