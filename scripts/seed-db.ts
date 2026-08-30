import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { MIGRATION_SCHEMA_OWNER_ROLE } from "../src/server/migrate.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL이 필요합니다.");

const seedPath = fileURLToPath(new URL("../db/seed.sql", import.meta.url));
const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });

try {
  const sql = await readFile(seedPath, "utf8");
  const client = await pool.connect();
  let schemaOwnerRoleSet = false;
  try {
    await client.query(`SET ROLE ${MIGRATION_SCHEMA_OWNER_ROLE}`);
    schemaOwnerRoleSet = true;
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    if (schemaOwnerRoleSet) await client.query("RESET ROLE");
    client.release();
  }
} finally {
  await pool.end();
}
