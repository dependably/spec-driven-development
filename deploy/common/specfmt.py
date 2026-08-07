"""Spec format: parsing, validation, and chunking.

The single source of truth for what a valid spec is. Deliberately free of any
store client, so the same rules can run in three places without dragging Qdrant
and Neo4j along:

  - the ingest job, before it writes anything;
  - a spec-repo CI job, per merge request, on one spec at a time;
  - anything else that needs to read the corpus.

Ingest hard-fails the whole run on one bad spec, which is correct for an index
but useless as author feedback — you learn your spec is malformed when the
nightly re-index dies. Keeping the rules importable is what lets CI tell an
author which line is wrong, in their own MR, before it reaches the index.

Vendored into the spec repo by tools/vendor.sh; CI there checks the copy still
matches this file, so the two cannot drift.
"""

import os
import re

import yaml

EDGE_TYPES = {
    "supersedes": "SUPERSEDES",
    "depends-on": "DEPENDS_ON",
    "references": "REFERENCES",
    "conflicts-with": "CONFLICTS_WITH",
    "implements": "IMPLEMENTS",
    "amends": "AMENDS",
}
# kind -> the specs/ subdirectory it must live in.
KIND_DIRS = {
    "adr": "adr",
    "architecture": "architecture",
    "design": "design",
    "work-item": "work-items",
}
STATUSES = {"draft", "in-review", "active", "superseded", "withdrawn"}
WORK_ITEM_TYPES = {"bug", "task", "feature"}
# How the spec came to exist. "reconstructed" means sdd-backfill built it from
# forge history rather than someone writing it at decision time — it must stay
# visibly distinguishable all the way through to retrieval.
PROVENANCES = {"authored", "reconstructed"}
STANDING_KINDS = {"adr", "architecture", "design"}
CHUNK_MAX_CHARS = 3000
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")


def load_taxonomy(repo: str) -> set[str]:
    """Controlled vocabulary for `components:`, from taxonomy.yml at repo root.

    Groups are presentational; membership is flat. A term absent here is a
    rejected spec, not a new tag — that is the whole point of the file.
    """
    path = os.path.join(repo, "taxonomy.yml")
    if not os.path.exists(path):
        raise ValueError("spec-repo has no taxonomy.yml at its root (required for components:)")
    doc = yaml.safe_load(open(path, encoding="utf-8")) or {}
    if not isinstance(doc, dict):
        raise ValueError("taxonomy.yml is not a mapping of group -> [terms]")
    terms = {str(t) for group in doc.values() for t in (group or [])}
    if not terms:
        raise ValueError("taxonomy.yml defines no terms")
    return terms


def split_source_ref(ref: str) -> tuple[str, str | None]:
    """`path` or `path#Symbol` -> (path, symbol|None)."""
    if "#" in ref:
        path, _, symbol = ref.partition("#")
        return path, (symbol or None)
    return ref, None


