# Spec-Driven Development on RAG

A methodology for keeping engineering specs authoritative, versioned, and
machine-retrievable — decoupled from the source code they describe — using a
RAG (vector) + GraphRAG (relationship) index over a dedicated spec repository,
with GitLab as the system of record for work items and merge requests.

This document is the model. [README.md](README.md) is the onboarding path —
install the skills, stand up the RAG, configure a repo, run a work item
through it.

## 1. Core principle: two repos, one boundary

| | spec-repo | source-repo(s) |
|---|---|---|
| Contains | specs (design docs, one per work item) | code |
| Git-tracked | yes | yes |
| Indexed by RAG | **yes — the only corpus** | no |
| Rate of change | low, deliberate | high, continuous |
| Touched by | `sdd-spec-advisor`, `sdd-housekeeping`, `sdd-rag-init` | `sdd-implement` |

Source is excluded from the index by design, not oversight:

- **Churn.** Source changes on every commit; indexing it would mean
  near-continuous re-indexing for a corpus that isn't what agents actually
  need to reason about design intent.
- **Concern separation.** An agent that has to reason about both "what the
  code currently does" and "what the spec says it should do" is spread thin
  across two different kinds of retrieval (semantic-over-prose vs.
  structural-over-code). Splitting them lets `sdd-spec-advisor` specialize in
  spec relationships and `sdd-implement` specialize in applying a
  fixed spec to a codebase, using normal code-reading tools rather than RAG.

`sdd-implement` may read source directly (grep/read/etc.) but has
no write access to the RAG index and does not trigger re-indexing.

## 2. Work item requirements

A work item is not spec-ready until it declares:

- **Type**: `bug` | `task` | `feature`
- **Objective goal**: a single, testable statement of what "done" means
- **Acceptance criteria**: a checklist, not prose
- **User statement**: who wants this and why (user story form is fine)
- **If `bug`**: steps to reproduce, expected vs. actual behavior

`sdd-spec-advisor` validates this shape before drafting a spec. A work item
missing required fields is bounced back to the author with the specific gaps
named — it is not silently patched or guessed at, because a guessed
objective is worse than no spec.

## 3. Lifecycle

```
GitLab issue opened
       │  (type, goal, acceptance criteria, [repro steps])
       ▼
sdd-spec-advisor: validate shape → reject with gaps, or proceed
       │
       ▼
sdd-spec-advisor: retrieve related specs (RAG + GraphRAG over spec-repo)
       │
       ▼
sdd-spec-advisor: draft spec → local file, GIT-IGNORED in source-repo
       │
       ▼
sdd-implement: implement in source-repo against the spec
       │  (read-only RAG access for context; no source indexing)
       ▼
sdd-spec-advisor: render spec into the MR description (GitLab MCP)
       │
       ▼
   author + reviewers iterate via MR comments
       │
       ▼
sdd-spec-advisor: regenerate spec / MR description from comment deltas
       │  (loop until MR approved)
       ▼
MR merged, issue closed
       │
       ▼
sdd-spec-advisor: write final spec into spec-repo (git commit) + push to RAG/GraphRAG index
       │
       ▼
sdd-housekeeping (daily): confirm write-back happened, check drift, re-verify index
```

The spec is *never* committed into source-repo — it lives there only as a
gitignored working file during implementation, and as the MR description
(GitLab-hosted, not filesystem) during review. Its permanent home is
spec-repo, written back exactly once per closed work item, at close time.

## 4. Skills

Each skill is defined with explicit **does** and **don'ts** — the don'ts are
load-bearing, not boilerplate, since the whole point of splitting skills is
to keep each one from drifting into another's job.

All seven carry the `sdd-` prefix and ship as one plugin (§11), so it is
visible at a glance which skills belong to this methodology and which are
just whatever else the developer has installed.

### 4.0 `sdd-init`

The entry point. Every other skill refuses to run without `sdd.config.yml`, so
something has to write it — and, more importantly, has to prove the chain it
describes actually works.

