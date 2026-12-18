import { loadConfig } from "../app.ts";
import { seedCatalog, type CatalogSeed } from "../packages/catalog/index.ts";
import { connect, migrate } from "../packages/db/index.ts";

// Usage: bun run seed [path/to/catalog.json]   (defaults to seed/catalog.json; safe to re-run)
const config = loadConfig();
const file = process.argv[2] ?? config.seedFile;
const db = connect(config.databaseUrl, 1);
await migrate(db);
const result = await seedCatalog(db, (await Bun.file(file).json()) as CatalogSeed);
console.log(`Seeded ${result.models} models and ${result.endpoints} endpoints from ${file}`);
await db.close();
