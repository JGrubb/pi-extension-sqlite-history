# pi-extension-sqlite-history

A local, zero-daemon SQLite + FTS5 + pluggable semantic search extension for [Pi](https://github.com/earendil-works/pi).

Mirrors Pi's JSONL sessions, turns, messages, and paired tool calls (`bash`, `read`, `edit`, `write`, MCP tools, etc.) into `~/.pi/agent/history/history.db` using Node's built-in `node:sqlite` (`DatabaseSync`) — no native addons, no external database server, and zero required network calls.

## Features

- **Real-time SQLite write-through:** Captures sessions, turns, messages, token/cost usage, and tool-call execution durations via Pi lifecycle hooks (`turn_end`, `agent_settled`, `tool_execution_end`, `session_info_changed`, `session_compact`, `session_tree`).
- **Incremental JSONL backfill:** Syncs existing `~/.pi/agent/sessions/**/*.jsonl` files keyed by `(file_path, mtime_ms, size_bytes)` so unchanged files are skipped in milliseconds.
- **SQLite FTS5 full-text search:** Indexes conversation text, commands, target file paths, tool arguments, and capped tool outputs while filtering out `system` prompts and repetitive injected boilerplate. Automatically quotes punctuated identifiers (`PROJ-123`, `config.ts`, `--flag`).
- **Pluggable semantic search (optional):** Generates L2-normalized `Float32Array` turn embeddings via **Ollama**, any **OpenAI-compatible `/v1/embeddings` endpoint** (LM Studio, llama-server, vLLM, OpenAI, etc.), any **local CLI command** (MLX, ONNX, `llama-embedding`, Python scripts), or **none** (pure FTS5 + SQL). Fuses BM25 + cosine similarity via Reciprocal Rank Fusion (RRF) and fails open to FTS5 if the embedder is unavailable.
- **Read-only SQL access:** Exposes `history_sql` backed by `DatabaseSync(..., { readOnly: true })` and `PRAGMA query_only = ON` so the agent can run ad-hoc queries over past work.

## Requirements

- **Node.js >= 22.5.0** (built-in `node:sqlite` with FTS5)
- **Optional:** An embedding backend (`ollama`, any OpenAI-compatible server, or a local CLI script) if you want semantic search on top of FTS5

## Installation

```bash
pi install git:github.com/JGrubb/pi-extension-sqlite-history
```

Or try it for a single session without installing:

```bash
pi -e git:github.com/JGrubb/pi-extension-sqlite-history
```

Inside Pi, run `/history-reindex` to backfill existing JSONL sessions (and `/history-embed` if you enabled an embedding provider).

## Embedding providers

Configure via `~/.pi/agent/settings.json` under `sqliteHistory` or via environment variables:

### 1. Ollama (default, local)

```bash
ollama pull nomic-embed-text
```

```json
{
  "sqliteHistory": {
    "embedProvider": "ollama",
    "embedModel": "nomic-embed-text",
    "embedBaseUrl": "http://127.0.0.1:11434"
  }
}
```

### 2. OpenAI-compatible `/v1/embeddings` (LM Studio, llama-server, vLLM, OpenAI, etc.)

```json
{
  "sqliteHistory": {
    "embedProvider": "openai",
    "embedBaseUrl": "http://127.0.0.1:1234/v1",
    "embedModel": "text-embedding-nomic-embed-text-v1.5",
    "embedApiKey": "$OPENAI_API_KEY"
  }
}
```

### 3. Local command / script (MLX, ONNX, `llama-embedding`, Python, etc.)

Receives `{ "kind": "document" | "query", "model": "...", "texts": ["..."] }` on `stdin` and writes `{ "embeddings": [[...], ...] }` (or `[[...], ...]`) to `stdout`:

```json
{
  "sqliteHistory": {
    "embedProvider": "command",
    "embedModel": "mlx-bge-small",
    "embedCommand": "python3 ~/.local/bin/local-embed.py"
  }
}
```

#### Python + fastembed (no Ollama, no daemon)

A ready-to-use one-shot script is included at [`scripts/local-embed.py`](scripts/local-embed.py). It uses [fastembed](https://github.com/qdrant/fastembed) (ONNX) and supports model aliases `bge-small` (default, 384-dim), `bge-base`, and `minilm`:

```bash
uv venv ~/.local/embed-venv
uv pip install --python ~/.local/embed-venv/bin/python fastembed
# Warm the model cache once (the first run downloads ~130 MB)
echo '{"kind":"query","model":"bge-small","texts":["warmup"]}' \
  | ~/.local/embed-venv/bin/python scripts/local-embed.py > /dev/null
```

```json
{
  "sqliteHistory": {
    "embedProvider": "command",
    "embedModel": "bge-small",
    "embedCommand": "/Users/you/.local/embed-venv/bin/python /path/to/scripts/local-embed.py"
  }
}
```

Query-time embeddings have a **3 second timeout** in the extension, so keep script startup fast — a warm `fastembed` run is ~0.3s, while cold model loads or larger models may miss the cutoff. Generate document embeddings once with `/history-embed` (30s per batch of 32).

### 4. FTS5 + SQL only (no embeddings)

```json
{
  "sqliteHistory": {
    "embedProvider": "none"
  }
}
```

You can also register an in-process provider programmatically via `registerEmbedProvider(name, provider)`.

## Tools exposed to the model

- **`history_search`** — Hybrid (FTS5 + local semantic RRF), `fts`-only, or `semantic`-only search with filters for `scope` (`all | messages | tools`), `project_filter`, `role`, `tool_name`, `errors_only`, `since` (`24h`, `7d`, `2w`, ISO date), and `exclude_bots` (default `true`).
- **`history_session`** — Inspect turns around a hit (`around_turn`, `turn_window`), or fetch a single `entry_id` untruncated.
- **`history_sql`** — Run read-only `SELECT` / `WITH` / `EXPLAIN` / `PRAGMA` queries against `sessions`, `messages`, `tool_calls`, `turn_embeddings`, `recent_sessions`, `messages_fts`, and `tool_calls_fts` (capped at 100 rows / 24 KB).

## Slash commands

- `/history-stats` — Show DB size, session/turn/message/tool-call counts, and embedding coverage.
- `/history-reindex [--full]` — Incrementally index all `~/.pi/agent/sessions/**/*.jsonl` files (or `--full` to re-scan everything).
- `/history-embed [--all-actors] [--limit N]` — Generate local Ollama embeddings for unembedded turns.
- `/history-search <query>` — Run a quick hybrid search from the prompt bar.

## Configuration

Optional settings in `~/.pi/agent/settings.json`:

```json
{
  "sqliteHistory": {
    "dbPath": "~/.pi/agent/history/history.db",
    "embedEnabled": true,
    "ollamaUrl": "http://127.0.0.1:11434",
    "embedModel": "nomic-embed-text"
  }
}
```

Or via environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PI_HISTORY_DB_PATH` | `~/.pi/agent/history/history.db` | SQLite database file path |
| `PI_HISTORY_SESSIONS_DIR` | `~/.pi/agent/sessions` | Directory scanned during backfill |
| `PI_HISTORY_EMBED` | `1` | Set to `0` to disable embeddings (FTS5 + SQL only) |
| `PI_HISTORY_EMBED_PROVIDER` | `ollama` | `ollama`, `openai`, `command`, `none`, or custom registered ID |
| `PI_HISTORY_EMBED_MODEL` | `nomic-embed-text` / `text-embedding-3-small` | Model name for the selected provider |
| `PI_HISTORY_EMBED_BASE_URL` | `http://127.0.0.1:11434` / `https://api.openai.com/v1` | Endpoint base URL (`PI_HISTORY_OLLAMA_URL` also supported) |
| `PI_HISTORY_EMBED_API_KEY` | — | Optional bearer token (`$ENV_VAR` indirection supported) |
| `PI_HISTORY_EMBED_DIMS` | — | Optional `dimensions` parameter for OpenAI-compatible endpoints |
| `PI_HISTORY_EMBED_COMMAND` | — | Shell command for `embedProvider="command"` |
| `PI_HISTORY_BOT_PATTERNS` | — | Comma-separated `cwd`/path substrings to tag as `actor='bot'` |

## Tests

```bash
npm test
```
