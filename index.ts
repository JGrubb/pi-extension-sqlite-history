import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import type { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { ensureSchema, openDb, resolveDbPath, resolveSessionsDir } from "./db.ts";
import { embedPendingTurns } from "./embeddings.ts";
export { registerEmbedProvider, type EmbedConfig, type EmbedProvider } from "./embeddings.ts";
import { syncAllSessionFiles, upsertParsedSession } from "./ingest.ts";
import { describeBoilerplateRules, parseEntries } from "./parser.ts";
import {
  getHistoryStats,
  getSessionSlice,
  hybridSearchHistory,
  runReadOnlySql,
  type SearchHit,
} from "./search.ts";
import { backfillBoilerplate } from "./backfill.ts";
import { digTopic, formatDig, DEFAULT_DIG, type DigConfig } from "./dig.ts";
function formatHits(
  hits: SearchHit[],
  query: string,
  ftsQuery: string,
  modeUsed: "hybrid" | "fts" | "semantic",
  semanticNote?: string,
): string {
  if (!hits.length) {
    return `No matches in local SQLite history for "${query}" (mode: ${modeUsed}${ftsQuery ? `, FTS: ${ftsQuery}` : ""}${semanticNote ? `; ${semanticNote}` : ""}).`;
  }
  const lines: string[] = [
    `Found ${hits.length} match(es) for "${query}" (mode: ${modeUsed}${ftsQuery ? `, FTS: ${ftsQuery}` : ""}${semanticNote ? `; ${semanticNote}` : ""}):`,
    "",
  ];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const label =
      h.kind === "tool_call"
        ? `tool:${h.tool_name}${h.is_error ? " ERR" : ""}`
        : h.role ?? h.kind;
    const via =
      h.match_source === "fts+semantic"
        ? ` [fts+sem:${h.similarity?.toFixed(2)}]`
        : h.match_source === "semantic"
          ? ` [sem:${h.similarity?.toFixed(2)}]`
          : "";
    const title = h.session_name ? `"${h.session_name}" ` : "";
    const date = h.timestamp.slice(0, 16).replace("T", " ");
    lines.push(
      `${i + 1}. [${h.project ?? "?"}] ${title}(${h.session_id.slice(0, 8)} t${h.turn_index} ${label}${via} @ ${date})`,
    );
    if (h.target_path) lines.push(`   path: ${h.target_path}`);
    lines.push(`   ${h.snippet}`);
    lines.push(`   -> history_session(session_id="${h.session_id}", around_turn=${h.turn_index})`);
  }
  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  const dbPath = resolveDbPath();
  const sessionsDir = resolveSessionsDir();

  let db: DatabaseSync | null = null;
  let bgTimer: ReturnType<typeof setTimeout> | null = null;
  let embedAbort: AbortController | null = null;
  let embedInFlight = false;
  let lastSyncedEntryCount = -1;
  let lastSyncedMsgCount = 0;
  let lastSyncedSessionId: string | null = null;
  const toolDurations = new Map<string, number>();

  function getDb(): DatabaseSync {
    if (!db) {
      db = openDb(dbPath);
      ensureSchema(db);
    }
    return db;
  }

  function closeDb(): void {
    if (bgTimer) {
      clearTimeout(bgTimer);
      bgTimer = null;
    }
    if (embedAbort) {
      embedAbort.abort();
      embedAbort = null;
    }
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error on shutdown
      }
      db = null;
    }
    lastSyncedEntryCount = -1;
    lastSyncedMsgCount = 0;
    lastSyncedSessionId = null;
    toolDurations.clear();
  }

  function scheduleEmbedSession(sessionId: string): void {
    if (embedInFlight || !db) return;
    embedInFlight = true;
    const controller = new AbortController();
    embedAbort = controller;
    void embedPendingTurns(db, {
      sessionId,
      signal: controller.signal,
    })
      .catch(() => {
        // Fail open if Ollama is stopped or busy
      })
      .finally(() => {
        embedInFlight = false;
        if (embedAbort === controller) embedAbort = null;
      });
  }

  function syncCurrentSession(ctx: ExtensionContext, force = false): void {
    try {
      const sid = ctx.sessionManager.getSessionId();
      if (sid !== lastSyncedSessionId) {
        lastSyncedSessionId = sid;
        lastSyncedEntryCount = -1;
        lastSyncedMsgCount = 0;
      }
      const entries = ctx.sessionManager.getEntries();
      if (!force && entries.length === lastSyncedEntryCount) {
        return;
      }
      const parsed = parseEntries(entries, {
        sessionId: sid,
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
        cwd: ctx.sessionManager.getCwd(),
        name: ctx.sessionManager.getSessionName() ?? null,
        header: (ctx.sessionManager.getHeader() as Record<string, any> | undefined) ?? null,
        durationsMs: toolDurations,
      });

      const fromMsgIndex = force ? 0 : Math.max(0, lastSyncedMsgCount - 2);
      upsertParsedSession(getDb(), parsed, { fromMsgIndex });
      lastSyncedEntryCount = entries.length;
      lastSyncedMsgCount = parsed.messages.length;
    } catch {
      // Never block or crash Pi turns on local indexing failure
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    try {
      getDb();
      syncCurrentSession(ctx, true);

      // Catch up recently modified JSONL files from other panes/bots without blocking startup
      if (bgTimer) clearTimeout(bgTimer);
      bgTimer = setTimeout(() => {
        bgTimer = null;
        try {
          syncAllSessionFiles(getDb(), sessionsDir, {
            maxFiles: 30,
            skipFile: ctx.sessionManager.getSessionFile() ?? null,
          });
        } catch {
          // ignore background catch-up failure
        }
      }, 150);
    } catch (err) {
      // fail open, but say so — a silent failure here is indistinguishable from "nothing to say"
      console.error(`[sqlite-history] session indexing failed: ${err}`);
    }
  });

  pi.on("tool_execution_end", async (event) => {
    if (typeof event.durationMs === "number" && event.toolCallId) {
      if (toolDurations.size > 500) toolDurations.clear();
      toolDurations.set(event.toolCallId, Math.round(event.durationMs));
    }
  });

  pi.on("turn_end", async (_event, ctx) => {
    syncCurrentSession(ctx);
    scheduleEmbedSession(ctx.sessionManager.getSessionId());
  });

  pi.on("agent_settled", async (_event, ctx) => {
    syncCurrentSession(ctx);
    scheduleEmbedSession(ctx.sessionManager.getSessionId());
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    syncCurrentSession(ctx, true);
  });

  pi.on("session_compact", async (_event, ctx) => {
    syncCurrentSession(ctx, true);
  });

  pi.on("session_tree", async (_event, ctx) => {
    syncCurrentSession(ctx, true);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    syncCurrentSession(ctx, true);
    closeDb();
  });

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // handoff (topic-scoped, pure SQL)
  // ---------------------------------------------------------------------------

  pi.registerTool({
    name: "history_handoff",
    label: "History Handoff",
    description: [
      "Dig up everything local SQLite history knows about ONE topic: matching sessions, chronological excerpts, touched paths, commands run, and extracted anchors.",
      "Use when resuming a thread by name (e.g. 'Valhalla garbage collection', 'the LiteLLM broker', 'FIN-701', 'Code Review story').",
      "Pure SQL across four channels (no separate LLM call) — returns the raw assembled evidence straight to you.",
    ].join("\n"),
    promptSnippet: "Dig up a topic's local SQLite history (sessions, excerpts, paths, commands, anchors)",
    promptGuidelines: [
      "Use history_handoff when the user asks to resume or recap a specific topic or thread (e.g. 'where were we on X').",
    ],
    parameters: Type.Object({
      topic: Type.String({ description: "Topic to resume, e.g. 'valhalla garbage collection', 'FIN-701', 'litellm broker'" }),
      days: Type.Optional(Type.Number({ description: "How far back to sweep (default 180)" })),
      per_channel: Type.Optional(Type.Number({ description: "Max evidence rows per channel (default 40)" })),
      include_bots: Type.Optional(Type.Boolean({ description: "Include bot/automated sessions (default false)" })),
    }),
    async execute(_toolCallId, params) {
      const topic = String(params.topic ?? "").trim();
      if (!topic) throw new Error("history_handoff requires a non-empty topic.");
      const cfg: Partial<DigConfig> = {
        days: params.days ?? DEFAULT_DIG.days,
        perChannel: params.per_channel ?? DEFAULT_DIG.perChannel,
        includeBots: Boolean(params.include_bots),
      };
      const ev = digTopic(getDb(), topic, cfg);
      const dig = formatDig(topic, ev);
      const header = `Topic "${topic}": ${ev.sessions.length} sessions, ${ev.timeline.length} excerpts, ${ev.files.length} paths over the last ${cfg.days} days (${dig.length} chars).`;
      return {
        content: [{ type: "text", text: `${header}\n\n${dig}` }],
        details: {
          topic,
          ...cfg,
          sessions: ev.sessions.length,
          excerpts: ev.timeline.length,
          anchors: ev.related.length,
          digChars: dig.length,
        },
      };
    },
  });

  pi.registerTool({
    name: "history_search",
    label: "History Search",
    description:
      "Hybrid search (SQLite FTS5 + pluggable semantic turn embeddings fused via RRF) over local Pi session transcripts, turns, and tool calls. Uses FTS5 for exact identifiers/ticket keys/commands/paths and embeddings for conceptual/paraphrase recall.",
    promptSnippet: "Search local SQLite Pi session history (hybrid FTS5 + semantic embeddings)",
    promptGuidelines: [
      "Use history_search to look up past turns, decisions, commands, filenames, Jira keys, or errors stored locally in SQLite (defaults to hybrid FTS5 + semantic search).",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search keywords, phrase, or natural-language question" }),
      mode: Type.Optional(StringEnum(["hybrid", "fts", "semantic"] as const)),
      scope: Type.Optional(StringEnum(["all", "messages", "tools"] as const)),
      project_filter: Type.Optional(Type.String({ description: "Substring filter on project or cwd" })),
      role: Type.Optional(Type.String({ description: "Filter message role: user, assistant, compaction, branch_summary" })),
      tool_name: Type.Optional(Type.String({ description: "Filter tool_calls by tool name (e.g. bash, read, edit, write)" })),
      errors_only: Type.Optional(Type.Boolean({ description: "Only return failed tool calls" })),
      since: Type.Optional(Type.String({ description: "Relative ('24h', '7d', '2w') or ISO date" })),
      exclude_bots: Type.Optional(Type.Boolean({ description: "Exclude automated bot sessions (default true)" })),
      limit: Type.Optional(Type.Number({ description: "Max results (default 15, max 50)" })),
    }),
    async execute(_toolCallId, params) {
      const { hits, ftsQuery, modeUsed, semanticNote } = await hybridSearchHistory(getDb(), params);
      return {
        content: [{ type: "text", text: formatHits(hits, params.query, ftsQuery, modeUsed, semanticNote) }],
        details: { count: hits.length, ftsQuery, modeUsed, semanticNote, dbPath },
      };
    },
  });

  pi.registerTool({
    name: "history_session",
    label: "History Session",
    description:
      "Inspect turns from a specific session in local SQLite history (around a turn index, recent turns, or a single entry_id in full).",
    promptSnippet: "Inspect turns or a specific entry from a session in local SQLite history",
    parameters: Type.Object({
      session_id: Type.String({ description: "Full or prefix session UUID from history_search or history_sql" }),
      around_turn: Type.Optional(Type.Number({ description: "Center turn index (returns +/- turn_window turns)" })),
      turn_window: Type.Optional(Type.Number({ description: "Turns before/after around_turn (default 3)" })),
      entry_id: Type.Optional(Type.String({ description: "Fetch one specific entry_id (and its tool calls) untruncated" })),
      include_tool_results: Type.Optional(Type.Boolean({ description: "Include tool output previews (default false)" })),
    }),
    async execute(_toolCallId, params) {
      const text = getSessionSlice(getDb(), params);
      return {
        content: [{ type: "text", text }],
        details: { session_id: params.session_id },
      };
    },
  });

  pi.registerTool({
    name: "history_sql",
    label: "History SQL",
    description: [
      "Run a read-only SQLite query against local Pi session history (~/.pi/agent/history/history.db).",
      "Tables & views:",
      "- sessions(id, session_file, cwd, project, actor, name, model_provider, model_id, thinking_level, parent_session, started_at, updated_at, turn_count, message_count, tool_call_count, total_tokens, total_cost)",
      "- messages(id, session_id, entry_id, parent_id, seq, turn_index, entry_type, role, custom_type, model, stop_reason, is_boilerplate, text_content, thinking_text, tool_call_id, tool_name, is_error, total_tokens, cost_total, timestamp)",
      "- tool_calls(id, session_id, assistant_entry_id, result_entry_id, turn_index, tool_call_id, tool_name, args_json, target_path, command, result_text, result_chars, result_truncated, is_error, duration_ms, timestamp)",
      "- turn_embeddings(session_id, turn_index, model, dims, preview, timestamp)",
      "- recent_sessions view (sessions + first_prompt)",
      "- messages_fts(fts_body) and tool_calls_fts(tool_name, target_path, command, args_json, result_text)",
      "Note: actor='human' filters out automated bot sessions. Output is capped at 100 rows / 24KB.",
    ].join("\n"),
    promptSnippet: "Run read-only SQL queries over sessions, messages, and tool_calls in SQLite",
    parameters: Type.Object({
      sql: Type.String({ description: "Read-only SELECT / WITH / EXPLAIN / PRAGMA query" }),
      params: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Number(), Type.Null()]))),
    }),
    async execute(_toolCallId, params) {
      getDb(); // ensure DB + schema exist
      const res = runReadOnlySql(dbPath, params.sql, params.params ?? []);
      const text = JSON.stringify(res, null, 2);
      return {
        content: [{ type: "text", text }],
        details: { rowCount: res.rowCount, truncated: res.truncated },
      };
    },
  });

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  pi.registerCommand("history-stats", {
    description: "Show local SQLite session history database stats",
    handler: async (_args, ctx) => {
      const stats = getHistoryStats(getDb(), dbPath);
      ctx.ui.notify(
        [
          `SQLite History (${stats.dbSizeMb} MB): ${stats.dbPath}`,
          `Sessions: ${stats.sessions} (${stats.human_sessions} human, ${stats.bot_sessions} bot)`,
          `Turns: ${stats.turns} | Messages: ${stats.messages} | Tool calls: ${stats.tool_calls}`,
          `Embedded turns: ${stats.embedded_turns}${stats.embed_model ? ` (${stats.embed_model})` : ""}`,
          `Range: ${stats.oldest ?? "-"} .. ${stats.newest ?? "-"}`,
        ].join("\n"),
        "info",
      );
    },
  });

  pi.registerCommand("history-reindex", {
    description: "Incrementally index ~/.pi/agent/sessions JSONL files into SQLite (pass --full to rebuild)",
    handler: async (args, ctx) => {
      const full = args.trim().split(/\s+/).includes("--full");
      const summary = syncAllSessionFiles(getDb(), sessionsDir, { force: full });
      syncCurrentSession(ctx, true);
      ctx.ui.notify(
        `Reindexed ${summary.filesIngested}/${summary.filesScanned} session files (skipped ${summary.filesSkipped}, errors ${summary.errors}) in ${summary.elapsedMs}ms`,
        summary.errors ? "warning" : "info",
      );
    },
  });

  pi.registerCommand("history-embed", {
    description: "Generate semantic embeddings for unembedded turns using the configured provider (pass --all-actors or --limit N)",
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const includeBots = tokens.includes("--all-actors");
      const limitIdx = tokens.indexOf("--limit");
      const limit = limitIdx >= 0 && tokens[limitIdx + 1] ? Number(tokens[limitIdx + 1]) : undefined;
      ctx.ui.notify("Embedding pending turns...", "info");
      const summary = await embedPendingTurns(getDb(), {
        includeBots,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      ctx.ui.notify(
        `Embedded ${summary.embedded}/${summary.candidates} turns (${summary.provider}:${summary.model}, errors ${summary.errors}) in ${summary.elapsedMs}ms`,
        summary.errors ? "warning" : "info",
      );
    },
  });

  pi.registerCommand("history-backfill-boilerplate", {
    description: "Reclassify already-ingested harness preambles as boilerplate using the active rules",
    handler: async (_args, ctx) => {
      const rules = describeBoilerplateRules();
      const summary = backfillBoilerplate(getDb());
      const patterns = Object.entries(summary.byPattern)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      ctx.ui.notify(
        [
          `Rules: ${rules.prefixes} prefixes, ${rules.infixes} infixes, ${rules.patterns} patterns` +
            ` (profiles: ${rules.profiles.length ? rules.profiles.join(", ") : "none"})`,
          `Scanned ${summary.scanned} user messages; flagged ${summary.newlyFlagged} as boilerplate (FTS cleared ${summary.ftsCleared}).`,
          patterns ? `Patterns: ${patterns}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        "info",
      );
    },
  });

  pi.registerCommand("history-handoff", {
    description: "Dig up one topic from local SQLite history (sessions, excerpts, paths, commands, anchors)",
    handler: async (args, ctx) => {
      const topic = args.trim();
      if (!topic) {
        ctx.ui.notify("Usage: /history-handoff <topic>", "info");
        return;
      }
      const ev = digTopic(getDb(), topic, {});
      const dig = formatDig(topic, ev);
      ctx.ui.notify(
        `Dig: ${ev.sessions.length} sessions, ${ev.timeline.length} excerpts, ${ev.related.length} anchors (${dig.length} chars)\n\n${dig.slice(0, 1200)}`,
        "info",
      );
    },
  });

  pi.registerCommand("history-search", {
    description: "Quick hybrid search across local SQLite Pi history",
    handler: async (args, ctx) => {
      const q = args.trim();
      if (!q) {
        ctx.ui.notify("Usage: /history-search <query>", "info");
        return;
      }
      const { hits, ftsQuery, modeUsed, semanticNote } = await hybridSearchHistory(getDb(), {
        query: q,
        limit: 8,
      });
      ctx.ui.notify(formatHits(hits, q, ftsQuery, modeUsed, semanticNote), "info");
    },
  });
}
