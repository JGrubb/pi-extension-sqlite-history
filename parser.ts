import { homedir } from "node:os";
import { basename } from "node:path";

export const MAX_TOOL_RESULT_CHARS = 8_192;
export const MAX_READ_RESULT_CHARS = 512;
export const MAX_ARGS_JSON_CHARS = 16_384;

export interface ParsedSession {
  id: string;
  sessionFile: string | null;
  cwd: string | null;
  project: string | null;
  actor: string;
  name: string | null;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  parentSession: string | null;
  startedAt: string;
  updatedAt: string;
  turnCount: number;
  messageCount: number;
  toolCallCount: number;
  totalTokens: number;
  totalCost: number;
}

export interface ParsedMessage {
  sessionId: string;
  entryId: string;
  parentId: string | null;
  seq: number;
  turnIndex: number;
  entryType: string;
  role: string;
  customType: string | null;
  model: string | null;
  stopReason: string | null;
  isBoilerplate: number;
  textContent: string;
  ftsBody: string;
  thinkingText: string | null;
  toolCallId: string | null;
  toolName: string | null;
  isError: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costTotal: number;
  timestamp: string;
}

export interface ParsedToolCall {
  sessionId: string;
  assistantEntryId: string;
  resultEntryId: string | null;
  turnIndex: number;
  toolCallId: string;
  toolName: string;
  argsJson: string;
  targetPath: string | null;
  command: string | null;
  resultText: string | null;
  resultChars: number;
  resultTruncated: number;
  isError: number;
  durationMs: number | null;
  timestamp: string;
}

export interface ParseResult {
  session: ParsedSession;
  messages: ParsedMessage[];
  toolCalls: ParsedToolCall[];
}

export function deriveActor(cwd: string | null, sessionFile: string | null): string {
  const hay = `${cwd ?? ""} ${sessionFile ?? ""}`;
  const slashBot = hay.match(/\.orca\/bots\/([^/\s]+)/);
  if (slashBot) return slashBot[1];
  const dashBot = hay.match(/\.orca-bots-([a-zA-Z0-9._-]+?)(?:--|$|\/)/);
  if (dashBot) return dashBot[1];
  const extra = process.env.PI_HISTORY_BOT_PATTERNS;
  if (extra) {
    for (const pat of extra.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (hay.includes(pat)) return "bot";
    }
  }
  return "human";
}

export function deriveProject(cwd: string | null, sessionFile: string | null): string | null {
  if (cwd) {
    const home = homedir();
    let p = cwd;
    if (p === home) return "~";
    if (p.startsWith(home + "/work/")) {
      p = p.slice((home + "/work/").length);
    } else if (p.startsWith(home + "/")) {
      p = p.slice((home + "/").length);
    }
    return p || "work";
  }
  if (sessionFile) {
    const parts = sessionFile.split("/");
    const dir = parts.length >= 2 ? parts[parts.length - 2] : "";
    if (dir.startsWith("--") && dir.endsWith("--")) {
      return dir.slice(2, -2);
    }
  }
  return null;
}

const BOILERPLATE_CUSTOM_TYPES = new Set([
  "beads-prime",
  "working_trajectory",
  "memory-context",
  "pi-memory-context",
]);

