# Spec conventions

The format every file under `specs/` conforms to. Ingest enforces the parts it
can check — and `sdd validate` checks the same rules before you push; the rest is
convention with a reason attached.

Two ideas do most of the work here:

1. **The frontmatter is the machine surface.** It drives graph edges, retrieval
   filters, and the daily drift audit. If a fact belongs to tooling, it goes in
   frontmatter, not prose.
2. **H2 headings are retrieval units.** The ingester chunks on `## `, so each H2
   section is embedded and retrieved on its own. Consistent H2 names across
   specs is the single biggest lever on retrieval quality — a question about
   consequences should land on `## Consequences`, whichever spec it belongs to.

---

## 1. Frontmatter envelope

Every spec, every kind:

```yaml
---
id: ADR-encrypt-secrets-at-rest
title: Envelope encryption of database-resident secrets
kind: adr
status: active
decided: 2026-06-24
components: [security, control-plane]
issue: https://gitlab.example.com/acme/widget/-/issues/88
mr: https://gitlab.example.com/acme/widget/-/merge_requests/214
source_refs:
  - src/security/secret-protector.ts
  - src/startup/boot-checks.ts
enforced_by:
  - SecretsAtRestComplianceTests
edges:
  supersedes: []
  depends_on: [ADR-auth-identity-hybrid]
  references: []
  conflicts_with: []
  implements: []
  amends: []
---
```

| field | required | notes |
|---|---|---|
| `id` | yes | Unique corpus-wide. Also the filename stem prefix. See §2. |
| `title` | yes | Sentence case, no trailing period. Prefixed to every chunk at embed time, so it carries retrieval weight — make it descriptive. |
| `kind` | yes | `adr` \| `architecture` \| `design` \| `work-item`. Must match the `specs/` subdirectory. |
| `status` | yes | See §1.1. |
| `decided` | `kind: adr` only | `YYYY-MM-DD`, the date the decision was taken. Optional on other kinds, which evolve rather than being decided once. |
| `reviewed_at` | active standing specs | `YYYY-MM-DD` — when someone last confirmed this spec against the code. See §1.4. |
| `corrections` | no | Log of ticketless fixes: `- {date: YYYY-MM-DD, what: ..., why: ...}`. See §1.5. |
| `provenance` | no (defaults `authored`) | `authored` \| `reconstructed`. See §1.3. |
| `evidence` | `reconstructed` only | SCM citations the reconstruction rests on: `commit:<sha>`, `mr:!<iid>`, `issue:#<iid>`. |
| `components` | yes | One or more terms from `taxonomy.yml`. Ingest rejects unknown terms. |
| `work_item_type` | `kind: work-item` only | `bug` \| `task` \| `feature`. Must be absent on other kinds. |
| `issue` | `kind: work-item` only | Full issue URL on the SCM. Optional on standing specs — use it when one issue drove the work. |
| `mr` | no | Set once an MR exists. |
| `source_refs` | no, but expected | See §1.2. |
| `enforced_by` | standing specs stating `## Invariants` | Names of the tests / gates that enforce them. See §1.6. |
| `edges` | no | See §3. Absent means no edges, not unknown edges. |
| `embedding_model` | never hand-written | Stamped by ingest at index time. |

### 1.1 Status

| status | meaning |
|---|---|
| `draft` | Being written. Not binding on anyone. |
| `in-review` | An MR is open against it. |
| `active` | Merged and **currently binding**. The default resting state. |
| `superseded` | Replaced. Must carry a `superseded-by` counterpart — i.e. some other spec lists this one under `supersedes`. |
| `withdrawn` | Abandoned without a replacement. Kept for the record; retrieval de-prioritises it. |

There is no `final`. A spec that merged is not finished — it is in force until
something supersedes it, which is what `active` says. ADR vocabulary maps
cleanly: proposed → `draft`, accepted → `active`, superseded → `superseded`.

**Retirement is enforced on both ends, because retrieval will not do it for
you.** Vector search ranks on semantic similarity and has no notion of "newer
wins" — a superseded spec competes with its own replacement on wording alone,
and the more emphatic of the two takes the top slot. So:

- `search_specs` **excludes `superseded` and `withdrawn` by default.** Reading
  the history is opt-in (`include_retired=true`), and retired results always
  arrive carrying `superseded_by`.
- Ingest **refuses a half-stated supersession**: a spec marked `superseded` with
  nothing superseding it, or the target of a `supersedes` edge still marked
  `active`, fails the run. Writing the replacement and forgetting to retire the
  original is the common mistake, and it is the one that silently poisons
  retrieval.

Changing your mind is therefore two edits, not one: the new spec claims
`supersedes: [old-id]` and the old spec's status becomes `superseded`.

