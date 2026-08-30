import type pg from "pg";
import type { ApiRuntimeConfig } from "./runtime-config.js";

type Queryable = Pick<pg.Pool, "query">;

export interface ApiReadinessConfig {
  runtime: ApiRuntimeConfig;
  expectedMigrationNames: readonly string[];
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
  };
  authUsable: boolean;
  reasons: string[];
}

interface MigrationRow extends pg.QueryResultRow {
  name: string;
}

interface AuthReadinessRow extends pg.QueryResultRow {
  authUsable: boolean;
}

/**
 * liveness와 달리 ready는 현재 artifact가 아는 migration 집합과 인증 경계가 실제
 * 요청을 받을 수 있는지만 조회한다. 이 함수는 상태를 보정하거나 bootstrap하지 않는다.
 */
export async function inspectApiReadiness(pool: Queryable, config: ApiReadinessConfig): Promise<ApiReadiness> {
  const reasons: string[] = [];
  const expectedMigrationNames = [...new Set(config.expectedMigrationNames)].sort();
  let appliedMigrationNames: string[] = [];
  let authUsable = false;

  if (expectedMigrationNames.length === 0) {
    reasons.push("migration_manifest_missing");
  } else {
    try {
      const migrations = await pool.query<MigrationRow>("SELECT name FROM schema_migrations ORDER BY name");
      appliedMigrationNames = migrations.rows.map((row) => row.name).sort();
    } catch {
      reasons.push("migration_state_unavailable");
    }
  }

  const expectedMigrationSet = new Set(expectedMigrationNames);
  const appliedMigrationSet = new Set(appliedMigrationNames);
  const missing = expectedMigrationNames.filter((name) => !appliedMigrationSet.has(name));
  const unexpected = appliedMigrationNames.filter((name) => !expectedMigrationSet.has(name));
  if (missing.length > 0) reasons.push("migration_missing");
  if (unexpected.length > 0) reasons.push("migration_unexpected");

  const migrationReady = !reasons.some((reason) => reason === "migration_manifest_missing" || reason === "migration_state_unavailable" || reason === "migration_missing" || reason === "migration_unexpected");
  const bootstrapTokenHash = config.runtime.authMode === "bootstrap" ? config.bootstrapTokenHash : undefined;
  if (config.runtime.authMode === "bootstrap" && !bootstrapTokenHash) {
    reasons.push("bootstrap_token_binding_missing");
  } else if (migrationReady) {
    try {
      const bootstrapFilter = bootstrapTokenHash ? "AND token.token_hash = $1" : "";
      const result = await pool.query<AuthReadinessRow>(
        `SELECT EXISTS (
           SELECT 1
           FROM api_access_tokens token
           JOIN auth_principals principal ON principal.id = token.principal_id
           JOIN company_memberships membership ON membership.principal_id = principal.id
           WHERE token.status = 'active'
             AND (token.expires_at IS NULL OR token.expires_at > now())
             AND principal.status = 'active'
             AND membership.status = 'active'
             ${bootstrapFilter}
         ) AS "authUsable"`,
        bootstrapTokenHash ? [bootstrapTokenHash] : []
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
      unexpected
    },
    authUsable,
    reasons
  };
}