**Does**
- Writes `sdd.config.yml` and registers the RAG MCP server.
- Runs a preflight that reports each check as PASS / FAIL / NO SIGNAL, and
  distinguishes failures that manual setup silently merges: unreachable vs. 401,
  an endpoint that answers but holds no index, and an MCP whose URL disagrees
  with `rag.endpoint`.
- Reports whether the forge MCP is connected.
- Re-runs as a pure verification pass, so it doubles as the diagnostic for "the
  skills say this repo isn't configured".

**Don'ts**
- Does not collect, store, or repair **forge** credentials — it reports their
  absence and points at `claude mcp`. The forge is the user's relationship, not
  this methodology's.
- Does not write any token into `sdd.config.yml`, which is committed.
- Does not stand up the stack itself — that is `sdd-rag-init` (§4.4), which
  verifies index counts in a way `sdd-init` deliberately doesn't duplicate.

**Why the endpoint/MCP cross-check earns its place**: `rag.endpoint` and the MCP
registration are two independent copies of the same fact. Queries follow the
MCP; tier judgements (team vs. mirror) read the config. When they disagree, a
repo queries the team index while `sdd-housekeeping` believes it is looking at a
mirror — and nothing else in the system would notice.

### 4.1 `sdd-implement`

**Does**
- Reads the validated work item + its drafted spec.
- Implements the change in source-repo.
- Reads RAG/GraphRAG (read-only) for context on related prior specs when the
  spec itself references or supersedes something.
- Flags to `sdd-spec-advisor` when implementation reveals the spec is wrong or
  incomplete (spec drift discovered mid-build), rather than silently
  diverging from it.

**Don'ts**
- Does not write to the spec-repo or the RAG/GraphRAG index.
- Does not edit the spec file directly — spec edits go back through
  `sdd-spec-advisor` so retrieval-relationship metadata stays consistent.
- Does not open or edit the MR description directly — that's
  `sdd-spec-advisor`'s surface.
- Does not trigger re-indexing.

### 4.2 `sdd-spec-advisor` (RAG + GraphRAG)

**Does**
- Validates work-item shape (§2).
- Drafts the spec, using vector RAG for semantically similar prior specs and
  GraphRAG for explicit relationships (`supersedes`, `depends-on`,
  `references`, `conflicts-with`) between specs.
- Writes/updates the gitignored local spec file.
- Renders the spec into the GitLab MR description (GitLab MCP) and
  regenerates it as review comments land, preserving a changelog of what
  changed between iterations rather than silently overwriting.
- On issue close, commits the final spec into spec-repo and pushes it into
  the RAG/GraphRAG index.

**Don'ts**
- Does not modify source-repo code.
- Does not merge or approve MRs — it drafts and updates description text
  only; approval is a human (or separate policy) action.
- Does not invent acceptance criteria the work item didn't state — if the
  work item is thin, that's a validation failure (§2), not something to
  fill in from inference.
- Does not skip the changelog step when regenerating — an overwritten spec
  with no diff trail defeats the point of iterating in public.

### 4.3 `sdd-housekeeping` (daily)

**Does**
- Re-checks alignment/drift between spec-repo content and what's actually in
  the RAG/GraphRAG index (catches partial or failed index writes).
- Audits recently closed GitLab MRs/issues for whether the spec write-back
  (§3, last step) actually happened; flags closed work items with no
  corresponding spec-repo commit.
- Produces a daily drift report (structured, not just a log line) naming
  every gap found.

**Don'ts**
- Does not silently self-heal by writing specs on an author's behalf — a
  missing write-back is a flagged finding for a human/`sdd-spec-advisor`
  follow-up, not something `sdd-housekeeping` papers over.
- Does not touch source-repo.
- Does not re-run a full `sdd-rag-init` rebuild as its default remediation —
  that's a separate, deliberate action (§4.4), not a daily habit.

### 4.4 `sdd-rag-init`

**Does**
- Bootstraps or fully rebuilds the RAG + GraphRAG index from spec-repo, from
  a clean or corrupted state.
- Used on first setup, after a schema/embedding-model change, or when
  `sdd-housekeeping` reports drift severe enough that incremental repair isn't
  trustworthy.

