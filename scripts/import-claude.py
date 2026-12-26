#!/usr/bin/env python3
"""Import Claude Code + Claude Desktop/Cowork transcripts into the Pi sqlite-history DB.

Reads:
  - ~/.claude/projects/*/*.jsonl                          (Claude Code CLI)
  - ~/.claude/projects/*/*/subagents/agent-*.jsonl        (Claude Code subagent sidechains)
  - ~/Library/Application Support/Claude/local-agent-mode-sessions/*/*/local_*/.claude/projects/*/*.jsonl
    (Claude Desktop / Cowork local agent sessions, plus their subagent sidechains)
  - ~/Library/Application Support/Claude/local-agent-mode-sessions/*/*/local_*.json (metadata: title, folders)
  - claude.ai data export: conversations.json, via --export PATH (repeatable) or
    CLAUDE_EXPORT_PATH, else auto-discovered at ~/Downloads/conversations.json
    and ~/.local/share/claude-export/conversations.json

Not imported: audit.jsonl beside each Cowork local_* run. It is a 1MB+-per-run
raw API event log whose conversation content is already covered by the .claude
transcripts; it only adds ~100 orphaned user prompts with no reliable
session attribution, which is not worth the duplicate-ridden bloat.

Writes into ~/.pi/agent/history/history.db (override with PI_HISTORY_DB_PATH or
--db) using the same schema as pi-extension-sqlite-history (sessions, messages,
tool_calls, ingest_files). Embeddings are generated separately via the
extension's embedPendingTurns().

Idempotent: tracks (file_path, mtime_ms, size_bytes) in ingest_files and skips
unchanged files.
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import os
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

DB_PATH = Path(
    os.path.expanduser(
        os.environ.get("PI_HISTORY_DB_PATH") or "~/.pi/agent/history/history.db"
    )
)
CLAUDE_CODE_DIR = Path(os.path.expanduser("~/.claude/projects"))
COWORK_DIR = Path(
    os.path.expanduser("~/Library/Application Support/Claude/local-agent-mode-sessions")
)
EXPORT_CANDIDATES = [
    Path(os.path.expanduser("~/Downloads/conversations.json")),
    Path(os.path.expanduser("~/.local/share/claude-export/conversations.json")),
]

MAX_ARGS_JSON_CHARS = 16_384
MAX_TOOL_RESULT_CHARS = 8_192
MAX_TEXT_CHARS = 50_000


def iso_from_ms(ms) -> str | None:
    if ms is None:
        return None
    try:
        return datetime.fromtimestamp(float(ms) / 1000.0, tz=timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        return None


def norm_ts(ts) -> str:
    if isinstance(ts, str) and ts:
        return ts
    return datetime.now(tz=timezone.utc).isoformat().replace("+00:00", "Z")


def truncate(text: str, cap: int) -> tuple[str, bool]:
    if len(text) <= cap:
        return text, False
    return text[:cap], True


def block_text(content) -> str:
    """Extract plain text from a Claude message content (str or list of blocks)."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for b in content:
        if not isinstance(b, dict):
            continue
        t = b.get("type")
        if t == "text" and isinstance(b.get("text"), str):
            parts.append(b["text"])
    return "\n".join(parts).strip()


def block_thinking(content) -> str | None:
    if not isinstance(content, list):
        return None
    parts = []
    for b in content:
        if isinstance(b, dict) and b.get("type") == "thinking" and isinstance(b.get("thinking"), str):
            parts.append(b["thinking"])
    return "\n".join(parts).strip() or None


def extract_target_path(args: dict) -> str | None:
    for k in ("file_path", "path", "notebook_path", "filePath"):
        v = args.get(k)
        if isinstance(v, str) and v:
            return v
    return None


def extract_command(args: dict) -> str | None:
    for k in ("command", "cmd"):
        v = args.get(k)
        if isinstance(v, str) and v:
            return v
    return None


def load_cowork_metadata() -> dict[str, dict]:
    """Map cliSessionId / local sessionId -> metadata from local_*.json files."""
    meta: dict[str, dict] = {}
    for cdir in cowork_dirs():
        for p in glob.glob(str(cdir / "*" / "*" / "local_*.json")):
            try:
                d = json.load(open(p))
            except Exception:
                continue
            rec = {**d, "_meta_file": p}
            for key in (d.get("cliSessionId"), d.get("sessionId")):
                if key:
                    meta[key] = rec
            meta[Path(p).stem] = rec  # local_<uuid>
    return meta


