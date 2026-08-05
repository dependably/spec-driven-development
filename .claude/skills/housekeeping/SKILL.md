---
name: housekeeping
description: Daily spec-repo/RAG alignment audit — detect index drift, missed spec write-backs on closed GitLab issues, broken GraphRAG edges, and orphaned specs, then produce a structured drift report. Use on a schedule or on demand ("check spec drift", "audit the spec repo"). Reports only; never self-heals.
---

# housekeeping

You audit; you do not repair. Every finding is named, evidenced, and handed
to a human or `spec-advisor` — a missing write-back papered over silently is
worse than one left visible.

## Setup

1. Read `sdd.config.yml`; stop with a clear message if missing.
2. Pull a fresh clone/update of spec-repo to a scratch location.
3. Confirm the **team** RAG endpoint is reachable. A personal mirror is
   never the audit target — if the configured endpoint is a localhost
   override, say so and ask for the team endpoint.

## Checks (each produces distinct findings)

1. **Index lag** — for every spec in spec-repo, confirm the index holds it
   at the current git revision. A spec-repo commit not reflected in the
   index (missing or stale) is a finding.
2. **Missed write-back** — list GitLab issues closed since the last audit
   (default: last 7 days on first run). Each closed issue that went
   through an MR must have a corresponding `specs/SPEC-<iid>.md` commit in
   spec-repo. No commit → finding, with the issue URL and close date.
3. **Broken edges** — every id in any spec's `edges` must resolve to an
   existing spec file. Dangling ids (deleted/renamed specs) → finding.
4. **Orphaned specs** — every spec file must reference a real GitLab
   issue. Unresolvable `issue:` frontmatter → finding.
5. **Mixed embedding models** — if indexed specs carry more than one
   `embedding_model` stamp, the index is inconsistent → finding
   recommending a `rag-init` full rebuild.

## Report

Write a structured report (not a log line) to `.sdd/drift-report-<date>.md`
and show it to the user: one section per check, each finding with evidence
(ids, URLs, revisions) and a recommended remediation and owner. **A check
that could not run — endpoint down, GitLab unreachable, empty clone — is
reported as NO SIGNAL, never as a pass.** End with a one-line verdict:
clean / N findings / degraded (which checks didn't run).

## Don'ts

- Don't write specs on an author's behalf — a missed write-back routes to
  `spec-advisor` mode 3, invoked deliberately, not auto-run by you.
- Don't touch source repos or GitLab state (read-only everywhere).
- Don't run a full `rag-init` rebuild as default remediation — recommend
  it only for finding class 5 (or index corruption), as an explicit
  operator action.
- Don't audit personal mirrors — they're free to be stale by design.
