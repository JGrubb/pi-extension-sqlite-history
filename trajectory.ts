/**
 * Local trajectory window assembly (SQLite-only, no LLM summarization).
 *
 * Mirrors the tiering logic of memory-service's `build_activity_window`
 * (src/memory_service/db.py) but sources its per-turn signal from raw Pi
 * transcripts instead of pre-computed LLM turn summaries.
 *
 * Key substitution: the service needs `memory.memories` type='turn' rows
 * (one LLM call per turn) to describe what happened. Raw user prompts are
 * already intent-dense and lossless, so we use those plus tool-call targets
 * and error rows instead — no summarization pass required.
 *
 * Tiers (matching the service defaults):
 *   tier1_hours = 24  — full session detail: chronological user prompts, files, errors
 *   tier2_days  = 5   — session rollup: first prompt, key targets, counts
 *   tier3_days  = 21  — one-line arc: session name, first prompt, date
 */

import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface WindowConfig {
  tier1_hours: number;
  tier2_days: number;
  tier3_days: number;
  /** Include bot/automated sessions (default false). */
  includeBots?: boolean;
  /** Restrict to a single project substring. */
  project?: string;
  /** Exclude this session id from the window. */
  excludeSessionId?: string;
}

export interface TrajectoryConfig {
  /** Whether trajectory synthesis (and its tool) is offered at all. */
  enabled: boolean;
  /** Default horizons, overridable per call. */
  window: WindowConfig;
  /** Replaces the default three-section lens prompt when set. */
  promptTemplate?: string;
  /** Appended as the `{{CUSTOM_INSTRUCTIONS}}` block. */
  customInstructions?: string;
  /** Whether to inject a briefing automatically at session start. */
  injectOnSessionStart: boolean;
  /** Skip injection until the window has at least this many sessions (0 = always inject). */
  injectMinSessions: number;
}

export const DEFAULT_TRAJECTORY_ENABLED = true;

/**
 * Read `sqliteHistory.*` from ~/.pi/agent/settings.json, matching the embed config pattern.
 * Kept local (rather than importing embeddings.ts) so the two configs stay independent.
 */
function readPluginSettings(): Record<string, any> {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR ?? process.env.PRIME_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  for (const dir of [agentDir, join(homedir(), ".pi", "agent")]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
      if (raw?.sqliteHistory && typeof raw.sqliteHistory === "object") return raw.sqliteHistory;
    } catch {
      // ignore missing/invalid settings
    }
  }
  return {};
}

function envBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  return v !== "0" && v.toLowerCase() !== "false";
}

