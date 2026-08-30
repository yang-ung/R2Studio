import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { inspectApiReadiness, type ApiReadinessConfig, type ExpectedMigration } from "../src/server/readiness.js";

const firstChecksum = "1".repeat(64);
const secondChecksum = "2".repeat(64);
const expectedMigrations: ExpectedMigration[] = [
  { name: "001_initial.sql", checksum: firstChecksum },
  { name: "015_execution_contract_delivery_mode.sql", checksum: secondChecksum }
];

class FakeReadinessPool {
  public constructor(
    private readonly migrations: Array<{ name: string; checksum: string | null }>,
    private readonly authUsable: boolean,
    private readonly failMigrations = false,
    private readonly checksumColumnMissing = false
  ) {}

  public async query<T extends pg.QueryResultRow>(sql: string): Promise<pg.QueryResult<T>> {
    if (sql === "SELECT name, checksum FROM schema_migrations ORDER BY name" && this.checksumColumnMissing) {
      throw Object.assign(new Error("column checksum does not exist"), { code: "42703" });
    }
    if (sql.includes("schema_migrations")) {
      if (this.failMigrations) throw new Error("migration table unavailable");
      return { rows: this.migrations.map((migration) => ({ ...migration })) as unknown as T[] } as pg.QueryResult<T>;
    }
    if (sql.includes("r2studio_authentication_ready")) {
      return { rows: [{ authUsable: this.authUsable }] as unknown as T[] } as pg.QueryResult<T>;
    }
    throw new Error(`unexpected readiness SQL: ${sql}`);
  }
}

function readinessConfig(overrides: Partial<ApiReadinessConfig["runtime"]> = {}): ApiReadinessConfig {
  return {
    runtime: {
      authMode: "preprovisioned",
      buildRevision: "build-123",
      expectedBuildRevision: "build-123",
      ...overrides
    },
    expectedMigrations
  };
}

function matchingMigrations(): Array<{ name: string; checksum: string }> {
  return expectedMigrations.map((migration) => ({ ...migration }));
}

test("API readiness는 migration checksum·인증·baked revision이 모두 맞을 때만 true다", async () => {
  const readiness = await inspectApiReadiness(
    new FakeReadinessPool(matchingMigrations(), true) as unknown as pg.Pool,
    readinessConfig()
  );

  assert.equal(readiness.ready, true);
  assert.equal(readiness.authUsable, true);
  assert.deepEqual(readiness.reasons, []);
  assert.deepEqual(readiness.migration, {
    expectedCount: 2,
    appliedCount: 2,
    missing: [],
    unexpected: [],
    checksumUnrecorded: [],
    checksumMismatch: []
  });
});

test("API readiness는 신구 image/DB migration 불일치와 인증 불능을 503 사유로 분리한다", async () => {
  const migrationMismatch = await inspectApiReadiness(
    new FakeReadinessPool([{ name: "001_initial.sql", checksum: firstChecksum }, { name: "099_future.sql", checksum: "9".repeat(64) }], true) as unknown as pg.Pool,
    readinessConfig()
  );
  assert.equal(migrationMismatch.ready, false);
  assert.deepEqual(migrationMismatch.migration.missing, ["015_execution_contract_delivery_mode.sql"]);
  assert.deepEqual(migrationMismatch.migration.unexpected, ["099_future.sql"]);
  assert.deepEqual(migrationMismatch.reasons, ["migration_missing", "migration_unexpected"]);

  const noAuthentication = await inspectApiReadiness(
    new FakeReadinessPool(matchingMigrations(), false) as unknown as pg.Pool,
    readinessConfig()
  );
  assert.equal(noAuthentication.ready, false);
  assert.equal(noAuthentication.authUsable, false);
  assert.deepEqual(noAuthentication.reasons, ["authentication_unusable"]);
});

test("API readiness는 legacy name-only migration과 checksum 변조를 모두 차단한다", async () => {
  const legacy = await inspectApiReadiness(
    new FakeReadinessPool(matchingMigrations().map((migration) => ({ ...migration, checksum: null })), true, false, true) as unknown as pg.Pool,
    readinessConfig()
  );
  assert.equal(legacy.ready, false);
  assert.deepEqual(legacy.migration.checksumUnrecorded, ["001_initial.sql", "015_execution_contract_delivery_mode.sql"]);
  assert.deepEqual(legacy.reasons, ["migration_checksum_unrecorded"]);

  const tampered = await inspectApiReadiness(
    new FakeReadinessPool([{ name: "001_initial.sql", checksum: "a".repeat(64) }, { name: "015_execution_contract_delivery_mode.sql", checksum: secondChecksum }], true) as unknown as pg.Pool,
    readinessConfig()
  );
  assert.equal(tampered.ready, false);
  assert.deepEqual(tampered.migration.checksumMismatch, ["001_initial.sql"]);
  assert.deepEqual(tampered.reasons, ["migration_checksum_mismatch"]);
});

test("API readiness는 기대 revision 누락·불일치를 release-ready로 승격하지 않는다", async () => {
  const missingExpected = await inspectApiReadiness(
    new FakeReadinessPool(matchingMigrations(), true) as unknown as pg.Pool,
    readinessConfig({ expectedBuildRevision: null })
  );
  assert.equal(missingExpected.ready, false);
  assert.deepEqual(missingExpected.reasons, ["build_revision_expected_missing"]);

  const mismatch = await inspectApiReadiness(
    new FakeReadinessPool(matchingMigrations(), true) as unknown as pg.Pool,
    readinessConfig({ expectedBuildRevision: "build-456" })
  );
  assert.equal(mismatch.ready, false);
  assert.deepEqual(mismatch.reasons, ["build_revision_mismatch"]);
});

test("bootstrap readiness는 어떤 다른 활성 token이 아니라 provision한 token binding을 요구한다", async () => {
  const missingBinding = await inspectApiReadiness(
    new FakeReadinessPool(matchingMigrations(), true) as unknown as pg.Pool,
    readinessConfig({ authMode: "bootstrap" })
  );
  assert.equal(missingBinding.ready, false);
  assert.deepEqual(missingBinding.reasons, ["bootstrap_token_binding_missing"]);
});
