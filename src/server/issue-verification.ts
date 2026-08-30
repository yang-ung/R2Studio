import type pg from "pg";
import { loadIssueExecutionContract } from "./issue-execution-contract.js";
import {
  VERIFIER_REGISTRY_DIGEST,
  criteriaContractDigest,
  getVerifierDefinition,
  isCompletePassingBatch,
  type IssueCriterionContract,
  type VerificationBatch,
  type VerificationResult
} from "../worker/verifiers.js";

type Queryable = pg.Pool | pg.PoolClient;
type VerificationSource = "worker" | "reviewer";

interface CriterionRow {
  id: string;
  position: number;
  description: string;
  verifierKey: string | null;
  verifierConfig: Record<string, unknown>;
  legacy: boolean;
}

interface VerificationRunRow {
  id: string;
  outcome: VerificationBatch["outcome"];
  registryDigest: string;
  contractDigest: string;
  artifactManifest: VerificationBatch["artifactManifest"];
  artifactManifestSha256: string;
}

interface VerificationResultRow {
  criterionId: string;
  verifierKey: string;
  verifierDefinitionDigest: string;
  outcome: VerificationResult["outcome"];
  exitCode: number | null;
  durationMs: number;
  stdoutSha256: string;
  stderrSha256: string;
  outputExcerpt: string;
  artifact: VerificationResult["artifact"];
}

export async function loadIssueCriteria(client: Queryable, issueId: string, criteriaRevision: number): Promise<IssueCriterionContract[]> {
  const result = await client.query<CriterionRow>(
    `SELECT criterion_id AS "id", position, description, verifier_key AS "verifierKey", verifier_config AS "verifierConfig", is_legacy AS "legacy"
     FROM issue_acceptance_criteria
     WHERE issue_id = $1 AND criteria_revision = $2
     ORDER BY position`,
    [issueId, criteriaRevision]
  );
  return result.rows.map((row) => ({ id: row.id, position: row.position, description: row.description, verifierKey: row.verifierKey, verifierConfig: row.verifierConfig, legacy: row.legacy }));
}

