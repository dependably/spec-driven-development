# spec-driven-development plugin

Seven skills, one prefix. Each owns exactly one surface, and the **don'ts** in
each skill are load-bearing — the whole point of splitting them is to keep
one from drifting into another's job.

| skill | owns | writes to |
|---|---|---|
| `sdd-init` | one-time setup: config, the RAG MCP registration, and a preflight that proves the chain works | `sdd.config.yml`, `.gitignore`, MCP registration |
| `sdd-spec-advisor` | the spec, its whole life: validate → draft → MR description → review iterations → write-back | `.sdd/spec.md`, MR description, spec-repo |
| `sdd-spec-review` | judging one MR/PR against the corpus before it merges | nothing — reports only |
| `sdd-implement` | the code change for one work item, against a spec that already exists | source repo only |
| `sdd-backfill` | reconstructing specs retroactively from commits, MRs, and closed issues | evidence-bound drafts, never `active` |
| `sdd-housekeeping` | daily drift audit of spec-repo vs. the index vs. closed GitLab issues | a drift report — nothing else |
| `sdd-rag-init` | bootstrap or full rebuild of the RAG + GraphRAG index | the index |

Start with `sdd-init`. Every other skill stops with "this repo isn't configured"
until it has run, and re-running it is a pure verification pass.

Boundaries worth knowing before you invoke anything:

- `sdd-spec-review` reports and writes nothing — not to the forge, not to specs.
  `sdd-spec-advisor` stays the only skill on the MR surface.
- `sdd-init` never handles forge credentials. It checks whether the forge MCP is
  connected and says so; configuring it is `claude mcp`'s job.

- `sdd-implement` never edits the spec or the MR description. When
  implementation reveals the spec is wrong, it stops and hands the change to
  `sdd-spec-advisor`.
- `sdd-housekeeping` reports; it never self-heals. A missed write-back is a
  finding for a human, not something to paper over.
- `sdd-rag-init` is an escalation, never a schedule. Daily incremental
  checking is `sdd-housekeeping`'s job.
- The spec is never committed to the source repo. It lives there as
  gitignored `.sdd/spec.md` during implementation, as the MR description
  during review, and permanently in spec-repo at `specs/work-items/SPEC-<iid>-<slug>.md`.

## Requirements

- A `sdd.config.yml` at the root of each source repo — start from
  `templates/sdd.config.yml`. Skills stop with a clear message if it's
  missing; they never guess endpoints.
- A running RAG stack (`deploy/` in the spec-driven-development repo),
  registered as an MCP server.
- GitLab access: the GitLab MCP server, or the `glab` CLI as fallback.

Degraded modes are explicit, not silent: with the RAG endpoint down,
`sdd-spec-advisor` drafts without retrieval and says so; a check
`sdd-housekeeping` couldn't run is reported as NO SIGNAL, never as a pass.

## Reference

- `reference/spec-schema.md` — spec frontmatter, edge model, work-item
  preconditions.
- `templates/sdd.config.yml` — the per-source-repo config skills read first.
- `METHODOLOGY.md` in the spec-driven-development repo — the full
  methodology these skills enforce, including the RAG deployment (`deploy/`).
