/**
 * `sdd validate` — check a spec repo without needing the RAG stores.
 *
 * The ingest job hard-fails its whole run on one bad spec. That is right for an
 * index — a partially-ingested corpus reporting success is worse than none —
 * but useless as author feedback: you find out in the nightly re-index, long
 * after the MR merged. This reports every failure at once, in the MR that
 * introduced them.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { readCorpus } from '../spec/corpus.js';
import { SpecFormatError } from '../spec/format.js';
import { checkRefs } from '../spec/refs.js';

export interface ValidateOptions {
  repo: string;
  json: boolean;
  /** Treat warnings as failures — what CI uses. */
  strict: boolean;
  /**
   * Also check every `source_refs` path and `enforced_by` name against a real
   * source tree. Off by default because it needs a checkout the spec repo's own
   * CI does not have — this is the gate the SOURCE repo's pipeline runs.
   */
  refs: boolean;
  /** The source tree to check against; defaults to the working directory. */
  source?: string;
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

  const errors = [...corpus.errors];
  const warnings = [...corpus.warnings];
  let refsReport;

  if (opts.refs) {
    const source = resolve(opts.source ?? '.');
    if (!existsSync(source)) {
      const message = `--source ${source} does not exist`;
      if (opts.json) console.log(JSON.stringify({ fatal: message }, null, 2));
      else console.error(`FATAL: ${message}`);
      return 2;
    }
    refsReport = checkRefs(corpus.specs, source);
    errors.push(...refsReport.errors);
    warnings.push(...refsReport.warnings);
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          specs: corpus.specs.length,
          errors,
          warnings,
          ...(refsReport
            ? {
                refs: {
                  source: resolve(opts.source ?? '.'),
                  specs_checked: refsReport.checked,
                  source_refs_checked: refsReport.refs,
                  gates_checked: refsReport.gates
                }
              }
            : {})
        },
        null,
        2
      )
    );
  } else {
    for (const w of warnings) console.log(`warn  ${w}`);
    for (const e of errors) console.error(`FAIL  ${e}`);
    console.log(
      `\n${corpus.specs.length} spec(s) parsed, ${errors.length} error(s), ` +
        `${warnings.length} warning(s)`
    );
    if (refsReport) {
      // Counts, not just a verdict: a --refs run that matched nothing because
      // it was pointed at the wrong tree would otherwise print the same clean
      // line as one that checked everything.
      console.log(
        `refs: ${refsReport.refs} source_refs and ${refsReport.gates} gate(s) across ` +
          `${refsReport.checked} current standing spec(s), against ${resolve(opts.source ?? '.')}`
      );
    }
  }

  if (errors.length > 0) return 1;
  if (opts.strict && warnings.length > 0) return 1;
  return 0;
}
