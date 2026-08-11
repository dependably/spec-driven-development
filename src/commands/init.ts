/**
 * `sdd init` — make one source repo able to talk to one spec index.
 *
 * The front door. Bare, it is conversational; every prompt has a flag, so the
 * same run scripts for a fleet of repos. Re-running is a verify-and-repair pass,
 * never a reset: an existing `.sddconfig` is kept unless `--force`, because
 * the file is committed and hand-edits to it are legitimate.
 *
 * What it will not do is guess. An endpoint, a forge project or a spec-repo URL
 * that was invented rather than detected produces a repo that looks configured
 * and retrieves nothing — the exact failure the whole methodology is built to
 * make impossible.
 */

import { cpSync, existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { ClaudeMdError, findBlock, removeBlock } from '../claudemd.js';
import {
  CONFIG_DEFAULTS,
  CONFIG_FILENAME,
  ConfigError,
  LEGACY_CONFIG_FILENAME,
  LegacyRag,
  SddConfig,
  configPath,
  legacyRagBlock,
  stripObsoleteKeys,
  readConfig,
  renderConfig
} from '../config.js';
import { generateAgentFiles } from '../generate.js';
import { templatePath, packageVersion } from '../paths.js';
import {
  detectScmType,
  ensureSddIgnored,
  gitRemote,
  parseRemote,
  suggestSpecRepoUrl
} from '../repo.js';
import {
  RepoUserConfig,
  USER_CONFIG_DEFAULTS,
  readRepoUserConfig,
  writeRepoUserConfig
} from '../userconfig.js';

export interface InitOptions {
  repo: string;
  ragEndpoint?: string;
  mcpServer?: string;
  scmType?: string;
  scmProject?: string;
  specRepo?: string;
  pollInterval?: string;
  /** Bearer token for the endpoint — developer state, never written to `.sddconfig`. */
  ragToken?: string;
  /** Clone-URL override for the corpus `.sddconfig` names (ssh rather than https). */
  specRepoUrl?: string;
  /** Maintain the CLAUDE.md block (`--no-claude-md` turns it off). */
  claudeMd: boolean;
  /** Report drift and write nothing. */
  check: boolean;
  /** Rewrite an existing .sddconfig. */
  force: boolean;
  /** Strip the CLAUDE.md block instead of writing one. */
  remove: boolean;
  /** Take detected defaults without prompting. */
  yes: boolean;
  /** Scaffold a new spec repo into this directory, then stop. */
  scaffold?: string;
}

/** A setup problem the user has to resolve — reported, never worked around. */
class InitError extends Error {}

async function ask(question: string, fallback?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `))
        .trim();
      if (answer !== '') return answer;
      if (fallback !== undefined) return fallback;
      console.log('  (required)');
    }
  } finally {
    rl.close();
  }
}

function positiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new InitError(`${flag} must be a positive whole number of seconds, got '${raw}'`);
  }
  return n;
}

/** Reading a secret must not echo it, and must not be mistaken for a prompt
 *  that was skipped. Node gives no portable no-echo readline, so the token is
 *  read with terminal echo switched off around the question. */
async function askSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw === true;
  process.stdout.write(`${question}: `);
  let answer = '';
  if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  try {
    stdin.resume();
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) {
      let done = false;
      for (const ch of chunk as string) {
        if (ch === '\r' || ch === '\n') { done = true; break; }
        // Ctrl-C has to stay Ctrl-C with echo off, or the prompt is a trap.
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') { answer = answer.slice(0, -1); continue; }
        answer += ch;
      }
      if (done) break;
    }
  } finally {
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(wasRaw);
    stdin.pause();
    process.stdout.write('\n');
  }
  return answer.trim();
}

interface Resolved {
  project: SddConfig;
  developer: RepoUserConfig;
}

/**
 * The two halves are resolved together because they are answered together —
 * one conversation, split by ownership on the way out rather than asked twice.
 */
async function resolveConfig(
  opts: InitOptions,
  legacy?: LegacyRag,
  /** The project half already on disk, when there is one. A migration re-renders
   *  the file, so without this every value it already states would have to be
   *  supplied again — and a non-interactive run simply fails on the first one it
   *  cannot derive, which is how migrating a correctly-configured repo ends in
   *  "no spec repo URL". */
  known?: SddConfig
): Promise<Resolved> {
  const remote = parseRemote(gitRemote(opts.repo));
  const interactive = !opts.yes && process.stdin.isTTY === true && process.stdout.isTTY === true;

  const detectedType = known?.scm.type ?? (remote ? detectScmType(remote.host) : undefined);
  const scmType =
    opts.scmType ??
    (interactive
      ? await ask('Forge (gitlab|github)', detectedType ?? CONFIG_DEFAULTS.scmType)
      : (detectedType ?? CONFIG_DEFAULTS.scmType));
  if (scmType !== 'gitlab' && scmType !== 'github') {
    console.log(
      `note   scm.type '${scmType}' is not a tested path — skills will say so rather ` +
        'than behave as if it were GitLab'
    );
  }

  let scmProject = opts.scmProject ?? known?.scm.project ?? remote?.project;
  if (!scmProject && interactive) scmProject = await ask('This repo\'s path on the forge');
  if (!scmProject) {
    throw new InitError(
      'cannot detect this repo\'s forge path (no git `origin` remote) — pass --scm-project'
    );
  }

  // A URL already in the file beats the derived convention: it is what this
  // project actually uses, and it may deliberately differ from the convention.
  const suggestion = known?.spec_repo.url ?? suggestSpecRepoUrl(remote);
  let specRepo = opts.specRepo;
  if (!specRepo && interactive) specRepo = await ask('Spec repo git URL', suggestion);
  // Taking it unprompted is safe when it is not a guess: either it came from the
  // existing file, or `--yes` opted into the derived convention.
  if (!specRepo && (known !== undefined || opts.yes)) specRepo = suggestion;
  if (!specRepo) {
    throw new InitError(
      'no spec repo URL' +
        (suggestion ? ` — pass --spec-repo (convention suggests ${suggestion})` : ' — pass --spec-repo')
    );
  }

  // Developer half. A migrated `rag:` block seeds the defaults, so a repo moving
  // to the split answers every prompt with what it already had rather than with
  // a generic localhost that would silently repoint it.
  const existing = readRepoUserConfig(scmProject);
  const endpointDefault =
    legacy?.endpoint ?? existing?.rag_endpoint ?? USER_CONFIG_DEFAULTS.endpoint;
  const mcpDefault = legacy?.mcp_server ?? existing?.mcp_server ?? USER_CONFIG_DEFAULTS.mcpServer;
  const intervalDefault =
    legacy?.poll_interval_seconds ??
    existing?.poll_interval_seconds ??
    USER_CONFIG_DEFAULTS.pollIntervalSeconds;

  const endpoint =
    opts.ragEndpoint ?? (interactive ? await ask('RAG endpoint', endpointDefault) : endpointDefault);
  const mcpServer =
    opts.mcpServer ??
    (interactive ? await ask('MCP server name for that endpoint', mcpDefault) : mcpDefault);
  const pollInterval = opts.pollInterval
    ? positiveInt(opts.pollInterval, '--poll-interval')
    : intervalDefault;

  // The token is the one answer that never had a home before — it lived only
  // inside the MCP registration. Blank is a real answer: a local mirror with
  // auth off has no token, and inventing one would make every probe fail with a
  // rejection rather than reporting the endpoint as open.
  let token = opts.ragToken;
  if (token === undefined && interactive) {
    const hint = existing?.token ? ' [keep existing]' : ' [blank if the endpoint needs none]';
    const typed = await askSecret(`RAG bearer token${hint}`);
    token = typed === '' ? existing?.token : typed;
  }
  if (token === undefined) token = existing?.token;

  return {
    project: {
      scm: { type: scmType, project: scmProject },
      spec_repo: { url: specRepo }
    },
    developer: {
      rag_endpoint: endpoint,
      mcp_server: mcpServer,
      ...(token !== undefined && token !== '' ? { token } : {}),
      poll_interval_seconds: pollInterval,
      ...(opts.specRepoUrl ? { spec_repo_url: opts.specRepoUrl } : existing?.spec_repo_url ? { spec_repo_url: existing.spec_repo_url } : {})
    }
  };
}

/**
 * The token the scaffold template carries where a version belongs.
 *
 * The scaffolded CI job pins the CLI by version, and the only version it can
 * honestly name is the one that wrote it. A literal in the template is a copy
 * of a fact the CLI owns, and it goes stale on the next release — silently,
 * because nothing in this repo fails until somebody scaffolds and their first
 * pipeline cannot resolve the pin. It had been stale at `0.1.0`, a version
 * published to no registry at all.
 */
const SCAFFOLD_VERSION_TOKEN = '__SDD_VERSION__';

/** Replace the version token throughout a freshly written scaffold. */
function stampScaffoldVersion(dest: string, version: string): void {
  for (const entry of readdirSync(dest, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, 'utf8');
    if (!text.includes(SCAFFOLD_VERSION_TOKEN)) continue;
    writeFileSync(path, text.replaceAll(SCAFFOLD_VERSION_TOKEN, version));
  }
}

function scaffoldSpecRepo(dir: string): number {
  const source = templatePath('spec-repo');
  if (!existsSync(source)) {
    console.error(
      `sdd: this build ships no spec-repo template (looked in ${source}) — ` +
        'reinstall @dependably/sdd'
    );
    return 2;
  }
  // Checked before anything is written: a scaffold pinned to `@unknown` would
  // look fine here and fail on the new repo's first pipeline, which is the
  // failure this whole substitution exists to prevent.
  const version = packageVersion();
  if (version === 'unknown') {
    console.error(
      'sdd: this build cannot read its own version, so the scaffold would pin ' +
        'a version that does not exist — reinstall @dependably/sdd'
    );
    return 2;
  }
  const dest = resolve(dir);
  if (existsSync(dest) && readdirSync(dest).length > 0) {
    console.error(`sdd: ${dest} already exists and is not empty — scaffold into a new directory`);
    return 2;
  }
  mkdirSync(dest, { recursive: true });
  cpSync(source, dest, { recursive: true });
  stampScaffoldVersion(dest, version);
  console.log(`wrote  spec-repo scaffold into ${dest} (CI pinned to sdd ${version})`);
  console.log('');
  console.log('Next:');
  console.log(`  1. edit ${join(dest, 'taxonomy.yml')} — it ships as a prompt, not a default;`);
  console.log('     ingest enforces it, so a generic vocabulary bakes itself into every spec');
  console.log(`  2. git init && git add . && git commit`);
  console.log('  3. point a source repo at it with `sdd init --spec-repo <url>`');
  return 0;
}

function removeClaudeMdBlock(repo: string, check: boolean): number {
  const path = join(repo, 'CLAUDE.md');
  if (!existsSync(path)) {
    console.log('ok     no CLAUDE.md — nothing to remove');
    return 0;
  }
  const current = readFileSync(path, 'utf8');
  let next: string;
  try {
    next = removeBlock(current);
  } catch (e) {
    if (e instanceof ClaudeMdError) {
      console.error(`FAIL   CLAUDE.md: ${e.message}`);
      console.error('       fix the markers by hand; sdd will not guess where the block ends');
      return 2;
    }
    throw e;
  }
  if (next === current) {
    console.log('ok     CLAUDE.md holds no sdd block');
    return 0;
  }
  if (check) {
    console.log('drift  CLAUDE.md sdd block present (would be removed)');
    return 1;
  }
  writeFileSync(path, next);
  console.log('wrote  CLAUDE.md sdd block removed');
  return 0;
}

export async function init(opts: InitOptions): Promise<number> {
  if (opts.scaffold !== undefined) return scaffoldSpecRepo(opts.scaffold);

  const repo = resolve(opts.repo);
  if (!existsSync(repo)) {
    console.error(`sdd: no such directory: ${repo}`);
    return 2;
  }
  if (opts.remove) return removeClaudeMdBlock(repo, opts.check);

  let config: SddConfig;
  let configChanged = false;
  let developerChanged = false;
  const path = configPath(repo);
  const exists = existsSync(path);

  // Without this, a repo still on the pre-0.2.0 filename looks not-yet-configured to
  // the branch below, and init would answer its own questions from defaults —
  // writing a second config alongside the real one and pointing the repo at an
  // endpoint nobody chose. Refuse and name the rename instead.
  if (!exists && existsSync(join(repo, LEGACY_CONFIG_FILENAME))) {
    console.error(
      `sdd: found ${LEGACY_CONFIG_FILENAME} but this version reads ${CONFIG_FILENAME} — ` +
        `run \`git mv ${LEGACY_CONFIG_FILENAME} ${CONFIG_FILENAME}\` first (the contents are unchanged)`
    );
    return 2;
  }

  // A pre-0.4.0 `rag:` block still in the committed file. Its values are right,
  // they are simply in the file that gets mirrored publicly — so this is a
  // migration, not a fault. Seeding the prompts from it is what keeps a repo
  // from being silently repointed at the localhost default during the move.
  const legacy = exists ? legacyRagBlock(readFileSync(path, 'utf8')) : undefined;
  const migrating = legacy !== undefined && Object.keys(legacy).length > 0;
  // `sdd_version:` was dropped in 0.6.0. A key nothing reads is exactly the
  // decoration its removal was about, and a reader cannot tell a dead key from
  // a live one — so init strips it. `sdd update` deliberately does not: writing
  // to this committed file is init's business, and keeping that boundary is why
  // the key could be removed at all.
  if (exists && !opts.check) {
    const before = readFileSync(path, 'utf8');
    const { text, removed } = stripObsoleteKeys(before);
    if (removed.length > 0) {
      writeFileSync(path, text);
      console.log(`wrote  ${CONFIG_FILENAME} — dropped obsolete ${removed.join(', ')}`);
    }
  } else if (exists && opts.check && stripObsoleteKeys(readFileSync(path, 'utf8')).removed.length > 0) {
    console.log(`drift  ${CONFIG_FILENAME} carries obsolete sdd_version (would be dropped)`);
  }
  // What the file already states. A migration must not re-derive these: the
  // committed values ARE the answer, and re-asking turns a mechanical rewrite
  // into an interrogation that no scripted run can survive.
  let known: SddConfig | undefined;
  if (exists) {
    try {
      known = readConfig(repo);
    } catch {
      // Half-written or unreadable: fall through and resolve from scratch, which
      // is the only thing left to do and reports its own errors.
    }
  }

  try {
    if (exists && !opts.force && !migrating) {
      // A committed file that someone may have hand-edited: read it, do not
      // rewrite it. Re-running init is a verify pass, not a reset.
      config = readConfig(repo);
      console.log(`ok     ${CONFIG_FILENAME} present (use --force to rewrite it)`);
      // The project half is settled, but this machine may never have been set
      // up for this repo — a fresh clone, or a second developer.
      if (readRepoUserConfig(config.scm.project) === undefined) {
        const resolved = await resolveConfig({ ...opts, repo });
        if (!opts.check) {
          const written = writeRepoUserConfig(config.scm.project, resolved.developer);
          console.log(`wrote  ${written} (repos.${config.scm.project})`);
        } else {
          console.log(`drift  no developer config for ${config.scm.project} (would be written)`);
        }
        developerChanged = true;
      } else {
        console.log(`ok     developer config present for ${config.scm.project}`);
      }
    } else {
      if (migrating) {
        console.log(
          `note   ${CONFIG_FILENAME} still carries a \`rag:\` block — moving it to your ` +
            'developer config, where it is not committed'
        );
      }
      const resolved = await resolveConfig({ ...opts, repo }, legacy, known);
      // Stamp the CLI that wrote this, so doctor can catch a developer running
      // a different version from the one the index and CI are pinned to.
      config = resolved.project;
      const rendered = renderConfig(config);
      configChanged = !exists || readFileSync(path, 'utf8') !== rendered;
      if (configChanged && !opts.check) writeFileSync(path, rendered);
      console.log(
        configChanged
          ? `${opts.check ? 'drift ' : 'wrote '} ${CONFIG_FILENAME}` +
              (migrating ? ' (rag: block removed — it is developer state)' : '')
          : `ok     ${CONFIG_FILENAME} already current`
      );
      if (!opts.check) {
        const written = writeRepoUserConfig(config.scm.project, resolved.developer);
        console.log(
          `wrote  ${written} (repos.${config.scm.project}` +
            (resolved.developer.token ? ', token stored 0600)' : ', no token)')
        );
      } else {
        console.log(`drift  developer config for ${config.scm.project} (would be written)`);
      }
      developerChanged = true;
    }
  } catch (e) {
    if (e instanceof InitError || e instanceof ConfigError) {
      console.error(`sdd: ${e.message}`);
      return 2;
    }
    throw e;
  }

  const ignore = ensureSddIgnored(repo, opts.check);
  console.log(
    ignore === 'present'
      ? 'ok     .sdd/ already gitignored'
      : ignore === 'added'
        ? 'wrote  .sdd/ added to .gitignore'
        : 'drift  .sdd/ is not gitignored (would be added)'
  );

  let generated;
  try {
    generated = generateAgentFiles(repo, config, { check: opts.check, claudeMd: opts.claudeMd });
  } catch (e) {
    if (e instanceof ClaudeMdError) {
      console.error(`FAIL   CLAUDE.md: ${e.message}`);
      console.error('       fix the markers by hand; sdd will not guess where the block ends');
      return 2;
    }
    throw e;
  }
  for (const line of generated.messages) console.log(line);

  const drifted = configChanged || developerChanged || ignore === 'would-add' || generated.changed;
  if (opts.check) {
    console.log(drifted ? '\nverdict: out of date — run `sdd init`' : '\nverdict: up to date');
    return drifted ? 1 : 0;
  }
  console.log('\nverdict: configured — run `sdd doctor` to prove the chain works');
  return 0;
}

/** Exposed so `sdd doctor` can report a malformed block without duplicating the
 *  marker rules. */
export function claudeMdBlockState(repo: string): 'present' | 'absent' | 'no-file' {
  const path = join(repo, 'CLAUDE.md');
  if (!existsSync(path)) return 'no-file';
  return findBlock(readFileSync(path, 'utf8')) ? 'present' : 'absent';
}