def parse_spec(path: str, specs_dir: str, taxonomy: set[str]) -> dict:
    text = open(path, encoding="utf-8").read()
    m = re.match(r"\A---\n(.*?)\n---\n(.*)\Z", text, re.DOTALL)
    if not m:
        raise ValueError("no YAML frontmatter")
    try:
        meta = yaml.safe_load(m.group(1))
    except yaml.YAMLError as e:
        # Almost always an unquoted value containing a colon. Report it as a
        # named finding next to every other malformed spec, not as a traceback.
        detail = str(e).replace("\n", " ")
        raise ValueError(f"frontmatter is not valid YAML: {detail}") from None
    if not isinstance(meta, dict):
        raise ValueError("frontmatter is not a mapping")
    for field in ("id", "title", "kind", "status"):
        if not meta.get(field):
            raise ValueError(f"missing required frontmatter field {field!r}")

    spec_id, kind = str(meta["id"]), str(meta["kind"])
    if kind not in KIND_DIRS:
        raise ValueError(f"unknown kind {kind!r}; valid: {sorted(KIND_DIRS)}")
    status = str(meta["status"])
    if status not in STATUSES:
        raise ValueError(f"unknown status {status!r}; valid: {sorted(STATUSES)}")
    decided = str(meta.get("decided") or "")
    if kind == "adr" and not DATE_RE.fullmatch(decided):
        raise ValueError("kind: adr requires decided: YYYY-MM-DD")

    # Layout checks. Both catch the same error — a spec copied as a starting
    # point and only half re-edited — which is otherwise invisible until
    # someone retrieves the wrong document.
    rel = os.path.relpath(path, specs_dir)
    subdir = os.path.dirname(rel).split(os.sep)[0]
    if subdir != KIND_DIRS[kind]:
        raise ValueError(
            f"kind {kind!r} belongs in specs/{KIND_DIRS[kind]}/, found in specs/{subdir}/")
    stem = os.path.basename(path)[: -len(".md")]
    if not stem.startswith(spec_id):
        raise ValueError(f"filename {stem!r} does not start with id {spec_id!r}")

    provenance = str(meta.get("provenance") or "authored")
    if provenance not in PROVENANCES:
        raise ValueError(f"unknown provenance {provenance!r}; valid: {sorted(PROVENANCES)}")
    evidence = [str(e) for e in (meta.get("evidence") or [])]
    if provenance == "reconstructed":
        # A reconstruction with no citations is indistinguishable from invention,
        # which is the one thing backfill must never put in the corpus.
        if not evidence:
            raise ValueError("provenance: reconstructed requires a non-empty evidence: list")
        if status == "active":
            raise ValueError(
                "provenance: reconstructed cannot be status: active — a human "
                "promotes a reconstruction after reviewing it")
    elif evidence:
        raise ValueError("evidence: is only valid on provenance: reconstructed")

    # `reviewed_at` is the drift baseline. It must be a date the author set
    # deliberately, never the spec file's git mtime: a repo-wide cosmetic commit
    # would otherwise reset every spec's clock at once and silently disarm the
    # whole drift audit.
    reviewed_at = str(meta.get("reviewed_at") or "")
    if reviewed_at and not DATE_RE.fullmatch(reviewed_at):
        raise ValueError(f"reviewed_at must be YYYY-MM-DD, got {reviewed_at!r}")

    components = meta.get("components") or []
    if not isinstance(components, list) or not components:
        raise ValueError("components: must list at least one taxonomy term")
    unknown = [str(c) for c in components if str(c) not in taxonomy]
    if unknown:
        raise ValueError(f"components not in taxonomy.yml: {unknown}")

    work_item_type = str(meta.get("work_item_type") or "")
    if kind == "work-item":
        if work_item_type not in WORK_ITEM_TYPES:
            raise ValueError(
                f"kind: work-item requires work_item_type in {sorted(WORK_ITEM_TYPES)}")
        if not meta.get("issue"):
            raise ValueError("kind: work-item requires an issue: URL")
    elif work_item_type:
        raise ValueError(f"work_item_type is only valid on kind: work-item (kind: {kind})")

    source_refs = [str(p) for p in (meta.get("source_refs") or [])]
    for ref in source_refs:
        ref_path, symbol = split_source_ref(ref)
        if not ref_path:
            raise ValueError(f"source_refs entry has no path: {ref!r}")
        if symbol is not None and not symbol.strip():
            raise ValueError(f"source_refs entry has an empty symbol anchor: {ref!r}")

    corrections = meta.get("corrections") or []
    if not isinstance(corrections, list):
        raise ValueError("corrections: must be a list")
    for entry in corrections:
        if not isinstance(entry, dict) or not entry.get("date") or not entry.get("what"):
            raise ValueError(
                "each corrections entry needs at least `date:` and `what:` — a "
                "correction with no record of what changed is not a log")
        if not DATE_RE.fullmatch(str(entry["date"])):
            raise ValueError(f"corrections date must be YYYY-MM-DD, got {entry['date']!r}")

    edges = meta.get("edges") or {}
    unknown_edges = sorted(set(edges) - set(EDGE_TYPES))
    if unknown_edges:
        raise ValueError(f"unknown edge types: {unknown_edges}")
    if kind != "work-item":
        for k in ("implements", "amends"):
            if edges.get(k):
                raise ValueError(f"{k!r} edges originate from work-item specs only")

    return {
        "id": spec_id,
        "title": str(meta["title"]),
        "kind": kind,
        "status": status,
        "decided": decided,
        "reviewed_at": reviewed_at,
        "provenance": provenance,
        "evidence": evidence,
        "components": [str(c) for c in components],
        "work_item_type": work_item_type,
        "issue": str(meta.get("issue", "")),
        "mr": str(meta.get("mr", "")),
        "source_refs": source_refs,
        "corrections": [
            f"{e['date']}: {e['what']}" for e in corrections
        ],
        "edges": {k: [str(t) for t in (edges.get(k) or [])] for k in EDGE_TYPES},
        "body": m.group(2).strip(),
    }


def policy_warnings(spec: dict) -> list[str]:
    """Non-structural gaps: the spec parses, but something is missing.

    Kept separate from parse errors on purpose. Ingest must not refuse to build
    the whole index because one spec lacks a review date — that is a metadata
    gap, not corruption, and taking retrieval offline over it is worse than the
    gap. CI treats these as failures, where the cost lands on the one MR that
    introduced them; ingest reports them and carries on.
    """
    out = []
    if spec["kind"] in STANDING_KINDS and spec["status"] == "active":
        if not spec["reviewed_at"]:
            out.append(
                "active standing spec has no reviewed_at — it has opted out of "
                "drift detection")
        if not spec["source_refs"]:
            out.append(
                "active standing spec has no source_refs — nothing links it to "
                "the code it describes")
    return out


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


def oversized_sections(spec: dict) -> list[tuple[str, int, int]]:
    """H2 sections that exceed the chunk cap, as (heading, chars, chunks).

    A section over the cap is split mid-prose — often mid-table — so half of it
    retrieves without the heading that gives it meaning. CONVENTIONS says H2s
    are the retrieval unit; this is what tells an author when one stopped being
    a unit.
    """
    over = []
    for section in re.split(r"(?m)^(?=## )", spec["body"]):
        section = section.strip()
        if len(section) <= CHUNK_MAX_CHARS:
            continue
        heading = section.splitlines()[0].strip()
        over.append((heading, len(section), -(-len(section) // CHUNK_MAX_CHARS)))
    return over
