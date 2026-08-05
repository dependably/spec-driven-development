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
EDGE_RELS = {"SUPERSEDES", "DEPENDS_ON", "REFERENCES", "CONFLICTS_WITH"}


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


@mcp.tool
def search_specs(
    query: str,
    limit: int = 5,
    type: str | None = None,
    status: str | None = None,
) -> list[dict]:
    """Vector search over spec bodies. Returns best-matching chunks grouped by
    spec, highest score first. Optional filters: type (bug|task|feature),
    status (draft|in-review|final)."""
    conditions = []
    if type:
        conditions.append(FieldCondition(key="type", match=MatchValue(value=type)))
    if status:
        conditions.append(FieldCondition(key="status", match=MatchValue(value=status)))
    vec = _embed([query])[0]
    points = qdrant.query_points(
        COLLECTION,
        query=vec,
        limit=max(limit * 3, limit),  # over-fetch; chunks collapse per spec
        query_filter=Filter(must=conditions) if conditions else None,
    ).points

    by_spec: dict[str, dict] = {}
    for p in points:
        sid = p.payload["spec_id"]
        if sid not in by_spec:
            by_spec[sid] = {
                "spec_id": sid,
                "title": p.payload["title"],
                "type": p.payload["type"],
                "status": p.payload["status"],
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
    return spec


@mcp.tool
def traverse(spec_id: str, edge_types: list[str] | None = None, depth: int = 1) -> dict:
    """Walk GraphRAG edges from a spec (both directions). edge_types subset of
    SUPERSEDES, DEPENDS_ON, REFERENCES, CONFLICTS_WITH (default all);
    depth 1-3. Returns the reachable subgraph."""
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
