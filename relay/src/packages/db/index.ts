import { SQL } from "bun";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

export type Db = SQL;

const MIGRATIONS_DIR = join(import.meta.dir, "../../../migrations");

/** Opens a pool. BIGINT columns come back as JS bigint, which money relies on. */
export function connect(url: string, max = 20): Db {
  return new SQL({ url, bigint: true, max });
}

/** Applies every migrations/*.sql file not yet applied, in name order, each in its own transaction. */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  await db`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await db`select name from schema_migrations`).map((r: { name: string }) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const text = await Bun.file(join(dir, file)).text();
    await db.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${file})`;
    });
    applied.push(file);
  }
  return applied;
}

/**
 * A fresh, migrated database for one test file. Call drop() in afterAll.
 * Uses TEST_DATABASE_ADMIN_URL (default: local relay superuser) to create and drop it.
 */
export async function createTestDb(): Promise<{ db: Db; url: string; drop: () => Promise<void> }> {
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://relay:relay@localhost:5432/postgres";
  const name = `relay_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new SQL({ url: adminUrl, max: 1 });
  await admin.unsafe(`create database ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const db = connect(url.toString(), 10);
  await migrate(db);
  return {
    db,
    url: url.toString(),
    drop: async () => {
      await db.close();
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.close();
    },
  };
}
