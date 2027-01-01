---
name: history-onboarding
description: Guided setup for pi-extension-sqlite-history. Detects and installs a suitable local embedding backend (Ollama, fastembed via uv/Python, OpenAI-compatible, or FTS5-only), imports history from Pi and/or Claude (Claude Code, Claude Desktop/Cowork, claude.ai exports), generates embeddings, and verifies search works. Use when onboarding to sqlite-history, setting up embeddings, or importing Claude Code / Pi history.
---

# History Onboarding (`pi-extension-sqlite-history`)

Walk the user through getting local history search running end-to-end: pick and install an embedding backend, import their Pi and/or Claude transcripts, and verify hybrid search works.

Bundled scripts live two levels up from this skill directory (`../../scripts/`):
- `../../scripts/local-embed.py` — zero-daemon ONNX embedder (`fastembed`)
- `../../scripts/import-claude.py` — idempotent importer for Claude Code, Cowork, and claude.ai exports

Resolve the absolute path to the package root before referencing these scripts in commands or `settings.json`.

## Step 1: Probe the environment (read-only)

Run one quick shell check to see what is already installed and what history exists on disk:

```bash
node -v
python3 --version 2>/dev/null || echo "no python3"
command -v uv || echo "no uv"
command -v ollama && (curl -sf http://127.0.0.1:11434/api/tags | head -c 300 || echo "ollama installed, not running") || echo "no ollama"
ls -lh ~/.pi/agent/history/history.db 2>/dev/null || echo "no history.db yet"
find ~/.pi/agent/sessions -name '*.jsonl' 2>/dev/null | wc -l
find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" -name '*.jsonl' 2>/dev/null | wc -l
find "$HOME/Library/Application Support/Claude/local-agent-mode-sessions" "$HOME/.config/Claude/local-agent-mode-sessions" -name '*.jsonl' 2>/dev/null | wc -l
ls ~/Downloads/conversations.json ~/.local/share/claude-export/conversations.json 2>/dev/null || true
```

Also read `~/.pi/agent/settings.json` (if it exists) to check for an existing `sqliteHistory` block.

Verify **Node.js >= 22.5.0** (required for built-in `node:sqlite`). If older, stop and tell the user to upgrade Node first.

## Step 2: Choose and set up an embedding backend

Show what you detected, then **explicitly ask the user whether they want to use Ollama or not** (don't default to Ollama silently even if it's installed):

- **No Ollama (recommended if they want no background daemon):** Local Python + `fastembed` (`bge-small`, ~130 MB ONNX model) via the bundled `scripts/local-embed.py` — fast (~0.3s warm), self-contained, and needs nothing running in the background.
- **Ollama:** `nomic-embed-text` via local Ollama (`http://127.0.0.1:11434`) — good if they already keep Ollama running.
- **Other options (if they mention them):** an OpenAI-compatible `/v1/embeddings` server (LM Studio, `llama-server`, vLLM, OpenAI) or **keyword-only (`none`)** with zero downloads.

Confirm their choice before installing anything.

### Option 1: Local `fastembed` script (no Ollama, no daemon)

Create an isolated venv and install `fastembed`:

```bash
# With uv (preferred, fast):
uv venv "$HOME/.local/embed-venv"
uv pip install --python "$HOME/.local/embed-venv/bin/python" fastembed

# Fallback without uv:
python3 -m venv "$HOME/.local/embed-venv"
"$HOME/.local/embed-venv/bin/pip" install fastembed
```

Warm the ONNX model cache once (downloads ~130 MB on first run) and time a second warm run to verify it finishes well under the extension's **3-second** query timeout:

```bash
EMBED_PY="$HOME/.local/embed-venv/bin/python"
EMBED_SCRIPT="<ABS_PACKAGE_ROOT>/scripts/local-embed.py"

# First run: download + cache model
echo '{"kind":"query","model":"bge-small","texts":["warmup"]}' | "$EMBED_PY" "$EMBED_SCRIPT" > /dev/null

# Second run: verify warm speed (< 2s) and valid output
time echo '{"kind":"query","model":"bge-small","texts":["test query"]}' | "$EMBED_PY" "$EMBED_SCRIPT" | head -c 160
```

