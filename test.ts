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
import { describeBoilerplateRules, isBoilerplateMessage, parseEntries, resetBoilerplateRules } from "./parser.ts";
import { getHistoryStats, getSessionSlice, hybridSearchHistory, runReadOnlySql, searchHistory } from "./search.ts";
import {
  branchAlreadyBriefed,
  buildActivityWindow,
  resolveTrajectoryConfig,
  TRAJECTORY_MESSAGE_TYPE,
} from "./trajectory.ts";
import { digTopic, formatDig } from "./dig.ts";
import { DEFAULT_TRAJECTORY_PROMPT, ELABORATE_TRAJECTORY_PROMPT, resolveTrajectoryPrompt, TRAJECTORY_PROMPT_PRESETS } from "./synthesize.ts";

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

test("harness boilerplate detection covers Orca preambles but not human prompts", () => {
  const boilerplate = [
    "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.",
    "[Orca: your other chats active in the last 48 h, newest first",
    "[Orca sent this automation run. No person sent a new message",
    "You have 1 orchestration message. Run `orca orchestration channel",
    "You are waking at your desk as seat 'monk'. Read ~/work/agents/roles/chief-of-staff.md",
    "──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: You have mail",
    "[Your SOUL.md was updated; this replaces your earlier standing orders]",
    "<beads-context>\n[bd prime] If this output is truncated by your host",
    "<working_trajectory>\nAuto-synthesized multi-horizon briefing",
    "──── From: RUN:RUN_4BD46D4B0D43 (run:run_4bd46d4b0d43) (status) ────\nSubject: Re: Question",
    "──── From: DISPATCH:CTX_61D7BE945A90 (dispatch:ctx_61d7be945a90) (question) ────\nSubject: Q",
    "──── From: STRUCTWORKER_FB289284 (structworker_fb289284) (worker_done) ────",
  ];
  const human = [
    "ok, i need your help figuring out how to offer web search via liteLLM",
    "let's punt on the last Q, just try it out side by side please",
    "yes to a, then do b after so we can see side by side",
    "what version of beads are we on, and how far behind?",
  ];
  for (const t of boilerplate) {
    assert.equal(isBoilerplateMessage("user", null, t), true, `expected boilerplate: ${t.slice(0, 40)}`);
  }
  for (const t of human) {
    assert.equal(isBoilerplateMessage("user", null, t), false, `expected human: ${t.slice(0, 40)}`);
  }
  assert.equal(isBoilerplateMessage("system", null, "anything"), true);
});