def meta_for(path: Path, meta: dict[str, dict]) -> dict | None:
    """Find Cowork metadata for a transcript path (including subagent files)."""
    m = meta.get(path.stem)
    if m:
        return m
    if "subagents" in path.parts:
        # <sessionId>/subagents/agent-*.jsonl carries the parent's sessionId
        m = meta.get(path.parent.parent.name)
        if m:
            return m
    for part in path.parts:
        if part.startswith("local_") and part in meta:
            return meta[part]
    return None


def cowork_dirs() -> list[Path]:
    """Candidate Claude Desktop / Cowork local-agent session roots for this platform."""
    home = Path.home()
    cands = [COWORK_DIR]
    if sys.platform == "darwin":
        cands.append(home / "Library/Application Support/Claude/local-agent-mode-sessions")
    elif sys.platform.startswith("linux"):
        cands.append(home / ".config/Claude/local-agent-mode-sessions")
    elif sys.platform.startswith("win"):
        appdata = os.environ.get("APPDATA")
        if appdata:
            cands.append(Path(appdata) / "Claude/local-agent-mode-sessions")
    seen: list[Path] = []
    for c in cands:
        if c.exists() and c not in seen:
            seen.append(c)
    return seen


def claude_code_dir() -> Path:
    cfg = os.environ.get("CLAUDE_CONFIG_DIR")
    return Path(os.path.expanduser(cfg)) / "projects" if cfg else CLAUDE_CODE_DIR


def discover_files(include_subagents: bool = True) -> list[tuple[Path, str, dict | None, bool]]:
    """Return list of (transcript_path, kind, metadata, is_subagent).

    Subagent sidechains live at `<project>/<sessionId>/subagents/agent-*.jsonl`.
    They carry the PARENT's sessionId in every entry, so the importer must key
    them by agentId rather than letting them collide with the parent session.
    """
    out: list[tuple[Path, str, dict | None, bool]] = []
    meta = load_cowork_metadata()

    # Cowork / desktop transcripts (plus subagent sidechains)
    for cdir in cowork_dirs():
        for root, dirs, files in os.walk(cdir):
            root_norm = root.replace(os.sep, "/")
            if "/.claude/projects/" not in root_norm:
                continue
            is_sub = "subagents" in Path(root).parts
            if is_sub and not include_subagents:
                continue
            for f in files:
                if f.endswith(".jsonl"):
                    p = Path(root) / f
                    out.append((p, "claude-cowork", meta_for(p, meta), is_sub))

    # Claude Code CLI transcripts (plus subagent sidechains)
    cc_dir = claude_code_dir()
    if cc_dir.exists():
        for root, dirs, files in os.walk(cc_dir):
            is_sub = "subagents" in Path(root).parts
            if is_sub and not include_subagents:
                continue
            for f in files:
                if f.endswith(".jsonl"):
                    out.append((Path(root) / f, "claude-code", None, is_sub))

    seen = set()
    deduped = []
    for p, kind, md, is_sub in out:
        if str(p) in seen:
            continue
        seen.add(str(p))
        deduped.append((p, kind, md, is_sub))
    return sorted(deduped, key=lambda x: str(x[0]))