function envInt(v: string | undefined): number | undefined {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Resolve trajectory settings from env then settings.json then defaults.
 * Disabling via `PI_HISTORY_TRAJECTORY=0` or `sqliteHistory.trajectoryEnabled=false`
 * unregisters the tool entirely; the rest of the plugin is unaffected.
 */
export function resolveTrajectoryConfig(): TrajectoryConfig {
  const cfg = readPluginSettings();
  const off = process.env.PI_HISTORY_TRAJECTORY_OFF === "1";
  const enabled =
    !off &&
    (envBool(process.env.PI_HISTORY_TRAJECTORY) ?? cfg.trajectoryEnabled !== false) &&
    cfg.trajectoryEnabled !== false;

  return {
    enabled,
    window: {
      tier1_hours:
        envInt(process.env.PI_HISTORY_TRAJECTORY_TIER1_HOURS) ??
        envInt(cfg.trajectoryTier1Hours) ??
        DEFAULT_WINDOW.tier1_hours,
      tier2_days:
        envInt(process.env.PI_HISTORY_TRAJECTORY_TIER2_DAYS) ??
        envInt(cfg.trajectoryTier2Days) ??
        DEFAULT_WINDOW.tier2_days,
      tier3_days:
        envInt(process.env.PI_HISTORY_TRAJECTORY_TIER3_DAYS) ??
        envInt(cfg.trajectoryTier3Days) ??
        DEFAULT_WINDOW.tier3_days,
    },
    promptTemplate:
      process.env.PI_HISTORY_TRAJECTORY_PROMPT ??
      (typeof cfg.trajectoryPromptTemplate === "string" ? cfg.trajectoryPromptTemplate : undefined),
    customInstructions:
      process.env.PI_HISTORY_TRAJECTORY_INSTRUCTIONS ??
      (typeof cfg.trajectoryInstructions === "string" ? cfg.trajectoryInstructions : undefined),

    // Injection is ON by default because that is the behaviour it replaces: the memory
    // extension injected a briefing at session start, and losing that silently would be a
    // regression. It is gated by the same flags as everything else, plus a minimum window
    // size. There is deliberately no cooldown: dedupe is per-session and durable (the session
    // branch records whether a briefing was injected), so a second session in the same
    // directory is a genuinely new context and should be briefed.
    injectOnSessionStart:
      envBool(process.env.PI_HISTORY_TRAJECTORY_INJECT) ?? cfg.trajectoryInject !== false,
    injectMinSessions:
      envInt(process.env.PI_HISTORY_TRAJECTORY_INJECT_MIN_SESSIONS) ??
      envInt(cfg.trajectoryInjectMinSessions) ??
      2,
  };
}

export const DEFAULT_WINDOW: WindowConfig = {
  tier1_hours: 24,
  tier2_days: 5,
  tier3_days: 21,
};

/**
 * The custom message type used for an injected briefing. Also the marker the branch check
 * looks for, so the two must stay in sync.
 */
export const TRAJECTORY_MESSAGE_TYPE = "history-trajectory";

/**
 * Has this session branch already received a briefing?
 *
 * The session transcript is the record, which makes dedupe durable: it survives resume,
 * compaction, and process restart, and it is per-session rather than per-directory. That is
 * what lets the injection path carry no cooldown or external state file. An unreadable branch
 * reports `true` so a broken transcript can never cause a double injection.
 */
export function branchAlreadyBriefed(branch: unknown): boolean {
  try {
    if (!Array.isArray(branch)) return true;
    return branch.some((e: any) => e?.customType === TRAJECTORY_MESSAGE_TYPE);
  } catch {
    return true;
  }
}

export interface WindowResult {
  text: string;
  sessionCount: number;
  tierCounts: { tier1: number; tier2: number; tier3: number };
  latestActivity: string | null;
}

interface SessionRow {
  id: string;
  name: string | null;
  project: string | null;
  cwd: string | null;
  started_at: string;
  updated_at: string;
  turn_count: number;
  session_file: string | null;
}

/** Truncate to a single readable line. */
function oneLine(s: string | null | undefined, max = 220): string {
  if (!s) return "";
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Collapse a long cwd to its last two meaningful path segments. */
function shortPath(p: string | null | undefined): string {
  if (!p) return "?";
  const home = p.replace(/^\/Users\/[^/]+/, "~");
  const parts = home.split("/").filter(Boolean);
  return parts.length <= 3 ? home : `…/${parts.slice(-2).join("/")}`;
}

/**
 * Assemble the multi-horizon activity window as markdown.
 * Pure SQL — callers pass the result straight to a synthesis prompt.
 */
export function buildActivityWindow(db: DatabaseSync, cfgIn: Partial<WindowConfig> = {}): WindowResult {
  const cfg: WindowConfig = { ...DEFAULT_WINDOW, ...cfgIn };
  const now = Date.now();
  const tier1Cutoff = new Date(now - cfg.tier1_hours * 3600_000).toISOString();
  const tier2Cutoff = new Date(now - cfg.tier2_days * 86_400_000).toISOString();
  const tier3Cutoff = new Date(now - cfg.tier3_days * 86_400_000).toISOString();

  const filters: string[] = ["updated_at >= ?"];
  const params: (string | number)[] = [tier3Cutoff];
  if (!cfg.includeBots) filters.push("actor = 'human'");
  if (cfg.project) {
    filters.push("(COALESCE(project,'') LIKE ? OR COALESCE(cwd,'') LIKE ?)");
    params.push(`%${cfg.project}%`, `%${cfg.project}%`);
  }
  if (cfg.excludeSessionId) {
    filters.push("id != ?");
    params.push(cfg.excludeSessionId);
  }

  const sessions = db
    .prepare(
      `SELECT id, name, project, cwd, started_at, updated_at, turn_count, session_file
         FROM sessions
        WHERE ${filters.join(" AND ")}
        ORDER BY updated_at DESC`,
    )
    .all(...params) as unknown as SessionRow[];

  const tier1: string[] = [];
  const tier2: string[] = [];
  const tier3: string[] = [];
  let latest: string | null = null;

  const promptsStmt = db.prepare(
    `SELECT turn_index, text_content, timestamp
       FROM messages
      WHERE session_id = ? AND role = 'user'
        AND is_boilerplate = 0
        AND length(COALESCE(text_content,'')) > 30
      ORDER BY turn_index ASC`,
  );
  const filesStmt = db.prepare(
    `SELECT DISTINCT target_path
       FROM tool_calls
      WHERE session_id = ? AND target_path IS NOT NULL
        AND tool_name IN ('edit','write')
      LIMIT 12`,
  );
  const errorStmt = db.prepare(
    `SELECT tool_name, substr(COALESCE(command, target_path, result_text), 1, 120) AS what
       FROM tool_calls
      WHERE session_id = ? AND is_error = 1
      LIMIT 5`,
  );

  for (const s of sessions) {
    if (s.updated_at && (!latest || s.updated_at > latest)) latest = s.updated_at;

    const prompts = promptsStmt.all(s.id) as unknown as {
      turn_index: number;
      text_content: string;
      timestamp: string;
    }[];
    if (!prompts.length) continue;

    const first = oneLine(prompts[0]?.text_content, 200);
    const loc = shortPath(s.cwd ?? s.project);
    const label = s.name ? oneLine(s.name, 70) : "(unnamed session)";
    const day = (s.updated_at || "").slice(0, 10);

    if (s.updated_at >= tier1Cutoff) {
      const lines = [`### Session \`${s.id.slice(0, 8)}\` — ${label} (${day}, ${s.turn_count} turns, cwd: ${loc})`];
      lines.push(`Opened with: ${first}`);
      const recent = prompts.slice(-18);
      const omitted = prompts.length - recent.length;
      lines.push(omitted > 0 ? `User prompts (${omitted} earlier omitted):` : "User prompts:");
      for (const p of recent) lines.push(`  - ${oneLine(p.text_content, 240)}`);
      const files = (filesStmt.all(s.id) as unknown as { target_path: string }[]).map((f) =>
        shortPath(f.target_path),
      );
      if (files.length) lines.push(`Files touched: ${[...new Set(files)].join(", ")}`);
      const errs = errorStmt.all(s.id) as unknown as { tool_name: string; what: string }[];
      if (errs.length) {
        lines.push(`Errors: ${errs.map((e) => `${e.tool_name}(${oneLine(e.what, 60)})`).join("; ")}`);
      }
      tier1.push(lines.join("\n"));
    } else if (s.updated_at >= tier2Cutoff) {
      const lines = [
        `- **${label}** (${day}, ${s.turn_count} turns, cwd: ${loc})`,
        `  ${first}`,
      ];
      const files = (filesStmt.all(s.id) as unknown as { target_path: string }[]).slice(0, 6).map((f) =>
        shortPath(f.target_path),
      );
      if (files.length) lines.push(`  Files: ${[...new Set(files)].join(", ")}`);
      tier2.push(lines.join("\n"));
    } else {
      tier3.push(`- **${label}** (${day}, ${s.turn_count} turns): ${first}`);
    }
  }

  const fmtDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true })}`;
  };

  const blocks: string[] = [];
  blocks.push(`# ACTIVITY WINDOW (last ${cfg.tier3_days} days; ${sessions.length} sessions)`);
  blocks.push(
    `Tier 1 = last ${cfg.tier1_hours}h (full detail). Tier 2 = last ${cfg.tier2_days}d (rollup). Tier 3 = last ${cfg.tier3_days}d (one line each).`,
  );

  if (tier1.length) {
    blocks.push(`\n## TIER 1 — MOST RECENT (last ${cfg.tier1_hours}h)\n`);
    blocks.push(tier1.join("\n\n"));
  }
  if (tier2.length) {
    blocks.push(`\n## TIER 2 — RECENT (last ${cfg.tier2_days}d)\n`);
    blocks.push(tier2.join("\n\n"));
  }
  if (tier3.length) {
    blocks.push(`\n## TIER 3 — BACKGROUND ARC (last ${cfg.tier3_days}d)\n`);
    blocks.push(tier3.join("\n"));
  }

  return {
    text: blocks.join("\n"),
    sessionCount: sessions.length,
    tierCounts: { tier1: tier1.length, tier2: tier2.length, tier3: tier3.length },
    latestActivity: latest ? fmtDate(latest) : null,
  };
}
