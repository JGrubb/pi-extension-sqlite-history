import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "./db.ts";

export const MAX_EMBED_DOC_CHARS = 5500;

export type EmbedProviderName = "ollama" | "openai" | "command" | "none" | (string & {});

export interface EmbedConfig {
  enabled: boolean;
  provider: EmbedProviderName;
  model: string;
  baseUrl: string;
  apiKey?: string;
  dimensions?: number;
  command?: string | string[];
}

export interface EmbedProvider {
  id: string;
  embed(
    texts: string[],
    opts: {
      kind: "document" | "query";
      config: EmbedConfig;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<number[][]>;
}

const customProviders = new Map<string, EmbedProvider>();

export function registerEmbedProvider(name: string, provider: EmbedProvider): void {
  customProviders.set(name, provider);
}

function resolveEnvRef(val?: string): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("$") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed.slice(1))) {
    return process.env[trimmed.slice(1)] || undefined;
  }
  return trimmed;
}

export function resolveEmbedConfig(): EmbedConfig {
  let cfg: Record<string, any> = {};
  const agentDir =
    process.env.PI_CODING_AGENT_DIR ??
    process.env.PRIME_CODING_AGENT_DIR ??
    join(homedir(), ".pi", "agent");
  for (const dir of [agentDir, join(homedir(), ".pi", "agent")]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
      if (raw?.sqliteHistory && typeof raw.sqliteHistory === "object") {
        cfg = raw.sqliteHistory;
        break;
      }
    } catch {
      // ignore missing settings
    }
  }

  const rawProvider = String(
    process.env.PI_HISTORY_EMBED_PROVIDER ?? cfg.embedProvider ?? "ollama",
  ).trim();
  const enabled =
    process.env.PI_HISTORY_EMBED !== "0" &&
    cfg.embedEnabled !== false &&
    rawProvider !== "none";

  const provider: EmbedProviderName = enabled ? rawProvider : "none";

  const defaultModel =
    provider === "openai"
      ? "text-embedding-3-small"
      : provider === "ollama"
        ? "nomic-embed-text"
        : "custom";

  const defaultBaseUrl =
    provider === "openai"
      ? "https://api.openai.com/v1"
      : "http://127.0.0.1:11434";

  const rawBaseUrl =
    process.env.PI_HISTORY_EMBED_BASE_URL ??
    (provider === "ollama" ? process.env.PI_HISTORY_OLLAMA_URL : undefined) ??
    cfg.embedBaseUrl ??
    (provider === "ollama" ? cfg.ollamaUrl : undefined) ??
    defaultBaseUrl;

  const rawDims = process.env.PI_HISTORY_EMBED_DIMS ?? cfg.embedDims;
  const parsedDims = rawDims != null ? Number(rawDims) : undefined;

  return {
    enabled,
    provider,
    model: String(process.env.PI_HISTORY_EMBED_MODEL ?? cfg.embedModel ?? defaultModel),
    baseUrl: String(rawBaseUrl).replace(/\/$/, ""),
    apiKey: resolveEnvRef(process.env.PI_HISTORY_EMBED_API_KEY ?? cfg.embedApiKey),
    dimensions: Number.isFinite(parsedDims) && (parsedDims as number) > 0 ? parsedDims : undefined,
    command: process.env.PI_HISTORY_EMBED_COMMAND ?? cfg.embedCommand,
  };
}

export function modelStorageKey(cfg: EmbedConfig): string {
  // Keep bare model name for ollama so existing local DBs stay compatible; namespace other providers.
  return cfg.provider === "ollama" ? cfg.model : `${cfg.provider}:${cfg.model}`;
}

export function formatForModel(text: string, model: string, kind: "document" | "query"): string {
  if (model.startsWith("nomic-embed")) {
    return `${kind === "query" ? "search_query" : "search_document"}: ${text}`;
  }
  return text;
}

export function l2Normalize(vec: number[]): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / norm;
  }
  return out;
}