**Don'ts**
- Does not run automatically/daily — full rebuilds are explicit,
  operator-triggered actions, distinct from `sdd-housekeeping`'s incremental
  drift checks.
- Does not touch source-repo or GitLab.

### 4.5 `sdd-backfill`

Adopting this methodology on an existing codebase means starting with a corpus
that says nothing about everything already built. `sdd-backfill` reconstructs
specs from the record of what was actually done: commits, MR descriptions,
review discussions, and closed issues.

**Does**
- Surveys forge history and clusters it into *decision*-shaped candidates,
  scoring each on evidence density — a review thread where an approach was
  argued is worth more than a hundred one-line commit subjects.
- Reports which candidates cannot support an honest spec. That list is a
  finding, not a failure: it says where the history is genuinely lost.
- Drafts specs marked `provenance: reconstructed` with an `evidence` list of
  the commits, MRs, and issues they rest on.
- Finds coverage gaps — subsystems no spec's `source_refs` touches — ranked by
  change frequency, because the busiest uncovered code is the costliest silence.

**Don'ts**
- **Does not state rationale the record doesn't contain.** This is the whole
  discipline. A commit says what changed; it rarely says what was rejected, and
  "why not the obvious alternative" is the most valuable line in any ADR.
  Inference is marked as inference, and every reconstruction ends with
  `## Unrecorded` naming what could not be recovered.
- Does not write `status: active`, and does not omit `provenance`. A
  reconstruction is a proposal about history until a human confirms it. Ingest
  enforces both, and `provenance` rides through to every search result.
- Does not write one spec per commit, or backfill what the corpus already
  covers — it checks retrieval first and proposes an amendment instead.
- Does not touch source-repo or modify GitLab state.

The reason for the strictness: a corpus that confidently states decisions
nobody made is worse than an empty one, because retrieval serves those
inventions with exactly the same authority as the real thing.

### 4.6 `sdd-spec-review`

The corpus is only worth maintaining if something checks changes against it
while they can still be changed. `sdd-spec-review` is the human-invoked gate on
an MR: it reads the diff, retrieves the specs that govern the paths it touches,
and reports where the two disagree.

**Does**
- Retrieves by `source_refs` overlap with the changed paths — the highest-signal
  query available, since `source_refs` exist precisely to say "this file makes
  this spec wrong if it changes".
- Reports five finding classes: an unmet acceptance criterion, a contradiction
  with an active standing spec's invariants, a standing spec left unamended, a
  decision no spec covers, and drift between the spec and the MR description.
- Grounds every finding in **both** a quoted spec line and a quoted diff hunk.

**Don'ts**
- Does not invent an invariant. Behaviour no spec covers is *uncovered*, never
  *violated* — fabricating a rule and reporting its breach trains reviewers to
  ignore the tool, and the one real finding dies with the noise.
- Does not write to the forge or edit specs. A spec needing amendment is a
  finding and a handoff to `sdd-spec-advisor`.
- Does not review code quality — correctness, security, and performance have
  their own reviewers. This one adjudicates design intent, which is the only
  thing the corpus can speak to.
- Does not report "clean" off degraded retrieval, and does not treat silence in
  the corpus as approval.

It overlaps `sdd-housekeeping`'s unamended-change check (§7.6) on purpose, at a
different moment: review time, when the finding is still a comment, rather than
the next morning, when it is already merged.

## 5. GraphRAG relationship model

Vector similarity alone can't answer "what does this spec depend on" or
"what superseded this." GraphRAG carries explicit edges between specs:

- `supersedes` / `superseded-by`
- `depends-on` / `depended-on-by`
- `references`
- `conflicts-with`
- `implements` — a work-item spec realises part of a standing spec
- `amends` — a work-item spec *changed* a standing spec

`sdd-spec-advisor` is responsible for asserting these edges when it drafts or
finalizes a spec — they are not inferred automatically by `sdd-rag-init`, which
only indexes what's already committed to spec-repo (including whatever
edge metadata specs carry, e.g. frontmatter).

### 5.1 Recency is modelled, not inferred

Retrieval ranks on semantic similarity and has no notion of "newer wins." A
superseded spec competes with the spec that replaced it on wording alone, and
the more emphatic of the two takes the top slot. Nothing about a vector index
fixes this, so supersession is enforced at both ends:

