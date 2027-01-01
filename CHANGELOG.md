# Changelog

All notable changes to `pi-extension-sqlite-history` are documented in this file.

## [0.6.0] - 2027-01-01

### Added
- **Bundled `history-onboarding` skill** (`skills/history-onboarding/SKILL.md`, registered via `pi.skills` in `package.json`). Walks new users through picking an embedding backend (explicitly asking whether they want Ollama or the zero-daemon local `fastembed` script, plus OpenAI-compatible or keyword-only), importing Pi and/or Claude history (Claude Code, Desktop/Cowork, claude.ai exports), embedding turns, and verifying search.

### Changed
- Tightened `README.md` into plain language and fixed two inaccuracies (`/history-embed` now describes the configured provider instead of only Ollama; `dbPath` example uses a full path since `db.ts` does not expand `~`).

## [0.5.0] - 2027-01-01

### Removed
- **Removed trajectory synthesis, `history_trajectory`, `/history-trajectory`, and session-start briefing injection.** Keeping `pi-extension-sqlite-history` pure SQL + local embeddings with zero extra LLM calls at startup or during tool calls (`trajectory.ts`, `synthesize.ts`, `scripts/run-trajectory.mjs`, and `scripts/run-handoff.mjs` removed).

### Changed
- **`history_handoff` and `/history-handoff` now return raw four-channel SQL evidence directly** to the active model (sessions, chronological excerpts, touched paths, commands run, and extracted anchors) with no separate synthesis step.

## [0.4.0] - 2026-12-26

