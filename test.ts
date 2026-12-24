import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureSchema, openDb } from "./db.ts";
import {
  blobToFloat32,
  collectPendingTurnDocs,
  embedPendingTurns,
  l2Normalize,
  registerEmbedProvider,
} from "./embeddings.ts";
import { syncAllSessionFiles, upsertParsedSession } from "./ingest.ts";
import { parseEntries } from "./parser.ts";
import { getHistoryStats, getSessionSlice, hybridSearchHistory, runReadOnlySql, searchHistory } from "./search.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-sqlite-history-test-"));
}

test("schema, ingestion, boilerplate filtering, FTS5 search, session lookup, and read-only SQL", () => {
  const dir = makeTempDir();
  try {
    const dbPath = join(dir, "history.db");
    const db = openDb(dbPath);
    ensureSchema(db);

    const humanEntries = [
      { type: "session", version: 3, id: "sess-human-1", timestamp: "2026-12-20T10:00:00.000Z", cwd: "/home/dev/work/app-gateway" },
      { type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", provider: "anthropic", modelId: "claude-sonnet-4-5" },
      { type: "session_info", id: "si1", parentId: "m1", timestamp: "2026-12-20T10:00:02.000Z", name: "Token broker OIDC cutover" },
      { type: "message", id: "sys1", parentId: "si1", timestamp: "2026-12-20T10:00:03.000Z", message: { role: "system", content: "You are a coding assistant." } },
      { type: "custom_message", id: "bp1", parentId: "sys1", timestamp: "2026-12-20T10:00:03.000Z", customType: "beads-prime", content: "<beads-context>Always watch newly opened PRs PROJ-123</beads-context>" },
      { type: "message", id: "u1", parentId: "bp1", timestamp: "2026-12-20T10:00:04.000Z", message: { role: "user", content: [{ type: "text", text: "Check PROJ-123 in analytics_stats and update config.ts" }] } },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-20T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          stopReason: "toolUse",
          usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0.002 } },
          content: [
            { type: "thinking", thinking: "Internal reasoning step" },
            { type: "text", text: "Let me inspect config.ts and check auth." },
            { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "~/.pi/agent/extensions/config.ts" } },
            { type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "npm test -- --coverage" } },
          ],
        },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "a1",
        timestamp: "2026-12-20T10:00:06.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc-1",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "export default function(pi) { /* line 72 */ }" }],
        },
      },
      {
        type: "message",
        id: "tr2",
        parentId: "a1",
        timestamp: "2026-12-20T10:00:07.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc-2",
          toolName: "bash",
          isError: true,
          content: [{ type: "text", text: "ERROR: Reauthentication required for ADC" }],
        },
      },
    ];

    const durations = new Map<string, number>([["tc-2", 412]]);
    const parsedHuman = parseEntries(humanEntries, { durationsMs: durations });
    upsertParsedSession(db, parsedHuman);

    // Bot session should be excluded by default in searchHistory
    const botEntries = [
      { type: "session", version: 3, id: "sess-bot-1", timestamp: "2026-12-20T11:00:00.000Z", cwd: "/home/dev/.orca/bots/ci-watcher" },
      { type: "message", id: "bu1", parentId: null, timestamp: "2026-12-20T11:00:01.000Z", message: { role: "user", content: "Check PROJ-123 PR status" } },
    ];
    upsertParsedSession(db, parseEntries(botEntries));

    // Boilerplate must not match in FTS5
    const bpHits = searchHistory(db, { query: '"Always watch newly opened PRs"' });
    assert.equal(bpHits.hits.length, 0);

    // Punctuated identifiers like PROJ-123, config.ts, --update-adc must work cleanly
    const finHits = searchHistory(db, { query: "PROJ-123" });
    assert.equal(finHits.hits.length, 1);
    assert.equal(finHits.hits[0].session_id, "sess-human-1");

    const fileHits = searchHistory(db, { query: "config.ts", scope: "tools", tool_name: "read" });
    assert.equal(fileHits.hits.length, 1);
    assert.equal(fileHits.hits[0].target_path, "~/.pi/agent/extensions/config.ts");

    const errHits = searchHistory(db, { query: "Reauthentication --coverage", scope: "tools", errors_only: true });
    assert.equal(errHits.hits.length, 1);
    assert.equal(errHits.hits[0].is_error, true);

    // Bot included when exclude_bots=false
    const withBots = searchHistory(db, { query: "PROJ-123", exclude_bots: false });
    assert.equal(withBots.hits.length, 2);

    // Session slice lookup
    const slice = getSessionSlice(db, { session_id: "sess-human", around_turn: 1, include_tool_results: true });
    assert.match(slice, /Token broker OIDC cutover/);
    assert.match(slice, /npm test -- --coverage/);
    assert.match(slice, /\(412ms\)/);

    const entryView = getSessionSlice(db, { session_id: "sess-human-1", entry_id: "a1" });
    assert.match(entryView, /Let me inspect config\.ts/);

    // Read-only SQL works and rejects mutations
    const sqlRes = runReadOnlySql(dbPath, "SELECT id, actor, turn_count, tool_call_count FROM sessions ORDER BY id");
    assert.equal(sqlRes.rowCount, 2);
    assert.throws(() => runReadOnlySql(dbPath, "DELETE FROM sessions"));

    const stats = getHistoryStats(db, dbPath);
    assert.equal(stats.sessions, 2);
    assert.equal(stats.human_sessions, 1);
    assert.equal(stats.bot_sessions, 1);
    assert.equal(stats.tool_calls, 2);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incremental JSONL directory sync skips unchanged files", () => {
  const dir = makeTempDir();
  try {
    const dbPath = join(dir, "history.db");
    const sessionsDir = join(dir, "sessions");
    const projDir = join(sessionsDir, "--home-dev-work--");
    mkdirSync(projDir, { recursive: true });

    const jsonlFile = join(projDir, "2026-12-20T10-00-00-000Z_abc-123.jsonl");
    writeFileSync(
      jsonlFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "abc-123", timestamp: "2026-12-20T10:00:00.000Z", cwd: "/home/dev/work" }),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "hello sqlite" } }),
        '{"broken_trailing_line',
      ].join("\n"),
    );

    const db = openDb(dbPath);
    ensureSchema(db);

    const first = syncAllSessionFiles(db, sessionsDir);
    assert.equal(first.filesScanned, 1);
    assert.equal(first.filesIngested, 1);
    assert.equal(first.errors, 0);

    const second = syncAllSessionFiles(db, sessionsDir);
    assert.equal(second.filesScanned, 1);
    assert.equal(second.filesIngested, 0);
    assert.equal(second.filesSkipped, 1);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turn embedding doc collection, l2Normalize, blob roundtrip, and fail-open hybrid search", async () => {
  const dir = makeTempDir();
  try {
    const dbPath = join(dir, "history.db");
    const db = openDb(dbPath);
    ensureSchema(db);

    upsertParsedSession(
      db,
      parseEntries([
        { type: "session", version: 3, id: "sess-emb-1", timestamp: "2026-12-21T10:00:00.000Z", cwd: "/home/dev/work" },
        { type: "message", id: "u1", parentId: null, timestamp: "2026-12-21T10:00:01.000Z", message: { role: "user", content: "Setup Cloud Run OIDC token broker" } },
        { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-21T10:00:02.000Z", message: { role: "assistant", content: "Configured IAM invoker permissions." } },
      ]),
    );

    const docs = collectPendingTurnDocs(db, { modelKey: "nomic-embed-text" });
    assert.equal(docs.length, 1);
    assert.match(docs[0].text, /OIDC token broker/);

    const vec = l2Normalize([3, 4]);
    assert.ok(Math.abs(vec[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(vec[1] - 0.8) < 1e-6);

    const blob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    db.prepare(
      `INSERT INTO turn_embeddings (session_id, turn_index, model, dims, text_hash, preview, embedding, timestamp, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("sess-emb-1", 1, "nomic-embed-text", 2, docs[0].textHash, docs[0].preview, blob, docs[0].timestamp, docs[0].timestamp);

    const row = db.prepare("SELECT embedding FROM turn_embeddings WHERE session_id = ?").get("sess-emb-1") as { embedding: Uint8Array };
    const decoded = blobToFloat32(row.embedding, 2);
    assert.ok(Math.abs(decoded[0] - 0.6) < 1e-6);

    // Hybrid search fails open to FTS5 when Ollama URL is unreachable
    const res = await hybridSearchHistory(
      db,
      { query: "OIDC token broker" },
      {
        embedConfig: {
          enabled: true,
          provider: "ollama",
          baseUrl: "http://127.0.0.1:1",
          model: "nomic-embed-text",
        },
      },
    );
    assert.equal(res.modeUsed, "fts");
    assert.equal(res.hits.length, 1);
    assert.ok(res.semanticNote);

    // Pluggable custom provider + hybrid semantic match on paraphrase query
    registerEmbedProvider("mock-mem", {
      id: "mock-mem",
      async embed(texts) {
        return texts.map((t) => (t.toLowerCase().includes("oidc") || t.toLowerCase().includes("auth") ? [1, 0] : [0, 1]));
      },
    });
    const customCfg = { enabled: true, provider: "mock-mem", model: "tiny", baseUrl: "" };
    const embSummary = await embedPendingTurns(db, { config: customCfg });
    assert.equal(embSummary.embedded, 1);

    const semRes = await hybridSearchHistory(
      db,
      { query: "auth flow", mode: "semantic" },
      { embedConfig: customCfg },
    );
    assert.equal(semRes.modeUsed, "semantic");
    assert.equal(semRes.hits.length, 1);
    assert.equal(semRes.hits[0].session_id, "sess-emb-1");

    // Command provider via stdin/stdout JSON
    const cmdScript = join(dir, "embed-cmd.mjs");
    writeFileSync(
      cmdScript,
      `let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const {texts}=JSON.parse(s);console.log(JSON.stringify({embeddings:texts.map(()=>[0.5,0.5])}));});`,
    );
    const cmdCfg = {
      enabled: true,
      provider: "command" as const,
      model: "cmd-v1",
      baseUrl: "",
      command: [process.execPath, cmdScript],
    };
    const cmdSummary = await embedPendingTurns(db, { config: cmdCfg });
    assert.equal(cmdSummary.embedded, 1);
    assert.equal(cmdSummary.errors, 0);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
