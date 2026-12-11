/**
 * Trailing-run trimming without an end-anchored regex. `/x+$/` is quadratic on
 * input holding many runs of `x` that do not reach the end; a backwards scan is
 * linear on anything.
 */

/** `s` without its trailing run of `ch`. */
export function trimTrailing(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end--;
  return s.slice(0, end);
}

/** `s` with a trailing run of at least `min` `ch` collapsed to a single `ch`. */
export function collapseTrailing(s: string, ch: string, min = 1): string {
  const trimmed = trimTrailing(s, ch);
  return s.length - trimmed.length >= min ? trimmed + ch : s;
}
