import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { modelStorageKey, resolveEmbedConfig, semanticSearchTurns, type EmbedConfig } from "./embeddings.ts";

export interface SearchParams {
  query: string;
  mode?: "hybrid" | "fts" | "semantic";
  scope?: "all" | "messages" | "tools";
  project_filter?: string;
  role?: string;
  tool_name?: string;
  errors_only?: boolean;
  since?: string;
  exclude_bots?: boolean;
  limit?: number;
}

export interface SearchHit {
  kind: "message" | "tool_call" | "turn";
  score: number;
  match_source?: "fts" | "semantic" | "fts+semantic";
  similarity?: number;
  session_id: string;
  session_name: string | null;
  project: string | null;
  actor: string;
  timestamp: string;
  turn_index: number;
  entry_id: string;
  role: string | null;
  tool_name: string | null;
  target_path: string | null;
  is_error: boolean;
  snippet: string;
}

const FTS_KEYWORDS = new Set(["AND", "OR", "NOT", "NEAR"]);

export function buildFtsQuery(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  // Tokenize preserving quoted phrases
  const tokens: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    if (m[1] !== undefined) {
      const inner = m[1].replace(/"/g, '""');
      if (inner) tokens.push(`"${inner}"`);
    } else if (m[2]) {
      const tok = m[2];
      if (FTS_KEYWORDS.has(tok)) {
        tokens.push(tok);
      } else if (/^[A-Za-z0-9_]+\*?$/.test(tok)) {
        tokens.push(tok);
      } else {
        // Quote tokens with hyphens, dots, slashes, colons, etc. (e.g. PROJ-123, config.ts)
        const escaped = tok.replace(/"/g, '""');
        tokens.push(`"${escaped}"`);
      }
    }
  }

  // Avoid dangling boolean operators at start/end
  while (tokens.length && FTS_KEYWORDS.has(tokens[0])) tokens.shift();
  while (tokens.length && FTS_KEYWORDS.has(tokens[tokens.length - 1])) tokens.pop();

  return tokens.join(" ");
}

export function fallbackPhraseQuery(raw: string): string {
  const words = raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `"${w.replace(/"/g, '""')}"`);
  return words.join(" ");
}

