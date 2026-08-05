"""Shared embedding client for ingest and query-api.

Provider is a config toggle (METHODOLOGY.md §9): a local Ollama container or
any OpenAI-compatible /v1/embeddings endpoint. Both services must resolve to
the same provider+model or the index is inconsistent — the model id returned
here is what gets stamped into every spec's metadata.
"""

import os

import httpx


def _read_secret(env_name: str) -> str | None:
    path = os.environ.get(f"{env_name}_FILE")
    if path and os.path.exists(path):
        return open(path).read().strip() or None
    return os.environ.get(env_name) or None


def get_embedder():
    """Returns (model_id, embed_fn) where embed_fn(list[str]) -> list[list[float]]."""
    provider = os.environ.get("EMBEDDINGS_PROVIDER", "ollama")
    model = os.environ["EMBEDDING_MODEL"]

    if provider == "ollama":
        base = os.environ.get("OLLAMA_URL", "http://ollama:11434").rstrip("/")

        def embed(texts: list[str]) -> list[list[float]]:
            r = httpx.post(
                f"{base}/api/embed",
                json={"model": model, "input": texts},
                timeout=300,
            )
            r.raise_for_status()
            return r.json()["embeddings"]

    elif provider == "openai":
        base = os.environ["EMBEDDINGS_URL"].rstrip("/")
        key = _read_secret("EMBEDDINGS_API_KEY")
        headers = {"Authorization": f"Bearer {key}"} if key else {}

        def embed(texts: list[str]) -> list[list[float]]:
            r = httpx.post(
                f"{base}/v1/embeddings",
                headers=headers,
                json={"model": model, "input": texts},
                timeout=300,
            )
            r.raise_for_status()
            data = sorted(r.json()["data"], key=lambda d: d["index"])
            return [d["embedding"] for d in data]

    else:
        raise ValueError(f"EMBEDDINGS_PROVIDER must be 'ollama' or 'openai', got {provider!r}")

    return model, embed
