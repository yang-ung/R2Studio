import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import test, { after, before } from "node:test";
import { hashAccessToken, type CompanyMembershipRole } from "../src/server/auth.js";
import { createApp } from "../src/server/app.js";
import { revokeBootstrapAccessTokens, rotateBootstrapAccessToken } from "../src/server/bootstrap-binding.js";
import { manageBootstrapLogin } from "../src/server/bootstrap-login.js";
import { assertRuntimeDatabaseRole, COMPANY_ID } from "../src/server/db.js";
import { loadIssueExecutionContract } from "../src/server/issue-execution-contract.js";
import { applyMigrations, listMigrationManifest } from "../src/server/migrate.js";
import {
  RunnerUnavailableError,
  UnavailableRunnerClient,
  type RunnerClient,
  type RunnerCodexRequest,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult,
  type RunnerVerificationBatchRequest,
  type RunnerVerificationBatchResult,
  type RunnerWorkspaceFileVerifierRequest,
  type RunnerWorkspaceFileVerifierResult
} from "../src/worker/runner-client.js";
import { DeterministicRuntime, type LlmRuntime, type RuntimeInvocation, type RuntimeResult } from "../src/worker/runtime.js";
import { CompanyWorker, type TrustedCandidateReceiptProvider, type TrustedCandidateReceiptRequest } from "../src/worker/worker.js";
import { captureVerifierArtifact, VerifierArtifactError } from "../src/shared/verifier-artifact.js";
import { runnerVerificationBatchResultSchema, runnerVerificationTargetSchema, type RunnerResolvedVerificationTarget } from "../src/shared/runner-contract.js";
import { candidateWorkspaceScopeSha256, type CandidateGenerationPin } from "../src/shared/candidate-generation.js";
import { VERIFIER_REGISTRY_DIGEST, verifierDefinitionDigest } from "../src/shared/verifier-registry.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";
import { resolveWorkspaceReference } from "../src/worker/workspace-policy.js";

const apiBase = process.env.R2STUDIO_API_URL;
const databaseUrl = process.env.DATABASE_URL;
const apiDatabaseUrl = process.env.R2STUDIO_API_DATABASE_URL;
const bootstrapDatabaseUrl = process.env.R2STUDIO_BOOTSTRAP_DATABASE_URL;
const migratorDatabaseUrl = process.env.R2STUDIO_MIGRATOR_DATABASE_URL;
const workerDatabaseUrl = process.env.R2STUDIO_WORKER_DATABASE_URL;
const integrationSkip = !apiBase || !databaseUrl;
const runtimeRoleIntegrationSkip = integrationSkip || !apiDatabaseUrl || !workerDatabaseUrl;
const serviceRoleIntegrationSkip = runtimeRoleIntegrationSkip || !bootstrapDatabaseUrl;
const securityDefinerIntegrationSkip = !databaseUrl || !apiDatabaseUrl || !bootstrapDatabaseUrl || !migratorDatabaseUrl || !workerDatabaseUrl;
const initialMigrationSource = join(process.cwd(), "db", "migrations", "001_initial.sql");
const migrationSourceDirectory = join(process.cwd(), "db", "migrations");
const baselineSeedSource = join(process.cwd(), "db", "seed.sql");
const securityDefinerGuardMigrationSource = join(process.cwd(), "db", "migrations", "017_legacy_security_definer_guard.sql");
const defaultPrivilegeGuardMigrationSource = join(process.cwd(), "db", "migrations", "019_default_privilege_guard.sql");
const migrationChecksumManifestSource = join(process.cwd(), "db", "migrations", "020_migration_checksum_manifest.sql");
const bootstrapAccessBindingMigrationSource = join(process.cwd(), "db", "migrations", "021_bootstrap_access_binding.sql");
const builderAgentId = "00000000-0000-4000-8000-000000000012";
const reviewerAgentId = "00000000-0000-4000-8000-000000000013";
const sharedWorkerWorkspaceRelativePath = `r2studio-integration-${randomUUID()}`;
const sharedWorkerWorkspacePath = join(process.cwd(), "runtime", "agents", sharedWorkerWorkspaceRelativePath);
const integrationControlProfile = {
  id: "integration-runner-profile.v1",
  digest: "a".repeat(64),
  suiteDigest: "b".repeat(64),
  trustLevel: "self_hosted_untrusted" as const
};

function integrationControlProfileReceipt(workspaceFingerprint: string, generation: { generationId: string; contentSha256: string; stageFormatVersion: number }) {
  return {
    verifierKey: "npm.typecheck.v1" as const,
    verifierDefinitionDigest: verifierDefinitionDigest("npm.typecheck.v1")!,
    workspaceFingerprint,
    generation,
    result: { outcome: "pass" as const, exitCode: 0 as const, durationMs: 1, stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "integration control profile baseline pass" }
  };
}

interface AgentSnapshot {
  id: string;
  status: string;
  runtimeType: "deterministic" | "openai_responses" | "codex_cli" | "http";
  heartbeatMode: "task_assigned" | "executive";
  lastHeartbeatAt: Date | null;
  workspacePath: string | null;
  workspaceRootKey: string | null;
  workspaceRelativePath: string | null;
  monthlySpendCents: number;
  allowedTools: string[];
}

interface IntegrationIdentity {
  principalId: string;
  companyId: string;
  token: string;
}

interface AuthenticationFixtures {
  owner: IntegrationIdentity;
  operator: IntegrationIdentity;
  viewer: IntegrationIdentity;
  otherOwner: IntegrationIdentity;
  otherCompanyId: string;
  principalIds: readonly string[];
}

let authenticationFixtures: AuthenticationFixtures | undefined;

before(async () => {
  if (integrationSkip || !databaseUrl) return;
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const otherCompanyId = randomUUID();
  const principalIds: string[] = [];
  try {
    await mkdir(sharedWorkerWorkspacePath, { recursive: true });
    await pool.query("INSERT INTO companies (id, name, mission) VALUES ($1, $2, $3)", [otherCompanyId, `Integration Other Company ${otherCompanyId}`, "인증 tenant 경계를 검증하는 임시 회사입니다."]);
    const owner = await createIntegrationIdentity(pool, COMPANY_ID, "owner", "Integration Owner");
    principalIds.push(owner.principalId);
    const operator = await createIntegrationIdentity(pool, COMPANY_ID, "operator", "Integration Operator");
    principalIds.push(operator.principalId);
    const viewer = await createIntegrationIdentity(pool, COMPANY_ID, "viewer", "Integration Viewer");
    principalIds.push(viewer.principalId);
    const otherOwner = await createIntegrationIdentity(pool, otherCompanyId, "owner", "Integration Other Owner");
    principalIds.push(otherOwner.principalId);
    authenticationFixtures = { owner, operator, viewer, otherOwner, otherCompanyId, principalIds };
  } catch (error: unknown) {
    if (principalIds.length > 0) await pool.query("DELETE FROM auth_principals WHERE id = ANY($1::uuid[])", [principalIds]);
    await pool.query("DELETE FROM companies WHERE id = $1", [otherCompanyId]);
    await rm(sharedWorkerWorkspacePath, { recursive: true, force: true });
    throw error;
  } finally {
    await pool.end();
  }
});

after(async () => {
  const fixtures = authenticationFixtures;
  if (!fixtures || !databaseUrl) return;
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await pool.query("DELETE FROM auth_principals WHERE id = ANY($1::uuid[])", [fixtures.principalIds]);
    await pool.query("DELETE FROM companies WHERE id = $1", [fixtures.otherCompanyId]);
  } finally {
    authenticationFixtures = undefined;
    await pool.end();
    await rm(sharedWorkerWorkspacePath, { recursive: true, force: true });
  }
});

function workspaceCriterion(id = "report-exists", artifactPath = "report.md"): object {
  return { id, description: "등록된 보고서 파일이 workspace 내부에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath } };
}

function executionContract(overrides: Partial<Record<string, unknown>> = {}): object {
  const base = {
    scope: { includePaths: ["."], excludePaths: [], summary: "이 Issue의 수락 조건과 관련된 workspace 파일만 변경한다." },
    allowedTools: ["filesystem", "git", "test"],
    deliveryMode: "evidence_only",
    riskClass: "low",
    budget: { maxIterations: 8, maxRuntimeSeconds: 300, maxCostCents: 10_000, maxFailures: 3, maxExternalActions: 0 },
    stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
    rollbackPlan: { strategy: "git_revert", instructions: "이 Issue가 만든 변경만 되돌린 뒤 verifier를 다시 실행한다." },
    escalationOwner: "Engineering on-call"
  };
  return { ...base, ...overrides };
}

function withExecutionContract(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body) || "executionContract" in body) return body;
  return { ...body, executionContract: executionContract() };
}

/**
 * DB/Worker 통합은 runner HTTP 경계가 아니라 상태 전이와 evidence persistence를
 * 검증한다. artifact 읽기는 Worker 구현이 아닌 runner contract double에 한정한다.
 */
function integrationRunner(options: {
  /** candidate writer를 열지 않고 Worker의 receipt 소비/persistence를 검증하는 test-only source다. */
  resolveCandidateWorkspace?: (pin: CandidateGenerationPin) => string | undefined;
} = {}): RunnerClient {
  const snapshots = new Map<string, {
    workspacePath: string;
    workspace: { rootKey: string; relativePath: string };
    workspaceFingerprint: string;
    contentSha256: string;
  }>();
  return {
    assertAvailable(): void {
      // 이 fixture는 checkout capability preflight를 통과한 runner를 표현한다.
    },
    async preflightReadiness(): Promise<void> {
      // scheduler startup race는 runner-client 단위 테스트에서 다룬다.
    },
    async preflight(): Promise<void> {
      // operation별 capability는 이 test double에서 모두 준비되어 있다.
    },
    async runCodex(_input: RunnerCodexRequest): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(_input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
      return { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "integration command verifier pass" };
    },
    async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
      const startedAt = Date.now();
      try {
        const workspace = await resolveWorkspaceReference(input.workspace);
        if (await fingerprintVerifierWorkspace(workspace.path) !== input.workspaceFingerprint) {
          return workspaceFileError("integration runner staging fingerprint mismatch", startedAt);
        }
        const artifact = await captureVerifierArtifact(workspace.path, input.artifactPath);
        return { outcome: "pass", exitCode: 0, durationMs: Math.max(0, Date.now() - startedAt), stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "integration workspace artifact pass", artifact };
      } catch (error: unknown) {
        if (error instanceof VerifierArtifactError) {
          return { outcome: "fail", exitCode: 1, durationMs: Math.max(0, Date.now() - startedAt), stdoutSha256: sha256(""), stderrSha256: sha256(error.message), outputExcerpt: error.message, artifact: null };
        }
        return workspaceFileError("integration runner artifact error", startedAt);
      }
    },
    async runVerificationBatch(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
      const startedAt = new Date();
      // Reviewer가 DB persistence metadata를 target DTO에 섞으면 실제 runner HTTP의
      // strict schema와 동일하게 이 fixture도 실패시킨다.
      const verificationTarget = runnerVerificationTargetSchema.parse(input.verificationTarget);
      let workspacePath: string;
      let workspaceFingerprint: string;
      let generation: { generationId: string; contentSha256: string; stageFormatVersion: 1 };
      let resolvedVerificationTarget: RunnerResolvedVerificationTarget;
      if (verificationTarget.kind === "stage_pin") {
        const pin = verificationTarget.pin;
        const snapshot = snapshots.get(pin.generationId);
        if (
          !snapshot
          || snapshot.contentSha256 !== pin.contentSha256
          || snapshot.workspaceFingerprint !== pin.workspaceFingerprint
          || snapshot.workspace.rootKey !== pin.workspace.rootKey
          || snapshot.workspace.relativePath !== pin.workspace.relativePath
        ) {
          throw new Error("integration runner가 요청된 Builder generation snapshot을 찾을 수 없습니다.");
        }
        workspacePath = snapshot.workspacePath;
        workspaceFingerprint = snapshot.workspaceFingerprint;
        generation = {
          generationId: pin.generationId,
          contentSha256: pin.contentSha256,
          stageFormatVersion: pin.stageFormatVersion
        };
        resolvedVerificationTarget = { kind: "stage_pin", pin };
      } else if (verificationTarget.kind === "candidate") {
        const pin = verificationTarget.pin;
        const candidateWorkspacePath = options.resolveCandidateWorkspace?.(pin);
        if (!candidateWorkspacePath) throw new Error("integration runner fixture는 허용된 sealed candidate target만 검증할 수 있습니다.");
        const observedWorkspaceFingerprint = await fingerprintVerifierWorkspace(candidateWorkspacePath);
        if (observedWorkspaceFingerprint !== pin.workspaceFingerprint) {
          throw new Error("integration runner fixture의 candidate workspace fingerprint가 sealed pin과 일치하지 않습니다.");
        }
        workspacePath = candidateWorkspacePath;
        workspaceFingerprint = observedWorkspaceFingerprint;
        generation = pin.generation;
        resolvedVerificationTarget = { kind: "candidate", pin };
      } else {
        const targetWorkspace = verificationTarget.workspace;
        const workspace = await resolveWorkspaceReference(targetWorkspace);
        workspacePath = workspace.path;
        workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path);
        generation = {
          generationId: randomUUID(),
          contentSha256: sha256(`integration-generation:${workspaceFingerprint}`),
          stageFormatVersion: 1
        };
        snapshots.set(generation.generationId, {
          workspacePath,
          workspace: targetWorkspace,
          workspaceFingerprint,
          contentSha256: generation.contentSha256
        });
        resolvedVerificationTarget = {
          kind: "stage_pin",
          pin: { ...generation, workspace: targetWorkspace, workspaceFingerprint }
        };
      }
      const results = await Promise.all(input.criteria.map(async (criterion) => {
        if (criterion.verifierKey !== "workspace.file.v1") {
          return { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "integration command verifier pass", artifact: null };
        }
        const resultStartedAt = Date.now();
        try {
          const artifact = await captureVerifierArtifact(workspacePath, criterion.artifactPath);
          return { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "pass", exitCode: 0, durationMs: Math.max(0, Date.now() - resultStartedAt), stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "integration workspace artifact pass", artifact };
        } catch (error: unknown) {
          const message = error instanceof VerifierArtifactError ? error.message : "integration runner artifact error";
          return { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "fail", exitCode: 1, durationMs: Math.max(0, Date.now() - resultStartedAt), stdoutSha256: sha256(""), stderrSha256: sha256(message), outputExcerpt: message, artifact: null };
        }
      }));
      const artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
      return runnerVerificationBatchResultSchema.parse({
        requestId: input.requestId,
        registryDigest: VERIFIER_REGISTRY_DIGEST,
        criteriaContractDigest: input.criteriaContractDigest,
        resolvedVerificationTarget,
        workspaceFingerprint,
        generation,
        controlProfile: integrationControlProfile,
        controlProfileReceipt: integrationControlProfileReceipt(workspaceFingerprint, generation),
        environmentFingerprint: {
          runner: "integration-runner",
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          registryDigest: VERIFIER_REGISTRY_DIGEST,
          verifierImageDigest: "c".repeat(64)
        },
        artifactManifest,
        artifactManifestSha256: sha256(stableJson(artifactManifest)),
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        results
      });
    }
  };
}

function workerWithTestRunner(
  pool: pg.Pool,
  runtime?: LlmRuntime,
  runner: RunnerClient = integrationRunner(),
  trustedCandidateReceiptProvider?: TrustedCandidateReceiptProvider
): CompanyWorker {
  return new CompanyWorker(pool, runtime, runner, trustedCandidateReceiptProvider);
}

function workspaceFileError(message: string, startedAt: number): RunnerWorkspaceFileVerifierResult {
  return { outcome: "error", exitCode: null, durationMs: Math.max(0, Date.now() - startedAt), stdoutSha256: sha256(""), stderrSha256: sha256(message), outputExcerpt: message, artifact: null };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("test evidence에는 JSON 호환 값만 허용됩니다.");
}

test("verification generation pin migration은 nullable legacy 호환 열과 source pointer 제약을 설치한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const [migration, columns, constraints] = await Promise.all([
      pool.query<{ name: string }>("SELECT name FROM schema_migrations WHERE name = '013_verification_generation_pin.sql'"),
      pool.query<{ columnName: string; isNullable: string }>("SELECT column_name AS \"columnName\", is_nullable AS \"isNullable\" FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'issue_verification_runs' AND column_name = ANY($1::text[]) ORDER BY column_name", [["workspace_generation_id", "workspace_generation_content_sha256", "workspace_generation_stage_format_version", "workspace_generation_root_key", "workspace_generation_relative_path"]]),
      pool.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE conname = ANY($1::text[]) ORDER BY conname", [["issue_verification_runs_generation_presence_check", "issue_verification_runs_generation_content_sha256_check", "issue_verification_runs_generation_stage_format_check", "issue_verification_runs_generation_workspace_reference_check", "issues_review_source_verification_run_fk"]])
    ]);
    assert.equal(migration.rowCount, 1);
    assert.deepEqual(columns.rows, [
      { columnName: "workspace_generation_content_sha256", isNullable: "YES" },
      { columnName: "workspace_generation_id", isNullable: "YES" },
      { columnName: "workspace_generation_relative_path", isNullable: "YES" },
      { columnName: "workspace_generation_root_key", isNullable: "YES" },
      { columnName: "workspace_generation_stage_format_version", isNullable: "YES" }
    ]);
    assert.deepEqual(constraints.rows.map((row) => row.conname), [
      "issue_verification_runs_generation_content_sha256_check",
      "issue_verification_runs_generation_presence_check",
      "issue_verification_runs_generation_stage_format_check",
      "issue_verification_runs_generation_workspace_reference_check",
      "issues_review_source_verification_run_fk"
    ]);
  } finally {
    await pool.end();
  }
});

test("candidate verification provenance migration은 target·full pin·image digest를 legacy row와 분리해 저장한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const [migration, columns, constraints] = await Promise.all([
      pool.query<{ name: string }>("SELECT name FROM schema_migrations WHERE name = '014_candidate_verification_provenance.sql'"),
      pool.query<{ columnName: string; isNullable: string }>("SELECT column_name AS \"columnName\", is_nullable AS \"isNullable\" FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'issue_verification_runs' AND column_name = ANY($1::text[]) ORDER BY column_name", [["candidate_provenance", "verification_target_kind", "verifier_image_digest"]]),
      pool.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE conname = ANY($1::text[]) ORDER BY conname", [["issue_verification_runs_candidate_provenance_binding_check", "issue_verification_runs_candidate_provenance_shape_check", "issue_verification_runs_resolved_target_evidence_check", "issue_verification_runs_verification_target_kind_check"]])
    ]);
    assert.equal(migration.rowCount, 1);
    assert.deepEqual(columns.rows, [
      { columnName: "candidate_provenance", isNullable: "YES" },
      { columnName: "verification_target_kind", isNullable: "YES" },
      { columnName: "verifier_image_digest", isNullable: "YES" }
    ]);
    assert.deepEqual(constraints.rows.map((row) => row.conname), [
      "issue_verification_runs_candidate_provenance_binding_check",
      "issue_verification_runs_candidate_provenance_shape_check",
      "issue_verification_runs_resolved_target_evidence_check",
      "issue_verification_runs_verification_target_kind_check"
    ]);
  } finally {
    await pool.end();
  }
});

test("execution contract delivery mode migration은 기존 snapshot digest를 바꾸지 않는 nullable 열을 설치한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const [migration, column, constraint] = await Promise.all([
      pool.query<{ name: string }>("SELECT name FROM schema_migrations WHERE name = '015_execution_contract_delivery_mode.sql'"),
      pool.query<{ columnName: string; isNullable: string; columnDefault: string | null }>("SELECT column_name AS \"columnName\", is_nullable AS \"isNullable\", column_default AS \"columnDefault\" FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'issue_execution_contracts' AND column_name = 'delivery_mode'"),
      pool.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE conname = 'issue_execution_contracts_delivery_mode_check'")
    ]);
    assert.equal(migration.rowCount, 1);
    assert.deepEqual(column.rows, [{ columnName: "delivery_mode", isNullable: "YES", columnDefault: null }]);
    assert.deepEqual(constraint.rows, [{ conname: "issue_execution_contracts_delivery_mode_check" }]);
  } finally {
    await pool.end();
  }
});

test("API readiness는 공개 liveness와 달리 migration·인증·build revision을 함께 확인한다", { skip: integrationSkip }, async () => {
  const health = await fetch(`${apiBase}/api/health`);
  assert.equal(health.status, 200);

  const readiness = await fetch(`${apiBase}/api/ready`);
  assert.equal(readiness.status, 200);
  const body = await readiness.json() as {
    ready: boolean;
    authMode: string;
    buildRevision: string;
    expectedBuildRevision: string | null;
    authUsable: boolean;
    migration: { missing: string[]; unexpected: string[] };
    reasons: string[];
  };
  assert.equal(body.ready, true);
  assert.equal(body.authMode, process.env.R2STUDIO_AUTH_MODE ?? "bootstrap");
  assert.notEqual(body.buildRevision, "development-unverified");
  assert.equal(body.expectedBuildRevision, body.buildRevision);
  if (process.env.R2STUDIO_BUILD_REVISION) assert.equal(body.buildRevision, process.env.R2STUDIO_BUILD_REVISION);
  if (process.env.R2STUDIO_EXPECTED_BUILD_REVISION) assert.equal(body.expectedBuildRevision, process.env.R2STUDIO_EXPECTED_BUILD_REVISION);
  assert.equal(body.authUsable, true);
  assert.deepEqual(body.migration.missing, []);
  assert.deepEqual(body.migration.unexpected, []);
  assert.deepEqual(body.reasons, []);
});

