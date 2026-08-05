"""Spec-repo ingest job (METHODOLOGY.md §9).

Clones spec-repo, parses spec frontmatter, embeds bodies into Qdrant, writes
nodes+edges into Neo4j, then verifies counts before declaring success.

The spec corpus is small and low-churn by design, so every run is a full
re-ingest of both stores — idempotent, no incremental bookkeeping to drift.
FULL_REBUILD=true additionally drops the Qdrant collection (dimension/model
changes) instead of just overwriting points.

Exit codes: 0 success, 1 verification failure, 2 config/input error.
"""

import datetime
import os
import re
import subprocess
import sys
import tempfile
import uuid
from urllib.parse import quote, urlparse, urlunparse

import yaml
from neo4j import GraphDatabase
from qdrant_client import QdrantClient
from qdrant_client.models import Distance, PointStruct, VectorParams

from common.embeddings import get_embedder

EDGE_TYPES = {
    "supersedes": "SUPERSEDES",
    "depends-on": "DEPENDS_ON",
    "references": "REFERENCES",
    "conflicts-with": "CONFLICTS_WITH",
}
COLLECTION = "specs"
CHUNK_MAX_CHARS = 3000


def die(msg: str, code: int = 2):
    print(f"FATAL: {msg}", file=sys.stderr)
    sys.exit(code)


def clone_spec_repo(workdir: str) -> tuple[str, str]:
    """Clone spec-repo, return (checkout_path, git_revision)."""
    url = os.environ["SPEC_REPO_URL"]
    token_file = os.environ.get("SPEC_REPO_TOKEN_FILE")
    token = None
    if token_file and os.path.exists(token_file):
        token = open(token_file).read().strip() or None

    if token and url.startswith("https://"):
        u = urlparse(url)
        user = quote(os.environ.get("SPEC_REPO_USERNAME", "oauth2"), safe="")
        netloc = f"{user}:{quote(token, safe='')}@{u.netloc}"
        clone_url = urlunparse(u._replace(netloc=netloc))
    else:
        clone_url = url  # ssh URLs rely on a mounted key/agent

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


def parse_spec(path: str) -> dict:
    text = open(path, encoding="utf-8").read()
    m = re.match(r"\A---\n(.*?)\n---\n(.*)\Z", text, re.DOTALL)
    if not m:
        raise ValueError("no YAML frontmatter")
    meta = yaml.safe_load(m.group(1))
    if not isinstance(meta, dict):
        raise ValueError("frontmatter is not a mapping")
    for field in ("id", "title", "type", "status"):
        if not meta.get(field):
            raise ValueError(f"missing required frontmatter field {field!r}")
    edges = meta.get("edges") or {}
    return {
        "id": str(meta["id"]),
        "title": str(meta["title"]),
        "type": str(meta["type"]),
        "status": str(meta["status"]),
        "issue": str(meta.get("issue", "")),
        "mr": str(meta.get("mr", "")),
        "edges": {k: [str(t) for t in (edges.get(k) or [])] for k in EDGE_TYPES},
        "body": m.group(2).strip(),
    }


def chunk_body(spec: dict) -> list[str]:
    """Split on ## headings, then cap chunk size. Title prefixed for context."""
    sections = re.split(r"(?m)^(?=## )", spec["body"]) or [spec["body"]]
    chunks = []
    for section in sections:
        section = section.strip()
        if not section:
            continue
        while len(section) > CHUNK_MAX_CHARS:
            cut = section.rfind("\n", 0, CHUNK_MAX_CHARS)
            cut = cut if cut > CHUNK_MAX_CHARS // 2 else CHUNK_MAX_CHARS
            chunks.append(section[:cut])
            section = section[cut:].strip()
        if section:
            chunks.append(section)
    if not chunks:
        chunks = [spec["title"]]
    return [f"{spec['id']}: {spec['title']}\n\n{c}" for c in chunks]


def main():
    full_rebuild = os.environ.get("FULL_REBUILD", "false").lower() == "true"
    model, embed = get_embedder()
    qdrant = QdrantClient(url=os.environ["QDRANT_URL"])
    neo = GraphDatabase.driver(
        os.environ["NEO4J_URI"],
        auth=(os.environ["NEO4J_USER"], os.environ["NEO4J_PASSWORD"]),
    )

    with tempfile.TemporaryDirectory() as workdir:
        repo, rev = clone_spec_repo(workdir)
        specs_dir = os.path.join(repo, "specs")
        if not os.path.isdir(specs_dir):
            die(f"spec-repo has no specs/ directory at revision {rev}")
        files = sorted(f for f in os.listdir(specs_dir) if f.endswith(".md"))
        if not files:
            die(f"specs/ is empty at revision {rev}")

        specs, parse_errors = [], []
        for f in files:
            try:
                specs.append(parse_spec(os.path.join(specs_dir, f)))
            except ValueError as e:
                parse_errors.append(f"{f}: {e}")
        if parse_errors:
            # A malformed spec is a spec-repo bug; a silently partial index is drift.
            die("unparseable specs (fix in spec-repo, then re-run):\n  "
                + "\n  ".join(parse_errors))

        ids = [s["id"] for s in specs]
        dupes = {i for i in ids if ids.count(i) > 1}
        if dupes:
            die(f"duplicate spec ids in spec-repo: {sorted(dupes)}")

        print(f"Parsed {len(specs)} specs at revision {rev[:12]}; embedding with {model}")

        # --- Qdrant ---
        all_points = []
        for spec in specs:
            chunks = chunk_body(spec)
            vectors = embed(chunks)
            for i, (chunk, vec) in enumerate(zip(chunks, vectors)):
                all_points.append(PointStruct(
                    id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"{spec['id']}#{i}")),
                    vector=vec,
                    payload={
                        "spec_id": spec["id"], "chunk_index": i, "text": chunk,
                        "title": spec["title"], "type": spec["type"],
                        "status": spec["status"], "git_revision": rev,
                        "embedding_model": model,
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
                    "CREATE (s:Spec {id:$id, title:$title, type:$type, status:$status, "
                    "issue:$issue, mr:$mr, body:$body, git_revision:$rev, "
                    "embedding_model:$model})",
                    **{k: spec[k] for k in ("id", "title", "type", "status", "issue", "mr", "body")},
                    rev=rev, model=model,
                )
            for spec in specs:
                for key, rel in EDGE_TYPES.items():
                    for target in spec["edges"][key]:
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

        if not (len(specs) == len(q_specs) == n_specs and smoke_ok):
            print("\nVERIFICATION FAILED — index must not be trusted.", file=sys.stderr)
            sys.exit(1)
        print("\nVerification passed. Index is live.")


if __name__ == "__main__":
    main()
