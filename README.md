# Spec-Driven Development on RAG

Specs that stay authoritative, versioned, and machine-retrievable —
decoupled from the code they describe.

Design intent lives in a **dedicated spec repo**, indexed by RAG (vector) +
GraphRAG (relationships). Source code is deliberately **not** indexed: it churns
on every commit, and an agent forced to reason about "what the code does" and
"what the spec says it should do" at the same time does neither well.

```bash
npx @dependably/sdd init          # no install
# or
npm install -g @dependably/sdd && sdd init
```

Read [METHODOLOGY.md](METHODOLOGY.md) for the model. This page is how you get
running.

---

## What it gives you

**Commands** — the mechanical work, scriptable and testable:

| command | what it does |
|---|---|
| `sdd init` | configure a repo: project + developer config, agent skills, `CLAUDE.md` block, `.sdd/` gitignore |
| `sdd doctor` | prove the chain works — endpoint, auth, MCP registration, index |
| `sdd validate` | check a spec repo's format; what CI runs on every MR |
| `sdd validate --refs` | check the specs still describe real code; what the **source** repo's CI runs |
| `sdd parse --json` | emit the parsed corpus (this is what the indexer consumes) |
| `sdd update` | regenerate the generated agent files after upgrading |

**Skills** — rendered into your project by `sdd init`, for the work that needs
judgement about content rather than mechanics:

| skill | when |
|---|---|
| `sdd-spec-advisor` | a work item opens, review comments land, or an issue closes |
| `sdd-implement` | a validated work item has a spec and the code needs writing |
| `sdd-spec-review` | reviewing an MR — does the change agree with the specs? |
| `sdd-backfill` | seeding a corpus, or filling gaps, from forge history |
| `sdd-housekeeping` | daily — spec repo vs. index vs. closed issues |
| `sdd-rag-init` | first-time index bootstrap, or a full rebuild |

Setup is a command and not a skill on purpose: a health check written as prose
can never be shown to go red, and one written as code can.

---

## 1. Adopt it in a source repo

```bash
cd your-repo
npx @dependably/sdd init
```

**Global install is optional, and pinning matters more than convenience.** The
ingest image builds against a pinned CLI and the spec-repo CI job runs a pinned
`npx`, because the format rules — frontmatter validation, the H2 chunk boundary,
the character cap — are versioned. A global `sdd` is the one link in that chain
that floats.

So every rendered skill carries the version that rendered it, and `sdd doctor`
fails when what is on disk is not what your CLI would write now:

```
FAIL  generated skills and CLAUDE.md block — what is on disk differs from
      what this CLI version renders
      next: sdd update  (`sdd update --check` shows the drift)
```

That compares the artefacts rather than a recorded number, so it catches a stale
render for any reason, not only a version change. (Before 0.6.0 there was also an
`sdd_version:` key in `.sddconfig` and a separate check on it — two checks for
one signal. `sdd init` strips the key if it finds it.)

The version stamp lives in the rendered skills under `.claude/skills/`, which
adopting repos normally gitignore, and deliberately **not** in the `CLAUDE.md`
block, which is committed: stamping a committed file would produce a diff to
review on every upgrade that says nothing about the repo.

Pin explicitly if you want that guaranteed rather than merely detected:

```bash
npx @dependably/sdd@0.6.2 init
```

`sdd init` asks where your RAG is and for its token, then writes **two** files,
renders the skills, gitignores `.sdd/`, adds a marker-delimited block to
`CLAUDE.md`, and runs the preflight.

Every prompt has a flag, so adopting the sixth repo costs a command rather than
a conversation:

```bash
sdd init --rag-endpoint http://rag.internal:8080/mcp --rag-token "$TOKEN" \
         --mcp-server spec-rag --scm-type gitlab \
         --scm-project group/project \
         --spec-repo https://forge/group/project.spec.git --yes
```

`sdd init --check` verifies without writing, which gives CI a way to assert a
repo is still configured.

### Two files, split by who owns the setting

|  | `.sddconfig` | `~/.config/sdd/config` |
|---|---|---|
| holds | forge, spec repo, pinned CLI version | your endpoint, MCP server, token, clone URL |
| true for | the project | this machine |
| committed | **yes** — reviewed, shared, safe to mirror | **never** |
| mode | normal | 0600, in a 0700 directory |
| keyed by | — | `repos.<scm.project>` |

