/**
 * `.sddconfig` — the project half of the configuration.
 *
 * What is true of the *project*, and only that: which forge it lives on, which
 * spec repo documents it, and which CLI version it is pinned to. Identical for
 * every developer, so it belongs in the diff, in review, and in a public
 * mirror.
 *
 * The developer half — endpoint, MCP registration, token, clone-URL preference
 * — lives in `~/.config/sdd/config` (see `userconfig.ts`). It used to live
 * here, which was wrong in a way that only shows up with a second developer:
 * `endpoint: http://localhost:8180/mcp` is a fact about one laptop, and it was
 * committed to a repo that mirrors to public GitHub.
 *
 * No credential ever lands in this file. That is not a convention to be relaxed
 * later — the file is committed and mirrored, so a token here is a published
 * token.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse as parseYaml } from 'yaml';

export const CONFIG_FILENAME = '.sddconfig';

export interface SddConfig {
  scm: {
    /** gitlab | github — anything else is reported as untested, never assumed. */
    type: string;
    /**
     * This repo's path on the forge. Doubles as the key its developer settings
     * are stored under in `~/.config/sdd/config`, which is why it has to be the
     * stable SCM identity and not anything derived from the local path.
     */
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
  return `# Spec-driven development — project configuration. Commit this.
#
# Everything here is a fact about the PROJECT and is the same for everyone who
# works on it, which is what makes the file safe to review, share, and mirror
# publicly.
#
# Your own settings — the RAG endpoint you query, the MCP server registered
# against it, your token, and where you clone the spec repo from — are not
# project facts and are not in this file. They live in \`~/.config/sdd/config\`,
# keyed by \`scm.project\` below, written by \`sdd init\` and never committed.
#
# No credentials here, ever. This file is committed and mirrored, so a token in
# it is a published token.

scm:
  # gitlab | github. GitLab is the tested path: skills use this to pick
  # terminology (MR vs PR, iid vs number) and which forge MCP to look for.
  # Any other value and a skill will say the path is untested rather than
  # quietly behave as if it were GitLab.
  type: ${scalar(config.scm.type)}

  # Path of THIS source repo on the forge. Also the key your developer settings
  # are filed under in ~/.config/sdd/config, so it must stay the stable SCM
  # identity — renaming the project on the forge means re-running \`sdd init\`.
  project: ${scalar(config.scm.project)}

spec_repo:
  # Where finalised specs are committed and what the RAG indexes. The corpus
  # that documents this project is a project fact; if you need a different
  # clone URL for it (ssh rather than https), set spec_repo_url in your own
  # config instead of editing this line.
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

/**
 * A pre-0.4.0 `rag:` block, if this file still carries one.
 *
 * Not an error and not read as configuration: the values in it are correct, they
 * are simply in the wrong file now. `sdd init` moves them into the developer
 * config and strips them from here, which is a better answer than refusing —
 * refusing would strand a repo whose settings are perfectly good.
 */
export interface LegacyRag {
  endpoint?: string;
  mcp_server?: string;
  poll_interval_seconds?: number;
}

export function legacyRagBlock(text: string): LegacyRag | undefined {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return undefined;
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  const rag = (doc as Record<string, unknown>)['rag'];
  if (rag === null || typeof rag !== 'object' || Array.isArray(rag)) return undefined;
  const r = rag as Record<string, unknown>;
  const str = (k: string): string | undefined =>
    typeof r[k] === 'string' && (r[k] as string).trim() !== '' ? (r[k] as string).trim() : undefined;
  const rawInterval = r['poll_interval_seconds'];
  const interval =
    rawInterval === undefined || rawInterval === null ? undefined : Number(rawInterval);
  return {
    ...(str('endpoint') ? { endpoint: str('endpoint') } : {}),
    ...(str('mcp_server') ? { mcp_server: str('mcp_server') } : {}),
    ...(Number.isFinite(interval) && (interval as number) > 0
      ? { poll_interval_seconds: interval }
      : {})
  };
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
  const scm = section(root, 'scm');
  const specRepo = section(root, 'spec_repo');

  return {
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
 * hand-edited — a repo's copy carries comments explaining *its* choices — and
 * re-rendering would silently replace them with the generic template text. A
 * version stamp is not a reason to rewrite someone's prose.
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
