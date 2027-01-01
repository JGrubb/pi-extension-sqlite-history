# pi-extension-sqlite-history

Search your past [Pi](https://github.com/earendil-works/pi) sessions locally with SQLite.

Every session, turn, message, and tool call gets mirrored into `~/.pi/agent/history/history.db` using Node's built-in `node:sqlite`. No background daemon, no native build step, and no network calls unless you turn on a remote embedding server.

## What it does

- **Live sync:** Records messages, token/cost stats, and tool call durations as you work (via Pi's session/turn/tool hooks).
- **Fast backfill:** Indexes your existing `~/.pi/agent/sessions/**/*.jsonl` files and skips files that haven't changed.
- **Full-text search (FTS5):** Searches messages, file paths, shell commands, tool arguments, and tool outputs. Skips system prompts and harness boilerplate, and auto-quotes things like `PROJ-123`, `config.ts`, or `--flag`.
- **Optional semantic search:** Adds meaning-based search on top of keyword search using Ollama, any OpenAI-compatible server (LM Studio, llama-server, vLLM, OpenAI), or a local script (like `fastembed` / MLX). If the embedder is down or slow, it quietly falls back to keyword search.
- **Topic handoff (`history_handoff`):** Pulls everything local history knows about one topic — matching sessions, excerpts, files touched, commands run, and ticket/table names — using pure SQL, with no extra LLM call.
- **Read-only SQL (`history_sql`):** Lets the agent run read-only SQL queries straight against your history DB.

## Requirements

- **Node.js >= 22.5.0** (for built-in `node:sqlite`)
- **Optional:** Ollama, an OpenAI-compatible server, or a local script if you want semantic search

## Install & quick start

```bash
pi install git:github.com/JGrubb/pi-extension-sqlite-history
```

Then open Pi and run the bundled onboarding skill:

```text
/skill:history-onboarding
```

It walks you through setup end-to-end:
1. Checks what you already have installed and asks whether you want **Ollama** or the **local `fastembed` script** (no background daemon), an OpenAI-compatible endpoint, or keyword-only search.
2. Installs/warms your chosen embedding backend and updates `~/.pi/agent/settings.json`.
3. Imports your existing **Pi** sessions and/or **Claude** history (Claude Code, Claude Desktop/Cowork, claude.ai exports).
4. Generates embeddings and verifies search works.

Prefer to try it for a single session without installing?

```bash
pi -e git:github.com/JGrubb/pi-extension-sqlite-history
```

Or skip the skill and set up manually with `/history-reindex` and `/history-embed`.

## Tools the model gets

- **`history_search`** — Keyword + semantic search (or either one alone). Filter by `scope` (`all | messages | tools`), `project_filter`, `role`, `tool_name`, `errors_only`, `since` (`24h`, `7d`, `2w`, or ISO date), and `exclude_bots` (default `true`).
- **`history_session`** — Read turns around a search hit (`around_turn`, `turn_window`) or pull one `entry_id` in full.
- **`history_handoff`** — Gather everything about a single topic (default: last 180 days) across four SQL passes: full-text matches, touched paths, commands run, and matching sessions, plus extracted ticket/bucket/table names.
- **`history_sql`** — Run read-only `SELECT` / `WITH` / `EXPLAIN` / `PRAGMA` queries against `sessions`, `messages`, `tool_calls`, `turn_embeddings`, `recent_sessions`, `messages_fts`, and `tool_calls_fts` (capped at 100 rows / 24 KB).

## Slash commands

- `/history-stats` — DB size, row counts, and embedding coverage.
- `/history-reindex [--full]` — Import new/changed Pi session files (`--full` rescans everything).
- `/history-embed [--all-actors] [--limit N]` — Embed turns that don't have embeddings yet using your configured provider.
- `/history-search <query>` — Quick search from the prompt bar.
- `/history-handoff <topic>` — Print the four-channel SQL dig for a topic.
- `/history-backfill-boilerplate` — Re-check already-imported user messages against your current boilerplate rules and strip them from search.

## Importing your Claude history

If you're coming from Claude, run the bundled Python 3 script (stdlib-only, safe to re-run) to pull your old chats into the same `history.db`:

```bash
python3 ~/.pi/agent/git/github.com/JGrubb/pi-extension-sqlite-history/scripts/import-claude.py
```

(If you cloned the repo directly, run `python3 scripts/import-claude.py` from your clone.)

| Source | Where it looks | Project name in DB |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/*/*.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`) | `claude-code/<folder>` |
| Claude Code subagents | `~/.claude/projects/*/*/subagents/agent-*.jsonl` | same (linked via `parent_session`) |
| Claude Desktop / Cowork | `local-agent-mode-sessions/*/*/local_*/.claude/projects/*/*.jsonl` (macOS `~/Library/Application Support/Claude/`, Linux `~/.config/Claude/`, Windows `%APPDATA%\Claude\`) | `claude-cowork/<folder>` |
| Cowork subagents | `…/subagents/agent-*.jsonl` | same (linked via `parent_session`) |
| claude.ai web chats | `conversations.json` via `--export PATH` (or auto-found in `~/Downloads` / `~/.local/share/claude-export`) | `claude-chat` |

A few details:
- **claude.ai chats** aren't on disk — export them in Claude (*Settings → Privacy → Export data*), unzip, and pass `--export path/to/conversations.json`.
- **Subagents** are stored as `<parent>:agent:<agentId>` with `parent_session` set so they don't overwrite the parent session.
- **Cowork `audit.jsonl`** is skipped (it's a raw API log; the `.claude` transcripts already have the conversation).
- Works on a fresh machine: creates the DB schema if it doesn't exist yet.
- Flags: `--dry-run`, `--no-subagents`, `--verbose`, `--db PATH`, `--export PATH` (repeatable).

After importing, run `/history-embed` in Pi if you use semantic search (and `/reload` if Pi is already open).

## Embedding providers

Configure under `sqliteHistory` in `~/.pi/agent/settings.json` (or with env vars below).

### 1. Ollama (default)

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

### 2. OpenAI-compatible `/v1/embeddings`

Works with LM Studio, llama-server, vLLM, OpenAI, etc.:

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

### 3. Local command / script (no daemon)

Any script that reads `{ "kind": "document" | "query", "model": "...", "texts": ["..."] }` on stdin and prints `{ "embeddings": [[...], ...] }` (or `[[...], ...]`) on stdout:

```json
{
  "sqliteHistory": {
    "embedProvider": "command",
    "embedModel": "bge-small",
    "embedCommand": "/Users/you/.local/embed-venv/bin/python /path/to/scripts/local-embed.py"
  }
}
```

[`scripts/local-embed.py`](scripts/local-embed.py) is included and uses [`fastembed`](https://github.com/qdrant/fastembed) (ONNX) with aliases `bge-small` (default, 384-dim), `bge-base`, and `minilm`:

```bash
uv venv ~/.local/embed-venv
uv pip install --python ~/.local/embed-venv/bin/python fastembed
# Warm the cache once (~130 MB download)
echo '{"kind":"query","model":"bge-small","texts":["warmup"]}' \
  | ~/.local/embed-venv/bin/python scripts/local-embed.py > /dev/null
```

Keep startup fast: search-time query embeddings time out after **3 seconds** (warm `fastembed` takes ~0.3s). Bulk `/history-embed` runs have a 30s timeout per batch of 32.

### 4. Keyword search only (no embeddings)

```json
{
  "sqliteHistory": {
    "embedProvider": "none"
  }
}
```

You can also register a custom provider in code with `registerEmbedProvider(name, provider)`.

## Configuration

Settings in `~/.pi/agent/settings.json` (use full paths for `dbPath`, not `~`):

```json
{
  "sqliteHistory": {
    "dbPath": "/Users/you/.pi/agent/history/history.db",
    "embedEnabled": true,
    "embedProvider": "ollama",
    "embedBaseUrl": "http://127.0.0.1:11434",
    "embedModel": "nomic-embed-text"
  }
}
```

Environment variables (override `settings.json`):

| Variable | Default | What it does |
| --- | --- | --- |
| `PI_HISTORY_DB_PATH` | `~/.pi/agent/history/history.db` | SQLite file path |
| `PI_HISTORY_SESSIONS_DIR` | `~/.pi/agent/sessions` | Pi sessions folder to scan |
| `PI_HISTORY_EMBED` | `1` | Set to `0` to turn off embeddings |
| `PI_HISTORY_EMBED_PROVIDER` | `ollama` | `ollama`, `openai`, `command`, `none`, or custom ID |
| `PI_HISTORY_EMBED_MODEL` | `nomic-embed-text` / `text-embedding-3-small` | Model name |
| `PI_HISTORY_EMBED_BASE_URL` | `http://127.0.0.1:11434` / `https://api.openai.com/v1` | Endpoint URL (`PI_HISTORY_OLLAMA_URL` also works for Ollama) |
| `PI_HISTORY_EMBED_API_KEY` | — | Optional bearer token (`$ENV_VAR` supported) |
| `PI_HISTORY_EMBED_DIMS` | — | Optional `dimensions` param for OpenAI-compatible APIs |
| `PI_HISTORY_EMBED_COMMAND` | — | Shell command for `embedProvider="command"` |
| `PI_HISTORY_BOT_PATTERNS` | — | Comma-separated path substrings to tag as `actor='bot'` |
| `PI_HISTORY_HARNESS` | `orca` | Comma-separated boilerplate profiles (`none` disables bundled profiles) |
| `PI_HISTORY_BOILERPLATE_PREFIXES` | — | Extra prefix matches (comma-separated) |
| `PI_HISTORY_BOILERPLATE_INFIXES` | — | Extra substring matches (comma-separated) |
| `PI_HISTORY_BOILERPLATE_PATTERNS` | — | Extra regex patterns (comma-separated; invalid ones are ignored) |
| `PI_HISTORY_BOILERPLATE_OFF` | — | Set to `1` to disable all profiles and custom rules (keeps only built-in core rules) |

## Filtering harness boilerplate

Orchestrators and harnesses often inject preambles, mail envelopes, or wakeup notices as regular `user` turns. Without filtering, those drown out real search results.

- **Built-in core (always on):** Strips Pi's own injected tags (`<beads-context>`, `<working_trajectory>`, `<memory-context>`) and generic `──── From: <CHANNEL>:<ID> (kind) ────` mail envelopes.
- **Profiles:** Orca is bundled and enabled by default. Set `PI_HISTORY_HARNESS=none` (or `"harness": "none"`) if you don't use Orca.
- **Custom rules:** Add your own profiles under `sqliteHistory.harnessProfiles` in `settings.json` (`prefixes`, `infixes`, `patterns`), or pass `PI_HISTORY_BOILERPLATE_*` env vars.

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

Existing DB rows aren't updated automatically when you change rules — run `/history-backfill-boilerplate` once afterward.

## Tests

```bash
npm test
```