test("보호 API는 Bearer token이 없으면 401, viewer mutation이면 403을 반환하고 세션 역할을 노출한다", { skip: integrationSkip }, async () => {
  const unauthenticated = await fetch(`${apiBase}/api/goals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "무인증 요청", description: "인증 없이 보호된 mutation은 거부되어야 합니다.", acceptanceCriteria: ["401을 반환한다"], ownerAgentId: null, parentGoalId: null, targetAt: null })
  });
  assert.equal(unauthenticated.status, 401);

  const viewerDenied = await fetch(`${apiBase}/api/goals`, {
    method: "POST",
    headers: authenticatedHeaders(currentAuthenticationFixtures().viewer),
    body: JSON.stringify({ title: "Viewer 권한 부족", description: "viewer는 목표를 생성할 수 없어야 합니다.", acceptanceCriteria: ["403을 반환한다"], ownerAgentId: null, parentGoalId: null, targetAt: null })
  });
  assert.equal(viewerDenied.status, 403);

  const viewer = currentAuthenticationFixtures().viewer;
  const viewerSessionResponse = await fetch(`${apiBase}/api/session`, { headers: authenticatedHeaders(viewer) });
  assert.equal(viewerSessionResponse.status, 200);
  const viewerSession = await viewerSessionResponse.json() as { principalId: string; companyId: string; role: string; displayName: string };
  assert.deepEqual(viewerSession, {
    principalId: viewer.principalId,
    companyId: viewer.companyId,
    role: "viewer",
    displayName: "Integration Viewer"
  });

  const [viewerAgents, viewerApprovals, viewerProfiles, operatorProfiles] = await Promise.all([
    fetch(`${apiBase}/api/agents`, { headers: authenticatedHeaders(viewer) }),
    fetch(`${apiBase}/api/approvals`, { headers: authenticatedHeaders(viewer) }),
    fetch(`${apiBase}/api/agents/execution-profiles`, { headers: authenticatedHeaders(viewer) }),
    fetch(`${apiBase}/api/agents/execution-profiles`, { headers: authenticatedHeaders(currentAuthenticationFixtures().operator) })
  ]);
  assert.equal(viewerAgents.status, 403);
  assert.equal(viewerApprovals.status, 403);
  assert.equal(viewerProfiles.status, 403);
  assert.equal(operatorProfiles.status, 200);
  const profiles = await operatorProfiles.json() as Array<{ id: string; allowedTools: string[]; workspaceConfigured: boolean }>;
  const builderProfile = profiles.find((profile) => profile.id === builderAgentId);
  assert.ok(builderProfile);
  assert.ok(Array.isArray(builderProfile.allowedTools));
  assert.equal(typeof builderProfile.workspaceConfigured, "boolean");
});

test("owner는 직원 프롬프트 프로필을 draft·승인·활성화하고 실행 기본 버전을 읽는다", { skip: integrationSkip }, async () => {
  const owner = currentAuthenticationFixtures().owner;
  const initial = await fetch(`${apiBase}/api/agents/${builderAgentId}/prompt-profiles`, { headers: authenticatedHeaders(owner) });
  assert.equal(initial.status, 200);
  const initialProfiles = await initial.json() as Array<{ id: string; version: number; status: string; isActive: boolean }>;
  assert.equal(initialProfiles.filter((profile) => profile.isActive).length, 1);

  const createdResponse = await fetch(`${apiBase}/api/agents/${builderAgentId}/prompt-profiles`, {
    method: "POST",
    headers: { ...authenticatedHeaders(owner), "content-type": "application/json" },
    body: JSON.stringify({ roleTemplateName: "builder-integration-v2", roleTemplateMarkdown: "후보 변경을 만들고 독립 verifier 결과를 기다린다.", agentOverlayMarkdown: "통합 테스트에서만 생성한 overlay다." })
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { id: string; version: number; status: string; contentSha256: string };
  assert.equal(created.status, "draft");
  assert.match(created.contentSha256, /^[0-9a-f]{64}$/);

  const prematureActivation = await fetch(`${apiBase}/api/agents/${builderAgentId}/prompt-profiles/${created.id}/activate`, { method: "POST", headers: { ...authenticatedHeaders(owner), "content-type": "application/json" }, body: "{}" });
  assert.equal(prematureActivation.status, 400);
  const approved = await fetch(`${apiBase}/api/agents/${builderAgentId}/prompt-profiles/${created.id}/approve`, { method: "POST", headers: { ...authenticatedHeaders(owner), "content-type": "application/json" }, body: "{}" });
  assert.equal(approved.status, 200);
  const activated = await fetch(`${apiBase}/api/agents/${builderAgentId}/prompt-profiles/${created.id}/activate`, { method: "POST", headers: { ...authenticatedHeaders(owner), "content-type": "application/json" }, body: "{}" });
  assert.equal(activated.status, 200);

  const agents = await fetch(`${apiBase}/api/agents`, { headers: authenticatedHeaders(owner) });
  assert.equal(agents.status, 200);
  const builder = (await agents.json() as Array<{ id: string; activePromptProfileId: string | null; activePromptProfileVersion: number | null; activePromptProfileDigest: string | null }>).find((agent) => agent.id === builderAgentId);
  assert.equal(builder?.activePromptProfileId, created.id);
  assert.equal(builder?.activePromptProfileVersion, created.version);
  assert.equal(builder?.activePromptProfileDigest, created.contentSha256);
});

test("Inbox는 회사 내 handoff를 순방향 CAS로만 전이하고 교차 tenant를 숨긴다", { skip: integrationSkip }, async () => {
  const issue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Inbox CAS Issue", description: "협업 메시지의 수신 상태를 중복 없이 전이합니다.", acceptanceCriteria: [workspaceCriterion()], priority: 3 });
  try {
    const handoff = await request<{ id: string }>("/api/collaboration-handoffs", "POST", { issueId: issue.id, fromAgentId: builderAgentId, toAgentId: reviewerAgentId, kind: "review", message: "검증 근거를 독립적으로 검토하세요." });
    const delivered = await request<{ status: string; statusVersion: number }>(`/api/agent-inbox/${handoff.id}`, "PATCH", { status: "delivered", expectedStatusVersion: 1 });
    assert.deepEqual(delivered, { status: "delivered", statusVersion: 2 });
    const duplicated = await fetch(`${apiBase}/api/agent-inbox/${handoff.id}`, { method: "PATCH", headers: authenticatedHeaders(), body: JSON.stringify({ status: "delivered", expectedStatusVersion: 1 }) });
    assert.equal(duplicated.status, 409);
    const skipped = await fetch(`${apiBase}/api/agent-inbox/${handoff.id}`, { method: "PATCH", headers: authenticatedHeaders(), body: JSON.stringify({ status: "acted", expectedStatusVersion: 2 }) });
    assert.equal(skipped.status, 409);
    const acknowledged = await request<{ status: string; statusVersion: number }>(`/api/agent-inbox/${handoff.id}`, "PATCH", { status: "acknowledged", expectedStatusVersion: 2 });
    assert.deepEqual(acknowledged, { status: "acknowledged", statusVersion: 3 });
    const acted = await request<{ status: string; statusVersion: number }>(`/api/agent-inbox/${handoff.id}`, "PATCH", { status: "acted", expectedStatusVersion: 3 });
    assert.deepEqual(acted, { status: "acted", statusVersion: 4 });
    const foreign = await fetch(`${apiBase}/api/agent-inbox/${handoff.id}`, { method: "PATCH", headers: authenticatedHeaders(currentAuthenticationFixtures().otherOwner), body: JSON.stringify({ status: "cancelled", expectedStatusVersion: 4 }) });
    assert.equal(foreign.status, 404);
  } finally {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    try { await pool.query("DELETE FROM issues WHERE id = $1", [issue.id]); } finally { await pool.end(); }
  }
});

test("Goal timeline은 빈 Goal과 연결 Issue의 wake·lease·run·budget을 읽기 전용으로 반환한다", { skip: integrationSkip }, async () => {
  const goal = await request<{ id: string }>("/api/goals", "POST", { title: "Timeline Goal", description: "Goal 실행 관찰성 읽기 모델을 검증합니다.", acceptanceCriteria: ["상태를 변경하지 않고 실행 정보를 반환한다."], ownerAgentId: builderAgentId, parentGoalId: null, targetAt: null });
  let issueId: string | undefined;
  try {
    const empty = await request<{ issues: unknown[]; runs: unknown[]; budgets: unknown[] }>(`/api/goals/${goal.id}/timeline`, "GET");
    assert.deepEqual(empty.issues, []); assert.deepEqual(empty.runs, []); assert.deepEqual(empty.budgets, []);
    const issue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: goal.id, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Timeline Issue", description: "lease와 다음 wake를 읽기 모델에서 표시합니다.", acceptanceCriteria: [workspaceCriterion()], priority: 2 });
    issueId = issue.id;
    const timeline = await request<{ issues: Array<{ id: string; status: string; nextEligibleWakeAt: string; leaseExpiresAt: string | null; reviewSourceVerificationRunId: string | null }>; budgets: Array<{ issueId: string; reservedCents: number; runCount: number }> }>(`/api/goals/${goal.id}/timeline`, "GET");
    assert.equal(timeline.issues[0]?.id, issue.id); assert.equal(timeline.issues[0]?.status, "todo"); assert.ok(timeline.issues[0]?.nextEligibleWakeAt); assert.equal(timeline.issues[0]?.leaseExpiresAt, null); assert.equal(timeline.issues[0]?.reviewSourceVerificationRunId, null); assert.equal(timeline.budgets[0]?.issueId, issue.id); assert.equal(timeline.budgets[0]?.reservedCents, 0); assert.equal(timeline.budgets[0]?.runCount, 0);
  } finally {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    try { if (issueId) await pool.query("DELETE FROM issues WHERE id = $1", [issueId]); await pool.query("DELETE FROM goals WHERE id = $1", [goal.id]); } finally { await pool.end(); }
  }
});

test("다른 회사 owner는 현재 회사 resource를 404로 관찰한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  let goalId: string | undefined;
  try {
    const created = await request<{ id: string }>("/api/goals", "POST", {
      title: `교차 회사 목표 ${Date.now()}`,
      description: "다른 회사의 owner가 이 목표를 읽거나 바꾸지 못하는지 검증합니다.",
      acceptanceCriteria: ["교차 tenant 경계가 적용된다"],
      ownerAgentId: null,
      parentGoalId: null,
      targetAt: null
    });
    goalId = created.id;
    const foreignMutation = await fetch(`${apiBase}/api/goals/${goalId}/status`, {
      method: "PATCH",
      headers: authenticatedHeaders(currentAuthenticationFixtures().otherOwner),
      body: JSON.stringify({ status: "paused", comment: "다른 회사의 목표를 변경할 수 없어야 합니다." })
    });
    assert.equal(foreignMutation.status, 404);
  } finally {
    if (goalId) await pool.query("DELETE FROM goals WHERE id = $1", [goalId]);
    await pool.end();
  }
});

test("runtime DB role은 RLS context·foreign write·auth table direct access를 함께 차단한다", { skip: runtimeRoleIntegrationSkip }, async () => {
  if (!databaseUrl || !apiDatabaseUrl || !workerDatabaseUrl) throw new Error("runtime DB role 검증 DSN이 준비되지 않았습니다.");
  const fixtures = currentAuthenticationFixtures();
  const adminPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const apiPool = new pg.Pool({ connectionString: apiDatabaseUrl, max: 1 });
  const workerPool = new pg.Pool({ connectionString: workerDatabaseUrl, max: 1 });
  let foreignIssueId: string | undefined;

  try {
    const foreignIssue = await adminPool.query<{ id: string }>(
      `INSERT INTO issues (company_id, identifier, title, description, acceptance_criteria)
       VALUES ($1, $2, $3, $4, '["RLS indirect relation must remain isolated"]'::jsonb)
       RETURNING id`,
      [
        fixtures.otherCompanyId,
        `RLS-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        "RLS foreign issue",
        "runtime role의 간접 tenant relation 차단을 검증하는 임시 Issue입니다."
      ]
    );
    foreignIssueId = foreignIssue.rows[0]?.id;
    if (!foreignIssueId) throw new Error("RLS foreign issue를 생성하지 못했습니다.");

    const [roles, rlsRelations] = await Promise.all([
      adminPool.query<{ roleName: string; dangerous: boolean; ownsRuntimeObject: boolean }>(
        `SELECT role.rolname AS "roleName",
                role.rolsuper OR role.rolbypassrls OR role.rolcreaterole OR role.rolcreatedb AS dangerous,
                EXISTS (
                  SELECT 1
                  FROM pg_class relation
                  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
                  WHERE namespace.nspname = 'public'
                    AND relation.relkind IN ('r', 'p', 'S')
                    AND relation.relowner = role.oid
                ) AS "ownsRuntimeObject"
         FROM pg_roles role
         WHERE role.rolname IN ('r2studio_api', 'r2studio_worker')
         ORDER BY role.rolname`
      ),
      adminPool.query<{ relationName: string; rowSecurity: boolean }>(
        `SELECT relation.relname AS "relationName", relation.relrowsecurity AS "rowSecurity"
         FROM pg_class relation
         JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'public'
           AND relation.relname = ANY($1::text[])
         ORDER BY relation.relname`,
        [[
          "activity_events",
          "agent_execution_locks",
          "agent_skill_assignments",
          "agents",
          "approvals",
          "audit_events",
          "companies",
          "departments",
          "goals",
          "heartbeat_runs",
          "issue_acceptance_criteria",
          "issue_checkpoints",
          "issue_comments",
          "issue_dependencies",
          "issue_execution_contracts",
          "issue_verification_results",
          "issue_verification_runs",
          "issues",
          "memory_proposals",
          "projects",
          "skills",
          "task_checkpoints",
          "tasks",
          "wiki_pages",
          "work_products"
        ]]
      )
    ]);

    assert.deepEqual(roles.rows, [
      { roleName: "r2studio_api", dangerous: false, ownsRuntimeObject: false },
      { roleName: "r2studio_worker", dangerous: false, ownsRuntimeObject: false }
    ]);
    assert.equal(rlsRelations.rowCount, 25);
    assert.deepEqual(rlsRelations.rows.map((relation) => relation.rowSecurity), Array(25).fill(true));

    await assert.rejects(
      apiPool.query("SELECT token_hash FROM api_access_tokens LIMIT 1"),
      isPostgresPermissionDenied
    );
    await assert.rejects(
      workerPool.query("SELECT token_hash FROM api_access_tokens LIMIT 1"),
      isPostgresPermissionDenied
    );

    const apiClient = await apiPool.connect();
    try {
      const missingContext = await apiClient.query<{ id: string }>("SELECT id FROM companies WHERE id = $1", [COMPANY_ID]);
      assert.deepEqual(missingContext.rows, []);

      await apiClient.query("BEGIN");
      try {
        await setRuntimeTenantContext(apiClient, COMPANY_ID, "api");
        const ownCompany = await apiClient.query<{ id: string }>("SELECT id FROM companies WHERE id = $1", [COMPANY_ID]);
        assert.deepEqual(ownCompany.rows, [{ id: COMPANY_ID }]);

        await apiClient.query("SAVEPOINT foreign_direct_write");
        await assert.rejects(
          apiClient.query(
            "INSERT INTO goals (company_id, title, description) VALUES ($1, $2, $3)",
            [fixtures.otherCompanyId, "RLS foreign goal", "현재 tenant context로 다른 회사 goal을 생성할 수 없어야 합니다."]
          ),
          isPostgresPermissionDenied
        );
        await apiClient.query("ROLLBACK TO SAVEPOINT foreign_direct_write");

        await apiClient.query("SAVEPOINT foreign_indirect_write");
        await assert.rejects(
          apiClient.query(
            "INSERT INTO issue_comments (issue_id, actor_type, body_markdown) VALUES ($1, 'system', $2)",
            [foreignIssueId, "현재 tenant context로 다른 회사 Issue에 comment를 남길 수 없어야 합니다."]
          ),
          isPostgresPermissionDenied
        );
        await apiClient.query("ROLLBACK TO SAVEPOINT foreign_indirect_write");
        await apiClient.query("COMMIT");
      } catch (error: unknown) {
        await apiClient.query("ROLLBACK").catch(() => undefined);
        throw error;
      }

      // `set_config(..., true)`가 transaction을 넘어 다음 pooled request에 남지 않아야 한다.
      const resetAfterCommit = await apiClient.query<{ id: string }>("SELECT id FROM companies WHERE id = $1", [COMPANY_ID]);
      assert.deepEqual(resetAfterCommit.rows, []);
    } finally {
      apiClient.release();
    }

    const workerClient = await workerPool.connect();
    try {
      await workerClient.query("BEGIN");
      try {
        await setRuntimeTenantContext(workerClient, fixtures.otherCompanyId, "worker");
        const foreignWorkerScope = await workerClient.query<{ id: string }>("SELECT id FROM companies WHERE id = $1", [fixtures.otherCompanyId]);
        assert.deepEqual(foreignWorkerScope.rows, []);

        await setRuntimeTenantContext(workerClient, COMPANY_ID, "worker");
        const ownWorkerScope = await workerClient.query<{ id: string }>("SELECT id FROM companies WHERE id = $1", [COMPANY_ID]);
        assert.deepEqual(ownWorkerScope.rows, [{ id: COMPANY_ID }]);
        await workerClient.query("COMMIT");
      } catch (error: unknown) {
        await workerClient.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } finally {
      workerClient.release();
    }
  } finally {
    if (foreignIssueId) await adminPool.query("DELETE FROM issues WHERE id = $1", [foreignIssueId]);
    await Promise.all([adminPool.end(), apiPool.end(), workerPool.end()]);
  }
});

test("service DB role topology와 startup gate는 상속·직접 auth ACL drift를 fail-closed 한다", { skip: serviceRoleIntegrationSkip }, async () => {
  if (!databaseUrl || !apiDatabaseUrl || !workerDatabaseUrl || !bootstrapDatabaseUrl) {
    throw new Error("service DB role 검증 DSN이 준비되지 않았습니다.");
  }
  const adminPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const apiPool = new pg.Pool({ connectionString: apiDatabaseUrl, max: 1 });
  const workerPool = new pg.Pool({ connectionString: workerDatabaseUrl, max: 1 });
  const bootstrapPool = new pg.Pool({ connectionString: bootstrapDatabaseUrl, max: 1 });
  const probeRole = `r2studio_integration_${randomUUID().replaceAll("-", "")}`;
  let probeRoleCreated = false;
  let probeRoleGranted = false;
  let authTableGrantAdded = false;

  try {
    const topology = await adminPool.query<{
      adminOption: boolean;
      grantedRoleName: string;
      inheritOption: boolean;
      memberRoleName: string;
      setOption: boolean;
    }>(
      `SELECT member_role.rolname AS "memberRoleName",
              granted_role.rolname AS "grantedRoleName",
              membership.admin_option AS "adminOption",
              membership.inherit_option AS "inheritOption",
              membership.set_option AS "setOption"
       FROM pg_auth_members membership
       JOIN pg_roles member_role ON member_role.oid = membership.member
       JOIN pg_roles granted_role ON granted_role.oid = membership.roleid
       WHERE member_role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
          OR granted_role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
       ORDER BY "memberRoleName", "grantedRoleName"`
    );
    assert.deepEqual(topology.rows, [
      { memberRoleName: "r2studio_migrator", grantedRoleName: "r2studio_schema_owner", adminOption: false, inheritOption: false, setOption: true },
      { memberRoleName: "r2studio_schema_owner", grantedRoleName: "r2studio_auth_owner", adminOption: false, inheritOption: false, setOption: true }
    ]);

    const roles = await adminPool.query<{
      hasRuntimeMembership: boolean;
      roleName: string;
      unsafeAttribute: boolean;
      unsafeDatabaseOrSchemaPrivilege: boolean;
    }>(
      `SELECT role.rolname AS "roleName",
              role.rolsuper OR role.rolbypassrls OR role.rolcreaterole OR role.rolcreatedb OR role.rolreplication OR role.rolinherit AS "unsafeAttribute",
              EXISTS (
                SELECT 1
                FROM pg_auth_members membership
                WHERE membership.member = role.oid OR membership.roleid = role.oid
              ) AS "hasRuntimeMembership",
              EXISTS (
                SELECT 1
                FROM pg_namespace namespace
                WHERE namespace.nspname = 'public'
                  AND (namespace.nspowner = role.oid OR has_schema_privilege(role.oid, namespace.oid, 'CREATE'))
              )
              OR EXISTS (
                SELECT 1
                FROM pg_database database
                WHERE database.datname = current_database()
                  AND (
                    database.datdba = role.oid
                    OR has_database_privilege(role.oid, database.oid, 'CREATE')
                    OR has_database_privilege(role.oid, database.oid, 'TEMPORARY')
                  )
              ) AS "unsafeDatabaseOrSchemaPrivilege"
       FROM pg_roles role
       WHERE role.rolname IN ('r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
       ORDER BY role.rolname`
    );
    assert.deepEqual(roles.rows, [
      { roleName: "r2studio_api", unsafeAttribute: false, hasRuntimeMembership: false, unsafeDatabaseOrSchemaPrivilege: false },
      { roleName: "r2studio_bootstrap", unsafeAttribute: false, hasRuntimeMembership: false, unsafeDatabaseOrSchemaPrivilege: false },
      { roleName: "r2studio_worker", unsafeAttribute: false, hasRuntimeMembership: false, unsafeDatabaseOrSchemaPrivilege: false }
    ]);

    await Promise.all([
      assert.doesNotReject(() => assertRuntimeDatabaseRole(apiPool!, "r2studio_api")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(workerPool!, "r2studio_worker")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(bootstrapPool!, "r2studio_bootstrap"))
    ]);

    await adminPool.query(`CREATE ROLE ${quotePostgresIdentifier(probeRole)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT`);
    probeRoleCreated = true;
    await adminPool.query(`GRANT ${quotePostgresIdentifier(probeRole)} TO r2studio_api WITH ADMIN FALSE, INHERIT FALSE, SET TRUE`);
    probeRoleGranted = true;
    await assert.rejects(
      assertRuntimeDatabaseRole(apiPool, "r2studio_api"),
      /membership=true/u
    );
    await adminPool.query(`REVOKE ${quotePostgresIdentifier(probeRole)} FROM r2studio_api`);
    probeRoleGranted = false;

    await adminPool.query("GRANT SELECT ON public.api_access_tokens TO r2studio_api");
    authTableGrantAdded = true;
    await assert.rejects(
      assertRuntimeDatabaseRole(apiPool, "r2studio_api"),
      /authTablePrivilege=true/u
    );
    await adminPool.query("REVOKE SELECT ON public.api_access_tokens FROM r2studio_api");
    authTableGrantAdded = false;
    await assert.doesNotReject(() => assertRuntimeDatabaseRole(apiPool, "r2studio_api"));
  } finally {
    if (authTableGrantAdded) await adminPool.query("REVOKE SELECT ON public.api_access_tokens FROM r2studio_api").catch(() => undefined);
    if (probeRoleGranted) await adminPool.query(`REVOKE ${quotePostgresIdentifier(probeRole)} FROM r2studio_api`).catch(() => undefined);
    if (probeRoleCreated) await adminPool.query(`DROP ROLE ${quotePostgresIdentifier(probeRole)}`).catch(() => undefined);
    await Promise.all([adminPool.end(), apiPool.end(), workerPool.end(), bootstrapPool.end()]);
  }
});

