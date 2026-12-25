import { openDb, ensureSchema } from "../db.ts";
import { backfillBoilerplate } from "../backfill.ts";
const db = openDb(process.env.HOME + "/.pi/agent/history/history.db");
ensureSchema(db);
const s = backfillBoilerplate(db);
console.log("scanned:", s.scanned, "newlyFlagged:", s.newlyFlagged, "ftsCleared:", s.ftsCleared);
console.log("byPattern:", JSON.stringify(s.byPattern, null, 2));
db.close();
