# Spec-Driven Development on RAG

A methodology for keeping engineering specs authoritative, versioned, and
machine-retrievable — decoupled from the source code they describe — using a
RAG (vector) + GraphRAG (relationship) index over a dedicated spec repository,
with GitLab as the system of record for work items and merge requests.

## 1. Core principle: two repos, one boundary

| | spec-repo | source-repo(s) |
|---|---|---|
| Contains | specs (design docs, one per work item) | code |
| Git-tracked | yes | yes |
| Indexed by RAG | **yes — the only corpus** | no |
| Rate of change | low, deliberate | high, continuous |
| Touched by | `spec-advisor`, `housekeeping`, `rag-init` | `work-item-implementation` |

Source is excluded from the index by design, not oversight:

- **Churn.** Source changes on every commit; indexing it would mean
  near-continuous re-indexing for a corpus that isn't what agents actually
  need to reason about design intent.
- **Concern separation.** An agent that has to reason about both "what the
  code currently does" and "what the spec says it should do" is spread thin
  across two different kinds of retrieval (semantic-over-prose vs.
  structural-over-code). Splitting them lets `spec-advisor` specialize in
  spec relationships and `work-item-implementation` specialize in applying a
  fixed spec to a codebase, using normal code-reading tools rather than RAG.

`work-item-implementation` may read source directly (grep/read/etc.) but has
no write access to the RAG index and does not trigger re-indexing.

## 2. Work item requirements

A work item is not spec-ready until it declares:

- **Type**: `bug` | `task` | `feature`
- **Objective goal**: a single, testable statement of what "done" means
- **Acceptance criteria**: a checklist, not prose
- **User statement**: who wants this and why (user story form is fine)
- **If `bug`**: steps to reproduce, expected vs. actual behavior

`spec-advisor` validates this shape before drafting a spec. A work item
missing required fields is bounced back to the author with the specific gaps
named — it is not silently patched or guessed at, because a guessed
objective is worse than no spec.

## 3. Lifecycle

```
GitLab issue opened
       │  (type, goal, acceptance criteria, [repro steps])
       ▼
spec-advisor: validate shape → reject with gaps, or proceed
       │
       ▼
spec-advisor: retrieve related specs (RAG + GraphRAG over spec-repo)
       │
       ▼
spec-advisor: draft spec → local file, GIT-IGNORED in source-repo
       │
       ▼
work-item-implementation: implement in source-repo against the spec
       │  (read-only RAG access for context; no source indexing)
       ▼
spec-advisor: render spec into the MR description (GitLab MCP)
       │
       ▼
   author + reviewers iterate via MR comments
       │
       ▼
spec-advisor: regenerate spec / MR description from comment deltas
       │  (loop until MR approved)
       ▼
MR merged, issue closed
       │
       ▼
spec-advisor: write final spec into spec-repo (git commit) + push to RAG/GraphRAG index
       │
       ▼
housekeeping (daily): confirm write-back happened, check drift, re-verify index
```

The spec is *never* committed into source-repo — it lives there only as a
gitignored working file during implementation, and as the MR description
(GitLab-hosted, not filesystem) during review. Its permanent home is
spec-repo, written back exactly once per closed work item, at close time.

## 4. Skills

Each skill is defined with explicit **does** and **don'ts** — the don'ts are
load-bearing, not boilerplate, since the whole point of splitting skills is
to keep each one from drifting into another's job.

### 4.1 `work-item-implementation`

**Does**
- Reads the validated work item + its drafted spec.
- Implements the change in source-repo.
- Reads RAG/GraphRAG (read-only) for context on related prior specs when the
  spec itself references or supersedes something.
- Flags to `spec-advisor` when implementation reveals the spec is wrong or
  incomplete (spec drift discovered mid-build), rather than silently
  diverging from it.

**Don'ts**
- Does not write to the spec-repo or the RAG/GraphRAG index.
- Does not edit the spec file directly — spec edits go back through
  `spec-advisor` so retrieval-relationship metadata stays consistent.
- Does not open or edit the MR description directly — that's
  `spec-advisor`'s surface.
- Does not trigger re-indexing.

### 4.2 `spec-advisor` (RAG + GraphRAG)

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

### 4.3 `housekeeping` (daily)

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
  missing write-back is a flagged finding for a human/`spec-advisor`
  follow-up, not something `housekeeping` papers over.
- Does not touch source-repo.
- Does not re-run a full `rag-init` rebuild as its default remediation —
  that's a separate, deliberate action (§4.4), not a daily habit.

### 4.4 `rag-init`

**Does**
- Bootstraps or fully rebuilds the RAG + GraphRAG index from spec-repo, from
  a clean or corrupted state.
- Used on first setup, after a schema/embedding-model change, or when
  `housekeeping` reports drift severe enough that incremental repair isn't
  trustworthy.