- Retrieval **excludes `superseded` and `withdrawn` specs by default.** Reading
  the history is an explicit opt-in, and retired results always arrive carrying
  `superseded_by`.
- Ingest **refuses a half-stated supersession** — a spec marked `superseded`
  with nothing superseding it, or the target of a `supersedes` edge still marked
  `active`. Writing the replacement and forgetting to retire the original is the
  common mistake, and it is the one that silently poisons retrieval.

Changing a decision is therefore always two edits, never one.

## 6. GitLab integration surface

All SCM interaction goes through the GitLab MCP:

- Issue read (work item description, type/labels, comments)
- MR description read/write (sdd-spec-advisor only)
- MR comment read (drives regeneration)
- Issue/MR close-state read (drives write-back trigger and sdd-housekeeping audit)

`sdd-implement` reads issues but does not write to GitLab.
`sdd-housekeeping` reads closed issues/MRs but does not write to GitLab (it
reports; remediation writes go through `sdd-spec-advisor`).

## 7. Alignment & drift, defined

"Drift" for `sdd-housekeeping` purposes means any of:

1. A spec-repo commit exists but isn't reflected in the index (index lag or
   failed write).
2. A closed GitLab issue has no corresponding spec-repo write-back at all.
3. An indexed spec's GraphRAG edges reference a spec that no longer exists
   or was renamed (broken edge).
4. A work-item spec in spec-repo with no corresponding GitLab issue reference
   (orphaned spec — unclear provenance). Standing specs are exempt: they have no
   owning issue by design.
5. **Source drift** — a path in a spec's `source_refs` whose last commit in the
   source repo is newer than the spec's own last commit. The code moved and the
   spec may not have.
6. **Unamended change** — a merged MR touched a path listed in a standing spec's
   `source_refs`, and no work-item spec asserts an `amends` edge to it.
7. A `components` value not present in spec-repo's `taxonomy.yml`.

Checks 5 and 6 read `git log` in the source repo. That is read-only metadata,
not indexing — the source corpus is still excluded from RAG (§1), and
`sdd-housekeeping` still writes nothing anywhere.

Each is reported as a distinct, named finding — "alignment" is a report
category, not a single boolean.

## 8. Spec file schema

Every spec in spec-repo is a Markdown file with YAML frontmatter. The
frontmatter is what `sdd-rag-init` and `sdd-spec-advisor` parse for GraphRAG edges;
the body is what gets embedded for vector retrieval.

A corpus is not only per-work-item design. Most of what a team needs to retrieve
is **standing** design — architecture, decision records, feature designs — which
has no single owning issue and never closes. So there are two ID namespaces
under one envelope:

| | standing specs | work-item specs |
|---|---|---|
| kinds | `adr`, `architecture`, `design` | `work-item` |
| id | a slug — `ADR-envelope-encryption-db-secrets` | `SPEC-<gitlab-issue-iid>` |
| lifetime | edited in place forever | written once per ticket, then frozen |

**Standing specs are not numbered.** A monotonic `ADR-NNNN` sequence has to be
allocated and nothing allocates it: two authors branching in the same week both
take the next number, git sees two different filenames so there is no conflict
to resolve, both merge clean, and the first thing to notice is ingest dying on a
duplicate id — after main is already broken. A slug cannot collide by accident.
`SPEC-<iid>` keeps its number because GitLab allocates it; a central allocator
is what makes numbering safe.

```yaml
---
id: ADR-envelope-encryption-db-secrets   # == the filename stem
title: "Envelope encryption of DB-resident secrets"
kind: adr                          # adr | architecture | design | work-item
status: active                     # draft | in-review | active | superseded | withdrawn
decided: 2026-06-24                # required for kind: adr
reviewed_at: 2026-08-06            # when a human last confirmed this against the code
components: [security, auth]       # >=1 term from spec-repo's taxonomy.yml
issue: <gitlab issue URL>          # required for kind: work-item
mr: <gitlab MR URL>
work_item_type: feature            # bug|task|feature — kind: work-item ONLY
provenance: authored               # authored | reconstructed (§4.5)
evidence: []                       # required iff provenance: reconstructed
corrections: []                    # ticketless fixes: {date, what, why}
source_refs:                       # source-repo paths this spec describes
  - src/.../EnvelopeProtector.cs
  - src/.../CoreStartupService.cs#MigrateSecretsToEnvelopeAsync   # optional symbol anchor
edges:
  supersedes: []
  depends-on: []
  references: []
  conflicts-with: []
  implements: []
  amends: []
embedding_model: <model id>        # stamped at index time by sdd-rag-init
---
```

