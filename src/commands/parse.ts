/**
 * `sdd parse --json` — emit the whole parsed corpus.
 *
 * This is the seam that lets the Python ingest job stop parsing markdown. It
 * matters more than sharing validation alone: chunk boundaries decide what gets
 * embedded, and `sdd validate` warns authors about exactly those boundaries. A
 * second implementation would let the warning describe one boundary while the
 * index used another — a lie that would be very hard to notice.
 */

import { readCorpus } from '../spec/corpus.js';
import { SpecFormatError } from '../spec/format.js';

export function parse(repo: string): number {
  let corpus;
  try {
    corpus = readCorpus(repo);
  } catch (e) {
    if (e instanceof SpecFormatError) {
      console.log(JSON.stringify({ fatal: e.message }));
      return 2;
    }
    throw e;
  }
  console.log(JSON.stringify(corpus, null, 2));
  // A corpus with parse errors must not be indexed; the caller checks the code.
  return corpus.errors.length > 0 ? 1 : 0;
}
