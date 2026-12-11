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
| Contains | specs — standing design plus one record per work item (§8) | code |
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

**The boundary is about indexing, not about knowledge.** Excluding source from
the corpus does not forbid tooling in the source repo from validating claims
made about it — a source-repo CI job that checks every `source_refs` path still
resolves is squarely on the right side of this line, and is a better place for
that check than a daily audit reaching in from outside.

**Naming.** A spec repo is named for the source repo it describes, with a
`.spec` suffix: `dependably-community` → `dependably-community.spec`. Trivial,
but worth writing down before the sixth adopting repo invents a seventh
convention.

## 2. Work item requirements

### 2.0 Materiality — what actually requires a spec

Not every merged change earns the full ceremony of §3, and pretending otherwise
is how a methodology gets abandoned. The observed equilibrium when everything is
mandatory is **zero specs**: the first adopting repo ran a long stream of merged
MRs and wrote no work-item spec at all, because the only options on offer were
full ceremony or nothing.

So the two obligations are separated, and only the cheaper one is mandatory:

- **Mandatory — the standing-spec amendment.** An MR touching a path in an
  active standing spec's `source_refs` either amends that spec, or records why
  it doesn't. Nothing else. `sdd-spec-review` reports the gap at review time
  (§4.6) and `sdd-housekeeping` catches what got past it (§7.8); a ticketless
  amendment needs no work item at all (§4.2 mode 4).
- **Optional — the `SPEC-<iid>` work-item spec.** Required for
  `work_item_type: feature`, and for any change that makes a decision no
  standing spec covers. Otherwise it is a judgement call the author makes.

This inverts the usual emphasis on purpose. The per-ticket record has real but
modest retrieval value; the standing spec is what someone actually retrieves a
year later, and it is the one that goes quietly wrong. Protecting the
higher-value artifact with the smaller ask is what a real MR stream can sustain.

### 2.1 Spec-readiness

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

This is the full path, for work that clears §2.0's materiality bar. A change
that doesn't still owes the standing-spec amendment — that obligation is
unconditional, and it enters at the review step, not at the top.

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

All carry the `sdd-` prefix and are rendered into a project by `sdd init`
(§11), so it is visible at a glance which skills belong to this methodology and
which are just whatever else the developer has installed.

**Setup is a command, not a skill.** Writing config, rendering skills,
scaffolding a spec repo, and checking that the whole chain works are mechanical
and worth testing, so they live in the CLI — `sdd init`, `sdd doctor`,
`sdd validate`, `sdd update`. What remains a skill is the work that needs
judgement about *content*: what a spec should say, whether a change agrees with
one, what history can honestly support. A health check written as prose cannot
be shown to go red; one written as code can, and that distinction is why the
split falls where it does.

### 4.0 Setup — `sdd init` and `sdd doctor` (CLI)

Every skill refuses to run without `.sddconfig`, so something has to write
it — and, more importantly, has to prove the chain it describes actually works.

`sdd init` writes both halves of the config (§10) — the committed project file
and the developer's own `~/.config/sdd/config`, prompting for the endpoint and
token — renders the skills, adds the `CLAUDE.md` block, gitignores `.sdd/`, and
can scaffold a new spec repo. `sdd doctor` reports each check as PASS / FAIL /
NO SIGNAL and distinguishes failures that manual setup silently merges:
unreachable vs. 401, an endpoint that answers but holds no index, an MCP whose
URL disagrees with your endpoint, an MCP whose *token* disagrees with the
stored one, and an index built from a different repository's revision than the
spec repo `.sddconfig` names.