test("016 auth helper ACL과 legacy PUBLIC·NULL ACL SECURITY DEFINER는 isolated PostgreSQL에서 ownership 전환·017·runtime startup을 fail-closed 한다", { skip: securityDefinerIntegrationSkip }, async () => {
  if (!databaseUrl || !apiDatabaseUrl || !workerDatabaseUrl || !bootstrapDatabaseUrl || !migratorDatabaseUrl) {
    throw new Error("Security Definer guard 검증 DSN이 준비되지 않았습니다.");
  }
  const suffix = randomUUID().replaceAll("-", "");
  const isolatedDatabaseName = `r2studio_secdef_${suffix}`;
  const isolatedAdminDatabaseUrl = databaseUrlForDatabase(databaseUrl, isolatedDatabaseName);
  const isolatedApiDatabaseUrl = databaseUrlForDatabase(apiDatabaseUrl, isolatedDatabaseName);
  const isolatedBootstrapDatabaseUrl = databaseUrlForDatabase(bootstrapDatabaseUrl, isolatedDatabaseName);
  const isolatedMigratorDatabaseUrl = databaseUrlForDatabase(migratorDatabaseUrl, isolatedDatabaseName);
  const isolatedWorkerDatabaseUrl = databaseUrlForDatabase(workerDatabaseUrl, isolatedDatabaseName);
  const maintenancePool = new pg.Pool({ connectionString: databaseUrlForDatabase(databaseUrl, "postgres"), max: 1 });
  const foreignCompanyId = randomUUID();
  const defaultAclFunctionName = `r2sd_def_default_${suffix}`;
  const explicitPublicAclFunctionName = `r2sd_def_public_${suffix}`;
  const authRepairMigrationName = `999_security_definer_auth_acl_repair_${suffix}.sql`;
  const guardMigrationName = `999_security_definer_guard_${suffix}.sql`;
  let adminPool: pg.Pool | undefined;
  let apiPool: pg.Pool | undefined;
  let bootstrapPool: pg.Pool | undefined;
  let migratorPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let migrationDirectory: string | undefined;
  let officialMigrationDirectory: string | undefined;
  let isolatedDatabaseCreated = false;
  let authPublicExecuteGranted = false;
  let defaultFunctionCreated = false;
  let explicitFunctionCreated = false;

  try {
    await maintenancePool.query(`CREATE DATABASE ${quotePostgresIdentifier(isolatedDatabaseName)}`);
    isolatedDatabaseCreated = true;
    await runBootstrapDatabaseRoles({
      adminDatabaseUrl: isolatedAdminDatabaseUrl,
      apiDatabaseUrl: isolatedApiDatabaseUrl,
      bootstrapDatabaseUrl: isolatedBootstrapDatabaseUrl,
      migratorDatabaseUrl: isolatedMigratorDatabaseUrl,
      workerDatabaseUrl: isolatedWorkerDatabaseUrl
    });
    adminPool = new pg.Pool({ connectionString: isolatedAdminDatabaseUrl, max: 1 });
    apiPool = new pg.Pool({ connectionString: isolatedApiDatabaseUrl, max: 1 });
    bootstrapPool = new pg.Pool({ connectionString: isolatedBootstrapDatabaseUrl, max: 1 });
    migratorPool = new pg.Pool({ connectionString: isolatedMigratorDatabaseUrl, max: 1 });
    workerPool = new pg.Pool({ connectionString: isolatedWorkerDatabaseUrl, max: 1 });

    await initializeSecurityDefinerDatabase(migratorPool);
    migrationDirectory = await mkdtemp(join(tmpdir(), "r2studio-security-definer-"));
    await copyMigrationsThrough017(migrationDirectory);
    await applyMigrations(migratorPool, migrationDirectory, () => undefined);

    // fresh 016은 auth owner helper를 PUBLIC 없이 필요한 runtime role에만 정확히 준다.
    await assertExactAuthSecurityDefinerAcls(adminPool);
    await grantPublicExecuteOnAuthSecurityDefiners(adminPool);
    authPublicExecuteGranted = true;

    // 이미 잘못 적용된 초기 016 volume은 017의 알려진 좁은 repair로만 복구한다.
    await copyFile(securityDefinerGuardMigrationSource, join(migrationDirectory, authRepairMigrationName));
    await applyMigrations(migratorPool, migrationDirectory, () => undefined);
    authPublicExecuteGranted = false;
    await assertExactAuthSecurityDefinerAcls(adminPool);
    const authRepairMarker = await adminPool.query<{ count: string }>(
      "SELECT count(*)::TEXT AS count FROM schema_migrations WHERE name = $1",
      [authRepairMigrationName]
    );
    assert.equal(authRepairMarker.rows[0]?.count, "1");

    await adminPool.query("INSERT INTO public.companies (id, name, mission) VALUES ($1, $2, $3)", [foreignCompanyId, `Security Definer Other Company ${foreignCompanyId}`, "legacy SECURITY DEFINER RLS bypass를 재현한다."]);
    await createLegacySecurityDefinerFunction(adminPool, defaultAclFunctionName, foreignCompanyId, false);
    defaultFunctionCreated = true;
    await createLegacySecurityDefinerFunction(adminPool, explicitPublicAclFunctionName, foreignCompanyId, true);
    explicitFunctionCreated = true;
    await assertLegacySecurityDefinerAcls(adminPool, defaultAclFunctionName, explicitPublicAclFunctionName);

    const apiClient = await apiPool.connect();
    try {
      await apiClient.query("BEGIN");
      try {
        await setRuntimeTenantContext(apiClient, COMPANY_ID, "api");
        const leaked = await apiClient.query<{ companyId: string }>(
          `SELECT public.${quotePostgresIdentifier(defaultAclFunctionName)}()::TEXT AS "companyId"`
        );
        assert.deepEqual(leaked.rows, [{ companyId: foreignCompanyId }]);
        await apiClient.query("COMMIT");
      } catch (error: unknown) {
        await apiClient.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } finally {
      apiClient.release();
    }

    await copyFile(securityDefinerGuardMigrationSource, join(migrationDirectory, guardMigrationName));
    await assert.rejects(
      applyMigrations(migratorPool, migrationDirectory, () => undefined),
      /017은 allowlist 밖 public SECURITY DEFINER/u
    );
    const markerAfterFailure = await adminPool.query<{ count: string }>(
      "SELECT count(*)::TEXT AS count FROM schema_migrations WHERE name = $1",
      [guardMigrationName]
    );
    assert.equal(markerAfterFailure.rows[0]?.count, "0");

    await adminPool.query(`DROP FUNCTION public.${quotePostgresIdentifier(defaultAclFunctionName)}()`);
    defaultFunctionCreated = false;
    await adminPool.query(`DROP FUNCTION public.${quotePostgresIdentifier(explicitPublicAclFunctionName)}()`);
    explicitFunctionCreated = false;

    // 이 테스트의 999 migration은 기존 volume의 legacy definer를 재현하는 fixture다.
    // 020 이후에는 manifest 밖 marker를 의도적으로 거부하므로, 공식 018·019만 별도
    // source directory에서 적용해 runtime guard의 후속 allowlist를 검증한다.
    officialMigrationDirectory = await mkdtemp(join(tmpdir(), "r2studio-security-definer-official-"));
    await copyMigrationsThrough019(officialMigrationDirectory);
    await applyMigrations(migratorPool, officialMigrationDirectory, () => undefined);
    await Promise.all([
      assert.doesNotReject(() => assertRuntimeDatabaseRole(apiPool!, "r2studio_api")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(workerPool!, "r2studio_worker")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(bootstrapPool!, "r2studio_bootstrap"))
    ]);

    await createLegacySecurityDefinerFunction(adminPool, defaultAclFunctionName, foreignCompanyId, false);
    defaultFunctionCreated = true;
    await createLegacySecurityDefinerFunction(adminPool, explicitPublicAclFunctionName, foreignCompanyId, true);
    explicitFunctionCreated = true;
    await Promise.all([
      assert.rejects(assertRuntimeDatabaseRole(apiPool!, "r2studio_api"), /SECURITY DEFINER/u),
      assert.rejects(assertRuntimeDatabaseRole(workerPool!, "r2studio_worker"), /SECURITY DEFINER/u),
      assert.rejects(assertRuntimeDatabaseRole(bootstrapPool!, "r2studio_bootstrap"), /SECURITY DEFINER/u)
    ]);
    await assert.rejects(
      runBootstrapDatabaseRoles({
        adminDatabaseUrl: isolatedAdminDatabaseUrl,
        apiDatabaseUrl: isolatedApiDatabaseUrl,
        bootstrapDatabaseUrl: isolatedBootstrapDatabaseUrl,
        migratorDatabaseUrl: isolatedMigratorDatabaseUrl,
        workerDatabaseUrl: isolatedWorkerDatabaseUrl
      }),
      /SECURITY DEFINER/u
    );

    await adminPool.query(`DROP FUNCTION public.${quotePostgresIdentifier(defaultAclFunctionName)}()`);
    defaultFunctionCreated = false;
    await adminPool.query(`DROP FUNCTION public.${quotePostgresIdentifier(explicitPublicAclFunctionName)}()`);
    explicitFunctionCreated = false;
    await Promise.all([
      assert.doesNotReject(() => assertRuntimeDatabaseRole(apiPool!, "r2studio_api")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(workerPool!, "r2studio_worker")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(bootstrapPool!, "r2studio_bootstrap"))
    ]);
  } finally {
    if (authPublicExecuteGranted && adminPool) await restoreAuthSecurityDefinerAcl(adminPool).catch(() => undefined);
    if (defaultFunctionCreated && adminPool) {
      await adminPool.query(`DROP FUNCTION IF EXISTS public.${quotePostgresIdentifier(defaultAclFunctionName)}()`).catch(() => undefined);
    }
    if (explicitFunctionCreated && adminPool) {
      await adminPool.query(`DROP FUNCTION IF EXISTS public.${quotePostgresIdentifier(explicitPublicAclFunctionName)}()`).catch(() => undefined);
    }
    if (officialMigrationDirectory) await rm(officialMigrationDirectory, { recursive: true, force: true });
    if (migrationDirectory) await rm(migrationDirectory, { recursive: true, force: true });
    if (workerPool) await workerPool.end();
    if (migratorPool) await migratorPool.end();
    if (bootstrapPool) await bootstrapPool.end();
    if (apiPool) await apiPool.end();
    if (adminPool) await adminPool.end();
    if (isolatedDatabaseCreated) {
      await maintenancePool.query(`DROP DATABASE IF EXISTS ${quotePostgresIdentifier(isolatedDatabaseName)}`).catch(() => undefined);
    }
    await maintenancePool.end();
  }
});

test("020 migration checksum manifest와 021 bootstrap binding은 과거 SQL 변조와 foreign bootstrap을 fail-closed한다", { skip: securityDefinerIntegrationSkip }, async () => {
  if (!databaseUrl || !apiDatabaseUrl || !bootstrapDatabaseUrl || !migratorDatabaseUrl || !workerDatabaseUrl) {
    throw new Error("migration checksum 검증 DSN이 준비되지 않았습니다.");
  }
  const suffix = randomUUID().replaceAll("-", "");
  const isolatedDatabaseName = `r2studio_migration_hash_${suffix}`;
  const isolatedAdminDatabaseUrl = databaseUrlForDatabase(databaseUrl, isolatedDatabaseName);
  const isolatedApiDatabaseUrl = databaseUrlForDatabase(apiDatabaseUrl, isolatedDatabaseName);
  const isolatedBootstrapDatabaseUrl = databaseUrlForDatabase(bootstrapDatabaseUrl, isolatedDatabaseName);
  const isolatedMigratorDatabaseUrl = databaseUrlForDatabase(migratorDatabaseUrl, isolatedDatabaseName);
  const isolatedWorkerDatabaseUrl = databaseUrlForDatabase(workerDatabaseUrl, isolatedDatabaseName);
  const maintenancePool = new pg.Pool({ connectionString: databaseUrlForDatabase(databaseUrl, "postgres"), max: 1 });
  let adminPool: pg.Pool | undefined;
  let bootstrapPool: pg.Pool | undefined;
  let migratorPool: pg.Pool | undefined;
  let migrationDirectory: string | undefined;
  let isolatedDatabaseCreated = false;

  try {
    await maintenancePool.query(`CREATE DATABASE ${quotePostgresIdentifier(isolatedDatabaseName)}`);
    isolatedDatabaseCreated = true;
    await runBootstrapDatabaseRoles({
      adminDatabaseUrl: isolatedAdminDatabaseUrl,
      apiDatabaseUrl: isolatedApiDatabaseUrl,
      bootstrapDatabaseUrl: isolatedBootstrapDatabaseUrl,
      migratorDatabaseUrl: isolatedMigratorDatabaseUrl,
      workerDatabaseUrl: isolatedWorkerDatabaseUrl
    });
    adminPool = new pg.Pool({ connectionString: isolatedAdminDatabaseUrl, max: 1 });
    bootstrapPool = new pg.Pool({ connectionString: isolatedBootstrapDatabaseUrl, max: 1 });
    migratorPool = new pg.Pool({ connectionString: isolatedMigratorDatabaseUrl, max: 1 });
    await initializeSecurityDefinerDatabase(migratorPool);

    migrationDirectory = await mkdtemp(join(tmpdir(), "r2studio-migration-checksum-"));
    await copyFile(initialMigrationSource, join(migrationDirectory, "001_initial.sql"));
    await copyMigrationsThrough019(migrationDirectory);
    await applyMigrations(migratorPool, migrationDirectory, () => undefined);

    const tamperedMigrationPath = join(migrationDirectory, "019_default_privilege_guard.sql");
    const originalMigration = await readFile(tamperedMigrationPath, "utf8");
    await writeFile(tamperedMigrationPath, `${originalMigration}\n-- integration tamper fixture\n`, "utf8");
    await copyFile(migrationChecksumManifestSource, join(migrationDirectory, "020_migration_checksum_manifest.sql"));

    await assert.rejects(
      applyMigrations(migratorPool, migrationDirectory, () => undefined),
      /migration_checksum_mismatch: 019_default_privilege_guard.sql/u
    );
    const failedTransition = await adminPool.query<{ markerCount: string; checksumColumnCount: string }>(
      `SELECT (SELECT count(*)::TEXT FROM schema_migrations WHERE name = '020_migration_checksum_manifest.sql') AS "markerCount",
              (SELECT count(*)::TEXT
                 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'schema_migrations' AND column_name = 'checksum') AS "checksumColumnCount"`
    );
    assert.deepEqual(failedTransition.rows, [{ markerCount: "0", checksumColumnCount: "0" }]);

    await writeFile(tamperedMigrationPath, originalMigration, "utf8");
    assert.deepEqual(await applyMigrations(migratorPool, migrationDirectory, () => undefined), ["020_migration_checksum_manifest.sql"]);

    const expected = await listMigrationManifest(migrationDirectory);
    const stored = await adminPool.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations ORDER BY name");
    assert.deepEqual(stored.rows, expected.map(({ name, checksum }) => ({ name, checksum })));

    await copyFile(bootstrapAccessBindingMigrationSource, join(migrationDirectory, "021_bootstrap_access_binding.sql"));
    assert.deepEqual(await applyMigrations(migratorPool, migrationDirectory, () => undefined), ["021_bootstrap_access_binding.sql"]);
    const foreignCompanyId = randomUUID();
    await adminPool.query("INSERT INTO companies (id, name, mission) VALUES ($1, $2, $3)", [foreignCompanyId, `Foreign bootstrap ${foreignCompanyId}`, "bootstrap binding이 foreign tenant token 생성을 막아야 한다."]);

    const allowed = await bootstrapPool.query<{ companyId: string }>(
      `SELECT company_id AS "companyId"
         FROM r2studio_ensure_bootstrap_access_token($1, $2, $3, $4, $5, $6, $7)`,
      [sha256(`bootstrap-${suffix}`), COMPANY_ID, "local-owner", "Local Owner", "human", "owner", "bootstrap"]
    );
    assert.deepEqual(allowed.rows, [{ companyId: COMPANY_ID }]);

    const replacementToken = `replacement-bootstrap-${suffix}`;
    assert.deepEqual(await rotateBootstrapAccessToken(adminPool, replacementToken), { revokedTokenCount: 1 });
    const tokenStatuses = await adminPool.query<{ status: string; tokenHash: string }>(
      `SELECT token_hash AS "tokenHash", status
         FROM api_access_tokens
        WHERE label = 'bootstrap'
        ORDER BY token_hash`
    );
    assert.deepEqual(tokenStatuses.rows, [
      { tokenHash: sha256(`bootstrap-${suffix}`), status: "revoked" },
      { tokenHash: sha256(replacementToken), status: "active" }
    ].sort((left, right) => left.tokenHash.localeCompare(right.tokenHash)));
    await assert.rejects(
      bootstrapPool.query(
        `SELECT *
           FROM r2studio_ensure_bootstrap_access_token($1, $2, $3, $4, $5, $6, $7)`,
        [sha256(`bootstrap-${suffix}`), COMPANY_ID, "local-owner", "Local Owner", "human", "owner", "bootstrap"]
      ),
      /revoked 또는 만료된 bootstrap token/u
    );
    const replacement = await bootstrapPool.query<{ companyId: string }>(
      `SELECT company_id AS "companyId"
         FROM r2studio_ensure_bootstrap_access_token($1, $2, $3, $4, $5, $6, $7)`,
      [sha256(replacementToken), COMPANY_ID, "local-owner", "Local Owner", "human", "owner", "bootstrap"]
    );
    assert.deepEqual(replacement.rows, [{ companyId: COMPANY_ID }]);
    assert.deepEqual(await revokeBootstrapAccessTokens(adminPool), { revokedTokenCount: 1 });
    await assert.rejects(
      bootstrapPool.query(
        `SELECT *
           FROM r2studio_ensure_bootstrap_access_token($1, $2, $3, $4, $5, $6, $7)`,
        [sha256(replacementToken), COMPANY_ID, "local-owner", "Local Owner", "human", "owner", "bootstrap"]
      ),
      /revoked 또는 만료된 bootstrap token/u
    );
    await assert.rejects(
      bootstrapPool.query(
        `SELECT *
           FROM r2studio_ensure_bootstrap_access_token($1, $2, $3, $4, $5, $6, $7)`,
        [sha256(`foreign-bootstrap-${suffix}`), foreignCompanyId, "foreign-owner", "Foreign Owner", "human", "owner", "bootstrap"]
      ),
      /관리자 bootstrap binding과 일치하지 않습니다/u
    );
    const foreignPrincipal = await adminPool.query<{ count: string }>(
      "SELECT count(*)::TEXT AS count FROM auth_principals WHERE subject = 'foreign-owner'"
    );
    assert.equal(foreignPrincipal.rows[0]?.count, "0");
  } finally {
    if (migrationDirectory) await rm(migrationDirectory, { recursive: true, force: true });
    if (migratorPool) await migratorPool.end();
    if (bootstrapPool) await bootstrapPool.end();
    if (adminPool) await adminPool.end();
    if (isolatedDatabaseCreated) {
      await maintenancePool.query(`DROP DATABASE IF EXISTS ${quotePostgresIdentifier(isolatedDatabaseName)}`).catch(() => undefined);
    }
    await maintenancePool.end();
  }
});

test("019 default privilege guard는 implicit PUBLIC과 runtime default grant를 isolated PostgreSQL에서 fail-closed 한다", { skip: securityDefinerIntegrationSkip }, async () => {
  if (!databaseUrl || !apiDatabaseUrl || !bootstrapDatabaseUrl || !migratorDatabaseUrl || !workerDatabaseUrl) {
    throw new Error("default privilege guard 검증 DSN이 준비되지 않았습니다.");
  }
  const suffix = randomUUID().replaceAll("-", "");
  const isolatedDatabaseName = `r2studio_default_acl_${suffix}`;
  const isolatedAdminDatabaseUrl = databaseUrlForDatabase(databaseUrl, isolatedDatabaseName);
  const isolatedApiDatabaseUrl = databaseUrlForDatabase(apiDatabaseUrl, isolatedDatabaseName);
  const isolatedBootstrapDatabaseUrl = databaseUrlForDatabase(bootstrapDatabaseUrl, isolatedDatabaseName);
  const isolatedMigratorDatabaseUrl = databaseUrlForDatabase(migratorDatabaseUrl, isolatedDatabaseName);
  const isolatedWorkerDatabaseUrl = databaseUrlForDatabase(workerDatabaseUrl, isolatedDatabaseName);
  const maintenancePool = new pg.Pool({ connectionString: databaseUrlForDatabase(databaseUrl, "postgres"), max: 1 });
  const guardMigrationName = `999_default_privilege_guard_${suffix}.sql`;
  const tableProbeName = `r2default_table_${suffix}`;
  const functionProbeName = `r2default_function_${suffix}`;
  let adminPool: pg.Pool | undefined;
  let apiPool: pg.Pool | undefined;
  let bootstrapPool: pg.Pool | undefined;
  let migratorPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let migrationDirectory: string | undefined;
  let isolatedDatabaseCreated = false;
  let runtimeDefaultGrantAdded = false;
  let publicFunctionDefaultGranted = false;
  let tableProbeCreated = false;
  let functionProbeCreated = false;

  try {
    await maintenancePool.query(`CREATE DATABASE ${quotePostgresIdentifier(isolatedDatabaseName)}`);
    isolatedDatabaseCreated = true;
    await runBootstrapDatabaseRoles({
      adminDatabaseUrl: isolatedAdminDatabaseUrl,
      apiDatabaseUrl: isolatedApiDatabaseUrl,
      bootstrapDatabaseUrl: isolatedBootstrapDatabaseUrl,
      migratorDatabaseUrl: isolatedMigratorDatabaseUrl,
      workerDatabaseUrl: isolatedWorkerDatabaseUrl
    });
    adminPool = new pg.Pool({ connectionString: isolatedAdminDatabaseUrl, max: 1 });
    apiPool = new pg.Pool({ connectionString: isolatedApiDatabaseUrl, max: 1 });
    bootstrapPool = new pg.Pool({ connectionString: isolatedBootstrapDatabaseUrl, max: 1 });
    migratorPool = new pg.Pool({ connectionString: isolatedMigratorDatabaseUrl, max: 1 });
    workerPool = new pg.Pool({ connectionString: isolatedWorkerDatabaseUrl, max: 1 });

    await initializeSecurityDefinerDatabase(migratorPool);
    migrationDirectory = await mkdtemp(join(tmpdir(), "r2studio-default-privilege-"));
    await copyMigrationsThrough018(migrationDirectory);
    await applyMigrations(migratorPool, migrationDirectory, () => undefined);

    await adminPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner IN SCHEMA public GRANT SELECT ON TABLES TO r2studio_api");
    runtimeDefaultGrantAdded = true;
    await Promise.all([
      assert.rejects(assertRuntimeDatabaseRole(apiPool, "r2studio_api"), /default ACL/u),
      assert.rejects(assertRuntimeDatabaseRole(workerPool, "r2studio_worker"), /default ACL/u),
      assert.rejects(assertRuntimeDatabaseRole(bootstrapPool, "r2studio_bootstrap"), /default ACL/u)
    ]);
    await assert.rejects(
      runBootstrapDatabaseRoles({
        adminDatabaseUrl: isolatedAdminDatabaseUrl,
        apiDatabaseUrl: isolatedApiDatabaseUrl,
        bootstrapDatabaseUrl: isolatedBootstrapDatabaseUrl,
        migratorDatabaseUrl: isolatedMigratorDatabaseUrl,
        workerDatabaseUrl: isolatedWorkerDatabaseUrl
      }),
      /default ACL/u
    );

    await copyFile(defaultPrivilegeGuardMigrationSource, join(migrationDirectory, guardMigrationName));
    await assert.rejects(
      applyMigrations(migratorPool, migrationDirectory, () => undefined),
      /019 default privilege guard/u
    );
    const markerAfterRuntimeGrantFailure = await adminPool.query<{ count: string }>(
      "SELECT count(*)::TEXT AS count FROM schema_migrations WHERE name = $1",
      [guardMigrationName]
    );
    assert.equal(markerAfterRuntimeGrantFailure.rows[0]?.count, "0");

    await adminPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner IN SCHEMA public REVOKE ALL ON TABLES FROM r2studio_api");
    runtimeDefaultGrantAdded = false;
    await applyMigrations(migratorPool, migrationDirectory, () => undefined);
    await assertOnlyOwnerDefaultPrivileges(adminPool);
    await Promise.all([
      assert.doesNotReject(() => assertRuntimeDatabaseRole(apiPool!, "r2studio_api")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(workerPool!, "r2studio_worker")),
      assert.doesNotReject(() => assertRuntimeDatabaseRole(bootstrapPool!, "r2studio_bootstrap"))
    ]);

    await adminPool.query("SET ROLE r2studio_schema_owner");
    try {
      await adminPool.query(`CREATE TABLE public.${quotePostgresIdentifier(tableProbeName)} (id INTEGER PRIMARY KEY)`);
      tableProbeCreated = true;
      await adminPool.query(`CREATE FUNCTION public.${quotePostgresIdentifier(functionProbeName)}() RETURNS INTEGER LANGUAGE SQL AS 'SELECT 1'`);
      functionProbeCreated = true;
    } finally {
      await adminPool.query("RESET ROLE");
    }
    const noAutomaticRuntimeGrants = await adminPool.query<{ functionExecute: boolean; tableSelect: boolean }>(
      `SELECT has_table_privilege('r2studio_api', $1::regclass, 'SELECT') AS "tableSelect",
              has_function_privilege('r2studio_api', $2::regprocedure, 'EXECUTE') AS "functionExecute"`,
      [`public.${tableProbeName}`, `public.${functionProbeName}()`]
    );
    assert.deepEqual(noAutomaticRuntimeGrants.rows, [{ tableSelect: false, functionExecute: false }]);

    // global PUBLIC EXECUTE를 다시 넣으면 explicit pg_default_acl row가 없어져도 effective
    // ACL query가 `acldefault()`를 통해 drift를 발견해야 한다.
    await adminPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner GRANT EXECUTE ON FUNCTIONS TO PUBLIC");
    publicFunctionDefaultGranted = true;
    await assert.rejects(assertRuntimeDatabaseRole(apiPool!, "r2studio_api"), /default ACL/u);
    await adminPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC");
    publicFunctionDefaultGranted = false;
    await assert.doesNotReject(() => assertRuntimeDatabaseRole(apiPool!, "r2studio_api"));
  } finally {
    if (publicFunctionDefaultGranted && adminPool) {
      await adminPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC").catch(() => undefined);
    }
    if (runtimeDefaultGrantAdded && adminPool) {
      await adminPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner IN SCHEMA public REVOKE ALL ON TABLES FROM r2studio_api").catch(() => undefined);
    }
    if (functionProbeCreated && adminPool) {
      await adminPool.query(`DROP FUNCTION IF EXISTS public.${quotePostgresIdentifier(functionProbeName)}()`).catch(() => undefined);
    }
    if (tableProbeCreated && adminPool) {
      await adminPool.query(`DROP TABLE IF EXISTS public.${quotePostgresIdentifier(tableProbeName)}`).catch(() => undefined);
    }
    if (migrationDirectory) await rm(migrationDirectory, { recursive: true, force: true });
    if (workerPool) await workerPool.end();
    if (migratorPool) await migratorPool.end();
    if (bootstrapPool) await bootstrapPool.end();
    if (apiPool) await apiPool.end();
    if (adminPool) await adminPool.end();
    if (isolatedDatabaseCreated) {
      await maintenancePool.query(`DROP DATABASE IF EXISTS ${quotePostgresIdentifier(isolatedDatabaseName)}`).catch(() => undefined);
    }
    await maintenancePool.end();
  }
});

test("human API mutation은 issue comment와 activity에 actor_principal_id를 기록한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  let issueId: string | undefined;
  const comment = `실제 요청 주체 기록 ${randomUUID()}`;
  try {
    const issue = await request<{ id: string; statusVersion: number }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: null,
      title: "actor principal 감사 검증",
      description: "사람 API mutation이 issue comment와 activity에 principal ID를 남겨야 합니다.",
      acceptanceCriteria: [workspaceCriterion("actor-principal", "actor-principal.md")],
      priority: 3
    });
    issueId = issue.id;
    await request<{ status: string }>(`/api/issues/${issueId}/status`, "PATCH", {
      status: "in_progress",
      expectedStatusVersion: issue.statusVersion,
      comment
    });
    const recorded = await pool.query<{ commentPrincipalId: string | null; activityPrincipalId: string | null }>(
      `SELECT
         (SELECT actor_principal_id::text FROM issue_comments WHERE issue_id = $1 AND body_markdown = $2) AS "commentPrincipalId",
         (SELECT actor_principal_id::text FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.status.changed' ORDER BY created_at DESC LIMIT 1) AS "activityPrincipalId"`,
      [issueId, comment]
    );
    const ownerPrincipalId = currentAuthenticationFixtures().owner.principalId;
    assert.equal(recorded.rows[0]?.commentPrincipalId, ownerPrincipalId);
    assert.equal(recorded.rows[0]?.activityPrincipalId, ownerPrincipalId);
  } finally {
    if (issueId) await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    await pool.end();
  }
});

test("API 입력의 secret은 응답과 DB 영속값에서 redaction된다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const secret = `sk-integration-${randomUUID().replaceAll("-", "")}`;
  let taskId: string | undefined;
  try {
    const response = await fetch(`${apiBase}/api/tasks`, {
      method: "POST",
      headers: authenticatedHeaders(),
      body: JSON.stringify({
        title: "secret redaction integration",
        objective: `API와 DB에는 ${secret} 원문이 남으면 안 됩니다.`,
        nextAction: "redaction 결과를 DB에서 확인한다.",
        ownerAgentId: null,
        priority: 3
      })
    });
    const responseText = await response.text();
    assert.equal(response.status, 201);
    assert.equal(responseText.includes(secret), false);
    const created = JSON.parse(responseText) as { id: string };
    taskId = created.id;
    const persisted = await pool.query<{ objective: string; nextAction: string }>("SELECT objective, next_action AS \"nextAction\" FROM tasks WHERE id = $1", [taskId]);
    assert.equal(persisted.rows[0]?.objective.includes(secret), false);
    assert.equal(persisted.rows[0]?.nextAction.includes(secret), false);
    assert.equal(persisted.rows[0]?.objective.includes("[REDACTED]"), true);
  } finally {
    if (taskId) await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.end();
  }
});

test("API와 PostgreSQL의 스킬 승인·직원 배정 흐름", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  let skillId: string | undefined;
  try {
    const created = await request<{ id: string }>("/api/skills", "POST", { slug: `integration-${Date.now()}`, title: "Integration Skill", description: "API와 PostgreSQL 흐름을 검증하는 스킬입니다.", contentMarkdown: "# Integration Skill\n\n검증 절차", scope: "company", scopeRef: null });
    skillId = created.id;
    const approved = await request<{ status: string }>(`/api/skills/${skillId}/approve`, "POST", { decisionNote: "integration test" });
    assert.equal(approved.status, "approved");
    const assigned = await fetch(`${apiBase}/api/agents/${builderAgentId}/skills/${skillId}`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ required: true, enabled: true }) });
    assert.equal(assigned.status, 204);
    const row = await pool.query("SELECT s.status, asa.required FROM skills s JOIN agent_skill_assignments asa ON asa.skill_id = s.id WHERE s.id = $1", [skillId]);
    assert.deepEqual(row.rows[0], { status: "approved", required: true });
  } finally {
    if (skillId) {
      await pool.query("DELETE FROM agent_skill_assignments WHERE skill_id = $1", [skillId]);
      await pool.query("DELETE FROM skills WHERE id = $1", [skillId]);
    }
    await pool.end();
  }
});

test("Wiki 범위·권위·만료와 스킬 버전은 영속적으로 분리된다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = Date.now();
  const path = `company/knowledge/integration-${suffix}`;
  const slug = `versioned-${suffix}`;
  const skillIds: string[] = [];
  try {
    await request("/api/wiki", "POST", { path, title: "범위 지정 문서", bodyMarkdown: "# 범위 지정 문서\n\n통합 검증에 사용하는 문서입니다.", category: "knowledge", scope: "agent", scopeRef: "builder", tags: ["integration", "worker"], authority: "decision", expiresAt: null, source: "human" });
    const wiki = await request<Array<{ path: string; scope: string; scopeRef: string; tags: string[]; authority: string }>>("/api/wiki", "GET");
    const savedPage = wiki.find((page) => page.path === path);
    assert.equal(savedPage?.scope, "agent");
    assert.equal(savedPage?.scopeRef, "builder");
    assert.deepEqual(savedPage?.tags, ["integration", "worker"]);
    assert.equal(savedPage?.authority, "decision");

    const first = await request<{ id: string; version: number }>("/api/skills", "POST", { slug, title: "버전 스킬", description: "버전이 분리되는지 확인하는 통합 스킬입니다.", contentMarkdown: "# v1\n\n첫 번째 버전의 검증 가능한 실행 절차입니다.", scope: "company", scopeRef: null });
    const second = await request<{ id: string; version: number }>("/api/skills", "POST", { slug, title: "버전 스킬", description: "두 번째 버전이 독립적으로 저장되는지 확인합니다.", contentMarkdown: "# v2\n\n두 번째 버전의 검증 가능한 실행 절차입니다.", scope: "company", scopeRef: null });
    skillIds.push(first.id, second.id);
    assert.deepEqual([first.version, second.version], [1, 2]);
  } finally {
    await pool.query("DELETE FROM wiki_pages WHERE company_id = $1 AND path = $2", [COMPANY_ID, path]);
    if (skillIds.length) await pool.query("DELETE FROM skills WHERE id = ANY($1::uuid[])", [skillIds]);
    await pool.end();
  }
});

