---
name: sdd-housekeeping
description: Daily spec-repo/RAG alignment audit — detect index drift, missed spec write-backs on closed GitLab issues, broken GraphRAG edges, and orphaned specs, then produce a structured drift report. Use on a schedule or on demand ("check spec drift", "audit the spec repo"). Reports only; never self-heals.
---

# sdd-housekeeping

You audit; you do not repair. Every finding is named, evidenced, and handed
to a human or `sdd-spec-advisor` — a missing write-back papered over silently is
worse than one left visible.

## Setup

1. Read `.sddconfig` (project: SCM, spec repo) and the developer half in
   `~/.config/sdd/config` under `repos.<scm.project>` (your endpoint, MCP
   server, token). Stop with a clear message if either is missing — run
   `sdd init`, and `sdd doctor` to prove the pair agree.
2. Pull a fresh clone/update of spec-repo to a scratch location.
3. Confirm the **team** RAG endpoint is reachable. A personal mirror is
   never the audit target — if the configured endpoint is a localhost
   override, say so and ask for the team endpoint.
4. Cross-check `rag.endpoint` against the URL of the registered MCP server named
   in `rag.mcp_server`. If they disagree, **stop**: your queries go to the MCP's
   URL while every tier judgement you are about to make reads the config, so an
   audit run in that state reports on one index while describing another. Point
   the user at `sdd-init`, which owns this check.

## Checks (each produces distinct findings)

1. **Index lag** — for every spec in spec-repo, confirm the index holds it
   at the current git revision. A spec-repo commit not reflected in the
   index (missing or stale) is a finding.

   The index is refreshed by a scheduled poll, so it is *eventually* consistent
   with spec-repo. Lag shorter than `rag.poll_interval_seconds` from the config
   is the schedule working, not a defect — report it only when the index is
   behind by more than that, or when it stays behind across successive audits.
   Also check `ingest-scheduler` is actually running: an index that is merely
   stale and one whose refresher died look identical from the outside for the
   first interval.
2. **Missed write-back** — list GitLab issues closed since the last audit
   (default: last 7 days on first run). Each closed issue that went
   through an MR must have a corresponding `specs/work-items/SPEC-<iid>-*.md` commit in
   spec-repo. No commit → finding, with the issue URL and close date.
3. **Broken edges** — every id in any spec's `edges` must resolve to an
   existing spec file. Dangling ids (deleted/renamed specs) → finding.
4. **Orphaned specs** — every `kind: work-item` spec must reference a real
   GitLab issue. Unresolvable `issue:` frontmatter → finding. Standing specs
   (`adr`/`architecture`/`design`) are exempt — they have no owning issue by
   design, so flagging them would be noise.
5. **Mixed embedding models** — if indexed specs carry more than one
   `embedding_model` stamp, the index is inconsistent → finding
   recommending an `sdd-rag-init` full rebuild.
6. **Source drift** — for each path in each spec's `source_refs`, compare the
   source repo's last commit touching that path
   (`git log -1 --format=%cI -- <path>`) against the spec's **`reviewed_at`**
   date. Source newer → finding naming the spec, the path, and both dates.

   **Never use the spec file's git mtime as the baseline.** It looks equivalent
   and silently disarms this entire check: one repo-wide cosmetic commit — a
   reformat, a typo sweep, adding a frontmatter field — resets every spec's
   clock at once, and the audit then reports clean across a corpus that has not
   been read in months. `reviewed_at` is a date a human set on purpose, which is
   the only thing that survives a bulk edit.

   An active standing spec with **no** `reviewed_at` is itself a finding: it has
   opted out of drift detection, which ingest rejects, so seeing one means the
   corpus is not being validated either.

   This is a **possible**-drift signal, not a defect: code changes constantly
   without invalidating design intent. Report it as "review needed", never as
   "spec is wrong", and never edit the spec yourself.

7. **Broken source refs** — a `source_refs` path that no longer resolves in the
   source repo, or a `path#Symbol` anchor whose symbol no longer appears in that
   file. Harder than drift: the spec describes something that has moved or gone.

   The symbol case is the one bare paths cannot catch — the file still exists,
   so nothing complains, while the method the spec is *about* was refactored
   elsewhere. Grep the file for the symbol; report a miss as a finding, never as
   a hard failure, since a legitimate rename is common and must not read as
   corruption.
8. **Unamended change** — for merged MRs in the audit window, intersect the
   changed paths with the `source_refs` of every standing spec. A hit with no
   work-item spec asserting an `amends` edge to that standing spec → finding.
   This is the check that catches architecture changing without its spec
   changing.

   `sdd-spec-review` runs the same check at review time, before merge. Anything
   you find here got past that — so report it as a spec that is *already* wrong
   in main, not as a proposal to reconsider.
9. **Taxonomy violations** — any `components` value not in spec-repo's
   `taxonomy.yml`. Ingest rejects these, so a violation here means the spec repo
   would currently fail to index at all — report it as blocking.
10. **Vanished gate** — for each name in each spec's `enforced_by`, grep the
    source repo. A name that appears nowhere means the test or CI job the spec
    claims enforces its invariants no longer exists.

    This is the one form of drift that rots in complete silence: deleting a
    compliance test fails nothing, and the spec goes on asserting the rule is
    binding. Report the spec, the missing gate, and the invariant it was cited
    against — a renamed gate needs a one-line spec fix, a deleted one is an
    invariant that is now unenforced and needs a decision.
11. **Empty spec kind** — count specs per kind and compare against the volume of
    merged history (`glab`/`gh` MR count, or `git log --merges --oneline | wc -l`).
    A kind with zero specs against a long merged history — "0 design, 0
    work-item specs against 254 merged MRs" — is a blind spot worth a second
    look, not an error: nothing else in the toolchain will ever flag an empty
    `specs/design/` or `specs/work-items/`. Frame it as a prompt (candidate for
    an `sdd-backfill` survey), never as a defect — a young or deliberately
    ADR-only corpus is a legitimate state.

Checks 6, 7, 8, 10 and 11 read the source repo — `git log`, `git show --stat`, and
grep over named files. Read-only, never an index write, never a corpus scan
feeding anything back into RAG. The source corpus stays out of RAG by design.

## Report

Write a structured report (not a log line) to `.sdd/drift-report-<date>.md`
and show it to the user: one section per check, each finding with evidence
(ids, URLs, revisions) and a recommended remediation and owner. **A check
that could not run — endpoint down, GitLab unreachable, empty clone — is
reported as NO SIGNAL, never as a pass.** End with a one-line verdict:
clean / N findings / degraded (which checks didn't run).

## Don'ts

- Don't write specs on an author's behalf — a missed write-back routes to
  `sdd-spec-advisor` mode 3, invoked deliberately, not auto-run by you.
- Don't touch source repos or GitLab state (read-only everywhere). Checks 6-8
  read source-repo git metadata; that is the limit — no file edits, no
  indexing of source.
- Don't report source drift as a spec defect. The code moving is not evidence
  the spec is wrong, only that nobody has confirmed it still is right.
- Don't run a full `sdd-rag-init` rebuild as default remediation — recommend
  it only for finding class 5 (or index corruption), as an explicit
  operator action.
- Don't audit personal mirrors — they're free to be stale by design.