### 1.2 `source_refs`

Repo-relative paths **in the source repo this spec repo describes** that this
spec is about. This is what makes staleness machine-checkable: the daily
housekeeping audit compares the last commit touching each path against the
spec's own `reviewed_at`, and reports a possible-drift finding when the source
moved more recently.

Rules that keep the signal honest:

- **List the files that would make this spec wrong if they changed**, not every
  file the feature touches. An ADR about encrypting secrets at rest lists the
  protector that defines the envelope format and the startup path that fails
  closed on a bad one. It does not list every caller that happens to read a
  secret.
- **Directories are allowed** (`src/protocol/`) when the spec describes a whole
  subsystem. Prefer files when the claim is specific.
- **Anchor a symbol when the claim is about one** — `path#SymbolName`, e.g.
  `src/startup/boot-checks.ts#migrateSecretsToEnvelope`. A bare path can
  resolve and still lie: the file exists, so nothing complains, while the method
  the spec describes moved elsewhere in a refactor. The anchor turns that into a
  grep — does this symbol still live in this file? — which is the one form of
  drift a path alone is structurally blind to.

  A missing symbol is a **finding, not a hard failure**. A legitimate rename
  would otherwise take the whole corpus out of the index.
- **A spec with no `source_refs` opts out of drift detection.** That is
  legitimate for a `draft` describing unwritten code, and a smell for an
  `active` one.
- Paths are not verified to exist at ingest time — the spec repo has no checkout
  of the source. Housekeeping catches a path that no longer resolves.

### 1.3 Provenance

Most specs are `authored` — someone wrote them while the decision was being
made. Some are `reconstructed`: `sdd-backfill` built them retroactively from
commits, MR descriptions, and review threads, for work that predates this repo.

The two are not equally trustworthy and the format refuses to let them blur:

- A reconstructed spec **must carry `evidence`**, citing the commits, MRs, and
  issues it rests on. A reconstruction with no citations is indistinguishable
  from invention.
- A reconstructed spec **cannot be `status: active`.** It is a proposal about
  history until a human reads it against the evidence and promotes it.
- `provenance` rides through to every search result, so a consumer can weigh a
  reconstruction differently from a decision record written at the time.
- A reconstructed spec should end with **`## Unrecorded`** — what a spec written
  at the time would have contained and this one cannot: rejected alternatives,
  constraints, who decided. An empty `## Unrecorded` is a smell; it usually
  means inference got written as fact.

Inside the body, recorded facts are stated plainly and inference is marked:

> **Inferred.** No MR description or review thread states why Redis was chosen
> over an in-process cache. The commit series landed alongside HA replica work,
> which suggests cross-replica sharing was the driver — but that reasoning
> appears nowhere in the record.

### 1.4 `reviewed_at` — the drift baseline

**When a human last confirmed this spec still describes the code.** Required on
every `status: active` standing spec.

It exists because the obvious baseline is wrong. Comparing a `source_refs`
path's last commit against *the spec file's own last commit* looks equivalent
and is not: it makes the audit self-disarming. Reformat the corpus, fix a typo
across every file, add a field like this one — and every spec's clock resets,
so every spec looks freshly reviewed and the drift check goes silent. That is
not a hypothetical; it happened in the corpus this format was hardened on, and
the audit reported clean across a corpus where a spec was demonstrably wrong.

So the baseline is a date a person sets on purpose:

- Bump it when you have **actually re-read the spec against the code**, not when
  you edit the file. A typo fix is not a review.
- The drift check compares every `source_refs` path's last source commit against
  this date. Newer source → *possible* drift, for a human to confirm.
- It makes "nobody has checked this spec in six months" a first-class,
  answerable question instead of an accident of git history.

### 1.5 `corrections` — ticketless fixes

Standing specs are edited in place forever, and not every edit deserves a work
item. A typo, a stale path, a claim the code outgrew — requiring a ticket for
each would just mean the fix never happens.

```yaml
corrections:
  - date: 2026-08-06
    what: repointed the envelope source_refs at the new startup service
    why: the assembly split moved the migration out of StartupService
```

Because `amends` edges originate only from work-item specs, a ticketless fix
would otherwise leave **no trace at all** — the reason would live in a commit
message that nothing indexes. This is that trace. Corrections are indexed with
the spec, so "why does this say that?" stays answerable.

### 1.6 `enforced_by` — the gates behind the invariants

**The tests, compliance gates, or CI jobs that make this spec's `## Invariants`
binding.** Expected on any standing spec that states them.

```yaml
enforced_by:
  - SecretsAtRestComplianceTests
  - NoInterpolatedSqlComplianceTests
```