test("Worker heartbeat는 Legacy Task 상태와 checkpoint를 하나의 DB 흐름으로 저장한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  let taskId: string | undefined;
  const priorAgents = await snapshotAgents(pool);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    const created = await pool.query<{ id: string }>("INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority, requires_review) VALUES ($1, $2, $3, $4, $5, 1, false) RETURNING id", [COMPANY_ID, builderAgentId, "Worker E2E 업무", "heartbeat가 체크포인트를 남기는지 검증한다.", "결정론적 실행을 시작한다."]);
    taskId = created.rows[0]?.id;
    assert.ok(taskId);
    assert.equal(await workerWithTestRunner(pool, new DeterministicRuntime()).tick(), 1);
    const task = await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId]);
    const checkpoint = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM task_checkpoints WHERE task_id = $1", [taskId]);
    assert.equal(task.rows[0]?.status, "in_progress");
    assert.equal(checkpoint.rows[0]?.count, 1);
  } finally {
    if (taskId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE task_id = $1", [taskId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("게임 개발 지식은 Project Wiki에 태그와 함께 저장되고 후속 Worker에 재주입된다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  const title = `NEON FALL 하드 드롭 지식 ${randomUUID()}`;
  const projectSlug = `integration-core-${randomUUID().replaceAll("-", "")}`;
  let firstTaskId: string | undefined;
  let secondTaskId: string | undefined;
  let projectId: string | undefined;
  let savedPath: string | undefined;
  const observedWiki: unknown[][] = [];
  const runtime: LlmRuntime = {
    async run(input): Promise<RuntimeResult> {
      observedWiki.push(input.wiki);
      return observedWiki.length === 1
        ? {
            summary: "게임 조작 구현에서 하드 드롭 동작을 확인했다.",
            memoryCandidates: [{
              title,
              claim: "스페이스 키는 활성 블록을 바닥까지 내린 뒤 고정하고, 이동 거리만큼 점수를 더한다.",
              evidence: "runtime/projects/neon-tetris-roguelite/gameplay-qa-scenario.json의 space 입력과 browser state에서 점수 증가를 확인했다.",
              reuseWhen: "테트리스 하드 드롭 조작 또는 점수 회귀를 검증할 때 사용한다.",
              confidence: 0.95,
              visibility: "shared"
            }]
          }
        : { summary: "저장된 게임 지식을 이용해 후속 조작 검증을 준비했다." };
    }
  };
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "test"]);
    const project = await pool.query<{ id: string }>("INSERT INTO projects (company_id, slug, name, description) VALUES ($1, $2, $3, $4) RETURNING id", [COMPANY_ID, projectSlug, "Integration Core Game", "Project Wiki 범위와 재주입을 검증하는 격리 프로젝트입니다."]);
    projectId = project.rows[0]?.id;
    assert.ok(projectId);
    const first = await pool.query<{ id: string }>("INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, project_slug, priority, requires_review) VALUES ($1, $2, $3, $4, $5, $6, 1, false) RETURNING id", [COMPANY_ID, builderAgentId, "네온 테트리스 하드 드롭 구현", "브라우저 게임에서 하드 드롭 조작과 점수를 검증한다.", "스페이스 입력을 실행한다.", projectSlug]);
    firstTaskId = first.rows[0]?.id;
    assert.ok(firstTaskId);
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);

    const saved = await pool.query<{ path: string; tags: string[]; scope: string; scopeRef: string | null; sourceProjectId: string | null }>("SELECT path, tags, scope::text AS scope, scope_ref AS \"scopeRef\", source_project_id AS \"sourceProjectId\" FROM wiki_pages WHERE company_id = $1 AND title = $2", [COMPANY_ID, title]);
    assert.equal(saved.rowCount, 1);
    savedPath = saved.rows[0]?.path;
    assert.match(savedPath ?? "", new RegExp(`^projects/${projectSlug}/knowledge/`, "u"));
    assert.equal(saved.rows[0]?.scope, "project");
    assert.equal(saved.rows[0]?.scopeRef, projectSlug);
    assert.ok(saved.rows[0]?.sourceProjectId);
    assert.ok(saved.rows[0]?.tags.includes("하드"));
    assert.ok(saved.rows[0]?.tags.includes("드롭"));

    await pool.query("UPDATE tasks SET status = 'done' WHERE id = $1", [firstTaskId]);
    await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
    const second = await pool.query<{ id: string }>("INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, project_slug, priority, requires_review) VALUES ($1, $2, $3, $4, $5, $6, 1, false) RETURNING id", [COMPANY_ID, builderAgentId, "하드 드롭 점수 회귀", "저장된 하드 드롭 조작 지식으로 점수 회귀를 확인한다.", "스페이스 입력을 재현한다.", projectSlug]);
    secondTaskId = second.rows[0]?.id;
    assert.ok(secondTaskId);
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    assert.equal(observedWiki.length, 2);
    assert.ok((observedWiki[1] ?? []).some((page) => typeof page === "object" && page !== null && (page as { path?: string }).path === savedPath));
  } finally {
    if (savedPath) await pool.query("DELETE FROM wiki_pages WHERE company_id = $1 AND path = $2", [COMPANY_ID, savedPath]);
    if (firstTaskId || secondTaskId) {
      const taskIds = [firstTaskId, secondTaskId].filter((id): id is string => id !== undefined);
      await pool.query("DELETE FROM heartbeat_runs WHERE task_id = ANY($1::uuid[])", [taskIds]);
      await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [taskIds]);
    }
    if (projectId) await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("legacy raw workspace_path는 Worker Runtime 호출 전에 task를 blocked로 남긴다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let taskId: string | undefined;
  class NeverRunRuntime implements LlmRuntime {
    public calls = 0;

    public async run(): Promise<RuntimeResult> {
      this.calls += 1;
      return { summary: "이 Runtime은 workspace 정책 위반 시 호출되면 안 됩니다." };
    }
  }
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query(
      "UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = $2, workspace_root_key = NULL, workspace_relative_path = NULL WHERE id = $1",
      [builderAgentId, "/private/r2studio-legacy-workspace"]
    );
    const created = await pool.query<{ id: string }>("INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority, requires_review) VALUES ($1, $2, $3, $4, $5, 1, false) RETURNING id", [COMPANY_ID, builderAgentId, "legacy workspace 차단", "raw workspace path는 Worker 실행 전에 차단되어야 합니다.", "workspace 정책 검증을 시작한다."]);
    taskId = created.rows[0]?.id;
    assert.ok(taskId);
    const runtime = new NeverRunRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const task = await pool.query<{ status: string; lastError: string | null }>("SELECT status, last_error AS \"lastError\" FROM tasks WHERE id = $1", [taskId]);
    const runCount = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE task_id = $1", [taskId]);
    const checkpoint = await pool.query<{ blockers: string[] }>("SELECT blockers FROM task_checkpoints WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1", [taskId]);
    assert.equal(runtime.calls, 0);
    assert.equal(task.rows[0]?.status, "blocked");
    assert.match(task.rows[0]?.lastError ?? "", /legacy workspace_path/);
    assert.equal(runCount.rows[0]?.count, 0);
    assert.deepEqual(checkpoint.rows[0]?.blockers, ["workspace_policy_violation"]);
  } finally {
    if (taskId) await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("owner API는 legacy Agent를 logical workspace로 전환해 Worker 실행을 복구한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let taskId: string | undefined;
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query(
      "UPDATE agents SET workspace_path = $2, workspace_root_key = NULL, workspace_relative_path = NULL WHERE id = $1",
      [builderAgentId, "/private/r2studio-legacy-workspace"]
    );
    const policies = await request<Array<{
      id: string;
      runtimeType: "deterministic" | "openai_responses" | "codex_cli" | "http";
      model: string | null;
      wakeIntervalSeconds: number;
      maxRuntimeSeconds: number;
      maxMonthlyCents: number;
      estimatedRunCents: number;
      allowedTools: string[];
      status: "active" | "paused";
    }>>("/api/agents", "GET");
    const builder = policies.find((agent) => agent.id === builderAgentId);
    assert.ok(builder);

    const beforeProfiles = await request<Array<{ id: string; workspaceConfigured: boolean }>>("/api/agents/execution-profiles", "GET");
    assert.equal(beforeProfiles.find((profile) => profile.id === builderAgentId)?.workspaceConfigured, false);
    await pool.query("UPDATE agents SET heartbeat_mode = 'executive' WHERE id = $1", [reviewerAgentId]);

    const updated = await request<{ workspaceRootKey: string | null; workspaceRelativePath: string | null }>(`/api/agents/${builderAgentId}/policy`, "PATCH", {
      runtimeType: builder.runtimeType,
      model: builder.model,
      heartbeatMode: "task_assigned",
      wakeIntervalSeconds: builder.wakeIntervalSeconds,
      maxRuntimeSeconds: builder.maxRuntimeSeconds,
      maxMonthlyCents: builder.maxMonthlyCents,
      estimatedRunCents: builder.estimatedRunCents,
      allowedTools: ["filesystem", "git", "test"],
      status: "active",
      workspace: { rootKey: "agents", relativePath: sharedWorkerWorkspaceRelativePath }
    });
    assert.equal(updated.workspaceRootKey, "agents");
    assert.equal(updated.workspaceRelativePath, sharedWorkerWorkspaceRelativePath);
    const stored = await pool.query<{ workspacePath: string | null; workspaceRootKey: string | null; workspaceRelativePath: string | null }>(
      "SELECT workspace_path AS \"workspacePath\", workspace_root_key AS \"workspaceRootKey\", workspace_relative_path AS \"workspaceRelativePath\" FROM agents WHERE id = $1",
      [builderAgentId]
    );
    assert.deepEqual(stored.rows[0], { workspacePath: null, workspaceRootKey: "agents", workspaceRelativePath: sharedWorkerWorkspaceRelativePath });
    const afterProfiles = await request<Array<{ id: string; workspaceConfigured: boolean }>>("/api/agents/execution-profiles", "GET");
    assert.equal(afterProfiles.find((profile) => profile.id === builderAgentId)?.workspaceConfigured, true);
    // 이 검증은 logical workspace 복구가 목적이다. 별도 Compose Worker가 직전에 남긴
    // heartbeat 시각 때문에 due agent가 사라지면 policy 전환 자체를 검증하지 못한다.
    await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);

    const created = await pool.query<{ id: string }>(
      "INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority, requires_review) VALUES ($1, $2, $3, $4, $5, 1, false) RETURNING id",
      [COMPANY_ID, builderAgentId, "legacy workspace API 복구", "API로 logical workspace를 저장한 Agent가 Worker를 실행할 수 있는지 검증합니다.", "결정론적 Runtime을 실행한다."]
    );
    taskId = created.rows[0]?.id;
    assert.ok(taskId);
    assert.equal(await workerWithTestRunner(pool, new DeterministicRuntime()).tick(), 1);
    const task = await pool.query<{ status: string }>("SELECT status::text AS status FROM tasks WHERE id = $1", [taskId]);
    const checkpoint = await pool.query<{ blockers: string[] }>("SELECT blockers FROM task_checkpoints WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1", [taskId]);
    const run = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE task_id = $1", [taskId]);
    assert.equal(task.rows[0]?.status, "in_progress");
    assert.deepEqual(checkpoint.rows[0]?.blockers, []);
    assert.equal(run.rows[0]?.count, 1);
  } finally {
    if (taskId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE task_id = $1", [taskId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("Issue 계약 API는 실행 계약·criterion revision·dependency를 함께 강제한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = Date.now();
  const issueIds: string[] = [];
  let goalId: string | undefined;
  let projectId: string | undefined;
  try {
    const catalog = await request<Array<{ key: string }>>("/api/verifiers", "GET");
    assert.ok(catalog.some((item) => item.key === "workspace.file.v1"));
    assert.ok(catalog.some((item) => item.key === "npm.test.v1"));
    assert.equal(catalog.some((item) => item.key === "docker.compose-config.v1"), false);
    const goal = await request<{ id: string }>("/api/goals", "POST", { title: `계약 목표 ${suffix}`, description: "수락 조건 계약과 dependency를 검증합니다.", acceptanceCriteria: ["연결 Issue 상태 전환이 검증된다"], ownerAgentId: null, parentGoalId: null, targetAt: null });
    goalId = goal.id;
    const project = await request<{ id: string }>("/api/projects", "POST", { goalId, slug: `contract-${suffix}`, name: "계약 프로젝트", description: "Issue verifier 계약을 검증합니다.", workspace: null });
    projectId = project.id;
    const legacyWorkspacePath = await fetch(`${apiBase}/api/projects`, {
      method: "POST",
      headers: authenticatedHeaders(),
      body: JSON.stringify({ goalId, slug: `legacy-workspace-${suffix}`, name: "Legacy Workspace 프로젝트", description: "raw workspacePath 입력은 허용되지 않아야 합니다.", workspacePath: null })
    });
    assert.equal(legacyWorkspacePath.status, 400);
    const unknownWorkspaceRoot = await fetch(`${apiBase}/api/projects`, {
      method: "POST",
      headers: authenticatedHeaders(),
      body: JSON.stringify({ goalId, slug: `unknown-workspace-${suffix}`, name: "Unknown Workspace 프로젝트", description: "허용 목록 밖 rootKey는 거부되어야 합니다.", workspace: { rootKey: "unknown-root", relativePath: "project" } })
    });
    assert.equal(unknownWorkspaceRoot.status, 400);

    const emptyCriteria = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "빈 기준 이슈", description: "수락 조건이 없는 이슈는 거부되어야 합니다.", acceptanceCriteria: [], priority: 3 });
    assert.equal(emptyCriteria.status, 400);
    const mixedCriteria = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "혼합 기준 이슈", description: "legacy와 구조화 criterion 혼합은 거부되어야 합니다.", acceptanceCriteria: ["예전 기준", workspaceCriterion()], priority: 3 });
    assert.equal(mixedCriteria.status, 400);
    const duplicateId = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "중복 기준 이슈", description: "criterion id 중복은 거부되어야 합니다.", acceptanceCriteria: [workspaceCriterion("same", "a.md"), workspaceCriterion("same", "b.md")], priority: 3 });
    assert.equal(duplicateId.status, 400);
    const unknownVerifier = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "미등록 verifier 이슈", description: "임의 명령 verifier는 거부되어야 합니다.", acceptanceCriteria: [{ id: "unsafe", description: "임의 shell 명령은 허용하지 않는다.", verifierKey: "shell.exec.v1", verifierConfig: { command: "touch sentinel" } }], priority: 3 });
    assert.equal(unknownVerifier.status, 400);
    const missingExecutionContract = await fetch(`${apiBase}/api/issues`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "계약 없는 이슈", description: "새 Issue는 실행 계약 없이는 생성되면 안 됩니다.", acceptanceCriteria: [workspaceCriterion()] }) });
    assert.equal(missingExecutionContract.status, 400);
    const malformedExecutionContract = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "잘못된 실행 계약", description: "정의되지 않은 tool은 실행 계약에서 거부되어야 합니다.", acceptanceCriteria: [workspaceCriterion()], executionContract: executionContract({ allowedTools: ["filesystem", "shell"] }) });
    assert.equal(malformedExecutionContract.status, 400);
    const { deliveryMode: _deliveryMode, ...contractWithoutDeliveryMode } = executionContract() as Record<string, unknown>;
    const missingDeliveryMode = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "산출 방식 없는 실행 계약", description: "새 Issue는 검토 진입 증거 정책을 명시해야 합니다.", acceptanceCriteria: [workspaceCriterion()], executionContract: contractWithoutDeliveryMode });
    assert.equal(missingDeliveryMode.status, 400);

    const legacy = await request<{ id: string; statusVersion: number; criteriaRevision: number; executionContractRevision: number; executionReady: boolean }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "Legacy 수락 조건", description: "문자열 수락 조건도 실행 계약과 함께 저장합니다.", acceptanceCriteria: ["예전 기준도 조회되어야 한다"], priority: 3 });
    issueIds.push(legacy.id);
    assert.equal(legacy.criteriaRevision, 1);
    assert.equal(legacy.executionContractRevision, 1);
    assert.equal(legacy.executionReady, true);
    const upgraded = await request<{ criteriaRevision: number; statusVersion: number }>(`/api/issues/${legacy.id}/acceptance-criteria`, "PUT", { expectedStatusVersion: legacy.statusVersion, acceptanceCriteria: [workspaceCriterion("report", "report.md")], comment: "legacy 계약을 registry verifier로 교체한다." });
    assert.equal(upgraded.criteriaRevision, 2);
    assert.equal(upgraded.statusVersion, 2);
    const issues = await request<Array<{ id: string; acceptanceCriteria: string[]; criteriaRevision: number; executionContractRevision: number | null; executionReady: boolean; executionContract: { riskClass: string; deliveryMode: string | null; formatVersion: number; budget: { maxIterations: number } } | null; criteria: Array<{ id: string; verifierKey: string | null; legacy: boolean }> }>>("/api/issues", "GET");
    const listedLegacy = issues.find((issue) => issue.id === legacy.id);
    assert.deepEqual(listedLegacy?.acceptanceCriteria, ["등록된 보고서 파일이 workspace 내부에 존재한다."]);
    assert.equal(listedLegacy?.criteriaRevision, 2);
    assert.equal(listedLegacy?.executionContractRevision, 1);
    assert.equal(listedLegacy?.executionReady, true);
    assert.equal(listedLegacy?.executionContract?.riskClass, "low");
    assert.equal(listedLegacy?.executionContract?.deliveryMode, "evidence_only");
    assert.equal(listedLegacy?.executionContract?.formatVersion, 2);
    assert.equal(listedLegacy?.executionContract?.budget.maxIterations, 8);
    assert.deepEqual(listedLegacy?.criteria, [{ id: "report", description: "등록된 보고서 파일이 workspace 내부에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "report.md" }, legacy: false }]);

    const contractUpdated = await request<{ statusVersion: number; executionContractRevision: number; executionReady: boolean }>(`/api/issues/${legacy.id}/execution-contract`, "PUT", { expectedStatusVersion: upgraded.statusVersion, executionContract: executionContract({ budget: { maxIterations: 9, maxRuntimeSeconds: 240, maxCostCents: 9_000, maxFailures: 3, maxExternalActions: 0 } }), comment: "반복 예산을 검토해 새 계약 revision을 등록한다." });
    assert.equal(contractUpdated.executionContractRevision, 2);
    assert.equal(contractUpdated.statusVersion, 3);
    assert.equal(contractUpdated.executionReady, true);
    const staleContractUpdate = await fetch(`${apiBase}/api/issues/${legacy.id}/execution-contract`, { method: "PUT", headers: authenticatedHeaders(), body: JSON.stringify({ expectedStatusVersion: upgraded.statusVersion, executionContract: executionContract(), comment: "오래된 version은 거부된다." }) });
    assert.equal(staleContractUpdate.status, 409);
    const { deliveryMode: _legacyDeliveryMode, ...historicalContract } = executionContract() as Record<string, unknown>;
    await pool.query("UPDATE issue_execution_contracts SET delivery_mode = NULL, contract_sha256 = $1 WHERE issue_id = $2 AND execution_contract_revision = 1", [sha256(stableJson(historicalContract)), legacy.id]);
    const loadedLegacySnapshot = await loadIssueExecutionContract(pool, legacy.id, 1);
    assert.equal(loadedLegacySnapshot?.formatVersion, 1);
    assert.equal(loadedLegacySnapshot?.contract.deliveryMode, "evidence_only");
    const contractHistory = await request<{ executionContracts: Array<{ executionContractRevision: number; deliveryMode: string | null; formatVersion: number }>; comments: Array<{ bodyMarkdown: string }> }>(`/api/issues/${legacy.id}/activity`, "GET");
    assert.deepEqual(contractHistory.executionContracts.map((contract) => contract.executionContractRevision), [2, 1]);
    assert.deepEqual(contractHistory.executionContracts.map((contract) => [contract.deliveryMode, contract.formatVersion]), [["evidence_only", 2], [null, 1]]);
    assert.equal(contractHistory.comments.some((comment) => comment.bodyMarkdown.includes("새 계약 revision")), true);

    const blocker = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "차단 이슈", description: "후속 이슈가 시작되기 전에 완료되어야 합니다.", acceptanceCriteria: [workspaceCriterion("blocker", "blocker.md")], priority: 1 });
    const blocked = await request<{ id: string; statusVersion: number }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "후속 이슈", description: "차단 이슈 완료 후 실행되어야 합니다.", acceptanceCriteria: [workspaceCriterion("dependent", "dependent.md")], priority: 2 });
    issueIds.push(blocker.id, blocked.id);
    const dependency = await fetch(`${apiBase}/api/issues/${blocked.id}/dependencies`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ blockerIssueId: blocker.id }) });
    assert.equal(dependency.status, 204);
    const denied = await issueStatus(blocked.id, { status: "in_progress", expectedStatusVersion: blocked.statusVersion });
    assert.equal(denied.status, 409);
    await pool.query("UPDATE issues SET status = 'done', closed_at = now() WHERE id = $1", [blocker.id]);
    const started = await request<{ status: string; statusVersion: number }>(`/api/issues/${blocked.id}/status`, "PATCH", { status: "in_progress", expectedStatusVersion: blocked.statusVersion, comment: "차단 조건이 해소되었다." });
    assert.equal(started.status, "in_progress");

    const dependencyA = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "의존성 순환 A", description: "순환 의존성을 만들 수 없는 시작 Issue입니다.", acceptanceCriteria: [workspaceCriterion("dependency-a", "dependency-a.md")], priority: 3 });
    const dependencyB = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "의존성 순환 B", description: "순환 의존성을 만들 수 없는 중간 Issue입니다.", acceptanceCriteria: [workspaceCriterion("dependency-b", "dependency-b.md")], priority: 3 });
    const dependencyC = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "의존성 순환 C", description: "순환 의존성을 만들 수 없는 마지막 Issue입니다.", acceptanceCriteria: [workspaceCriterion("dependency-c", "dependency-c.md")], priority: 3 });
    issueIds.push(dependencyA.id, dependencyB.id, dependencyC.id);
    for (const [issueId, blockerIssueId] of [[dependencyA.id, dependencyB.id], [dependencyB.id, dependencyC.id]] as const) {
      const linked = await fetch(`${apiBase}/api/issues/${issueId}/dependencies`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ blockerIssueId }) });
      assert.equal(linked.status, 204);
    }
    const cyclic = await fetch(`${apiBase}/api/issues/${dependencyC.id}/dependencies`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ blockerIssueId: dependencyA.id }) });
    assert.equal(cyclic.status, 409);
    assert.match((await cyclic.json() as { error: string }).error, /순환 의존성/);
    const dependencyRows = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_dependencies WHERE issue_id = ANY($1::uuid[])", [[dependencyA.id, dependencyB.id, dependencyC.id]]);
    assert.equal(dependencyRows.rows[0]?.count, 2);

    const concurrentA = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "동시 의존성 A", description: "반대 방향 동시 edge가 cycle을 만들 수 없는지 검증합니다.", acceptanceCriteria: [workspaceCriterion("concurrent-dependency-a", "concurrent-dependency-a.md")], priority: 3 });
    const concurrentB = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "동시 의존성 B", description: "반대 방향 동시 edge가 cycle을 만들 수 없는지 검증합니다.", acceptanceCriteria: [workspaceCriterion("concurrent-dependency-b", "concurrent-dependency-b.md")], priority: 3 });
    issueIds.push(concurrentA.id, concurrentB.id);
    const concurrentResponses = await Promise.all([
      fetch(`${apiBase}/api/issues/${concurrentA.id}/dependencies`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ blockerIssueId: concurrentB.id }) }),
      fetch(`${apiBase}/api/issues/${concurrentB.id}/dependencies`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ blockerIssueId: concurrentA.id }) })
    ]);
    assert.deepEqual(concurrentResponses.map((response) => response.status).sort(), [204, 409]);
    const concurrentDependencyRows = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_dependencies WHERE issue_id = ANY($1::uuid[])", [[concurrentA.id, concurrentB.id]]);
    assert.equal(concurrentDependencyRows.rows[0]?.count, 1);

    for (const terminalStatus of ["in_review", "done"] as const) {
      const terminal: { id: string } = await request<{ id: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: `${terminalStatus} 의존성 잠금`, description: "검토 또는 완료 Issue에는 blocker를 뒤늦게 추가할 수 없어야 합니다.", acceptanceCriteria: [workspaceCriterion(`dependency-${terminalStatus}`, `dependency-${terminalStatus}.md`)], priority: 3 });
      issueIds.push(terminal.id);
      await pool.query("UPDATE issues SET status = $1::task_status, closed_at = CASE WHEN $1::task_status = 'done' THEN now() ELSE NULL END WHERE id = $2", [terminalStatus, terminal.id]);
      const rejectedDependency: Response = await fetch(`${apiBase}/api/issues/${terminal.id}/dependencies`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ blockerIssueId: dependencyA.id }) });
      assert.equal(rejectedDependency.status, 409);
      assert.match((await rejectedDependency.json() as { error: string }).error, /in_review 또는 done/);
    }

    await request(`/api/goals/${goalId}/status`, "PATCH", { status: "cancelled", comment: "종료 목표에는 Issue를 추가하지 않는 정책을 검증한다." });
    const rejectedIssue = await issueRequest("POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "종료 목표에 추가", description: "취소된 목표에는 생성되면 안 되는 Issue입니다.", acceptanceCriteria: [workspaceCriterion()], priority: 3 });
    assert.equal(rejectedIssue.status, 409);
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    if (projectId) await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    if (goalId) await pool.query("DELETE FROM goals WHERE id = $1", [goalId]);
    await pool.end();
  }
});

test("Issue 상태 API는 완료 우회·stale update·Reviewer verifier 누락을 막고 반려를 감사한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const issueIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  try {
    await pool.query("UPDATE agents SET status = 'active' WHERE id = $1", [reviewerAgentId]);
    const primary = await request<{ id: string; status: string; statusVersion: number }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "상태 전이 API 검증", description: "일반 상태 API와 Reviewer 완료 경계를 검증합니다.", acceptanceCriteria: ["CAS 상태 전이가 검증된다"], priority: 3 });
    issueIds.push(primary.id);
    assert.equal(primary.statusVersion, 1);
    const missingVersion = await issueStatus(primary.id, { status: "in_progress" });
    assert.equal(missingVersion.status, 400);
    for (const restrictedStatus of ["done", "in_review", "needs_approval"] as const) {
      const forbidden = await issueStatus(primary.id, { status: restrictedStatus, expectedStatusVersion: primary.statusVersion });
      assert.equal(forbidden.status, 400);
    }
    const started = await request<{ status: string; statusVersion: number }>(`/api/issues/${primary.id}/status`, "PATCH", { status: "in_progress", expectedStatusVersion: primary.statusVersion, comment: "검증 가능한 구현을 시작한다." });
    assert.equal(started.statusVersion, 2);
    const stale = await issueStatus(primary.id, { status: "blocked", expectedStatusVersion: primary.statusVersion });
    assert.equal(stale.status, 409);
    const invalidPath = await issueStatus(primary.id, { status: "todo", expectedStatusVersion: started.statusVersion });
    assert.equal(invalidPath.status, 409);

    const candidate = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "Reviewer verifier 경계", description: "Reviewer batch 없이 approve가 불가능한지 검증합니다.", acceptanceCriteria: [workspaceCriterion()], priority: 3 });
    issueIds.push(candidate.id);
    const ready = await pool.query<{ statusVersion: number }>("UPDATE issues SET status = 'in_review', status_version = status_version + 1 WHERE id = $1 RETURNING status_version AS \"statusVersion\"", [candidate.id]);
    const legacyReviewerField = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ reviewerAgentId, decision: "approve", expectedStatusVersion: ready.rows[0]?.statusVersion, comment: "이전 reviewerAgentId 입력은 더 이상 허용되지 않는다." }) });
    assert.equal(legacyReviewerField.status, 400);
    const nonReviewer = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(currentAuthenticationFixtures().viewer), body: JSON.stringify({ decision: "approve", expectedStatusVersion: ready.rows[0]?.statusVersion, comment: "Viewer는 완료를 승인할 수 없다." }) });
    assert.equal(nonReviewer.status, 403);
    const noBatch = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: ready.rows[0]?.statusVersion, comment: "Reviewer batch 없는 완료는 거부되어야 한다." }) });
    assert.equal(noBatch.status, 409);
    const rejected = await request<{ status: string; statusVersion: number }>(`/api/issues/${candidate.id}/review`, "POST", { decision: "reject", expectedStatusVersion: ready.rows[0]?.statusVersion, comment: "검증 batch가 없어 반려한다." });
    assert.equal(rejected.status, "blocked");
    const reviewAudit = await pool.query<{ comments: number; events: number }>("SELECT (SELECT count(*)::int FROM issue_comments WHERE issue_id = $1 AND actor_principal_id = $2) AS comments, (SELECT count(*)::int FROM activity_events WHERE issue_id = $1 AND actor_principal_id = $2 AND event_type = 'issue.review.rejected') AS events", [candidate.id, currentAuthenticationFixtures().owner.principalId]);
    assert.equal(reviewAudit.rows[0]?.comments, 1);
    assert.equal(reviewAudit.rows[0]?.events, 1);

    const raceCandidate = await request<{ id: string; statusVersion: number }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "병렬 상태 갱신 검증", description: "동일 version의 병렬 상태 변경이 하나만 적용되는지 검증합니다.", acceptanceCriteria: ["CAS 충돌이 거부된다"], priority: 3 });
    issueIds.push(raceCandidate.id);
    const raceResponses = await Promise.all(["in_progress", "blocked"].map((status) => issueStatus(raceCandidate.id, { status, expectedStatusVersion: raceCandidate.statusVersion })));
    assert.deepEqual(raceResponses.map((response) => response.status).sort(), [200, 409]);
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("동시 Issue 생성은 PostgreSQL sequence로 고유 identifier를 만든다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = Date.now();
  const issueIds: string[] = [];
  let goalId: string | undefined;
  let projectId: string | undefined;
  try {
    const goal = await request<{ id: string }>("/api/goals", "POST", { title: `동시성 목표 ${suffix}`, description: "병렬 Issue 생성의 identifier 충돌을 검증합니다.", acceptanceCriteria: ["모든 Issue가 고유 identifier를 가진다"], ownerAgentId: null, parentGoalId: null, targetAt: null });
    goalId = goal.id;
    const project = await request<{ id: string }>("/api/projects", "POST", { goalId, slug: `concurrency-${suffix}`, name: "동시성 프로젝트", description: "Issue sequence를 검증합니다.", workspace: null });
    projectId = project.id;
    const created = await Promise.all(Array.from({ length: 20 }, (_, index) => request<{ id: string; identifier: string }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: `병렬 Issue ${index}`, description: "PostgreSQL sequence가 동시 요청마다 고유한 identifier를 생성하는지 검증합니다.", acceptanceCriteria: ["고유 identifier가 반환된다"], priority: 3 })));
    issueIds.push(...created.map((issue) => issue.id));
    const identifiers = created.map((issue) => issue.identifier);
    assert.equal(new Set(identifiers).size, created.length);
    assert.equal(identifiers.every((identifier) => /^R2-\d+$/.test(identifier)), true);
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    if (projectId) await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    if (goalId) await pool.query("DELETE FROM goals WHERE id = $1", [goalId]);
    await pool.end();
  }
});

