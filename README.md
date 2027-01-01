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

## Importing your Claude history

If you are migrating from Claude, the bundled importer folds your Claude transcripts into the same `history.db`, so `history_search` and `history_handoff` see your prior work from day one. It is stdlib-only Python 3 and idempotent — re-run it any time.

```bash
python3 ~/.pi/agent/git/github.com/JGrubb/pi-extension-sqlite-history/scripts/import-claude.py
```

(If you cloned the repo instead of installing via `pi install`, the script is at `scripts/import-claude.py` in your clone.)

What it reads, and what each source becomes:

| Source | Location | Project in `history.db` |
|---|---|---|
| Claude Code | `~/.claude/projects/*/*.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`) | `claude-code/<folder>` |
| Claude Code subagents | `~/.claude/projects/*/*/subagents/agent-*.jsonl` | same, linked via `parent_session` |
| Claude Desktop / Cowork | `local-agent-mode-sessions/*/*/local_*/.claude/projects/*/*.jsonl` (macOS `~/Library/Application Support/Claude/`, Linux `~/.config/Claude/`, Windows `%APPDATA%\Claude\`) | `claude-cowork/<selected folder>` |
| Cowork subagents | `…/subagents/agent-*.jsonl` | same, linked via `parent_session` |
| claude.ai chats | `conversations.json` from a data export, via `--export PATH` or dropped at `~/Downloads/conversations.json` / `~/.local/share/claude-export/conversations.json` | `claude-chat` |

Notes:

- **claude.ai chats need an export.** They live server-side, not on disk: in Claude, Settings → Privacy → Export data, wait for the email, then `unzip` and point `--export` at `conversations.json`.
- **Subagent sidechains** carry their parent's `sessionId`, so they are stored as `<parent>:agent:<agentId>` sessions with `parent_session` set, instead of colliding with the parent.
- **Tool calls are paired** (assistant `tool_use` + user `tool_result`), with result text capped the same way the live ingester caps it.
- **Not imported:** the `audit.jsonl` beside each Cowork `local_*` run. It is a large raw API event log whose conversation content is already covered by the `.claude` transcripts.
- A fresh machine works too: if the database does not exist yet, the importer creates the schema (identical to the extension's), and it respects `--db`, `$PI_HISTORY_DB_PATH`, or `sqliteHistory.dbPath` in `~/.pi/agent/settings.json`.
- Imports are exact copies, not summaries, and they keep the original timestamps, so chronological search and handoff ordering stay accurate.

Useful flags: `--dry-run` (parse and report, write nothing), `--no-subagents`, `--verbose`, `--db PATH`, `--export PATH` (repeatable).

After importing, run `/history-embed` inside Pi to generate embeddings for the new turns (or run the backfill once on next start). Then `/reload` if Pi is already open.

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
- **`history_handoff`** — Dig up everything local history knows about **one topic** (e.g. `"valhalla garbage collection"`, `"litellm broker"`, `"FIN-701"`). Pure SQL across four channels (full-text recall, touched paths, commands run, matching sessions) plus extracted ticket/bucket/table anchors, handed straight to the active model with zero extra LLM calls.

## Slash commands

- `/history-stats` — Show DB size, session/turn/message/tool-call counts, and embedding coverage.
- `/history-reindex [--full]` — Incrementally index all `~/.pi/agent/sessions/**/*.jsonl` files (or `--full` to re-scan everything).
- `/history-embed [--all-actors] [--limit N]` — Generate local Ollama embeddings for unembedded turns.
- `/history-search <query>` — Run a quick hybrid search from the prompt bar.
- `/history-handoff <topic>` — Print the four-channel SQL evidence dig for a topic.
- `/history-backfill-boilerplate` — One-shot: reclassify already-ingested harness preambles (Orca dispatcher briefs, automations, coordination mail) as boilerplate and clear them from FTS. Needed once after upgrading an existing DB, since ingested rows are never revisited.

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
| `PI_HISTORY_HARNESS` | `orca` | Comma-separated bundled harness profiles for boilerplate detection; `none` drops all harness-specific rules |
| `PI_HISTORY_BOILERPLATE_PREFIXES` | — | Comma-separated raw prefix additions |
| `PI_HISTORY_BOILERPLATE_INFIXES` | — | Comma-separated raw substring additions |
| `PI_HISTORY_BOILERPLATE_PATTERNS` | — | Comma-separated raw regex sources (invalid entries ignored) |
| `PI_HISTORY_BOILERPLATE_OFF` | — | Set to `1` to disable all profiles and env additions, leaving only the neutral core |

## Topic handoff (`history_handoff`)

`history_handoff` sweeps a topic over 180 days by default, gathering evidence through four independent SQL channels so a thread is found even when wording drifted over months: full-text recall (terms OR-ed for recall, then ranked by how many topic terms each match contains), paths touched, commands run, and sessions whose prompts mention the topic. Ticket keys, buckets, and table names are extracted as anchors from both the matched messages and the matching sessions' full transcripts, and returned directly to the active model with no intermediate LLM call.

## Harness boilerplate (pluggable)

Session transcripts frequently contain harness-injected text that arrives as an ordinary `user` turn but carries no human intent — dispatcher briefs, automations, coordination mail, wakeup notices. Left alone, this text dominates search results and topic digs.

The classifier has a **harness-neutral core** plus named **profiles**:

- **Core (always on):** Pi's own injected context blocks (`<beads-context>`, `<working_trajectory>`, `<memory-context>`), and the generic `──── From: <CHANNEL>:<ID> (kind) ────` mail-envelope shape. The envelope rule keys on the *format*, not on any one orchestrator, so a different tool using the same envelope is handled with no configuration.
- **Profiles:** harness-specific rules. Bundled: `orca`. Default selection matches what this machine runs; the plugin does not depend on it.

Points to note:

- `PI_HISTORY_HARNESS=none` drops every harness-specific rule and leaves only the neutral core. Nothing about the plugin requires Orca.
- Custom harnesses are declared in `settings.json` as `harnessProfiles` entries using `prefixes` (matched with `startsWith`), `infixes` (`includes`), and `patterns` (regex source strings, matched with the `m` flag).
- Raw additions can be layered on with `PI_HISTORY_BOILERPLATE_PREFIXES` / `_INFIXES` / `_PATTERNS` (comma-separated). An invalid regex is ignored rather than breaking classification.
- `PI_HISTORY_BOILERPLATE_OFF=1` disables profiles and env additions entirely, leaving only the neutral core.

```json
{
  "sqliteHistory": {
    "harness": "none",
    "harnessProfiles": {
      "acme": {
        "label": "Acme Orchestrator",
        "prefixes": ["[ACME-DISPATCH]"],
        "infixes": ["acme coordinator cannot see"],
        "patterns": ["^\\[ACME-[A-Z]+\\]"]
      }
    }
  }
}
```

Because messages insert with `ON CONFLICT DO NOTHING`, changing these rules does not reclassify rows that are already in the database. Run `/history-backfill-boilerplate` once after changing rules to apply them to history.

## Tests

```bash
npm test
```
