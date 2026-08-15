/**
 * Marker-delimited machine-owned blocks inside human-owned files.
 *
 * Extracted from `claudemd.ts`, which had solved this problem once already for
 * the CLAUDE.md block and then needed it a second time for the `## Relationships`
 * projection in spec files. The rules are the same in both places and exist
 * because the alternative is a tool that eats hand-written text:
 *
 * - only the span between the markers is ever read or rewritten;
 * - a marker sharing its line with other text is not a delimiter — a marker
 *   quoted inside a sentence or a code fence must not open a block;
 * - malformed markers *refuse* rather than guess. A half-marker means a hand
 *   edit or a bad merge, and any repair we invented would silently destroy
 *   someone's text.
 *
 * `label` only names the block in error messages. `claudemd.ts` passes `sdd` so
 * its long-standing message text is preserved verbatim.
 */

/** Markers that cannot be interpreted — reported, never repaired. */
export class MarkerError extends Error {}

export interface BlockSpan {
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

/** True when nothing but whitespace shares the marker's line. */
function aloneOnItsLine(text: string, at: number, marker: string): boolean {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const nl = text.indexOf('\n', at);
  const lineEnd = nl === -1 ? text.length : nl;
  return text.slice(lineStart, lineEnd).trim() === marker;
}

/**
 * Locate the block, or throw if the markers are malformed. Returns null when
 * the text simply has no block yet.
 */
export function findMarkedBlock(
  text: string,
  begin: string,
  end: string,
  label = 'sdd'
): BlockSpan | null {
  const begins = indexesOf(text, begin);
  const ends = indexesOf(text, end);

  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length === 0) {
    throw new MarkerError(`found \`${end}\` with no \`${begin}\` before it`);
  }
  if (ends.length === 0) {
    throw new MarkerError(`\`${begin}\` is never closed by \`${end}\``);
  }
  if (begins.length > 1 || ends.length > 1) {
    throw new MarkerError(
      `expected one ${label} block, found ${begins.length} \`${begin}\` and ` +
        `${ends.length} \`${end}\` markers (nested or duplicated)`
    );
  }
  const start = begins[0];
  const endMarker = ends[0];
  if (endMarker < start) {
    throw new MarkerError(`\`${end}\` appears before \`${begin}\``);
  }
  if (!aloneOnItsLine(text, start, begin) || !aloneOnItsLine(text, endMarker, end)) {
    throw new MarkerError(
      `an ${label} marker shares its line with other text — a marker must be alone on its line`
    );
  }

  const afterMarker = endMarker + end.length;
  const nl = text.indexOf('\n', afterMarker);
  return { start, end: nl === -1 ? text.length : nl + 1 };
}
