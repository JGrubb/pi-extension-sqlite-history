/**
 * Topic-scoped history dig, for handoffs.
 *
 * The trajectory answers "what have I been doing lately" (a time-scoped reflection).
 * This answers "where did we leave off on X, and what's still open" (a topic-scoped dig).
 *
 * Design: gather evidence with SQL only — never an LLM — then hand the assembled
 * evidence to one synthesis call. Evidence comes from four independent channels so a
 * topic is found even when the wording drifts:
 *
 *   1. history_search    — FTS5 (+ semantic when available) over messages and tool calls
 *   2. target_path       — files touched under a matching repo/path
 *   3. tool_calls.command — CLI invocations (tickets, buckets, tables)
 *   4. session inventory — which sessions touched the topic, and when
 *
 * The first pass is intentionally over-inclusive; the timeline is then ordered so the
 * synthesis prompt can reason about where the thread actually stopped.
 */

import type { DatabaseSync } from "node:sqlite";
import { buildFtsQuery } from "./search.ts";

export interface DigConfig {
  /** How many days back to sweep (default: 180 — topics often sleep for weeks). */
  days: number;
  /** Max evidence rows per channel. */
  perChannel: number;
  /** Include bot sessions (default false). */
  includeBots?: boolean;
}

export const DEFAULT_DIG: DigConfig = { days: 180, perChannel: 40 };

export interface DigEvidence {
  /** ISO date -> lines, rendered chronologically. */
  timeline: { date: string; kind: string; text: string; ref: string }[];
  sessions: { id: string; name: string | null; updated_at: string; turn_count: number; firstPrompt: string }[];
  files: { path: string; touches: number; lastSeen: string }[];
  commands: { command: string; count: number; lastSeen: string }[];
  /** Terms that co-occurred strongly, useful as additional search anchors. */
  related: string[];
  totalMatches: number;
}

interface MsgHit {
  session_id: string;
  turn_index: number;
  role: string;
  text_content: string;
  timestamp: string;
}

const TOPIC_FTS_LIMIT_MULTIPLIER = 4;

/** Words too common to carry topic signal on their own. */
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "at", "by",
  "is", "are", "was", "were", "be", "been", "it", "its", "this", "that", "these",
  "we", "i", "you", "my", "our", "us", "do", "does", "did", "how", "what", "when",
  "where", "which", "who", "why", "can", "could", "should", "would", "about", "from",
]);