### Added
- **`scripts/import-claude.py` — bundled Claude history importer.** Migrates Claude Code, Claude Desktop / Cowork, and claude.ai export conversations into the same `history.db`, so search, handoff, and the trajectory briefing cover pre-Pi work. Stdlib-only Python 3, idempotent (tracks `(file_path, mtime_ms, size_bytes)` in `ingest_files`), and creates the extension's schema itself when the database does not exist yet.
  - Reads `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), Cowork `local-agent-mode-sessions` under the per-platform Claude data dir, and claude.ai `conversations.json` exports (`--export PATH`, `$CLAUDE_EXPORT_PATH`, or auto-discovered in `~/Downloads` / `~/.local/share/claude-export`).
  - **Subagent sidechains** (`subagents/agent-*.jsonl`, previously skipped) are imported as `<parent>:agent:<agentId>` sessions with `parent_session` set. They carry the parent's `sessionId` in every entry, so keying them by file would have collided with the parent; they are also ordered after their parent so the link resolves.
  - **claude.ai chats** land under project `claude-chat`, keyed by conversation uuid, with `thinking` blocks and attachment filenames preserved.
  - Cowork metadata is now looked up by `cliSessionId`, local `sessionId`, and the `local_*` directory name, so sidechain transcripts inherit their run's title and selected folder.
  - Flags: `--db`, `--export` (repeatable), `--no-subagents`, `--dry-run`, `--verbose`; DB path resolves from `--db` → `$PI_HISTORY_DB_PATH` → `sqliteHistory.dbPath` in `~/.pi/agent/settings.json` → default.
  - Cowork `audit.jsonl` is deliberately not imported (raw API event log already covered by the `.claude` transcripts).
- README section **“Importing your Claude history”** with source/path table, export instructions, and flags.

## [0.3.1] - 2026-12-25

### Fixed
- **Synthesis requests rejected by the pi-messages gateway.** `synthesizeTrajectory` sent a `UserMessage` without a `timestamp`, which the Radius gateway rejects with `400: context.messages[0].timestamp must be a finite number`. The provider reports this as a message with `stopReason: "error"` and empty content, so every `history_trajectory` call and every session-start injection failed (the injection path swallowed the error, leaving no briefing and no cooldown record). The user message now carries `timestamp: Date.now()`.
- Empty-response errors now include `stopReason`, `errorMessage`, content block types, thinking size, and output tokens instead of a bare "empty response".
- Add `PI_HISTORY_DEBUG=1` diagnostics: injection failures append to `history-debug.log` beside the database.

## [0.3.0] - 2026-12-25

### Added
- **Session-start briefing injection.** A trajectory briefing is now injected automatically at the start of a session (first user-initiated run only), so the first prompt does not have to re-establish context. This replaces what a hosted memory extension's `before_agent_start` hook used to do, but runs entirely locally: the window is assembled from `history.db` and one completion runs against the session's own model. Guarded by a minimum window size (`trajectoryInjectMinSessions`, default 2), a per-directory cooldown (`trajectoryInjectCooldownHours`, default 6, persisted to `trajectory-inject.json` beside the database since each `pi` invocation is a separate process), and fail-open error handling. Disable with `trajectoryInject: false`, `PI_HISTORY_TRAJECTORY_INJECT=0`, or the master switch `PI_HISTORY_TRAJECTORY=0`.
- A TUI renderer for the injected briefing (`history-trajectory` custom-message type).

## [0.2.0] - 2026-12-25

### Added
- **`history_trajectory`** — assembles a multi-horizon activity window from local history with SQL only (tiers: `tier1_hours` 24 full detail, `tier2_days` 5 rollups, `tier3_days` 21 one-line arc), then synthesizes a briefing with the session's active model. `raw_only=true` skips the model call.
- **`history_handoff`** — topic-scoped resumption briefing (where we are / where we left off / what's still open / where to start). Evidence is gathered by SQL across four independent channels: full-text recall (terms OR-ed for recall, then ranked by how many topic terms a match contains), touched paths, commands run, and sessions whose prompts mention the topic. Ticket keys, buckets, and table names are extracted as anchors from both matched messages and the matching sessions' full transcripts.
- Slash commands `/history-trajectory [--raw]` and `/history-handoff <topic> [--raw]`.
- Prompt presets resolvable by name — `default` (short: arc / theme / anchors), `elaborate` (long-form with an explicit open-edges section), `minimal` (plain "what's the theme") — with custom templates still accepted verbatim.
- `/history-backfill-boilerplate` — reclassifies already-ingested harness preambles, needed once after upgrading an existing database because messages insert with `ON CONFLICT DO NOTHING` and are never revisited.

### Changed
- **Harness boilerplate detection is now pluggable and no longer coupled to one orchestrator.** A harness-neutral core (Pi's injected context blocks, plus the generic `─ From: <CHANNEL>[:<ID>] (kind) ─` mail-envelope shape) is combined with named profiles. Orca ships as the only bundled profile, selected by `PI_HISTORY_HARNESS` (default `orca`; `none` drops it). Custom harnesses are declared in `settings.json` as `harnessProfiles` with `prefixes` / `infixes` / `patterns`, or added raw via `PI_HISTORY_BOILERPLATE_PREFIXES` / `_INFIXES` / `_PATTERNS`. `PI_HISTORY_BOILERPLATE_OFF=1` leaves only the neutral core.
- Widened boilerplate detection to catch Orca dispatcher briefs, automations, coordination mail, desk wakeups, and `SOUL.md` notices. The 21-day window went from 95 sessions / 35K chars to 33 emitted sessions / 20K chars with no boilerplate lines.
- The default trajectory prompt was shortened from a long-form lens template to a ~450-word brief. Measured on an identical window, it produced a sharper single theme at 470 words versus the long-form prompt's 745 words truncated at `max_tokens`. The long form is retained as the `elaborate` preset.

### Notes
- Both trajectory and handoff are gated by `PI_HISTORY_TRAJECTORY=0` / `PI_HISTORY_TRAJECTORY_OFF=1` / `sqliteHistory.trajectoryEnabled=false`.

## [0.1.0] - 2026-12-24

### Added
- SQLite (`node:sqlite` + WAL + FTS5) mirror for Pi sessions, messages, and paired tool calls (`history.db`).
- Incremental JSONL backfill (`syncAllSessionFiles`) and live lifecycle sync (`turn_end`, `agent_settled`, `tool_execution_end`, `session_compact`, `session_tree`, `session_info_changed`, `session_shutdown`).
- Tools: `history_search` (hybrid BM25 + semantic RRF), `history_session`, and read-only `history_sql`.
- Pluggable semantic turn embeddings (`ollama`, `openai`-compatible `/v1/embeddings`, `command` stdin/stdout adapter, `none`, and programmatic `registerEmbedProvider()`) stored as L2-normalized `Float32Array` blobs in `turn_embeddings`, with fail-open fallback to FTS5.
- Slash commands: `/history-stats`, `/history-reindex`, `/history-embed`, `/history-search`.
