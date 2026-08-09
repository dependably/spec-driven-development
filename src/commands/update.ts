/**
 * `sdd update` — regenerate the files this CLI owns after it has been upgraded.
 *
 * The generated skills and the CLAUDE.md block are functions of (installed
 * version, this repo's config), and nothing else re-derives them: without this
 * command an upgraded CLI leaves every repo holding the previous version's
 * instructions while reporting itself current. That is precisely the stale-cache
 * failure that moved this project off a versioned plugin, so the command has to
 * exist even while it is a thin wrapper over init's render path.
 *
 * The one key it does write into the config is `sdd_version:`. That file is
 * otherwise the user's answers rather than our output, but the version is *our*
 * fact about it — and `sdd doctor` names this command as the way to record it,
 * so a version-blind `update` made its own advice impossible to follow. The
 * write is surgical: only that key changes, so the hand-written comments around
 * it survive.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ClaudeMdError } from '../claudemd.js';
import {
  CONFIG_FILENAME,
  ConfigError,
  configPath,
  readConfig,
  stampVersionText
} from '../config.js';
import { generateAgentFiles } from '../generate.js';
import { packageVersion } from '../paths.js';

export interface UpdateOptions {
  repo: string;
  /** Report drift and write nothing — what a CI job runs. */
  check: boolean;
  claudeMd: boolean;
}

export function update(opts: UpdateOptions): number {
  const repo = resolve(opts.repo);
  let config;
  try {
    config = readConfig(repo);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`sdd: ${e.message}`);
      return 2;
    }
    throw e;
  }

  let result;
  try {
    result = generateAgentFiles(repo, config, { check: opts.check, claudeMd: opts.claudeMd });
  } catch (e) {
    if (e instanceof ClaudeMdError) {
      console.error(`FAIL   CLAUDE.md: ${e.message}`);
      console.error('       fix the markers by hand; sdd will not guess where the block ends');
      return 2;
    }
    throw e;
  }
  for (const line of result.messages) console.log(line);

  // The version stamp is its own step, reported separately: "skills regenerated"
  // and "this repo is now configured against 0.2.0" are different facts, and
  // doctor reports them as different checks.
  const running = packageVersion();
  let versionChanged = false;
  if (config.sdd_version !== running) {
    const path = configPath(repo);
    const current = readFileSync(path, 'utf8');
    const next = stampVersionText(current, running);
    if (next !== current) {
      if (!opts.check) writeFileSync(path, next);
      versionChanged = true;
    }
  }
  console.log(
    versionChanged
      ? `${opts.check ? 'drift ' : 'wrote '} ${CONFIG_FILENAME} sdd_version: ${running}` +
          (config.sdd_version ? ` (was ${config.sdd_version})` : ' (was unrecorded)')
      : `ok     ${CONFIG_FILENAME} already records ${running}`
  );
  const changed = result.changed || versionChanged;

  if (opts.check) {
    console.log(changed ? '\nverdict: out of date — run `sdd update`' : '\nverdict: up to date');
    return changed ? 1 : 0;
  }
  console.log(changed ? '\nverdict: regenerated' : '\nverdict: already current');
  return 0;
}
