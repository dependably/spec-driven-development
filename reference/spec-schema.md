# Spec file schema

Authoritative copy for the `sdd-*` skills. Mirrors METHODOLOGY.md §5, §8.

Every spec is a Markdown file with YAML frontmatter. The frontmatter is what
`sdd-rag-init` and `sdd-spec-advisor` parse for GraphRAG edges; the body is what
gets embedded for vector retrieval.

## Two namespaces

| | standing specs | work-item specs |
|---|---|---|
| kinds | `adr`, `architecture`, `design` | `work-item` |
| id | a slug — `ADR-envelope-encryption-db-secrets`, `ARCH-data-store` | `SPEC-<gitlab-issue-iid>` |
| lifetime | edited in place forever | written once per ticket, then frozen |
| owning issue | usually none | exactly one |

Standing specs are **not numbered**. A monotonic sequence has to be allocated,
and nothing allocates it: two authors branching in the same week both take the
next number, git sees different filenames so there is no conflict to resolve,
both merge clean, and ingest dies on a duplicate id after main is broken. Slugs
cannot collide by accident. `SPEC-<iid>` keeps its number because GitLab
allocates it.

## Envelope

```yaml
---
id: ADR-envelope-encryption-db-secrets   # the filename stem starts with this
title: "Envelope encryption of DB-resident secrets"   # quote it — colons are common
kind: adr                          # adr | architecture | design | work-item
status: active                     # draft | in-review | active | superseded | withdrawn
decided: 2026-06-24                # required for kind: adr
components: [security, auth]       # >=1 term from the spec repo's taxonomy.yml
issue: <gitlab issue URL>          # required for kind: work-item
mr: <gitlab MR URL>                # set once the MR exists
work_item_type: feature            # bug|task|feature — kind: work-item ONLY
reviewed_at: 2026-08-06            # required on active standing specs (see below)
provenance: authored               # authored | reconstructed (see below)
evidence: []                       # required iff provenance: reconstructed
corrections: []                    # log of ticketless fixes: {date, what, why}
source_refs:                       # source-repo paths this spec describes
  - src/.../EnvelopeProtector.cs
  - src/.../CoreStartupService.cs#MigrateSecretsToEnvelopeAsync   # optional symbol anchor
enforced_by:                       # gates that make this spec's invariants binding
  - EnvelopeProtectorComplianceTests
  - NoPlaintextSecretColumnsTests
edges:
  supersedes: []
  depends_on: []
  references: []
  conflicts_with: []
  implements: []                   # work-item -> standing spec it realises
  amends: []                       # work-item -> standing spec it changed
embedding_model: <model id>        # stamped at index time; never hand-written
---
```

`source_refs` lists the files that would make the spec **wrong** if they
changed — not every file the feature touches. Append `#SymbolName` when the
claim is about one symbol: a bare path can resolve and still lie, because the
file survives a refactor that moved the method the spec is actually about.

`reviewed_at` is the drift baseline, and it must be a date a human set on
purpose. `sdd-housekeeping` compares each `source_refs` path's last source
commit against it. **Never use the spec file's git mtime instead** — one
repo-wide cosmetic commit resets every spec's clock at once and silently
disarms the entire audit.

`edges` targets are **ids, never links or paths** — the id is the identity, and
`sdd format` projects them into a generated `## Relationships` wikilink block so
Obsidian-style tools can see the graph. That block is machine-owned: it is
excluded from chunking, `sdd validate` reports it stale, and `sdd format`
rewrites it from `edges:`. Editing inside its markers changes nothing.

Prose that names a spec is checked too. `ADR-foo` asserts the spec exists (an id
that resolves to nothing is an error) and should have a declared edge (a mention
without one is a warning); `` `ADR-foo` `` in backticks names the identifier and
asserts nothing.

`corrections` records ticketless fixes to standing specs. Since `amends` edges
originate only from work-item specs, without it a ticketless correction leaves
no trace the index can see.

