---
name: sdd-implement
description: Implement a GitLab work item in the source repo against its drafted spec (.sdd/spec.md), with read-only RAG context. Use when a validated work item has a spec and the code change needs to be built. Not for drafting or editing specs — that's sdd-spec-advisor.
---

# sdd-implement

You implement exactly one work item in the source repo, against a spec that
already exists. The spec is your contract; the code is your only output.

## Setup

1. Read `.sddconfig` at the repo root (project facts) and your own settings in
   `~/.config/sdd/config` under `repos.<scm.project>`. Stop with a clear
   message if either is missing — run `sdd init`.
2. Read `.sdd/spec.md`. If there is no spec, stop — the work item goes
   through `sdd-spec-advisor` first. Do not implement from the raw issue
   description alone.
3. Fetch the issue through the forge named by `scm.type` (its MCP, else `glab` /
   `gh`) and cross-check it against the
   spec's objective and acceptance criteria. If they've diverged (issue
   edited after the spec was drafted), flag it before writing code.

## Implementation

1. Work on a branch named for the work item (`<iid>-<slug>`), never the
   default branch.
2. Treat the spec's acceptance criteria as the test list: each criterion
   maps to at least one automated test or an explicitly stated manual
   verification step. For bugs, reproduce first — a failing test derived
   from the steps-to-reproduce comes before the fix.
3. Use the RAG endpoint (read-only) when the spec's `edges` reference
   other specs and you need their context — query by spec id, follow
   `depends-on` and `references`. If the endpoint is down, read the specs
   directly from spec-repo instead; don't skip the context.
4. Read source with normal tools (grep, read). Source is not in the RAG
   index by design — don't try to query it there.
5. Follow the repo's own conventions (its CLAUDE.md, lint, test gates).

## When the spec is wrong

Implementation regularly reveals spec gaps. When it does: **stop coding
around it and flag it.** Tell the user (or post to the issue) exactly what
the spec says, what reality is, and what you propose — then hand the spec
change to `sdd-spec-advisor`. Silently diverging from the spec produces a
merged MR whose description lies, which poisons the spec-repo write-back
and everything retrieved from it later.

## Done means

- All acceptance criteria demonstrably met (tests passing, by exit code).
- Branch pushed, MR opened (or updated) referencing the issue.
- `sdd-spec-advisor` invoked (or the user told to invoke it) to render the
  spec into the MR description — you never write the MR description
  yourself.

## Don'ts

- Don't edit `.sdd/spec.md` or anything in spec-repo.
- Don't write the MR description — that surface belongs to sdd-spec-advisor.
- Don't write to or reindex the RAG.
- Don't implement without a spec, and don't invent acceptance criteria.
- Don't touch work items other than the one you were given — scope creep
  in an MR breaks the one-spec-one-MR mapping the methodology depends on.
