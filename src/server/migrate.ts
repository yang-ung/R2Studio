import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { createPool } from "./db.js";

const migrationsDirectory = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
export const MIGRATION_LOCK_KEY = 7_342_671;
export const MIGRATION_SCHEMA_OWNER_ROLE = "r2studio_schema_owner";

type MigrationLogger = (message: string) => void;
type MigrationPool = Pick<pg.Pool, "connect">;

export interface MigrationManifestEntry {
  name: string;
  checksum: string;
  sql: string;
}

export async function applyMigrations(
  pool: MigrationPool,
  directory = migrationsDirectory,
  log: MigrationLogger = console.log
): Promise<string[]> {
  const client = await pool.connect();
  let lockHeld = false;
  let schemaOwnerRoleSet = false;

  try {
    try {
      // migrator login 자체는 object owner가 아니다. migration 동안에만 NOLOGIN schema
      // owner를 명시적으로 assume해 runtime DSN과 DDL 권한을 분리한다.
      await client.query(`SET ROLE ${MIGRATION_SCHEMA_OWNER_ROLE}`);
      schemaOwnerRoleSet = true;
    } catch (error: unknown) {
      throw new Error("r2studio_schema_owner role을 assume하지 못했습니다. 기존 volume이면 먼저 npm run db:bootstrap-roles를 관리자 DSN으로 실행해야 합니다.", { cause: error });
    }
    // Session advisory lock과 transaction은 반드시 같은 connection을 써야 동시 기동을 직렬화할 수 있다.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    lockHeld = true;
    await ensureMigrationTable(client);
    await markInitialMigrationWhenSchemaAlreadyExists(client);

    const manifest = await listMigrationManifest(directory);
    if (await hasMigrationChecksumColumn(client)) {
      await assertAppliedMigrationChecksums(client, manifest);
    }

    const applied: string[] = [];
    for (const migration of manifest) {
      const alreadyApplied = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [migration.name]);
      if (alreadyApplied.rowCount) continue;

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        if (await hasMigrationChecksumColumn(client)) {
          await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [migration.name, migration.checksum]);
          // 020의 static manifest와 현재 artifact를 같은 transaction에서 대조해야 변조된
          // 과거 SQL을 새 checksum 체계가 조용히 승인하는 전환을 막을 수 있다.
          await assertAppliedMigrationChecksums(client, manifest);
        } else {
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [migration.name]);
        }
        await client.query("COMMIT");
        applied.push(migration.name);
        log(`applied ${migration.name}`);
      } catch (error: unknown) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    return applied;
  } finally {
    if (lockHeld) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    if (schemaOwnerRoleSet) await client.query("RESET ROLE");
    client.release();
  }
}

export async function listMigrationNames(directory = migrationsDirectory): Promise<string[]> {
  return (await listMigrationManifest(directory)).map((migration) => migration.name);
}

export async function listMigrationManifest(directory = migrationsDirectory): Promise<MigrationManifestEntry[]> {
  const names = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  const migrations = await Promise.all(names.map(async (name) => {
    const sql = await readFile(resolve(directory, name), "utf8");
    return {
      name,
      sql,
      checksum: createHash("sha256").update(sql).digest("hex")
    };
  }));

  if (new Set(migrations.map((migration) => migration.name)).size !== migrations.length) {
    throw new Error("migration_manifest_invalid: duplicate migration name");
  }
  return migrations;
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

async function hasMigrationChecksumColumn(client: pg.PoolClient): Promise<boolean> {
  const result = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'schema_migrations'
          AND column_name = 'checksum'
     ) AS exists`
  );
  return result.rows[0]?.exists === true;
}

async function assertAppliedMigrationChecksums(client: pg.PoolClient, manifest: readonly MigrationManifestEntry[]): Promise<void> {
  const expectedChecksums = new Map(manifest.map((migration) => [migration.name, migration.checksum]));
  const result = await client.query<{ name: string; checksum: string | null }>("SELECT name, checksum FROM schema_migrations ORDER BY name");

  for (const migration of result.rows) {
    const expectedChecksum = expectedChecksums.get(migration.name);
    if (!expectedChecksum) throw new Error(`migration_checksum_unexpected: ${migration.name}`);
    if (!migration.checksum) throw new Error(`migration_checksum_unrecorded: ${migration.name}`);
    if (migration.checksum !== expectedChecksum) throw new Error(`migration_checksum_mismatch: ${migration.name}`);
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
