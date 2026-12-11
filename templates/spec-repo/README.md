# <source-repo>.spec

Design intent for the source repo this spec repo is named after — architecture,
decision records, feature designs, and the per-work-item spec record. **No source
code, ever.**

This repo is the corpus a RAG + GraphRAG index is built from, so that agents and
humans working on the source repo can retrieve *why* the system is the way it is,
not just what it currently does. It is separate from the source repo on purpose:
source churns on every commit, design does not, and an index that re-embeds on
every commit is one nobody trusts.

Methodology: [spec-driven-development][sdd]. Format: [CONVENTIONS.md](CONVENTIONS.md).

## Layout

```
CONVENTIONS.md      the format — frontmatter envelope, per-kind body shapes, edge semantics
taxonomy.yml        controlled vocabulary for components:
specs/adr/          ADR-<slug> — decisions, with context and consequences
specs/architecture/ ARCH-<slug> — standing architecture, edited in place forever
specs/design/       DESIGN-<slug> — feature and component designs
specs/work-items/   SPEC-<iid> — one per work item, written once at close
```

## Before the first spec

**Fill in `taxonomy.yml`.** It ships as a prompt, not a default: ingest rejects
any `components` value not listed there, so whatever is in that file becomes the
vocabulary every spec is tagged with. A generic term set gets baked into the
corpus before anyone notices it was wrong, and re-tagging afterwards is an MR
against every spec.

An empty `specs/` tree is a legitimate state. Nothing is seeded here on purpose —
invented content in a spec corpus is exactly what this methodology exists to
prevent.

## Adding a spec

1. Pick the `kind` and put the file in the matching directory, named for its
   `id`. Standing specs use slugs, not numbers — nothing to allocate, so nothing
   to collide when two people branch in the same week
   ([why](CONVENTIONS.md#2-files-and-layout)).
2. Copy the frontmatter envelope from
   [CONVENTIONS.md §1](CONVENTIONS.md#1-frontmatter-envelope) and fill it in.
   `components` must come from `taxonomy.yml`.
3. Use the required H2s for that kind
   ([§4](CONVENTIONS.md#4-body-shapes)). They are the retrieval units — the
   ingester chunks on `## `.
4. List `source_refs` — the files that would make this spec *wrong* if they
   changed. This is what the daily drift audit watches.
5. Run the validator before you push:

   ```bash
   npx --yes @dependably/sdd validate . --strict
   ```

   CI runs the same command on every MR. Catching it here means the error is
   named to the line on your own branch instead of taking the corpus offline.
6. Branch `feat|fix|chore/<slug>`, open an MR. Same convention as the source
   repo; `main` is protected — and make the pipeline blocking too (GitLab:
   **Pipelines must succeed**), or the validate job is advisory only.

For work-item specs this is automated: the `sdd-spec-advisor` skill drafts,
iterates, and writes back at issue close.

## What does not belong here

- **Runbooks and operator docs** — they ship with the product, so they live in
  the source repo's `docs/`.
- **Machine-generated reference** (e.g. `api-surface.md`) — regenerate it, don't
  index a snapshot.
- **One-off review and audit output** — a point-in-time finding belongs in the
  issue tracker. It becomes a spec only if it changes a decision, and then it is
  an ADR.

The line is: *would this still be true in a year, and does it explain a choice?*
If not, it is not a spec.

## Indexing

The index is derived state — git is the replication mechanism. Pushing to `main`
is the write; ingest picks it up.

The stack polls this repo on an interval (at a random minute, so mirrors don't
stampede the SCM) and re-indexes only when the revision has actually moved.
To index a push immediately instead of waiting:

```bash
docker compose run --rm ingest    # from the spec-driven-development deploy/ bundle
```

Ingest hard-fails on missing frontmatter, unknown `components`, a filename that
disagrees with its `id`, a `kind` that disagrees with its directory, duplicate
ids, a half-stated supersession, or a count mismatch between the two stores. A
partial index that reports success is worse than no index.

Retrieval excludes `superseded` and `withdrawn` specs by default — similarity
search has no sense of recency, so a replaced idea would otherwise compete with
the one that replaced it.

[sdd]: https://github.com/dependably/spec-driven-development
