/**
 * The marker-delimited block `sdd init` maintains inside a repo's CLAUDE.md.
 *
 * CLAUDE.md belongs to the user; we are a guest in it. Every rule here exists
 * because the alternative is a tool that eats hand-written instructions:
 *
 * - we read and rewrite only the span between the markers, never the rest, and
 *   never reformat or reorder anything outside them;
 * - the render is deterministic, so a second `sdd init` produces byte-identical
 *   output and never shows up as a diff;
 * - removal restores the separator as well as the block, so adopting and then
 *   dropping SDD leaves the file exactly as it was;
 * - malformed markers refuse rather than guess. A half-marker means someone
 *   edited by hand or a merge went wrong, and any repair we invented would be
 *   silently destroying their text.
 *
 * The one normalisation we cannot avoid: a file that does not end in a newline
 * gains one, because the block has to start at the beginning of a line. That
 * shows up only on files that were already non-POSIX.
 */

import { SddConfig } from './config.js';

export const BEGIN_MARKER = '<!-- sdd:begin -->';
export const END_MARKER = '<!-- sdd:end -->';

/** Markers that cannot be interpreted — reported, never repaired. */
export class ClaudeMdError extends Error {}

interface BlockSpan {
  /** Index of the first character of the begin marker. */
  start: number;
  /** Index just past the end marker's line (including its newline, if any). */
  end: number;
}

function indexesOf(text: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
    out.push(i);
  }
  return out;
}

/** True when nothing but whitespace shares the marker's line. A marker quoted
 *  inside a sentence or a code fence is not a delimiter and must not be treated
 *  as one. */
function aloneOnItsLine(text: string, at: number, marker: string): boolean {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const nl = text.indexOf('\n', at);
  const lineEnd = nl === -1 ? text.length : nl;
  return text.slice(lineStart, lineEnd).trim() === marker;
}

/**
 * Locate the block, or throw if the markers are malformed. Returns null when
 * the file simply has no block yet.
 */
export function findBlock(text: string): BlockSpan | null {
  const begins = indexesOf(text, BEGIN_MARKER);
  const ends = indexesOf(text, END_MARKER);

  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length === 0) {
    throw new ClaudeMdError(`found \`${END_MARKER}\` with no \`${BEGIN_MARKER}\` before it`);
  }
  if (ends.length === 0) {
    throw new ClaudeMdError(`\`${BEGIN_MARKER}\` is never closed by \`${END_MARKER}\``);
  }
  if (begins.length > 1 || ends.length > 1) {
    throw new ClaudeMdError(
      `expected one sdd block, found ${begins.length} \`${BEGIN_MARKER}\` and ` +
        `${ends.length} \`${END_MARKER}\` markers (nested or duplicated)`
    );
  }
  const start = begins[0];
  const endMarker = ends[0];
  if (endMarker < start) {
    throw new ClaudeMdError(`\`${END_MARKER}\` appears before \`${BEGIN_MARKER}\``);
  }
  if (!aloneOnItsLine(text, start, BEGIN_MARKER) || !aloneOnItsLine(text, endMarker, END_MARKER)) {
    throw new ClaudeMdError(
      'an sdd marker shares its line with other text — a marker must be alone on its line'
    );
  }

  const afterMarker = endMarker + END_MARKER.length;
  const nl = text.indexOf('\n', afterMarker);
  return { start, end: nl === -1 ? text.length : nl + 1 };
}

/**
 * The block's content is a function of the config alone — deliberately not of
 * the CLI version.
 *
 * This file is committed, and in some repos mirrored publicly. Naming the
 * package and version here meant every release rewrote it, so a routine `sdd
 * update` produced a CLAUDE.md diff to review and commit in a repo that gets
 * hundreds of merge requests — churn carrying no information, plus an internal
 * package name in a public mirror.
 *
 * The version still has to live in a generated artefact, or `sdd doctor` cannot
 * tell that an upgrade has happened (that is why `sdd_version:` could be dropped
 * from the config in 0.6.0). It lives in the rendered skills instead: those are
 * gitignored in the repos that use this, so stamping them costs nothing to
 * review. Do not put it back here.
 */
export function renderBlock(config: SddConfig): string {
  return (
    [
      BEGIN_MARKER,
      '## Spec-driven development',
      '',
      'Design intent for this repo is committed and indexed in a separate spec',
      `repo: ${config.spec_repo.url}`,
      '',
      '`.sddconfig` at the repo root carries the project half of the setup — the',
      'forge and the spec repo. The half that differs per developer — which RAG',
      'endpoint you query, the MCP server registered against it, and your token —',
      'is in `~/.config/sdd/config` and is never committed. Run `sdd doctor` if',
      'retrieval looks wrong before assuming the specs are.',
      '',
      'The `sdd-*` skills that implement the rules below live in `.claude/skills/`',
      'and are **generated, not committed** — so a fresh clone has none of them.',
      'Install the CLI (`npm i -g @dependably/sdd`) and run `sdd init` to render',
      'them, and `sdd update` after upgrading it. This block is the only part of',
      'the setup that is committed, which is why the instruction lives here.',
      '',
      'Two rules change how work happens here:',
      '',
      '1. **Run a spec review before opening an MR.** Search the spec index for the',
      '   components the change touches and reconcile the change against what the',
      '   specs already claim — in the MR that makes the change, not afterwards.',
      "2. **A change touching a standing spec's `source_refs` either amends that spec",
      '   or records why not.** Code drifting away from a spec that still claims to',
      '   describe it is the exact failure this setup exists to prevent, and it is',
      '   invisible unless the amendment is part of the same change.',
      '',
      '<!-- managed by `sdd init` — edits between these markers are overwritten by `sdd update` -->',
      END_MARKER,
      ''
    ].join('\n')
  );
}

/**
 * Insert or replace the block. Appending puts one blank line between the
 * existing text and the block; nothing else about the existing text changes.
 */
export function applyBlock(text: string, block: string): string {
  const span = findBlock(text);
  if (span) return text.slice(0, span.start) + block + text.slice(span.end);
  if (text === '') return block;
  return text + (text.endsWith('\n') ? '\n' : '\n\n') + block;
}

/** Strip the block and the blank-line separator `applyBlock` put in front of it. */
export function removeBlock(text: string): string {
  const span = findBlock(text);
  if (!span) return text;
  let before = text.slice(0, span.start);
  const after = text.slice(span.end);
  if (before.endsWith('\n\n')) before = before.slice(0, -1);
  return before + after;
}

/** Whether the file already holds exactly this block — the `--check` question. */
export function blockIsCurrent(text: string, block: string): boolean {
  const span = findBlock(text);
  return span !== null && text.slice(span.start, span.end) === block;
}
