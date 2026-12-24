#!/usr/bin/env python3
"""One-shot embedding CLI for the pi-extension-sqlite-history `command` provider.

Uses fastembed (ONNX) so it runs with plain Python + uv — no Ollama or daemon needed.

Protocol (stdin -> stdout):
  stdin:  {"kind": "document"|"query", "model": "...", "texts": ["..."]}
  stdout: {"embeddings": [[float, ...], ...]}

Setup (one-time):
  uv venv ~/.pi/agent/embed-venv
  uv pip install --python ~/.pi/agent/embed-venv/bin/python fastembed

Configure in ~/.pi/agent/settings.json:
  {
    "sqliteHistory": {
      "embedProvider": "command",
      "embedModel": "bge-small",
      "embedCommand": "~/.pi/agent/embed-venv/bin/python ~/.local/bin/local-embed.py"
    }
  }

Note: query-time embedding has a 3s timeout in the extension. A warm run of this
script takes ~0.3s; the first run downloads the model (~130 MB) and must be done
before search (e.g. run `/history-embed` once).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

MODEL_ALIASES = {
    "bge-small": "BAAI/bge-small-en-v1.5",
    "bge-base": "BAAI/bge-base-en-v1.5",
    "minilm": "sentence-transformers/all-MiniLM-L6-v2",
}
DEFAULT_MODEL = "BAAI/bge-small-en-v1.5"
CACHE_DIR = Path.home() / ".cache" / "fastembed"


def resolve_model(name: str | None) -> str:
    if not name:
        return DEFAULT_MODEL
    return MODEL_ALIASES.get(name, name)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception as exc:  # noqa: BLE001
        print(f"invalid stdin json: {exc}", file=sys.stderr)
        return 2

    texts = payload.get("texts") or []
    if not texts:
        print(json.dumps({"embeddings": []}))
        return 0

    model_name = resolve_model(payload.get("model"))

    from fastembed import TextEmbedding

    model = TextEmbedding(model_name=model_name, cache_dir=str(CACHE_DIR))
    vectors = [list(map(float, v)) for v in model.embed(texts)]
    print(json.dumps({"embeddings": vectors}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
