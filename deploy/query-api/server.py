"""Spec-RAG query API — the MCP server skills and developers hit.

Read-only over both stores. Four tools:
  search_specs  — vector retrieval (Qdrant)
  get_spec      — full spec + its edges by id (Neo4j)
  traverse      — GraphRAG edge walk from a spec (Neo4j)
  index_status  — counts/revision/model stamps; what housekeeping audits

Auth: bearer token from the query_api_token secret. A team instance MUST
have a token; ALLOW_ANONYMOUS=true is for localhost personal mirrors only.
"""

import os
import sys

from neo4j import GraphDatabase
from qdrant_client import QdrantClient
from qdrant_client.models import FieldCondition, Filter, MatchValue
from starlette.requests import Request
from starlette.responses import JSONResponse

from fastmcp import FastMCP
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier

from common.embeddings import get_embedder

COLLECTION = "specs"
EDGE_RELS = {"SUPERSEDES", "DEPENDS_ON", "REFERENCES", "CONFLICTS_WITH",
             "IMPLEMENTS", "AMENDS"}


def _read_secret(env_name: str) -> str | None:
    path = os.environ.get(f"{env_name}_FILE")
    if path and os.path.exists(path):
        return open(path).read().strip() or None
    return os.environ.get(env_name) or None


token = _read_secret("QUERY_API_TOKEN")
if token:
    auth = StaticTokenVerifier(
        tokens={token: {"client_id": "sdd-developer", "scopes": ["specs:read"]}},
        required_scopes=["specs:read"],
    )
elif os.environ.get("ALLOW_ANONYMOUS", "false").lower() == "true":
    auth = None  # personal mirror on localhost
else:
    print(
        "FATAL: no query_api_token secret and ALLOW_ANONYMOUS != true. "
        "A network-reachable team instance must not run unauthenticated.",
        file=sys.stderr,
    )
    sys.exit(2)

mcp = FastMCP("sdd-spec-rag", auth=auth)

_model, _embed = get_embedder()
qdrant = QdrantClient(url=os.environ["QDRANT_URL"])
neo = GraphDatabase.driver(
    os.environ["NEO4J_URI"],
    auth=(os.environ["NEO4J_USER"], os.environ["NEO4J_PASSWORD"]),
)


def _spec_record(node) -> dict:
    d = dict(node)
    d.pop("body", None)
    return d


RETIRED = ("superseded", "withdrawn")


@mcp.tool
def search_specs(
    query: str,
    limit: int = 5,
    kind: str | None = None,
    status: str | None = None,
    component: str | None = None,
    provenance: str | None = None,
    include_retired: bool = False,
    min_score: float = 0.55,
) -> list[dict]:
    """Vector search over spec bodies. Returns best-matching chunks grouped by
    spec, highest score first. Optional filters: kind (adr|architecture|design|
    work-item), status (draft|in-review|active|superseded|withdrawn), component
    (a taxonomy.yml term), provenance (authored|reconstructed).

    Every result carries `provenance`. "reconstructed" means the spec was built
    retroactively from forge history and has not been human-confirmed — treat it
    as evidence about the past, not as a settled decision.

    Superseded and withdrawn specs are excluded by default. Similarity search
    has no notion of "newer wins" — a retired spec competes with the one that
    replaced it on wording alone — so recency is enforced here rather than left
    to the ranker. Pass include_retired=true to see the history deliberately;
    results then carry superseded_by.

    **An empty list is a real answer**: it means the corpus is silent on this,
    not that the query failed. Cosine similarity always ranks *something*, so
    without a floor every question looks answered and a weak match is formatted
    identically to a strong one.

    **The floor is necessary but not sufficient, and callers must not treat it
    as a coverage oracle.** Measured on this corpus with nomic-embed-text, over
    five questions the specs answer and five they are silent on:

        covered top-scores  0.608 0.680 0.696 0.804 0.837
        silent  top-scores  0.538 0.553 0.565 0.616 0.659

    The ranges *overlap* — the weakest real answer (0.608) scores below the
    strongest false one (0.659), so no threshold separates them cleanly. The
    default strips the obvious tail; it cannot decide coverage on its own.

    Every hit carries its `score`. A top score below ~0.65 means "probably
    silent, go and check" — read the spec before asserting it covers anything.
    Anything that reports coverage from the mere presence of results is wrong."""
    conditions = []
    if kind:
        conditions.append(FieldCondition(key="kind", match=MatchValue(value=kind)))
    if status:
        conditions.append(FieldCondition(key="status", match=MatchValue(value=status)))
    if component:
        conditions.append(
            FieldCondition(key="components", match=MatchValue(value=component)))
    if provenance:
        conditions.append(
            FieldCondition(key="provenance", match=MatchValue(value=provenance)))
    exclude = None
    if not include_retired and status not in RETIRED:
        exclude = [FieldCondition(key="status", match=MatchValue(value=s)) for s in RETIRED]
    vec = _embed([query])[0]
    points = qdrant.query_points(
        COLLECTION,
        query=vec,
        limit=max(limit * 3, limit),  # over-fetch; chunks collapse per spec
        query_filter=Filter(must=conditions or None, must_not=exclude)
        if (conditions or exclude) else None,
    ).points

    by_spec: dict[str, dict] = {}
    for p in points:
        if p.score < min_score:
            continue
        sid = p.payload["spec_id"]
        if sid not in by_spec:
            by_spec[sid] = {
                "spec_id": sid,
                "title": p.payload["title"],
                "kind": p.payload["kind"],
                "status": p.payload["status"],
                "decided": p.payload.get("decided", ""),
                # "reconstructed" = built retroactively from forge history by
                # sdd-backfill and not yet human-confirmed. Callers must weigh it
                # accordingly rather than treating it as a settled decision.
                "provenance": p.payload.get("provenance", "authored"),
                "components": p.payload.get("components", []),
                # Non-empty only for a retired spec: what replaced it.
                "superseded_by": p.payload.get("superseded_by", ""),
                "score": p.score,
                "snippet": p.payload["text"][:600],
            }
    return list(by_spec.values())[:limit]