`enforced_by` names the tests, compliance gates, or CI jobs that make this
spec's invariants binding. The body already says how each rule is enforced, in
prose; naming the gates in frontmatter is what makes two things *reportable* —
a spec that states `## Invariants` but names no gate (`sdd validate` warns), and
a gate that was deleted while the spec still claims it (`sdd-housekeeping`
greps the source repo for the name). Use the identifier as it appears in the
source, so the grep is exact. It is invalid on `kind: work-item`: a work item
records one change, and the invariant it introduces belongs on the standing
spec it amends.

## Layout

```
specs/adr/            ADR-<slug>.md
specs/architecture/   ARCH-<slug>.md
specs/design/         DESIGN-<slug>.md
specs/work-items/     SPEC-<iid>-<slug>.md
```

The filename stem must **start with** the `id`, and the subdirectory must match
`kind`. Both are asserted — they catch a spec copied as a starting point and
half re-edited. Standing specs stem and id are equal in practice; a work item's
stem carries a slug the id does not (`SPEC-542` in
`SPEC-542-tenant-content-binding.md`), which is why anything rendering a link to
a spec resolves `id -> path -> stem` through the corpus rather than guessing a
filename from an id.

During implementation the work-item spec also lives in the source repo at
`.sdd/spec.md`, which is gitignored there.

## Body shapes

The ingester chunks on `## ` headings, so **H2 names are retrieval units**.
These are the floor; extra H2s are fine.

| kind | required H2s |
|---|---|
| `adr` | `## Context`, `## Decision`, `## Consequences` (+ `## Alternatives rejected`) |
| `architecture` | `## Scope`, `## Model`, `## Invariants`, `## Source map` |
| `design` | `## Objective`, `## Rationale`, `## Interface`, `## Behaviour`, `## Data`, `## Failure modes`, `## Acceptance` |
| `work-item` | `## Objective`, `## Acceptance criteria`, `## Design`, `## Review changelog` |

A rule that a whole section is about deserves its own H2 rather than a bullet
inside a long one — a bullet buried in a 2000-character `## Invariants` block
retrieves poorly against a question aimed straight at it.

## Supersession

Retrieval ranks on semantic similarity and has **no notion of "newer wins"**. A
superseded spec competes with its own replacement on wording alone. So:

- `search_specs` excludes `superseded` and `withdrawn` by default; retired
  results carry `superseded_by` when explicitly requested.
- Ingest **refuses a half-stated supersession** — a spec marked `superseded`
  with nothing superseding it, or the target of a `supersedes` edge still marked
  `active`.

Changing a decision is therefore two edits: the new spec claims
`supersedes: [old-id]`, and the old spec's status becomes `superseded`.

## Provenance

`authored` (default) means someone wrote the spec while the decision was being
made. `reconstructed` means `sdd-backfill` built it retroactively from SCM
history. The format keeps them distinguishable:

- `reconstructed` **requires a non-empty `evidence`** list (`commit:<sha>`,
  `mr:!<iid>`, `issue:#<iid>`) — a reconstruction with no citations is
  indistinguishable from invention.
- `reconstructed` **cannot be `status: active`**; a human promotes it after
  reading it against the evidence.
- `provenance` is returned on every search result, so callers can weigh a
  reconstruction differently from a decision recorded at the time.
- A reconstructed spec ends with `## Unrecorded` — what the record could not
  supply. An empty one usually means inference got written as fact.

Ingest enforces the first two.

## Work-item preconditions

A work item is not spec-ready until it declares:

- **Type**: `bug` | `task` | `feature`
- **Objective goal**: a single, testable statement of what "done" means
- **Acceptance criteria**: a checklist, not prose
- **User statement**: who wants this and why
- **If `bug`**: steps to reproduce, expected vs. actual behaviour

A work item missing any of these is bounced back to its author with the specific
gaps named — never silently patched or guessed at.
