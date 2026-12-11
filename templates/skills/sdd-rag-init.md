---
name: sdd-rag-init
description: Bootstrap or fully rebuild the RAG + GraphRAG index from spec-repo — first-time setup of the Docker Compose stack, embedding-model changes, or drift severe enough that incremental repair isn't trustworthy. Deliberate operator action, never a scheduled job.
---

# sdd-rag-init

You stand up (or wipe and rebuild) an index from spec-repo. This is a
deliberate, operator-triggered action — confirm before destroying an
existing index.

**One stack serves one project's corpus.** The compose bundle indexes a single
spec repo into a single Qdrant collection and Neo4j database, and nothing in the
query API namespaces by project — point two projects' `sdd init` at one endpoint
and the second project retrieves the first project's specs, silently. To serve a
second project from the same host, run a second stack: its own compose project
name (`docker compose -p <project>-rag`), its own host ports, its own volumes,
and a distinct MCP server name per source repo (`sdd init --mcp-server <name>`).
`sdd doctor` compares the index's ingested revision against the spec repo named
in `.sddconfig`, which is what catches a wrong-corpus endpoint after the fact.

## Inputs (ask if not provided)

- Spec-repo **git URL** and a **read credential** (deploy token /
  read-only key). The credential enters the stack as a Docker secret or
  env-injected value — never written into a compose file, committed file,
  or shell history in plaintext.
- Target tier: **team instance** (authoritative, network-exposed, auth on
  the query API) or **personal mirror** (localhost, same bundle).
- Embeddings provider: local Ollama container or hosted endpoint
  (`EMBEDDINGS_PROVIDER` toggle).

## First-time setup

1. Stand up the compose bundle: `deploy/` in the spec-driven-development
   repo (Qdrant, Neo4j, ingest job, query API; Ollama via
   `--profile ollama` for local embeddings). If the operator doesn't have
   that repo checked out, have them clone it — the CLI ships the skills,
   not the stack. Follow its `deploy/README.md`, including the secrets
   setup. The ingest job is `docker compose run --rm ingest`;
   `FULL_REBUILD=true` wipes first.
2. Run the ingest job: clone spec-repo with the read credential, then for
   every `specs/*.md` — parse frontmatter (id, type, status, edges), chunk
   and embed the body into Qdrant, write the node and its edges into
   Neo4j, and stamp `embedding_model` with the model actually used.
3. Verify before declaring success: spec file count == indexed count ==
   graph node count; every edge resolves; a smoke retrieval query returns
   a known spec. Report the numbers — "ingest exited 0" is not
   verification.
4. Hand each developer the query endpoint URL and bearer token. They register
   it as an MCP server and store it with `sdd init`, which writes it to their
   own `~/.config/sdd/config` (mode 0600). It does **not** go in `.sddconfig`:
   that file is committed and, on some repos, mirrored publicly.

## Full rebuild

1. Confirm with the operator, naming what triggers a rebuild: embedding
   model change, schema change, or an `sdd-housekeeping` finding that
   incremental repair can't be trusted (e.g. mixed embedding models).
2. Wipe both stores (Qdrant collection, Neo4j database) — not the compose
   volumes wholesale unless corrupted.
3. Re-run ingest and the same verification as first-time setup.

## Don'ts

- Don't run automatically or on a schedule — incremental drift checking is
  `sdd-housekeeping`'s job; you are the escalation, not the habit.
- Don't point a second project at an existing stack — one stack, one corpus.
  Stand up a separate stack (own compose project name, ports, volumes, MCP
  server name) instead.
- Don't touch source repos or GitLab.
- Don't index anything but spec-repo — source is excluded from the corpus
  by design.
- Don't rebuild a personal mirror to fix a team-index finding, or vice
  versa — the tiers are independent.
- Don't proceed past a failed verification count — a partially-ingested
  index that reports success is exactly the drift `sdd-housekeeping` exists to
  catch.
