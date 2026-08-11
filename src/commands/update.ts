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
 * It never touches `.sddconfig` — that file is the user's answers, not our
 * output. It briefly did, between 0.2.0 and 0.6.0, to keep an `sdd_version:`
 * stamp current; that key is gone, and with it the only reason this command
 * had to write to a committed file.
 */

import { resolve } from 'node:path';

import { ClaudeMdError } from '../claudemd.js';
import { ConfigError, readConfig } from '../config.js';
import { generateAgentFiles } from '../generate.js';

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

  const changed = result.changed;

  if (opts.check) {
    console.log(changed ? '\nverdict: out of date — run `sdd update`' : '\nverdict: up to date');
    return changed ? 1 : 0;
  }
  console.log(changed ? '\nverdict: regenerated' : '\nverdict: already current');
  return 0;
}