def parse_file(path: Path) -> dict:
    """Parse a Claude transcript JSONL into session/messages/tool_calls."""
    session_id = None
    cwd = None
    model_id = None
    agent_id = None
    entries = []
    summaries = []
    with open(path, "r", errors="ignore") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            if d.get("type") == "summary" and isinstance(d.get("summary"), str):
                summaries.append(d["summary"])
                continue
            if d.get("type") == "custom-title" and isinstance(d.get("customTitle"), str):
                summaries.append(d["customTitle"])
                continue
            if d.get("type") == "session":
                continue
            entries.append(d)

    if entries:
        session_id = entries[0].get("sessionId")
        cwd = entries[0].get("cwd")
    session_id = session_id or path.stem

    messages = []
    tool_calls = []
    tc_by_id: dict[str, dict] = {}
    seq = 0
    turn_index = 0
    started_at = None
    updated_at = None
    total_tokens = 0
    model_seen = None

    for d in entries:
        typ = d.get("type")
        ts = norm_ts(d.get("timestamp"))
        if started_at is None:
            started_at = ts
        updated_at = ts
        if d.get("cwd") and not cwd:
            cwd = d["cwd"]
        if d.get("agentId") and not agent_id:
            agent_id = d["agentId"]

        if typ not in ("user", "assistant"):
            continue

        msg = d.get("message")
        if not isinstance(msg, dict):
            continue
        role = msg.get("role") or typ
        entry_id = d.get("uuid") or f"line-{seq}"
        parent_id = d.get("parentUuid")

        content = msg.get("content")
        raw_text = block_text(content) if role == "user" else block_text(content)
        thinking = block_thinking(content) if role == "assistant" else None

        if isinstance(content, list):
            # assistant tool_use blocks
            if role == "assistant":
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name"):
                        call_id = b.get("id") or f"{entry_id}:{len(tool_calls)}"
                        args = b.get("input") if isinstance(b.get("input"), dict) else {}
                        try:
                            args_json = json.dumps(args)
                        except Exception:
                            args_json = "{}"
                        if len(args_json) > MAX_ARGS_JSON_CHARS:
                            args_json = args_json[:MAX_ARGS_JSON_CHARS] + "..."
                        tc = {
                            "session_id": session_id,
                            "assistant_entry_id": entry_id,
                            "result_entry_id": None,
                            "turn_index": turn_index,
                            "tool_call_id": call_id,
                            "tool_name": b["name"],
                            "args_json": args_json,
                            "target_path": extract_target_path(args),
                            "command": extract_command(args),
                            "result_text": None,
                            "result_chars": 0,
                            "result_truncated": 0,
                            "is_error": 0,
                            "duration_ms": None,
                            "timestamp": ts,
                        }
                        tool_calls.append(tc)
                        tc_by_id[call_id] = tc
            # user tool_result blocks
            if role == "user":
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        call_id = b.get("tool_use_id")
                        tc = tc_by_id.get(call_id) if call_id else None
                        if tc is not None:
                            rc = b.get("content")
                            if isinstance(rc, list):
                                rparts = []
                                for rb in rc:
                                    if isinstance(rb, dict):
                                        if isinstance(rb.get("text"), str):
                                            rparts.append(rb["text"])
                                        elif rb.get("type") == "image":
                                            rparts.append("[image]")
                                rtext = "\n".join(rparts)
                            elif isinstance(rc, str):
                                rtext = rc
                            else:
                                rtext = ""
                            cut, was_trunc = truncate(rtext, MAX_TOOL_RESULT_CHARS)
                            tc["result_text"] = cut
                            tc["result_chars"] = len(rtext)
                            tc["result_truncated"] = 1 if was_trunc else 0
                            tc["is_error"] = 1 if b.get("is_error") else 0
                            tc["result_entry_id"] = entry_id

        # Determine whether this is a real user turn (text without being purely tool results)
        is_user_text = role == "user" and bool(raw_text.strip())
        if is_user_text:
            turn_index += 1

        # Skip tool-result-only user messages as standalone messages (kept in tool_calls)
        if role == "user" and not is_user_text:
            continue
        # Skip Claude Code slash-command / local-command wrapper messages
        if role == "user":
            stripped = raw_text.strip()
            if stripped.startswith("<command-name>") or stripped.startswith("<local-command"):
                continue

        stored_text = raw_text
        if len(stored_text) > MAX_TEXT_CHARS:
            stored_text = stored_text[:MAX_TEXT_CHARS]

        # Usage
        u = msg.get("usage") or {}
        in_tok = int(u.get("input_tokens") or 0)
        out_tok = int(u.get("output_tokens") or 0)
        cr_tok = int(u.get("cache_read_input_tokens") or 0)
        cw_tok = int(u.get("cache_creation_input_tokens") or 0)
        tot_tok = in_tok + out_tok + cr_tok + cw_tok
        total_tokens += tot_tok

        m = msg.get("model")
        if isinstance(m, str) and m:
            model_seen = m
            model_id = m

        messages.append(
            {
                "session_id": session_id,
                "entry_id": entry_id,
                "parent_id": parent_id,
                "seq": seq,
                "turn_index": turn_index,
                "entry_type": "message",
                "role": role,
                "custom_type": None,
                "model": m if isinstance(m, str) else None,
                "stop_reason": msg.get("stop_reason") if isinstance(msg.get("stop_reason"), str) else None,
                "is_boilerplate": 0,
                "text_content": stored_text,
                "fts_body": stored_text,
                "thinking_text": thinking,
                "tool_call_id": None,
                "tool_name": None,
                "is_error": 0,
                "input_tokens": in_tok,
                "output_tokens": out_tok,
                "cache_read_tokens": cr_tok,
                "cache_write_tokens": cw_tok,
                "total_tokens": tot_tok,
                "cost_total": 0.0,
                "timestamp": ts,
            }
        )
        seq += 1

    # Infer first user text for name fallback
    first_user = next((m["text_content"] for m in messages if m["role"] == "user"), "")
    return {
        "session_id": session_id,
        "agent_id": agent_id,
        "cwd": cwd,
        "model_id": model_id,
        "messages": messages,
        "tool_calls": tool_calls,
        "started_at": started_at or datetime.now(tz=timezone.utc).isoformat(),
        "updated_at": updated_at or started_at or datetime.now(tz=timezone.utc).isoformat(),
        "turn_count": turn_index,
        "message_count": len(messages),
        "tool_call_count": len(tool_calls),
        "total_tokens": total_tokens,
        "summary": summaries[0] if summaries else None,
        "first_user": first_user,
    }


