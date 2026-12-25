/**
 * Trajectory synthesis for the local SQLite history plugin.
 *
 * Mirrors memory-service's `synthesize_trajectory` (src/memory_service/llm.py) — same
 * prompt-template contract (`{{WINDOW}}` / `{{CUSTOM_INSTRUCTIONS}}`), same three-section
 * output shape — but runs inside Pi against the active session model instead of a remote
 * service. The window itself is assembled locally with zero LLM calls (see trajectory.ts).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Default trajectory prompt: time-scoped reflection over a multi-horizon window.
 *
 * Kept short on purpose. An earlier version was a ~1,600-word copy of the memory-service
 * lens template. Measurement (same window, both prompts, blind read) showed its length added
 * bloat rather than accuracy: the instructions it carried — "keep PR clutter out of the
 * narrative", "do not list merged work as open", "be concrete" — exist to compensate for
 * lossy LLM turn-summaries. This window is built from raw prompts, so the model already has
 * the detail. Output length is capped instead of prescribed section-by-section.
 */
export const DEFAULT_TRAJECTORY_PROMPT = `You are briefing a developer on what they have been working on lately, so they can dive straight back in without re-explaining themselves.

Write these three sections:

## The arc
2 short paragraphs. What the recent work has been about, and the path that brought them here — the pivots, and the recurring move that connects otherwise separate projects. Plain prose; keep PR numbers and SHAs out of these paragraphs.

## What ties it together
The single theme or working principle running through this stretch, in one or two sentences. This is the part they most want to read, so make it specific rather than generic.

## Anchors
3-5 short bullets naming the active threads, each with exact handles for drill-down: repos, \`FIN-xxx\` / \`AI-xxx\` keys, \`PR #xx\`, GCP projects, or BigQuery tables.

Rules:
- The activity window is your only source. Do not cite anything that is not in it.
- Do not present merged PRs or finished tasks as still open.
- Be concrete and plain. Keep the whole thing under about 450 words.
{{CUSTOM_INSTRUCTIONS}}`;

/**
 * The long-form lens template that was previously the default. Retained as an opt-in preset
 * because it carries an explicit "open edges" section the short default omits; use it when a
 * session wants blockers enumerated rather than themes summarized.
 */
export const ELABORATE_TRAJECTORY_PROMPT = `You are synthesizing a developer's multi-day **Working Trajectory** to brief a newly opened coding agent session.

The user wants BOTH cognitive continuity (the multi-week narrative arc of what they have been thinking about and the path that brought them here) AND a crisp, non-redundant radar of open edges (unfinished TODOs, blocked PRs, pending decisions) plus exact entity anchors for follow-up search.

Use the activity window as your ground truth. Do NOT list merged PRs or completed tasks as open.

Write ~480-650 words with these exact three sections:

## Narrative Arc & Path Here
2 clean, readable paragraphs tracing the multi-week arc and the path that brought the user to today's work. Focus on the *why*, the sequence of discoveries/pivots (\`X -> Y\`), and the recurring engineering/org moves connecting disparate projects. Keep inline SHA/PR clutter out of these paragraphs so the narrative reads clearly.

## Open Edges (Waiting / Next Up)
A tight, scannable bullet list of concrete unfinished items, grouped by blocker (e.g. waiting on YubiKey touch, waiting on review/external action, pending manual ops, open design decisions). Only include items visibly still open in the window.

## Workstream Map & Anchors
3-5 concise thematic arcs (NOT session-by-session):
- **<Workstream Name>**: 1-2 sentences tracing how it evolved from origin to settled state (skip re-listing the Open Edges above unless needed for context).
  *Anchors*: exact repos, \`FIN-xxx\`, \`PR #xx\`, GCP projects, or BigQuery tables for drill-down.

Be concrete and plain. Do not invent facts or cite PRs/tickets not in the window.
{{CUSTOM_INSTRUCTIONS}}`;

/** Named presets, so config can pick a prompt by name instead of pasting a whole template. */
export const TRAJECTORY_PROMPT_PRESETS: Record<string, string> = {
  default: DEFAULT_TRAJECTORY_PROMPT,
  elaborate: ELABORATE_TRAJECTORY_PROMPT,
  minimal:
    "What have we been working on lately? What ties it all together? What's the theme? Answer in a few short paragraphs, naming the exact ticket keys, repos, and PR numbers involved.\n{{CUSTOM_INSTRUCTIONS}}",
};

/** Resolve a config prompt value that may be a preset name or a full template. */
export function resolveTrajectoryPrompt(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  const named = TRAJECTORY_PROMPT_PRESETS[v.toLowerCase()];
  return named ?? value;
}

export interface SynthesizeOptions {
  /** Extra lens instructions appended as the `{{CUSTOM_INSTRUCTIONS}}` block. */
  instructions?: string;
  /** Replaces DEFAULT_TRAJECTORY_PROMPT when set (must contain or omit `{{WINDOW}}`). */
  promptTemplate?: string;
  /** Max output tokens for the completion. */
  maxTokens?: number;
}

/**
 * Default handoff prompt: topic-scoped, not time-scoped. Used by history_handoff.
 *
 * Deliberately shorter than the trajectory template. The trajectory template is long
 * because it has to force structure out of a noisy all-sessions window; a topic dig
 * arrives already scoped, so the prompt's job is to report state, not impose shape.
 */
