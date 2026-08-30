import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { createPool } from "./db.js";

const migrationsDirectory = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
export const MIGRATION_LOCK_KEY = 7_342_671;

type MigrationLogger = (message: string) => void;
type MigrationPool = Pick<pg.Pool, "connect">;

export async function applyMigrations(
  pool: MigrationPool,
  directory = migrationsDirectory,
  log: MigrationLogger = console.log
): Promise<string[]> {
  const client = await pool.connect();
  let lockHeld = false;

  try {
    // Session advisory lock과 transaction은 반드시 같은 connection을 써야 동시 기동을 직렬화할 수 있다.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    lockHeld = true;
    await ensureMigrationTable(client);
    await markInitialMigrationWhenSchemaAlreadyExists(client);

    const applied: string[] = [];
    for (const name of await listMigrationNames(directory)) {
      const alreadyApplied = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
      if (alreadyApplied.rowCount) continue;

      await client.query("BEGIN");
      try {
        await client.query(await readFile(resolve(directory, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
        log(`applied ${name}`);
      } catch (error: unknown) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    return applied;
  } finally {
    if (lockHeld) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    client.release();
  }
}

export async function listMigrationNames(directory = migrationsDirectory): Promise<string[]> {
  return (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
}

async function ensureMigrationTable(client: pg.PoolClient): Promise<void> {
  await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
}

async function markInitialMigrationWhenSchemaAlreadyExists(client: pg.PoolClient): Promise<void> {
  const initialApplied = await client.query("SELECT 1 FROM schema_migrations WHERE name = '001_initial.sql'");
  if (initialApplied.rowCount) return;

  const existingSchema = await client.query<{ agents_table: string | null }>("SELECT to_regclass('public.agents') AS agents_table");
  if (existingSchema.rows[0]?.agents_table) {
    await client.query("INSERT INTO schema_migrations (name) VALUES ('001_initial.sql') ON CONFLICT DO NOTHING");
  }
}

export async function runMigrations(): Promise<void> {
  const pool = createPool();
  try {
    await applyMigrations(pool);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runMigrations();
