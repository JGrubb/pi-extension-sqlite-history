import type { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { withTransaction } from "./db.ts";
import { parseJsonlText, type ParseResult } from "./parser.ts";

export interface SyncSummary {
  filesScanned: number;
  filesIngested: number;
  filesSkipped: number;
  errors: number;
  elapsedMs: number;
}

export function upsertParsedSession(
  db: DatabaseSync,
  parsed: ParseResult,
  opts: { filePath?: string; mtimeMs?: number; sizeBytes?: number; fromMsgIndex?: number } = {},
): void {
  const { session, messages, toolCalls } = parsed;

  const upsertSession = db.prepare(`
    INSERT INTO sessions (
      id, session_file, cwd, project, actor, name,
      model_provider, model_id, thinking_level, parent_session,
      started_at, updated_at, turn_count, message_count,
      tool_call_count, total_tokens, total_cost
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      session_file = COALESCE(excluded.session_file, sessions.session_file),
      cwd = COALESCE(excluded.cwd, sessions.cwd),
      project = COALESCE(excluded.project, sessions.project),
      actor = excluded.actor,
      name = COALESCE(excluded.name, sessions.name),
      model_provider = COALESCE(excluded.model_provider, sessions.model_provider),
      model_id = COALESCE(excluded.model_id, sessions.model_id),
      thinking_level = COALESCE(excluded.thinking_level, sessions.thinking_level),
      parent_session = COALESCE(excluded.parent_session, sessions.parent_session),
      updated_at = MAX(sessions.updated_at, excluded.updated_at),
      turn_count = MAX(sessions.turn_count, excluded.turn_count),
      message_count = MAX(sessions.message_count, excluded.message_count),
      tool_call_count = MAX(sessions.tool_call_count, excluded.tool_call_count),
      total_tokens = MAX(sessions.total_tokens, excluded.total_tokens),
      total_cost = MAX(sessions.total_cost, excluded.total_cost)
  `);

  const insertMessage = db.prepare(`
    INSERT INTO messages (
      session_id, entry_id, parent_id, seq, turn_index, entry_type,
      role, custom_type, model, stop_reason, is_boilerplate,
      text_content, fts_body, thinking_text, tool_call_id, tool_name,
      is_error, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens, total_tokens, cost_total, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, entry_id) DO NOTHING
  `);

  const upsertToolCall = db.prepare(`
    INSERT INTO tool_calls (
      session_id, assistant_entry_id, result_entry_id, turn_index,
      tool_call_id, tool_name, args_json, target_path, command,
      result_text, result_chars, result_truncated, is_error,
      duration_ms, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, tool_call_id) DO UPDATE SET
      result_entry_id = COALESCE(excluded.result_entry_id, tool_calls.result_entry_id),
      result_text = COALESCE(excluded.result_text, tool_calls.result_text),
      result_chars = CASE WHEN excluded.result_text IS NOT NULL THEN excluded.result_chars ELSE tool_calls.result_chars END,
      result_truncated = CASE WHEN excluded.result_text IS NOT NULL THEN excluded.result_truncated ELSE tool_calls.result_truncated END,
      is_error = MAX(tool_calls.is_error, excluded.is_error),
      duration_ms = COALESCE(excluded.duration_ms, tool_calls.duration_ms)
  `);

  const upsertIngestFile = db.prepare(`
    INSERT INTO ingest_files (file_path, session_id, mtime_ms, size_bytes, entry_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      session_id = excluded.session_id,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      entry_count = excluded.entry_count,
      updated_at = excluded.updated_at
  `);

  withTransaction(db, () => {
    upsertSession.run(
      session.id,
      session.sessionFile,
      session.cwd,
      session.project,
      session.actor,
      session.name,
      session.modelProvider,
      session.modelId,
      session.thinkingLevel,
      session.parentSession,
      session.startedAt,
      session.updatedAt,
      session.turnCount,
      session.messageCount,
      session.toolCallCount,
      session.totalTokens,
      session.totalCost,
    );

    const startIdx = opts.fromMsgIndex ?? 0;
    for (let i = startIdx; i < messages.length; i++) {
      const m = messages[i];
      insertMessage.run(
        m.sessionId,
        m.entryId,
        m.parentId,
        m.seq,
        m.turnIndex,
        m.entryType,
        m.role,
        m.customType,
        m.model,
        m.stopReason,
        m.isBoilerplate,
        m.textContent,
        m.ftsBody,
        m.thinkingText,
        m.toolCallId,
        m.toolName,
        m.isError,
        m.inputTokens,
        m.outputTokens,
        m.cacheReadTokens,
        m.cacheWriteTokens,
        m.totalTokens,
        m.costTotal,
        m.timestamp,
      );
    }

    for (const tc of toolCalls) {
      upsertToolCall.run(
        tc.sessionId,
        tc.assistantEntryId,
        tc.resultEntryId,
        tc.turnIndex,
        tc.toolCallId,
        tc.toolName,
        tc.argsJson,
        tc.targetPath,
        tc.command,
        tc.resultText,
        tc.resultChars,
        tc.resultTruncated,
        tc.isError,
        tc.durationMs,
        tc.timestamp,
      );
    }

    if (opts.filePath && opts.mtimeMs != null && opts.sizeBytes != null) {
      upsertIngestFile.run(
        opts.filePath,
        session.id,
        opts.mtimeMs,
        opts.sizeBytes,
        messages.length,
        new Date().toISOString(),
      );
    }
  });
}

export function listSessionJsonlFiles(sessionsDir: string): string[] {
  const files: string[] = [];
  let subdirs: string[];
  try {
    subdirs = readdirSync(sessionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(sessionsDir, d.name));
  } catch {
    return files;
  }

  for (const dir of subdirs) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          files.push(join(dir, entry.name));
        }
      }
    } catch {
      // skip unreadable dir
    }
  }
  return files;
}