There is no `final` status. A spec that merged is not finished — it is in force
until superseded, which is what `active` says, and the same word then works for
an ADR and an architecture doc.

`components` draws from a `taxonomy.yml` committed at the spec-repo root. Ingest
rejects terms not in it, so tags cannot drift into freeform.

`source_refs` lists the files that would make the spec **wrong** if they
changed — not every file a feature touches. It is what makes staleness
machine-checkable (§7).

**Body shape varies by kind**, and the H2 names matter: the ingester chunks on
`## `, so each H2 section is embedded and retrieved on its own. A rule that a
whole section is about deserves its own H2 rather than a bullet buried in a long
one.

| kind | required H2s |
|---|---|
| `adr` | `## Context`, `## Decision`, `## Consequences` |
| `architecture` | `## Scope`, `## Model`, `## Invariants`, `## Source map` |
| `design` | `## Objective`, `## Rationale`, `## Interface`, `## Behaviour`, `## Data`, `## Failure modes`, `## Acceptance` |
| `work-item` | `## Objective`, `## Acceptance criteria`, `## Design`, `## Review changelog` |

Layout is `specs/<kind-dir>/<id>-<slug>.md`; the filename stem is the `id` and
the directory must match `kind`, both asserted at ingest. During implementation
a work-item spec also lives in the source repo at `.sdd/spec.md`, gitignored
there.

## 9. Deployment: team instance + optional personal mirrors

The RAG is delivered as a **Docker Compose bundle**, not a bare-metal
install (reference implementation: `deploy/` in this repo). One
`docker compose up` gives the admin:

- **Qdrant** — vector store
- **Neo4j** — graph store for spec edges
- **ingest** — the `sdd-rag-init` job container: clones spec-repo, parses
  frontmatter, chunks/embeds bodies, writes both stores, then exits
- **ingest-scheduler** — the same image on a loop, polling spec-repo hourly (at
  a random minute inside the hour, so several instances don't hit the forge
  together) and re-indexing only when the revision has actually moved. A poll
  costs one `git ls-remote` when nothing changed, which is the common case for
  a low-churn corpus. Interval, jitter, and whether it runs at all are
  configurable; the defaults are the hourly poll described here
- **query API** — the endpoint skills and devs hit (exposed as an MCP
  server), with auth, since a team instance is network-reachable
- **Ollama (optional)** — local embeddings, as a swap-in service inside the
  compose; the alternative is a hosted embeddings endpoint. This is a
  config toggle (`EMBEDDINGS_PROVIDER`), not an architecture fork.

Store choices (Qdrant/Neo4j) are defaults, not commitments — the query API
is the abstraction boundary, so swapping either store changes the compose
file, not the skills.

### 9.1 Two tiers

- **Team instance (authoritative).** Exactly one per team. It is the only
  index that spec write-back targets and the only one `sdd-housekeeping`
  audits. Reachable over the network; query API requires auth.
- **Personal instance (read mirror).** Any dev with the hardware can run
  the same compose bundle locally against the same spec-repo. It is a
  convenience cache — free to be stale, never audited, never a write-back
  target. Nothing in the lifecycle depends on it existing.

Skills are agnostic to which tier they hit: they read a configured RAG
endpoint (team URL by default, `localhost` override for a personal
mirror). Write-back, however, is always a **git push to spec-repo** — the
team index picks it up on its next scheduled poll, and personal mirrors catch
up on theirs. Git is the replication mechanism; indexes are derived state, and
the scheduler is what keeps that derived state from lagging silently.

