/**
 * One-shot backfill: reclassify already-ingested `user` messages that are actually
 * harness-injected boilerplate (Orca dispatcher briefs, automations, item digests,
 * desk wakeups, orchestration mail) which the earlier, narrower detector missed.
 *
 * Re-ingest cannot fix these rows: messages insert with `ON CONFLICT DO NOTHING`,
 * so parsed rows are never revisited. This walks text_content and applies the
 * current `isBoilerplateMessage` classifier, then clears FTS bodies for the ones
 * it flags so they stop matching searches.
 */

import type { DatabaseSync } from "node:sqlite";
import { isBoilerplateMessage } from "./parser.ts";

export interface BackfillSummary {
  scanned: number;
  newlyFlagged: number;
  ftsCleared: number;
  /** Counts per matched prefix marker, for eyeballing what the classifier caught. */
  byPattern: Record<string, number>;
}

const MARKERS: { label: string; test: (t: string) => boolean }[] = [
  { label: "orca", test: (t) => /orca/i.test(t) },
  { label: "desk-wakeup", test: (t) => /^You are waking at your desk|^Read ~\/work\/agents\/roles\//.test(t) },
  { label: "soul-update", test: (t) => t.startsWith("[Your SOUL.md was updated") },
  { label: "mail-envelope", test: (t) => /^\s*─+\s*From:\s*[A-Z][A-Z0-9_]*:/.test(t) },
  { label: "context-block", test: (t) => /^<(beads-context|working_trajectory|memory-context|pi-memory-context)>/.test(t) },
  { label: "tmp-artifact", test: (t) => t.startsWith("/var/folders/") || t.startsWith("/tmp/TemporaryItems") },
];

export function backfillBoilerplate(db: DatabaseSync, opts: { limit?: number } = {}): BackfillSummary {
  const rows = db
    .prepare(
      `SELECT id, text_content FROM messages
        WHERE role = 'user' AND is_boilerplate = 0 AND length(COALESCE(text_content,'')) > 0
        ${opts.limit ? "LIMIT ?" : ""}`,
    )
    .all(...(opts.limit ? [opts.limit] : [])) as unknown as { id: number; text_content: string }[];

  const flag = db.prepare(`UPDATE messages SET is_boilerplate = 1, fts_body = '' WHERE id = ?`);
  const clearFts = db.prepare(`UPDATE messages_fts SET fts_body = '' WHERE rowid = ?`);

  const summary: BackfillSummary = { scanned: rows.length, newlyFlagged: 0, ftsCleared: 0, byPattern: {} };
  const flagged: number[] = [];

  for (const r of rows) {
    const text = r.text_content ?? "";
    if (!isBoilerplateMessage("user", null, text)) continue;
    flagged.push(r.id);
    const hit = MARKERS.find((m) => m.test(text.trimStart()));
    if (hit) summary.byPattern[hit.label] = (summary.byPattern[hit.label] ?? 0) + 1;
  }

  if (flagged.length) {
    db.exec("BEGIN");
    try {
      for (const id of flagged) {
        flag.run(id);
        try {
          clearFts.run(id);
          summary.ftsCleared++;
        } catch {
          // FTS table may not be populated for every row; ignore.
        }
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    summary.newlyFlagged = flagged.length;
  }

  return summary;
}
