/**
 * `~/.config/sdd/config` — the developer's half of the configuration.
 *
 * The project half (`.sddconfig`) is committed, reviewed, and on
 * dependably-community mirrored to a public GitHub repo. Anything that is true
 * of *this machine* rather than of the project therefore cannot live there. It
 * used to: `.sddconfig` carried `endpoint: http://localhost:8180/mcp`, which is
 * a fact about one laptop, committed into a repo that mirrors publicly — and
 * every other developer would have had to edit that line and then remember not
 * to commit the edit.
 *
 * So the split is by *ownership*, not by sensitivity:
 *
 *   .sddconfig            what is true of the project — SCM, spec repo, the
 *                         pinned CLI version. Same for everyone, belongs in the
 *                         diff, safe to mirror.
 *   ~/.config/sdd/config  what is true of this developer — which index they
 *                         query, under which MCP registration, with which
 *                         token, and where they clone the corpus from.
 *
 * Keyed by the repo's SCM identity (`scm.project`, e.g.
 * `moonlitlabs/dependably-community`) rather than its path on disk, so the same
 * settings follow a repo cloned to a second checkout, a worktree, or a fresh
 * machine's different directory layout. Each source repo is its own
 * environment: its own endpoint, its own registration, its own credential.
 *
 * This file holds a bearer token, so it is written 0600 inside a 0700
 * directory, and it is never anywhere near a git repo.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { ConfigError } from './config.js';

/** Per-repo developer settings. Every field is this machine's business. */
export interface RepoUserConfig {
  /** Where this developer's index actually answers. */
  rag_endpoint: string;
  /** The MCP registration in this developer's agent that points at it. */
  mcp_server: string;
  /**
   * Bearer token for the endpoint. Optional: a local mirror with auth disabled
   * genuinely has none, and an absent token must stay distinguishable from an
   * empty one — `doctor` reports "no token configured" and "the token was
   * rejected" as different findings with different fixes.
   */
  token?: string;
  /**
   * Mirrors INGEST_INTERVAL_SECONDS in *this developer's* deployment. A
   * personal mirror re-indexes on its own schedule, which is why this is not a
   * project fact.
   */
  poll_interval_seconds?: number;
  /**
   * Optional clone-URL override for the corpus `.sddconfig` names. For choosing
   * `git@…` over `https://…`, not for pointing at a different corpus — the
   * project decides which specs describe it.
   */
  spec_repo_url?: string;
}

export interface UserConfig {
  repos: Record<string, RepoUserConfig>;
}

export const USER_CONFIG_DEFAULTS = {
  endpoint: 'http://localhost:8080/mcp',
  mcpServer: 'spec-rag',
  pollIntervalSeconds: 3600
} as const;

/**
 * XDG first, `~/.config` as the fallback the spec itself prescribes. Honouring
 * XDG_CONFIG_HOME matters more than it looks: a developer who has moved their
 * config tree has usually done it to put it under backup or dotfile
 * management, and writing outside it silently loses their credentials on the
 * next machine.
 */
export function userConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg && xdg.trim() !== '' ? join(xdg, 'sdd') : join(homedir(), '.config', 'sdd');
}

export function userConfigPath(): string {
  return join(userConfigDir(), 'config');
}

function requireString(
  source: Record<string, unknown>,
  key: string,
  where: string
): string {
  const value = source[key];
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  throw new ConfigError(`${userConfigPath()}: ${where}.${key} is missing or empty`);
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function parsePollInterval(key: string, raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ConfigError(
      `${userConfigPath()}: repos.${key}.poll_interval_seconds must be a positive number of seconds`
    );
  }
  return n;
}

function parseRepoEntry(key: string, value: unknown): RepoUserConfig {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError(`${userConfigPath()}: repos.${key} must be a mapping`);
  }
  const entry = value as Record<string, unknown>;
  const interval = parsePollInterval(key, entry['poll_interval_seconds']);
  const token = optionalString(entry, 'token');
  const specRepoUrl = optionalString(entry, 'spec_repo_url');
  return {
    rag_endpoint: requireString(entry, 'rag_endpoint', `repos.${key}`),
    mcp_server: requireString(entry, 'mcp_server', `repos.${key}`),
    ...(token ? { token } : {}),
    ...(interval !== undefined ? { poll_interval_seconds: interval } : {}),
    ...(specRepoUrl ? { spec_repo_url: specRepoUrl } : {})
  };
}

function parseYamlDocument(text: string): unknown {
  try {
    return parseYaml(text);
  } catch (e) {
    throw new ConfigError(`${userConfigPath()} is not valid YAML: ${(e as Error).message}`);
  }
}