/** Significant lowercased words in a topic, used for ranking and for OR-based recall. */
function significantTerms(topic: string): string[] {
  return topic
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

/**
 * Build an FTS5 query that ORs the topic's significant terms, so a dig finds every mention
 * of the thread rather than only messages containing all the words. Falls back to the
 * standard (AND) builder when the topic has no usable terms (e.g. a single ticket key).
 */
function buildDigFtsQuery(topic: string): string {
  const terms = significantTerms(topic);
  if (terms.length <= 1) return buildFtsQuery(topic);
  return terms.map((t) => (/^[a-z0-9_]+$/.test(t) ? t : `"${t.replace(/"/g, '""')}"`)).join(" OR ");
}

/** Shorten a path for display while keeping the repo and leaf. */
function shortenPath(p: string): string {
  const home = p.replace(/^\/Users\/[^/]+/, "~");
  const parts = home.split("/").filter(Boolean);
  if (parts.length <= 3) return home;
  const repo = parts.findIndex((x) => x === "infra" || x === "finops");
  if (repo >= 0 && parts.length > repo + 1) return `…/${parts.slice(repo + 1, repo + 3).join("/")}`;
  return `…/${parts.slice(-2).join("/")}`;
}

function oneLine(s: string, max = 300): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Assemble topic-scoped evidence. Pure SQL — no model calls.
 */
export function digTopic(db: DatabaseSync, topic: string, cfgIn: Partial<DigConfig> = {}): DigEvidence {
  const cfg = { ...DEFAULT_DIG, ...cfgIn };
  const since = new Date(Date.now() - cfg.days * 86_400_000).toISOString();
  const botClause = cfg.includeBots ? "" : "AND s.actor = 'human'";

  // --- Channel 1: FTS over messages -----------------------------------------
  // A dig wants RECALL, not precision: a message that says only "Valhalla" is still
  // evidence about the Valhalla thread. buildFtsQuery joins terms with an implicit AND,
  // which is right for search but wrong here, so terms are OR-ed for the dig. Graduated
  // ranking (all-terms first, then OR) is handled by ordering on a match-count burn-in below.
  const fts = buildDigFtsQuery(topic);
  const seen = new Set<string>();
  const timeline: DigEvidence["timeline"] = [];

  let msgHits: MsgHit[] = [];
  if (fts) {
    msgHits = db
      .prepare(
        `SELECT m.session_id, m.turn_index, m.role, m.text_content, m.timestamp
           FROM messages_fts f
           JOIN messages m ON m.id = f.rowid
           JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ?
            AND m.is_boilerplate = 0
            AND m.timestamp >= ?
            ${botClause}
          ORDER BY m.timestamp DESC
          LIMIT ?`,
      )
      .all(fts, since, cfg.perChannel * TOPIC_FTS_LIMIT_MULTIPLIER) as unknown as MsgHit[];
  }

  // Rank messages that contain more of the topic's significant terms ahead of ones that
  // matched a single generic word, so the cap keeps the strongest evidence. Ties break on
  // recency, which is what a handoff cares about after relevance.
  if (msgHits.length) {
    const terms = significantTerms(topic);
    const score = (h: MsgHit) => {
      const low = h.text_content.toLowerCase();
      let n = 0;
      for (const t of terms) if (low.includes(t)) n++;
      return n;
    };
    msgHits.sort((a, b) => {
      const d = score(b) - score(a);
      if (d !== 0) return d;
      return a.timestamp < b.timestamp ? 1 : -1;
    });
  }

  for (const h of msgHits) {
    const key = `${h.session_id}:${h.turn_index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    timeline.push({
      date: h.timestamp.slice(0, 10),
      kind: h.role === "user" ? "said" : "did",
      text: oneLine(h.text_content, 320),
      ref: `${h.session_id.slice(0, 8)} t${h.turn_index}`,
    });
  }

  // --- Channel 2: files touched whose path matches the topic ---------------
  const pathLike = `%${topic.replace(/\s+/g, "%")}%`;
  const files = db
    .prepare(
      `SELECT tc.target_path AS path, COUNT(*) AS touches, MAX(tc.timestamp) AS lastSeen
         FROM tool_calls tc
         JOIN sessions s ON s.id = tc.session_id
        WHERE tc.target_path IS NOT NULL
          AND tc.target_path LIKE ?
          AND tc.timestamp >= ?
          ${botClause}
        GROUP BY tc.target_path
        ORDER BY touches DESC, lastSeen DESC
        LIMIT ?`,
    )
    .all(pathLike, since, cfg.perChannel) as unknown as DigEvidence["files"];

  // --- Channel 3: commands mentioning the topic -----------------------------
  const commands = db
    .prepare(
      `SELECT tc.command AS command, COUNT(*) AS count, MAX(tc.timestamp) AS lastSeen
         FROM tool_calls tc
         JOIN sessions s ON s.id = tc.session_id
        WHERE tc.command IS NOT NULL
          AND tc.command LIKE ?
          AND tc.timestamp >= ?
          ${botClause}
        GROUP BY tc.command
        ORDER BY count DESC, lastSeen DESC
        LIMIT 25`,
    )
    .all(pathLike, since) as unknown as DigEvidence["commands"];

  // --- Channel 4: sessions whose prompts match -----------------------------
  const sessions = db
    .prepare(
      `SELECT s.id, s.name, s.updated_at, s.turn_count,
              (SELECT text_content FROM messages m
                WHERE m.session_id = s.id AND m.role = 'user' AND m.is_boilerplate = 0
                ORDER BY m.turn_index ASC LIMIT 1) AS firstPrompt
         FROM sessions s
        WHERE s.updated_at >= ?
          ${botClause}
          AND EXISTS (
            SELECT 1 FROM messages m2
             WHERE m2.session_id = s.id AND m2.is_boilerplate = 0
               AND m2.text_content LIKE ?
          )
        ORDER BY s.updated_at DESC
        LIMIT ?`,
    )
    .all(since, pathLike, cfg.perChannel) as unknown as DigEvidence["sessions"];

  // Cap the timeline but keep BOTH ends: the earliest context and the most recent state
  // are what a handoff needs. The middle is what gets dropped.
  let timelineOut = timeline;
  if (timeline.length > 2 * cfg.perChannel) {
    const head = timeline.slice(0, cfg.perChannel); // newest-first
    const tail = timeline.slice(-cfg.perChannel);
    timelineOut = [...head, { date: "…", kind: "gap", text: `(${timeline.length - head.length - tail.length} intervening matches omitted)`, ref: "" }, ...tail];
  }

  // --- Related anchors: ticket-style keys and bucket/table-like tokens ------
  // Scanned across the FTS hits AND the matching sessions' full transcripts. Anchoring only
  // on FTS hits would miss ticket keys that appear in a session that discusses the topic
  // without repeating its words (e.g. "FIN-701 implements the continuous sweep").
  const related = new Set<string>();
  const anchorSources: string[] = msgHits.map((h) => h.text_content);
  if (sessions.length) {
    const placeholders = sessions.map(() => "?").join(",");
    const anchorRows = db
      .prepare(
        `SELECT text_content FROM messages
          WHERE session_id IN (${placeholders})
            AND is_boilerplate = 0
            AND length(COALESCE(text_content,'')) > 0
          LIMIT 400`,
      )
      .all(...sessions.map((s) => s.id)) as unknown as { text_content: string }[];
    for (const r of anchorRows) anchorSources.push(r.text_content);
  }
  const JOINED = anchorSources.join("\n");
  for (const m of JOINED.match(/\b(?:FIN|AI|VUL|INF|RELENG|PRT|SECREV)-\d+\b/g) ?? []) related.add(m);
  for (const m of JOINED.match(/\b(?:gcs-pantheon-valhalla-|pantheon-[a-z0-9-]+)[a-z0-9-]*/g) ?? []) related.add(m);
  for (const m of JOINED.match(/\b[a-z_]+\.(?:valhalla|finops|container_metrics)[a-z_]*\b/g) ?? []) related.add(m);
  for (const m of JOINED.match(/\b[A-Za-z][\w-]*\/[\w.-]+\s+PR\s+#\d+/g) ?? []) related.add(m.replace(/\s+/g, " "));

  return {
    timeline: timelineOut,
    sessions,
    files: files.map((f) => ({ ...f, path: shortenPath(f.path) })),
    commands: commands.map((c) => ({ ...c, command: oneLine(c.command, 160) })),
    related: [...related].slice(0, 40),
    totalMatches: msgHits.length + files.length + sessions.length,
  };
}

/** Render dig evidence as markdown for a synthesis prompt. */
export function formatDig(topic: string, ev: DigEvidence): string {
  const blocks: string[] = [];
  blocks.push(`# TOPIC DIG: ${topic}`);
  blocks.push(
    `Evidence gathered from ${ev.sessions.length} sessions, ${ev.files.length} touched paths, and ${ev.timeline.length} transcript excerpts.`,
  );

  if (ev.related.length) {
    blocks.push(`\n## Anchors found in the transcripts\n${ev.related.join(", ")}`);
  }

  if (ev.sessions.length) {
    blocks.push("\n## Sessions that worked on this (newest first)");
    for (const s of ev.sessions.slice(0, 25)) {
      const name = s.name ? oneLine(s.name, 60) : "(unnamed)";
      blocks.push(
        `- ${s.updated_at.slice(0, 10)} \`${s.id.slice(0, 8)}\` ${name} (${s.turn_count} turns): ${oneLine(s.firstPrompt ?? "", 200)}`,
      );
    }
  }

  if (ev.files.length) {
    blocks.push("\n## Paths touched");
    for (const f of ev.files.slice(0, 25)) {
      blocks.push(`- ${f.path} (x${f.touches}, last ${f.lastSeen.slice(0, 10)})`);
    }
  }

  if (ev.commands.length) {
    blocks.push("\n## Commands run");
    for (const c of ev.commands.slice(0, 15)) {
      blocks.push(`- ${c.command} (x${c.count}, last ${c.lastSeen.slice(0, 10)})`);
    }
  }

  if (ev.timeline.length) {
    blocks.push("\n## Chronological evidence (newest first)");
    for (const t of ev.timeline) {
      if (t.kind === "gap") {
        blocks.push(`\n_${t.text}_\n`);
        continue;
      }
      blocks.push(`- [${t.date}] (${t.kind} ${t.ref}) ${t.text}`);
    }
  }

  return blocks.join("\n");
}
