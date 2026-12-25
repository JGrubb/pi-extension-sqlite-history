import { DatabaseSync } from "node:sqlite";
import { buildActivityWindow } from "../trajectory.ts";
import { DEFAULT_TRAJECTORY_PROMPT, ELABORATE_TRAJECTORY_PROMPT } from "../synthesize.ts";
import { execFileSync } from "node:child_process";

const preset = process.argv[2] || "default";
const db = new DatabaseSync(process.env.HOME + "/.pi/agent/history/history.db", { readOnly: true });
const win = buildActivityWindow(db, { tier1_hours: 24, tier2_days: 5, tier3_days: 21 });
const prompt = preset === "elaborate" ? ELABORATE_TRAJECTORY_PROMPT : DEFAULT_TRAJECTORY_PROMPT;
const token = execFileSync(process.env.HOME + "/.local/bin/pantheon-ai-token", { encoding: "utf8" }).trim();
const body = JSON.stringify({
  model: "claude-sonnet-5",
  max_tokens: 3000,
  messages: [{ role: "user", content: prompt.replace("{{CUSTOM_INSTRUCTIONS}}", "") + "\n\n<activity_window>\n" + win.text + "\n</activity_window>" }],
});
const res = await fetch("https://ai-gateway.svc.pantheon.io/v1/messages", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
  body,
});
const j = await res.json();
if (!res.ok) { console.error("API error", res.status, JSON.stringify(j).slice(0, 400)); process.exit(1); }
const text = (j.content || []).map(b => b.text || "").join("");
console.log(`[${preset}] stop=${j.stop_reason} chars=${text.length} words=${text.split(/\s+/).length}`);
console.log(text);
