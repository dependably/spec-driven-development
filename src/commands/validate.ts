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

import { Corpus, readCorpus } from '../spec/corpus.js';
import { SpecFormatError } from '../spec/format.js';
import { RefsReport, checkRefs } from '../spec/refs.js';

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

function reportFatal(message: string, json: boolean): void {
  if (json) console.log(JSON.stringify({ fatal: message }, null, 2));
  else console.error(`FATAL: ${message}`);
}

function readCorpusOrReport(repo: string, json: boolean): Corpus | undefined {
  try {
    return readCorpus(repo);
  } catch (e) {
    if (!(e instanceof SpecFormatError)) throw e;
    reportFatal(e.message, json);
    return undefined;
  }
}

interface Outcome {
  specs: number;
  errors: string[];
  warnings: string[];
  info: string[];
  refsReport?: RefsReport;
  source: string;
  strictFail: boolean;
  failed: boolean;
}

function jsonVerdict(outcome: Outcome): string {
  if (!outcome.failed) return 'pass';
  return outcome.errors.length > 0 ? 'fail' : 'fail-strict';
}

function printJson(outcome: Outcome): void {
  const { errors, warnings, info, refsReport } = outcome;
  console.log(
    JSON.stringify(
      {
        specs: outcome.specs,
        errors,
        warnings,
        info,
        ...(refsReport
          ? {
              refs: {
                source: outcome.source,
                specs_checked: refsReport.checked,
                source_refs_checked: refsReport.refs,
                gates_checked: refsReport.gates
              }
            }
          : {}),
        verdict: jsonVerdict(outcome)
      },
      null,
      2
    )
  );
}

// A `0 errors, N warnings` summary reads as a pass even when --strict is
// about to fail the run on those same warnings — say so explicitly,
// instead of leaving the verdict encoded only in the exit code.
function verdictLine(outcome: Outcome): string {
  const { errors, warnings, strictFail } = outcome;
  if (errors.length > 0) {
    const line = `verdict: FAIL — ${errors.length} error(s)`;
    return strictFail ? `${line}, ${warnings.length} warning(s) treated as errors` : line;
  }
  if (strictFail) return `verdict: FAIL (strict) — ${warnings.length} warning(s) treated as errors`;
  if (warnings.length > 0) {
    return `verdict: PASS — ${warnings.length} warning(s) (failures under --strict)`;
  }
  return 'verdict: PASS';
}

function printText(outcome: Outcome): void {
  const { errors, warnings, info, refsReport } = outcome;
  // Ascending severity, so the line still on screen when the run ends is the
  // one that decided the exit code.
  for (const i of info) console.log(`info  ${i}`);
  for (const w of warnings) console.log(`warn  ${w}`);
  for (const e of errors) console.error(`FAIL  ${e}`);
  console.log(
    `\n${outcome.specs} spec(s) parsed, ${errors.length} error(s), ` +
      `${warnings.length} warning(s)` +
      // Only when there are any: a clean corpus should not grow a ", 0
      // informational" that reads as a new thing to go and fix.
      (info.length > 0 ? `, ${info.length} informational` : '')
  );
  if (refsReport) {
    // Counts, not just a verdict: a --refs run that matched nothing because
    // it was pointed at the wrong tree would otherwise print the same clean
    // line as one that checked everything.
    console.log(
      `refs: ${refsReport.refs} source_refs and ${refsReport.gates} gate(s) across ` +
        `${refsReport.checked} current standing spec(s), against ${outcome.source}`
    );
  }
  console.log(verdictLine(outcome));
}

export function validate(opts: ValidateOptions): number {
  const corpus = readCorpusOrReport(opts.repo, opts.json);
  if (corpus === undefined) return 2;

  const errors = [...corpus.errors];
  const warnings = [...corpus.warnings];
  // A third tier, reported and never promoted. `--refs` adds to the first two
  // only: everything it finds is a spec claiming something about a tree that is
  // in front of it, which is a defect in that spec.
  const info = [...corpus.info];
  const source = resolve(opts.source ?? '.');
  let refsReport: RefsReport | undefined;

  if (opts.refs) {
    if (!existsSync(source)) {
      reportFatal(`--source ${source} does not exist`, opts.json);
      return 2;
    }
    refsReport = checkRefs(corpus.specs, source);
    errors.push(...refsReport.errors);
    warnings.push(...refsReport.warnings);
  }

  // A single computation shared by both the printed verdict and the exit
  // code, so the two can never disagree about whether the run failed.
  const strictFail = opts.strict && warnings.length > 0;
  const failed = errors.length > 0 || strictFail;
  const outcome: Outcome = {
    specs: corpus.specs.length,
    errors,
    warnings,
    info,
    refsReport,
    source,
    strictFail,
    failed
  };

  if (opts.json) printJson(outcome);
  else printText(outcome);

  return failed ? 1 : 0;
}