def derive_project(kind: str, cwd: str | None, meta: dict | None) -> str:
    folders = (meta or {}).get("userSelectedFolders") or []
    if folders:
        return "claude-cowork/" + os.path.basename(folders[0].rstrip("/"))
    if cwd:
        home = str(Path.home())
        rel = None
        if cwd.startswith(home):
            rel = cwd[len(home):].lstrip("/")
        elif cwd.startswith("/Users/"):
            rel = cwd.split("/Users/", 1)[1]
        if rel is not None:
            parts = rel.split("/", 1)
            tail = parts[1] if len(parts) > 1 else parts[0]
            return ("claude-code/" if kind == "claude-code" else kind + "/") + (tail or "home")
        return kind + "/" + cwd.strip("/").replace("/", "-")
    return kind


# Mirrors ensureSchema() in db.ts (SCHEMA_VERSION = 2). Kept in sync by hand;
# all DDL is IF NOT EXISTS so running it against an existing DB is a no-op.
SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS ingest_files (
  file_path TEXT PRIMARY KEY,
  session_id TEXT,
  mtime_ms REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  entry_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  session_file TEXT,
  cwd TEXT,
  project TEXT,
  actor TEXT NOT NULL DEFAULT 'human',
  name TEXT,
  model_provider TEXT,
  model_id TEXT,
  thinking_level TEXT,
  parent_session TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  turn_count INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_cost REAL NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions(actor, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  parent_id TEXT,
  seq INTEGER NOT NULL,
  turn_index INTEGER NOT NULL DEFAULT 0,
  entry_type TEXT NOT NULL,
  role TEXT NOT NULL,
  custom_type TEXT,
  model TEXT,
  stop_reason TEXT,
  is_boilerplate INTEGER NOT NULL DEFAULT 0,
  text_content TEXT NOT NULL,
  fts_body TEXT NOT NULL,
  thinking_text TEXT,
  tool_call_id TEXT,
  tool_name TEXT,
  is_error INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_total REAL NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL,
  UNIQUE(session_id, entry_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_index, seq);
CREATE INDEX IF NOT EXISTS idx_messages_role_ts ON messages(role, timestamp DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  fts_body,
  role UNINDEXED,
  custom_type UNINDEXED,
  content='messages',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, fts_body, role, custom_type)
  VALUES (new.id, new.fts_body, new.role, new.custom_type);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, fts_body, role, custom_type)
  VALUES ('delete', old.id, old.fts_body, old.role, old.custom_type);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, fts_body, role, custom_type)
  VALUES ('delete', old.id, old.fts_body, old.role, old.custom_type);
  INSERT INTO messages_fts(rowid, fts_body, role, custom_type)
  VALUES (new.id, new.fts_body, new.role, new.custom_type);