**Don'ts**
- Does not run automatically/daily — full rebuilds are explicit,
  operator-triggered actions, distinct from `housekeeping`'s incremental
  drift checks.
- Does not touch source-repo or GitLab.

## 5. GraphRAG relationship model

Vector similarity alone can't answer "what does this spec depend on" or
"what superseded this." GraphRAG carries explicit edges between specs:

- `supersedes` / `superseded-by`
- `depends-on` / `depended-on-by`
- `references`
- `conflicts-with`

`spec-advisor` is responsible for asserting these edges when it drafts or
finalizes a spec — they are not inferred automatically by `rag-init`, which
only indexes what's already committed to spec-repo (including whatever
edge metadata specs carry, e.g. frontmatter).

## 6. GitLab integration surface

All SCM interaction goes through the GitLab MCP:

- Issue read (work item description, type/labels, comments)
- MR description read/write (spec-advisor only)
- MR comment read (drives regeneration)
- Issue/MR close-state read (drives write-back trigger and housekeeping audit)

`work-item-implementation` reads issues but does not write to GitLab.
`housekeeping` reads closed issues/MRs but does not write to GitLab (it
reports; remediation writes go through `spec-advisor`).

## 7. Alignment & drift, defined

"Drift" for `housekeeping` purposes means any of:

1. A spec-repo commit exists but isn't reflected in the index (index lag or
   failed write).
2. A closed GitLab issue has no corresponding spec-repo write-back at all.
3. An indexed spec's GraphRAG edges reference a spec that no longer exists
   or was renamed (broken edge).
4. A spec file in spec-repo with no corresponding GitLab issue reference
   (orphaned spec — unclear provenance).

Each is reported as a distinct, named finding — "alignment" is a report
category, not a single boolean.

## 8. Spec file schema

Every spec in spec-repo is a Markdown file with YAML frontmatter. The
frontmatter is what `rag-init` and `spec-advisor` parse for GraphRAG edges;
the body is what gets embedded for vector retrieval.

```yaml
---
id: SPEC-<gitlab-issue-iid>        # stable key; GraphRAG node id
title: <short title>
type: bug | task | feature
status: draft | in-review | final
issue: <gitlab issue URL>
mr: <gitlab MR URL>                 # set once the MR exists
embedding_model: <model id>         # stamped at index time by rag-init
edges:
  supersedes: []                    # list of SPEC-ids
  depends-on: []
  references: []
  conflicts-with: []
---

## Objective
## Acceptance criteria
## Design
## Review changelog                  # appended by spec-advisor per iteration
```

During implementation the same file lives in the source repo at
`.sdd/spec.md`, and `.sdd/` is gitignored there. Its committed home in
spec-repo is `specs/SPEC-<iid>.md`.

## 9. Deployment: team instance + optional personal mirrors

The RAG is delivered as a **Docker Compose bundle**, not a bare-metal
install (reference implementation: `deploy/` in this repo). One
`docker compose up` gives the admin:

- **Qdrant** — vector store
- **Neo4j** — graph store for spec edges
- **ingest** — the `rag-init` job container: clones spec-repo, parses
  frontmatter, chunks/embeds bodies, writes both stores, then exits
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
  index that spec write-back targets and the only one `housekeeping`
  audits. Reachable over the network; query API requires auth.
- **Personal instance (read mirror).** Any dev with the hardware can run
  the same compose bundle locally against the same spec-repo. It is a
  convenience cache — free to be stale, never audited, never a write-back
  target. Nothing in the lifecycle depends on it existing.

Skills are agnostic to which tier they hit: they read a configured RAG
endpoint (team URL by default, `localhost` override for a personal
mirror). Write-back, however, is always a **git push to spec-repo** — the
team index picks it up via ingest, and personal mirrors catch up whenever
their owner re-runs ingest. Git is the replication mechanism; indexes are
derived state.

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
`sdd.config.yml` at its root:

```yaml
rag:
  endpoint: https://team-rag.internal:8080   # override: http://localhost:8080
gitlab:
  project: group/project
spec_repo:
  url: git@gitlab.internal:group/spec-repo.git
```

The gitignored working state lives under `.sdd/` (spec working file,
scratch). Skills read `sdd.config.yml` first and fail with a clear message
if it's missing — they never guess endpoints.

## 11. Open questions (not yet decided)

- **Multi-source-repo mapping**: how a single spec-repo maps to one or many
  source-repos (1:1 vs. shared spec-repo across services) isn't decided.
  The `id` scheme (`SPEC-<issue-iid>`) assumes one GitLab project per
  spec-repo; a shared spec-repo would need project-qualified ids.
- **Embedding model upgrades**: each spec is stamped with
  `embedding_model` at index time, so `housekeeping` can detect a
  mixed-model index and demand a `rag-init` rebuild — but the upgrade
  policy itself (who decides, when) is an operator call.
