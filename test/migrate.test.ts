import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type pg from "pg";
import test from "node:test";
import { applyMigrations, MIGRATION_LOCK_KEY, MIGRATION_SCHEMA_OWNER_ROLE } from "../src/server/migrate.js";

interface RecordedQuery {
  sql: string;
  values: readonly unknown[] | undefined;
}

class FakeMigrationClient {
  public readonly queries: RecordedQuery[] = [];
  public released = false;

  public constructor(private readonly failingSql?: string) {}

  public async query(sql: string, values?: readonly unknown[]): Promise<{ rowCount: number; rows: Array<Record<string, unknown>> }> {
    this.queries.push({ sql, values });
    if (sql === this.failingSql) throw new Error("fixture migration failed");
    if (sql === "SELECT 1 FROM schema_migrations WHERE name = '001_initial.sql'") return { rowCount: 1, rows: [] };
    if (sql === "SELECT 1 FROM schema_migrations WHERE name = $1") return { rowCount: 0, rows: [] };
    return { rowCount: 1, rows: [] };
  }

  public release(): void {
    this.released = true;
  }
}

function poolFor(client: FakeMigrationClient): Pick<pg.Pool, "connect"> {
  return {
    connect: async (): Promise<pg.PoolClient> => client as unknown as pg.PoolClient
  };
}

test("migration runner는 하나의 client에서 lock, transaction, 기록을 순서대로 수행한다", async () => {
  const directory = await mkdtemp(join(tmpdir(), "r2studio-migrations-"));
  const client = new FakeMigrationClient();
  try {
    await writeFile(join(directory, "001_example.sql"), "SELECT 42;", "utf8");

    const applied = await applyMigrations(poolFor(client), directory, () => undefined);

    assert.deepEqual(applied, ["001_example.sql"]);
    assert.equal(client.released, true);
    assert.deepEqual(client.queries[0], { sql: `SET ROLE ${MIGRATION_SCHEMA_OWNER_ROLE}`, values: undefined });
    assert.deepEqual(client.queries[1], { sql: "SELECT pg_advisory_lock($1)", values: [MIGRATION_LOCK_KEY] });
    assert.equal(client.queries.some((query) => query.sql === "BEGIN"), true);
    assert.equal(client.queries.some((query) => query.sql === "SELECT 42;"), true);
    assert.equal(client.queries.some((query) => query.sql === "INSERT INTO schema_migrations (name) VALUES ($1)" && query.values?.[0] === "001_example.sql"), true);
    assert.equal(client.queries.some((query) => query.sql === "COMMIT"), true);
    assert.deepEqual(client.queries.at(-2), { sql: "SELECT pg_advisory_unlock($1)", values: [MIGRATION_LOCK_KEY] });
    assert.deepEqual(client.queries.at(-1), { sql: "RESET ROLE", values: undefined });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration SQL이 실패하면 rollback 후 같은 client의 lock을 해제한다", async () => {
  const directory = await mkdtemp(join(tmpdir(), "r2studio-migrations-"));
  const client = new FakeMigrationClient("SELECT broken;");
  try {
    await writeFile(join(directory, "001_failure.sql"), "SELECT broken;", "utf8");

    await assert.rejects(applyMigrations(poolFor(client), directory, () => undefined), /fixture migration failed/);

    assert.equal(client.released, true);
    assert.equal(client.queries.some((query) => query.sql === "BEGIN"), true);
    assert.equal(client.queries.some((query) => query.sql === "ROLLBACK"), true);
    assert.equal(client.queries.some((query) => query.sql === "INSERT INTO schema_migrations (name) VALUES ($1)"), false);
    assert.deepEqual(client.queries.at(-2), { sql: "SELECT pg_advisory_unlock($1)", values: [MIGRATION_LOCK_KEY] });
    assert.deepEqual(client.queries.at(-1), { sql: "RESET ROLE", values: undefined });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