export function blobToFloat32(buf: Uint8Array, dims: number): Float32Array {
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, dims);
  }
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

const ollamaProvider: EmbedProvider = {
  id: "ollama",
  async embed(texts, { kind, config, timeoutMs, signal }) {
    const inputs = texts.map((t) => formatForModel(t, config.model, kind));
    const timeoutSignal = AbortSignal.timeout(timeoutMs ?? 15_000);
    const mergedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const res = await fetch(`${config.baseUrl}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        input: inputs,
        truncate: true,
        options: config.model.startsWith("nomic-embed") ? { num_ctx: 8192 } : undefined,
      }),
      signal: mergedSignal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`Ollama /api/embed -> ${res.status} ${detail}`);
    }
    const payload = (await res.json()) as { embeddings?: number[][] };
    if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== texts.length) {
      throw new Error("Unexpected Ollama /api/embed response shape");
    }
    return payload.embeddings;
  },
};

const openAiCompatibleProvider: EmbedProvider = {
  id: "openai",
  async embed(texts, { config, timeoutMs, signal }) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs ?? 20_000);
    const mergedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.apiKey) {
      headers.authorization = `Bearer ${config.apiKey}`;
    }
    const endpoint = config.baseUrl.endsWith("/embeddings")
      ? config.baseUrl
      : `${config.baseUrl}/embeddings`;

    const body: Record<string, unknown> = {
      model: config.model,
      input: texts,
    };
    if (config.dimensions) {
      body.dimensions = config.dimensions;
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: mergedSignal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`OpenAI-compatible ${endpoint} -> ${res.status} ${detail}`);
    }
    const payload = (await res.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>;
    };
    if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
      throw new Error("Unexpected OpenAI-compatible embeddings response shape");
    }
    const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((d) => d.embedding ?? []);
  },
};

const commandProvider: EmbedProvider = {
  id: "command",
  async embed(texts, { kind, config, timeoutMs, signal }) {
    if (!config.command || (Array.isArray(config.command) && config.command.length === 0)) {
      throw new Error("embedProvider='command' requires embedCommand / PI_HISTORY_EMBED_COMMAND");
    }
    const timeout = timeoutMs ?? 30_000;
    const inputJson = JSON.stringify({ kind, model: config.model, texts });

    return new Promise<number[][]>((resolve, reject) => {
      const child = Array.isArray(config.command)
        ? spawn(config.command[0], config.command.slice(1), {
            stdio: ["pipe", "pipe", "pipe"],
            signal,
          })
        : spawn(config.command as string, {
            shell: true,
            stdio: ["pipe", "pipe", "pipe"],
            signal,
          });

      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Embed command timed out after ${timeout}ms`));
      }, timeout);

      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`Embed command exited ${code}: ${stderr.slice(0, 300)}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as number[][] | { embeddings?: number[][] };
          const vectors = Array.isArray(parsed) ? parsed : parsed.embeddings;
          if (!Array.isArray(vectors) || vectors.length !== texts.length) {
            reject(new Error("Embed command stdout must be JSON { embeddings: number[][] } or number[][]"));
            return;
          }
          resolve(vectors);
        } catch (err) {
          reject(new Error(`Invalid JSON from embed command: ${err instanceof Error ? err.message : String(err)}`));
        }
      });

      child.stdin.write(inputJson);
      child.stdin.end();
    });
  },
};

export function resolveEmbedProvider(name: EmbedProviderName): EmbedProvider {
  const custom = customProviders.get(name);
  if (custom) return custom;
  if (name === "ollama") return ollamaProvider;
  if (name === "openai") return openAiCompatibleProvider;
  if (name === "command") return commandProvider;
  throw new Error(`Unknown embed provider "${name}". Supported: ollama, openai, command, none, or registerEmbedProvider().`);
}

export async function embedTexts(
  texts: string[],
  opts: { kind: "document" | "query"; config?: EmbedConfig; timeoutMs?: number; signal?: AbortSignal },
): Promise<Float32Array[]> {
  const cfg = opts.config ?? resolveEmbedConfig();
  if (!cfg.enabled || cfg.provider === "none") {
    throw new Error("Embeddings disabled");
  }
  const provider = resolveEmbedProvider(cfg.provider);
  const raw = await provider.embed(texts, {
    kind: opts.kind,
    config: cfg,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  return raw.map(l2Normalize);
}

export interface PendingTurnDoc {
  sessionId: string;
  turnIndex: number;
  text: string;
  preview: string;
  textHash: string;
  timestamp: string;
}

function sha1Short(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

export function collectPendingTurnDocs(
  db: DatabaseSync,
  opts: {
    modelKey: string;
    sessionId?: string;
    includeBots?: boolean;
    limit?: number;
  },
): PendingTurnDoc[] {
  const where: string[] = [
    "m.fts_body != ''",
    "m.role IN ('user', 'assistant', 'compaction', 'branch_summary', 'bashExecution')",
  ];
  const bind: Array<string | number> = [];

  if (opts.sessionId) {
    where.push("m.session_id = ?");
    bind.push(opts.sessionId);
  }
  if (opts.includeBots === false) {
    where.push("s.actor = 'human'");
  }

  const rows = db
    .prepare(`
      SELECT
        m.session_id,
        m.turn_index,
        m.role,
        m.fts_body,
        m.timestamp,
        s.project,
        s.name AS session_name,
        s.actor,
        te.text_hash AS existing_hash,
        te.model AS existing_model
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      LEFT JOIN turn_embeddings te
        ON te.session_id = m.session_id AND te.turn_index = m.turn_index
      WHERE ${where.join(" AND ")}
      ORDER BY s.updated_at DESC, m.turn_index ASC, m.seq ASC
    `)
    .all(...bind) as Array<Record<string, any>>;

  const turns = new Map<
    string,
    {
      sessionId: string;
      turnIndex: number;
      project: string | null;
      sessionName: string | null;
      timestamp: string;
      existingHash: string | null;
      existingModel: string | null;
      userParts: string[];
      assistantParts: string[];
      otherParts: string[];
    }
  >();

  for (const r of rows) {
    const key = `${r.session_id}:${r.turn_index}`;
    let g = turns.get(key);
    if (!g) {
      g = {
        sessionId: String(r.session_id),
        turnIndex: Number(r.turn_index),
        project: r.project ?? null,
        sessionName: r.session_name ?? null,
        timestamp: String(r.timestamp),
        existingHash: r.existing_hash ?? null,
        existingModel: r.existing_model ?? null,
        userParts: [],
        assistantParts: [],
        otherParts: [],
      };
      turns.set(key, g);
    }
    if (String(r.timestamp) > g.timestamp) g.timestamp = String(r.timestamp);
    const body = String(r.fts_body ?? "").trim();
    if (!body) continue;
    if (r.role === "user") g.userParts.push(body);
    else if (r.role === "assistant") g.assistantParts.push(body);
    else g.otherParts.push(body);
  }

  const tcWhere: string[] = [];
  const tcBind: Array<string> = [];
  if (opts.sessionId) {
    tcWhere.push("session_id = ?");
    tcBind.push(opts.sessionId);
  }
  const tcRows = db
    .prepare(
      `SELECT session_id, turn_index, tool_name, target_path, command, is_error
       FROM tool_calls
       ${tcWhere.length ? "WHERE " + tcWhere.join(" AND ") : ""}
       ORDER BY id ASC`,
    )
    .all(...tcBind) as Array<Record<string, any>>;

  const toolsByTurn = new Map<string, string[]>();
  for (const tc of tcRows) {
    const key = `${tc.session_id}:${tc.turn_index}`;
    let arr = toolsByTurn.get(key);
    if (!arr) {
      arr = [];
      toolsByTurn.set(key, arr);
    }
    if (arr.length >= 12) continue;
    const detail = tc.target_path
      ? String(tc.target_path)
      : tc.command
        ? String(tc.command).slice(0, 80).replace(/\s+/g, " ")
        : "";
    arr.push(`${tc.tool_name}${detail ? `(${detail})` : ""}${tc.is_error ? "[ERR]" : ""}`);
  }

  const pending: PendingTurnDoc[] = [];
  const limit = opts.limit ?? Number.MAX_SAFE_INTEGER;

  for (const [key, g] of turns.entries()) {
    const userText = g.userParts.join("\n").trim();
    const asstText = g.assistantParts.join("\n").trim();
    const otherText = g.otherParts.join("\n").trim();
    const tools = toolsByTurn.get(key) ?? [];

    const chunks: string[] = [];
    if (g.project || g.sessionName) {
      chunks.push(`[project: ${g.project ?? "?"}${g.sessionName ? ` | session: ${g.sessionName}` : ""}]`);
    }
    if (userText) chunks.push(`User: ${userText.slice(0, 2000)}`);
    if (asstText) chunks.push(`Assistant: ${asstText.slice(0, 2500)}`);
    if (otherText && !userText && !asstText) chunks.push(otherText.slice(0, 2500));
    if (tools.length) chunks.push(`Tools: ${tools.join(", ").slice(0, 700)}`);

    const full = chunks.join("\n").trim().slice(0, MAX_EMBED_DOC_CHARS);
    if (!full) continue;

    const hash = sha1Short(full);
    if (g.existingHash === hash && g.existingModel === opts.modelKey) {
      continue;
    }

    const previewSrc =
      userText && userText.length < 60 && asstText
        ? `${userText} — ${asstText}`
        : userText || asstText || otherText || full;
    const preview = previewSrc.replace(/\s+/g, " ").trim().slice(0, 220);

    pending.push({
      sessionId: g.sessionId,
      turnIndex: g.turnIndex,
      text: full,
      preview,
      textHash: hash,
      timestamp: g.timestamp,
    });

    if (pending.length >= limit) break;
  }

  return pending;
}

export interface EmbedSummary {
  model: string;
  provider: string;
  candidates: number;
  embedded: number;
  errors: number;
  elapsedMs: number;
}

export async function embedPendingTurns(
  db: DatabaseSync,
  opts: {
    sessionId?: string;
    includeBots?: boolean;
    limit?: number;
    batchSize?: number;
    config?: EmbedConfig;
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<EmbedSummary> {
  const started = Date.now();
  const cfg = opts.config ?? resolveEmbedConfig();
  const modelKey = modelStorageKey(cfg);
  if (!cfg.enabled || cfg.provider === "none") {
    return { provider: cfg.provider, model: modelKey, candidates: 0, embedded: 0, errors: 0, elapsedMs: 0 };
  }

  const pending = collectPendingTurnDocs(db, {
    modelKey,
    sessionId: opts.sessionId,
    includeBots: opts.includeBots,
    limit: opts.limit,
  });

  if (!pending.length) {
    return {
      provider: cfg.provider,
      model: modelKey,
      candidates: 0,
      embedded: 0,
      errors: 0,
      elapsedMs: Date.now() - started,
    };
  }

  const batchSize = opts.batchSize ?? 32;
  const upsert = db.prepare(`
    INSERT INTO turn_embeddings (
      session_id, turn_index, model, dims, text_hash, preview, embedding, timestamp, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, turn_index) DO UPDATE SET
      model = excluded.model,
      dims = excluded.dims,
      text_hash = excluded.text_hash,
      preview = excluded.preview,
      embedding = excluded.embedding,
      timestamp = excluded.timestamp,
      updated_at = excluded.updated_at
  `);

  let embedded = 0;
  let errors = 0;

  for (let i = 0; i < pending.length; i += batchSize) {
    if (opts.signal?.aborted) break;
    const batch = pending.slice(i, i + batchSize);
    let vectors: Float32Array[];
    try {
      vectors = await embedTexts(
        batch.map((b) => b.text),
        { kind: "document", config: cfg, timeoutMs: 30_000, signal: opts.signal },
      );
    } catch {
      if (opts.signal?.aborted) break;
      vectors = [];
      for (const item of batch) {
        if (opts.signal?.aborted) break;
        try {
          const [v] = await embedTexts([item.text.slice(0, 2000)], {
            kind: "document",
            config: cfg,
            timeoutMs: 15_000,
            signal: opts.signal,
          });
          vectors.push(v);
        } catch {
          errors++;
          vectors.push(new Float32Array(0));
        }
      }
    }

    if (opts.signal?.aborted) break;
    const now = new Date().toISOString();
    withTransaction(db, () => {
      for (let j = 0; j < batch.length; j++) {
        const vec = vectors[j];
        if (!vec || vec.length === 0) continue;
        const item = batch[j];
        const blob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
        upsert.run(
          item.sessionId,
          item.turnIndex,
          modelKey,
          vec.length,
          item.textHash,
          item.preview,
          blob,
          item.timestamp,
          now,
        );
        embedded++;
      }
    });

    opts.onProgress?.(Math.min(i + batch.length, pending.length), pending.length);
  }

  return {
    provider: cfg.provider,
    model: modelKey,
    candidates: pending.length,
    embedded,
    errors,
    elapsedMs: Date.now() - started,
  };
}

export interface SemanticTurnHit {
  session_id: string;
  session_name: string | null;
  project: string | null;
  actor: string;
  timestamp: string;
  turn_index: number;
  similarity: number;
  preview: string;
}

export async function semanticSearchTurns(
  db: DatabaseSync,
  query: string,
  filters: {
    exclude_bots?: boolean;
    project_filter?: string;
    sinceIso?: string | null;
    limit?: number;
    minSimilarity?: number;
    config?: EmbedConfig;
  } = {},
): Promise<SemanticTurnHit[]> {
  const cfg = filters.config ?? resolveEmbedConfig();
  if (!cfg.enabled || cfg.provider === "none") return [];

  const modelKey = modelStorageKey(cfg);
  const [qVec] = await embedTexts([query], { kind: "query", config: cfg, timeoutMs: 3000 });
  const qDims = qVec.length;

  const where: string[] = ["te.dims = ?", "te.model = ?"];
  const bind: Array<string | number> = [qDims, modelKey];

  if (filters.exclude_bots !== false) {
    where.push("s.actor = 'human'");
  }
  if (filters.project_filter) {
    where.push("(s.project LIKE ? OR s.cwd LIKE ?)");
    const pat = `%${filters.project_filter}%`;
    bind.push(pat, pat);
  }
  if (filters.sinceIso) {
    where.push("te.timestamp >= ?");
    bind.push(filters.sinceIso);
  }

  const rows = db
    .prepare(`
      SELECT
        te.session_id,
        s.name AS session_name,
        s.project,
        s.actor,
        te.timestamp,
        te.turn_index,
        te.preview,
        te.embedding
      FROM turn_embeddings te
      JOIN sessions s ON s.id = te.session_id
      WHERE ${where.join(" AND ")}
    `)
    .all(...bind) as Array<Record<string, any>>;

  const minSim = filters.minSimilarity ?? 0.38;
  const scored: SemanticTurnHit[] = [];

  for (const r of rows) {
    const buf = r.embedding as Uint8Array;
    if (!buf || buf.byteLength !== qDims * 4) continue;
    const vec = blobToFloat32(buf, qDims);
    let dot = 0;
    for (let i = 0; i < qDims; i++) {
      dot += qVec[i] * vec[i];
    }
    if (dot >= minSim) {
      scored.push({
        session_id: String(r.session_id),
        session_name: r.session_name ?? null,
        project: r.project ?? null,
        actor: String(r.actor),
        timestamp: String(r.timestamp),
        turn_index: Number(r.turn_index),
        similarity: dot,
        preview: String(r.preview ?? ""),
      });
    }
  }

  scored.sort((a, b) => b.similarity - a.similarity || b.timestamp.localeCompare(a.timestamp));
  return scored.slice(0, filters.limit ?? 30);
}
