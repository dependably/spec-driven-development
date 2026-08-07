---
name: sdd-init
description: One-time setup for a source repo — records where the RAG is, which forge is in use, writes sdd.config.yml, registers the RAG MCP server, and verifies the whole chain actually works. Use when adopting spec-driven development in a repo, or to diagnose "the skills say they aren't configured". Re-running is safe and becomes a pure verification pass. Never handles forge credentials.
---

# sdd-init

You get one repo talking to one RAG, and you **prove it works** rather than
declaring it configured. Setup that silently half-succeeds is worse than setup
that fails, because the first symptom is a spec drafted with no retrieval.

Two things you never touch:

- **Forge URLs and credentials.** Whether the GitLab/GitHub MCP is configured is
  the user's business and `claude mcp`'s job. You *check* it and report; you
  never collect a forge token.
- **The RAG bearer token in `sdd.config.yml`.** That file is committed. The
  token lives in the MCP server registration only.

## Mode select

Read `sdd.config.yml` at the repo root.

- **Present** → verify mode. Run the preflight (below) and report. Change
  nothing unless a check fails and the user asks you to fix it.
- **Absent** → setup mode. Continue.

Then ask **one** question: connect to a RAG that already exists, or stand one
up? Most people connect. Don't ask anything else you can detect yourself.

## Setup — provision path (operator only)

Skip entirely on the connect path.

1. Collect the spec-repo **git URL** and a **read-only** credential. Read-only
   is not a nicety: this credential is handed to a container that only ever
   clones, and devs running personal mirrors need to be able to hold it.
2. Write `deploy/.env` (from `.env.example`) and
   `deploy/secrets/spec_repo_token`. The credential enters as a Docker secret or
   env-injected value — **never** into a compose file, a committed file, or
   shell history in plaintext.
3. Hand off to `sdd-rag-init` for bring-up, ingest, and count verification. It
   owns the stack; don't reimplement it here.
4. Continue on the connect path with the endpoint and token it hands back.

## Setup — connect path (everyone)

1. Collect the **RAG endpoint** (e.g. `http://localhost:8080/mcp`) and its
   **bearer token**.
2. Check whether an MCP server already points at that endpoint (`claude mcp
   list` / `claude mcp get <name>`). Register it if absent:
   ```
   claude mcp add --transport http <name> <endpoint> -H "Authorization: Bearer <token>"
   ```
   Default the name to `spec-rag`. If a server of that name exists with a
   *different* URL, stop and show both — silently re-pointing someone's MCP at a
   new index is not yours to decide.
3. **Detect the forge** from the git remote host and confirm it with the user.
   Record `scm.type` (`gitlab` or `github`) and `scm.project`.
4. Write `sdd.config.yml` from
   `${CLAUDE_PLUGIN_ROOT}/templates/sdd.config.yml`, filling in `rag.endpoint`,
   `rag.mcp_server`, `rag.poll_interval_seconds` (ask only if the deployment
   isn't the default hourly), `scm.*`, and `spec_repo.url`.
5. Ensure `.sdd/` is in `.gitignore`; add it if absent.

## Preflight — always, in both modes

Report every line as **PASS / FAIL / NO SIGNAL**. Never collapse two different
failures into one message; the whole value here is telling them apart.

| check | how | why it matters |
|---|---|---|
| config readable | parse `sdd.config.yml` | — |
| RAG endpoint reachable | connect to the endpoint host/port | separates "down" from "unauthorised" |
| RAG token accepted | an authenticated call | a 401 is reported **as a 401**, never as "unreachable" — they have different fixes and today they are indistinguishable |
| MCP registered | `claude mcp get <rag.mcp_server>` | nothing else proves the registration exists |
| **MCP URL == `rag.endpoint`** | compare the two | they are independent copies of the same fact. A repo whose config says localhost while its MCP points at the team instance queries the team instance — while `sdd-housekeeping` believes it is on a mirror and refuses to audit |
| index is real | `index_status()` — spec count, git revision, embedding model | a listening port is not an index. Report the numbers |
| single embedding model | from `index_status()` | a mixed-model index is an `sdd-rag-init` rebuild, not a config problem |
| forge MCP connected | `claude mcp list` for the server implied by `scm.type` | reported only — you never configure it |
| forge CLI fallback | `glab` / `gh` on PATH | only matters if the MCP is absent |
| `.sdd/` gitignored | read `.gitignore` | keeps drafts out of the source repo |

End with a one-line verdict: **ready** / **N checks failed** / **degraded (which
checks could not run)**.

When a check fails, say what to run next — `claude mcp add …`, "start the stack
with `docker compose up -d`", "ask your admin for the endpoint". A failed
preflight that doesn't name the next command just moves the confusion.

## Don'ts

- Don't collect, store, or repair **forge** URLs or credentials. Report their
  absence and point at `claude mcp`.
- Don't write any token into `sdd.config.yml` — it is committed.
- Don't invent an endpoint, a project path, or a spec-repo URL. If you cannot
  detect it and the user doesn't know it, stop and say who would.
- Don't report a check that could not run as a pass. NO SIGNAL is a distinct,
  visible outcome.
- Don't silently re-point an existing MCP server at a different URL.
- Don't stand up the stack yourself — that is `sdd-rag-init`, and it verifies
  counts in a way this skill deliberately doesn't duplicate.
