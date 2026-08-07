# Spec-Driven Development on RAG

Specs that stay authoritative, versioned, and machine-retrievable —
decoupled from the code they describe.

Design intent lives in a **dedicated spec repo**, indexed by RAG (vector) +
GraphRAG (relationships). Source code is deliberately **not** indexed: it
churns on every commit, and an agent forced to reason about "what the code
does" and "what the spec says it should do" at the same time does neither
well. GitLab is the system of record for work items and merge requests.

Everything ships under one prefix — seven `sdd-*` skills, one
`sdd.config.yml`, one gitignored `.sdd/` working directory:

| skill | when you use it |
|---|---|
| `sdd-init` | **start here** — point a repo at the RAG and verify the whole chain works |
| `sdd-spec-advisor` | a work item is opened, review comments land, or an issue closes |
| `sdd-implement` | a validated work item has a spec and the code needs writing |
| `sdd-spec-review` | reviewing an MR/PR — does the change agree with the specs? |
| `sdd-backfill` | seeding a new spec repo, or filling gaps — reconstructs specs from forge history |
| `sdd-housekeeping` | daily — audit spec-repo vs. the index vs. closed issues |
| `sdd-rag-init` | first-time index bootstrap, or a full rebuild |

Read [METHODOLOGY.md](METHODOLOGY.md) for the model these skills enforce.
This page is how you get running.

---

## What you need first

| | why |
|---|---|
| Claude Code | hosts the skills |
| A **spec repo** (git) | the only RAG corpus; ADRs, architecture, designs, work-item specs |
| GitLab access | issues and MRs — the GitLab MCP server, or the `glab` CLI as fallback |
| Docker + Compose | only for whoever stands up the RAG stack |

You do **not** need Docker to install the skills. If a teammate already runs
the team RAG, you need its URL and token — nothing more.

---

## 1. Install the skills

The skills ship as a Claude Code plugin, so they install, update, and
uninstall as one bundle.

```bash
git clone https://github.com/<your-org>/spec-driven-development.git
```

Then, inside Claude Code:

```
/plugin marketplace add ./spec-driven-development
/plugin install spec-driven-development@sdd
```

