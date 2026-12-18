import { loadConfig } from "../app.ts";
import { connect, migrate } from "../packages/db/index.ts";

const db = connect(loadConfig().databaseUrl, 1);
const applied = await migrate(db);
console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date");
await db.close();