Config to merge into `~/.pi/agent/settings.json` under `sqliteHistory` (use resolved absolute paths, not `~`):

```json
{
  "embedEnabled": true,
  "embedProvider": "command",
  "embedModel": "bge-small",
  "embedCommand": "<ABS_HOME>/.local/embed-venv/bin/python <ABS_PACKAGE_ROOT>/scripts/local-embed.py"
}
```

### Option 2: Ollama

```bash
# If Ollama is installed but not running, ask the user to start it (e.g. `ollama serve` or the Ollama app)
ollama pull nomic-embed-text
# Smoke test
curl -sf http://127.0.0.1:11434/api/embed \
  -d '{"model":"nomic-embed-text","input":["warmup"]}' | head -c 200
```

Config to merge into `~/.pi/agent/settings.json` under `sqliteHistory`:

```json
{
  "embedEnabled": true,
  "embedProvider": "ollama",
  "embedModel": "nomic-embed-text",
  "embedBaseUrl": "http://127.0.0.1:11434"
}
```

### Option 3: OpenAI-compatible `/v1/embeddings`

Ask the user for the base URL (e.g. `http://127.0.0.1:1234/v1`), model name, and optional API key env var (use `"$ENV_VAR"` indirection rather than hardcoding secrets):

```json
{
  "embedEnabled": true,
  "embedProvider": "openai",
  "embedBaseUrl": "<BASE_URL>",
  "embedModel": "<MODEL>",
  "embedApiKey": "$OPENAI_API_KEY"
}
```

### Option 4: Keyword-only (FTS5 + SQL)

```json
{
  "embedEnabled": false,
  "embedProvider": "none"
}
```

### Updating `~/.pi/agent/settings.json` safely

- Always preserve all existing keys in `~/.pi/agent/settings.json` — only merge into `sqliteHistory`.
- If the user sets a custom `dbPath`, write an **absolute path** (`db.ts` does not expand `~`).
- If the user does **not** use Orca, mention they can also set `"harness": "none"` under `sqliteHistory`.

## Step 3: Import history (Pi and/or Claude)

Ask the user which detected sources they want to import:

### Importing Claude history (Claude Code, Desktop/Cowork, claude.ai)

Always run a `--dry-run` first so the user sees what will be imported before writing to `history.db`:

```bash
python3 "<ABS_PACKAGE_ROOT>/scripts/import-claude.py" --dry-run
```

If the user has a claude.ai export in another location, pass `--export /path/to/conversations.json` (repeatable). If they want to skip subagent sidechains, add `--no-subagents`.

Once they confirm, run the real import:

```bash
python3 "<ABS_PACKAGE_ROOT>/scripts/import-claude.py"
```

If they want claude.ai web chats later: in Claude, go to **Settings → Privacy → Export data**, unzip `conversations.json`, and re-run the script with `--export /path/to/conversations.json` (it's idempotent).

### Importing Pi sessions

Pi session files (`~/.pi/agent/sessions/**/*.jsonl`) are indexed incrementally by the extension itself:
- Have the user run `/reload` (so the extension picks up the updated `settings.json`), then `/history-reindex`.

## Step 4: Generate embeddings and verify

1. Tell the user to run inside Pi:
   - `/reload` (loads the new `sqliteHistory` settings)
   - `/history-reindex` (if they have Pi sessions to backfill)
   - `/history-embed` (if embeddings are enabled — for large histories, suggest `/history-embed --limit 200` first to confirm speed, then `/history-embed` for the rest)
   - `/history-stats` to see final counts and embedding coverage
2. Once they've run those (or after Claude import), verify the DB directly with `history_sql` or a quick check on `~/.pi/agent/history/history.db`, and run one sample `history_search` query to confirm results come back cleanly (hybrid mode if embeddings are on, FTS5 if `none`).
