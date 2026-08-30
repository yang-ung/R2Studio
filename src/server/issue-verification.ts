import type pg from "pg";
import { loadIssueExecutionContract } from "./issue-execution-contract.js";
import { RUNNER_STAGE_FORMAT_VERSION, type RunnerGenerationPin } from "../shared/runner-generation.js";
import { runnerControlProfileReceiptSchema, runnerControlProfileSchema, type RunnerControlProfile, type RunnerControlProfileReceipt } from "../shared/runner-contract.js";
import {
  VERIFIER_REGISTRY_DIGEST,
  criteriaContractDigest,
  getVerifierDefinition,
  isCompletePassingBatch,
  verifierDefinitionDigest,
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
  workspaceFingerprint: string;
  generationId: string | null;
  generationContentSha256: string | null;
  generationStageFormatVersion: number | null;
  generationWorkspaceRootKey: string | null;
  generationWorkspaceRelativePath: string | null;
  controlProfile: unknown;
  controlProfileReceipt: unknown;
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

export interface PinnedReviewSource {
  verificationRunId: string;
  generation: RunnerGenerationPin;
  controlProfile: RunnerControlProfile;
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
  const generation = input.batch.generation;
  const workspace = input.batch.workspace;
  if (generation !== null && workspace === null) {
    throw new Error("immutable generation evidence에는 logical workspace reference가 필요합니다.");
  }
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO issue_verification_runs (
       company_id, issue_id, criteria_revision, issue_status_version, execution_contract_revision, execution_contract_sha256, source, heartbeat_run_id, actor_agent_id,
       outcome, criteria_fingerprint_sha256, registry_fingerprint_sha256, workspace_fingerprint_sha256,
       workspace_generation_id, workspace_generation_content_sha256, workspace_generation_stage_format_version,
       workspace_generation_root_key, workspace_generation_relative_path,
       environment_fingerprint, artifact_manifest, artifact_manifest_sha256, started_at, finished_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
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
      generation?.generationId ?? null,
      generation?.contentSha256 ?? null,
      generation?.stageFormatVersion ?? null,
      generation && workspace ? workspace.rootKey : null,
      generation && workspace ? workspace.relativePath : null,
      JSON.stringify({
        ...input.batch.environmentFingerprint,
        controlProfile: input.batch.controlProfile,
        controlProfileReceipt: input.batch.controlProfileReceipt
      }),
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

/**
 * Builder run을 in_review Issue에 pin한다. 상태 전환과 이 호출은 같은 transaction에서
 * 수행되어야 하며, pin 없는 기존 in_review row는 Reviewer checkout에서 fail-closed 된다.
 */
export async function pinIssueReviewSource(client: pg.PoolClient, input: {
  companyId: string;
  issueId: string;
  openingStatusVersion: number;
  verificationRunId: string;
}): Promise<void> {
  const updated = await client.query<{ id: string }>(
    `UPDATE issues i
     SET review_source_verification_run_id = $1::uuid
     FROM issue_verification_runs vr
     WHERE i.id = $2 AND i.company_id = $3 AND i.status = 'in_review' AND i.status_version = $4
       AND vr.id = $1::uuid AND vr.issue_id = i.id AND vr.source = 'worker' AND vr.outcome = 'passed'
       AND vr.workspace_generation_id IS NOT NULL
       AND vr.workspace_generation_content_sha256 IS NOT NULL
       AND vr.workspace_generation_stage_format_version = $5
       AND vr.workspace_generation_root_key IS NOT NULL
       AND vr.workspace_generation_relative_path IS NOT NULL
       AND jsonb_typeof(vr.environment_fingerprint -> 'controlProfile') = 'object'
       AND jsonb_typeof(vr.environment_fingerprint -> 'controlProfileReceipt') = 'object'
       AND vr.environment_fingerprint -> 'controlProfileReceipt' -> 'result' ->> 'outcome' = 'pass'
     RETURNING i.id`,
    [input.verificationRunId, input.issueId, input.companyId, input.openingStatusVersion, RUNNER_STAGE_FORMAT_VERSION]
  );
  if (!updated.rowCount) throw new Error("in_review Issue에 현재 Builder generation evidence를 pin하지 못했습니다.");
}

export async function clearIssueReviewSource(client: pg.PoolClient, input: { companyId: string; issueId: string }): Promise<void> {
  await client.query(
    "UPDATE issues SET review_source_verification_run_id = NULL WHERE id = $1 AND company_id = $2",
    [input.issueId, input.companyId]
  );
}

/** Reviewer는 현재 raw source가 아니라 Builder가 저장한 opaque generation만 요청한다. */
export async function loadPinnedReviewSource(
  client: Queryable,
  input: { issueId: string; verificationRunId: string; criteriaRevision: number; executionContractRevision: number; executionContractDigest: string }
): Promise<PinnedReviewSource | undefined> {
  const criteria = await loadIssueCriteria(client, input.issueId, input.criteriaRevision);
  if (criteria.length === 0) return undefined;
  const result = await client.query<VerificationRunRow>(
    `SELECT id, outcome, registry_fingerprint_sha256 AS "registryDigest", criteria_fingerprint_sha256 AS "contractDigest",
            workspace_fingerprint_sha256 AS "workspaceFingerprint", workspace_generation_id AS "generationId",
            workspace_generation_content_sha256 AS "generationContentSha256",
            workspace_generation_stage_format_version AS "generationStageFormatVersion",
            workspace_generation_root_key AS "generationWorkspaceRootKey",
            workspace_generation_relative_path AS "generationWorkspaceRelativePath",
            environment_fingerprint -> 'controlProfile' AS "controlProfile",
            environment_fingerprint -> 'controlProfileReceipt' AS "controlProfileReceipt",
            artifact_manifest AS "artifactManifest", artifact_manifest_sha256 AS "artifactManifestSha256"
     FROM issue_verification_runs
     WHERE id = $1::uuid AND issue_id = $2 AND criteria_revision = $3 AND source = 'worker' AND outcome = 'passed'
       AND execution_contract_revision = $4 AND execution_contract_sha256 = $5`,
    [input.verificationRunId, input.issueId, input.criteriaRevision, input.executionContractRevision, input.executionContractDigest]
  );
  const run = result.rows[0];
  const controlProfile = run ? controlProfileFromRow(run) : undefined;
  if (!run || !controlProfile || !hasRunGeneration(run) || !(await isStoredRunCompletePassing(client, criteria, run))) return undefined;
  return {
    verificationRunId: run.id,
    generation: {
      generationId: run.generationId,
      contentSha256: run.generationContentSha256,
      stageFormatVersion: run.generationStageFormatVersion,
      workspace: {
        rootKey: run.generationWorkspaceRootKey,
        relativePath: run.generationWorkspaceRelativePath
      },
      workspaceFingerprint: run.workspaceFingerprint
    },
    controlProfile
  };
}

/**
 * 사람 승인 전에는 Issue가 가리키는 Builder run과 현재 Reviewer run이 같은 generation,
 * criterion revision, execution-contract evidence를 모두 갖는지 재검증한다.
 */
export async function hasCurrentPinnedReviewerVerificationBatch(client: Queryable, issueId: string): Promise<boolean> {
  const issue = await client.query<{
    criteriaRevision: number;
    statusVersion: number;
    executionContractRevision: number | null;
    reviewSourceVerificationRunId: string | null;
  }>(
    `SELECT i.criteria_revision AS "criteriaRevision", i.status_version AS "statusVersion",
            i.execution_contract_revision AS "executionContractRevision",
            i.review_source_verification_run_id AS "reviewSourceVerificationRunId"
     FROM issues i
     WHERE i.id = $1`,
    [issueId]
  );
  const current = issue.rows[0];
  if (!current?.executionContractRevision || !current.reviewSourceVerificationRunId) return false;
  let executionContractDigest: string;
  try {
    const contract = await loadIssueExecutionContract(client, issueId, current.executionContractRevision);
    if (!contract) return false;
    executionContractDigest = contract.digest;
  } catch {
    // 승인 경로는 저장된 snapshot을 다시 해시할 수 없으면 evidence를 신뢰하지 않는다.
    return false;
  }
  const source = await loadPinnedReviewSource(client, {
    issueId,
    verificationRunId: current.reviewSourceVerificationRunId,
    criteriaRevision: current.criteriaRevision,
    executionContractRevision: current.executionContractRevision,
    executionContractDigest
  });
  if (!source) return false;
  const criteria = await loadIssueCriteria(client, issueId, current.criteriaRevision);
  const reviewer = await client.query<VerificationRunRow>(
    `SELECT id, outcome, registry_fingerprint_sha256 AS "registryDigest", criteria_fingerprint_sha256 AS "contractDigest",
            workspace_fingerprint_sha256 AS "workspaceFingerprint", workspace_generation_id AS "generationId",
            workspace_generation_content_sha256 AS "generationContentSha256",
            workspace_generation_stage_format_version AS "generationStageFormatVersion",
            workspace_generation_root_key AS "generationWorkspaceRootKey",
            workspace_generation_relative_path AS "generationWorkspaceRelativePath",
            environment_fingerprint -> 'controlProfile' AS "controlProfile",
            environment_fingerprint -> 'controlProfileReceipt' AS "controlProfileReceipt",
            artifact_manifest AS "artifactManifest", artifact_manifest_sha256 AS "artifactManifestSha256"
     FROM issue_verification_runs
     WHERE issue_id = $1 AND criteria_revision = $2 AND source = 'reviewer' AND issue_status_version = $3
       AND execution_contract_revision = $4 AND execution_contract_sha256 = $5
       AND workspace_generation_id = $6::uuid AND workspace_generation_content_sha256 = $7
       AND workspace_generation_stage_format_version = $8 AND workspace_fingerprint_sha256 = $9
       AND workspace_generation_root_key = $10 AND workspace_generation_relative_path = $11
     ORDER BY finished_at DESC
     LIMIT 1`,
    [
      issueId,
      current.criteriaRevision,
      current.statusVersion,
      current.executionContractRevision,
      executionContractDigest,
      source.generation.generationId,
      source.generation.contentSha256,
      source.generation.stageFormatVersion,
      source.generation.workspaceFingerprint,
      source.generation.workspace.rootKey,
      source.generation.workspace.relativePath
    ]
  );
  const run = reviewer.rows[0];
  return Boolean(
    run
    && hasRunGeneration(run)
    && sameControlProfile(controlProfileFromRow(run), source.controlProfile)
    && await isStoredRunCompletePassing(client, criteria, run)
  );
}

async function isStoredRunCompletePassing(client: Queryable, criteria: readonly IssueCriterionContract[], run: VerificationRunRow): Promise<boolean> {
  if (run.registryDigest !== VERIFIER_REGISTRY_DIGEST || run.contractDigest !== criteriaContractDigest(criteria)) return false;
  const controlProfileReceipt = controlProfileReceiptFromRow(run);
  const controlProfileVerifierDigest = verifierDefinitionDigest("npm.typecheck.v1");
  if (
    !controlProfileReceipt
    || !controlProfileVerifierDigest
    || !hasRunGeneration(run)
    || controlProfileReceipt.verifierDefinitionDigest !== controlProfileVerifierDigest
    || controlProfileReceipt.workspaceFingerprint !== run.workspaceFingerprint
    || controlProfileReceipt.generation.generationId !== run.generationId
    || controlProfileReceipt.generation.contentSha256 !== run.generationContentSha256
    || controlProfileReceipt.generation.stageFormatVersion !== run.generationStageFormatVersion
  ) return false;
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
  return isCompletePassingBatch(criteria, {
    outcome: run.outcome,
    registryDigest: run.registryDigest,
    contractDigest: run.contractDigest,
    controlProfile: controlProfileFromRow(run) ?? null,
    controlProfileReceipt,
    artifactManifest: run.artifactManifest,
    artifactManifestSha256: run.artifactManifestSha256
  }, result.rows);
}

function controlProfileFromRow(run: Pick<VerificationRunRow, "controlProfile">): RunnerControlProfile | undefined {
  const parsed = runnerControlProfileSchema.safeParse(run.controlProfile);
  return parsed.success ? parsed.data : undefined;
}

function controlProfileReceiptFromRow(run: Pick<VerificationRunRow, "controlProfileReceipt">): RunnerControlProfileReceipt | undefined {
  const parsed = runnerControlProfileReceiptSchema.safeParse(run.controlProfileReceipt);
  return parsed.success ? parsed.data : undefined;
}

function sameControlProfile(left: RunnerControlProfile | undefined, right: RunnerControlProfile): boolean {
  return left?.id === right.id
    && left.digest === right.digest
    && left.suiteDigest === right.suiteDigest
    && left.trustLevel === right.trustLevel;
}

function hasRunGeneration(run: VerificationRunRow): run is VerificationRunRow & {
  generationId: string;
  generationContentSha256: string;
  generationStageFormatVersion: typeof RUNNER_STAGE_FORMAT_VERSION;
  generationWorkspaceRootKey: string;
  generationWorkspaceRelativePath: string;
} {
  return run.generationId !== null
    && run.generationContentSha256 !== null
    && run.generationStageFormatVersion === RUNNER_STAGE_FORMAT_VERSION
    && run.generationWorkspaceRootKey !== null
    && run.generationWorkspaceRelativePath !== null;
}

export function criteriaDescriptions(criteria: readonly IssueCriterionContract[]): string[] {
  return criteria.map((criterion) => criterion.description);
}

export function criterionHasRegisteredVerifier(criterion: IssueCriterionContract): boolean {
  return !criterion.legacy && criterion.verifierKey !== null && getVerifierDefinition(criterion.verifierKey) !== undefined;
}
