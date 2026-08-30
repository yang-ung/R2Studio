import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { MIGRATION_LOCK_KEY, MIGRATION_SCHEMA_OWNER_ROLE } from "../src/server/migrate.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL이 필요합니다.");

const initialMigrationPath = fileURLToPath(new URL("../db/migrations/001_initial.sql", import.meta.url));
const seedPath = fileURLToPath(new URL("../db/seed.sql", import.meta.url));
const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });

try {
  await initializeFreshDatabase(pool);
} finally {
  await pool.end();
}

export async function initializeFreshDatabase(pool: Pick<pg.Pool, "connect">): Promise<void> {
  const client = await pool.connect();
  let lockHeld = false;
  let schemaOwnerRoleSet = false;
  let transactionOpen = false;

  try {
    try {
      await client.query(`SET ROLE ${MIGRATION_SCHEMA_OWNER_ROLE}`);
      schemaOwnerRoleSet = true;
    } catch (error: unknown) {
      throw new Error("r2studio_schema_owner role을 assume하지 못했습니다. 먼저 npm run db:bootstrap-roles를 관리자 DSN으로 실행해야 합니다.", { cause: error });
    }
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    lockHeld = true;
    await assertDatabaseIsFresh(client);

    const [initialSql, seedSql] = await Promise.all([
      readFile(initialMigrationPath, "utf8"),
      readFile(seedPath, "utf8")
    ]);
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(initialSql);
    await client.query(seedSql);
    await client.query("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    await client.query("INSERT INTO schema_migrations (name) VALUES ('001_initial.sql')");
    await client.query("COMMIT");
    transactionOpen = false;
    console.log("fresh database에 001_initial.sql과 baseline seed를 적용했습니다.");
  } catch (error: unknown) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    if (lockHeld) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    if (schemaOwnerRoleSet) await client.query("RESET ROLE");
    client.release();
  }
}

async function assertDatabaseIsFresh(client: pg.PoolClient): Promise<void> {
  const result = await client.query<{ hasCompanies: boolean; hasMigrationTable: boolean }>(
    `SELECT to_regclass('public.companies') IS NOT NULL AS "hasCompanies",
            to_regclass('public.schema_migrations') IS NOT NULL AS "hasMigrationTable"`
  );
  const state = result.rows[0];
  if (!state || state.hasCompanies || state.hasMigrationTable) {
    throw new Error("db:initialize는 schema_migrations와 companies가 없는 fresh database에서만 실행할 수 있습니다.");
  }
}
