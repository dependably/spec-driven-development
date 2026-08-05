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
partial index that reports success is exactly the drift housekeeping
exists to catch. When it passes, hand developers:

- the query endpoint: `http://<host>:8080/mcp`
- the bearer token from `secrets/query_api_token`

Developers register it with Claude Code:

```bash
claude mcp add --transport http spec-rag http://<host>:8080/mcp \
  -H "Authorization: Bearer <token>"
```

and set `rag.endpoint` in each source repo's `sdd.config.yml`.

## Re-ingest (new specs landed in spec-repo)

```bash
docker compose run --rm ingest
```

Every run is a full re-ingest — the corpus is small and low-churn by
design, so there's no incremental bookkeeping to drift.

## Full rebuild (rag-init escalation)

For embedding-model changes, schema changes, or a housekeeping finding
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

Point your local `sdd.config.yml` at `http://localhost:8080/mcp`. A mirror
is a read cache: never a write-back target, never audited by housekeeping.

## MCP tools exposed

| tool | purpose |
|---|---|
| `search_specs(query, limit, type, status)` | vector retrieval over spec bodies |
| `get_spec(spec_id)` | full spec + in/out edges |
| `traverse(spec_id, edge_types, depth)` | GraphRAG walk (SUPERSEDES, DEPENDS_ON, REFERENCES, CONFLICTS_WITH) |
| `index_status()` | revision/model/counts — housekeeping's audit surface |

Plus `GET /health` for liveness.