export const DEFAULT_HANDOFF_PROMPT = `You are briefing a developer who is resuming work on one specific topic after time away. Assume they have forgotten the details and the intermediate steps.

Read the dig below and write the handoff with these exact sections:

## Where we are
What this work is in plain terms, and its current state. Be concrete: ticket keys, PR numbers, bucket or table names, and what has actually shipped versus what is only planned.

## Where we left off
The last real activity on this thread: what was done, what was decided, and any decision that was recorded. If the thread went quiet, say when, and what the last action was. Separate what is settled from what is still in motion.

## What's still open
The unresolved threads as a scannable list. For each: what it is, what it waits on, and the next concrete action. Mark anything already done or superseded as done rather than listing it as open.

## Suggested starting point
One short paragraph: the single most useful thing to do first in order to resume, and why that one before the others.

Rules:
- Be concrete. Cite ticket keys, PR numbers, file paths, and dates found in the dig.
- Do not invent state. When a fact is merely absent, just omit it. Reserve an explicit
  "not established" note for gaps that genuinely block resuming, and state them once, briefly.
- Evidence is truncated at a character cap, so some excerpts end mid-sentence. Do not narrate
  the truncation; work from what is legible.
- Some evidence will be off-topic (the topic string matched unrelated text). Ignore it silently.
- Prefer "the last recorded action was X on DATE" over a vague summary.
- Keep it under ~700 words. Prefer the specific over the exhaustive.
{{CUSTOM_INSTRUCTIONS}}`;

function buildPrompt(window: string, opts: SynthesizeOptions): string {
  // A promptTemplate may be a preset name ('default', 'elaborate', 'minimal') or a full
  // template. Resolving here covers every call site, including config-supplied values.
  const requested = resolveTrajectoryPrompt(opts.promptTemplate)?.trim();
  const template = requested || DEFAULT_TRAJECTORY_PROMPT;
  const customBlock =
    opts.instructions && opts.instructions.trim()
      ? `\nAdditional user-configured lens instructions (follow these closely):\n${opts.instructions.trim()}\n`
      : "";
  let prompt = template.includes("{{CUSTOM_INSTRUCTIONS}}")
    ? template.replace("{{CUSTOM_INSTRUCTIONS}}", customBlock)
    : `${template}\n${customBlock}`;
  prompt = prompt.includes("{{WINDOW}}")
    ? prompt.replace("{{WINDOW}}", window)
    : `${prompt}\n\n<activity_window>\n${window}\n</activity_window>`;
  return prompt;
}

/**
 * Run one completion over the assembled window using the session's active model.
 * Throws a descriptive error rather than returning a silently-empty briefing.
 */
export async function synthesizeTrajectory(
  ctx: ExtensionContext,
  window: string,
  opts: SynthesizeOptions = {},
): Promise<string> {
  const model = ctx.model;
  if (!model) {
    throw new Error(
      "No active model available for trajectory synthesis. Use raw_only=true to get the window without a summary.",
    );
  }
  const prompt = buildPrompt(window, opts);
  const result = await ctx.modelRegistry.complete(model, {
    // `timestamp` is required on UserMessage; the pi-messages gateway rejects messages
    // without a finite one (400: "context.messages[0].timestamp must be a finite number"),
    // which made every synthesis call come back as an opaque empty response.
    messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
    ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
  });
  const text = extractText(result);
  if (!text.trim()) throw new Error(`Trajectory synthesis returned an empty response.${describeEmptyResult(result)}`);
  return text.trim();
}

/**
 * Build a short diagnostic for an empty completion. Models that stream reasoning can burn the
 * entire output budget on thinking and return no text blocks, and provider errors come back as a
 * message with `stopReason: "error"` rather than a thrown exception — both previously surfaced as
 * a bare "empty response" and, in the injection path, were swallowed.
 */
function describeEmptyResult(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const r = result as Record<string, any>;
  const parts: string[] = [];
  if (typeof r.stopReason === "string") parts.push(`stopReason=${r.stopReason}`);
  if (typeof r.errorMessage === "string" && r.errorMessage) parts.push(`error=${r.errorMessage}`);
  if (Array.isArray(r.content)) {
    const types = r.content.map((b: any) => (b && typeof b === "object" ? String(b.type ?? "?") : typeof b));
    parts.push(`content=[${types.join(",")}]`);
    const thinkingChars = r.content.reduce(
      (n: number, b: any) => n + (b && b.type === "thinking" && typeof b.thinking === "string" ? b.thinking.length : 0),
      0,
    );
    if (thinkingChars) parts.push(`thinkingChars=${thinkingChars}`);
  }
  if (r.usage && typeof r.usage === "object") {
    const out = r.usage.outputTokens ?? r.usage.output_tokens;
    if (typeof out === "number") parts.push(`outputTokens=${out}`);
  }
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Pull plain text out of the completion result across the shapes pi-ai may return. */
function extractText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const r = result as Record<string, unknown>;
  if (typeof r.text === "string") return r.text;
  const content = r.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
    if (parts.length) return parts.join("\n");
  }
  const message = r.message as Record<string, unknown> | undefined;
  if (message) return extractText(message);
  return "";
}