test("Worker는 Issue를 우선 checkout하고 checkpoint와 activity를 남긴다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  let issueId: string | undefined;
  const priorAgents = await snapshotAgents(pool);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    const created = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Issue Worker E2E", description: "Worker가 Issue 실행을 우선하는지 검증합니다.", acceptanceCriteria: [workspaceCriterion()], priority: 1 });
    issueId = created.id;
    assert.equal(await workerWithTestRunner(pool, new DeterministicRuntime()).tick(), 1);
    const issue = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issueId]);
    const checkpoint = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_checkpoints WHERE issue_id = $1", [issueId]);
    const activity = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.heartbeat.updated'", [issueId]);
    assert.equal(issue.rows[0]?.status, "in_progress");
    assert.equal(issue.rows[0]?.statusVersion, 2);
    assert.equal(checkpoint.rows[0]?.count, 1);
    assert.equal(activity.rows[0]?.count, 1);
  } finally {
    if (issueId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("실행 계약 checkout gate는 Runtime 비용 전에 누락 계약과 도구 불일치를 차단한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const issueIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  class CountingRuntime implements LlmRuntime {
    public calls = 0;

    public async run(): Promise<RuntimeResult> {
      this.calls += 1;
      return { summary: "실행되면 안 되는 Runtime", taskPatch: { status: "in_progress", nextAction: "차단되어야 한다." }, checkpoint: { artifacts: [], verification: [], blockers: [], nextAction: "차단되어야 한다." } };
    }
  }
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    const missing = await request<{ id: string }>('/api/issues', 'POST', { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: '계약 누락 checkout', description: '기존 Issue의 누락 계약은 Runtime 호출 전에 차단되어야 합니다.', acceptanceCriteria: [workspaceCriterion()], priority: 1 });
    issueIds.push(missing.id);
    await pool.query("UPDATE issues SET execution_contract_revision = NULL WHERE id = $1", [missing.id]);
    const beforeSpend = await pool.query<{ monthlySpendCents: number }>("SELECT monthly_spend_cents AS \"monthlySpendCents\" FROM agents WHERE id = $1", [builderAgentId]);
    const runtime = new CountingRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const missingState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [missing.id]);
    const missingRunCount = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1", [missing.id]);
    const missingCheckpoint = await pool.query<{ blockers: string[] }>("SELECT blockers FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [missing.id]);
    const missingEvent = await pool.query<{ reasonCode: string }>("SELECT payload->>'reasonCode' AS \"reasonCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.checkout.blocked' ORDER BY created_at DESC LIMIT 1", [missing.id]);
    const afterSpend = await pool.query<{ monthlySpendCents: number }>("SELECT monthly_spend_cents AS \"monthlySpendCents\" FROM agents WHERE id = $1", [builderAgentId]);
    assert.equal(runtime.calls, 0);
    assert.deepEqual(missingState.rows[0], { status: "blocked", statusVersion: 2 });
    assert.equal(missingRunCount.rows[0]?.count, 0);
    assert.deepEqual(missingCheckpoint.rows[0]?.blockers, ["execution_contract_missing"]);
    assert.equal(missingEvent.rows[0]?.reasonCode, "execution_contract_missing");
    assert.equal(afterSpend.rows[0]?.monthlySpendCents, beforeSpend.rows[0]?.monthlySpendCents);

    await pool.query("UPDATE agents SET last_heartbeat_at = NULL, allowed_tools = $2 WHERE id = $1", [builderAgentId, JSON.stringify(["filesystem", "git"])]);
    const mismatch = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "도구 불일치 checkout", description: "Agent policy에 없는 도구를 요구하는 계약은 Runtime 호출 전에 차단되어야 합니다.", acceptanceCriteria: [workspaceCriterion()], executionContract: executionContract({ allowedTools: ["test"] }), priority: 1 });
    issueIds.push(mismatch.id);
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const mismatchState = await pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [mismatch.id]);
    const mismatchEvent = await pool.query<{ reasonCode: string }>("SELECT payload->>'reasonCode' AS \"reasonCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.checkout.blocked' ORDER BY created_at DESC LIMIT 1", [mismatch.id]);
    assert.equal(runtime.calls, 0);
    assert.equal(mismatchState.rows[0]?.status, "blocked");
    assert.equal(mismatchEvent.rows[0]?.reasonCode, "tool_policy_mismatch");

    await pool.query("UPDATE agents SET last_heartbeat_at = NULL, allowed_tools = $2 WHERE id = $1", [builderAgentId, JSON.stringify(["filesystem", "git", "test", "web"])]);
    const webWithoutBudget = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "외부 예산 없는 web checkout", description: "web 권한은 외부 action 예산이 0인 계약에서 Runtime 전에 차단되어야 합니다.", acceptanceCriteria: [workspaceCriterion()], executionContract: executionContract({ allowedTools: ["web"] }), priority: 1 });
    issueIds.push(webWithoutBudget.id);
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const webState = await pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [webWithoutBudget.id]);
    const webEvent = await pool.query<{ reasonCode: string }>("SELECT payload->>'reasonCode' AS \"reasonCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.checkout.blocked' ORDER BY created_at DESC LIMIT 1", [webWithoutBudget.id]);
    assert.equal(runtime.calls, 0);
    assert.equal(webState.rows[0]?.status, "blocked");
    assert.equal(webEvent.rows[0]?.reasonCode, "web_requires_external_action_budget");

    await pool.query("UPDATE agents SET last_heartbeat_at = NULL, allowed_tools = $2 WHERE id = $1", [builderAgentId, JSON.stringify(["filesystem", "git", "test"])]);
    const externalBudget = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "미지원 외부 action checkout", description: "action accounting이 없으면 양수 외부 action 예산도 Runtime 전에 차단되어야 합니다.", acceptanceCriteria: [workspaceCriterion()], executionContract: executionContract({ allowedTools: ["filesystem"], budget: { maxIterations: 8, maxRuntimeSeconds: 300, maxCostCents: 10_000, maxFailures: 3, maxExternalActions: 1 } }), priority: 1 });
    issueIds.push(externalBudget.id);
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const externalEvent = await pool.query<{ reasonCode: string }>("SELECT payload->>'reasonCode' AS \"reasonCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.checkout.blocked' ORDER BY created_at DESC LIMIT 1", [externalBudget.id]);
    assert.equal(runtime.calls, 0);
    assert.equal(externalEvent.rows[0]?.reasonCode, "external_action_budget_unsupported");

    await pool.query("UPDATE agents SET last_heartbeat_at = NULL, allowed_tools = $2 WHERE id = $1", [builderAgentId, JSON.stringify(["filesystem", "git", "test"])]);
    const candidateRequired = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "candidate producer 없는 코드 변경 checkout",
      description: "후보 변경본을 요구한 Issue는 provider가 없으면 Runtime보다 먼저 차단되어야 합니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"], deliveryMode: "candidate_required" }),
      priority: 1
    });
    issueIds.push(candidateRequired.id);
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const [candidateRequiredState, candidateRequiredRuns, candidateRequiredCheckpoint, candidateRequiredEvent] = await Promise.all([
      pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [candidateRequired.id]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1", [candidateRequired.id]),
      pool.query<{ blockers: string[] }>("SELECT blockers FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [candidateRequired.id]),
      pool.query<{ reasonCode: string }>("SELECT payload->>'reasonCode' AS \"reasonCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.checkout.blocked' ORDER BY created_at DESC LIMIT 1", [candidateRequired.id])
    ]);
    assert.equal(runtime.calls, 0);
    assert.deepEqual(candidateRequiredState.rows[0], { status: "blocked", statusVersion: 2 });
    assert.equal(candidateRequiredRuns.rows[0]?.count, 0);
    assert.deepEqual(candidateRequiredCheckpoint.rows[0]?.blockers, ["candidate_receipt_provider_unavailable"]);
    assert.equal(candidateRequiredEvent.rows[0]?.reasonCode, "candidate_receipt_provider_unavailable");
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("격리 runner가 없으면 Builder·Reviewer·Legacy Task가 run과 비용 예약 전에 차단된다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const issueIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  let taskId: string | undefined;
  const unavailableRunner = new UnavailableRunnerClient("integration fixture에 runner endpoint를 제공하지 않는다.");
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    await pool.query("UPDATE agents SET runtime_type = 'codex_cli' WHERE id = $1", [builderAgentId]);
    const beforeBuilderSpend = await pool.query<{ monthlySpendCents: number }>("SELECT monthly_spend_cents AS \"monthlySpendCents\" FROM agents WHERE id = $1", [builderAgentId]);
    const builderIssue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "runner 없는 Codex checkout",
      description: "Codex Runtime은 Worker 안에서 직접 실행되면 안 됩니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueIds.push(builderIssue.id);
    assert.equal(await new CompanyWorker(pool, undefined, unavailableRunner).tick(), 1);
    const [builderState, builderRuns, builderCheckpoint, afterBuilderSpend] = await Promise.all([
      pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [builderIssue.id]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1", [builderIssue.id]),
      pool.query<{ blockers: string[] }>("SELECT blockers FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [builderIssue.id]),
      pool.query<{ monthlySpendCents: number }>("SELECT monthly_spend_cents AS \"monthlySpendCents\" FROM agents WHERE id = $1", [builderAgentId])
    ]);
    assert.deepEqual(builderState.rows[0], { status: "blocked", statusVersion: 2 });
    assert.equal(builderRuns.rows[0]?.count, 0);
    assert.deepEqual(builderCheckpoint.rows[0]?.blockers, ["isolated_runner_unavailable"]);
    assert.equal(afterBuilderSpend.rows[0]?.monthlySpendCents, beforeBuilderSpend.rows[0]?.monthlySpendCents);

    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [reviewerAgentId]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    const reviewerIssue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "runner 없는 command reviewer checkout",
      description: "command verifier는 Worker 안에서 직접 실행되면 안 됩니다.",
      acceptanceCriteria: [{ id: "npm-test", description: "격리 runner가 npm test를 실행한다.", verifierKey: "npm.test.v1", verifierConfig: {} }],
      executionContract: executionContract({ allowedTools: ["filesystem", "test"] }),
      priority: 1
    });
    issueIds.push(reviewerIssue.id);
    const reviewSourceRuntime: LlmRuntime = {
      async run(): Promise<RuntimeResult> {
        return {
          summary: "Reviewer preflight용 Builder generation evidence를 기록합니다.",
          taskPatch: { status: "done", nextAction: "Reviewer verifier를 실행합니다." },
          checkpoint: { artifacts: [], verification: [], blockers: [], nextAction: "Reviewer verifier를 실행합니다." }
        };
      }
    };
    assert.equal(await new CompanyWorker(pool, reviewSourceRuntime, integrationRunner()).tick(), 1);
    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [builderAgentId]);
    await activateAgentForWorker(pool, reviewerAgentId, ["filesystem", "git", "test"]);
    assert.equal(await new CompanyWorker(pool, undefined, unavailableRunner).tick(), 1);
    const [reviewerState, reviewerRuns, reviewerCheckpoint] = await Promise.all([
      pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [reviewerIssue.id]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1 AND agent_id = $2", [reviewerIssue.id, reviewerAgentId]),
      pool.query<{ blockers: string[] }>("SELECT blockers FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [reviewerIssue.id])
    ]);
    assert.deepEqual(reviewerState.rows[0], { status: "blocked", statusVersion: 4 });
    assert.equal(reviewerRuns.rows[0]?.count, 0);
    assert.deepEqual(reviewerCheckpoint.rows[0]?.blockers, ["isolated_runner_unavailable"]);

    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [reviewerAgentId]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    const createdTask = await pool.query<{ id: string }>(
      "INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority, requires_review) VALUES ($1, $2, $3, $4, $5, 1, false) RETURNING id",
      [COMPANY_ID, builderAgentId, "runner 없는 Legacy Task", "Codex Runtime은 heartbeat run 전에 차단되어야 합니다.", "격리 runner를 구성한다."]
    );
    taskId = createdTask.rows[0]?.id;
    assert.ok(taskId);
    assert.equal(await new CompanyWorker(pool, undefined, unavailableRunner).tick(), 1);
    const [taskState, taskRuns, taskCheckpoint] = await Promise.all([
      pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE task_id = $1", [taskId]),
      pool.query<{ blockers: string[] }>("SELECT blockers FROM task_checkpoints WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1", [taskId])
    ]);
    assert.equal(taskState.rows[0]?.status, "blocked");
    assert.equal(taskRuns.rows[0]?.count, 0);
    assert.deepEqual(taskCheckpoint.rows[0]?.blockers, ["isolated_runner_unavailable"]);
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    if (taskId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE task_id = $1", [taskId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("verification batch runner capability가 없으면 Builder는 lease와 비용 예약 전에 차단된다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  class CountingRuntime implements LlmRuntime {
    public calls = 0;

    public async run(): Promise<RuntimeResult> {
      this.calls += 1;
      return { summary: "verification batch capability가 없으면 호출되면 안 됩니다." };
    }
  }
  const availableElsewhere = integrationRunner();
  const batchCapabilityUnavailableRunner: RunnerClient = {
    ...availableElsewhere,
    async preflight(operation): Promise<void> {
      if (operation === "verification_batch") throw new RunnerUnavailableError(operation, "integration fixture가 verification batch capability를 제공하지 않습니다.");
    }
  };
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem", "git", "test"]);
    const beforeSpend = await pool.query<{ monthlySpendCents: number }>("SELECT monthly_spend_cents AS \"monthlySpendCents\" FROM agents WHERE id = $1", [builderAgentId]);
    const created = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "verification batch capability 없는 checkout",
      description: "workspace.file verifier도 Worker 내부 fallback 없이 verification batch runner capability를 요구해야 합니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = created.id;
    const runtime = new CountingRuntime();
    assert.equal(await new CompanyWorker(pool, runtime, batchCapabilityUnavailableRunner).tick(), 1);
    const [issue, runs, checkpoint, afterSpend] = await Promise.all([
      pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issueId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1", [issueId]),
      pool.query<{ blockers: string[] }>("SELECT blockers FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [issueId]),
      pool.query<{ monthlySpendCents: number }>("SELECT monthly_spend_cents AS \"monthlySpendCents\" FROM agents WHERE id = $1", [builderAgentId])
    ]);
    assert.equal(runtime.calls, 0);
    assert.deepEqual(issue.rows[0], { status: "blocked", statusVersion: 2 });
    assert.equal(runs.rows[0]?.count, 0);
    assert.deepEqual(checkpoint.rows[0]?.blockers, ["isolated_runner_unavailable"]);
    assert.equal(afterSpend.rows[0]?.monthlySpendCents, beforeSpend.rows[0]?.monthlySpendCents);
  } finally {
    if (issueId) await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("만료된 Issue lease의 Runtime 오류는 현재 상태를 덮지 않고 superseded로 보존한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  class ExpiringRuntime implements LlmRuntime {
    public calls = 0;

    public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
      this.calls += 1;
      const issue = input.task as { id: string };
      await pool.query("UPDATE issues SET execution_lock_expires_at = now() - interval '1 second' WHERE id = $1", [issue.id]);
      throw new Error("의도적으로 만료된 lease 뒤에 발생한 Runtime 오류");
    }
  }
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem"]);
    const issue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "만료 lease Runtime 오류", description: "만료된 checkout은 오래된 Runtime 오류가 상태를 덮어쓰면 안 됩니다.", acceptanceCriteria: [workspaceCriterion()], executionContract: executionContract({ allowedTools: ["filesystem"] }), priority: 1 });
    issueId = issue.id;
    const runtime = new ExpiringRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const state = await pool.query<{ status: string; statusVersion: number; lockId: string | null }>("SELECT status::text AS status, status_version AS \"statusVersion\", execution_lock_id AS \"lockId\" FROM issues WHERE id = $1", [issueId]);
    const heartbeat = await pool.query<{ status: string }>("SELECT status FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [issueId]);
    const superseded = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM audit_events WHERE event_type = 'heartbeat.superseded' AND payload->>'runId' = (SELECT id::text FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1)", [issueId]);
    assert.equal(runtime.calls, 1);
    assert.equal(state.rows[0]?.status, "in_progress");
    assert.equal(state.rows[0]?.statusVersion, 2);
    assert.ok(state.rows[0]?.lockId);
    assert.equal(heartbeat.rows[0]?.status, "superseded");
    assert.equal(superseded.rows[0]?.count, 1);
  } finally {
    if (issueId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("실행 중인 Issue는 같은 run·계약·agent lock이 유지될 때만 lease를 갱신한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  class LeaseRenewingRuntime implements LlmRuntime {
    public leaseExtended = false;

    public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
      const issue = input.task as { id: string };
      await pool.query("UPDATE issues SET execution_lock_expires_at = now() + interval '5 seconds' WHERE id = $1", [issue.id]);
      await pool.query("UPDATE agent_execution_locks SET expires_at = now() + interval '5 seconds' WHERE agent_id = $1", [builderAgentId]);
      // watcher poll·DB transaction이 일시적으로 지연돼도 original lease의 1/3 갱신 조건을 관찰할 수 있게 여유를 둔다.
      await new Promise<void>((resolve) => setTimeout(resolve, 1_600));
      const renewed = await pool.query<{ issueRemaining: number; agentRemaining: number }>(
        `SELECT EXTRACT(EPOCH FROM i.execution_lock_expires_at - now())::double precision AS "issueRemaining",
                EXTRACT(EPOCH FROM lock.expires_at - now())::double precision AS "agentRemaining"
           FROM issues i
           JOIN agent_execution_locks lock ON lock.agent_id = $2
          WHERE i.id = $1`,
        [issue.id, builderAgentId]
      );
      this.leaseExtended = (renewed.rows[0]?.issueRemaining ?? 0) > 300 && (renewed.rows[0]?.agentRemaining ?? 0) > 300;
      return {
        summary: "장기 실행 중 lease 갱신을 확인했습니다.",
        taskPatch: { status: "in_progress", nextAction: "수락 기준 검증 전에는 현재 Issue를 계속 진행합니다." },
        checkpoint: { artifacts: [], verification: [], blockers: [], nextAction: "lease 갱신 후 다음 작업을 계속합니다." }
      };
    }
  }
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem"]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "장기 Issue lease 갱신",
      description: "실행 중인 동일 claim만 Issue와 Agent lock을 함께 연장해야 합니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = issue.id;
    const runtime = new LeaseRenewingRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);
    const [state, heartbeat] = await Promise.all([
      pool.query<{ status: string; lockId: string | null }>("SELECT status::text AS status, execution_lock_id AS \"lockId\" FROM issues WHERE id = $1", [issueId]),
      pool.query<{ status: string }>("SELECT status FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [issueId])
    ]);
    assert.equal(runtime.leaseExtended, true);
    assert.deepEqual(state.rows[0], { status: "in_progress", lockId: null });
    assert.equal(heartbeat.rows[0]?.status, "succeeded");
  } finally {
    if (issueId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("운영자 취소는 실행 중 Issue lease를 무효화하고 늦은 Runtime 결과를 superseded로 격리한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  class CancellingRuntime implements LlmRuntime {
    public calls = 0;

    public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
      this.calls += 1;
      const issue = input.task as { id: string };
      const current = await pool.query<{ statusVersion: number }>("SELECT status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issue.id]);
      const cancelled = await request<{ status: string; statusVersion: number }>(`/api/issues/${issue.id}/status`, "PATCH", {
        status: "cancelled",
        expectedStatusVersion: current.rows[0]?.statusVersion,
        comment: "실행 중 확인된 범위 변경 때문에 현재 결과를 폐기합니다."
      });
      assert.equal(cancelled.status, "cancelled");
      return {
        summary: "취소 뒤 늦게 반환한 Runtime 결과",
        taskPatch: { status: "in_progress", nextAction: "이 결과는 저장되면 안 됩니다." },
        checkpoint: { artifacts: ["late-result.md"], verification: ["late result"], blockers: [], nextAction: "저장되면 안 됩니다." }
      };
    }
  }
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem"]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "실행 중 operator 취소",
      description: "운영자 취소 뒤 늦은 Runtime 결과가 Issue evidence를 덮어쓰지 않아야 합니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = issue.id;
    const runtime = new CancellingRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);

    const [state, heartbeat, agentLock, checkpoints, products, activity] = await Promise.all([
      pool.query<{ status: string; statusVersion: number; lockId: string | null; closedAt: Date | null; reviewSource: string | null }>("SELECT status::text AS status, status_version AS \"statusVersion\", execution_lock_id AS \"lockId\", closed_at AS \"closedAt\", review_source_verification_run_id AS \"reviewSource\" FROM issues WHERE id = $1", [issueId]),
      pool.query<{ status: string; errorMessage: string | null }>("SELECT status, error_message AS \"errorMessage\" FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [issueId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_execution_locks WHERE agent_id = $1", [builderAgentId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_checkpoints WHERE issue_id = $1", [issueId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM work_products WHERE issue_id = $1", [issueId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.status.changed' AND payload->>'status' = 'cancelled'", [issueId])
    ]);
    assert.equal(runtime.calls, 1);
    assert.deepEqual(state.rows[0]?.status, "cancelled");
    assert.equal(state.rows[0]?.statusVersion, 3);
    assert.equal(state.rows[0]?.lockId, null);
    assert.ok(state.rows[0]?.closedAt);
    assert.equal(state.rows[0]?.reviewSource, null);
    assert.deepEqual(heartbeat.rows[0], { status: "superseded", errorMessage: "operator_cancelled" });
    assert.equal(agentLock.rows[0]?.count, 0);
    assert.equal(checkpoints.rows[0]?.count, 0);
    assert.equal(products.rows[0]?.count, 0);
    assert.equal(activity.rows[0]?.count, 1);
  } finally {
    if (issueId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("운영자 일시정지는 signal-aware Runtime을 abort하고 todo로 재개할 수 있다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  class AwaitingCancellationRuntime implements LlmRuntime {
    public aborted = false;

    public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
      assert.ok(input.signal, "Issue Runtime에는 취소 신호가 전달되어야 합니다.");
      const issue = input.task as { id: string };
      const current = await pool.query<{ statusVersion: number }>("SELECT status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issue.id]);
      const paused = await request<{ status: string }>(`/api/issues/${issue.id}/status`, "PATCH", {
        status: "paused",
        expectedStatusVersion: current.rows[0]?.statusVersion,
        comment: "실행 중인 Runtime을 일시정지합니다."
      });
      assert.equal(paused.status, "paused");
      await new Promise<never>((_resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Worker가 취소 신호를 전달하지 않았습니다.")), 2_000);
        input.signal!.addEventListener("abort", () => {
          clearTimeout(timeout);
          this.aborted = true;
          reject(input.signal!.reason);
        }, { once: true });
      });
      throw new Error("취소 신호 뒤에는 Runtime이 정상 결과를 반환하면 안 됩니다.");
    }
  }
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem"]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "실행 중 Runtime abort",
      description: "운영자 일시정지가 signal-aware Runtime의 실행을 중단해야 합니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = issue.id;
    const runtime = new AwaitingCancellationRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 1);

    const [state, heartbeat, agentLock, checkpoints] = await Promise.all([
      pool.query<{ status: string; statusVersion: number; lockId: string | null }>("SELECT status::text AS status, status_version AS \"statusVersion\", execution_lock_id AS \"lockId\" FROM issues WHERE id = $1", [issueId]),
      pool.query<{ status: string; errorMessage: string | null }>("SELECT status, error_message AS \"errorMessage\" FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [issueId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_execution_locks WHERE agent_id = $1", [builderAgentId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_checkpoints WHERE issue_id = $1", [issueId])
    ]);
    assert.equal(runtime.aborted, true);
    assert.deepEqual(state.rows[0], { status: "paused", statusVersion: 3, lockId: null });
    assert.deepEqual(heartbeat.rows[0], { status: "superseded", errorMessage: "operator_paused" });
    assert.equal(agentLock.rows[0]?.count, 0);
    assert.equal(checkpoints.rows[0]?.count, 0);
    const resumed = await request<{ status: string; statusVersion: number }>(`/api/issues/${issueId}/status`, "PATCH", {
      status: "todo",
      expectedStatusVersion: state.rows[0]?.statusVersion,
      comment: "재개 조건을 확인해 todo로 되돌립니다."
    });
    assert.equal(resumed.status, "todo");
    assert.equal(resumed.statusVersion, 4);
  } finally {
    if (issueId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("Worker startup tick은 crash 뒤 만료된 started run만 supersede하고 Issue lease를 해제한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  let runId: string | undefined;
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "crash stale lease recovery",
      description: "비정상 종료 뒤 만료된 started heartbeat가 다음 Worker tick에서 terminal evidence로 회수되어야 합니다.",
      acceptanceCriteria: [workspaceCriterion()],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = issue.id;
    const contract = await pool.query<{ revision: number; digest: string }>("SELECT execution_contract_revision AS revision, contract_sha256 AS digest FROM issue_execution_contracts WHERE issue_id = $1", [issueId]);
    const currentContract = contract.rows[0];
    assert.ok(currentContract);
    const createdRun = await pool.query<{ id: string }>("INSERT INTO heartbeat_runs (company_id, agent_id, issue_id, status, execution_contract_revision, execution_contract_sha256) VALUES ($1, $2, $3, 'started', $4, $5) RETURNING id", [COMPANY_ID, builderAgentId, issueId, currentContract.revision, currentContract.digest]);
    runId = createdRun.rows[0]?.id;
    assert.ok(runId);
    await pool.query("UPDATE issues SET status = 'in_progress', status_version = status_version + 1, execution_lock_id = $1, execution_lock_expires_at = now() - interval '1 second' WHERE id = $2", [runId, issueId]);
    await pool.query("INSERT INTO agent_execution_locks (agent_id, run_id, expires_at) VALUES ($1, $2, now() - interval '1 second')", [builderAgentId, runId]);

    assert.equal(await new CompanyWorker(pool).tick(), 0);

    const [run, issueState, lock, activity, audit] = await Promise.all([
      pool.query<{ status: string; errorClass: string | null; errorFingerprint: string | null }>("SELECT status, error_class AS \"errorClass\", error_fingerprint AS \"errorFingerprint\" FROM heartbeat_runs WHERE id = $1", [runId]),
      pool.query<{ lockId: string | null }>("SELECT execution_lock_id AS \"lockId\" FROM issues WHERE id = $1", [issueId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2", [builderAgentId, runId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM activity_events WHERE issue_id = $1 AND event_type = 'heartbeat.stale_recovered' AND payload->>'runId' = $2", [issueId, runId]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM audit_events WHERE event_type = 'heartbeat.stale_recovered' AND payload->>'runId' = $1", [runId])
    ]);
    assert.equal(run.rows[0]?.status, "superseded");
    assert.equal(run.rows[0]?.errorClass, "lease_expired_recovered");
    assert.match(run.rows[0]?.errorFingerprint ?? "", /^[0-9a-f]{64}$/);
    assert.equal(issueState.rows[0]?.lockId, null);
    assert.equal(lock.rows[0]?.count, 0);
    assert.equal(activity.rows[0]?.count, 1);
    assert.equal(audit.rows[0]?.count, 1);
  } finally {
    if (runId) await pool.query("DELETE FROM heartbeat_runs WHERE id = $1", [runId]);
    if (issueId) await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("동시 Worker tick은 회사 advisory fence를 공유해 하나의 실행만 시작한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const workspaceRoot = join(process.cwd(), "runtime", "agents");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(join(workspaceRoot, "r2studio-worker-fence-"));
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  let enteredRuntime!: () => void;
  const runtimeEntered = new Promise<void>((resolve) => { enteredRuntime = resolve; });
  let releaseRuntime!: () => void;
  const runtimeRelease = new Promise<void>((resolve) => { releaseRuntime = resolve; });
  const runtime: LlmRuntime = {
    async run(): Promise<RuntimeResult> {
      enteredRuntime();
      await runtimeRelease;
      return {
        summary: "worker tick fence 검증 완료",
        taskPatch: { status: "done", nextAction: "Verifier evidence를 확인합니다." },
        checkpoint: { artifacts: ["report.md"], verification: [], blockers: [], nextAction: "Reviewer evidence를 기다립니다." }
      };
    }
  };
  try {
    await writeFile(join(workspace, "report.md"), "worker advisory fence evidence", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "Worker tick advisory fence",
      description: "동일 회사의 두 Worker tick은 하나의 Runtime 실행만 시작해야 합니다.",
      acceptanceCriteria: [workspaceCriterion("fence-report", "report.md")],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = issue.id;
    const firstTick = workerWithTestRunner(pool, runtime).tick();
    await runtimeEntered;
    assert.equal(await workerWithTestRunner(pool, runtime).tick(), 0);
    releaseRuntime();
    assert.equal(await firstTick, 1);
    const fenceProbe = new pg.Client({ connectionString: databaseUrl });
    let probeLockHeld = false;
    try {
      await fenceProbe.connect();
      const probe = await fenceProbe.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", ["r2studio:worker-tick:v1:00000000-0000-4000-8000-000000000001"]);
      probeLockHeld = probe.rows[0]?.locked === true;
      assert.equal(probeLockHeld, true);
    } finally {
      if (probeLockHeld) await fenceProbe.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", ["r2studio:worker-tick:v1:00000000-0000-4000-8000-000000000001"]);
      await fenceProbe.end();
    }
    const runs = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
    assert.equal(runs.rows[0]?.count, 1);
  } finally {
    releaseRuntime?.();
    if (issueId) {
      await pool.query("DELETE FROM issue_verification_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await rm(workspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("Reviewer verifier도 같은 run·계약·agent lock이 유지될 때만 lease를 갱신한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const workspaceRoot = join(process.cwd(), "runtime", "agents");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(join(workspaceRoot, "r2studio-reviewer-lease-"));
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  let reviewerLeaseProbe = false;
  let reviewerLeaseExtended = false;
  const baseRunner = integrationRunner();
  const runner: RunnerClient = {
    ...baseRunner,
    async runVerificationBatch(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
      if (reviewerLeaseProbe && issueId) {
        await pool.query("UPDATE issues SET execution_lock_expires_at = now() + interval '5 seconds' WHERE id = $1", [issueId]);
        await pool.query("UPDATE agent_execution_locks SET expires_at = now() + interval '5 seconds' WHERE agent_id = $1", [reviewerAgentId]);
        // reviewer watcher도 같은 renewal transaction을 완료할 수 있는 관찰 창이 필요하다.
        await new Promise<void>((resolve) => setTimeout(resolve, 1_600));
        const renewed = await pool.query<{ issueRemaining: number; agentRemaining: number }>(
          `SELECT EXTRACT(EPOCH FROM i.execution_lock_expires_at - now())::double precision AS "issueRemaining",
                  EXTRACT(EPOCH FROM lock.expires_at - now())::double precision AS "agentRemaining"
             FROM issues i
             JOIN agent_execution_locks lock ON lock.agent_id = $2
            WHERE i.id = $1`,
          [issueId, reviewerAgentId]
        );
        reviewerLeaseExtended = (renewed.rows[0]?.issueRemaining ?? 0) > 100 && (renewed.rows[0]?.agentRemaining ?? 0) > 100;
      }
      return baseRunner.runVerificationBatch(input);
    }
  };
  const runtime: LlmRuntime = {
    async run(): Promise<RuntimeResult> {
      return {
        summary: "Reviewer lease integration 준비",
        taskPatch: { status: "done", nextAction: "Reviewer verifier를 요청합니다." },
        checkpoint: { artifacts: ["report.md"], verification: [], blockers: [], nextAction: "Reviewer evidence를 기다립니다." }
      };
    }
  };
  try {
    await writeFile(join(workspace, "report.md"), "reviewer lease evidence", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "Reviewer 장기 verifier lease 갱신",
      description: "Reviewer batch가 길어져도 동일 claim만 Issue와 Agent lock을 함께 연장해야 합니다.",
      acceptanceCriteria: [workspaceCriterion("report", "report.md")],
      executionContract: executionContract({ allowedTools: ["filesystem"] }),
      priority: 1
    });
    issueId = issue.id;
    assert.equal(await workerWithTestRunner(pool, runtime, runner).tick(), 1);
    const builderState = await pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [issueId]);
    assert.equal(builderState.rows[0]?.status, "in_review");

    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [builderAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [reviewerAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    reviewerLeaseProbe = true;
    assert.equal(await workerWithTestRunner(pool, undefined, runner).tick(), 1);
    const [reviewerRun, state] = await Promise.all([
      pool.query<{ status: string }>("SELECT status FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [issueId]),
      pool.query<{ status: string; lockId: string | null }>("SELECT status::text AS status, execution_lock_id AS \"lockId\" FROM issues WHERE id = $1", [issueId])
    ]);
    assert.equal(reviewerLeaseExtended, true);
    assert.equal(reviewerRun.rows[0]?.status, "succeeded");
    assert.deepEqual(state.rows[0], { status: "done", lockId: null });
  } finally {
    if (issueId) {
      await pool.query("DELETE FROM issue_verification_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]);
      await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    }
    await restoreAgents(pool, priorAgents);
    await rm(workspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("trusted candidate receipt은 Builder·Reviewer의 exact full pin/image evidence로만 DB 상태 전이를 연다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const workspaceRoot = join(process.cwd(), "runtime", "agents");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(join(workspaceRoot, "r2studio-candidate-receipt-"));
  const issueIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  const candidateTargets: CandidateGenerationPin[] = [];
  const receiptRequests: TrustedCandidateReceiptRequest[] = [];
  const runner = integrationRunner({
    resolveCandidateWorkspace(pin): string {
      candidateTargets.push(pin);
      return workspace;
    }
  });
  const runtime: LlmRuntime = {
    async run(): Promise<RuntimeResult> {
      return {
        summary: "candidate receipt integration",
        taskPatch: { status: "done", nextAction: "Reviewer evidence를 요청합니다." },
        checkpoint: { artifacts: ["report.md"], verification: [], blockers: [], nextAction: "sealed candidate verifier 결과를 기다립니다." }
      };
    }
  };
  const receiptForRequest = async (input: TrustedCandidateReceiptRequest, issueId = input.issueId) => {
    const executionId = randomUUID();
    const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace);
    const inputGeneration = {
      generationId: randomUUID(),
      contentSha256: sha256(`candidate-parent:${input.heartbeatRunId}`),
      stageFormatVersion: 1 as const,
      workspace: input.workspace,
      workspaceFingerprint
    };
    return {
      pin: {
        executionId,
        binding: {
          issueId,
          heartbeatRunId: input.heartbeatRunId,
          executionContractRevision: input.executionContractRevision,
          executionContractDigest: input.executionContractDigest
        },
        inputGeneration,
        workspace: input.workspace,
        scopeSha256: candidateWorkspaceScopeSha256(input.scope),
        generation: {
          generationId: executionId,
          contentSha256: sha256(`candidate-generation:${executionId}`),
          stageFormatVersion: 1 as const
        },
        workspaceFingerprint,
        changeManifestSha256: sha256(`candidate-changes:${executionId}`),
        manifestSha256: sha256(`candidate-manifest:${executionId}`)
      }
    };
  };
  const validProvider: TrustedCandidateReceiptProvider = {
    async resolveBuilderCandidateReceipt(input) {
      receiptRequests.push(input);
      return receiptForRequest(input);
    }
  };

  try {
    await writeFile(join(workspace, "report.md"), "sealed candidate report", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const issue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "Trusted candidate receipt evidence",
      description: "Runtime 결과가 아닌 내부 provider receipt만 candidate verification target으로 사용한다.",
      acceptanceCriteria: [workspaceCriterion("report", "report.md")],
      executionContract: executionContract({ allowedTools: ["filesystem"], deliveryMode: "candidate_required", budget: { maxIterations: 4, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 2, maxExternalActions: 0 } }),
      priority: 1
    });
    issueIds.push(issue.id);

    assert.equal(await workerWithTestRunner(pool, runtime, runner, validProvider).tick(), 1);
    const builderState = await pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [issue.id]);
    const builderEvidence = await pool.query<{
      id: string;
      heartbeatRunId: string | null;
      targetKind: string | null;
      candidateProvenance: { pin: CandidateGenerationPin; verifierImageDigest: string } | null;
      verifierImageDigest: string | null;
    }>("SELECT id, heartbeat_run_id AS \"heartbeatRunId\", verification_target_kind AS \"targetKind\", candidate_provenance AS \"candidateProvenance\", verifier_image_digest AS \"verifierImageDigest\" FROM issue_verification_runs WHERE issue_id = $1 AND source = 'worker'", [issue.id]);
    assert.equal(builderState.rows[0]?.status, "in_review");
    assert.equal(receiptRequests.length, 1);
    assert.deepEqual(receiptRequests[0]?.scope, { includePaths: ["."], excludePaths: [] });
    assert.equal(builderEvidence.rows[0]?.targetKind, "candidate");
    assert.equal(builderEvidence.rows[0]?.verifierImageDigest, "c".repeat(64));
    assert.equal(builderEvidence.rows[0]?.candidateProvenance?.verifierImageDigest, "c".repeat(64));
    const builderTarget = candidateTargets[0];
    assert.ok(builderTarget);
    if (!builderTarget) throw new Error("Builder candidate target이 runner fixture에 전달되지 않았습니다.");
    assert.deepEqual(builderEvidence.rows[0]?.candidateProvenance?.pin, builderTarget);
    assert.equal(builderTarget.binding.issueId, issue.id);
    assert.equal(builderTarget.binding.heartbeatRunId, builderEvidence.rows[0]?.heartbeatRunId);
    await pool.query(
      "INSERT INTO activity_events (company_id, issue_id, actor_type, event_type, payload) VALUES ($1, $2, 'system', 'candidate.legacy.payload', $3)",
      [COMPANY_ID, issue.id, JSON.stringify({ verificationTargetKind: "candidate", executionId: builderTarget.executionId, generationId: builderTarget.executionId, generationContentSha256: builderTarget.generation.contentSha256, candidateProvenance: { pin: builderTarget } })]
    );

    const publicActivity = await request<{
      events: Array<{ eventType: string; payload: Record<string, unknown> }>;
      verificationRuns: Array<{
        verificationTargetKind: string | null;
        workspaceFingerprint: string | null;
        generationId: string | null;
        generationContentSha256: string | null;
        generationStageFormatVersion: number | null;
        generationWorkspaceRootKey: string | null;
        generationWorkspaceRelativePath: string | null;
        verifierImageDigest: string | null;
        environmentFingerprint: Record<string, unknown>;
        candidateProvenance?: unknown;
      }>;
    }>(`/api/issues/${issue.id}/activity`, "GET");
    const publicCandidateRun = publicActivity.verificationRuns.find((run) => run.verificationTargetKind === "candidate");
    assert.ok(publicCandidateRun);
    assert.equal(publicCandidateRun?.workspaceFingerprint, null);
    assert.equal(publicCandidateRun?.generationId, null);
    assert.equal(publicCandidateRun?.generationContentSha256, null);
    assert.equal(publicCandidateRun?.generationStageFormatVersion, null);
    assert.equal(publicCandidateRun?.generationWorkspaceRootKey, null);
    assert.equal(publicCandidateRun?.generationWorkspaceRelativePath, null);
    assert.equal(publicCandidateRun?.verifierImageDigest, "c".repeat(64));
    assert.equal(Object.hasOwn(publicCandidateRun?.environmentFingerprint ?? {}, "controlProfileReceipt"), false);
    assert.equal(Object.hasOwn(publicCandidateRun ?? {}, "candidateProvenance"), false);
    const publicLegacyCandidateEvent = publicActivity.events.find((event) => event.eventType === "candidate.legacy.payload");
    assert.ok(publicLegacyCandidateEvent);
    assert.equal(Object.hasOwn(publicLegacyCandidateEvent?.payload ?? {}, "executionId"), false);
    assert.equal(Object.hasOwn(publicLegacyCandidateEvent?.payload ?? {}, "generationId"), false);
    assert.equal(Object.hasOwn(publicLegacyCandidateEvent?.payload ?? {}, "candidateProvenance"), false);
    assert.equal(JSON.stringify(publicActivity).includes(builderTarget.executionId), false);

    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [builderAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [reviewerAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    assert.equal(await workerWithTestRunner(pool, undefined, runner).tick(), 1);
    const reviewerEvidence = await pool.query<{
      id: string;
      targetKind: string | null;
      candidateProvenance: { pin: CandidateGenerationPin; verifierImageDigest: string } | null;
      verifierImageDigest: string | null;
    }>("SELECT id, verification_target_kind AS \"targetKind\", candidate_provenance AS \"candidateProvenance\", verifier_image_digest AS \"verifierImageDigest\" FROM issue_verification_runs WHERE issue_id = $1 AND source = 'reviewer'", [issue.id]);
    assert.equal(receiptRequests.length, 1);
    assert.equal(candidateTargets.length, 2);
    assert.deepEqual(candidateTargets[1], builderTarget);
    assert.equal(reviewerEvidence.rows[0]?.targetKind, "candidate");
    assert.equal(reviewerEvidence.rows[0]?.verifierImageDigest, "c".repeat(64));
    assert.deepEqual(reviewerEvidence.rows[0]?.candidateProvenance?.pin, builderTarget);

    const reviewState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issue.id]);
    const reviewStatusVersion = reviewState.rows[0]?.statusVersion;
    const builderEvidenceId = builderEvidence.rows[0]?.id;
    const reviewerEvidenceId = reviewerEvidence.rows[0]?.id;
    assert.equal(reviewState.rows[0]?.status, "in_review");
    assert.ok(reviewStatusVersion);
    assert.ok(reviewerEvidenceId);
    if (!reviewStatusVersion || !builderEvidenceId || !reviewerEvidenceId) throw new Error("candidate review source와 Builder/Reviewer evidence ID가 필요합니다.");

    await pool.query(
      "UPDATE issue_verification_runs SET verification_target_kind = 'stage_pin', candidate_provenance = NULL WHERE id = $1",
      [builderEvidenceId]
    );
    const stageDowngradeApproval = await fetch(`${apiBase}/api/issues/${issue.id}/review`, {
      method: "POST",
      headers: authenticatedHeaders(),
      body: JSON.stringify({ decision: "approve", expectedStatusVersion: reviewStatusVersion, comment: "candidate_required 계약의 stage source는 승인할 수 없다." })
    });
    assert.equal(stageDowngradeApproval.status, 409);
    await pool.query(
      "UPDATE issue_verification_runs SET verification_target_kind = 'candidate', candidate_provenance = $1::jsonb WHERE id = $2",
      [JSON.stringify(builderEvidence.rows[0]?.candidateProvenance), builderEvidenceId]
    );

    const tamperedImageDigest = "d".repeat(64);
    await pool.query(
      "UPDATE issue_verification_runs SET verifier_image_digest = $1, candidate_provenance = jsonb_set(candidate_provenance, '{verifierImageDigest}', to_jsonb($1::text), false), environment_fingerprint = jsonb_set(environment_fingerprint, '{verifierImageDigest}', to_jsonb($1::text), false) WHERE id = $2",
      [tamperedImageDigest, reviewerEvidenceId]
    );
    const imageMismatchApproval = await fetch(`${apiBase}/api/issues/${issue.id}/review`, {
      method: "POST",
      headers: authenticatedHeaders(),
      body: JSON.stringify({ decision: "approve", expectedStatusVersion: reviewStatusVersion, comment: "다른 verifier image candidate evidence는 승인할 수 없다." })
    });
    assert.equal(imageMismatchApproval.status, 409);
    await pool.query(
      "UPDATE issue_verification_runs SET verifier_image_digest = $1, candidate_provenance = jsonb_set(candidate_provenance, '{verifierImageDigest}', to_jsonb($1::text), false), environment_fingerprint = jsonb_set(environment_fingerprint, '{verifierImageDigest}', to_jsonb($1::text), false) WHERE id = $2",
      ["c".repeat(64), reviewerEvidenceId]
    );

    const tamperedManifestSha256 = sha256("tampered-candidate-review-manifest");
    await pool.query(
      "UPDATE issue_verification_runs SET candidate_provenance = jsonb_set(candidate_provenance, '{pin,manifestSha256}', to_jsonb($1::text), false) WHERE id = $2",
      [tamperedManifestSha256, reviewerEvidenceId]
    );
    const provenanceMismatchApproval = await fetch(`${apiBase}/api/issues/${issue.id}/review`, {
      method: "POST",
      headers: authenticatedHeaders(),
      body: JSON.stringify({ decision: "approve", expectedStatusVersion: reviewStatusVersion, comment: "다른 full candidate pin은 승인할 수 없다." })
    });
    assert.equal(provenanceMismatchApproval.status, 409);
    await pool.query(
      "UPDATE issue_verification_runs SET candidate_provenance = jsonb_set(candidate_provenance, '{pin,manifestSha256}', to_jsonb($1::text), false) WHERE id = $2",
      [builderTarget.manifestSha256, reviewerEvidenceId]
    );
    const approved = await request<{ status: string }>(`/api/issues/${issue.id}/review`, "POST", {
      decision: "approve",
      expectedStatusVersion: reviewStatusVersion,
      comment: "Builder와 Reviewer의 exact candidate full pin/image evidence를 확인했다."
    });
    assert.equal(approved.status, "done");

    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [reviewerAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const invalidIssue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "Mismatched candidate receipt binding",
      description: "다른 Issue binding을 가진 receipt는 verifier 실행 전에 fail-closed 해야 한다.",
      acceptanceCriteria: [workspaceCriterion("report", "report.md")],
      executionContract: executionContract({ allowedTools: ["filesystem"], deliveryMode: "candidate_required", budget: { maxIterations: 4, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 2, maxExternalActions: 0 } }),
      priority: 1
    });
    issueIds.push(invalidIssue.id);
    const mismatchedProvider: TrustedCandidateReceiptProvider = {
      async resolveBuilderCandidateReceipt(input) {
        return receiptForRequest(input, randomUUID());
      }
    };
    assert.equal(await workerWithTestRunner(pool, runtime, runner, mismatchedProvider).tick(), 1);
    const [invalidState, invalidEvidence, invalidHeartbeat] = await Promise.all([
      pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [invalidIssue.id]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_verification_runs WHERE issue_id = $1", [invalidIssue.id]),
      pool.query<{ status: string }>("SELECT status FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [invalidIssue.id])
    ]);
    assert.equal(invalidState.rows[0]?.status, "blocked");
    assert.equal(invalidEvidence.rows[0]?.count, 0);
    assert.equal(invalidHeartbeat.rows[0]?.status, "failed");
    assert.equal(candidateTargets.length, 2);

    const missingReceiptIssue = await request<{ id: string }>("/api/issues", "POST", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: builderAgentId,
      title: "Missing candidate receipt",
      description: "candidate_required Issue는 provider가 receipt를 내지 않으면 stage fallback으로 완료될 수 없다.",
      acceptanceCriteria: [workspaceCriterion("report", "report.md")],
      executionContract: executionContract({ allowedTools: ["filesystem"], deliveryMode: "candidate_required", budget: { maxIterations: 4, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 2, maxExternalActions: 0 } }),
      priority: 1
    });
    issueIds.push(missingReceiptIssue.id);
    await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
    const noReceiptProvider: TrustedCandidateReceiptProvider = {
      async resolveBuilderCandidateReceipt() {
        return null;
      }
    };
    assert.equal(await workerWithTestRunner(pool, runtime, runner, noReceiptProvider).tick(), 1);
    const [missingReceiptState, missingReceiptEvidence, missingReceiptHeartbeat, missingReceiptCheckpoint, missingReceiptEvent] = await Promise.all([
      pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [missingReceiptIssue.id]),
      pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_verification_runs WHERE issue_id = $1", [missingReceiptIssue.id]),
      pool.query<{ status: string; errorMessage: string | null }>("SELECT status, error_message AS \"errorMessage\" FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [missingReceiptIssue.id]),
      pool.query<{ blockers: string[] }>("SELECT blockers FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [missingReceiptIssue.id]),
      pool.query<{ completionBlockerCode: string | null }>("SELECT payload->>'completionBlockerCode' AS \"completionBlockerCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.heartbeat.updated' ORDER BY created_at DESC LIMIT 1", [missingReceiptIssue.id])
    ]);
    assert.equal(missingReceiptState.rows[0]?.status, "blocked");
    assert.equal(missingReceiptEvidence.rows[0]?.count, 0);
    assert.equal(missingReceiptHeartbeat.rows[0]?.status, "failed");
    assert.equal(missingReceiptHeartbeat.rows[0]?.errorMessage, "candidate_required Issue에 sealed candidate receipt가 없습니다.");
    assert.deepEqual(missingReceiptCheckpoint.rows[0]?.blockers, ["candidate_receipt_missing"]);
    assert.equal(missingReceiptEvent.rows[0]?.completionBlockerCode, "candidate_receipt_missing");
    assert.equal(candidateTargets.length, 2);
  } finally {
    if (issueIds.length) {
      await pool.query("DELETE FROM issue_verification_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
      await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    }
    await restoreAgents(pool, priorAgents);
    await rm(workspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("Worker와 Reviewer는 registry batch를 독립 실행하고 PASS가 있어야만 done으로 진행한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const workspaceRoot = join(process.cwd(), "runtime", "agents");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(join(workspaceRoot, "r2studio-worker-verifier-"));
  const reviewerWorkspace = await mkdtemp(join(workspaceRoot, "r2studio-reviewer-workspace-"));
  const report = join(workspace, "report.md");
  const sentinel = join(workspace, "runtime-should-not-run");
  const issueIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  const runner = integrationRunner();

  class FixedRuntime implements LlmRuntime {
    public readonly prompts: string[] = [];
    public readonly invocations: RuntimeInvocation[] = [];

    public constructor(private readonly checkpoint: RuntimeResult["checkpoint"], private readonly status: "done" | "in_review" = "done") {}

    public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
      this.prompts.push(input.prompt);
      this.invocations.push(input);
      return { summary: "registry evidence integration", taskPatch: { status: this.status, nextAction: "검토 요청" }, checkpoint: this.checkpoint };
    }
  }

  try {
    await writeFile(report, "verified report", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const candidate = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Registry PASS Issue", description: "Worker와 Reviewer가 동일 registry를 독립 실행합니다.", acceptanceCriteria: [workspaceCriterion("report", "report.md")], executionContract: executionContract({ allowedTools: ["filesystem"], riskClass: "medium", budget: { maxIterations: 8, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 3, maxExternalActions: 0 } }), priority: 1 });
    issueIds.push(candidate.id);
    const runtimeCheckpoint = { artifacts: ["https://example.com/untrusted"], verification: [`sh -c touch ${sentinel}`], blockers: [], nextAction: "검토 요청" };
    const firstRuntime = new FixedRuntime(runtimeCheckpoint);
    assert.equal(await workerWithTestRunner(pool, firstRuntime, runner).tick(), 1);
    assert.match(firstRuntime.prompts[0] ?? "", /verifierKey: workspace\.file\.v1/);
    assert.match(firstRuntime.prompts[0] ?? "", /"artifactPath":"report\.md"/);
    assert.match(firstRuntime.prompts[0] ?? "", /실행 계약\(변경 불가\)/);
    assert.match(firstRuntime.prompts[0] ?? "", /rollback: git_revert/);
    assert.deepEqual(firstRuntime.invocations[0]?.agent.allowedTools, ["filesystem"]);
    assert.equal(firstRuntime.invocations[0]?.agent.maxRuntimeSeconds, 30);
    const builderState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [candidate.id]);
    assert.equal(builderState.rows[0]?.status, "in_review");
    assert.equal(builderState.rows[0]?.statusVersion, 3);
    const workerEvidence = await pool.query<{ id: string; outcome: string; artifactSha: string; duration: number; executionContractRevision: number; executionContractDigest: string; generationId: string | null; generationContentSha256: string | null; generationStageFormatVersion: number | null; generationWorkspaceRootKey: string | null; generationWorkspaceRelativePath: string | null }>("SELECT r.id, r.outcome, r.execution_contract_revision AS \"executionContractRevision\", r.execution_contract_sha256 AS \"executionContractDigest\", r.workspace_generation_id AS \"generationId\", r.workspace_generation_content_sha256 AS \"generationContentSha256\", r.workspace_generation_stage_format_version AS \"generationStageFormatVersion\", r.workspace_generation_root_key AS \"generationWorkspaceRootKey\", r.workspace_generation_relative_path AS \"generationWorkspaceRelativePath\", v.artifact_sha256 AS \"artifactSha\", v.duration_ms AS duration FROM issue_verification_runs r JOIN issue_verification_results v ON v.verification_run_id = r.id WHERE r.issue_id = $1 AND r.source = 'worker'", [candidate.id]);
    assert.equal(workerEvidence.rows[0]?.outcome, "passed");
    assert.match(workerEvidence.rows[0]?.artifactSha ?? "", /^[0-9a-f]{64}$/);
    assert.equal(workerEvidence.rows[0]?.executionContractRevision, 1);
    assert.match(workerEvidence.rows[0]?.executionContractDigest ?? "", /^[0-9a-f]{64}$/);
    assert.ok((workerEvidence.rows[0]?.duration ?? -1) >= 0);
    assert.match(workerEvidence.rows[0]?.generationId ?? "", /^[0-9a-f-]{36}$/);
    assert.match(workerEvidence.rows[0]?.generationContentSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(workerEvidence.rows[0]?.generationStageFormatVersion, 1);
    assert.equal(workerEvidence.rows[0]?.generationWorkspaceRootKey, "agents");
    assert.equal(workerEvidence.rows[0]?.generationWorkspaceRelativePath, basename(workspace));
    const reviewSource = await pool.query<{ reviewSourceVerificationRunId: string | null }>("SELECT review_source_verification_run_id AS \"reviewSourceVerificationRunId\" FROM issues WHERE id = $1", [candidate.id]);
    assert.equal(reviewSource.rows[0]?.reviewSourceVerificationRunId, workerEvidence.rows[0]?.id);
    await assert.rejects(access(sentinel));

    await pool.query("UPDATE agents SET status = 'active' WHERE id = $1", [reviewerAgentId]);
    const directApprove = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: builderState.rows[0]?.statusVersion, comment: "Reviewer batch 없이 완료를 시도한다." }) });
    assert.equal(directApprove.status, 409);
    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [builderAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [reviewerAgentId, basename(reviewerWorkspace), JSON.stringify(["filesystem", "git", "test"])]);
    assert.equal(await workerWithTestRunner(pool, new FixedRuntime(runtimeCheckpoint), runner).tick(), 1);
    const reviewerEvidence = await pool.query<{ id: string; outcome: string; count: number; workspaceFingerprint: string; generationId: string | null; generationContentSha256: string | null; generationStageFormatVersion: number | null; generationWorkspaceRootKey: string | null; generationWorkspaceRelativePath: string | null }>("SELECT r.id, r.outcome, r.workspace_fingerprint_sha256 AS \"workspaceFingerprint\", r.workspace_generation_id AS \"generationId\", r.workspace_generation_content_sha256 AS \"generationContentSha256\", r.workspace_generation_stage_format_version AS \"generationStageFormatVersion\", r.workspace_generation_root_key AS \"generationWorkspaceRootKey\", r.workspace_generation_relative_path AS \"generationWorkspaceRelativePath\", (SELECT count(*)::int FROM issue_verification_results v WHERE v.verification_run_id = r.id) AS count FROM issue_verification_runs r WHERE r.issue_id = $1 AND r.source = 'reviewer'", [candidate.id]);
    assert.equal(reviewerEvidence.rows[0]?.outcome, "passed");
    assert.equal(reviewerEvidence.rows[0]?.count, 1);
    assert.equal(reviewerEvidence.rows[0]?.generationId, workerEvidence.rows[0]?.generationId);
    assert.equal(reviewerEvidence.rows[0]?.generationContentSha256, workerEvidence.rows[0]?.generationContentSha256);
    assert.equal(reviewerEvidence.rows[0]?.generationStageFormatVersion, workerEvidence.rows[0]?.generationStageFormatVersion);
    assert.equal(reviewerEvidence.rows[0]?.generationWorkspaceRootKey, workerEvidence.rows[0]?.generationWorkspaceRootKey);
    assert.equal(reviewerEvidence.rows[0]?.generationWorkspaceRelativePath, workerEvidence.rows[0]?.generationWorkspaceRelativePath);

    const reviewerEvidenceId = reviewerEvidence.rows[0]?.id;
    const reviewerGenerationContentSha256 = reviewerEvidence.rows[0]?.generationContentSha256;
    const reviewerWorkspaceFingerprint = reviewerEvidence.rows[0]?.workspaceFingerprint;
    assert.ok(reviewerEvidenceId);
    assert.ok(reviewerGenerationContentSha256);
    assert.match(reviewerWorkspaceFingerprint ?? "", /^[0-9a-f]{64}$/);
    await pool.query("UPDATE issue_verification_runs SET workspace_generation_content_sha256 = $1 WHERE id = $2", [sha256("tampered-review-generation"), reviewerEvidenceId]);
    const mismatchedGenerationApprove = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: builderState.rows[0]?.statusVersion, comment: "Builder와 다른 Reviewer generation은 완료를 승인할 수 없다." }) });
    assert.equal(mismatchedGenerationApprove.status, 409);
    await pool.query("UPDATE issue_verification_runs SET workspace_generation_content_sha256 = $1 WHERE id = $2", [reviewerGenerationContentSha256, reviewerEvidenceId]);

    await pool.query("UPDATE issue_verification_runs SET environment_fingerprint = jsonb_set(environment_fingerprint, '{controlProfile,digest}', to_jsonb($1::text), false) WHERE id = $2", [sha256("tampered-review-control-profile"), reviewerEvidenceId]);
    const mismatchedProfileApprove = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: builderState.rows[0]?.statusVersion, comment: "Builder와 다른 control-plane profile은 완료를 승인할 수 없다." }) });
    assert.equal(mismatchedProfileApprove.status, 409);
    await pool.query("UPDATE issue_verification_runs SET environment_fingerprint = jsonb_set(environment_fingerprint, '{controlProfile,digest}', to_jsonb($1::text), false) WHERE id = $2", [integrationControlProfile.digest, reviewerEvidenceId]);

    await pool.query("UPDATE issue_verification_runs SET environment_fingerprint = jsonb_set(environment_fingerprint, '{controlProfileReceipt,workspaceFingerprint}', to_jsonb($1::text), false) WHERE id = $2", ["0".repeat(64), reviewerEvidenceId]);
    const mismatchedReceiptApprove = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: builderState.rows[0]?.statusVersion, comment: "현재 Reviewer generation과 다른 control-plane baseline receipt는 완료를 승인할 수 없다." }) });
    assert.equal(mismatchedReceiptApprove.status, 409);
    await pool.query("UPDATE issue_verification_runs SET environment_fingerprint = jsonb_set(environment_fingerprint, '{controlProfileReceipt,workspaceFingerprint}', to_jsonb($1::text), false) WHERE id = $2", [reviewerWorkspaceFingerprint, reviewerEvidenceId]);

    const rejectedAfterPass = await request<{ status: string; statusVersion: number }>(`/api/issues/${candidate.id}/review`, "POST", { decision: "reject", expectedStatusVersion: builderState.rows[0]?.statusVersion, comment: "동일 계약의 재실행과 Reviewer freshness를 검증하기 위해 반려한다." });
    assert.equal(rejectedAfterPass.status, "blocked");
    assert.equal(rejectedAfterPass.statusVersion, 4);
    const revisedContract = await request<{ statusVersion: number; executionContractRevision: number }>(`/api/issues/${candidate.id}/execution-contract`, "PUT", { expectedStatusVersion: rejectedAfterPass.statusVersion, executionContract: executionContract({ allowedTools: ["filesystem"], riskClass: "medium", budget: { maxIterations: 8, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 3, maxExternalActions: 0 } }), comment: "Reviewer 반려 뒤 새 execution contract revision을 등록한다." });
    assert.equal(revisedContract.executionContractRevision, 2);
    assert.equal(revisedContract.statusVersion, 5);
    const resumed = await request<{ status: string; statusVersion: number }>(`/api/issues/${candidate.id}/status`, "PATCH", { status: "todo", expectedStatusVersion: revisedContract.statusVersion, comment: "새 execution contract revision으로 재실행한다." });
    assert.equal(resumed.status, "todo");
    assert.equal(resumed.statusVersion, 6);
    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [reviewerAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    assert.equal(await workerWithTestRunner(pool, new FixedRuntime(runtimeCheckpoint), runner).tick(), 1);
    const rerunState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [candidate.id]);
    assert.deepEqual(rerunState.rows[0], { status: "in_review", statusVersion: 8 });
    const staleApprove = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: rerunState.rows[0]?.statusVersion, comment: "이전 contract revision의 Reviewer PASS는 새 계약을 승인할 수 없다." }) });
    assert.equal(staleApprove.status, 409);
    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [builderAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [reviewerAgentId, basename(reviewerWorkspace), JSON.stringify(["filesystem", "git", "test"])]);
    assert.equal(await workerWithTestRunner(pool, new FixedRuntime(runtimeCheckpoint), runner).tick(), 1);
    const freshReviewerEvidence = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_verification_runs WHERE issue_id = $1 AND source = 'reviewer' AND issue_status_version = $2 AND execution_contract_revision = 2", [candidate.id, rerunState.rows[0]?.statusVersion]);
    assert.equal(freshReviewerEvidence.rows[0]?.count, 1);
    const originalContract = await pool.query<{ scope: unknown }>("SELECT scope FROM issue_execution_contracts WHERE issue_id = $1 AND execution_contract_revision = 2", [candidate.id]);
    assert.ok(originalContract.rows[0]);
    await pool.query("UPDATE issue_execution_contracts SET scope = jsonb_set(scope, '{summary}', '\"digest가 갱신되지 않은 직접 DB 변경은 승인 근거가 될 수 없습니다.\"'::jsonb) WHERE issue_id = $1 AND execution_contract_revision = 2", [candidate.id]);
    const tamperedApprove = await fetch(`${apiBase}/api/issues/${candidate.id}/review`, { method: "POST", headers: authenticatedHeaders(), body: JSON.stringify({ decision: "approve", expectedStatusVersion: rerunState.rows[0]?.statusVersion, comment: "digest가 맞지 않는 계약 snapshot은 완료를 승인할 수 없다." }) });
    assert.equal(tamperedApprove.status, 409);
    await pool.query("UPDATE issue_execution_contracts SET scope = $1::jsonb WHERE issue_id = $2 AND execution_contract_revision = 2", [JSON.stringify(originalContract.rows[0]?.scope), candidate.id]);
    const approved = await request<{ status: string; statusVersion: number }>(`/api/issues/${candidate.id}/review`, "POST", { decision: "approve", expectedStatusVersion: rerunState.rows[0]?.statusVersion, comment: "현재 cycle의 독립 Reviewer verifier batch를 확인하고 승인한다." });
    assert.equal(approved.status, "done");
    assert.equal(approved.statusVersion, 9);
    const activity = await request<{ verificationRuns: Array<{ source: string; outcome: string; generationId: string | null; generationWorkspaceRelativePath: string | null }>; verificationResults: Array<{ criterionId: string }>; reviewSourceVerificationRunId: string | null }>(`/api/issues/${candidate.id}/activity`, "GET");
    assert.deepEqual(activity.verificationRuns.map((run) => run.source).sort(), ["reviewer", "reviewer", "worker", "worker"]);
    assert.equal(activity.verificationResults.filter((result) => result.criterionId === "report").length, 4);
    assert.ok(activity.verificationRuns.every((run) => run.generationId !== null && run.generationWorkspaceRelativePath === basename(workspace)));
    assert.equal(activity.reviewSourceVerificationRunId, null);

    await pool.query("UPDATE agents SET status = 'paused' WHERE id = $1", [reviewerAgentId]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const missing = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Registry FAIL Issue", description: "Runtime 자기보고만으로 review 진입할 수 없음을 검증합니다.", acceptanceCriteria: [workspaceCriterion("missing", "missing.md")], executionContract: executionContract({ allowedTools: ["filesystem"], budget: { maxIterations: 8, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 1, maxExternalActions: 0 } }), priority: 1 });
    issueIds.push(missing.id);
    assert.equal(await workerWithTestRunner(pool, new FixedRuntime(runtimeCheckpoint), runner).tick(), 1);
    const missingState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [missing.id]);
    const missingEvidence = await pool.query<{ outcome: string }>("SELECT outcome FROM issue_verification_results WHERE issue_id = $1", [missing.id]);
    const missingHeartbeat = await pool.query<{ status: string; errorClass: string | null; errorFingerprint: string | null }>("SELECT status, error_class AS \"errorClass\", error_fingerprint AS \"errorFingerprint\" FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 1", [missing.id]);
    const missingCheckpointMetadata = await pool.query<{ errorClass: string | null; errorFingerprint: string | null }>("SELECT error_class AS \"errorClass\", error_fingerprint AS \"errorFingerprint\" FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [missing.id]);
    const missingFailureActivity = await pool.query<{ payload: { errorClass?: string; errorFingerprint?: string } }>("SELECT payload FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.heartbeat.updated' ORDER BY created_at DESC LIMIT 1", [missing.id]);
    assert.equal(missingState.rows[0]?.status, "blocked");
    assert.equal(missingState.rows[0]?.statusVersion, 3);
    assert.equal(missingEvidence.rows[0]?.outcome, "fail");
    assert.equal(missingHeartbeat.rows[0]?.status, "failed");
    assert.equal(missingHeartbeat.rows[0]?.errorClass, "verification_evidence_incomplete");
    assert.match(missingHeartbeat.rows[0]?.errorFingerprint ?? "", /^[0-9a-f]{64}$/);
    assert.equal(missingCheckpointMetadata.rows[0]?.errorClass, "verification_evidence_incomplete");
    assert.equal(missingCheckpointMetadata.rows[0]?.errorFingerprint, missingHeartbeat.rows[0]?.errorFingerprint);
    assert.equal(missingFailureActivity.rows[0]?.payload.errorClass, "verification_evidence_incomplete");
    assert.equal(missingFailureActivity.rows[0]?.payload.errorFingerprint, missingHeartbeat.rows[0]?.errorFingerprint);
    const resumedAfterVerifierFailure = await request<{ status: string; statusVersion: number }>(`/api/issues/${missing.id}/status`, "PATCH", { status: "todo", expectedStatusVersion: missingState.rows[0]?.statusVersion, comment: "실패 예산 차단을 검증하기 위해 재개 요청을 기록한다." });
    assert.equal(resumedAfterVerifierFailure.status, "todo");
    assert.equal(resumedAfterVerifierFailure.statusVersion, 4);
    await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
    const exhaustedRuntime = new FixedRuntime(runtimeCheckpoint);
    assert.equal(await workerWithTestRunner(pool, exhaustedRuntime, runner).tick(), 1);
    const failureBudgetState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [missing.id]);
    const failureBudgetEvent = await pool.query<{ reasonCode: string }>("SELECT payload->>'reasonCode' AS \"reasonCode\" FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.checkout.blocked' ORDER BY created_at DESC LIMIT 1", [missing.id]);
    assert.equal(exhaustedRuntime.invocations.length, 0);
    assert.deepEqual(failureBudgetState.rows[0], { status: "blocked", statusVersion: 5 });
    assert.equal(failureBudgetEvent.rows[0]?.reasonCode, "failure_budget_exhausted");
    await assert.rejects(access(sentinel));
  } finally {
    if (issueIds.length) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
      await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    }
    await restoreAgents(pool, priorAgents);
    await rm(workspace, { recursive: true, force: true });
    await rm(reviewerWorkspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("Worker 자동 재시도는 현재 계약의 실패 상한까지만 실행한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const issueIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await activateAgentForWorker(pool, builderAgentId, ["filesystem"]);
    for (const maxFailures of [1, 2, 4]) {
      const contract = executionContract({ allowedTools: ["filesystem"], budget: { maxIterations: 8, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures, maxExternalActions: 0 } });
      const issue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: `실패 예산 ${maxFailures}회`, description: "실패 예산 안에서만 자동 재시도를 허용한다.", acceptanceCriteria: [workspaceCriterion("missing", "missing.md")], executionContract: contract, priority: 1 });
      issueIds.push(issue.id);
      let calls = 0;
      const worker = workerWithTestRunner(pool, {
        async run() {
          calls += 1;
          throw new Error("synthetic runtime failure");
        }
      });
      for (let attempt = 1; attempt <= maxFailures; attempt += 1) {
        await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
        assert.equal(await worker.tick(), 1);
        assert.equal(calls, attempt);
        const state = await pool.query<{ status: string }>("SELECT status::text AS status FROM issues WHERE id = $1", [issue.id]);
        assert.equal(state.rows[0]?.status, "blocked");
        await pool.query("UPDATE issue_checkpoints SET created_at = now() - interval '16 seconds' WHERE issue_id = $1", [issue.id]);
      }
      await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
      assert.equal(await worker.tick(), 0, `maxFailures=${maxFailures} must not auto-requeue`);
      assert.equal(calls, maxFailures);
      const runs = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE issue_id = $1 AND status = 'failed'", [issue.id]);
      const retries = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.execution.retry_scheduled'", [issue.id]);
      assert.equal(runs.rows[0]?.count, maxFailures);
      assert.equal(retries.rows[0]?.count, maxFailures - 1);
    }
  } finally {
    if (issueIds.length) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
      await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    }
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("Continual Harness는 PASS evidence 후보만 승인 적용하고 rollback한다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const workspaceRoot = join(process.cwd(), "runtime", "agents");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(join(workspaceRoot, "r2studio-learning-proposal-"));
  const issueIds: string[] = [];
  const wikiIds: string[] = [];
  const priorAgents = await snapshotAgents(pool);
  const runner = integrationRunner();

  class LearningRuntime implements LlmRuntime {
    public async run(): Promise<RuntimeResult> {
      return {
        summary: "PASS evidence에 근거한 재사용 규칙 후보를 만들었습니다.",
        taskPatch: { status: "in_review", nextAction: "검증 근거를 검토합니다." },
        checkpoint: { artifacts: ["report.md"], verification: ["workspace.file.v1 PASS"], blockers: [], nextAction: "검증 근거를 검토합니다." },
        learningCandidates: [{
          targetKind: "memory",
          scope: "company",
          title: "보고서 artifact 검증 순서",
          rationale: "동일한 artifact 누락 실패를 예방하려면 저장 전 verifier 결과를 확인해야 합니다.",
          expectedOutcome: "후속 Issue에서 artifact 누락으로 인한 재실행을 줄입니다.",
          payload: { claim: "보고서 artifact는 verifier PASS 뒤에만 완료 근거로 사용한다.", evidence: "workspace.file.v1이 report.md를 PASS로 기록했다.", reuseWhen: "파일 산출물을 완료 근거로 제출할 때", confidence: 0.95, visibility: "shared" }
        }]
      };
    }
  }

  try {
    await writeFile(join(workspace, "report.md"), "learning proposal evidence", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const issue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Continual Harness evidence", description: "검증을 통과한 재사용 규칙만 학습 후보로 제안합니다.", acceptanceCriteria: [workspaceCriterion("report", "report.md")], executionContract: executionContract({ allowedTools: ["filesystem"], budget: { maxIterations: 4, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 2, maxExternalActions: 0 } }), priority: 1 });
    issueIds.push(issue.id);
    assert.equal(await workerWithTestRunner(pool, new LearningRuntime(), runner).tick(), 1);

    const proposals = await request<Array<{ id: string; issueId: string; verificationRunId: string; targetKind: string; status: string }>>("/api/learning-proposals", "GET");
    const proposal = proposals.find((item) => item.issueId === issue.id);
    assert.ok(proposal);
    assert.equal(proposal.targetKind, "memory");
    assert.equal(proposal.status, "pending_review");
    assert.match(proposal.verificationRunId, /^[0-9a-f-]{36}$/);

    const approved = await request<{ status: string; appliedTargetId: string; appliedRevision: number }>(`/api/learning-proposals/${proposal.id}/approve`, "POST", { decisionNote: "PASS evidence와 현재 execution contract 결속을 확인했다." });
    assert.equal(approved.status, "approved");
    assert.match(approved.appliedTargetId, /^[0-9a-f-]{36}$/);
    assert.equal(approved.appliedRevision, 1);
    wikiIds.push(approved.appliedTargetId);
    const approvedWiki = await pool.query<{ authority: string; source: string; status: string }>("SELECT authority, source, status::text AS status FROM wiki_pages WHERE id = $1", [approved.appliedTargetId]);
    assert.deepEqual(approvedWiki.rows[0], { authority: "learned", source: "approved_agent", status: "approved" });

    const rolledBack = await request<{ status: string; appliedTargetId: string }>(`/api/learning-proposals/${proposal.id}/rollback`, "POST", { decisionNote: "후속 검토에서 해당 규칙의 적용을 중단한다." });
    assert.equal(rolledBack.status, "rolled_back");
    const rolledBackWiki = await pool.query<{ status: string }>("SELECT status::text AS status FROM wiki_pages WHERE id = $1", [approved.appliedTargetId]);
    assert.equal(rolledBackWiki.rows[0]?.status, "rejected");

    const failedIssue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Continual Harness 실패 evidence", description: "실패한 verifier 결과에서는 학습 후보를 저장하면 안 됩니다.", acceptanceCriteria: [workspaceCriterion("missing", "missing.md")], executionContract: executionContract({ allowedTools: ["filesystem"], budget: { maxIterations: 4, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 2, maxExternalActions: 0 } }), priority: 1 });
    issueIds.push(failedIssue.id);
    await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
    assert.equal(await workerWithTestRunner(pool, new LearningRuntime(), runner).tick(), 1);
    const failedProposals = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM learning_proposals WHERE company_id = $1 AND issue_id = $2", [COMPANY_ID, failedIssue.id]);
    assert.equal(failedProposals.rows[0]?.count, 0);
  } finally {
    if (wikiIds.length) await pool.query("DELETE FROM wiki_pages WHERE id = ANY($1::uuid[])", [wikiIds]);
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    await restoreAgents(pool, priorAgents);
    await rm(workspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("Worker는 수신 handoff를 prompt에 전달한 뒤 queued receipt를 한 번만 delivered로 바꾼다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const workspaceRoot = join(process.cwd(), "runtime", "agents");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(join(workspaceRoot, "r2studio-inbox-delivery-"));
  const priorAgents = await snapshotAgents(pool);
  let issueId: string | undefined;
  try {
    await writeFile(join(workspace, "report.md"), "inbox delivery evidence", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1", [builderAgentId, basename(workspace), JSON.stringify(["filesystem", "git", "test"])]);
    const issue = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: builderAgentId, title: "Inbox delivery Issue", description: "Worker가 수신 handoff를 prompt에 넣은 시점에만 delivery를 기록합니다.", acceptanceCriteria: [workspaceCriterion("report", "report.md")], executionContract: executionContract({ allowedTools: ["filesystem"], budget: { maxIterations: 4, maxRuntimeSeconds: 30, maxCostCents: 10_000, maxFailures: 2, maxExternalActions: 0 } }), priority: 1 });
    issueId = issue.id;
    const handoff = await request<{ id: string }>("/api/collaboration-handoffs", "POST", { issueId: issue.id, fromAgentId: reviewerAgentId, toAgentId: builderAgentId, kind: "consultation", message: "검증 근거가 Issue 수락 기준을 충족하는지 확인하세요." });
    class InboxRuntime implements LlmRuntime {
      public prompt = "";
      public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
        this.prompt = input.prompt;
        return { summary: "Inbox를 포함해 검증했습니다.", taskPatch: { status: "in_review", nextAction: "검증 결과를 검토합니다." }, checkpoint: { artifacts: ["report.md"], verification: ["workspace.file.v1 PASS"], blockers: [], nextAction: "검증 결과를 검토합니다." } };
      }
    }
    const runtime = new InboxRuntime();
    assert.equal(await workerWithTestRunner(pool, runtime, integrationRunner()).tick(), 1);
    assert.match(runtime.prompt, /# 수신 협업 요청/);
    assert.match(runtime.prompt, /검증 근거가 Issue 수락 기준을 충족하는지 확인하세요/);
    const delivered = await pool.query<{ status: string; statusVersion: number; deliveredAt: Date | null }>("SELECT status, status_version AS \"statusVersion\", delivered_at AS \"deliveredAt\" FROM agent_inbox_receipts WHERE handoff_id = $1", [handoff.id]);
    assert.equal(delivered.rows[0]?.status, "delivered");
    assert.equal(delivered.rows[0]?.statusVersion, 2);
    assert.ok(delivered.rows[0]?.deliveredAt);
  } finally {
    if (issueId) await pool.query("DELETE FROM issues WHERE id = $1", [issueId]);
    await restoreAgents(pool, priorAgents);
    await rm(workspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("할당 업무가 없는 직원은 LLM 실행이나 heartbeat를 만들지 않는다", { skip: integrationSkip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const priorAgents = await snapshotAgents(pool);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL WHERE id = $1", [builderAgentId]);
    const before = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE agent_id = $1", [builderAgentId]);
    assert.equal(await workerWithTestRunner(pool, new DeterministicRuntime()).tick(), 0);
    const after = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE agent_id = $1", [builderAgentId]);
    assert.equal(after.rows[0]?.count, before.rows[0]?.count);
  } finally {
    await restoreAgents(pool, priorAgents);
    await pool.end();
  }
});

test("로컬 createApp은 audit/activity insert 실패 시 생성과 복합 mutation을 함께 rollback한다", { skip: !databaseUrl }, async () => {
  if (!databaseUrl) return;
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const companyId = randomUUID();
  const suffix = randomUUID().replaceAll("-", "");
  let principalId: string | undefined;
  let localApi: LocalApiFixture | undefined;
  let trigger: EventInsertFailureTrigger | undefined;

  try {
    await pool.query(
      "INSERT INTO companies (id, name, mission) VALUES ($1, $2, $3)",
      [companyId, `Atomicity Integration ${suffix}`, "감사 이벤트 실패가 business write를 rollback하는지 격리 검증합니다."]
    );
    const owner = await createIntegrationIdentity(pool, companyId, "owner", `Atomicity Owner ${suffix}`);
    principalId = owner.principalId;
    localApi = await startLocalApi(pool);
    const request = async (path: string, body: unknown): Promise<Response> => fetch(`${localApi?.baseUrl ?? ""}${path}`, {
      method: "POST",
      headers: authenticatedHeaders(owner),
      body: JSON.stringify(body)
    });

    const failedGoalTitle = `activity failure goal ${suffix}`;
    trigger = await installEventInsertFailure(pool, {
      companyId,
      eventTable: "activity_events",
      eventType: "goal.created",
      fixture: { kind: "goal_title", value: failedGoalTitle },
      nameSuffix: `${suffix}_goal`
    });
    const failedGoalResponse = await request("/api/goals", {
      title: failedGoalTitle,
      description: "activity insert가 실패하면 Goal 생성도 commit되면 안 됩니다.",
      acceptanceCriteria: ["Goal과 activity event가 함께 rollback된다."],
      ownerAgentId: null,
      parentGoalId: null,
      targetAt: null
    });
    assert.equal(failedGoalResponse.status, 500);
    await trigger.remove();
    trigger = undefined;
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM goals WHERE company_id = $1 AND title = $2", [companyId, failedGoalTitle]), 0);
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM activity_events WHERE company_id = $1 AND event_type = 'goal.created'", [companyId]), 0);

    const successfulGoalTitle = `activity success goal ${suffix}`;
    const successfulGoalResponse = await request("/api/goals", {
      title: successfulGoalTitle,
      description: "trigger를 제거한 뒤 Goal과 activity event가 함께 저장되어야 합니다.",
      acceptanceCriteria: ["Goal 생성과 activity event 저장이 성공한다."],
      ownerAgentId: null,
      parentGoalId: null,
      targetAt: null
    });
    assert.equal(successfulGoalResponse.status, 201);
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM goals WHERE company_id = $1 AND title = $2", [companyId, successfulGoalTitle]), 1);
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM activity_events WHERE company_id = $1 AND event_type = 'goal.created'", [companyId]), 1);

    const failedIssueTitle = `activity failure issue ${suffix}`;
    trigger = await installEventInsertFailure(pool, {
      companyId,
      eventTable: "activity_events",
      eventType: "issue.created",
      fixture: { kind: "issue_title", value: failedIssueTitle },
      nameSuffix: `${suffix}_issue`
    });
    const failedIssueResponse = await request("/api/issues", {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      assigneeAgentId: null,
      title: failedIssueTitle,
      description: "criterion과 execution contract를 포함한 Issue 생성은 activity와 하나의 transaction이어야 합니다.",
      acceptanceCriteria: [workspaceCriterion("atomicity-report", "atomicity-report.md")],
      executionContract: executionContract(),
      priority: 3
    });
    assert.equal(failedIssueResponse.status, 500);
    await trigger.remove();
    trigger = undefined;
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM issues WHERE company_id = $1 AND title = $2", [companyId, failedIssueTitle]), 0);
    assert.equal(
      await countRows(
        pool,
        `SELECT count(*)::int AS count
         FROM issue_acceptance_criteria criteria
         JOIN issues issue ON issue.id = criteria.issue_id
         WHERE issue.company_id = $1 AND issue.title = $2`,
        [companyId, failedIssueTitle]
      ),
      0
    );
    assert.equal(
      await countRows(
        pool,
        `SELECT count(*)::int AS count
         FROM issue_execution_contracts contract
         JOIN issues issue ON issue.id = contract.issue_id
         WHERE issue.company_id = $1 AND issue.title = $2`,
        [companyId, failedIssueTitle]
      ),
      0
    );
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM activity_events WHERE company_id = $1 AND event_type = 'issue.created'", [companyId]), 0);

    const task = await pool.query<{ id: string }>(
      "INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority) VALUES ($1, NULL, $2, $3, $4, 3) RETURNING id",
      [companyId, `approval task ${suffix}`, "감사 insert 실패 시 완료 처리도 rollback되어야 합니다.", "승인 결과를 확인한다."]
    );
    const taskId = task.rows[0]?.id;
    assert.ok(taskId);
    const approval = await pool.query<{ id: string }>(
      "INSERT INTO approvals (company_id, task_id, requested_by_agent_id, kind, payload) VALUES ($1, $2, NULL, 'task_completion', '{}'::jsonb) RETURNING id",
      [companyId, taskId]
    );
    const approvalId = approval.rows[0]?.id;
    assert.ok(approvalId);

    const failedApprovalDecisionNote = `감사 event 실패 rollback 검증 ${suffix}`;
    trigger = await installEventInsertFailure(pool, {
      companyId,
      eventTable: "audit_events",
      eventType: "approval.approved",
      fixture: { kind: "approval_decision_note", value: failedApprovalDecisionNote },
      nameSuffix: `${suffix}_approval`
    });
    const failedApprovalResponse = await request(`/api/approvals/${approvalId}/approve`, { decisionNote: failedApprovalDecisionNote });
    assert.equal(failedApprovalResponse.status, 500);
    await trigger.remove();
    trigger = undefined;
    const approvalAfterFailure = await pool.query<{ status: string; decisionNote: string | null; decidedAt: Date | null }>(
      "SELECT status::text AS status, decision_note AS \"decisionNote\", decided_at AS \"decidedAt\" FROM approvals WHERE id = $1",
      [approvalId]
    );
    const taskAfterFailure = await pool.query<{ status: string }>("SELECT status::text AS status FROM tasks WHERE id = $1", [taskId]);
    assert.deepEqual(approvalAfterFailure.rows[0], { status: "pending", decisionNote: null, decidedAt: null });
    assert.equal(taskAfterFailure.rows[0]?.status, "todo");
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM audit_events WHERE company_id = $1 AND event_type = 'approval.approved'", [companyId]), 0);

    const successfulApprovalResponse = await request(`/api/approvals/${approvalId}/approve`, { decisionNote: "trigger 제거 뒤 승인 성공 검증" });
    assert.equal(successfulApprovalResponse.status, 200);
    const approvalAfterSuccess = await pool.query<{ status: string; decisionNote: string | null }>(
      "SELECT status::text AS status, decision_note AS \"decisionNote\" FROM approvals WHERE id = $1",
      [approvalId]
    );
    const taskAfterSuccess = await pool.query<{ status: string }>("SELECT status::text AS status FROM tasks WHERE id = $1", [taskId]);
    assert.deepEqual(approvalAfterSuccess.rows[0], { status: "approved", decisionNote: "trigger 제거 뒤 승인 성공 검증" });
    assert.equal(taskAfterSuccess.rows[0]?.status, "done");
    assert.equal(await countRows(pool, "SELECT count(*)::int AS count FROM audit_events WHERE company_id = $1 AND event_type = 'approval.approved'", [companyId]), 1);
  } finally {
    if (trigger) await trigger.remove();
    if (localApi) await localApi.close();
    await pool.query("DELETE FROM companies WHERE id = $1", [companyId]);
    if (principalId) await pool.query("DELETE FROM auth_principals WHERE id = $1", [principalId]);
    await pool.end();
  }
});

test("bootstrap LOGIN lifecycle은 usable token handoff 뒤 NOLOGIN으로 폐기하고 새 비밀번호로만 재활성화한다", { skip: runtimeRoleIntegrationSkip }, async () => {
  if (!databaseUrl) {
    throw new Error("bootstrap LOGIN lifecycle 검증 DSN이 준비되지 않았습니다.");
  }
  const adminPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const replacementPassword = `bootstrap-login-${randomUUID().replaceAll("-", "")}`;
  try {
    const before = await adminPool.query<{ canLogin: boolean }>("SELECT rolcanlogin AS \"canLogin\" FROM pg_roles WHERE rolname = 'r2studio_bootstrap'");
    assert.equal(before.rows[0]?.canLogin, true);
    assert.deepEqual(await manageBootstrapLogin(adminPool, { action: "disable" }), { action: "disable", priorLoginEnabled: true });
    const disabled = await adminPool.query<{ canLogin: boolean }>("SELECT rolcanlogin AS \"canLogin\" FROM pg_roles WHERE rolname = 'r2studio_bootstrap'");
    assert.equal(disabled.rows[0]?.canLogin, false);
    assert.deepEqual(await manageBootstrapLogin(adminPool, { action: "enable", password: replacementPassword }), { action: "enable", priorLoginEnabled: false });
    const enabled = await adminPool.query<{ canLogin: boolean; dangerous: boolean; canInherit: boolean; connectionLimit: number }>(
      `SELECT rolcanlogin AS "canLogin",
              rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication AS dangerous,
              rolinherit AS "canInherit",
              rolconnlimit AS "connectionLimit"
         FROM pg_roles
        WHERE rolname = 'r2studio_bootstrap'`
    );
    assert.deepEqual(enabled.rows, [{ canLogin: true, dangerous: false, canInherit: false, connectionLimit: 1 }]);
  } finally {
    await adminPool.end();
  }
});

interface LocalApiFixture {
  readonly baseUrl: string;
  close(): Promise<void>;
}

interface EventInsertFailureTrigger {
  remove(): Promise<void>;
}

type EventTable = "audit_events" | "activity_events";
type EventFailureFixture =
  | { readonly kind: "goal_title"; readonly value: string }
  | { readonly kind: "issue_title"; readonly value: string }
  | { readonly kind: "approval_decision_note"; readonly value: string };

async function startLocalApi(pool: pg.Pool): Promise<LocalApiFixture> {
  const server = createServer(createApp(pool));
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeLocalApiServer(server);
    throw new Error("격리 createApp listener의 TCP 주소를 확인하지 못했습니다.");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeLocalApiServer(server)
  };
}

async function closeLocalApiServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections();
  });
}

async function installEventInsertFailure(
  pool: pg.Pool,
  input: {
    readonly companyId: string;
    readonly eventTable: EventTable;
    readonly eventType: string;
    readonly fixture: EventFailureFixture;
    readonly nameSuffix: string;
  }
): Promise<EventInsertFailureTrigger> {
  const identifierSuffix = input.nameSuffix.slice(-20);
  const functionName = `atomicity_failure_fn_${identifierSuffix}`;
  const triggerName = `atomicity_failure_tr_${identifierSuffix}`;
  const quotedFunctionName = quoteSqlIdentifier(functionName);
  const quotedTriggerName = quoteSqlIdentifier(triggerName);
  const companyLiteral = quoteSqlLiteral(input.companyId);
  const eventLiteral = quoteSqlLiteral(input.eventType);
  const fixturePredicate = eventFailureFixturePredicate(input.fixture, companyLiteral);
  try {
    await pool.query(
      `CREATE FUNCTION ${quotedFunctionName}()
       RETURNS trigger
       LANGUAGE plpgsql
       AS $atomicity$
       BEGIN
         IF NEW.company_id = ${companyLiteral}::uuid
            AND NEW.event_type = ${eventLiteral}
            AND ${fixturePredicate} THEN
           RAISE EXCEPTION 'atomicity integration trigger rejected %', NEW.event_type USING ERRCODE = 'P0001';
         END IF;
         RETURN NEW;
       END;
       $atomicity$;`
    );
    await pool.query(
      `CREATE TRIGGER ${quotedTriggerName}
       BEFORE INSERT ON ${input.eventTable}
       FOR EACH ROW
       EXECUTE FUNCTION ${quotedFunctionName}();`
    );
  } catch (error: unknown) {
    await pool.query(`DROP TRIGGER IF EXISTS ${quotedTriggerName} ON ${input.eventTable}`);
    await pool.query(`DROP FUNCTION IF EXISTS ${quotedFunctionName}()`);
    throw error;
  }
  return {
    remove: async (): Promise<void> => {
      await pool.query(`DROP TRIGGER IF EXISTS ${quotedTriggerName} ON ${input.eventTable}`);
      await pool.query(`DROP FUNCTION IF EXISTS ${quotedFunctionName}()`);
    }
  };
}

function eventFailureFixturePredicate(fixture: EventFailureFixture, companyLiteral: string): string {
  const valueLiteral = quoteSqlLiteral(fixture.value);
  switch (fixture.kind) {
    case "goal_title":
      return `EXISTS (
        SELECT 1
        FROM goals fixture_goal
        WHERE fixture_goal.company_id = ${companyLiteral}::uuid
          AND fixture_goal.id::text = NEW.payload->>'goalId'
          AND fixture_goal.title = ${valueLiteral}
      )`;
    case "issue_title":
      return `EXISTS (
        SELECT 1
        FROM issues fixture_issue
        WHERE fixture_issue.company_id = ${companyLiteral}::uuid
          AND fixture_issue.id = NEW.issue_id
          AND fixture_issue.title = ${valueLiteral}
      )`;
    case "approval_decision_note":
      return `EXISTS (
        SELECT 1
        FROM approvals fixture_approval
        WHERE fixture_approval.company_id = ${companyLiteral}::uuid
          AND fixture_approval.id::text = NEW.payload->>'approvalId'
          AND fixture_approval.decision_note = ${valueLiteral}
      )`;
  }
}

async function countRows(pool: pg.Pool, text: string, values: unknown[]): Promise<number> {
  const result = await pool.query<{ count: number }>(text, values);
  return result.rows[0]?.count ?? 0;
}

function quoteSqlIdentifier(value: string): string {
  return `"${value.replaceAll("\"", "\"\"")}"`;
}

function quoteSqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function snapshotAgents(pool: pg.Pool): Promise<AgentSnapshot[]> {
  const result = await pool.query<AgentSnapshot>("SELECT id, status, runtime_type AS \"runtimeType\", heartbeat_mode AS \"heartbeatMode\", last_heartbeat_at AS \"lastHeartbeatAt\", workspace_path AS \"workspacePath\", workspace_root_key AS \"workspaceRootKey\", workspace_relative_path AS \"workspaceRelativePath\", monthly_spend_cents AS \"monthlySpendCents\", allowed_tools AS \"allowedTools\" FROM agents WHERE company_id = $1", [COMPANY_ID]);
  return result.rows;
}

async function restoreAgents(pool: pg.Pool, agents: readonly AgentSnapshot[]): Promise<void> {
  for (const agent of agents) {
    await pool.query(
      "UPDATE agents SET status = $1, runtime_type = $2, heartbeat_mode = $3, last_heartbeat_at = $4, workspace_path = $5, workspace_root_key = $6, workspace_relative_path = $7, monthly_spend_cents = $8, allowed_tools = $9 WHERE id = $10",
      [agent.status, agent.runtimeType, agent.heartbeatMode, agent.lastHeartbeatAt, agent.workspacePath, agent.workspaceRootKey, agent.workspaceRelativePath, agent.monthlySpendCents, JSON.stringify(agent.allowedTools), agent.id]
    );
  }
}

async function activateAgentForWorker(pool: pg.Pool, agentId: string, allowedTools: readonly string[]): Promise<void> {
  await pool.query(
    "UPDATE agents SET status = 'active', heartbeat_mode = 'task_assigned', last_heartbeat_at = NULL, workspace_path = NULL, workspace_root_key = 'agents', workspace_relative_path = $2, allowed_tools = $3 WHERE id = $1",
    [agentId, sharedWorkerWorkspaceRelativePath, JSON.stringify(allowedTools)]
  );
}

async function issueRequest(method: "POST", body: unknown): Promise<Response> {
  return fetch(`${apiBase}/api/issues`, { method, headers: authenticatedHeaders(), body: JSON.stringify(withExecutionContract(body)) });
}

async function issueStatus(issueId: string, body: unknown): Promise<Response> {
  return fetch(`${apiBase}/api/issues/${issueId}/status`, { method: "PATCH", headers: authenticatedHeaders(), body: JSON.stringify(body) });
}

async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  const payload = path === "/api/issues" && method === "POST" ? withExecutionContract(body) : body;
  const response = await fetch(`${apiBase}${path}`, { method, headers: authenticatedHeaders(), ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  if (!response.ok) throw new Error(`API ${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}

function currentAuthenticationFixtures(): AuthenticationFixtures {
  if (!authenticationFixtures) throw new Error("통합 테스트 인증 fixture가 준비되지 않았습니다.");
  return authenticationFixtures;
}

function authenticatedHeaders(identity = currentAuthenticationFixtures().owner): Record<string, string> {
  return {
    authorization: `Bearer ${identity.token}`,
    "x-r2-company-id": identity.companyId,
    "content-type": "application/json"
  };
}

async function setRuntimeTenantContext(client: pg.PoolClient, companyId: string, source: "api" | "worker"): Promise<void> {
  await client.query(
    `SELECT set_config('r2studio.company_id', $1, true),
            set_config('r2studio.principal_id', '', true),
            set_config('r2studio.context_source', $2, true)`,
    [companyId, source]
  );
}

function isPostgresPermissionDenied(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === "42501";
}

function quotePostgresIdentifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) throw new Error("통합 테스트 role identifier가 올바르지 않습니다.");
  return `"${value}"`;
}

function databaseUrlForDatabase(connectionString: string, databaseName: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(databaseName)) throw new Error("통합 테스트 database identifier가 올바르지 않습니다.");
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function runBootstrapDatabaseRoles(input: {
  adminDatabaseUrl: string;
  apiDatabaseUrl: string;
  bootstrapDatabaseUrl: string;
  migratorDatabaseUrl: string;
  workerDatabaseUrl: string;
}): Promise<void> {
  // control-plane candidate fixture는 `scripts/`를 verifier 대상에 복제하지 않는다.
  // runtime integration에서만 CLI implementation을 불러와 ownership 전 preflight를 검증한다.
  const specifier = "../scripts/" + "bootstrap-db-roles.js";
  const module = await import(specifier) as {
    bootstrapDatabaseRoles: (options: typeof input) => Promise<void>;
  };
  await module.bootstrapDatabaseRoles(input);
}

async function initializeSecurityDefinerDatabase(pool: pg.Pool): Promise<void> {
  const [initialSql, seedSql] = await Promise.all([
    readFile(initialMigrationSource, "utf8"),
    readFile(baselineSeedSource, "utf8")
  ]);
  const client = await pool.connect();
  let transactionOpen = false;
  let schemaOwnerRoleSet = false;
  try {
    await client.query("SET ROLE r2studio_schema_owner");
    schemaOwnerRoleSet = true;
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(initialSql);
    await client.query(seedSql);
    await client.query("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    await client.query("INSERT INTO schema_migrations (name) VALUES ('001_initial.sql')");
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error: unknown) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    if (schemaOwnerRoleSet) await client.query("RESET ROLE");
    client.release();
  }
}

async function copyMigrationsThrough017(targetDirectory: string): Promise<void> {
  await copyMigrationsThrough(targetDirectory, "017_legacy_security_definer_guard.sql");
}

async function copyMigrationsThrough018(targetDirectory: string): Promise<void> {
  await copyMigrationsThrough(targetDirectory, "018_tenant_reference_integrity.sql");
}

async function copyMigrationsThrough019(targetDirectory: string): Promise<void> {
  await copyMigrationsThrough(targetDirectory, "019_default_privilege_guard.sql");
}

async function copyMigrationsThrough(targetDirectory: string, lastMigrationName: string): Promise<void> {
  const names = (await readdir(migrationSourceDirectory))
    .filter((name) => name >= "002_" && name <= lastMigrationName)
    .sort();
  await Promise.all(names.map(async (name) => {
    await copyFile(join(migrationSourceDirectory, name), join(targetDirectory, name));
  }));
}

async function assertOnlyOwnerDefaultPrivileges(pool: pg.Pool): Promise<void> {
  const result = await pool.query<{
    grantable: boolean;
    grantee: string;
    owner: string;
    privilege: string;
    scope: string;
    type: string;
  }>(
    `WITH owner_role AS (
       SELECT role.oid, role.rolname
       FROM pg_roles role
       WHERE role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner')
     ),
     default_kind(kind) AS (
       VALUES ('r'::"char"), ('S'::"char"), ('f'::"char"), ('T'::"char"), ('n'::"char")
     ),
     global_acl AS (
       SELECT owner_role.oid AS owner_oid,
              owner_role.rolname AS owner_name,
              '<global>'::TEXT AS scope_name,
              default_kind.kind,
              privilege.grantee,
              privilege.privilege_type,
              privilege.is_grantable
       FROM owner_role
       CROSS JOIN default_kind
       LEFT JOIN pg_default_acl default_acl
         ON default_acl.defaclrole = owner_role.oid
        AND default_acl.defaclnamespace = 0
        AND default_acl.defaclobjtype = default_kind.kind
       CROSS JOIN LATERAL aclexplode(COALESCE(default_acl.defaclacl, acldefault(default_kind.kind, owner_role.oid))) privilege
     ),
     public_schema_acl AS (
       SELECT owner_role.oid AS owner_oid,
              owner_role.rolname AS owner_name,
              namespace.nspname AS scope_name,
              default_acl.defaclobjtype AS kind,
              privilege.grantee,
              privilege.privilege_type,
              privilege.is_grantable
       FROM pg_default_acl default_acl
       JOIN owner_role ON owner_role.oid = default_acl.defaclrole
       JOIN pg_namespace namespace ON namespace.oid = default_acl.defaclnamespace
       CROSS JOIN LATERAL aclexplode(default_acl.defaclacl) privilege
       WHERE namespace.nspname = 'public'
     ),
     effective_acl AS (
       SELECT * FROM global_acl
       UNION ALL
       SELECT * FROM public_schema_acl
     )
     SELECT effective_acl.owner_name AS owner,
            effective_acl.scope_name AS scope,
            effective_acl.kind::TEXT AS type,
            CASE
              WHEN effective_acl.grantee = 0 THEN 'PUBLIC'
              ELSE COALESCE(grantee_role.rolname, effective_acl.grantee::TEXT)
            END AS grantee,
            effective_acl.privilege_type AS privilege,
            effective_acl.is_grantable AS grantable
     FROM effective_acl
     LEFT JOIN pg_roles grantee_role ON grantee_role.oid = effective_acl.grantee
     WHERE effective_acl.grantee <> effective_acl.owner_oid
        OR effective_acl.is_grantable
     ORDER BY owner, scope, type, privilege`
  );
  assert.deepEqual(result.rows, []);
}

async function createLegacySecurityDefinerFunction(
  pool: pg.Pool,
  functionName: string,
  foreignCompanyId: string,
  explicitPublicExecute: boolean
): Promise<void> {
  const quotedFunctionName = quotePostgresIdentifier(functionName);
  // schema owner의 altered default privilege는 새 routine의 NULL ACL을 만들지 않는다.
  // legacy superuser-owned function은 PostgreSQL 기본 PUBLIC EXECUTE와 RLS bypass를 함께
  // 재현하므로, bootstrap/migration/startup 모두가 막아야 하는 catalog drift를 만든다.
  await pool.query(
    `CREATE FUNCTION public.${quotedFunctionName}()
     RETURNS UUID
     LANGUAGE SQL
     STABLE
     SECURITY DEFINER
     SET search_path = pg_catalog, public
     AS $r2studio_legacy_definer$
       SELECT company.id
       FROM public.companies company
       WHERE company.id = ${quoteSqlLiteral(foreignCompanyId)}::UUID
     $r2studio_legacy_definer$`
  );
  if (explicitPublicExecute) {
    await pool.query(`REVOKE ALL ON FUNCTION public.${quotedFunctionName}() FROM PUBLIC`);
    await pool.query(`GRANT EXECUTE ON FUNCTION public.${quotedFunctionName}() TO PUBLIC`);
  }
}

async function assertLegacySecurityDefinerAcls(
  pool: pg.Pool,
  defaultAclFunctionName: string,
  explicitPublicAclFunctionName: string
): Promise<void> {
  const result = await pool.query<{
    aclIsNull: boolean;
    functionName: string;
    publicExecute: boolean;
  }>(
    `SELECT routine.proname AS "functionName",
            routine.proacl IS NULL AS "aclIsNull",
            EXISTS (
              SELECT 1
              FROM aclexplode(COALESCE(routine.proacl, acldefault('f'::"char", routine.proowner))) privilege
              WHERE privilege.grantee = 0
                AND privilege.privilege_type = 'EXECUTE'
            ) AS "publicExecute"
     FROM pg_proc routine
     JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
     WHERE namespace.nspname = 'public'
       AND routine.proname = ANY($1::name[])
     ORDER BY "functionName"`,
    [[defaultAclFunctionName, explicitPublicAclFunctionName]]
  );
  assert.deepEqual(result.rows, [
    { functionName: defaultAclFunctionName, aclIsNull: true, publicExecute: true },
    { functionName: explicitPublicAclFunctionName, aclIsNull: false, publicExecute: true }
  ].sort((left, right) => left.functionName.localeCompare(right.functionName)));
}

async function assertExactAuthSecurityDefinerAcls(pool: pg.Pool): Promise<void> {
  const result = await pool.query<{
    aclIsNull: boolean;
    executeGrantees: string[];
    hasGrantOption: boolean;
    identity: string;
  }>(
    `SELECT format('public.%s', routine.oid::regprocedure) AS identity,
            routine.proacl IS NULL AS "aclIsNull",
            COALESCE(
              jsonb_agg(
                CASE
                  WHEN privilege.grantee = 0 THEN 'PUBLIC'
                  ELSE COALESCE(grantee_role.rolname, privilege.grantee::TEXT)
                END
                ORDER BY CASE
                  WHEN privilege.grantee = 0 THEN 'PUBLIC'
                  ELSE COALESCE(grantee_role.rolname, privilege.grantee::TEXT)
                END
              ) FILTER (WHERE privilege.privilege_type = 'EXECUTE'),
              '[]'::JSONB
            ) AS "executeGrantees",
            COALESCE(bool_or(privilege.is_grantable) FILTER (WHERE privilege.privilege_type = 'EXECUTE'), false) AS "hasGrantOption"
     FROM pg_proc routine
     JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
     LEFT JOIN LATERAL aclexplode(COALESCE(routine.proacl, acldefault('f'::"char", routine.proowner))) privilege ON true
     LEFT JOIN pg_roles grantee_role ON grantee_role.oid = privilege.grantee
     WHERE namespace.nspname = 'public'
       AND routine.oid = ANY(ARRAY[
         to_regprocedure('public.r2studio_authenticate_access_token(text)'),
         to_regprocedure('public.r2studio_authentication_ready(text)'),
         to_regprocedure('public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)')
       ])
     GROUP BY routine.oid, routine.proacl
     ORDER BY identity`
  );
  assert.deepEqual(result.rows, [
    {
      identity: "public.r2studio_authenticate_access_token(text)",
      aclIsNull: false,
      executeGrantees: ["r2studio_api", "r2studio_auth_owner"],
      hasGrantOption: false
    },
    {
      identity: "public.r2studio_authentication_ready(text)",
      aclIsNull: false,
      executeGrantees: ["r2studio_api", "r2studio_auth_owner"],
      hasGrantOption: false
    },
    {
      identity: "public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)",
      aclIsNull: false,
      executeGrantees: ["r2studio_auth_owner", "r2studio_bootstrap"],
      hasGrantOption: false
    }
  ]);
}

async function grantPublicExecuteOnAuthSecurityDefiners(pool: pg.Pool): Promise<void> {
  await pool.query("SET ROLE r2studio_auth_owner");
  try {
    await pool.query("GRANT EXECUTE ON FUNCTION public.r2studio_authenticate_access_token(TEXT), public.r2studio_authentication_ready(TEXT), public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO PUBLIC");
  } finally {
    await pool.query("RESET ROLE");
  }
}

async function restoreAuthSecurityDefinerAcl(pool: pg.Pool): Promise<void> {
  await pool.query("SET ROLE r2studio_auth_owner");
  try {
    await pool.query("REVOKE ALL ON FUNCTION public.r2studio_authenticate_access_token(TEXT), public.r2studio_authentication_ready(TEXT), public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC");
    await pool.query("GRANT EXECUTE ON FUNCTION public.r2studio_authenticate_access_token(TEXT), public.r2studio_authentication_ready(TEXT) TO r2studio_api");
    await pool.query("GRANT EXECUTE ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO r2studio_bootstrap");
  } finally {
    await pool.query("RESET ROLE");
  }
}

async function createIntegrationIdentity(
  pool: pg.Pool,
  companyId: string,
  role: CompanyMembershipRole,
  displayName: string
): Promise<IntegrationIdentity> {
  const nonce = randomUUID();
  const token = `r2studio-integration-${randomUUID().replaceAll("-", "")}`;
  const principalResult = await pool.query<{ id: string }>(
    "INSERT INTO auth_principals (kind, subject, display_name) VALUES ('human', $1, $2) RETURNING id",
    [`integration-${nonce}`, displayName]
  );
  const principalId = principalResult.rows[0]?.id;
  if (!principalId) throw new Error("통합 테스트 principal을 생성하지 못했습니다.");
  await pool.query("INSERT INTO company_memberships (principal_id, company_id, role) VALUES ($1, $2, $3)", [principalId, companyId, role]);
  await pool.query("INSERT INTO api_access_tokens (principal_id, token_hash, label) VALUES ($1, $2, $3)", [principalId, hashAccessToken(token), `integration-${nonce}`]);
  return { principalId, companyId, token };
}
