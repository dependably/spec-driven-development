"""Spec-repo ingest job (METHODOLOGY.md §9).

Clones spec-repo, asks the `sdd` CLI for the parsed corpus, embeds the chunks
it returns into Qdrant, writes nodes+edges into Neo4j, then verifies counts
before declaring success.

This job does not parse markdown. The spec format — frontmatter rules, the H2
chunk boundary, the character cap — lives in `@dependably/sdd` and nowhere
else, because chunk boundaries decide what gets embedded and the CLI's
`validate` warns authors about exactly those boundaries. A second
implementation here would let the warning describe one boundary while the index
used another, which is a lie that would be very hard to notice. SDD_BIN says
where that CLI is; there is deliberately no fallback if it is missing.

The spec corpus is small and low-churn by design, so every run is a full
re-ingest of both stores — idempotent, no incremental bookkeeping to drift.
FULL_REBUILD=true additionally drops the Qdrant collection (dimension/model
changes) instead of just overwriting points.

Exit codes: 0 success, 1 verification failure, 2 config/input error.
"""

import datetime
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import uuid
from urllib.parse import quote, urlparse, urlunparse

from neo4j import GraphDatabase
from qdrant_client import QdrantClient
from qdrant_client.models import Distance, PointStruct, VectorParams

from common.embeddings import get_embedder

COLLECTION = "specs"

# Edge key, as `sdd parse` emits it -> Neo4j relationship type. The relationship
# names are this job's graph schema rather than part of the spec format, so they
# stay here instead of coming over the wire. An edge key the CLI knows and this
# map doesn't would silently drop relationships, so it is a hard error below,
# never a skip.
EDGE_RELATIONSHIPS = {
    "supersedes": "SUPERSEDES",
    "depends-on": "DEPENDS_ON",
    "references": "REFERENCES",
    "conflicts-with": "CONFLICTS_WITH",
    "implements": "IMPLEMENTS",
    "amends": "AMENDS",
}


def die(msg: str, code: int = 2):
    print(f"FATAL: {msg}", file=sys.stderr)
    sys.exit(code)


def authed_url() -> tuple[str, str | None]:
    """(url with credentials if we have any, token) — token returned for scrubbing."""
    url = os.environ["SPEC_REPO_URL"]
    token_file = os.environ.get("SPEC_REPO_TOKEN_FILE")
    token = None
    if token_file and os.path.exists(token_file):
        token = open(token_file).read().strip() or None

    if token and url.startswith("https://"):
        u = urlparse(url)
        user = quote(os.environ.get("SPEC_REPO_USERNAME", "oauth2"), safe="")
        netloc = f"{user}:{quote(token, safe='')}@{u.netloc}"
        return urlunparse(u._replace(netloc=netloc)), token
    return url, token  # ssh URLs rely on a mounted key/agent


def remote_head(clone_url: str, token: str | None) -> str | None:
    """HEAD sha of the remote's default branch, without cloning.

    One round trip and no checkout, so a scheduled poll costs almost nothing
    when nothing has changed — which is the common case for a low-churn corpus.
    Returns None if the remote can't be reached; the caller then falls through
    to a normal clone rather than treating unreachable as up-to-date.
    """
    res = subprocess.run(["git", "ls-remote", clone_url, "HEAD"],
                         capture_output=True, text=True)
    if res.returncode != 0 or not res.stdout.strip():
        err = res.stderr.replace(token, "***") if token else res.stderr
        print(f"WARN: ls-remote failed, falling back to full clone: {err.strip()}",
              file=sys.stderr)
        return None
    return res.stdout.split()[0]


def acquire_lock(neo, owner: str, stale_after: int = 1800) -> bool:
    """Advisory lock so two ingests never rebuild the stores concurrently.

    Both a scheduled poll and a manual run drop and recreate the Qdrant
    collection, so overlapping runs would leave a window where the index is
    genuinely incomplete — the exact state this job exists to prevent. A lock
    older than stale_after is stolen, so a killed container can't wedge the
    schedule forever.
    """
    now = datetime.datetime.now(datetime.timezone.utc).timestamp()
    with neo.session() as session:
        # Ensure the node exists, unheld, without claiming it.
        session.run(
            "MERGE (l:IngestLock {id:'singleton'}) "
            "ON CREATE SET l.held = false, l.owner = '', l.acquired_at = 0"
        )
        # Claim it only if free or stale. Returns a row iff we won.
        rec = session.run(
            "MATCH (l:IngestLock {id:'singleton'}) "
            "WHERE l.held = false OR l.acquired_at < $stale "
            "SET l.held = true, l.owner = $owner, l.acquired_at = $now "
            "RETURN l.owner AS owner",
            owner=owner, now=now, stale=now - stale_after,
        ).single()
        return rec is not None


