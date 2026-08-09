/**
 * Rendering the generated agent files — the CLAUDE.md block and the per-repo
 * skills — from the installed CLI.
 *
 * `sdd init` and `sdd update` share this path deliberately: two renderers would
 * drift, and the whole reason the skills stopped being a versioned plugin cache
 * is that a stale copy reported itself healthy. Generated files are always a
 * function of (installed version, this repo's config), so re-running is a no-op
 * and an upgrade is a visible diff.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyBlock, findBlock, renderBlock } from './claudemd.js';
import { SddConfig } from './config.js';
import { packageRoot, packageVersion, templatePath } from './paths.js';

export interface GenerateOptions {
  /** Report what would change and write nothing. */
  check: boolean;
  /** Skip CLAUDE.md entirely (`--no-claude-md`). */
  claudeMd: boolean;
}

export interface GenerateResult {
  messages: string[];
  /** True when anything was written, or would be written under `--check`. */
  changed: boolean;
}

const CLAUDE_MD = 'CLAUDE.md';

/** Write only on a real difference, so "unchanged" is evidence and not a claim. */
function writeIfDifferent(path: string, content: string, check: boolean): boolean {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (current === content) return false;
  if (!check) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }
  return true;
}

/**
 * Skills ship as templates and land in `.claude/skills/<name>/SKILL.md`.
 * Project-local rather than user-scope: each repo then holds the skills matching
 * the CLI version it was initialised with, which turns the staleness problem
 * into a property instead of a silent failure.
 */
function renderSkills(repo: string, opts: GenerateOptions, out: string[]): boolean {
  const dir = templatePath('skills');
  if (!existsSync(dir)) {
    // Not a failure: a build without skill templates still configures a repo.
    out.push(`skip   skills — this build ships no templates/skills`);
    return false;
  }
  const version = packageVersion();
  let changed = false;
  let rendered = 0;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    let name: string;
    let source: string;
    if (statSync(full).isDirectory() && existsSync(join(full, 'SKILL.md'))) {
      name = entry;
      source = join(full, 'SKILL.md');
    } else if (entry.endsWith('.md')) {
      name = entry.slice(0, -3);
      source = full;
    } else {
      continue;
    }
    // `{{SDD_ROOT}}` resolves to the installed package root, so a rendered skill
    // points at real files on disk. `${CLAUDE_PLUGIN_ROOT}` is the plugin-era
    // spelling of the same idea, kept so a template carried over from the old
    // layout still resolves rather than shipping a dangling path. Resolving
    // these at render time is what retired install.sh's perl rewrite.
    const body = readFileSync(source, 'utf8')
      .split('{{SDD_ROOT}}')
      .join(packageRoot())
      .split('${CLAUDE_PLUGIN_ROOT}')
      .join(packageRoot())
      .split('${SDD_VERSION}')
      .join(version);
    if (writeIfDifferent(join(repo, '.claude', 'skills', name, 'SKILL.md'), body, opts.check)) {
      changed = true;
    }
    rendered++;
  }
  out.push(
    changed
      ? `${opts.check ? 'drift ' : 'wrote '} ${rendered} skill(s) under .claude/skills/`
      : `ok     ${rendered} skill(s) under .claude/skills/ already current`
  );
  return changed;
}

export function generateAgentFiles(
  repo: string,
  config: SddConfig,
  opts: GenerateOptions
): GenerateResult {
  const messages: string[] = [];
  let changed = false;

  if (opts.claudeMd) {
    const path = join(repo, CLAUDE_MD);
    const block = renderBlock(config, packageVersion());
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
    // findBlock throws on malformed markers; the caller reports that rather than
    // rewriting a file whose boundaries it cannot establish.
    const span = findBlock(existing);
    if (span && existing.slice(span.start, span.end) === block) {
      messages.push(`ok     ${CLAUDE_MD} block already current`);
    } else {
      const next = applyBlock(existing, block);
      if (!opts.check) writeFileSync(path, next);
      changed = true;
      const how = span ? 'replaced in place' : existing === '' ? 'file created' : 'appended';
      messages.push(`${opts.check ? 'drift ' : 'wrote '} ${CLAUDE_MD} sdd block (${how})`);
    }
  } else {
    messages.push(`skip   ${CLAUDE_MD} (--no-claude-md)`);
  }

  if (renderSkills(repo, opts, messages)) changed = true;

  return { messages, changed };
}
