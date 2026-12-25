import { DatabaseSync } from "node:sqlite";
import { digTopic, formatDig } from "../dig.ts";
import { DEFAULT_HANDOFF_PROMPT } from "../synthesize.ts";
import { execFileSync } from "node:child_process";

const topic = process.argv.slice(2).join(" ");
const db = new DatabaseSync(process.env.HOME + "/.pi/agent/history/history.db", { readOnly: true });
const ev = digTopic(db, topic, { days: 180 });
const dig = formatDig(topic, ev);
const token = execFileSync(process.env.HOME + "/.local/bin/pantheon-ai-token", { encoding: "utf8" }).trim();

const body = JSON.stringify({
  model: "claude-sonnet-5",
  max_tokens: 6000,
  messages: [{ role: "user", content: DEFAULT_HANDOFF_PROMPT.replace("{{CUSTOM_INSTRUCTIONS}}", "") + "\n\n<dig>\n" + dig + "\n</dig>" }],
});
const res = await fetch("https://ai-gateway.svc.pantheon.io/v1/messages", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
  body,
});
const j = await res.json();
if (!res.ok) { console.error("API error", res.status, JSON.stringify(j).slice(0, 500)); process.exit(1); }
const text = (j.content || []).map(b => b.text || "").join("");
console.log(`stop_reason: ${j.stop_reason}`);
console.log(text);
