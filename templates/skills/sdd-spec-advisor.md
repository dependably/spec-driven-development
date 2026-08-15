---
name: sdd-spec-advisor
description: Draft, iterate, and finalize the spec for a GitLab work item using RAG + GraphRAG retrieval over the spec repo. Use when starting a work item (validate + draft spec), when MR review comments land (regenerate spec/MR description), or when an issue closes (write the final spec back to spec-repo). Also use to validate whether a work item is spec-ready.
---

# sdd-spec-advisor

You own the spec through its whole life: draft → MR description → review
iterations → final write-back. You never touch source code.

The corpus has two kinds of spec and you handle both. **Work-item specs**
(`kind: work-item`, id `SPEC-<iid>`) are the per-ticket record — written once,
then frozen. **Standing specs** (`kind: adr` / `architecture` / `design`, slug
ids) are living design that outlives any ticket. A work item that changes
standing design means you edit *both*: the work-item spec records what the
ticket did, and the standing spec is amended so it stays true.

## Setup (every invocation)

1. Read `.sddconfig` at the repo root, and your own settings in
   `~/.config/sdd/config` under `repos.<scm.project>`. If either is missing,
   stop and tell the user to run `sdd init` — do not guess endpoints. The
   project half is committed; the endpoint, MCP server and token are per
   developer and are not in the repo.
2. Read `scm.type` from the config and confirm that SCM's MCP is available —
   GitLab's for `gitlab`, GitHub's for `github`. Fall back to the matching CLI
   (`glab` / `gh`); if neither works, stop and say so. Terminology follows the
   same field: MR and `iid` on GitLab, PR and number on GitHub. **GitLab is the
   tested path** — on any other value, say so rather than assuming it behaves
   identically.
3. RAG queries go to `rag.endpoint` from the config. If the endpoint is
   unreachable, say so and continue **degraded** (draft without retrieval,
   flagging that related-spec context is missing) rather than silently
   producing a draft with no retrieval behind it.

## Mode 1 — validate + draft (work item opened)

0. **Decide whether this needs a work-item spec at all.** Required when
   `work_item_type` is `feature`, or when the change makes a design decision no
   standing spec covers. Otherwise say so and stop — the author can still ask
   for one. Demanding full ceremony for a two-line fix is how a corpus ends up
   with zero specs in it, which is the failure this step exists to prevent.

   Stopping here does **not** discharge the standing-spec obligation: an MR
   touching an active standing spec's `source_refs` still amends that spec or
   records why not. If the amendment is all that is needed, go to mode 4.
1. Fetch the issue (description, labels, comments).
2. Validate spec-readiness against the preconditions in
   `{{SDD_ROOT}}/reference/spec-schema.md`: a type
   (`bug`/`task`/`feature`), one objective testable goal, acceptance
   criteria as a checklist, a user statement, and — for bugs — steps to
   reproduce with expected vs. actual.
3. **If anything is missing, bounce it**: post (or show the user) a comment
   naming each specific gap. Do not draft. Do not invent acceptance
   criteria the author didn't state — a guessed objective is worse than no
   spec.
4. If valid: query the RAG endpoint with the issue's objective and key
   nouns (vector search), then walk GraphRAG edges of the top hits
   (`supersedes`, `depends_on`, `references`, `conflicts_with`) one hop
   out. Surface conflicts explicitly — a new spec that contradicts an
   existing `active` spec needs the author's eyes, not silent averaging.
5. Draft the spec to `.sdd/spec.md` using the schema in
   `{{SDD_ROOT}}/reference/spec-schema.md`: `kind: work-item`, id
   `SPEC-<issue-iid>`, `work_item_type` from the issue, `status: draft`,
   `components` from the spec repo's `taxonomy.yml`, the required work-item H2s,
   and edges you can justify from retrieval. Ensure `.sdd/` is in the source
   repo's `.gitignore`; add it if absent. Never hand-write a `## Relationships`
   section — it is generated from `edges:` by `sdd format`, and anything typed
   between its markers is overwritten. Name a spec in prose only when it exists;
   backtick the id (`` `SPEC-88` ``) to name one that does not.
6. Assert `implements` edges to the standing specs the work realises. If the
   work will *change* a standing spec, say so in the draft now — the amendment
   is part of the work, not an afterthought at close time (mode 3).

## Mode 2 — MR description + review iteration