export function syncAllSessionFiles(
  db: DatabaseSync,
  sessionsDir: string,
  opts: { force?: boolean; maxFiles?: number; skipFile?: string | null } = {},
): SyncSummary {
  const started = Date.now();
  const files = listSessionJsonlFiles(sessionsDir);

  const existingMap = new Map<string, { mtime_ms: number; size_bytes: number }>();
  if (!opts.force) {
    const rows = db
      .prepare("SELECT file_path, mtime_ms, size_bytes FROM ingest_files")
      .all() as Array<{ file_path: string; mtime_ms: number; size_bytes: number }>;
    for (const r of rows) {
      existingMap.set(r.file_path, { mtime_ms: r.mtime_ms, size_bytes: r.size_bytes });
    }
  }

  let filesIngested = 0;
  let filesSkipped = 0;
  let errors = 0;

  // Process newest files first when capped so recent sessions index immediately
  const withStats: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const filePath of files) {
    if (opts.skipFile && filePath === opts.skipFile) {
      filesSkipped++;
      continue;
    }
    try {
      const st = statSync(filePath);
      if (st.size === 0) {
        filesSkipped++;
        continue;
      }
      const prev = existingMap.get(filePath);
      if (!opts.force && prev && Math.abs(prev.mtime_ms - st.mtimeMs) < 1 && prev.size_bytes === st.size) {
        filesSkipped++;
        continue;
      }
      withStats.push({ path: filePath, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      errors++;
    }
  }

  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = opts.maxFiles ?? withStats.length;

  for (let i = 0; i < Math.min(withStats.length, limit); i++) {
    const item = withStats[i];
    try {
      const raw = readFileSync(item.path, "utf8");
      const parsed = parseJsonlText(raw, item.path);
      upsertParsedSession(db, parsed, {
        filePath: item.path,
        mtimeMs: item.mtimeMs,
        sizeBytes: item.size,
      });
      filesIngested++;
    } catch {
      errors++;
    }
  }

  return {
    filesScanned: files.length,
    filesIngested,
    filesSkipped,
    errors,
    elapsedMs: Date.now() - started,
  };
}
