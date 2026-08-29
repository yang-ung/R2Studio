import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createPool } from "./db.js";

const root = new URL("../../db/migrations/", import.meta.url);
const pool = createPool();
await pool.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
const initialApplied = await pool.query("SELECT 1 FROM schema_migrations WHERE name = '001_initial.sql'");
if (!initialApplied.rowCount) {
  const existingSchema = await pool.query("SELECT to_regclass('public.agents') AS agents_table");
  if (existingSchema.rows[0]?.agents_table) {
    await pool.query("INSERT INTO schema_migrations (name) VALUES ('001_initial.sql') ON CONFLICT DO NOTHING");
  }
}
await pool.query("SELECT pg_advisory_lock(7342671)");
try {
  for (const name of (await readdir(root)).filter((file) => file.endsWith(".sql")).sort()) {
    if ((await pool.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name])).rowCount) continue;
    await pool.query("BEGIN");
    try {
      await pool.query(await readFile(join(root.pathname, name), "utf8"));
      await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await pool.query("COMMIT");
      console.log(`applied ${name}`);
    } catch (error) { await pool.query("ROLLBACK"); throw error; }
  }
} finally { await pool.query("SELECT pg_advisory_unlock(7342671)"); await pool.end(); }
