/**
 * `sdd validate` — check a spec repo without needing the RAG stores.
 *
 * The ingest job hard-fails its whole run on one bad spec. That is right for an
 * index — a partially-ingested corpus reporting success is worse than none —
 * but useless as author feedback: you find out in the nightly re-index, long
 * after the MR merged. This reports every failure at once, in the MR that
 * introduced them.
 */

import { readCorpus } from '../spec/corpus.js';
import { SpecFormatError } from '../spec/format.js';

export interface ValidateOptions {
  repo: string;
  json: boolean;
  /** Treat warnings as failures — what CI uses. */
  strict: boolean;
}

export function validate(opts: ValidateOptions): number {
  let corpus;
  try {
    corpus = readCorpus(opts.repo);
  } catch (e) {
    if (e instanceof SpecFormatError) {
      if (opts.json) console.log(JSON.stringify({ fatal: e.message }, null, 2));
      else console.error(`FATAL: ${e.message}`);
      return 2;
    }
    throw e;
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          specs: corpus.specs.length,
          errors: corpus.errors,
          warnings: corpus.warnings
        },
        null,
        2
      )
    );
  } else {
    for (const w of corpus.warnings) console.log(`warn  ${w}`);
    for (const e of corpus.errors) console.error(`FAIL  ${e}`);
    console.log(
      `\n${corpus.specs.length} spec(s) parsed, ${corpus.errors.length} error(s), ` +
        `${corpus.warnings.length} warning(s)`
    );
  }

  if (corpus.errors.length > 0) return 1;
  if (opts.strict && corpus.warnings.length > 0) return 1;
  return 0;
}