The split is by *ownership*, not sensitivity. An endpoint like
`http://localhost:8180/mcp` is not a secret, but it is a fact about one laptop —
commit it and every other developer edits that line and then has to remember
never to commit the edit. Keying on the SCM identity rather than the path means
your settings follow the repo into a second checkout, a worktree, or a new
machine.

**No credential ever reaches `.sddconfig`.** It is committed and, on some repos,
mirrored to public GitHub — a token there is a published token. `sdd` still
never collects, stores, or repairs a *forge* credential: it reports what is
missing and points at `claude mcp`.

Upgrading from a pre-0.4.0 config? `sdd init` moves the old `rag:` block into
your developer config and strips it from the committed file, keeping the values
you had rather than resetting them to a default.

### Keeping specs honest about the code

`sdd validate --refs` is the other direction: it checks that every
`source_refs` path and `enforced_by` name a spec claims still exists in the
source tree. It needs a source checkout, so it runs in the **source** repo's
pipeline rather than the spec repo's:

```bash
git clone --depth 1 "$SPEC_REPO_URL" .spec-checkout
sdd validate .spec-checkout --refs --source .
```

| finding | result |
|---|---|
| `source_refs` path gone | **error** — the spec describes a file or directory that is not there |
| `path#Symbol` symbol gone | warning — a legitimate rename looks identical |
| `enforced_by` name gone | warning — the spec claims an invariant is enforced by a test that was deleted |

Add `--strict` to treat the warnings as failures. Only standing specs that still
claim to be current are checked: a `superseded` spec describes the past on
purpose, and a work item records one change at one moment, so holding either to
today's tree would produce findings nobody can clear.

## 2. Create a spec repo

One per source repo, named for it with a `.spec` suffix:

```bash
sdd init --spec-repo-scaffold ../your-repo.spec
```

That writes `CONVENTIONS.md` (the format contract), `taxonomy.yml`, a
validate-on-MR pipeline, and the four kind directories under `specs/`.

**Edit `taxonomy.yml` before writing your first spec.** It ships as a prompt
rather than a filled-in default: the vocabulary is enforced at index time, so a
generic term set gets baked into the `components:` of every spec written before
anyone notices it was wrong.

An empty corpus is a legitimate state — the indexer reports "no specs yet" and
exits clean. Nothing seeds an example spec, because invented content in a spec
corpus is the exact failure this methodology exists to prevent.

## 3. Stand up the RAG (once per team)

Skip this if a teammate already runs one — get the endpoint and token from them.

The stack is a Docker Compose bundle: Qdrant (vectors), Neo4j (spec edges), an
ingest job, a scheduler, and a query API exposed over MCP. Full walkthrough in
[deploy/README.md](deploy/README.md), or ask an agent to run `sdd-rag-init`.

Ingest verifies before declaring success — file count == vector count == graph
count, plus a smoke retrieval — and exits non-zero if they disagree. It re-polls
hourly at a random minute and re-indexes only when the revision moved, so a poll
costs one `git ls-remote` when nothing changed.

## 4. Run a work item through it

```
issue opened  →  sdd-spec-advisor   validate shape, retrieve, draft .sdd/spec.md
              →  sdd-implement      branch, tests from acceptance criteria, code
              →  sdd-spec-advisor   render the spec into the MR description
              →  (reviewing)        sdd-spec-review  does the change agree with the specs?
              →  issue closed       sdd-spec-advisor writes back and amends what changed
              →  daily              sdd-housekeeping checks for drift
```

Two things the flow depends on, both enforced:

- **A work item that isn't spec-ready gets bounced, not guessed at** — it needs a
  type, one testable objective, acceptance criteria as a checklist, a user
  statement, and for bugs, steps to reproduce.
- **A change touching a standing spec's `source_refs` either amends that spec or
  records why not.** `sdd-spec-review` catches this before merge, while it is
  still a comment; `sdd-housekeeping` only catches it the next morning.

---

## Upgrading

```bash
npm install -g @dependably/sdd@latest
cd your-repo && sdd update      # regenerate skills and the CLAUDE.md block
```

Run `sdd update` in each project after upgrading. Generated files are either
marker-delimited or live in their own directory, so regenerating never touches
hand-written content.

## Privacy

No telemetry. `sdd` phones home to nothing, collects no usage data, and makes no
network calls except to the RAG endpoint and forge you configure.

## Layout

```
src/                 the CLI — spec/format.ts is the single definition of the format
templates/           skills and the spec-repo scaffold, rendered by sdd init
deploy/              the RAG stack (Docker Compose)
METHODOLOGY.md       the model these tools enforce
```