export async function insertIssueCriteria(client: pg.PoolClient, issueId: string, criteriaRevision: number, criteria: readonly IssueCriterionContract[]): Promise<void> {
  for (const criterion of criteria) {
    await client.query(
      `INSERT INTO issue_acceptance_criteria (issue_id, criteria_revision, criterion_id, position, description, verifier_key, verifier_config, is_legacy)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [issueId, criteriaRevision, criterion.id, criterion.position, criterion.description, criterion.verifierKey, JSON.stringify(criterion.verifierConfig), criterion.legacy]
    );
  }
}

export async function persistVerificationBatch(client: pg.PoolClient, input: { companyId: string; issueId: string; criteriaRevision: number; issueStatusVersion: number; executionContractRevision: number; executionContractDigest: string; source: VerificationSource; heartbeatRunId: string | null; actorAgentId: string | null; batch: VerificationBatch }): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO issue_verification_runs (
       company_id, issue_id, criteria_revision, issue_status_version, execution_contract_revision, execution_contract_sha256, source, heartbeat_run_id, actor_agent_id,
       outcome, criteria_fingerprint_sha256, registry_fingerprint_sha256, workspace_fingerprint_sha256,
       environment_fingerprint, artifact_manifest, artifact_manifest_sha256, started_at, finished_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id`,
    [
      input.companyId,
      input.issueId,
      input.criteriaRevision,
      input.issueStatusVersion,
      input.executionContractRevision,
      input.executionContractDigest,
      input.source,
      input.heartbeatRunId,
      input.actorAgentId,
      input.batch.outcome,
      input.batch.contractDigest,
      input.batch.registryDigest,
      input.batch.workspaceFingerprint,
      JSON.stringify(input.batch.environmentFingerprint),
      JSON.stringify(input.batch.artifactManifest),
      input.batch.artifactManifestSha256,
      input.batch.startedAt,
      input.batch.finishedAt
    ]
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("verifier batch를 저장하지 못했습니다.");
  for (const result of input.batch.results) {
    await client.query(
      `INSERT INTO issue_verification_results (
         verification_run_id, issue_id, criteria_revision, criterion_id, verifier_key, verifier_definition_sha256,
         outcome, exit_code, duration_ms, stdout_sha256, stderr_sha256, output_excerpt,
         artifact_relative_path, artifact_sha256, artifact_byte_size, artifact_media_type, artifact_resolved_path_hash
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        runId,
        input.issueId,
        input.criteriaRevision,
        result.criterionId,
        result.verifierKey,
        result.verifierDefinitionDigest,
        result.outcome,
        result.exitCode,
        result.durationMs,
        result.stdoutSha256,
        result.stderrSha256,
        result.outputExcerpt,
        result.artifact?.relativePath ?? null,
        result.artifact?.sha256 ?? null,
        result.artifact?.byteSize ?? null,
        result.artifact?.mediaType ?? null,
        result.artifact?.resolvedPathHash ?? null
      ]
    );
  }
  return runId;
}

export async function hasCurrentPassingVerificationBatch(client: Queryable, issueId: string, source: VerificationSource): Promise<boolean> {
  const issue = await client.query<{ criteriaRevision: number; statusVersion: number; executionContractRevision: number | null }>(
    `SELECT i.criteria_revision AS "criteriaRevision", i.status_version AS "statusVersion",
            i.execution_contract_revision AS "executionContractRevision"
     FROM issues i
     WHERE i.id = $1`,
    [issueId]
  );
  const criteriaRevision = issue.rows[0]?.criteriaRevision;
  const statusVersion = issue.rows[0]?.statusVersion;
  const executionContractRevision = issue.rows[0]?.executionContractRevision;
  if (!criteriaRevision || !statusVersion || !executionContractRevision) return false;
  let executionContractDigest: string;
  try {
    const contract = await loadIssueExecutionContract(client, issueId, executionContractRevision);
    if (!contract) return false;
    executionContractDigest = contract.digest;
  } catch {
    // 승인 경로는 저장된 snapshot을 다시 해시할 수 없으면 evidence를 신뢰하지 않는다.
    return false;
  }
  const criteria = await loadIssueCriteria(client, issueId, criteriaRevision);
  if (criteria.length === 0) return false;
  const batch = await client.query<VerificationRunRow>(
    `SELECT id, outcome, registry_fingerprint_sha256 AS "registryDigest", criteria_fingerprint_sha256 AS "contractDigest", artifact_manifest AS "artifactManifest", artifact_manifest_sha256 AS "artifactManifestSha256"
     FROM issue_verification_runs
     WHERE issue_id = $1 AND criteria_revision = $2 AND source = $3 AND issue_status_version = $4
       AND execution_contract_revision = $5 AND execution_contract_sha256 = $6
     ORDER BY finished_at DESC
     LIMIT 1`,
    [issueId, criteriaRevision, source, statusVersion, executionContractRevision, executionContractDigest]
  );
  const run = batch.rows[0];
  if (!run || run.registryDigest !== VERIFIER_REGISTRY_DIGEST || run.contractDigest !== criteriaContractDigest(criteria)) return false;
  const result = await client.query<VerificationResultRow>(
    `SELECT criterion_id AS "criterionId", verifier_key AS "verifierKey", verifier_definition_sha256 AS "verifierDefinitionDigest",
            outcome, exit_code AS "exitCode", duration_ms AS "durationMs", stdout_sha256 AS "stdoutSha256", stderr_sha256 AS "stderrSha256",
            output_excerpt AS "outputExcerpt",
            CASE WHEN artifact_relative_path IS NULL THEN NULL ELSE jsonb_build_object(
              'relativePath', artifact_relative_path,
              'sha256', artifact_sha256,
              'byteSize', artifact_byte_size,
              'mediaType', artifact_media_type,
              'resolvedPathHash', artifact_resolved_path_hash
            ) END AS "artifact"
     FROM issue_verification_results
     WHERE verification_run_id = $1
     ORDER BY criterion_id`,
    [run.id]
  );
  return isCompletePassingBatch(criteria, { outcome: run.outcome, registryDigest: run.registryDigest, contractDigest: run.contractDigest, artifactManifest: run.artifactManifest, artifactManifestSha256: run.artifactManifestSha256 }, result.rows);
}

export function criteriaDescriptions(criteria: readonly IssueCriterionContract[]): string[] {
  return criteria.map((criterion) => criterion.description);
}

export function criterionHasRegisteredVerifier(criterion: IssueCriterionContract): boolean {
  return !criterion.legacy && criterion.verifierKey !== null && getVerifierDefinition(criterion.verifierKey) !== undefined;
}