@mcp.tool
def get_spec(spec_id: str) -> dict:
    """Full spec by id (e.g. SPEC-142): metadata, complete body, and all
    incoming/outgoing edges."""
    with neo.session() as session:
        rec = session.run(
            "MATCH (s:Spec {id:$id}) "
            "OPTIONAL MATCH (s)-[r]->(t:Spec) "
            "WITH s, collect({type: type(r), to: t.id}) AS out "
            "OPTIONAL MATCH (u:Spec)-[r2]->(s) "
            "RETURN s, out, collect({type: type(r2), from: u.id}) AS inc",
            id=spec_id,
        ).single()
    if rec is None:
        return {"error": f"no spec with id {spec_id!r}"}
    spec = dict(rec["s"])
    spec["edges_out"] = [e for e in rec["out"] if e["to"]]
    spec["edges_in"] = [e for e in rec["inc"] if e["from"]]
    # Surfaced explicitly so a caller that fetched a retired spec by id cannot
    # miss its replacement in the edge list.
    spec["superseded_by"] = next(
        (e["from"] for e in spec["edges_in"] if e["type"] == "SUPERSEDES"), "")
    return spec


@mcp.tool
def traverse(spec_id: str, edge_types: list[str] | None = None, depth: int = 1) -> dict:
    """Walk GraphRAG edges from a spec (both directions). edge_types subset of
    SUPERSEDES, DEPENDS_ON, REFERENCES, CONFLICTS_WITH, IMPLEMENTS, AMENDS
    (default all); depth 1-3. Returns the reachable subgraph.

    IMPLEMENTS and AMENDS run work-item -> standing spec: walking them from a
    standing spec is how you find which tickets built it and which changed it."""
    rels = set(t.upper() for t in edge_types) if edge_types else EDGE_RELS
    bad = rels - EDGE_RELS
    if bad:
        return {"error": f"unknown edge types: {sorted(bad)}; valid: {sorted(EDGE_RELS)}"}
    depth = max(1, min(int(depth), 3))
    rel_pattern = "|".join(sorted(rels))
    with neo.session() as session:
        recs = session.run(
            f"MATCH path=(s:Spec {{id:$id}})-[:{rel_pattern}*1..{depth}]-(t:Spec) "
            "UNWIND relationships(path) AS r "
            "RETURN DISTINCT startNode(r).id AS src, type(r) AS rel, "
            "endNode(r).id AS dst, endNode(r) AS dst_node, startNode(r) AS src_node",
            id=spec_id,
        ).data()
    if not recs:
        exists = get_spec.fn(spec_id)
        if "error" in exists:
            return exists
        return {"root": spec_id, "edges": [], "specs": {}}
    specs = {}
    for r in recs:
        for node in (r["src_node"], r["dst_node"]):
            specs.setdefault(node["id"], _spec_record(node))
    return {
        "root": spec_id,
        "edges": [{"from": r["src"], "type": r["rel"], "to": r["dst"]} for r in recs],
        "specs": specs,
    }


@mcp.tool
def index_status() -> dict:
    """Index metadata for audits: git revision ingested, embedding model(s)
    present, spec/chunk counts, dangling edges recorded at ingest time.
    This is what housekeeping checks against spec-repo."""
    with neo.session() as session:
        meta = session.run("MATCH (m:IndexMeta {id:'singleton'}) RETURN m").single()
        n_specs = session.run("MATCH (s:Spec) RETURN count(s) AS c").single()["c"]
        models = session.run(
            "MATCH (s:Spec) RETURN collect(DISTINCT s.embedding_model) AS m"
        ).single()["m"]
    q_count = qdrant.count(COLLECTION).count if qdrant.collection_exists(COLLECTION) else 0
    return {
        "meta": dict(meta["m"]) if meta else None,
        "neo4j_spec_count": n_specs,
        "qdrant_chunk_count": q_count,
        "embedding_models_present": models,
        "query_embedding_model": _model,
        "consistent_embedding_model": models == [_model] if models else False,
    }


@mcp.custom_route("/health", methods=["GET"])
async def health(request: Request) -> JSONResponse:
    return JSONResponse({"status": "ok"})


if __name__ == "__main__":
    mcp.run(transport="http", host="0.0.0.0", port=8080)