Neither collects, stores, or repairs **SCM** credentials. They report absence
and point at `claude mcp`; the SCM is the user's relationship, not this
methodology's. The RAG token *is* stored, but only in the developer config at
mode 0600 — never in `.sddconfig`, which is committed and mirrored.
Neither stands up the RAG stack — that is `sdd-rag-init` (§4.4), which verifies
index counts in a way setup deliberately doesn't duplicate.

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
  GraphRAG for explicit relationships (`supersedes`, `depends_on`,
  `references`, `conflicts_with`) between specs.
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
- Serves exactly one project's corpus per stack — a second project gets a second
  stack (own ports, volumes, compose project name, MCP server name), never a
  shared endpoint.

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
- Surveys SCM history and clusters it into *decision*-shaped candidates,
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
- Does not write to the SCM or edit specs. A spec needing amendment is a
  finding and a handoff to `sdd-spec-advisor`.
- Does not review code quality — correctness, security, and performance have
  their own reviewers. This one adjudicates design intent, which is the only
  thing the corpus can speak to.
- Does not report "clean" off degraded retrieval, and does not treat silence in
  the corpus as approval.

It overlaps `sdd-housekeeping`'s unamended-change check (§7.8) on purpose, at a
different moment: review time, when the finding is still a comment, rather than
the next morning, when it is already merged.

## 5. GraphRAG relationship model

Vector similarity alone can't answer "what does this spec depend on" or
"what superseded this." GraphRAG carries explicit edges between specs:

- `supersedes` / `superseded-by`
- `depends_on` / `depended-on-by`
- `references`
- `conflicts_with`
- `implements` — a work-item spec realises part of a standing spec
- `amends` — a work-item spec *changed* a standing spec

Edge targets are **ids**. Not links, not paths — the id is the identity, and the
only authority on where a spec currently lives is the corpus. `sdd format`
projects them into a generated `## Relationships` wikilink block in the body, so
tools that build a graph from `[[wikilinks]]` (Obsidian and the like) can see
the relationships too; the block is machine-owned, excluded from chunking, and
rewritten from `edges:` whenever the two disagree. The model stays canonical and
the projection stays disposable.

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
5. **Mixed embedding models** — indexed specs carrying more than one
   `embedding_model`, which makes similarity scores incomparable across the
   corpus.
6. **Source drift** — a path in a spec's `source_refs` whose last commit in the
   source repo is newer than the spec's own **`reviewed_at`** (§8). The code
   moved and nobody has confirmed the spec since.

   The baseline is deliberately not the spec file's own last commit. That looks
   equivalent and is self-disarming: one repo-wide cosmetic commit resets every
   spec's clock at once and the whole audit goes quiet. This is not
   hypothetical — it happened, and the audit reported clean over a corpus
   containing a spec that was demonstrably wrong.
7. **Broken source ref** — a `source_refs` path that no longer resolves, or a
   `path#Symbol` anchor whose symbol is gone from the file it names. The bare
   path is structurally blind here: the file survives a refactor that moved the
   method the spec is actually about, so nothing complains.
8. **Unamended change** — a merged MR touched a path listed in a standing spec's
   `source_refs`, and no work-item spec asserts an `amends` edge to it.
9. A `components` value not present in spec-repo's `taxonomy.yml`.
10. **Vanished gate** — a name in a spec's `enforced_by` (§8) that appears
    nowhere in the source repo. The spec still claims an invariant is enforced
    by a test that has been deleted or renamed. This one rots in silence:
    removing a compliance test fails nothing.

Checks 6, 7, 8 and 10 read the source repo — `git log`, `git show --stat`, and
grep over the specific files and symbols a spec names. That is read-only, not
indexing: the source corpus is still excluded from RAG (§1), and
`sdd-housekeeping` still writes nothing anywhere.

**Checks 7 and 10 also run as a CI gate**, which is where they belong: they need
a source checkout, so they cannot live in the spec repo's pipeline, and running
them only in a periodic audit means a broken ref is found after the MR that
broke it merged. The *source* repo's pipeline runs

```
sdd validate <spec-checkout> --refs --source .
```

against the corpus, and the grading is deliberate:

| finding | result | why |
|---|---|---|
| `source_refs` path gone | **error** | Unambiguous: the spec describes a file or directory that is not there. |
| `path#Symbol` symbol gone | warning | A legitimate rename looks identical, and must not read as corruption. |
| `enforced_by` name gone | warning | Deleting a test is not always wrong, but it must not be silent. |

`--strict` promotes the warnings, which is how a team opts into treating a
rename as something to reconcile before merge rather than at the next audit.

Scope is standing specs that still claim to be current. A `superseded` or
`withdrawn` spec describes the past on purpose, and a work item records one
change at one moment; holding either to today's tree produces findings nobody
can ever clear, which is how a gate ends up switched off. The run prints how
many specs, refs and gates it examined — a gate pointed at the wrong tree must
not be able to print the same clean line as one that checked everything.

Every check here runs spec → code. Nothing in this list runs code → spec, so it
can report that a spec is stale but never that one is *missing*. That gap is
filled at a different layer: `taxonomy.yml` is the team's own list of subsystems
worth naming, so `sdd validate` reports terms with no spec at all — turning
"what should we write next" into a report rather than a vibe. Corpus-level
informational findings — the taxonomy-coverage checklist — are a third tier:
`sdd validate` prints them as `info` and `--strict` never promotes them, because
they describe the corpus's ambitions, not a defect any MR introduced.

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
enforced_by:                       # gates that make this spec's invariants binding
  - EnvelopeProtectorComplianceTests
edges:
  supersedes: []
  depends_on: []
  references: []
  conflicts_with: []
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

`enforced_by` names the tests and CI gates that make a spec's `## Invariants`
binding. The body already states how each rule is enforced, in prose — but
prose cannot be reported on. Naming the gates makes both failure directions
mechanical: an invariant with no gate (`sdd validate` warns), and a gate deleted
while the spec still claims it (§7 check 10). It is invalid on `kind:
work-item`; the invariant belongs on the standing spec the work item amends.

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
- **ingest** — the `sdd-rag-init` job container: clones spec-repo, calls
  `sdd parse` for the parsed corpus, embeds the chunks it returns, writes both
  stores, then exits. It does **not** parse markdown itself: the format has one
  implementation, in the CLI (§11). That seam matters more than sharing
  validation would, because chunk boundaries decide what actually gets embedded
  — a second parser could warn an author about one boundary while the index used
  another
