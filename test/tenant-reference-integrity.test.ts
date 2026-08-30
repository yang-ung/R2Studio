import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

// 단독 verifier와 전체 API integration이 같은 실제 DB 경계를 검사하도록, 전용 DSN이
// 없으면 전체 integration의 admin/API DSN을 그대로 사용한다.
const adminDatabaseUrl = process.env.R2STUDIO_TENANT_INTEGRITY_DATABASE_URL ?? process.env.DATABASE_URL;
const apiDatabaseUrl = process.env.R2STUDIO_TENANT_INTEGRITY_API_DATABASE_URL ?? process.env.R2STUDIO_API_DATABASE_URL;
const liveIntegrationSkip = !adminDatabaseUrl || !apiDatabaseUrl;

const directTenantConstraintNames = [
  "activity_events_company_issue_fkey",
  "agents_company_department_fkey",
  "agents_company_manager_fkey",
  "approvals_company_requesting_agent_fkey",
  "approvals_company_task_fkey",
  "goals_company_owner_agent_fkey",
  "goals_company_parent_fkey",
  "heartbeat_runs_company_agent_fkey",
  "heartbeat_runs_company_issue_fkey",
  "heartbeat_runs_company_task_fkey",
  "issue_verification_runs_company_actor_fkey",
  "issue_verification_runs_company_heartbeat_fkey",
  "issue_verification_runs_company_issue_fkey",
  "issues_company_assignee_agent_fkey",
  "issues_company_goal_fkey",
  "issues_company_parent_fkey",
  "issues_company_project_fkey",
  "issues_review_source_verification_run_fk",
  "memory_proposals_company_source_agent_fkey",
  "memory_proposals_company_task_fkey",
  "projects_company_goal_fkey",
  "tasks_company_owner_agent_fkey",
  "wiki_pages_company_source_agent_fkey",
  "work_products_company_agent_fkey",
  "work_products_company_issue_fkey"
] as const;

const derivedTenantTriggerNames = [
  "r2studio_agent_lock_tenant_reference",
  "r2studio_agent_skill_tenant_reference",
  "r2studio_issue_checkpoint_tenant_reference",
  "r2studio_issue_dependency_tenant_reference",
  "r2studio_task_checkpoint_tenant_reference"
] as const;

interface PostgreSqlError extends Error {
  code?: string;
  constraint?: string;
}

function isForeignKeyViolation(error: unknown, constraint: string): boolean {
  const databaseError = error as PostgreSqlError;
  return databaseError.code === "23503" && databaseError.constraint === constraint;
}

function isTenantReferenceMismatch(error: unknown): boolean {
  const databaseError = error as PostgreSqlError;
  return databaseError.code === "23503" && /tenant reference mismatch/u.test(databaseError.message);
}

function isTenantReassignmentViolation(error: unknown): boolean {
  const databaseError = error as PostgreSqlError;
  return databaseError.code === "23514" && /tenant ownership is immutable/u.test(databaseError.message);
}