export function isBoilerplateMessage(role: string, customType: string | null, text: string): boolean {
  if (role === "system") return true;
  if (customType && BOILERPLATE_CUSTOM_TYPES.has(customType)) return true;
  const trimmed = text.trimStart();
  if (trimmed.startsWith("<beads-context>") || trimmed.startsWith("<working_trajectory>")) {
    return true;
  }
  return false;
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image:${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`);
    }
  }
  return parts.join("\n");
}

export function extractThinking(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
      parts.push(block.thinking);
    }
  }
  return parts.length ? parts.join("\n") : null;
}

function truncateText(text: string, maxChars: number): { text: string; totalChars: number; truncated: number } {
  const totalChars = text.length;
  if (totalChars <= maxChars) {
    return { text, totalChars, truncated: 0 };
  }
  return {
    text: text.slice(0, maxChars) + `\n...[truncated ${totalChars - maxChars} chars]`,
    totalChars,
    truncated: 1,
  };
}

function extractTargetPath(args: Record<string, unknown>): string | null {
  for (const key of ["path", "file_path", "filePath", "target_file", "targetFile"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function extractCommand(args: Record<string, unknown>): string | null {
  const val = args.command ?? args.cmd;
  if (typeof val === "string" && val.trim()) return val.trim();
  return null;
}

function isoFromUnknown(ts: unknown, fallback: string): string {
  if (typeof ts === "string" && ts) return ts;
  if (typeof ts === "number" && Number.isFinite(ts)) return new Date(ts).toISOString();
  return fallback;
}

export function sessionIdFromFilename(filePath: string): string {
  const base = basename(filePath, ".jsonl");
  const idx = base.indexOf("_");
  return idx >= 0 ? base.slice(idx + 1) : base;
}

export interface ParseOptions {
  sessionId?: string;
  sessionFile?: string | null;
  cwd?: string | null;
  name?: string | null;
  header?: Record<string, any> | null;
  durationsMs?: Map<string, number>;
}

export function parseEntries(entries: any[], opts: ParseOptions = {}): ParseResult {
  const header = opts.header ?? (entries[0]?.type === "session" ? entries[0] : null);
  const nowIso = new Date().toISOString();

  const sessionId =
    (typeof header?.id === "string" && header.id) ||
    opts.sessionId ||
    (opts.sessionFile ? sessionIdFromFilename(opts.sessionFile) : "unknown");

  const cwd = (typeof header?.cwd === "string" && header.cwd) || opts.cwd || null;
  const sessionFile = opts.sessionFile ?? null;
  const startedAt = isoFromUnknown(header?.timestamp ?? entries[0]?.timestamp, nowIso);
  let updatedAt = startedAt;

  let name: string | null = opts.name ?? null;
  let modelProvider: string | null = null;
  let modelId: string | null = null;
  let thinkingLevel: string | null = null;
  const parentSession = typeof header?.parentSession === "string" ? header.parentSession : null;

  const messages: ParsedMessage[] = [];
  const toolCalls: ParsedToolCall[] = [];
  const toolCallById = new Map<string, ParsedToolCall>();

  let seq = 0;
  let turnIndex = 0;
  let totalTokens = 0;
  let totalCost = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;

    const entryType = typeof entry.type === "string" ? entry.type : "";
    if (entryType === "session") continue;

    const ts = isoFromUnknown(entry.timestamp ?? entry.message?.timestamp, updatedAt);
    if (ts > updatedAt) updatedAt = ts;

    if (entryType === "model_change") {
      if (typeof entry.provider === "string") modelProvider = entry.provider;
      if (typeof entry.modelId === "string") modelId = entry.modelId;
      continue;
    }

    if (entryType === "thinking_level_change") {
      if (typeof entry.thinkingLevel === "string") thinkingLevel = entry.thinkingLevel;
      continue;
    }

    if (entryType === "session_info") {
      if (typeof entry.name === "string") name = entry.name.trim() || null;
      continue;
    }

    if (entryType === "usage") {
      const u = entry.usage;
      if (u && typeof u === "object") {
        totalTokens += Number(u.totalTokens ?? 0) || 0;
        totalCost += Number(u.cost?.total ?? 0) || 0;
      }
      continue;
    }

    const entryId =
      typeof entry.id === "string" && entry.id
        ? entry.id
        : `seq-${seq}`;
    const parentId = typeof entry.parentId === "string" ? entry.parentId : null;

    if (entryType === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, any>;
      const role = typeof msg.role === "string" ? msg.role : "unknown";
      const customType = typeof msg.customType === "string" ? msg.customType : null;

      if (role === "user") {
        turnIndex += 1;
      }

      let rawText = "";
      if (role === "bashExecution") {
        const cmd = typeof msg.command === "string" ? msg.command : "";
        const out = typeof msg.output === "string" ? msg.output : "";
        rawText = cmd ? `$ ${cmd}\n${out}` : out;
      } else {
        rawText = extractText(msg.content);
      }

      const thinkingText = role === "assistant" ? extractThinking(msg.content) : null;
      const boilerplate = isBoilerplateMessage(role, customType, rawText) ? 1 : 0;

      let storedText = rawText;
      if (role === "toolResult") {
        // Full/capped tool outputs live in tool_calls.result_text; avoid duplicating 300MB+ in messages.
        storedText = "";
      } else if (role === "bashExecution") {
        storedText = truncateText(rawText, MAX_TOOL_RESULT_CHARS).text;
      } else if (role === "system") {
        storedText = rawText ? truncateText(rawText, 2048).text : "[system prompt]";
      }

      const ftsBody =
        boilerplate || role === "toolResult" || role === "system"
          ? ""
          : storedText;

      const msgModel =
        typeof msg.model === "string"
          ? msg.model
          : modelId;
      if (typeof msg.provider === "string") modelProvider = msg.provider;
      if (typeof msg.model === "string") modelId = msg.model;

      const u = msg.usage ?? {};
      const inTok = Number(u.input ?? 0) || 0;
      const outTok = Number(u.output ?? 0) || 0;
      const crTok = Number(u.cacheRead ?? 0) || 0;
      const cwTok = Number(u.cacheWrite ?? 0) || 0;
      const totTok = Number(u.totalTokens ?? 0) || (inTok + outTok + crTok + cwTok);
      const cost = Number(u.cost?.total ?? 0) || 0;

      totalTokens += totTok;
      totalCost += cost;

      messages.push({
        sessionId,
        entryId,
        parentId,
        seq: seq++,
        turnIndex,
        entryType,
        role,
        customType,
        model: msgModel,
        stopReason: typeof msg.stopReason === "string" ? msg.stopReason : null,
        isBoilerplate: boilerplate,
        textContent: storedText,
        ftsBody,
        thinkingText,
        toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : null,
        toolName: typeof msg.toolName === "string" ? msg.toolName : null,
        isError: msg.isError ? 1 : 0,
        inputTokens: inTok,
        outputTokens: outTok,
        cacheReadTokens: crTok,
        cacheWriteTokens: cwTok,
        totalTokens: totTok,
        costTotal: cost,
        timestamp: ts,
      });

      if (role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          if ((block.type === "toolCall" || block.type === "tool_use") && typeof block.name === "string") {
            const callId =
              typeof block.id === "string" && block.id
                ? block.id
                : `${entryId}:${toolCalls.length}`;
            const rawArgs =
              block.arguments && typeof block.arguments === "object"
                ? (block.arguments as Record<string, unknown>)
                : block.input && typeof block.input === "object"
                  ? (block.input as Record<string, unknown>)
                  : {};
            let argsJson = "{}";
            try {
              argsJson = JSON.stringify(rawArgs);
            } catch {
              argsJson = "{}";
            }
            if (argsJson.length > MAX_ARGS_JSON_CHARS) {
              argsJson = argsJson.slice(0, MAX_ARGS_JSON_CHARS) + "...";
            }
            const tc: ParsedToolCall = {
              sessionId,
              assistantEntryId: entryId,
              resultEntryId: null,
              turnIndex,
              toolCallId: callId,
              toolName: block.name,
              argsJson,
              targetPath: extractTargetPath(rawArgs),
              command: extractCommand(rawArgs),
              resultText: null,
              resultChars: 0,
              resultTruncated: 0,
              isError: 0,
              durationMs: opts.durationsMs?.get(callId) ?? null,
              timestamp: ts,
            };
            toolCalls.push(tc);
            toolCallById.set(callId, tc);
          }
        }
      } else if (role === "toolResult" && typeof msg.toolCallId === "string") {
        const tc = toolCallById.get(msg.toolCallId);
        const toolNameStr = tc?.toolName ?? (typeof msg.toolName === "string" ? msg.toolName : "unknown");
        const isErr = Boolean(msg.isError);
        const cap = toolNameStr === "read" && !isErr ? MAX_READ_RESULT_CHARS : MAX_TOOL_RESULT_CHARS;
        const trunc = truncateText(rawText, cap);
        if (tc) {
          tc.resultEntryId = entryId;
          tc.resultText = trunc.text;
          tc.resultChars = trunc.totalChars;
          tc.resultTruncated = trunc.truncated;
          tc.isError = msg.isError ? 1 : 0;
          if (tc.durationMs == null && opts.durationsMs?.has(msg.toolCallId)) {
            tc.durationMs = opts.durationsMs.get(msg.toolCallId) ?? null;
          }
        } else {
          // Orphan tool result (e.g. if assistant entry missing in legacy v1 log)
          toolCalls.push({
            sessionId,
            assistantEntryId: parentId ?? entryId,
            resultEntryId: entryId,
            turnIndex,
            toolCallId: msg.toolCallId,
            toolName: typeof msg.toolName === "string" ? msg.toolName : "unknown",
            argsJson: "{}",
            targetPath: null,
            command: null,
            resultText: trunc.text,
            resultChars: trunc.totalChars,
            resultTruncated: trunc.truncated,
            isError: msg.isError ? 1 : 0,
            durationMs: opts.durationsMs?.get(msg.toolCallId) ?? null,
            timestamp: ts,
          });
        }
      }
      continue;
    }

    if (entryType === "custom_message") {
      const customType = typeof entry.customType === "string" ? entry.customType : null;
      const rawText = extractText(entry.content);
      const boilerplate = isBoilerplateMessage("custom", customType, rawText) ? 1 : 0;
      const storedText = boilerplate ? truncateText(rawText, 512).text : rawText;

      messages.push({
        sessionId,
        entryId,
        parentId,
        seq: seq++,
        turnIndex,
        entryType,
        role: "custom",
        customType,
        model: null,
        stopReason: null,
        isBoilerplate: boilerplate,
        textContent: storedText,
        ftsBody: boilerplate ? "" : storedText,
        thinkingText: null,
        toolCallId: null,
        toolName: null,
        isError: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        costTotal: 0,
        timestamp: ts,
      });
      continue;
    }

    if (entryType === "compaction" || entryType === "branch_summary") {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      const u = entry.usage ?? {};
      const totTok = Number(u.totalTokens ?? 0) || 0;
      const cost = Number(u.cost?.total ?? 0) || 0;
      totalTokens += totTok;
      totalCost += cost;

      messages.push({
        sessionId,
        entryId,
        parentId,
        seq: seq++,
        turnIndex,
        entryType,
        role: entryType,
        customType: null,
        model: null,
        stopReason: null,
        isBoilerplate: 0,
        textContent: summary,
        ftsBody: summary,
        thinkingText: null,
        toolCallId: null,
        toolName: null,
        isError: 0,
        inputTokens: Number(u.input ?? 0) || 0,
        outputTokens: Number(u.output ?? 0) || 0,
        cacheReadTokens: Number(u.cacheRead ?? 0) || 0,
        cacheWriteTokens: Number(u.cacheWrite ?? 0) || 0,
        totalTokens: totTok,
        costTotal: cost,
        timestamp: ts,
      });
    }
  }

  return {
    session: {
      id: sessionId,
      sessionFile,
      cwd,
      project: deriveProject(cwd, sessionFile),
      actor: deriveActor(cwd, sessionFile),
      name,
      modelProvider,
      modelId,
      thinkingLevel,
      parentSession,
      startedAt,
      updatedAt,
      turnCount: turnIndex,
      messageCount: messages.length,
      toolCallCount: toolCalls.length,
      totalTokens,
      totalCost,
    },
    messages,
    toolCalls,
  };
}

export function parseJsonlText(raw: string, filePath: string): ParseResult {
  const entries: any[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Tolerate truncated trailing line if another process is mid-write
    }
  }
  return parseEntries(entries, { sessionFile: filePath });
}