- **ingest-scheduler** — the same image on a loop, polling spec-repo hourly (at
  a random minute inside the hour, so several instances don't hit the SCM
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

Configuration is split by **ownership**, not by sensitivity. A setting is a
project fact or a developer fact, and the two belong in different files with
different lifecycles.

**Project half — `.sddconfig`, committed at the source repo's root:**

```yaml
scm:
  type: gitlab                  # gitlab | github — gitlab is the tested path
  project: group/project
spec_repo:
  url: https://scm.example.com/group/spec-repo.git
```

**Developer half — `~/.config/sdd/config` (or `$XDG_CONFIG_HOME/sdd/config`),
mode 0600, never committed:**

```yaml
repos:
  group/project:                # keyed by scm.project above
    rag_endpoint: http://localhost:8080/mcp
    mcp_server: spec-rag        # so the registration can be verified to agree
    token: <bearer token>
    poll_interval_seconds: 3600 # what "normal lag" is, for §7 check 1
    spec_repo_url: git@...      # optional: your clone URL for the same corpus
```

Four properties are load-bearing:

- **The committed file holds nothing personal, and no credential.** This is not
  hygiene, it is correctness: `.sddconfig` is reviewed, shared, and on some
  repos mirrored to public GitHub. An endpoint like `http://localhost:8180/mcp`
  is a fact about one laptop, and committing it means every other developer
  edits that line and then has to remember never to commit the edit. A token
  there is simply a published token.
- **Keyed by SCM identity, not path.** `repos.<scm.project>` follows a repo into
  a second checkout, a worktree, or a new machine's different directory layout.
  Each source repo is its own environment: its own endpoint, registration and
  credential, so a developer working across two indexes is a supported case
  rather than a redesign.
- **The SCM is declared, not abstracted.** `scm.type` tells skills which MCP
  to look for and which words to use (MR/`iid` vs. PR/number). GitLab is the
  tested path; on any other value a skill says so rather than quietly assuming
  the semantics match.
- **Every duplicated fact is cross-checked, and the ones that need not exist are
  deleted.** The endpoint and token exist in two places by necessity — the
  developer config and the MCP registration — so `sdd doctor` compares both;
  whichever way they drift, the agent and the CLI authenticate as different
  principals or query different indexes, and the symptom is retrieval that works
  from one and fails from the other. The CLI *version* was a duplicate of the
  second kind. It was recorded in the config as `sdd_version:` so doctor could
  compare it against the running binary — but the generated `CLAUDE.md` block and
  skills already embed the version, so the generated-files check detects any
  version difference by comparing the artefacts themselves. Two checks, one
  signal, and the weaker one was the only reason `sdd update` ever wrote to a
  committed file. Removed in 0.6.0; the pins in CI and the ingest image stay
  explicit and are bumped deliberately, which is what they are for.

The gitignored working state lives under `.sdd/` (spec working file, scratch).
Skills read both halves first and fail with a clear message if either is
missing — they never guess endpoints.

## 11. Packaging and distribution

The methodology is only adopted if it can be installed, and it stays adopted
only if an install cannot silently rot.

**It ships as a CLI**, `@dependably/sdd` on public npm, invoked as `sdd`. The
CLI does the mechanical work — scaffold a spec repo, write and verify
configuration, validate the corpus, render agent instructions — and *generates*
the agent-facing skill files rather than being a plugin for one agent.

That choice is a correction, not a preference. The previous shape was a Claude
Code plugin, and plugin installs are cached per version. The cache sat at
`0.1.0` holding five of seven skills, four of them already stale, while the
plugin manager reported it installed and healthy — and no update could fire,
because the version it would have updated *to* was the one already installed.
The two skills missing were the setup verifier and the pre-merge reviewer: the
two that would have caught it. A package manager solves this problem already;
we should not have been solving it ourselves.

Four rules follow:

1. **One prefix.** Every skill is `sdd-*`, the CLI is `sdd`, the config is
   `.sddconfig` (§10), and gitignored working state is `.sdd/` (§8). A
   developer scanning their tree can tell at a glance what came from here.
2. **One unit of installation.** `npm install -g @dependably/sdd` brings the
   commands and the templates together. There is no supported state where a
   team runs `sdd-spec-advisor` without `sdd-housekeeping` watching for the
   write-backs it is supposed to perform.
3. **Generated files can always be regenerated.** Skills and the `CLAUDE.md` block are
   written by `sdd init` and refreshed by `sdd update`. Anything generated is
   marker-delimited or lives in its own directory, so it can be rewritten or
   removed without touching hand-written content.
4. **The format has exactly one implementation.** The rules live in the CLI;
   the ingest job calls `sdd parse` rather than parsing markdown itself (§9).
   A second implementation would let a warning describe one chunk boundary
   while the index used another — a lie that would be very hard to notice.

The CLI ships the commands, the skill templates, and the spec-repo scaffold —
not the RAG stack. `deploy/` (§9) is infrastructure an admin stands up once per
team, so it stays in the repo rather than on every developer's machine.

## 12. Open questions (not yet decided)

- **Multi-source-repo mapping**: how a single spec-repo maps to one or many
  source-repos (1:1 vs. shared spec-repo across services) isn't decided.
  The `id` scheme (`SPEC-<issue-iid>`) assumes one GitLab project per
  spec-repo; a shared spec-repo would need project-qualified ids.
- **Embedding model upgrades**: each spec is stamped with
  `embedding_model` at index time, so `sdd-housekeeping` can detect a
  mixed-model index and demand an `sdd-rag-init` rebuild — but the upgrade
  policy itself (who decides, when) is an operator call.