test("trajectory window tiers sessions by recency and excludes boilerplate-only sessions", () => {
  const dir = makeTempDir();
  try {
    const db = openDb(join(dir, "history.db"));
    ensureSchema(db);

    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const HOUR = 3600_000;

    const mkSession = (id: string, updatedMsAgo: number) =>
      db
        .prepare(
          `INSERT INTO sessions (id, project, cwd, actor, name, started_at, updated_at, turn_count, message_count, tool_call_count)
           VALUES (?, 'work', '/home/dev/work', 'human', ?, ?, ?, 1, 1, 0)`,
        )
        .run(id, `sess-${id}`, iso(updatedMsAgo + HOUR), iso(updatedMsAgo));

    const mkUserMsg = (sid: string, text: string, isBoiler: number) =>
      db
        .prepare(
          `INSERT INTO messages (session_id, entry_id, seq, turn_index, entry_type, role, is_boilerplate, text_content, fts_body, timestamp)
           VALUES (?, ?, 1, 1, 'message', 'user', ?, ?, '', ?)`,
        )
        .run(sid, `${sid}-e1`, isBoiler, text, iso(HOUR));

    mkSession("s-tier1", 2 * HOUR);
    mkUserMsg("s-tier1", "help me debug the token broker exchange flow please", 0);

    mkSession("s-tier2", 3 * 24 * HOUR);
    mkUserMsg("s-tier2", "add staging models for the litellm spend logs table", 0);

    mkSession("s-tier3", 14 * 24 * HOUR);
    mkUserMsg("s-tier3", "audit the valhalla cassandra storage accounting", 0);

    mkSession("s-boiler", 1 * HOUR);
    mkUserMsg("s-boiler", "You are working inside Orca, a multi-agent IDE. dispatched worker", 1);

    const win = buildActivityWindow(db, { tier1_hours: 24, tier2_days: 5, tier3_days: 21 });

    assert.equal(win.tierCounts.tier1, 1, "tier1 should hold the 2h session");
    assert.equal(win.tierCounts.tier2, 1, "tier2 should hold the 3d session");
    assert.equal(win.tierCounts.tier3, 1, "tier3 should hold the 14d session");
    assert.ok(win.text.includes("token broker exchange flow"), "tier1 prompt text present");
    assert.ok(win.text.includes("litellm spend logs"), "tier2 prompt text present");
    assert.ok(!win.text.includes("working inside Orca"), "boilerplate-only session excluded");
    assert.equal(win.sessionCount, 4, "boilerplate session still counted as scanned but emitted nothing");

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-start injection is configurable and off-switchable", () => {
  const prev = { ...process.env };
  try {
    for (const k of [
      "PI_HISTORY_TRAJECTORY",
      "PI_HISTORY_TRAJECTORY_OFF",
      "PI_HISTORY_TRAJECTORY_INJECT",
      "PI_HISTORY_TRAJECTORY_INJECT_MIN_SESSIONS",
    ]) {
      delete process.env[k];
    }

    // On by default: losing the session-start briefing silently would be a regression.
    const d = resolveTrajectoryConfig();
    assert.equal(d.injectOnSessionStart, true, "injection on by default");
    assert.equal(d.injectMinSessions, 2, "default minimum window size");

    process.env.PI_HISTORY_TRAJECTORY_INJECT = "0";
    assert.equal(resolveTrajectoryConfig().injectOnSessionStart, false, "inject can be turned off alone");

    process.env.PI_HISTORY_TRAJECTORY_INJECT = "false";
    assert.equal(resolveTrajectoryConfig().injectOnSessionStart, false, "false is accepted");

    delete process.env.PI_HISTORY_TRAJECTORY_INJECT;
    process.env.PI_HISTORY_TRAJECTORY_INJECT_MIN_SESSIONS = "5";
    const t = resolveTrajectoryConfig();
    assert.equal(t.injectMinSessions, 5, "min sessions override");

    // The master switch still wins over the injection-specific setting.
    process.env.PI_HISTORY_TRAJECTORY = "0";
    const off = resolveTrajectoryConfig();
    assert.equal(off.enabled, false, "master switch off");
    assert.equal(off.injectOnSessionStart, true, "flag value itself unchanged; enabled gate governs");
  } finally {
    process.env = prev;
  }
});

test("trajectory config is opt-out via env and settings", () => {
  const prev = { ...process.env };
  try {
    delete process.env.PI_HISTORY_TRAJECTORY;
    delete process.env.PI_HISTORY_TRAJECTORY_OFF;
    delete process.env.PI_HISTORY_TRAJECTORY_TIER1_HOURS;

    assert.equal(resolveTrajectoryConfig().enabled, true, "default enabled");

    process.env.PI_HISTORY_TRAJECTORY = "0";
    assert.equal(resolveTrajectoryConfig().enabled, false, "PI_HISTORY_TRAJECTORY=0 disables");

    process.env.PI_HISTORY_TRAJECTORY = "1";
    process.env.PI_HISTORY_TRAJECTORY_OFF = "1";
    assert.equal(resolveTrajectoryConfig().enabled, false, "kill switch disables");
    delete process.env.PI_HISTORY_TRAJECTORY_OFF;

    process.env.PI_HISTORY_TRAJECTORY_TIER1_HOURS = "48";
    assert.equal(resolveTrajectoryConfig().window.tier1_hours, 48, "env overrides tier1");
  } finally {
    process.env = prev;
  }
});

test("briefing dedupe is durable and per-session, not time-based", () => {
  // A fresh session has no briefing in its branch, so it is eligible.
  assert.equal(branchAlreadyBriefed([]), false, "empty branch is not briefed");
  assert.equal(
    branchAlreadyBriefed([{ customType: "user" }, { customType: "assistant" }]),
    false,
    "ordinary turns do not count as a briefing",
  );

  // Once injected, the branch records it — so a resumed session never double-injects,
  // regardless of how much time has passed. This is what replaced the cooldown.
  assert.equal(
    branchAlreadyBriefed([{ customType: "user" }, { customType: TRAJECTORY_MESSAGE_TYPE }]),
    true,
    "branch containing a briefing is deduped",
  );

  // Two separate sessions in the same directory are independent: each starts with an empty
  // branch and gets its own briefing. Under the old per-directory cooldown the second would
  // have been silently suppressed for 6 hours.
  assert.equal(branchAlreadyBriefed([]), false, "a second session in the same cwd is eligible");

  // An unreadable branch must never cause a double injection.
  assert.equal(branchAlreadyBriefed(undefined), true, "unreadable branch refuses to inject");
  assert.equal(branchAlreadyBriefed("nonsense"), true, "non-array branch refuses to inject");
});

test("boilerplate rules are pluggable: Orca can be dropped and custom profiles added", () => {
  const prev = { ...process.env };
  const agentDir = mkdtempSync(join(tmpdir(), "pi-history-settings-"));
  try {
    const orcaDispatch = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";
    const mailEnvelope = "──── From: RUN:RUN_4BD46D4B0D43 (run:run_4bd46d4b0d43) (status) ────\nSubject: Re: Q";
    const beadsContext = "<beads-context>\n[bd prime] If this output is truncated";
    const humanTurn = "help me figure out how to offer web search via liteLLM";

    // 1. Default: the Orca profile is active.
    delete process.env.PI_HISTORY_HARNESS;
    delete process.env.PI_HISTORY_BOILERPLATE_OFF;
    delete process.env.PI_HISTORY_BOILERPLATE_PREFIXES;
    delete process.env.PI_HISTORY_BOILERPLATE_INFIXES;
    delete process.env.PI_HISTORY_BOILERPLATE_PATTERNS;
    delete process.env.PI_CODING_AGENT_DIR;
    resetBoilerplateRules();
    assert.equal(isBoilerplateMessage("user", null, orcaDispatch), true, "orca profile on by default");
    assert.ok(describeBoilerplateRules().profiles.includes("orca"));

    // 2. PI_HISTORY_HARNESS=none drops every harness-specific rule.
    process.env.PI_HISTORY_HARNESS = "none";
    resetBoilerplateRules();
    assert.equal(isBoilerplateMessage("user", null, orcaDispatch), false, "orca rules gone with harness=none");
    assert.equal(describeBoilerplateRules().profiles.length, 0, "no profiles active");

    // 3. Harness-neutral rules survive with the harness turned off: Pi's own context
    //    blocks and the generic `──── From: <CHANNEL>:<ID>` envelope shape.
    assert.equal(isBoilerplateMessage("user", null, beadsContext), true, "core context block still detected");
    assert.equal(isBoilerplateMessage("user", null, mailEnvelope), true, "generic envelope still detected");
    assert.equal(isBoilerplateMessage("user", null, humanTurn), false, "human turn never flagged");

    // 4. A user-defined profile from settings.json works without touching code.
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        sqliteHistory: {
          harness: "none",
          harnessProfiles: {
            acme: {
              label: "Acme Orchestrator",
              prefixes: ["[ACME-DISPATCH]"],
              infixes: ["acme coordinator cannot see"],
              patterns: ["^\\[ACME-[A-Z]+\\]"],
            },
          },
        },
      }),
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_HISTORY_HARNESS = "none";
    resetBoilerplateRules();
    assert.equal(isBoilerplateMessage("user", null, "[ACME-DISPATCH] task 42"), true, "custom prefix works");
    assert.equal(isBoilerplateMessage("user", null, "note: acme coordinator cannot see this"), true, "custom infix works");
    assert.equal(isBoilerplateMessage("user", null, "[ACME-TASK] do the thing"), true, "custom regex works");
    assert.equal(isBoilerplateMessage("user", null, orcaDispatch), false, "orca still off");
    assert.ok(describeBoilerplateRules().profiles.includes("acme"), "custom profile reported");

    // 5. Raw env additions layer on top of any profile selection.
    process.env.PI_HISTORY_BOILERPLATE_PREFIXES = "[ZZZ-HEADER],;RAW-ONLY-PREFIX";
    process.env.PI_HISTORY_BOILERPLATE_PATTERNS = "^~~~ raw envelope";
    resetBoilerplateRules();
    assert.equal(isBoilerplateMessage("user", null, "[ZZZ-HEADER] hi"), true, "env prefix works (and blank entries ignored)");
    assert.equal(isBoilerplateMessage("user", null, "~~~ raw envelope body"), true, "env regex works");

    // 6. An invalid user regex is ignored rather than breaking classification.
    process.env.PI_HISTORY_BOILERPLATE_PATTERNS = "([unclosed";
    resetBoilerplateRules();
    assert.equal(isBoilerplateMessage("user", null, humanTurn), false, "invalid regex does not throw or over-match");

    // 7. Kill switch removes everything beyond the core, including env additions.
    process.env.PI_HISTORY_BOILERPLATE_OFF = "1";
    resetBoilerplateRules();
    assert.equal(isBoilerplateMessage("user", null, "[ZZZ-HEADER] hi"), false, "kill switch drops env prefixes");
    assert.equal(isBoilerplateMessage("user", null, beadsContext), true, "core still active under kill switch");
  } finally {
    process.env = prev;
    resetBoilerplateRules();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("topic dig gathers evidence across channels, ordered newest-first, and skips boilerplate", () => {
  const dir = makeTempDir();
  try {
    const db = openDb(join(dir, "history.db"));
    ensureSchema(db);
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const DAY = 86_400_000;

    const mkSession = (id: string, updatedMsAgo: number, actor = "human") =>
      db
        .prepare(
          `INSERT INTO sessions (id, project, cwd, actor, name, started_at, updated_at, turn_count, message_count, tool_call_count)
           VALUES (?, 'work', '/Users/dev/work', ?, ?, ?, ?, 5, 5, 1)`,
        )
        .run(id, actor, `sess ${id}`, iso(updatedMsAgo + DAY), iso(updatedMsAgo));

    const mkMsg = (sid: string, turn: number, text: string, msAgo: number, boiler = 0, role = "user") =>
      db
        .prepare(
          `INSERT INTO messages (session_id, entry_id, seq, turn_index, entry_type, role, is_boilerplate, text_content, fts_body, timestamp)
           VALUES (?, ?, ?, ?, 'message', ?, ?, ?, ?, ?)`,
        )
        .run(sid, `${sid}-t${turn}`, turn, turn, role, boiler, text, text, iso(msAgo));

    const mkTool = (sid: string, turn: number, cmd: string, path: string | null, msAgo: number) =>
      db
        .prepare(
          `INSERT INTO tool_calls (session_id, assistant_entry_id, turn_index, tool_call_id, tool_name, args_json, target_path, command, result_text, result_chars, result_truncated, is_error, timestamp)
           VALUES (?, ?, ?, ?, 'bash', '{}', ?, ?, '', 0, 0, 0, ?)`,
        )
        .run(sid, `${sid}-t${turn}`, turn, `${sid}-tc${turn}`, path, cmd, iso(msAgo));

    // A Valhalla-GC thread: two sessions, oldest 40d ago, newest 3d ago.
    mkSession("s-old", 40 * DAY);
    mkMsg("s-old", 1, "Let's look at Valhalla garbage collection and why it only runs manually", 40 * DAY);
    mkTool("s-old", 2, "cat ~/work/codex/platform/valhalla-garbage-collection.md", "/Users/dev/work/codex/platform/valhalla-garbage-collection.md", 40 * DAY);

    mkSession("s-new", 3 * DAY);
    mkMsg("s-new", 1, "where did we leave the Valhalla garbage collection spike?", 3 * DAY);
    mkMsg("s-new", 2, "FIN-701 is the continuous GC spike, FIN-702 picks PAS candidates", 3 * DAY);

    // Boilerplate that mentions the topic must not appear in the dig.
    mkMsg("s-new", 3, "You are working inside Orca: valhalla garbage collection dispatched worker", 2 * DAY, 1);

    // A bot session that mentions the topic is excluded by default.
    mkSession("s-bot", 1 * DAY, "shepherd");
    mkMsg("s-bot", 1, "valhalla garbage collection automated patrol report", 1 * DAY);

    // An unrelated session must not leak in.
    mkSession("s-other", 1 * DAY);
    mkMsg("s-other", 1, "something entirely unrelated about dbt models", 1 * DAY);

    const ev = digTopic(db, "valhalla garbage collection", { days: 180 });

    // Sessions: both human Valhalla sessions, neither the bot nor the unrelated one.
    const sids = ev.sessions.map((s) => s.id).sort();
    assert.deepEqual(sids, ["s-new", "s-old"], `expected human valhalla sessions, got ${JSON.stringify(sids)}`);

    // Timeline is newest-first and excludes the boilerplate row. The fixture yields three
    // FTS-matching messages: two human ones (different sessions) plus one boilerplate row
    // that must be filtered out. The "FIN-701 ..." line deliberately lacks any topic word,
    // so it is not expected here — that line is covered by the anchors assertion below.
    assert.equal(ev.timeline.length, 2, `expected 2 human excerpts, got ${ev.timeline.length}`);
    for (let i = 1; i < ev.timeline.length; i++) {
      const prev = ev.timeline[i - 1];
      const cur = ev.timeline[i];
      if (prev.date === "…" || cur.date === "…") continue;
      assert.ok(prev.date >= cur.date, `timeline not newest-first: ${prev.date} then ${cur.date}`);
    }
    const joined = ev.timeline.map((t) => t.text).join("\n");
    assert.ok(!joined.includes("working inside Orca"), "boilerplate excluded from timeline");

    // Anchors picked up from the transcript text.
    assert.ok(ev.related.includes("FIN-701"), "FIN-701 anchor extracted");
    assert.ok(ev.related.includes("FIN-702"), "FIN-702 anchor extracted");

    // Path channel found the codex doc.
    assert.ok(ev.files.length >= 1, "path channel found the touched doc");

    // Bot inclusion is opt-in.
    const withBots = digTopic(db, "valhalla garbage collection", { days: 180, includeBots: true });
    assert.ok(
      withBots.sessions.some((s) => s.id === "s-bot"),
      "includeBots surfaces the bot session",
    );

    // Rendered dig is markdown with the topic and the anchor list.
    const md = formatDig("valhalla garbage collection", ev);
    assert.ok(md.startsWith("# TOPIC DIG: valhalla garbage collection"));
    assert.ok(md.includes("FIN-701"), "anchors rendered");

    // A topic with no matches returns an empty-but-valid dig rather than throwing.
    const none = digTopic(db, "zzz-nonexistent-topic-xyz", { days: 180 });
    assert.equal(none.sessions.length, 0);
    assert.equal(none.timeline.length, 0);
    assert.ok(formatDig("zzz-nonexistent-topic-xyz", none).includes("# TOPIC DIG"));

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trajectory prompt presets resolve by name and custom templates pass through", () => {
  assert.ok(TRAJECTORY_PROMPT_PRESETS.default, "default preset exists");
  assert.ok(TRAJECTORY_PROMPT_PRESETS.elaborate, "elaborate preset exists");
  assert.ok(TRAJECTORY_PROMPT_PRESETS.minimal, "minimal preset exists");

  assert.equal(resolveTrajectoryPrompt("elaborate"), ELABORATE_TRAJECTORY_PROMPT);
  assert.equal(resolveTrajectoryPrompt("ELABORATE"), ELABORATE_TRAJECTORY_PROMPT, "name match is case-insensitive");
  assert.equal(resolveTrajectoryPrompt(" default "), DEFAULT_TRAJECTORY_PROMPT, "surrounding whitespace tolerated");
  assert.equal(resolveTrajectoryPrompt(undefined), undefined);

  // A full template is not a preset name and must survive unchanged.
  const custom = "Summarize tersely. {{CUSTOM_INSTRUCTIONS}}";
  assert.equal(resolveTrajectoryPrompt(custom), custom);

  // The tightened default is meaningfully shorter than the elaborate one it replaced.
  assert.ok(
    DEFAULT_TRAJECTORY_PROMPT.length < ELABORATE_TRAJECTORY_PROMPT.length * 0.75,
    `default (${DEFAULT_TRAJECTORY_PROMPT.length}) should be well under elaborate (${ELABORATE_TRAJECTORY_PROMPT.length})`,
  );

  // Every preset must keep the custom-instructions hook, or per-user lens instructions break.
  for (const [name, tpl] of Object.entries(TRAJECTORY_PROMPT_PRESETS)) {
    assert.ok(tpl.includes("{{CUSTOM_INSTRUCTIONS}}"), `preset "${name}" lost {{CUSTOM_INSTRUCTIONS}}`);
  }
});
