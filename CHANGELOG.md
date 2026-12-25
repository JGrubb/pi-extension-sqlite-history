# Changelog

All notable changes to `pi-extension-sqlite-history` are documented in this file.

## [Unreleased]

### Fixed
- **Session-start briefing now fires reliably, and its failures are no longer invisible.**
  The previous revision retrieved and synthesized the briefing inside `before_agent_start` and
  deduped with a 6-hour **per-directory** cooldown persisted to `trajectory-inject.json`. That
  keyed the budget on the wrong thing: every pane in the same directory shared one slot, so the
  first session to inject silenced the rest for six hours (observed live — 10 injections across
  a morning, then none for the session that needed one), and bot panes writing the shared state
  file perturbed human accounting.

  Retrieval and injection are now split, matching memory-service's client:
  `session_start` builds the window and synthesizes; `before_agent_start` injects the stashed
  result once. The inject hook is pure — `if (!pending) return` — so it cannot fail, and the
  model call is off the first prompt's critical path.

  Dedupe is now **durable and per-session**: the session branch records whether a briefing was
  injected (`getBranch().some(e => e.customType === "history-trajectory")`), which survives
  resume, compaction, and process restart. This is what made the cooldown unnecessary; both the
  cooldown and `trajectory-inject.json` are gone. `trajectoryInjectCooldownHours` /
  `PI_HISTORY_TRAJECTORY_INJECT_COOLDOWN_HOURS` are removed.

  Failures are reported instead of swallowed: a skipped window, a missing model, or a synthesis
  error now log to stderr and raise a UI notification, rather than being indistinguishable from
  "nothing to say". An unreadable branch reports as already-briefed, so a broken transcript can
  never cause a double injection.

### Notes
- Bots remain excluded from the window by default via `actor = 'human'` (102 human sessions vs
  628 including bots on the author's database), which is what keeps the single-player model
  shareable without an opt-out flag.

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