Or point the marketplace straight at the remote and skip the clone (you'll
still want the clone if you're the one deploying the RAG stack):

```
/plugin marketplace add <your-org>/spec-driven-development
/plugin install spec-driven-development@sdd
```

**Verify:** `/plugin` shows `spec-driven-development` installed, and the seven
`sdd-*` skills are now available in any repo.

<details>
<summary>No plugins? Install the skills directly instead.</summary>

`./install.sh` copies the seven skills into `~/.claude/skills/` (or, with
`--project`, into `.claude/skills/` of the repo you run it from):

```bash
./install.sh              # personal — all repos
./install.sh --project    # this repo only
./install.sh --uninstall  # remove them again
```

The trade-off is that you update them by re-running the script, and
`${CLAUDE_PLUGIN_ROOT}` references inside the skills resolve to the install
directory rather than a managed plugin root — the script rewrites them so
templates and reference files still resolve.
</details>

## 2. Stand up the RAG (once per team)

Skip this if your team already has one — get the endpoint URL and bearer
token from whoever runs it and go to step 3.

The stack is a Docker Compose bundle: Qdrant (vectors), Neo4j (spec edges),
an ingest job, and a query API exposed over MCP. Full walkthrough in
[deploy/README.md](deploy/README.md); the short version:

```bash
cd deploy
cp .env.example .env                                    # SPEC_REPO_URL, EMBEDDING_MODEL, NEO4J_PASSWORD
mkdir -p secrets
printf '%s' '<read-only-deploy-token>' > secrets/spec_repo_token
printf '%s' "$(openssl rand -hex 32)"  > secrets/query_api_token
touch secrets/embeddings_api_key                        # only if EMBEDDINGS_PROVIDER=openai

docker compose --profile ollama up -d
docker compose exec ollama ollama pull nomic-embed-text
docker compose run --rm ingest                          # clone, embed, index, verify
```

Ingest verifies before it declares success — file count == vector count ==
graph count, plus a smoke retrieval — and exits non-zero if they disagree. A
partial index that reports success is exactly the drift `sdd-housekeeping`
exists to catch.

Prefer to be walked through it: ask Claude to run **`sdd-rag-init`**.

Any developer can run the same bundle locally as a **personal mirror** — a
read cache, free to be stale, never a write-back target, never audited.

## 3. Configure a source repo — `sdd-init`

In each repo that follows the methodology, ask Claude to run **`sdd-init`**.
It asks one question — connect to an existing RAG, or stand one up? — and then
does the rest: registers the RAG MCP server, writes `sdd.config.yml`, gitignores
`.sdd/`, and runs a preflight that reports every check as PASS / FAIL / NO
SIGNAL.

The preflight is the point. It separates failures that manual setup silently
merges:

- **unreachable** vs **401** — different problems, different fixes;
- an MCP whose URL **disagrees with `rag.endpoint`** — otherwise you query the
  team instance while `sdd-housekeeping` believes it's auditing a mirror;
- an endpoint that answers but holds **no index**;
- whether the **forge** MCP is connected.

`sdd-init` never touches forge credentials — it reports what's missing and
points at `claude mcp`. Re-running it is safe and becomes a pure verification
pass, so it doubles as the answer to "why do the skills say this repo isn't
configured?"

<details>
<summary>What it writes, if you'd rather do it by hand.</summary>

```yaml
rag:
  endpoint: http://localhost:8080/mcp
  mcp_server: spec-rag
  poll_interval_seconds: 3600
scm:
  type: gitlab            # gitlab is the tested path
  project: group/project
spec_repo:
  url: https://forge.example.com/group/spec-repo.git
```

```bash
claude mcp add --transport http spec-rag http://<rag-host>:8080/mcp \
  -H "Authorization: Bearer <token-from-secrets/query_api_token>"
echo '.sdd/' >> .gitignore
git add sdd.config.yml .gitignore && git commit -m "Adopt spec-driven development"
```

You'll also want the GitLab MCP registered — `sdd-spec-advisor` reads issues and
writes MR descriptions through it. Without it the skills fall back to `glab`;
without either they stop and say so rather than guessing.
</details>

`sdd.config.yml` is committed and holds **no credentials** — the RAG token lives
in the MCP registration. `.sdd/` is never committed; it's the spec's temporary
home during implementation.

## 4. Run a work item through it

```
issue opened  →  sdd-spec-advisor   validate shape, retrieve related specs, draft .sdd/spec.md
              →  sdd-implement      branch, tests from acceptance criteria, code
              →  sdd-spec-advisor   render spec into the MR description
              →  (reviewing)        sdd-spec-review  does the change agree with the specs?
              →  (review comments)  sdd-spec-advisor regenerates spec + description, with a changelog entry
              →  issue closed       sdd-spec-advisor commits the spec to spec-repo, amends what it changed
              →  daily              sdd-housekeeping confirms the write-back and checks for drift
```

`sdd-spec-review` is the human-invoked gate on an MR: it checks the diff against
the work item's acceptance criteria and against the standing specs, and reports.
It writes nothing to the forge — you post what's worth posting. Running it
before merge is what stops a change quietly invalidating an architecture spec;
`sdd-housekeeping` would only catch that the next morning.

Invoke a skill by name (`/sdd-spec-advisor`) or just describe the task —
"draft the spec for issue 412", "audit the spec repo for drift".

Two things the flow depends on, both enforced by the skills:

- **A work item that isn't spec-ready gets bounced, not guessed at.** It
  needs a type (bug/task/feature), one testable objective, acceptance
  criteria as a checklist, a user statement, and — for bugs — steps to
  reproduce with expected vs. actual.
- **The spec is never silently overwritten.** Each review iteration appends
  to a changelog, so the diff trail survives.

---

## Layout

```
METHODOLOGY.md                        the methodology in full
plugins/spec-driven-development/      the plugin — skills, templates, reference
deploy/                               the RAG stack (Compose bundle)
install.sh                            fallback installer for non-plugin setups
.claude-plugin/marketplace.json       makes this repo installable as a marketplace
```

## Updating

Refresh the marketplace, then update the plugin from the `/plugin` menu:

```
/plugin marketplace update sdd
```

> **Editing a skill? Bump `version` in `plugins/spec-driven-development/.claude-plugin/plugin.json`.**
> Installs are cached per version (`~/.claude/plugins/cache/sdd/spec-driven-development/<version>/`),
> so an edit without a bump leaves every installed user on the old copy with no
> signal that anything changed — and no update will ever fire, because the
> version it would update *to* is the one they already have. This has bitten
> this repo once already: two skills were missing and four were stale while
> `/plugin` reported the plugin installed and healthy. To verify:
>
> ```bash
> diff -r ~/.claude/plugins/cache/sdd/spec-driven-development/<version>/skills \
>         plugins/spec-driven-development/skills
> ```

New specs land in the index by re-running ingest
(`docker compose run --rm ingest`) — every run is a full re-ingest, since the
corpus is small and low-churn by design. Git is the replication mechanism;
indexes are derived state.
