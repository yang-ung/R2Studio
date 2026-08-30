import type pg from "pg";
import type { ApiRuntimeConfig } from "./runtime-config.js";
import type { DatabaseQueryable } from "./db.js";

export interface ExpectedMigration {
  name: string;
  checksum: string;
}

export interface ApiReadinessConfig {
  runtime: ApiRuntimeConfig;
  expectedMigrations: readonly ExpectedMigration[];
  bootstrapTokenHash?: string;
}

export interface ApiReadiness {
  ready: boolean;
  checkedAt: string;
  authMode: ApiRuntimeConfig["authMode"];
  buildRevision: string;
  expectedBuildRevision: string | null;
  migration: {
    expectedCount: number;
    appliedCount: number;
    missing: string[];
    unexpected: string[];
    checksumUnrecorded: string[];
    checksumMismatch: string[];
  };
  authUsable: boolean;
  reasons: string[];
}

interface MigrationRow extends pg.QueryResultRow {
  name: string;
  checksum: string | null;
}

interface AuthReadinessRow extends pg.QueryResultRow {
  authUsable: boolean;
}

/**
 * liveness와 달리 ready는 현재 artifact가 아는 migration 집합과 인증 경계가 실제
 * 요청을 받을 수 있는지만 조회한다. 이 함수는 상태를 보정하거나 bootstrap하지 않는다.
 */
export async function inspectApiReadiness(pool: DatabaseQueryable, config: ApiReadinessConfig): Promise<ApiReadiness> {
  const reasons: string[] = [];
  const expectedMigrations = [...config.expectedMigrations].sort((left, right) => left.name.localeCompare(right.name));
  const expectedMigrationNames = expectedMigrations.map((migration) => migration.name);
  const expectedChecksums = new Map(expectedMigrations.map((migration) => [migration.name, migration.checksum]));
  let appliedMigrations: MigrationRow[] = [];
  let authUsable = false;

  if (expectedMigrations.length === 0 || new Set(expectedMigrationNames).size !== expectedMigrations.length || expectedMigrations.some((migration) => !/^[0-9a-f]{64}$/.test(migration.checksum))) {
    reasons.push("migration_manifest_missing");
  } else {
    try {
      const migrations = await pool.query<MigrationRow>("SELECT name, checksum FROM schema_migrations ORDER BY name");
      appliedMigrations = migrations.rows.map((row) => ({ name: row.name, checksum: row.checksum }));
    } catch (error: unknown) {
      if (isUndefinedColumnError(error)) {
        try {
          const migrations = await pool.query<MigrationRow>("SELECT name, NULL::text AS checksum FROM schema_migrations ORDER BY name");
          appliedMigrations = migrations.rows.map((row) => ({ name: row.name, checksum: null }));
        } catch {
          reasons.push("migration_state_unavailable");
        }
      } else {
        reasons.push("migration_state_unavailable");
      }
    }
  }

  const expectedMigrationSet = new Set(expectedMigrationNames);
  const appliedMigrationNames = appliedMigrations.map((migration) => migration.name).sort();
  const appliedMigrationSet = new Set(appliedMigrationNames);
  const missing = expectedMigrationNames.filter((name) => !appliedMigrationSet.has(name));
  const unexpected = appliedMigrationNames.filter((name) => !expectedMigrationSet.has(name));
  const checksumUnrecorded = appliedMigrations.filter((migration) => expectedMigrationSet.has(migration.name) && !migration.checksum).map((migration) => migration.name).sort();
  const checksumMismatch = appliedMigrations.filter((migration) => {
    const expectedChecksum = expectedChecksums.get(migration.name);
    return expectedChecksum !== undefined && migration.checksum !== null && migration.checksum !== expectedChecksum;
  }).map((migration) => migration.name).sort();
  if (missing.length > 0) reasons.push("migration_missing");
  if (unexpected.length > 0) reasons.push("migration_unexpected");
  if (checksumUnrecorded.length > 0) reasons.push("migration_checksum_unrecorded");
  if (checksumMismatch.length > 0) reasons.push("migration_checksum_mismatch");

  const migrationReady = !reasons.some((reason) => reason === "migration_manifest_missing" || reason === "migration_state_unavailable" || reason === "migration_missing" || reason === "migration_unexpected" || reason === "migration_checksum_unrecorded" || reason === "migration_checksum_mismatch");
  const bootstrapTokenHash = config.runtime.authMode === "bootstrap" ? config.bootstrapTokenHash : undefined;
  if (config.runtime.authMode === "bootstrap" && !bootstrapTokenHash) {
    reasons.push("bootstrap_token_binding_missing");
  } else if (migrationReady) {
    try {
      const result = await pool.query<AuthReadinessRow>(
        `SELECT r2studio_authentication_ready($1) AS "authUsable"`,
        [bootstrapTokenHash ?? null]
      );
      authUsable = result.rows[0]?.authUsable === true;
      if (!authUsable) reasons.push("authentication_unusable");
    } catch {
      reasons.push("authentication_state_unavailable");
    }
  }

  const expectedBuildRevision = config.runtime.expectedBuildRevision;
  if (!expectedBuildRevision) {
    reasons.push("build_revision_expected_missing");
  } else if (config.runtime.buildRevision !== expectedBuildRevision) {
    reasons.push("build_revision_mismatch");
  }
  if (config.runtime.buildRevision === "development-unverified") reasons.push("build_revision_unverified");

  return {
    ready: reasons.length === 0,
    checkedAt: new Date().toISOString(),
    authMode: config.runtime.authMode,
    buildRevision: config.runtime.buildRevision,
    expectedBuildRevision,
    migration: {
      expectedCount: expectedMigrationNames.length,
      appliedCount: appliedMigrationNames.length,
      missing,
      unexpected,
      checksumUnrecorded,
      checksumMismatch
    },
    authUsable,
    reasons
  };
}

function isUndefinedColumnError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "42703";
}
