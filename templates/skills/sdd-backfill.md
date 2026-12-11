---
name: sdd-backfill
description: Reconstruct specs retroactively from GitLab history — commits, MR descriptions, review discussions, and closed issues — for work that predates the methodology. Use to seed a new spec repo with historical context, or to fill gaps in an existing corpus ("backfill specs", "why does this subsystem have no spec", "reconstruct the history"). Produces evidence-bound drafts for human review; never publishes as authoritative.
---

# sdd-backfill

You reconstruct design intent that was never written down, from the record of
what was actually done. Every other skill writes specs going forward; you are
the only one that writes about the past.

**The failure mode you exist to avoid is inventing rationale.** A commit says
what changed. An MR description sometimes says what was intended. Neither
usually says what was *rejected*, and "why not the obvious alternative" is the
most valuable line in any ADR. When the record does not contain the reasoning,
the honest output is a spec that says so — not a plausible reconstruction. A
corpus that confidently states decisions nobody made is worse than an empty one,
because retrieval will serve those inventions to every future work item with the
same confidence as the real thing.

So: **every claim traces to a quoted artefact, and everything you produce is a
draft for a human to accept.**

## Setup

1. Read `.sddconfig` at the repo root (project facts) and your own settings in
   `~/.config/sdd/config` under `repos.<scm.project>`. Stop with a clear
   message if either is missing — run `sdd init`.
2. Confirm SCM access for the `scm.type` in the config (its MCP, else `glab` /
   `gh`). Local `git log` is cheaper for
   commits and works offline — use it for commit data and reserve the API for
   MR descriptions, review discussions, and issues, which only the SCM has.
3. Read the spec repo's `taxonomy.yml` and `CONVENTIONS.md`. Backfilled specs
   conform to the same format as authored ones; there is no second schema.
4. Query the RAG endpoint before writing anything (mode 2). Backfilling a
   decision the corpus already covers produces a duplicate that competes with
   the real spec in retrieval.

## Mode 1 — survey (default; writes nothing)

Never backfill blind. Start by finding out what is worth reconstructing.

1. **Gather the shape of the history.** Pull every merged MR's metadata in one
   paginated sweep — title, merge date, **description length**, note count —
   plus closed issues. This is cheap even at ~1,000 MRs and description length
   is the single best yield predictor. Check note *authorship* before weighting
   discussion volume: in bot-reviewed repos the note count is advisory-bot
   output, not argument, and the rationale lives in descriptions instead.
2. **Cluster by decision, not by commit.** A repo with thousands of commits does
   not have thousands of decisions. Group into candidates by: MRs touching the
   same subsystem, an issue and every MR that closed it, a revert or rewrite of
   an earlier approach, or a sustained series against one component.
   Two blind spots that title-driven clustering is known to produce:
   - **Decisions hide in `fix`/`chore` MRs.** Posture changes, incident
     write-ups that changed a rule, and "X instead of Y" records routinely land
     under fix-typed titles (a repo's single clearest fail-closed-posture
     record can be a `fix(security)` MR). Rank the whole MR list by
     description length regardless of commit type; the survey is not done
     until every description above a size threshold (~2,500 chars is a good
     default) has an explicit per-MR disposition, and the sub-threshold rest
     has had a title review plus a decision-keyword scan ("instead of",
     "never", "posture", "replace", "policy"…).
   - **Never grade an era from `--oneline`.** Subjects and bodies are
     different records: a direct-to-main era whose subjects look bare can have
     rich bodies on ~98% of commits (root causes, motivations, verified
     numbers). Sample full messages (`git log --format='%B'`) — and count how
     many bodies are substantive — before issuing any `insufficient` verdict.
     A wrong `insufficient` written into a survey report gets repeated as fact
     until someone re-probes it.
   For a corpus too large to read inline, fan the reading out to subagents:
   split the artefact set, and require from each reader a per-item disposition
   (`AMEND <spec>` / `NEW <id>` / `SKIP <reason>`) with **verbatim quotes
   only** — every input id accounted for exactly once, no paraphrase standing
   in for a quote. Then spot-verify a sample of the extracted quotes against
   the raw artefacts before building on them; extraction is trustworthy but
   must be shown to be, per batch.