test("tenant reference integrity는 foreign project를 Issue에 연결하지 못하게 한다", { skip: liveIntegrationSkip }, async () => {
  const adminPool = new pg.Pool({ connectionString: adminDatabaseUrl, max: 1 });
  const apiPool = new pg.Pool({ connectionString: apiDatabaseUrl, max: 1 });
  const companyAId = randomUUID();
  const companyBId = randomUUID();
  const projectAId = randomUUID();
  const projectBId = randomUUID();
  const issueAId = randomUUID();
  const issueBId = randomUUID();
  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);

  try {
    const [migration, constraints, triggers] = await Promise.all([
      adminPool.query<{ name: string }>("SELECT name FROM schema_migrations WHERE name = '018_tenant_reference_integrity.sql'"),
      adminPool.query<{ conname: string; definition: string }>(
        "SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = ANY($1::text[]) ORDER BY conname",
        [directTenantConstraintNames]
      ),
      adminPool.query<{ tgname: string }>(
        "SELECT trigger.tgname FROM pg_trigger AS trigger JOIN pg_class AS relation ON relation.oid = trigger.tgrelid JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = 'public' AND NOT trigger.tgisinternal AND trigger.tgname = ANY($1::text[]) ORDER BY trigger.tgname",
        [derivedTenantTriggerNames]
      )
    ]);
    assert.equal(migration.rowCount, 1, "018 tenant-reference migration이 적용되어야 합니다.");
    assert.deepEqual(constraints.rows.map((row) => row.conname), [...directTenantConstraintNames].sort());
    assert.match(
      constraints.rows.find((row) => row.conname === "issues_company_project_fkey")?.definition ?? "",
      /FOREIGN KEY \(company_id, project_id\) REFERENCES projects\(company_id, id\)/u
    );
    assert.deepEqual(triggers.rows.map((row) => row.tgname), [...derivedTenantTriggerNames].sort());

    await adminPool.query(
      "INSERT INTO companies (id, name, mission) VALUES ($1, $2, $3), ($4, $5, $6)",
      [companyAId, `Tenant integrity A ${suffix}`, "tenant reference integration test", companyBId, `Tenant integrity B ${suffix}`, "tenant reference integration test"]
    );
    await adminPool.query(
      "INSERT INTO projects (id, company_id, slug, name, description) VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10)",
      [
        projectAId,
        companyAId,
        `tenant-a-${suffix}`,
        "Tenant A project",
        "tenant reference integration test",
        projectBId,
        companyBId,
        `tenant-b-${suffix}`,
        "Tenant B project",
        "tenant reference integration test"
      ]
    );
    await assert.rejects(
      adminPool.query("UPDATE projects SET company_id = $1 WHERE id = $2", [companyBId, projectAId]),
      isTenantReassignmentViolation
    );

    const foreignProjectClient = await apiPool.connect();
    try {
      await foreignProjectClient.query("BEGIN");
      await foreignProjectClient.query("SELECT set_config('r2studio.company_id', $1, true)", [companyAId]);
      await assert.rejects(
        foreignProjectClient.query(
          "INSERT INTO issues (company_id, project_id, identifier, title, description, acceptance_criteria) VALUES ($1, $2, $3, $4, $5, $6::jsonb)",
          [companyAId, projectBId, `R2-foreign-${suffix}`, "foreign project must fail", "tenant reference integration test", JSON.stringify(["foreign project must be rejected"])]
        ),
        (error: unknown) => isForeignKeyViolation(error, "issues_company_project_fkey")
      );
      await foreignProjectClient.query("ROLLBACK");

      await foreignProjectClient.query("BEGIN");
      await foreignProjectClient.query("SELECT set_config('r2studio.company_id', $1, true)", [companyAId]);
      await foreignProjectClient.query(
        "INSERT INTO issues (id, company_id, project_id, identifier, title, description, acceptance_criteria) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)",
        [issueAId, companyAId, projectAId, `R2-local-${suffix}`, "local project succeeds", "tenant reference integration test", JSON.stringify(["local project remains valid"])]
      );
      await foreignProjectClient.query("COMMIT");
    } catch (error: unknown) {
      await foreignProjectClient.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      foreignProjectClient.release();
    }

    await adminPool.query(
      "INSERT INTO issues (id, company_id, project_id, identifier, title, description, acceptance_criteria) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)",
      [issueBId, companyBId, projectBId, `R2-other-${suffix}`, "other tenant issue", "tenant reference integration test", JSON.stringify(["other tenant issue exists"])]
    );

    const derivedReferenceClient = await apiPool.connect();
    try {
      await derivedReferenceClient.query("BEGIN");
      await derivedReferenceClient.query("SELECT set_config('r2studio.company_id', $1, true)", [companyAId]);
      await assert.rejects(
        derivedReferenceClient.query(
          "INSERT INTO issue_dependencies (issue_id, blocker_issue_id) VALUES ($1, $2)",
          [issueAId, issueBId]
        ),
        isTenantReferenceMismatch
      );
      await derivedReferenceClient.query("ROLLBACK");
    } catch (error: unknown) {
      await derivedReferenceClient.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      derivedReferenceClient.release();
    }
  } finally {
    await adminPool.query("DELETE FROM companies WHERE id = ANY($1::uuid[])", [[companyAId, companyBId]]).catch(() => undefined);
    await Promise.all([adminPool.end(), apiPool.end()]);
  }
});