§4 already insists that every invariant name how it is enforced, and that "a
rule with no enforcement mechanism is an aspiration." That rule lives in prose,
which means nothing can *report* on it. Lifting the gate names into frontmatter
makes two failures mechanical, in both directions:

- **An invariant with no gate.** A standing spec with a `## Invariants` section
  and an empty `enforced_by` is warned by `sdd validate` — the aspiration is
  now visible instead of reading as binding.
- **A gate that was deleted while the spec still claims it.** The housekeeping
  audit greps the source repo for each name; a name that appears nowhere is a
  finding. This is the direction that rots silently, because deleting a test
  never fails anything.

Write the identifier exactly as it appears in the source — the check is a grep,
so a paraphrase ("the SQL compliance test") is worth nothing. It is invalid on
`kind: work-item`: a work item is a record of one change, and the invariant it
introduces belongs on the standing spec it amends, which is where the next
person will look for it.

---

## 2. Files and layout

```
specs/adr/           ADR-encrypt-secrets-at-rest.md
specs/architecture/  ARCH-data-store.md
specs/design/        DESIGN-upstream-proxy-cache.md
specs/work-items/    SPEC-88-mfa-recovery-codes.md
```

- **The filename stem is the `id`.** Ingest asserts this, and that the
  subdirectory matches `kind`. Both catch the same class of copy-paste error: a
  spec duplicated as a starting point and only half re-edited.
- **ID namespaces:**
  - `ADR-<slug>` — a decision.
  - `ARCH-<slug>` — standing architecture. One per subsystem or axis.
  - `DESIGN-<slug>` — a feature or component design.
  - `SPEC-<iid>` — one per work item, `<iid>` being the SCM's issue number.

**Standing specs are not numbered, deliberately.** A monotonic `ADR-NNNN`
sequence has to be allocated, and nothing allocates it: two authors branching in
the same week both take the next number, git sees two different filenames so
there is no conflict to resolve, both MRs merge clean, and the first thing to
notice is ingest dying on a duplicate id — after `main` is already broken. A slug
cannot collide by accident; two people choosing the same slug are writing about
the same thing, which is a conflict worth having.

Chronology lives in `decided:` and in git history, where it is queryable and
cannot be gamed by renaming a file. `SPEC-<iid>` keeps its number because the
SCM allocates it — a central allocator is exactly what makes numbering safe.

Standing specs (`ADR`/`ARCH`/`DESIGN`) are edited in place forever. Work-item
specs are written once per ticket and then stop changing — they are the record
of what that ticket decided, not a living document.

---

## 3. Edges

Edges are the GraphRAG layer: they answer what vector similarity cannot —
"what does this depend on", "what replaced this", "which ticket changed this".

| edge | direction | use |
|---|---|---|
| `supersedes` | new → old | The old spec's `status` must become `superseded` — ingest enforces both halves (§1.1). |
| `depends_on` | dependent → prerequisite | This spec's decision only holds if that one does. |
| `references` | either | Related reading. The weakest edge — don't inflate it. |
| `conflicts_with` | either | Two specs disagree and it is not yet resolved. A conflict left standing is a finding, not a filing. |
| `implements` | work-item → standing | This ticket realises part of that standing spec. |
| `amends` | work-item → standing | This ticket **changed** that standing spec. |

`amends` is the load-bearing one. A work item that alters architecture must both
edit the standing spec and assert the edge, so the graph records *why* the
standing spec says what it says. A merged MR that touched a path in a standing
spec's `source_refs` with no `amends` edge anywhere is exactly the drift the
daily audit looks for.

Every edge target must resolve to a spec in this repo. Ingest reports dangling
edges and refuses to declare the index healthy.

Targets are **ids, never links and never paths**. The id is the identity; where
the file currently lives is an implementation detail, and writing a path or an
Obsidian wikilink here would couple the relationship to one renderer or one
directory layout.

### The generated `## Relationships` section

`sdd format` renders `edges:` into a wikilink block at the end of each spec:

```markdown
<!-- sdd:related:begin -->
## Relationships

*Generated from `edges:` — run `sdd format` after changing them. Excluded from retrieval.*

- **references** — [[ADR-block-gate]]
- **amends** — [[ADR-proxy-artifacts-global-plane]]
<!-- sdd:related:end -->
```

It exists because Obsidian and similar tools build a graph only from
`[[wikilinks]]`, and do not linkify anything inside YAML frontmatter — so
without it the relationships this repo records are invisible to everything but
the CLI and the index.

It is a **projection, not a second source of truth**. Do not edit inside the
markers: `sdd validate` reports the block as out of date and `sdd format`
overwrites it from `edges:`. To change a relationship, change `edges:`. The
block is excluded from chunking, so none of these links are ever embedded.