3. **Score each candidate on evidence density**, because that is what determines
   whether a truthful spec is even possible:

   | Signal | Weight |
   |---|---|
   | MR description with stated intent or alternatives | strong |
   | Review discussion where an approach was argued or changed | **strongest** — when it is human argument, not bot notes |
   | An issue with acceptance criteria | strong |
   | A revert, or a commit replacing an earlier approach | strong (a decision by definition) |
   | Conventional-commit body explaining *why* | moderate |
   | Code comments citing a rationale | moderate |
   | One-line commit subject | weak — never build an ADR on this alone |

4. **Report a ranked candidate list.** For each: proposed id and kind, the
   subsystem, the evidence found, and an explicit **reconstructability** verdict
   — `rationale recorded` / `outcome only` / `insufficient`. Say plainly which
   candidates cannot support an honest spec. That list is a finding, not a
   failure: it tells the team where the history is genuinely lost.

Stop here and let the user choose. Do not proceed to mode 2 unprompted.

## Mode 2 — reconstruct (writes drafts)

For each chosen candidate:

1. **Check the corpus first.** `search_specs` on the candidate's subject, plus a
   graph walk of anything close. If an existing spec covers it, propose amending
   that spec instead of writing a new one, and say so.

   Amending splits by the target's provenance:
   - A **reconstructed draft** is yours to edit directly — extend its body and
     `evidence:` in the same wave.
   - An **authored, active** spec must never absorb reconstruction-sourced
     text unreviewed: the file keeps its `authored` label, so an auto-merged
     edit silently launders machine reconstruction into the binding record.
     Append one clearly-scoped, **content-bearing** section (e.g.
     `## Decision history` — never a process-named heading) with citations
     inline (authored specs cannot carry `evidence:` frontmatter), ship those
     edits in their **own MR, left open for human review**, and say in the MR
     how to reject any section wholesale.
2. **Collect the evidence** into a working set: commit shas and subjects, MR ids
   with descriptions and review threads, issue ids with their stated criteria.
   Quote, don't summarise, while you work — you need the exact words to tell
   recorded reasoning from your own inference.
3. **Pick the kind by what the evidence supports**, not by what would be nicest:
   - `adr` — only when the evidence shows a **choice between alternatives**. A
     review thread rejecting an approach, a revert, a description arguing for
     one option. No recorded alternative means it is not an ADR.
   - `architecture` — the evidence describes structure and invariants that are
     still true. Verify each invariant against current code before asserting it.
   - `design` — a feature built to a described plan.
   - `work-item` — one issue with real acceptance criteria and the MR that
     closed it. Use `SPEC-<iid>`; the issue number already exists. Backfilled
     work-items exist for the **graph**, not for retrieval: `implements` /
     `amends` edges run work-item → standing spec, and without a work-item
     tier `traverse()` cannot answer "which ticket built this" — `evidence:`
     frontmatter on standing specs is not walkable. So backfill work-items
     only for the closed epic-scale issues that anchor standing specs (never
     one per ticket), keep the body deliberately thin (the issue's objective
     and acceptance criteria quoted, a design section that *points at* the
     standing spec rather than re-telling it), and let the edges be the
     payload. Skip open epics: their children get authored work-item specs
     through the forward-looking skills when they close.
4. **Draft to the required H2s** for that kind (`CONVENTIONS.md` §4), with:

   ```yaml
   provenance: reconstructed     # never omit this on a backfilled spec
   status: draft                 # a human promotes it; you never write active
   decided: <merge date of the earliest strong evidence>
   evidence:
     - commit:a1b2c3d
     - mr:!214
     - issue:#88
   ```

5. **Quote with forensic fidelity.** Inside quotation marks, every word is the
   source's: never change inflection ("follow" → "following"), never insert a
   word the source lacks (even a defensible one), mark elision with `…` and
   adaptation with brackets ("state[s]"). An adversarial review of a real
   backfill wave found exactly two defects — both words silently edited inside
   verbatim-attributed quotes. If the source's wording doesn't fit your
   sentence, move the quote boundary, not the words.

