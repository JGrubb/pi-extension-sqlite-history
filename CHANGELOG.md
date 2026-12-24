# Changelog

All notable changes to `pi-extension-sqlite-history` are documented in this file.

## [0.1.0] - 2026-12-24

### Added
- SQLite (`node:sqlite` + WAL + FTS5) mirror for Pi sessions, messages, and paired tool calls (`history.db`).
- Incremental JSONL backfill (`syncAllSessionFiles`) and live lifecycle sync (`turn_end`, `agent_settled`, `tool_execution_end`, `session_compact`, `session_tree`, `session_info_changed`, `session_shutdown`).
- Tools: `history_search` (hybrid BM25 + semantic RRF), `history_session`, and read-only `history_sql`.
- Pluggable semantic turn embeddings (`ollama`, `openai`-compatible `/v1/embeddings`, `command` stdin/stdout adapter, `none`, and programmatic `registerEmbedProvider()`) stored as L2-normalized `Float32Array` blobs in `turn_embeddings`, with fail-open fallback to FTS5.
- Slash commands: `/history-stats`, `/history-reindex`, `/history-embed`, `/history-search`.