END;

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  assistant_entry_id TEXT NOT NULL,
  result_entry_id TEXT,
  turn_index INTEGER NOT NULL DEFAULT 0,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  target_path TEXT,
  command TEXT,
  result_text TEXT,
  result_chars INTEGER NOT NULL DEFAULT 0,
  result_truncated INTEGER NOT NULL DEFAULT 0,
  is_error INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  timestamp TEXT NOT NULL,
  UNIQUE(session_id, tool_call_id)
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_session_turn ON tool_calls(session_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_tool_calls_name_ts ON tool_calls(tool_name, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_tool_calls_target_path ON tool_calls(target_path) WHERE target_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tool_calls_error ON tool_calls(is_error, timestamp DESC) WHERE is_error = 1;

CREATE VIRTUAL TABLE IF NOT EXISTS tool_calls_fts USING fts5(
  tool_name,
  target_path,
  command,
  args_json,
  result_text,
  content='tool_calls',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS tool_calls_ai AFTER INSERT ON tool_calls BEGIN
  INSERT INTO tool_calls_fts(rowid, tool_name, target_path, command, args_json, result_text)
  VALUES (new.id, new.tool_name, new.target_path, new.command, new.args_json, new.result_text);
END;

CREATE TRIGGER IF NOT EXISTS tool_calls_ad AFTER DELETE ON tool_calls BEGIN
  INSERT INTO tool_calls_fts(tool_calls_fts, rowid, tool_name, target_path, command, args_json, result_text)
  VALUES ('delete', old.id, old.tool_name, old.target_path, old.command, old.args_json, old.result_text);
END;

CREATE TRIGGER IF NOT EXISTS tool_calls_au AFTER UPDATE ON tool_calls BEGIN
  INSERT INTO tool_calls_fts(tool_calls_fts, rowid, tool_name, target_path, command, args_json, result_text)
  VALUES ('delete', old.id, old.tool_name, old.target_path, old.command, old.args_json, old.result_text);
  INSERT INTO tool_calls_fts(rowid, tool_name, target_path, command, args_json, result_text)
  VALUES (new.id, new.tool_name, new.target_path, new.command, new.args_json, new.result_text);
END;

CREATE VIEW IF NOT EXISTS recent_sessions AS
SELECT
  s.id, s.name, s.project, s.actor, s.cwd, s.model_id,
  s.turn_count, s.message_count, s.tool_call_count, s.total_tokens,
  ROUND(s.total_cost, 4) AS total_cost, s.started_at, s.updated_at,
  (SELECT substr(m.text_content, 1, 200) FROM messages m
   WHERE m.session_id = s.id AND m.role = 'user' AND m.is_boilerplate = 0
   ORDER BY m.seq ASC LIMIT 1) AS first_prompt
FROM sessions s
ORDER BY s.updated_at DESC;

CREATE TABLE IF NOT EXISTS turn_embeddings (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_index INTEGER NOT NULL,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  text_hash TEXT NOT NULL,
  preview TEXT NOT NULL,
  embedding BLOB NOT NULL,
  timestamp TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, turn_index)
);

CREATE INDEX IF NOT EXISTS idx_turn_embeddings_ts ON turn_embeddings(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_turn_embeddings_model ON turn_embeddings(model);
"""

SCHEMA_VERSION = 2


def ensure_schema(con: sqlite3.Connection) -> None:
    ver = con.execute("PRAGMA user_version").fetchone()[0]
    if ver >= SCHEMA_VERSION:
        return
    con.executescript(SCHEMA_SQL)
    con.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    con.commit()


def _export_message_text(m: dict) -> tuple[str, str | None]:
    """Return (text, thinking) for one claude.ai export message."""
    text = m.get("text")
    thinking = None
    if not (isinstance(text, str) and text.strip()):
        content = m.get("content")
        parts: list[str] = []
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                bt = b.get("type")
                if bt == "text" and isinstance(b.get("text"), str):
                    parts.append(b["text"])
                elif bt == "thinking" and isinstance(b.get("thinking"), str):
                    thinking = (thinking + "\n" + b["thinking"]).strip() if thinking else b["thinking"]
        text = "\n".join(parts)
    text = text or ""
    extras = []
    for key in ("files", "attachments"):
        for f in (m.get(key) or []):
            if isinstance(f, dict):
                fn = f.get("file_name") or f.get("name")
            else:
                fn = None
            if fn:
                extras.append(str(fn))
    if extras:
        text = text + "\n[attachments: " + ", ".join(extras) + "]"
    return text, thinking


def parse_export_file(path: Path) -> list[dict]:
    """Parse a claude.ai data-export conversations.json into parsed-session dicts.

    Each conversation becomes one session keyed by its uuid, under project
    `claude-chat`. Entries follow the same shape parse_file() returns so the
    same insert path can be used.
    """
    raw = json.loads(path.read_text(errors="ignore"))
    conversations = raw.get("conversations") if isinstance(raw, dict) else raw
    if not isinstance(conversations, list):
        return []
    out: list[dict] = []
    now_iso = datetime.now(tz=timezone.utc).isoformat().replace("+00:00", "Z")
    for conv in conversations:
        if not isinstance(conv, dict):
            continue
        cid = conv.get("uuid") or conv.get("id")
        if not cid:
            continue
        chat = conv.get("chat_messages") or []
        messages = []
        seq = 0
        turn_index = 0
        started_at = None
        updated_at = None
        first_user = ""
        for m in chat:
            if not isinstance(m, dict):
                continue
            sender = m.get("sender") or m.get("role")
            if sender in ("human", "user"):
                role = "user"
            elif sender in ("assistant", "ai"):
                role = "assistant"
            else:
                continue
            text, thinking = _export_message_text(m)
            if not text.strip():
                continue
            ts = norm_ts(m.get("created_at") or m.get("updated_at"))
            if started_at is None:
                started_at = ts
            updated_at = ts
            if role == "user":
                turn_index += 1
                if not first_user:
                    first_user = text
            entry_id = m.get("uuid") or m.get("id") or f"msg-{seq}"
            stored = text if len(text) <= MAX_TEXT_CHARS else text[:MAX_TEXT_CHARS]
            messages.append({
                "session_id": cid,
                "entry_id": entry_id,
                "parent_id": None,
                "seq": seq,
                "turn_index": turn_index,
                "entry_type": "message",
                "role": role,
                "custom_type": None,
                "model": m.get("model") if isinstance(m.get("model"), str) else None,
                "stop_reason": None,
                "is_boilerplate": 0,
                "text_content": stored,
                "fts_body": stored,
                "thinking_text": thinking,
                "tool_call_id": None,
                "tool_name": None,
                "is_error": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "cache_write_tokens": 0,
                "total_tokens": 0,
                "cost_total": 0.0,
                "timestamp": ts,
            })
            seq += 1
        proj = conv.get("project") if isinstance(conv.get("project"), dict) else None
        project = "claude-chat" + ("/" + str(proj.get("name")) if proj and proj.get("name") else "")
        out.append({
            "session_id": cid,
            "agent_id": None,
            "cwd": None,
            "model_id": None,
            "messages": messages,
            "tool_calls": [],
            "started_at": conv.get("created_at") or started_at or now_iso,
            "updated_at": conv.get("updated_at") or updated_at or started_at or now_iso,
            "turn_count": turn_index,
            "message_count": len(messages),
            "tool_call_count": 0,
            "total_tokens": 0,
            "summary": conv.get("name") or None,
            "first_user": first_user,
            "project": project,
            "kind": "claude-chat",
        })
    return out


def resolve_db_path(explicit: str | None) -> Path:
    if explicit:
        return Path(os.path.expanduser(explicit))
    if os.environ.get("PI_HISTORY_DB_PATH"):
        return Path(os.path.expanduser(os.environ["PI_HISTORY_DB_PATH"]))
    agent_dir = Path(os.path.expanduser(os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent"))
    for d in (agent_dir, Path(os.path.expanduser("~/.pi/agent"))):
        try:
            cfg = json.loads((d / "settings.json").read_text())
            p = (cfg.get("sqliteHistory") or {}).get("dbPath")
            if isinstance(p, str) and p.strip():
                return Path(os.path.expanduser(p.strip()))
        except Exception:
            pass
    return DB_PATH


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Import Claude Code / Claude Desktop-Cowork / claude.ai conversations into the Pi sqlite-history DB."
    )
    ap.add_argument(
        "--db",
        metavar="PATH",
        help="history.db path (default: $PI_HISTORY_DB_PATH, sqliteHistory.dbPath in Pi settings, else ~/.pi/agent/history/history.db)",
    )
    ap.add_argument(
        "--export",
        action="append",
        metavar="PATH",
        help="claude.ai data-export conversations.json (repeatable; auto-discovers ~/Downloads/conversations.json and ~/.local/share/claude-export/conversations.json)",
    )
    ap.add_argument("--no-subagents", action="store_true", help="skip subagent sidechain transcripts")
    ap.add_argument("--dry-run", action="store_true", help="parse and report without writing to the database")
    ap.add_argument("--verbose", "-v", action="store_true", help="print one line per ingested session")
    args = ap.parse_args(argv)

    db_path = resolve_db_path(args.db)
    if args.dry_run:
        con = sqlite3.connect(":memory:")
        ensure_schema(con)
    else:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(db_path))
        con.execute("PRAGMA journal_mode = WAL")
        con.execute("PRAGMA busy_timeout = 5000")
        ensure_schema(con)
    con.execute("PRAGMA foreign_keys = ON")

    files = discover_files(include_subagents=not args.no_subagents)
    # Parents before subagents, so a subagent's parent_session resolves to a row
    # that is already there rather than racing the filesystem sort order.
    files.sort(key=lambda t: (t[3], str(t[0])))
    now = datetime.now(tz=timezone.utc).isoformat().replace("+00:00", "Z")
    scanned = ingested = skipped = errors = 0
    msg_inserted = tc_inserted = 0
    by_kind: dict[str, int] = {}

    def ingest_one(parsed: dict, *, kind: str, file_key: str, mtime_ms: float, size_bytes: float,
                   meta: dict | None = None, is_sub: bool = False, path: Path | None = None) -> str:
        """Insert one parsed session. Returns 'ingested' | 'skipped' | 'empty'."""
        nonlocal msg_inserted, tc_inserted
        sid = parsed["session_id"]
        parent_session = None
        name = None
        project: str
        cwd = parsed["cwd"]

        if parsed.get("kind") == "claude-chat":
            project = parsed.get("project") or "claude-chat"
            name = parsed.get("summary")
            if not name and parsed["first_user"]:
                name = parsed["first_user"][:80]
        elif is_sub:
            agent_id = parsed.get("agent_id") or (path.stem[6:] if path and path.stem.startswith("agent-") else None) or (path.stem if path else "unknown")
            parent_session = sid
            sid = f"{parent_session}:agent:{agent_id}"
            if not con.execute("SELECT 1 FROM sessions WHERE id = ?", (parent_session,)).fetchone():
                parent_session = None
            project = derive_project(kind, parsed["cwd"], meta)
            head = (parsed["first_user"] or agent_id).strip().splitlines()[0][:70]
            name = f"subagent: {head}"
        else:
            # If metadata ties this transcript to a different cliSessionId (fork /
            # scheduled-task continuation of an earlier session that reused the
            # same sessionId in entries), store it under its own id so both
            # continuations remain searchable.
            if meta and meta.get("cliSessionId") and meta["cliSessionId"] != sid:
                sid = meta["cliSessionId"]
            if meta:
                name = meta.get("title") or None
            if not name:
                name = parsed["summary"] or (parsed["first_user"][:80] if parsed["first_user"] else None)
            project = derive_project(kind, parsed["cwd"], meta)
            if meta and meta.get("userSelectedFolders"):
                cwd = meta["userSelectedFolders"][0]

        if not parsed["messages"]:
            return "empty"

        # Avoid duplicate sessions when the same sessionId appears in two transcript
        # files (e.g. scheduled-task forks). Keep the one with more messages.
        existing = con.execute(
            "SELECT session_file, message_count FROM sessions WHERE id = ?", (sid,)
        ).fetchone()
        if existing and existing[0] and str(existing[0]) != str(file_key):
            if int(existing[1] or 0) >= parsed["message_count"]:
                con.execute(
                    "INSERT OR REPLACE INTO ingest_files (file_path, session_id, mtime_ms, size_bytes, entry_count, updated_at) VALUES (?,?,?,?,?,?)",
                    (str(file_key), sid, mtime_ms, size_bytes, len(parsed["messages"]), now),
                )
                con.commit()
                return "skipped"
            # New transcript is more complete: replace the existing session
            with con:
                con.execute("DELETE FROM sessions WHERE id = ?", (sid,))

        with con:
            con.execute(
                """
                INSERT INTO sessions (
                  id, session_file, cwd, project, actor, name,
                  model_provider, model_id, thinking_level, parent_session,
                  started_at, updated_at, turn_count, message_count,
                  tool_call_count, total_tokens, total_cost
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  session_file = excluded.session_file,
                  cwd = excluded.cwd,
                  project = excluded.project,
                  actor = excluded.actor,
                  name = COALESCE(excluded.name, sessions.name),
                  model_id = COALESCE(excluded.model_id, sessions.model_id),
                  parent_session = COALESCE(excluded.parent_session, sessions.parent_session),
                  updated_at = MAX(sessions.updated_at, excluded.updated_at),
                  turn_count = excluded.turn_count,
                  message_count = excluded.message_count,
                  tool_call_count = excluded.tool_call_count,
                  total_tokens = excluded.total_tokens
                """,
                (
                    sid,
                    str(file_key),
                    cwd,
                    project,
                    "human",
                    name,
                    "anthropic" if kind.startswith("claude") else None,
                    parsed["model_id"],
                    None,
                    parent_session,
                    parsed["started_at"],
                    parsed["updated_at"],
                    parsed["turn_count"],
                    parsed["message_count"],
                    parsed["tool_call_count"],
                    parsed["total_tokens"],
                    0.0,
                ),
            )

            for m in parsed["messages"]:
                cur = con.execute(
                    """
                    INSERT INTO messages (
                      session_id, entry_id, parent_id, seq, turn_index, entry_type,
                      role, custom_type, model, stop_reason, is_boilerplate,
                      text_content, fts_body, thinking_text, tool_call_id, tool_name,
                      is_error, input_tokens, output_tokens, cache_read_tokens,
                      cache_write_tokens, total_tokens, cost_total, timestamp
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, entry_id) DO NOTHING
                    """,
                    (
                        sid,
                        m["entry_id"],
                        m["parent_id"],
                        m["seq"],
                        m["turn_index"],
                        m["entry_type"],
                        m["role"],
                        m["custom_type"],
                        m["model"],
                        m["stop_reason"],
                        m["is_boilerplate"],
                        m["text_content"],
                        m["fts_body"],
                        m["thinking_text"],
                        m["tool_call_id"],
                        m["tool_name"],
                        m["is_error"],
                        m["input_tokens"],
                        m["output_tokens"],
                        m["cache_read_tokens"],
                        m["cache_write_tokens"],
                        m["total_tokens"],
                        m["cost_total"],
                        m["timestamp"],
                    ),
                )
                msg_inserted += cur.rowcount

            for tc in parsed["tool_calls"]:
                cur = con.execute(
                    """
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
                      is_error = MAX(tool_calls.is_error, excluded.is_error)
                    """,
                    (
                        sid,
                        tc["assistant_entry_id"],
                        tc["result_entry_id"],
                        tc["turn_index"],
                        tc["tool_call_id"],
                        tc["tool_name"],
                        tc["args_json"],
                        tc["target_path"],
                        tc["command"],
                        tc["result_text"],
                        tc["result_chars"],
                        tc["result_truncated"],
                        tc["is_error"],
                        tc["duration_ms"],
                        tc["timestamp"],
                    ),
                )
                tc_inserted += cur.rowcount

            con.execute(
                """
                INSERT INTO ingest_files (file_path, session_id, mtime_ms, size_bytes, entry_count, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(file_path) DO UPDATE SET
                  session_id = excluded.session_id,
                  mtime_ms = excluded.mtime_ms,
                  size_bytes = excluded.size_bytes,
                  entry_count = excluded.entry_count,
                  updated_at = excluded.updated_at
                """,
                (str(file_key), sid, mtime_ms, size_bytes, len(parsed["messages"]), now),
            )

        if args.verbose:
            print(f"  [{kind}] {sid[:8]} {len(parsed['messages']):4d} msgs  {project}  {name or ''}")
        return "ingested"

    for path, kind, meta, is_sub in files:
        scanned += 1
        try:
            st = path.stat()
        except Exception:
            continue
        mtime_ms = st.st_mtime * 1000.0
        size_bytes = st.st_size
        file_key = str(path)
        row = con.execute(
            "SELECT mtime_ms, size_bytes FROM ingest_files WHERE file_path = ?", (file_key,)
        ).fetchone()
        if row and abs(row[0] - mtime_ms) < 1 and row[1] == size_bytes:
            skipped += 1
            continue

        try:
            parsed = parse_file(path)
        except Exception as e:
            errors += 1
            print(f"ERR parsing {path}: {e}", file=sys.stderr)
            continue

        result = ingest_one(
            parsed,
            kind=kind,
            file_key=file_key,
            mtime_ms=mtime_ms,
            size_bytes=size_bytes,
            meta=meta,
            is_sub=is_sub,
            path=path,
        )
        if result == "ingested":
            ingested += 1
            by_kind[kind] = by_kind.get(kind, 0) + 1
        else:
            skipped += 1

    # claude.ai data exports (conversations.json)
    if args.export:
        export_paths = [Path(os.path.expanduser(p)) for p in args.export]
    elif os.environ.get("CLAUDE_EXPORT_PATH"):
        export_paths = [Path(os.path.expanduser(os.environ["CLAUDE_EXPORT_PATH"]))]
    else:
        export_paths = [p for p in EXPORT_CANDIDATES if p.exists()]

    for ep in export_paths:
        if not ep.exists():
            print(f"export not found: {ep}", file=sys.stderr)
            errors += 1
            continue
        try:
            st = ep.stat()
            mtime_ms = st.st_mtime * 1000.0
            size_bytes = st.st_size
            sessions = parse_export_file(ep)
        except Exception as e:
            errors += 1
            print(f"ERR parsing export {ep}: {e}", file=sys.stderr)
            continue
        if args.verbose:
            print(f"export {ep}: {len(sessions)} conversations")
        for parsed in sessions:
            scanned += 1
            file_key = f"{ep}#{parsed['session_id']}"
            row = con.execute(
                "SELECT mtime_ms, size_bytes FROM ingest_files WHERE file_path = ?", (file_key,)
            ).fetchone()
            if row and abs(row[0] - mtime_ms) < 1 and row[1] == size_bytes:
                skipped += 1
                continue
            res = ingest_one(
                parsed,
                kind="claude-chat",
                file_key=file_key,
                mtime_ms=mtime_ms,
                size_bytes=size_bytes,
            )
            if res == "ingested":
                ingested += 1
                by_kind["claude-chat"] = by_kind.get("claude-chat", 0) + 1
            else:
                skipped += 1

    con.commit()
    con.close()
    target = "(dry run — nothing written)" if args.dry_run else str(db_path)
    print(
        f"scanned={scanned} ingested={ingested} skipped={skipped} errors={errors} "
        f"messages_inserted={msg_inserted} tool_calls_inserted={tc_inserted}"
    )
    if by_kind:
        print("ingested by source: " + ", ".join(f"{k}={v}" for k, v in sorted(by_kind.items())))
    print(f"database: {target}")
    if not args.dry_run and ingested:
        print("next: run /history-embed in Pi to embed the new turns, and /reload if Pi is already open.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