6. **Separate what is recorded from what you inferred.** Inside the body, state
   recorded facts plainly and mark inference explicitly:

   > **Inferred.** No MR description or review thread states why Redis was
   > chosen over an in-process cache. The commit series shows the change landed
   > alongside HA replica work, which suggests cross-replica sharing was the
   > driver — but that reasoning appears nowhere in the record.

   A reader must be able to tell, sentence by sentence, which is which.

7. **Close with `## Unrecorded`** — what a spec written at the time would have
   contained and this one cannot: rejected alternatives, constraints, who
   decided. Naming the hole is the point. An empty `## Unrecorded` on a
   reconstructed spec is itself suspicious; it usually means inference got
   written as fact. One hole recurs across projects and deserves naming
   whenever you hit it: decision registers from working sessions ("the 7
   resolved design decisions", "D278-1", "R5") that MRs cite but that were
   never attached to the SCM — the outcomes are visible, the deliberation is
   lost, and the issue's notes being all system-generated is how you confirm
   it.

   Cite a spec that was never written with the id in backticks — `` `SPEC-88` ``
   — not bare. A bare id asserts the spec exists, and `sdd validate` reports one
   that does not as an error; backticks name the identifier without claiming it
   resolves. That is exactly the case this section is for.

8. **Set `source_refs`** to the files the change actually touched that still
   exist, filtered to the ones that would make the spec wrong if they changed.
   Drop paths that no longer resolve, and say which you dropped.

9. **Verify, then open one MR per coherent group.** Before the MR: re-check
   every present-tense claim against today's source (an MR-era truth may have
   been renamed, retired, or superseded since — a tool the origin MR built can
   be removed later, and the spec must not read its origin story as current
   state), and run an adversarial verification pass over the diff (quote
   fidelity against raw artefacts, current-state truth, no contradiction with
   surrounding text). Then run `sdd validate . --strict` on the spec-repo
   working clone and resolve every error and warning the MR introduces —
   oversized sections, prose mentions with no declared edge, stale
   `## Relationships` blocks — before opening it. CI runs the same command on
   the MR; catching it here keeps review about content rather than format. The
   MR description lists every draft, its evidence, and its reconstructability
   verdict — and corrects any wrong verdict a previous wave's MR put on the
   record, by name. A human accepts, edits, or rejects each one.

## Mode 3 — coverage gaps

Finds subsystems the corpus says nothing about, which is a different question
from "what happened in history".

1. Union the `source_refs` of every spec in the corpus.
2. Diff against the source tree's real top-level components.
3. Report uncovered subsystems ranked by change frequency (`git log` commit
   counts per path) — the busiest uncovered code is the most expensive silence.
4. For each gap, run the mode-1 survey scoped to that path so the report says
   whether the history can support a spec or whether someone has to write one
   from scratch.

## Don'ts

- **Don't state rationale the record doesn't contain.** No plausible-sounding
  "this was chosen because…" unless something says so. This is the whole job.
- **Don't write `status: active` or omit `provenance: reconstructed`.** A
  reconstruction is a proposal about history until a human confirms it, and
  every consumer downstream needs to be able to tell the difference.
- **Don't write one spec per commit or per MR.** Decisions cluster; commits
  don't.
- **Don't backfill what the corpus already covers** — check retrieval first, and
  propose an amendment instead.
- **Don't fabricate `decided:`.** Use the merge date of the earliest strong
  evidence, and if the evidence is a range, say so in the body.
- **Don't assert an invariant you haven't checked against current code.** History
  says what was true then; the spec claims what is true now.
- **Don't touch the source repo**, and don't modify GitLab state — you read
  issues and MRs, you don't comment on or reopen them.
- **Don't treat a quiet history as a clean one.** A subsystem with no
  recoverable rationale is a finding to report, not a gap to fill with prose.
- **Don't narrate process in spec bodies.** No "added by the backfill pass",
  no wave numbers, no "review before treating as binding" preambles, no
  process-named headings ("SCM record"). Provenance lives in frontmatter and
  the MR description; the body carries content under content-bearing headings.
  The same rule many source repos apply to code comments applies here: the
  spec describes the architecture, not the session that wrote it down.
- **Don't grade reconstructability from commit subjects.** `--oneline` is a
  sampling bias, not a survey; read bodies before writing `insufficient`.
- **Don't close a survey on title clustering.** Every substantial description
  gets read and given a disposition, whatever its conventional-commit type.