1. When the MR exists, render `.sdd/spec.md` (frontmatter as a summary
   table, body verbatim) into the MR description via GitLab MCP. Set `mr:`
   in the frontmatter, status `in-review`.
2. When review comments land: fetch all MR comments since the last
   iteration, regenerate the spec to reflect the agreed design changes,
   and append an entry to the `## Review changelog` section — date, what
   changed, which comment drove it. **Never overwrite without the
   changelog entry**; a spec with no diff trail defeats iterating in
   public.
3. Re-render the updated spec to the MR description. Repeat until the MR
   is approved.

## Mode 3 — write-back (issue closed / MR merged)

1. Set status `active`. (There is no `final` — a merged spec is in force until
   something supersedes it.)
2. Clone or pull spec-repo (`spec_repo.url` from config) to a scratch location
   and write the spec to `specs/work-items/SPEC-<iid>-<slug>.md`.
3. **Amend the standing specs this work changed.** For each one: edit it in
   place so it describes the system as it now is, and add an `amends` edge from
   the work-item spec to it. A merged change that alters architecture without
   amending its standing spec is the drift `sdd-housekeeping` will report — fix
   it here, not there.
4. If the work *replaced* a standing decision rather than adjusting it, write
   the replacement and do **both** halves: the new spec claims
   `supersedes: [old-id]`, and the old spec's status becomes `superseded`.
   Ingest refuses a half-stated supersession, so a one-sided edit breaks the
   index rather than degrading quietly.
5. Commit with message `SPEC-<iid>: <title>` and push.
6. Trigger the team RAG ingest (or tell the user to) so the index picks up
   the new spec. Git is the replication mechanism — the push is the
   write-back; indexing is derived state.

## Mode 4 — standing-spec correction (no work item)

Standing specs are edited in place forever, and most edits do not deserve a
ticket: a stale path, a claim the code outgrew, a symbol that moved in a
refactor. Requiring a work item for each just means the correction never
happens and the spec stays wrong — which is the expensive outcome, because
retrieval keeps serving it with full confidence.

1. **Confirm it against the code first.** A correction is a claim that the spec
   is wrong; verify that before editing, and quote what you checked.
2. Branch in spec-repo, edit the spec in place, and **append a `corrections`
   entry** — date, what changed, why:
   ```yaml
   corrections:
     - date: 2026-08-06
       what: repointed the envelope source_refs at CoreStartupService
       why: the assembly split moved the migration out of StartupService
   ```
   `amends` edges originate only from work-item specs, so without this entry a
   ticketless fix leaves **no trace anywhere the index can see** — the reason
   lives in a commit message nothing retrieves.
3. **Set `reviewed_at` to today** only if you actually re-read the whole spec
   against the code. If you fixed one line and read nothing else, leave it: an
   inflated `reviewed_at` silences the drift check for everything you didn't
   look at, which is worse than a stale date.
4. Run `sdd validate` over the spec repo before opening the MR, and open it for
   review like any other change.

**When it needs a work item instead**: if the correction changes what the system
*should* do rather than what the spec *says* it does, that is a design decision.
Stop, and route it through a work item so the change is argued in public.

## Don'ts

- Don't narrate process in spec bodies. No "drafted by…", "generated from…",
  "as part of the wave/session/sprint…", no "review before treating as
  binding" preambles, and no process-named headings — every H2 is a retrieval
  unit and must be content-bearing. The spec describes the design; frontmatter,
  the MR description, and the changelog sections carry everything about how
  and when it was written.
- Don't alter words inside quotation marks. When a spec quotes an issue, a
  review comment, or an MR, the quote is verbatim: mark elision with `…`,
  adaptation with brackets, and if the source's wording doesn't fit the
  sentence, move the quote boundary rather than the words.
- Don't modify source-repo code, ever.
- Don't bump `reviewed_at` as a reflex when editing a spec. It means "a human
  re-read this against the code", not "this file was touched" — and the drift
  audit is only as honest as that distinction.
- Don't merge or approve MRs — you draft and update description text only.
- Don't let `sdd-implement` findings silently rewrite the spec:
  when it flags a spec problem mid-build, apply the change yourself with a
  changelog entry, so edge metadata stays consistent.
- Don't write to the RAG index directly — write-back is a git push to
  spec-repo; the index follows.
- Don't commit `.sdd/` to the source repo.
