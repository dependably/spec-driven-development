# Spec-RAG deployment

Reference implementation of METHODOLOGY.md §9. One compose bundle, two
tiers: the **team instance** (authoritative, network-reachable, token-auth)
and any number of **personal mirrors** (localhost, free to be stale).

## Admin bootstrap (team instance)

Inputs you need: the spec-repo git URL and a **read-only** deploy token.

```bash
cp .env.example .env          # fill in SPEC_REPO_URL, EMBEDDING_MODEL, NEO4J_PASSWORD
mkdir -p secrets
printf '%s' '<deploy-token>'      > secrets/spec_repo_token
printf '%s' "$(openssl rand -hex 32)" > secrets/query_api_token
touch secrets/embeddings_api_key  # fill only if EMBEDDINGS_PROVIDER=openai
```

`secrets/` and `.env` are gitignored — credentials never enter the repo.

```bash
docker compose --profile ollama up -d        # stores + query API + local embeddings
docker compose exec ollama ollama pull nomic-embed-text
docker compose run --rm ingest               # clone, embed, index, verify
```

Ingest prints a verification report (file count == vector count == graph
count, plus a smoke retrieval) and exits non-zero if anything is off — a
partial index that reports success is exactly the drift `sdd-housekeeping`
exists to catch. When it passes, hand developers:

- the query endpoint: `http://<host>:8080/mcp`
- the bearer token from `secrets/query_api_token`

Developers register it with Claude Code:

```bash
claude mcp add --transport http spec-rag http://<host>:8080/mcp \
  -H "Authorization: Bearer <token>"
```

and set `rag.endpoint` in each source repo's `.sddconfig`.

## Re-ingest (new specs landed in spec-repo)

`docker compose up -d` starts an **ingest-scheduler** that does this for you:
one poll per hour, at a random minute inside the hour.

```bash
docker compose logs -f ingest-scheduler     # what it's doing and when it runs next
docker compose run --rm ingest              # index a push right now, don't wait
```

A poll is nearly free when nothing changed: ingest asks the remote for its HEAD
with a single `git ls-remote` and exits without cloning or embedding if the
index is already at that revision. Only a moved revision costs a re-embed.

| variable | default | purpose |
|---|---|---|
| `INGEST_SCHEDULE_ENABLED` | `true` | `false` parks the container without removing it |
| `INGEST_INTERVAL_SECONDS` | `3600` | one poll per window |
| `INGEST_JITTER_SECONDS` | `3600` | random offset inside the window; clamped to the interval, so there is still exactly one poll per window. `0` = poll on the boundary |
| `INGEST_RUN_ON_START` | `false` | poll once at container start instead of waiting |
| `SDD_BIN` | `sdd` | how to invoke the spec-format CLI (see below) |

The jitter exists so that several personal mirrors pointed at the same SCM
don't all fetch on the minute.

Every run is a full re-ingest of both stores — the corpus is small and low-churn
by design, so there's no incremental bookkeeping to drift. A Neo4j-held advisory
lock keeps a scheduled poll and a manual run from rebuilding on top of each
other; the second one logs `Another ingest is in progress` and exits. The lock
goes stale after 30 minutes so a killed container can't wedge the schedule.

## Where the spec format lives

Ingest does not parse markdown. It clones, calls `sdd parse --json <checkout>`
and indexes exactly the specs and chunks that come back. The format rules —
frontmatter validation, the H2 chunk boundary, the 3000-character cap — live in
the `@dependably/sdd` CLI and nowhere else, because chunk boundaries decide what
gets embedded and `sdd validate` warns authors about exactly those boundaries. A
second implementation here would let the warning describe one boundary while the
index used another.

The image installs a **pinned** version of the CLI; a floating one could change
the format rules under a running index. `SDD_BIN` says how to invoke it, so a
development build works too:

```bash
SDD_BIN="node /opt/sdd/dist/cli.js" docker compose run --rm ingest
```

If the CLI is missing, ingest fails before it takes the lock. There is no
fallback — falling back to a second parser is the drift this seam removes.

What the CLI reports, ingest acts on:

| CLI result | ingest |
|---|---|
| parse errors (`exit 1`) | refuses to write; exits 2 with the findings — a partial index is drift |
| warnings (policy gaps, oversized sections, undeclared prose mentions) | printed, then indexed anyway; taking retrieval offline over a missing `reviewed_at` is worse than the gap. Spec-repo CI (`sdd validate --strict`) is the gate |
| info (taxonomy terms with no spec at all) | ignored — a corpus-level checklist, never a defect in any spec, and never a gate even under `sdd validate --strict`: it names work nobody has started, which no MR can be asked to clear |
| no specs yet, `specs/` present | clean no-op, exit 0 — a freshly scaffolded spec repo has not done anything wrong |
| no `specs/` or no `taxonomy.yml` (`exit 2`) | fatal; that repo is malformed, not empty |

## Full rebuild (sdd-rag-init escalation)

For embedding-model changes, schema changes, or an `sdd-housekeeping` finding
that incremental trust is gone:

```bash
FULL_REBUILD=true docker compose run --rm ingest
```

## Personal mirror

Same bundle on a dev machine. Needs the same read-only spec-repo token
(it's scoped read-only precisely so devs can hold it):

```bash
cp .env.example .env                          # ALLOW_ANONYMOUS=true is OK here
printf '%s' '<deploy-token>' > secrets/spec_repo_token
touch secrets/query_api_token secrets/embeddings_api_key
docker compose --profile ollama up -d
docker compose run --rm ingest                # re-run whenever you want to catch up
```

Point your local `.sddconfig` at `http://localhost:8080/mcp`. A mirror
is a read cache: never a write-back target, never audited by `sdd-housekeeping`.

## MCP tools exposed

| tool | purpose |
|---|---|
| `search_specs(query, limit, kind, status, component, include_retired)` | vector retrieval; excludes superseded/withdrawn by default |
| `get_spec(spec_id)` | full spec + in/out edges |
| `traverse(spec_id, edge_types, depth)` | GraphRAG walk (SUPERSEDES, DEPENDS_ON, REFERENCES, CONFLICTS_WITH, IMPLEMENTS, AMENDS) |
| `index_status()` | revision/model/counts — `sdd-housekeeping`'s audit surface |

Plus `GET /health` for liveness.