def release_lock(neo, owner: str) -> None:
    with neo.session() as session:
        session.run(
            "MATCH (l:IngestLock {id:'singleton'}) WHERE l.owner=$owner SET l.held=false",
            owner=owner,
        )


def indexed_revision(neo) -> str | None:
    """Revision the live index was built from, or None if there isn't one."""
    try:
        with neo.session() as session:
            rec = session.run(
                "MATCH (m:IndexMeta {id:'singleton'}) RETURN m.git_revision AS rev"
            ).single()
        return rec["rev"] if rec else None
    except Exception:
        return None


def clone_spec_repo(workdir: str) -> tuple[str, str]:
    """Clone spec-repo, return (checkout_path, git_revision)."""
    clone_url, token = authed_url()
    dest = os.path.join(workdir, "spec-repo")
    # Credential lives only in the process args of this one call; never logged.
    res = subprocess.run(
        ["git", "clone", "--depth", "1", clone_url, dest],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        # Scrub the token before surfacing git's stderr.
        err = res.stderr.replace(token, "***") if token else res.stderr
        die(f"git clone failed: {err}")
    rev = subprocess.run(
        ["git", "-C", dest, "rev-parse", "HEAD"],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return dest, rev


def sdd_argv() -> list[str]:
    """The `sdd` CLI invocation, from SDD_BIN.

    One string so it can be either the installed binary the image ships
    (`sdd`) or a local build while working on the format rules
    (`node /path/to/dist/cli.js`). If it isn't there we stop: falling back to a
    Python parse would resurrect the two-implementations drift this seam exists
    to remove, and it would do it silently, at the one moment nobody is looking.
    """
    raw = os.environ.get("SDD_BIN", "sdd").strip()
    if not raw:
        die("SDD_BIN is set but empty; unset it for the default 'sdd', or point "
            "it at the CLI")
    argv = shlex.split(raw)
    exe = shutil.which(argv[0])
    if exe is None:
        die(f"sdd CLI not found: {argv[0]!r} is not on PATH or is not executable. "
            f"Set SDD_BIN to the installed binary (default 'sdd') or to "
            f"'node /path/to/dist/cli.js'.")
    return [exe] + argv[1:]


def parse_corpus(repo: str, rev: str) -> dict:
    """`sdd parse` over the checkout -> {specs, errors, warnings}.

    Exit 0 clean, 1 the corpus has parse errors, 2 the repo isn't a spec repo
    at all (no specs/, no taxonomy.yml) — the last reported as {"fatal": ...}.
    """
    argv = sdd_argv() + ["parse", "--json", repo]
    try:
        res = subprocess.run(argv, capture_output=True, text=True)
    except OSError as e:
        die(f"could not run the sdd CLI ({' '.join(argv)}): {e}. Check SDD_BIN.")

    if res.returncode not in (0, 1):
        # Exit 2 carries {"fatal": msg}; anything else (a crash, a bad argv) has
        # no contract at all, so surface whatever the process actually said.
        detail = ""
        try:
            detail = (json.loads(res.stdout) or {}).get("fatal", "")
        except (json.JSONDecodeError, AttributeError):
            pass
        detail = detail or (res.stderr.strip() or res.stdout.strip()
                            or f"exit {res.returncode} with no output")
        die(f"sdd parse failed at revision {rev[:12]}: {detail}")

    try:
        corpus = json.loads(res.stdout)
    except json.JSONDecodeError as e:
        die(f"sdd parse returned exit {res.returncode} but unreadable JSON ({e}); "
            f"stderr: {res.stderr.strip() or '(empty)'}")
    for key in ("specs", "errors", "warnings"):
        if not isinstance(corpus.get(key), list):
            die(f"sdd parse output has no {key!r} list — CLI and ingest disagree "
                "about the corpus contract")
    return corpus


def _ingest(neo, qdrant, model, embed, full_rebuild):
    # Cheap poll: if the remote hasn't moved since the index was built, there is
    # nothing to do. A scheduled hourly run then costs one ls-remote, not a full
    # re-embed of the corpus. FULL_REBUILD ignores this — it exists precisely to
    # rebuild an index whose revision is current but whose contents aren't trusted.
    if not full_rebuild:
        clone_url, token = authed_url()
        remote_rev = remote_head(clone_url, token)
        current_rev = indexed_revision(neo)
        if remote_rev and current_rev and remote_rev == current_rev:
            print(f"Index already at {remote_rev[:12]}; nothing to ingest.")
            return

    with tempfile.TemporaryDirectory() as workdir:
        repo, rev = clone_spec_repo(workdir)
        corpus = parse_corpus(repo, rev)
        specs = corpus["specs"]

        # Structural failures — malformed frontmatter, duplicate ids, an edge
        # pointing at nothing, half-stated supersession. A malformed spec is a
        # spec-repo bug; a silently partial index is drift, so nothing is
        # written until they are all gone.
        if corpus["errors"]:
            die("sdd parse rejected the corpus (fix in spec-repo, then re-run):\n  "
                + "\n  ".join(corpus["errors"]))

        # Warnings are reported, never fatal: refusing to build the index
        # because a spec lacks a review date, or because a taxonomy term has no
        # spec, would take retrieval offline over metadata. Spec-repo CI runs
        # `sdd validate --strict`, where the cost lands on the one MR that
        # introduced the gap.
        if corpus["warnings"]:
            print(f"\n{len(corpus['warnings'])} warning(s) — not fatal, "
                  "fix in spec-repo:")
            for w in corpus["warnings"]:
                print(f"  warn {w}")

        # An empty corpus is a spec repo that exists but hasn't been written in
        # yet — the state `sdd init --spec-repo` leaves behind. Failing here
        # would make a new team's very first ingest red for doing nothing wrong.
        # A *missing* specs/ is different and still fatal; the CLI reports that
        # one as exit 2, handled in parse_corpus.
        if not specs:
            print(f"\nNo specs yet at revision {rev[:12]}; nothing to index.")
            return

        # The CLI owns which edge types exist; this job owns what they are
        # called in the graph. Catch the disagreement before writing, not by
        # noticing the relationship never appeared.
        unknown_edges = sorted(
            {k for s in specs for k in s["edges"]} - set(EDGE_RELATIONSHIPS))
        if unknown_edges:
            die(f"sdd parse emitted edge types this ingest doesn't know: "
                f"{unknown_edges} — the image is older than the CLI")

        ids = [s["id"] for s in specs]
        # Retrieval ranks on semantic similarity alone and has no notion of
        # "newer wins", so a superseded spec must carry a pointer to what
        # replaced it into the payload. `sdd parse` has already refused any
        # corpus where the two ends disagree.
        superseded_by = {
            t: s["id"] for s in specs for t in s["edges"].get("supersedes", [])}

        print(f"\nParsed {len(specs)} specs at revision {rev[:12]}; embedding with {model}")

        # --- Qdrant ---
        all_points = []
        for spec in specs:
            chunks = spec["chunks"]
            vectors = embed(chunks)
            for i, (chunk, vec) in enumerate(zip(chunks, vectors)):
                all_points.append(PointStruct(
                    id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"{spec['id']}#{i}")),
                    vector=vec,
                    payload={
                        "spec_id": spec["id"], "chunk_index": i, "text": chunk,
                        "title": spec["title"], "kind": spec["kind"],
                        "status": spec["status"], "decided": spec["decided"],
                        "reviewed_at": spec["reviewed_at"],
                        "provenance": spec["provenance"],
                        "components": spec["components"],
                        "superseded_by": superseded_by.get(spec["id"], ""),
                        "git_revision": rev, "embedding_model": model,
                    },
                ))
        dim = len(all_points[0].vector)

        if full_rebuild and qdrant.collection_exists(COLLECTION):
            qdrant.delete_collection(COLLECTION)
        if qdrant.collection_exists(COLLECTION):
            existing_dim = qdrant.get_collection(COLLECTION).config.params.vectors.size
            if existing_dim != dim:
                die(f"embedding dimension changed ({existing_dim} -> {dim}); "
                    "run with FULL_REBUILD=true", 2)
        else:
            qdrant.create_collection(
                COLLECTION, vectors_config=VectorParams(size=dim, distance=Distance.COSINE)
            )
        # Full re-ingest: drop all points, then upsert current corpus.
        if not full_rebuild:
            qdrant.delete_collection(COLLECTION)
            qdrant.create_collection(
                COLLECTION, vectors_config=VectorParams(size=dim, distance=Distance.COSINE)
            )
        qdrant.upsert(COLLECTION, points=all_points, wait=True)

        # --- Neo4j ---
        dangling = []
        known = set(ids)
        with neo.session() as session:
            session.run("MATCH (n) WHERE n:Spec OR n:IndexMeta DETACH DELETE n")
            for spec in specs:
                session.run(
                    "CREATE (s:Spec {id:$id, title:$title, kind:$kind, status:$status, "
                    "decided:$decided, reviewed_at:$reviewed_at, "
                    "provenance:$provenance, evidence:$evidence, corrections:$corrections, "
                    "components:$components, work_item_type:$work_item_type, "
                    "issue:$issue, mr:$mr, source_refs:$source_refs, "
                    "enforced_by:$enforced_by, body:$body, "
                    "git_revision:$rev, embedding_model:$model})",
                    **{k: spec[k] for k in (
                        "id", "title", "kind", "status", "decided", "reviewed_at",
                        "provenance", "evidence", "corrections", "components",
                        "work_item_type", "issue", "mr", "source_refs", "enforced_by", "body")},
                    rev=rev, model=model,
                )
            for spec in specs:
                for key, rel in EDGE_RELATIONSHIPS.items():
                    for target in spec["edges"].get(key, []):
                        if target not in known:
                            dangling.append(f"{spec['id']} -{key}-> {target}")
                            continue
                        session.run(
                            f"MATCH (a:Spec {{id:$a}}), (b:Spec {{id:$b}}) "
                            f"CREATE (a)-[:{rel}]->(b)",
                            a=spec["id"], b=target,
                        )
            session.run(
                "CREATE (m:IndexMeta {id:'singleton', git_revision:$rev, "
                "embedding_model:$model, spec_count:$sc, chunk_count:$cc, "
                "ingested_at:$ts, dangling_edges:$dangling})",
                rev=rev, model=model, sc=len(specs), cc=len(all_points),
                ts=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                dangling=dangling,
            )

        # --- Verification: counts must line up before declaring success ---
        q_specs = {
            p.payload["spec_id"]
            for p in qdrant.scroll(COLLECTION, limit=100_000, with_payload=["spec_id"])[0]
        }
        with neo.session() as session:
            n_specs = session.run("MATCH (s:Spec) RETURN count(s) AS c").single()["c"]
        smoke_vec = embed([f"{specs[0]['id']}: {specs[0]['title']}"])[0]
        smoke = qdrant.query_points(COLLECTION, query=smoke_vec, limit=3).points
        smoke_ok = any(p.payload["spec_id"] == specs[0]["id"] for p in smoke)

        print(f"\n=== Ingest report (revision {rev[:12]}) ===")
        print(f"spec files parsed : {len(specs)}")
        print(f"qdrant spec ids   : {len(q_specs)}  ({len(all_points)} chunks)")
        print(f"neo4j spec nodes  : {n_specs}")
        print(f"embedding model   : {model} (dim {dim})")
        print(f"dangling edges    : {len(dangling)}" + (
            "\n  " + "\n  ".join(dangling) if dangling else ""))
        print(f"smoke retrieval   : {'ok' if smoke_ok else 'FAILED'}")

        # A dangling edge is a spec pointing at something that no longer exists
        # — a rename or delete that half-landed. Reporting it and passing anyway
        # would leave the graph quietly lying about what depends on what.
        if not (len(specs) == len(q_specs) == n_specs and smoke_ok and not dangling):
            print("\nVERIFICATION FAILED — index must not be trusted.", file=sys.stderr)
            sys.exit(1)
        print("\nVerification passed. Index is live.")


def main():
    # Check the CLI before touching the lock or the stores. This job cannot do
    # its work without it, and the cheap-poll skip means a broken SDD_BIN would
    # otherwise stay invisible for as many scheduled runs as the corpus is
    # unchanged — which, for a low-churn corpus, is most of them.
    sdd_argv()
    full_rebuild = os.environ.get("FULL_REBUILD", "false").lower() == "true"
    model, embed = get_embedder()
    qdrant = QdrantClient(url=os.environ["QDRANT_URL"])
    neo = GraphDatabase.driver(
        os.environ["NEO4J_URI"],
        auth=(os.environ["NEO4J_USER"], os.environ["NEO4J_PASSWORD"]),
    )

    owner = f"{os.uname().nodename}:{os.getpid()}"
    if not acquire_lock(neo, owner):
        print("Another ingest is in progress; skipping this run.")
        return
    try:
        _ingest(neo, qdrant, model, embed, full_rebuild)
    finally:
        # Runs on die()/SystemExit too — a crashed run must not wedge the
        # schedule until the stale timeout expires.
        release_lock(neo, owner)


if __name__ == "__main__":
    main()
