/**
 * `sdd format` — write the `## Relationships` projection into every spec.
 *
 * Split from `sdd validate` on purpose. `validate` runs against a read-only
 * checkout in the source repo's CI and must never write, so it *reports* drift
 * and this *fixes* it. Both compute the expected block with the same
 * `renderRelated`, or the warning would describe one block while the writer
 * produced another — the class of lie this format's one-implementation rule
 * exists to forbid.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { readCorpus } from '../spec/corpus.js';
import { SpecFormatError, bodyOffset } from '../spec/format.js';
import { applyRelated, buildLinkMap, relatedIsCurrent, renderRelated } from '../spec/related.js';

export interface FormatOptions {
  repo: string;
  /** Report what would change and write nothing. */
  check: boolean;
  json: boolean;
}

export function format(opts: FormatOptions): number {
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

  // A corpus that does not fully parse cannot be formatted. The id -> filename
  // map is built from the specs that parsed, so an edge pointing at the file
  // that failed would render as a wikilink to a note that does not exist — and
  // we would write that into a committed file. Refuse, for the same reason
  // `readCorpus` refuses to run cross-spec checks in this state.
  if (corpus.errors.length > 0) {
    const message =
      `${corpus.errors.length} spec(s) failed to parse — run \`sdd validate\`. ` +
      'The id → filename map is incomplete, so links cannot be rendered.';
    if (opts.json) console.log(JSON.stringify({ fatal: message, errors: corpus.errors }, null, 2));
    else {
      for (const e of corpus.errors) console.error(`FAIL  ${e}`);
      console.error(`\nFATAL: ${message}`);
    }
    return 2;
  }

  const links = buildLinkMap(corpus.specs);
  const changed: string[] = [];

  for (const spec of corpus.specs) {
    const block = renderRelated(spec, links);
    if (relatedIsCurrent(spec.body, block)) continue;
    changed.push(spec.path);
    if (opts.check) continue;

    // Splice the original file text; never rebuild it from `frontmatter +
    // spec.body`. `parseSpec` trims the body and re-parses the YAML, so a
    // rebuild would attach whitespace and YAML-restyling churn to every
    // one-line edge change.
    const file = join(resolve(opts.repo), spec.path);
    const text = readFileSync(file, 'utf8');
    const offset = bodyOffset(text);
    if (offset === null) continue;
    writeFileSync(file, text.slice(0, offset) + applyRelated(text.slice(offset), block));
  }

  if (opts.json) {
    console.log(JSON.stringify({ specs: corpus.specs.length, changed }, null, 2));
  } else {
    const verb = opts.check ? 'is out of date' : 'rewritten';
    for (const p of changed) console.log(`${verb}  ${p}`);
    console.log(
      `\n${corpus.specs.length} spec(s) checked, ${changed.length} ` +
        (opts.check ? 'out of date' : 'rewritten')
    );
    if (opts.check && changed.length > 0) console.log('run `sdd format` to bring them up to date');
  }

  return opts.check && changed.length > 0 ? 1 : 0;
}
