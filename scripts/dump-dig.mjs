import { DatabaseSync } from "node:sqlite";
import { digTopic, formatDig } from "../dig.ts";
const db = new DatabaseSync(process.env.HOME + "/.pi/agent/history/history.db", { readOnly: true });
const topic = process.argv.slice(2).join(" ") || "valhalla garbage collection";
const ev = digTopic(db, topic, { days: 180 });
process.stdout.write(formatDig(topic, ev));