export function parseSince(since?: string): string | null {
  if (!since || !since.trim()) return null;
  const s = since.trim();
  const rel = s.match(/^(\d+)\s*([hdwm])$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const ms =
      unit === "h"
        ? n * 3600_000
        : unit === "d"
          ? n * 86400_000
          : unit === "w"
            ? n * 7 * 86400_000
            : n * 30 * 86400_000;
    return new Date(Date.now() - ms).toISOString();
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  return null;
}

export function searchHistory(db: DatabaseSync, params: SearchParams): {
  hits: SearchHit[];
  ftsQuery: string;
} {
  const limit = Math.min(Math.max(params.limit ?? 15, 1), 50);
  const scope = params.scope ?? "all";
  const excludeBots = params.exclude_bots !== false;
  const sinceIso = parseSince(params.since);
  const ftsQueryInitial = buildFtsQuery(params.query);
  if (!ftsQueryInitial) {
    return { hits: [], ftsQuery: "" };
  }

  const runSearch = (ftsQuery: string): SearchHit[] => {
    const hits: SearchHit[] = [];

    if (scope === "all" || scope === "messages") {
      if (!params.tool_name && !params.errors_only) {
        const where: string[] = ["messages_fts MATCH ?", "m.fts_body != ''"];
        const bind: Array<string | number> = [ftsQuery];

        if (excludeBots) {
          where.push("s.actor = 'human'");
        }
        if (params.project_filter) {
          where.push("(s.project LIKE ? OR s.cwd LIKE ?)");
          const pat = `%${params.project_filter}%`;
          bind.push(pat, pat);
        }
        if (params.role) {
          where.push("m.role = ?");
          bind.push(params.role);
        }
        if (sinceIso) {
          where.push("m.timestamp >= ?");
          bind.push(sinceIso);
        }

        const sql = `
          SELECT
            bm25(messages_fts) AS rank,
            m.session_id,
            s.name AS session_name,
            s.project,
            s.actor,
            m.timestamp,
            m.turn_index,
            m.entry_id,
            m.role,
            snippet(messages_fts, 0, '[', ']', '...', 24) AS snip
          FROM messages_fts
          JOIN messages m ON m.id = messages_fts.rowid
          JOIN sessions s ON s.id = m.session_id
          WHERE ${where.join(" AND ")}
          ORDER BY rank ASC, m.timestamp DESC
          LIMIT ?
        `;
        bind.push(limit);

        const rows = db.prepare(sql).all(...bind) as Array<Record<string, any>>;
        for (const r of rows) {
          hits.push({
            kind: "message",
            score: Number(r.rank ?? 0),
            session_id: r.session_id,
            session_name: r.session_name ?? null,
            project: r.project ?? null,
            actor: r.actor,
            timestamp: r.timestamp,
            turn_index: Number(r.turn_index ?? 0),
            entry_id: r.entry_id,
            role: r.role ?? null,
            tool_name: null,
            target_path: null,
            is_error: false,
            snippet: String(r.snip ?? "").replace(/\s+/g, " ").trim(),
          });
        }
      }
    }

    if (scope === "all" || scope === "tools") {
      if (!params.role || params.role === "assistant" || params.role === "toolResult") {
        const where: string[] = ["tool_calls_fts MATCH ?"];
        const bind: Array<string | number> = [ftsQuery];

        if (excludeBots) {
          where.push("s.actor = 'human'");
        }
        if (params.project_filter) {
          where.push("(s.project LIKE ? OR s.cwd LIKE ?)");
          const pat = `%${params.project_filter}%`;
          bind.push(pat, pat);
        }
        if (params.tool_name) {
          where.push("tc.tool_name = ?");
          bind.push(params.tool_name);
        }
        if (params.errors_only) {
          where.push("tc.is_error = 1");
        }
        if (sinceIso) {
          where.push("tc.timestamp >= ?");
          bind.push(sinceIso);
        }

        const sql = `
          SELECT
            bm25(tool_calls_fts, 2.0, 2.0, 1.5, 0.8, 1.0) AS rank,
            tc.session_id,
            s.name AS session_name,
            s.project,
            s.actor,
            tc.timestamp,
            tc.turn_index,
            tc.assistant_entry_id AS entry_id,
            tc.tool_name,
            tc.target_path,
            tc.command,
            tc.is_error,
            snippet(tool_calls_fts, 4, '[', ']', '...', 20) AS res_snip,
            snippet(tool_calls_fts, 2, '[', ']', '...', 16) AS cmd_snip
          FROM tool_calls_fts
          JOIN tool_calls tc ON tc.id = tool_calls_fts.rowid
          JOIN sessions s ON s.id = tc.session_id
          WHERE ${where.join(" AND ")}
          ORDER BY rank ASC, tc.timestamp DESC
          LIMIT ?
        `;
        bind.push(limit);

        const rows = db.prepare(sql).all(...bind) as Array<Record<string, any>>;
        for (const r of rows) {
          const snip =
            (r.cmd_snip && String(r.cmd_snip).includes("[") ? String(r.cmd_snip) : "") ||
            String(r.res_snip || r.command || r.target_path || "");
          hits.push({
            kind: "tool_call",
            score: Number(r.rank ?? 0),
            session_id: r.session_id,
            session_name: r.session_name ?? null,
            project: r.project ?? null,
            actor: r.actor,
            timestamp: r.timestamp,
            turn_index: Number(r.turn_index ?? 0),
            entry_id: r.entry_id,
            role: "tool",
            tool_name: r.tool_name ?? null,
            target_path: r.target_path ?? null,
            is_error: Boolean(r.is_error),
            snippet: snip.replace(/\s+/g, " ").trim(),
          });
        }
      }
    }

    // bm25 is negative (more negative = better match)
    hits.sort((a, b) => a.score - b.score || b.timestamp.localeCompare(a.timestamp));
    return hits.slice(0, limit);
  };

  try {
    return { hits: runSearch(ftsQueryInitial), ftsQuery: ftsQueryInitial };
  } catch {
    const fb = fallbackPhraseQuery(params.query);
    return { hits: runSearch(fb), ftsQuery: fb };
  }
}

export interface SessionLookupParams {
  session_id: string;
  entry_id?: string;
  around_turn?: number;
  turn_window?: number;
  include_tool_results?: boolean;
}

export function getSessionSlice(db: DatabaseSync, params: SessionLookupParams): string {
  const session = db
    .prepare("SELECT * FROM sessions WHERE id = ? OR id LIKE ? LIMIT 1")
    .get(params.session_id, `${params.session_id}%`) as Record<string, any> | undefined;

  if (!session) {
    return `Session not found: ${params.session_id}`;
  }

  const sid = String(session.id);

  if (params.entry_id) {
    const msg = db
      .prepare("SELECT * FROM messages WHERE session_id = ? AND entry_id = ?")
      .get(sid, params.entry_id) as Record<string, any> | undefined;
    const tcs = db
      .prepare("SELECT * FROM tool_calls WHERE session_id = ? AND (assistant_entry_id = ? OR result_entry_id = ?)")
      .all(sid, params.entry_id, params.entry_id) as Array<Record<string, any>>;

    const out: string[] = [
      `Session: ${sid}${session.name ? ` ("${session.name}")` : ""} | project=${session.project} | actor=${session.actor}`,
    ];
    if (msg) {
      out.push(`Entry ${msg.entry_id} (turn ${msg.turn_index}, ${msg.role}, ${msg.timestamp}):`);
      out.push(String(msg.text_content || ""));
    }
    for (const tc of tcs) {
      out.push(
        `\nToolCall ${tc.tool_name} (${tc.tool_call_id}, err=${tc.is_error}, ms=${tc.duration_ms ?? "?"}):`,
        `Args: ${tc.args_json}`,
      );
      if (tc.result_text) {
        out.push(`Result (${tc.result_chars} chars): ${tc.result_text}`);
      }
    }
    return out.join("\n");
  }

  const window = Math.min(Math.max(params.turn_window ?? 3, 0), 20);
  const maxTurn = Number(session.turn_count ?? 0);
  const minTurn =
    params.around_turn != null ? Math.max(0, params.around_turn - window) : Math.max(0, maxTurn - window * 2);
  const upperTurn =
    params.around_turn != null ? params.around_turn + window : maxTurn;

  const msgs = db
    .prepare(
      `SELECT entry_id, turn_index, role, custom_type, text_content, is_boilerplate, tool_name, is_error, timestamp
       FROM messages
       WHERE session_id = ?
         AND role NOT IN ('system', 'toolResult')
         AND is_boilerplate = 0
         AND turn_index BETWEEN ? AND ?
       ORDER BY seq ASC`,
    )
    .all(sid, minTurn, upperTurn) as Array<Record<string, any>>;

  const tcs = db
    .prepare(
      `SELECT assistant_entry_id, turn_index, tool_name, target_path, command, args_json, result_text, is_error, duration_ms
       FROM tool_calls
       WHERE session_id = ? AND turn_index BETWEEN ? AND ?
       ORDER BY id ASC`,
    )
    .all(sid, minTurn, upperTurn) as Array<Record<string, any>>;

  const tcByEntry = new Map<string, Array<Record<string, any>>>();
  for (const tc of tcs) {
    const k = String(tc.assistant_entry_id);
    let arr = tcByEntry.get(k);
    if (!arr) {
      arr = [];
      tcByEntry.set(k, arr);
    }
    arr.push(tc);
  }

  const lines: string[] = [
    `Session: ${sid}${session.name ? ` ("${session.name}")` : ""}`,
    `Project: ${session.project ?? "?"} | cwd: ${session.cwd ?? "?"} | actor: ${session.actor} | model: ${session.model_id ?? "?"}`,
    `Turns: ${minTurn}..${upperTurn} (of ${maxTurn}) | started: ${session.started_at} | updated: ${session.updated_at}`,
    "",
  ];

  for (const m of msgs) {

    const header = `[t${m.turn_index} ${m.role}${m.custom_type ? `:${m.custom_type}` : ""} id:${m.entry_id} ${m.timestamp}]`;
    lines.push(header);
    const txt = String(m.text_content ?? "").trim();
    if (txt) {
      lines.push(txt.length > 4000 ? txt.slice(0, 4000) + "\n...[truncated; pass entry_id for full text]" : txt);
    }

    const calls = tcByEntry.get(String(m.entry_id)) ?? [];
    for (const tc of calls) {
      const target = tc.command ? `$ ${tc.command}` : tc.target_path ? tc.target_path : tc.args_json.slice(0, 200);
      lines.push(`  -> ${tc.tool_name}(${target})${tc.is_error ? " [ERROR]" : ""}${tc.duration_ms != null ? ` (${tc.duration_ms}ms)` : ""}`);
      if (params.include_tool_results && tc.result_text) {
        lines.push(`     result: ${String(tc.result_text).slice(0, 800)}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

export function runReadOnlySql(
  dbPath: string,
  sql: string,
  params: Array<string | number | null> = [],
): { rows: unknown[]; truncated: boolean; rowCount: number } {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new Error("Empty SQL query");
  }
  const ro = openDb(dbPath, { readOnly: true });
  try {
    const stmt = ro.prepare(trimmed);
    const all = stmt.all(...params);
    const maxRows = 100;
    const maxChars = 24_000;
    let truncated = all.length > maxRows;
    const rows: unknown[] = [];
    let chars = 2;

    for (let i = 0; i < Math.min(all.length, maxRows); i++) {
      const serialized = JSON.stringify(all[i]);
      if (chars + serialized.length > maxChars && rows.length > 0) {
        truncated = true;
        break;
      }
      rows.push(all[i]);
      chars += serialized.length + 1;
    }

    return { rows, truncated, rowCount: all.length };
  } finally {
    ro.close();
  }
}

export function getHistoryStats(db: DatabaseSync, dbPath: string): Record<string, any> {
  const counts = db
    .prepare(`
      SELECT
        COUNT(*) AS sessions,
        SUM(CASE WHEN actor = 'human' THEN 1 ELSE 0 END) AS human_sessions,
        SUM(CASE WHEN actor != 'human' THEN 1 ELSE 0 END) AS bot_sessions,
        COALESCE(SUM(turn_count), 0) AS turns,
        COALESCE(SUM(message_count), 0) AS messages,
        COALESCE(SUM(tool_call_count), 0) AS tool_calls,
        ROUND(COALESCE(SUM(total_cost), 0), 2) AS total_cost,
        MIN(started_at) AS oldest,
        MAX(updated_at) AS newest
      FROM sessions
    `)
    .get() as Record<string, any>;

  let dbSizeBytes = 0;
  try {
    dbSizeBytes = statSync(dbPath).size;
  } catch {
    // ignore
  }

  const embedStats = db
    .prepare(
      `SELECT COUNT(*) AS embedded_turns, MAX(model) AS embed_model FROM turn_embeddings`,
    )
    .get() as Record<string, any> | undefined;

  return {
    dbPath,
    dbSizeMb: Number((dbSizeBytes / (1024 * 1024)).toFixed(2)),
    ...counts,
    embedded_turns: Number(embedStats?.embedded_turns ?? 0),
    embed_model: embedStats?.embed_model ?? null,
  };
}

export async function hybridSearchHistory(
  db: DatabaseSync,
  params: SearchParams,
  opts: { embedConfig?: EmbedConfig } = {},
): Promise<{
  hits: SearchHit[];
  ftsQuery: string;
  modeUsed: "hybrid" | "fts" | "semantic";
  semanticNote?: string;
}> {
  const limit = Math.min(Math.max(params.limit ?? 15, 1), 50);
  const requestedMode = params.mode ?? "hybrid";
  const canUseSemantic =
    requestedMode === "semantic" ||
    (requestedMode === "hybrid" &&
      params.scope !== "tools" &&
      !params.tool_name &&
      !params.errors_only &&
      !params.role);

  const ftsResult =
    requestedMode === "semantic"
      ? { hits: [] as SearchHit[], ftsQuery: "" }
      : searchHistory(db, { ...params, limit: Math.min(limit * 3, 50) });

  for (const h of ftsResult.hits) {
    h.match_source = "fts";
  }

  if (!canUseSemantic) {
    return {
      hits: ftsResult.hits.slice(0, limit),
      ftsQuery: ftsResult.ftsQuery,
      modeUsed: "fts",
    };
  }

  const cfg = opts.embedConfig ?? resolveEmbedConfig();
  if (!cfg.enabled || cfg.provider === "none") {
    return {
      hits: ftsResult.hits.slice(0, limit),
      ftsQuery: ftsResult.ftsQuery,
      modeUsed: "fts",
      semanticNote: "embeddings disabled",
    };
  }

  const modelKey = modelStorageKey(cfg);
  const hasRows = db
    .prepare("SELECT 1 FROM turn_embeddings WHERE model = ? LIMIT 1")
    .get(modelKey);
  if (!hasRows) {
    return {
      hits: ftsResult.hits.slice(0, limit),
      ftsQuery: ftsResult.ftsQuery,
      modeUsed: "fts",
      semanticNote: `no embeddings stored yet for ${modelKey}; run /history-embed`,
    };
  }

  let semHits;
  try {
    semHits = await semanticSearchTurns(db, params.query, {
      exclude_bots: params.exclude_bots,
      project_filter: params.project_filter,
      sinceIso: parseSince(params.since),
      limit: Math.min(limit * 3, 50),
      config: cfg,
    });
  } catch (err) {
    if (requestedMode === "semantic") {
      throw err;
    }
    return {
      hits: ftsResult.hits.slice(0, limit),
      ftsQuery: ftsResult.ftsQuery,
      modeUsed: "fts",
      semanticNote: `Ollama unavailable (${err instanceof Error ? err.message : String(err)}); fell back to FTS5`,
    };
  }

  if (requestedMode === "semantic") {
    const hits: SearchHit[] = semHits.slice(0, limit).map((s) => ({
      kind: "turn",
      score: s.similarity,
      match_source: "semantic",
      similarity: Number(s.similarity.toFixed(3)),
      session_id: s.session_id,
      session_name: s.session_name,
      project: s.project,
      actor: s.actor,
      timestamp: s.timestamp,
      turn_index: s.turn_index,
      entry_id: `t${s.turn_index}`,
      role: "turn",
      tool_name: null,
      target_path: null,
      is_error: false,
      snippet: s.preview,
    }));
    return { hits, ftsQuery: "", modeUsed: "semantic" };
  }

  // Reciprocal Rank Fusion (RRF) keyed by (session_id, turn_index) for turn-level deduplication,
  // preserving exact tool/message snippet from FTS when both match.
  const K = 60;
  type Fused = { hit: SearchHit; rrf: number; hasFts: boolean; hasSem: boolean };
  const byTurn = new Map<string, Fused>();

  ftsResult.hits.forEach((h, idx) => {
    const key = `${h.session_id}:${h.turn_index}`;
    const rrfScore = 1 / (K + idx + 1);
    const prev = byTurn.get(key);
    if (!prev) {
      byTurn.set(key, { hit: { ...h }, rrf: rrfScore, hasFts: true, hasSem: false });
    } else {
      // Additional FTS hit in the same turn gives a small secondary boost
      prev.rrf += rrfScore * 0.25;
    }
  });

  semHits.forEach((s, idx) => {
    const key = `${s.session_id}:${s.turn_index}`;
    const rrfScore = 1 / (K + idx + 1);
    const prev = byTurn.get(key);
    if (prev) {
      prev.rrf += rrfScore;
      prev.hasSem = true;
      prev.hit.similarity = Number(s.similarity.toFixed(3));
      prev.hit.match_source = "fts+semantic";
    } else {
      byTurn.set(key, {
        hit: {
          kind: "turn",
          score: s.similarity,
          match_source: "semantic",
          similarity: Number(s.similarity.toFixed(3)),
          session_id: s.session_id,
          session_name: s.session_name,
          project: s.project,
          actor: s.actor,
          timestamp: s.timestamp,
          turn_index: s.turn_index,
          entry_id: `t${s.turn_index}`,
          role: "turn",
          tool_name: null,
          target_path: null,
          is_error: false,
          snippet: s.preview,
        },
        rrf: rrfScore,
        hasFts: false,
        hasSem: true,
      });
    }
  });

  const fused = Array.from(byTurn.values()).map((f) => {
    // Small synergy bonus when both keyword and semantic agree
    const bonus = f.hasFts && f.hasSem ? 0.005 : 0;
    f.hit.score = f.rrf + bonus;
    return f.hit;
  });

  fused.sort((a, b) => b.score - a.score || b.timestamp.localeCompare(a.timestamp));
  return {
    hits: fused.slice(0, limit),
    ftsQuery: ftsResult.ftsQuery,
    modeUsed: "hybrid",
  };
}