Where a spec has no edges, no block is written — an empty one would read as a
section somebody forgot to fill in.

### Naming a spec in prose

Prose that names a spec is checked, and the distinction is deliberate:

> **`ADR-foo`** — a reference to that spec. The spec must exist (an id that
> resolves to nothing is an **error**), and a relationship to it should be
> declared in `edges:` (a mention with no edge is a **warning**).
>
> **`` `ADR-foo` ``** — in backticks, you are naming the identifier. It asserts
> nothing and is never checked.

Use the backticks when you mean the name rather than the thing: a reconstructed
spec's `## Unrecorded` section citing a ticket that was never specced writes
`` `SPEC-88` ``.

The warning is a prompt to decide, not an instruction to add an edge. "See
ADR-x" usually is a relationship; "unlike ADR-x" usually is not, and
`references` is the weakest edge — do not inflate it to silence a warning.

---

## 4. Body shapes

Required H2s per kind. Extra H2s are fine and expected; these are the floor, and
they must appear with these names so retrieval can rely on them.

H2 sections are also the retrieval unit, and the CLI caps how much of one is
embedded as a single chunk. A section over the cap still indexes, but it is
split mid-prose — often mid-table — and the tail retrieves without the heading
that gives it meaning. `sdd validate` warns, naming the section and its size;
the fix is editorial, not mechanical: insert a new, topically named H2 at a
natural boundary rather than trimming to fit. The cap's value belongs to the
CLI — run `sdd validate` rather than counting characters.

### `kind: adr`

```
## Context           the forces — what is true today that makes a decision necessary
## Decision          what we are doing, in the present tense
## Consequences      what this costs, including what it makes harder
## Alternatives rejected   (optional but strongly encouraged)
```

An ADR without a rejected alternative is usually a decision that was never
really made. The most valuable line in an ADR from the corpus this format was
hardened on is the one arguing *down* the obvious alternative — a
passphrase-derived key, rejected because "the only natural home [for the
passphrase] is the database we are explicitly refusing to trust". That sentence
is worth more than the rest of the section.

### `kind: architecture`

```
## Scope             what this document governs, one paragraph
## Out of scope      (optional) what it deliberately does not
## Model             the shape — components, boundaries, data flow
## Invariants        the load-bearing rules, each with how it is enforced
## Source map        table: Concern | Location — where the code actually is
## Open questions    (optional) undecided, each with a decide-by trigger
```

`## Invariants` is where architecture earns its keep. Each entry states the rule
in bold, then how it is enforced — a named type, a named test, a CI guard:

> **Rule**: async everywhere on the request path.
>
> Enforced by:
> - the storage, metadata, and upstream-client interfaces expose `Async` methods
>   only — there is no synchronous overload to reach for.
> - **Test invariant**: `NoInterpolatedSqlComplianceTests` fails the build on any
>   interpolated SQL string.

A rule with no enforcement mechanism is an aspiration — say so explicitly rather
than letting it read as binding. Lift the gate names into `enforced_by` (§1.6)
as well, so the claim is checkable rather than only readable.

### `kind: design`

```
## Objective         what this builds and for whom
## Rationale         why this shape and not the obvious alternative
## Interface         routes, API surface, config — tables, not prose
## Behaviour         the flows, numbered, per entry point
## Data              storage and schema mapping
## Failure modes     error responses and what happens when a dependency is down
## Acceptance        numbered, testable scenarios
## Change manifest   (optional) files new / modified / deliberately unchanged
## Open questions    (optional) each ending in a recommendation
```

`## Acceptance` is the contract with the implementation. Each entry is a
scenario that can be turned into a test without further interpretation.

### `kind: work-item`

```
## Objective          one testable statement of done, from the issue
## Acceptance criteria a checklist, from the issue
## Design             what will be built, informed by retrieval over this repo
## Review changelog   appended per review iteration — date, what changed, which comment drove it
```

The changelog is never overwritten. A spec that was rewritten with no diff trail
defeats the point of iterating in public.

---

## 5. Two conventions worth keeping

Both are load-bearing wherever this format has been used.

**Negative space.** State what something deliberately is *not*: `## What's not a
metric here`, the "Unchanged Files" column of a change manifest, "Escape
hatches: none for v1." A reader who knows the boundary stops looking for a
feature that was never intended, and a reviewer can tell an omission from a
decision.

**Deferral with a trigger.** An open question is only useful if it says when it
must close: "Decide before the retention reaper ships", "Decide based on
production volume, not in advance." A deferral with no trigger is a decision
nobody will ever make.