export function parseUserConfig(text: string): UserConfig {
  const doc = parseYamlDocument(text);
  // An empty file is a legitimate state — `sdd init` creates the file before it
  // has anything to put in it on some paths — and must not read as corrupt.
  if (doc === null || doc === undefined) return { repos: {} };
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ConfigError(`${userConfigPath()} is not a YAML mapping`);
  }
  const root = doc as Record<string, unknown>;
  const rawRepos = root['repos'];
  if (rawRepos === undefined || rawRepos === null) return { repos: {} };
  if (typeof rawRepos !== 'object' || Array.isArray(rawRepos)) {
    throw new ConfigError(`${userConfigPath()}: \`repos:\` must be a mapping of repo -> settings`);
  }

  const repos: Record<string, RepoUserConfig> = {};
  for (const [key, value] of Object.entries(rawRepos as Record<string, unknown>)) {
    repos[key] = parseRepoEntry(key, value);
  }
  return { repos };
}

export function readUserConfig(): UserConfig {
  const path = userConfigPath();
  if (!existsSync(path)) return { repos: {} };
  return parseUserConfig(readFileSync(path, 'utf8'));
}

/** The entry for one repo, or undefined when this machine has never been set up for it. */
export function readRepoUserConfig(scmProject: string): RepoUserConfig | undefined {
  return readUserConfig().repos[scmProject];
}

/**
 * YAML plain scalars swallow a lot, but a token beginning `#`, containing `: `,
 * or made entirely of digits would round-trip to something else. Quote anything
 * not obviously safe rather than reasoning about which tokens are.
 */
function scalar(value: string): string {
  return /^[A-Za-z0-9._~/:@+-]+$/.test(value) && !/^\d+$/.test(value) && value.length > 0
    ? value
    : JSON.stringify(value);
}

export function renderUserConfig(config: UserConfig): string {
  const head = `# sdd — developer configuration. NOT committed, NOT shared.
#
# The project half lives in each repo's \`.sddconfig\`: the SCM, the spec repo,
# the pinned CLI version — facts about the project, identical for everyone, safe
# to review in a diff and to mirror publicly. This file is the other half: what
# is true of *this machine*. Which index you query, the MCP registration that
# points at it, your token, and where you clone the corpus from.
#
# Keyed by the repo's SCM identity, not its path on disk, so these settings
# follow the repo into a second checkout, a worktree, or a new machine.
#
# Contains a credential: mode 0600. Written by \`sdd init\`; hand-editing is fine,
# run \`sdd doctor\` afterwards to check the result actually works.

repos:
`;
  const names = Object.keys(config.repos).sort();
  if (names.length === 0) return `${head}  {}\n`;
  const body = names
    .map((name) => {
      const r = config.repos[name];
      const lines = [
        `  ${scalar(name)}:`,
        `    rag_endpoint: ${scalar(r.rag_endpoint)}`,
        `    mcp_server: ${scalar(r.mcp_server)}`
      ];
      if (r.token !== undefined) lines.push(`    token: ${scalar(r.token)}`);
      if (r.poll_interval_seconds !== undefined) {
        lines.push(`    poll_interval_seconds: ${r.poll_interval_seconds}`);
      }
      if (r.spec_repo_url !== undefined) {
        lines.push(`    spec_repo_url: ${scalar(r.spec_repo_url)}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
  return `${head}${body}\n`;
}

/**
 * Upsert one repo's entry, leaving every other repo's untouched.
 *
 * Read-modify-write of the whole file rather than a surgical line edit: unlike
 * `.sddconfig`, this file is ours end to end, and re-rendering keeps the
 * explanatory header current instead of preserving a header written by an older
 * version that described a different shape.
 */
export function writeRepoUserConfig(scmProject: string, entry: RepoUserConfig): string {
  const config = readUserConfig();
  config.repos[scmProject] = entry;
  const dir = userConfigDir();
  // 0700 on the directory as well: 0600 on the file is worthless if the
  // directory above it is world-readable and the file can simply be replaced.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = userConfigPath();
  writeFileSync(path, renderUserConfig(config), { mode: 0o600 });
  // writeFileSync's mode applies only on create, so an existing file keeps
  // whatever permissions it had — including permissions from before this file
  // was ever expected to hold a token.
  chmodSync(path, 0o600);
  return path;
}

/** True when the file is readable by anyone but its owner — a token on display. */
export function userConfigIsExposed(): boolean {
  const path = userConfigPath();
  if (!existsSync(path)) return false;
  // Windows does not model POSIX permission bits, so the check would always
  // report exposure there; a false alarm every run trains people to ignore it.
  if (process.platform === 'win32') return false;
  return (statSync(path).mode & 0o077) !== 0;
}

export function ensureUserConfigDir(): void {
  mkdirSync(userConfigDir(), { recursive: true, mode: 0o700 });
}

export { dirname };