Because a push is picked up within the hour rather than immediately, the index
is **eventually** consistent with spec-repo by design. `sdd-housekeeping`'s
index-lag check (§7) is what distinguishes normal lag from a failed write: a
revision that stays behind across successive audits is a finding, one that is
behind by minutes is just the schedule.

### 9.2 Admin bootstrap

The admin provides two inputs: the spec-repo **git URL** and a **read
credential** (deploy token / read-only key). Both enter the stack as
Docker secrets or env-injected values — never plaintext in the compose
file. First run: ingest clones spec-repo, builds both stores, exits clean;
the query API is then live for developer and skill requests. A dev
standing up a personal mirror needs the same read credential, so it must
be a credential devs can acquire (scoped read-only), not one locked to the
team deployment.

## 10. Configuration convention

Each source repo using this methodology carries a committed
`sdd.config.yml` at its root, written and verified by `sdd-init` (§4.0):

```yaml
rag:
  endpoint: http://localhost:8080/mcp
  mcp_server: spec-rag          # so the registration can be verified to agree
  poll_interval_seconds: 3600   # what "normal lag" is, for §7 check 1
scm:
  type: gitlab                  # gitlab | github — gitlab is the tested path
  project: group/project
spec_repo:
  url: https://forge.example.com/group/spec-repo.git
```

Three properties are load-bearing:

- **No credentials.** The file is committed. The RAG bearer token lives in the
  MCP registration; forge credentials belong to the forge MCP.
- **The forge is declared, not abstracted.** `scm.type` tells skills which MCP
  to look for and which words to use (MR/`iid` vs. PR/number). GitLab is the
  tested path; on any other value a skill says so rather than quietly assuming
  the semantics match. Declaring it beats both hardcoding — which is what the
  old literal `gitlab:` key did — and a full abstraction nothing has exercised.
- **Every duplicated fact is cross-checked.** `mcp_server` and
  `poll_interval_seconds` exist because the same fact already lived in two
  places (the MCP registration, and the deployment's `.env`) with nothing
  reconciling them. Recording them here gives `sdd-init` and `sdd-housekeeping`
  something to compare against.

The gitignored working state lives under `.sdd/` (spec working file,
scratch). Skills read `sdd.config.yml` first and fail with a clear message
if it's missing — they never guess endpoints.

## 11. Packaging and naming

The methodology is only adopted if it can be installed. Three rules make
the bundle legible on a developer's machine:

1. **One prefix.** Every skill is `sdd-*` (`sdd-spec-advisor`,
   `sdd-implement`, `sdd-housekeeping`, `sdd-rag-init`). A developer
   scanning their installed skills can tell instantly which ones came from
   here, and invoking one by name is unambiguous.
2. **One unit of installation.** The seven skills ship as a single Claude
   Code plugin (`plugins/spec-driven-development/`), with this repo acting
   as its marketplace. They install, update, and uninstall together —
   there is no supported state where a team runs `sdd-spec-advisor` without
   `sdd-housekeeping` watching for the write-backs it is supposed to
   perform. A script (`install.sh`) covers setups that can't use plugins;
   it is a fallback, not a second product.
3. **The same prefix off-skill.** `sdd.config.yml` at the source-repo root
   (§10), `.sdd/` for gitignored working state (§8). Configuration and
   working files are as recognisable as the skills.

The plugin ships the skills, their templates, and a reference copy of the
spec schema — not the RAG stack. `deploy/` (§9) is infrastructure an admin
stands up once per team, so it stays in this repo rather than being
installed onto every developer's machine.

## 12. Open questions (not yet decided)

- **Multi-source-repo mapping**: how a single spec-repo maps to one or many
  source-repos (1:1 vs. shared spec-repo across services) isn't decided.
  The `id` scheme (`SPEC-<issue-iid>`) assumes one GitLab project per
  spec-repo; a shared spec-repo would need project-qualified ids.
- **Embedding model upgrades**: each spec is stamped with
  `embedding_model` at index time, so `sdd-housekeeping` can detect a
  mixed-model index and demand an `sdd-rag-init` rebuild — but the upgrade
  policy itself (who decides, when) is an operator call.
