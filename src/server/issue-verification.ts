import type pg from "pg";
import { z } from "zod";
import { loadIssueExecutionContract } from "./issue-execution-contract.js";
import { candidateGenerationPinSchema, sameCandidateGenerationPin, type CandidateGenerationPin } from "../shared/candidate-generation.js";
import { RUNNER_STAGE_FORMAT_VERSION, sameRunnerGeneration, sameRunnerWorkspaceReference, type RunnerGenerationPin } from "../shared/runner-generation.js";
import { runnerControlProfileReceiptSchema, runnerControlProfileSchema, runnerResolvedVerificationTargetSchema, type RunnerControlProfile, type RunnerControlProfileReceipt, type RunnerResolvedVerificationTarget } from "../shared/runner-contract.js";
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

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * candidate pin은 image digest와 분리해 비교하면 같은 workspace를 다른 verifier image가
 * 승인 근거로 재사용할 수 있다. DB JSONB와 별도 indexed column을 같은 값으로 묶는다.
 */
const candidateVerificationProvenanceSchema = z.object({
  pin: candidateGenerationPinSchema,
  verifierImageDigest: sha256Schema
}).strict();

type CandidateVerificationProvenance = z.output<typeof candidateVerificationProvenanceSchema>;
type VerificationTargetKind = "stage_pin" | "candidate";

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
  issueId: string;
  source: VerificationSource;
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
  heartbeatRunId: string | null;
  executionContractRevision: number | null;
  executionContractDigest: string | null;
  verificationTargetKind: VerificationTargetKind | null;
  candidateProvenance: unknown;
  verifierImageDigest: string | null;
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

const verificationRunSelectColumns = `
  id,
  issue_id AS "issueId",
  source,
  outcome,
  registry_fingerprint_sha256 AS "registryDigest",
  criteria_fingerprint_sha256 AS "contractDigest",
  artifact_manifest AS "artifactManifest",
  artifact_manifest_sha256 AS "artifactManifestSha256",
  workspace_fingerprint_sha256 AS "workspaceFingerprint",
  workspace_generation_id AS "generationId",
  workspace_generation_content_sha256 AS "generationContentSha256",
  workspace_generation_stage_format_version AS "generationStageFormatVersion",
  workspace_generation_root_key AS "generationWorkspaceRootKey",
  workspace_generation_relative_path AS "generationWorkspaceRelativePath",
  heartbeat_run_id AS "heartbeatRunId",
  execution_contract_revision AS "executionContractRevision",
  execution_contract_sha256 AS "executionContractDigest",
  verification_target_kind AS "verificationTargetKind",
  candidate_provenance AS "candidateProvenance",
  verifier_image_digest AS "verifierImageDigest",
  environment_fingerprint -> 'controlProfile' AS "controlProfile",
  environment_fingerprint -> 'controlProfileReceipt' AS "controlProfileReceipt"
`;

export interface PinnedReviewSource {
  verificationRunId: string;
  target: RunnerResolvedVerificationTarget;
  verifierImageDigest: string;
  controlProfile: RunnerControlProfile | null;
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
  const target = verificationTargetStorageFromBatch(input.batch);
  if (generation !== null && workspace === null) {
    throw new Error("immutable generation evidence에는 logical workspace reference가 필요합니다.");
  }
  if (generation !== null && target === undefined) {
    throw new Error("immutable generation evidence에는 resolved verifier target이 필요합니다.");
  }
  if (generation === null && target !== undefined) {
    throw new Error("resolved verifier target에는 immutable generation evidence가 필요합니다.");
  }
  if (target?.kind === "candidate") validateCandidateTargetBindingForPersist(target.pin, input);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO issue_verification_runs (
       company_id, issue_id, criteria_revision, issue_status_version, execution_contract_revision, execution_contract_sha256, source, heartbeat_run_id, actor_agent_id,
       outcome, criteria_fingerprint_sha256, registry_fingerprint_sha256, workspace_fingerprint_sha256,
       workspace_generation_id, workspace_generation_content_sha256, workspace_generation_stage_format_version,
       workspace_generation_root_key, workspace_generation_relative_path,
       verification_target_kind, candidate_provenance, verifier_image_digest,
       environment_fingerprint, artifact_manifest, artifact_manifest_sha256, started_at, finished_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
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
      target?.kind ?? null,
      target?.candidateProvenance ? JSON.stringify(target.candidateProvenance) : null,
      target?.verifierImageDigest ?? null,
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
  const criteriaResult = await client.query<{ criteriaRevision: number; executionContractRevision: number | null }>(
    `SELECT criteria_revision AS "criteriaRevision", execution_contract_revision AS "executionContractRevision"
     FROM issues
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [input.issueId, input.companyId]
  );
  const issue = criteriaResult.rows[0];
  const criteriaRevision = issue?.criteriaRevision;
  if (!criteriaRevision || !issue?.executionContractRevision) throw new Error("in_review Issue의 criteria 또는 execution contract revision을 찾지 못했습니다.");
  let executionContractDigest: string;
  let candidateRequired = false;
  try {
    const contract = await loadIssueExecutionContract(client, input.issueId, issue.executionContractRevision);
    if (!contract) throw new Error("Issue execution contract snapshot을 찾지 못했습니다.");
    executionContractDigest = contract.digest;
    candidateRequired = contract.contract.deliveryMode === "candidate_required";
  } catch (error: unknown) {
    throw new Error(`in_review Issue execution contract을 검증하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
  const criteria = await loadIssueCriteria(client, input.issueId, criteriaRevision);
  const sourceResult = await client.query<VerificationRunRow>(
    `SELECT ${verificationRunSelectColumns}
     FROM issue_verification_runs
     WHERE id = $1::uuid AND issue_id = $2 AND criteria_revision = $3 AND source = 'worker' AND outcome = 'passed'
     FOR UPDATE`,
    [input.verificationRunId, input.issueId, criteriaRevision]
  );
  const sourceRun = sourceResult.rows[0];
  const source = sourceRun ? pinnedReviewSourceFromRun(sourceRun) : undefined;
  if (
    !sourceRun
    || !source
    || sourceRun.executionContractRevision !== issue.executionContractRevision
    || sourceRun.executionContractDigest !== executionContractDigest
    || (candidateRequired && source.target.kind !== "candidate")
    || !(await isStoredRunCompletePassing(client, criteria, sourceRun))
  ) {
    throw new Error("in_review Issue에 pin할 완전한 Builder verifier provenance evidence가 없습니다.");
  }
  const updated = await client.query<{ id: string }>(
    `UPDATE issues i
     SET review_source_verification_run_id = $1::uuid
     FROM issue_verification_runs vr
     WHERE i.id = $2 AND i.company_id = $3 AND i.status = 'in_review' AND i.status_version = $4
       AND vr.id = $1::uuid AND vr.issue_id = i.id AND vr.source = 'worker' AND vr.outcome = 'passed'
       AND vr.verification_target_kind = $5
       AND vr.verifier_image_digest = $6
       AND vr.execution_contract_revision = $7
       AND vr.execution_contract_sha256 = $8
     RETURNING i.id`,
    [input.verificationRunId, input.issueId, input.companyId, input.openingStatusVersion, source.target.kind, source.verifierImageDigest, issue.executionContractRevision, executionContractDigest]
  );
  if (!updated.rowCount) throw new Error("in_review Issue에 현재 Builder verifier provenance evidence를 pin하지 못했습니다.");
}

export async function clearIssueReviewSource(client: pg.PoolClient, input: { companyId: string; issueId: string }): Promise<void> {
  await client.query(
    "UPDATE issues SET review_source_verification_run_id = NULL WHERE id = $1 AND company_id = $2",
    [input.issueId, input.companyId]
  );
}

/** Reviewer는 현재 raw source가 아니라 Builder가 저장한 exact stage/candidate target만 요청한다. */
export async function loadPinnedReviewSource(
  client: Queryable,
  input: { issueId: string; verificationRunId: string; criteriaRevision: number; executionContractRevision: number; executionContractDigest: string }
): Promise<PinnedReviewSource | undefined> {
  const criteria = await loadIssueCriteria(client, input.issueId, input.criteriaRevision);
  if (criteria.length === 0) return undefined;
  let candidateRequired = false;
  try {
    const contract = await loadIssueExecutionContract(client, input.issueId, input.executionContractRevision);
    if (!contract || contract.digest !== input.executionContractDigest) return undefined;
    candidateRequired = contract.contract.deliveryMode === "candidate_required";
  } catch {
    return undefined;
  }
  const result = await client.query<VerificationRunRow>(
    `SELECT ${verificationRunSelectColumns}
     FROM issue_verification_runs
     WHERE id = $1::uuid AND issue_id = $2 AND criteria_revision = $3 AND source = 'worker' AND outcome = 'passed'
       AND execution_contract_revision = $4 AND execution_contract_sha256 = $5`,
    [input.verificationRunId, input.issueId, input.criteriaRevision, input.executionContractRevision, input.executionContractDigest]
  );
  const run = result.rows[0];
  const source = run ? pinnedReviewSourceFromRun(run) : undefined;
  if (!run || !source || (candidateRequired && source.target.kind !== "candidate") || !(await isStoredRunCompletePassing(client, criteria, run))) return undefined;
  return source;
}

/**
 * 사람 승인 전에는 Issue가 가리키는 Builder run과 현재 Reviewer run이 같은 exact target,
 * candidate provenance/image, criterion revision, execution-contract evidence를 모두 갖는지 재검증한다.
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
  let candidateRequired = false;
  try {
    const contract = await loadIssueExecutionContract(client, issueId, current.executionContractRevision);
    if (!contract) return false;
    executionContractDigest = contract.digest;
    candidateRequired = contract.contract.deliveryMode === "candidate_required";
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
  if (!source || (candidateRequired && source.target.kind !== "candidate")) return false;
  const criteria = await loadIssueCriteria(client, issueId, current.criteriaRevision);
  const sourceGeneration = generationPinFromTarget(source.target);
  const sourceCandidateProvenance = source.target.kind === "candidate"
    ? canonicalCandidateProvenanceJson({ pin: source.target.pin, verifierImageDigest: source.verifierImageDigest })
    : null;
  const reviewer = await client.query<VerificationRunRow>(
    `SELECT ${verificationRunSelectColumns}
     FROM issue_verification_runs
     WHERE issue_id = $1 AND criteria_revision = $2 AND source = 'reviewer' AND issue_status_version = $3
       AND execution_contract_revision = $4 AND execution_contract_sha256 = $5
       AND workspace_generation_id = $6::uuid AND workspace_generation_content_sha256 = $7
       AND workspace_generation_stage_format_version = $8 AND workspace_fingerprint_sha256 = $9
       AND workspace_generation_root_key = $10 AND workspace_generation_relative_path = $11
       AND verification_target_kind = $12
       AND verifier_image_digest = $13
       AND (
         ($12 = 'stage_pin' AND candidate_provenance IS NULL)
         OR ($12 = 'candidate' AND candidate_provenance = $14::jsonb)
       )
     ORDER BY finished_at DESC
     LIMIT 1`,
    [
      issueId,
      current.criteriaRevision,
      current.statusVersion,
      current.executionContractRevision,
      executionContractDigest,
      sourceGeneration.generationId,
      sourceGeneration.contentSha256,
      sourceGeneration.stageFormatVersion,
      sourceGeneration.workspaceFingerprint,
      sourceGeneration.workspace.rootKey,
      sourceGeneration.workspace.relativePath,
      source.target.kind,
      source.verifierImageDigest,
      sourceCandidateProvenance
    ]
  );
  const run = reviewer.rows[0];
  const reviewerTarget = run ? storedVerificationTargetFromRun(run) : undefined;
  return Boolean(
    run
    && reviewerTarget
    && sameStoredVerificationTarget(reviewerTarget, source)
    && sameControlProfile(controlProfileFromRow(run) ?? null, source.controlProfile)
    && await isStoredRunCompletePassing(client, criteria, run)
  );
}

async function isStoredRunCompletePassing(client: Queryable, criteria: readonly IssueCriterionContract[], run: VerificationRunRow): Promise<boolean> {
  if (run.registryDigest !== VERIFIER_REGISTRY_DIGEST || run.contractDigest !== criteriaContractDigest(criteria)) return false;
  const target = storedVerificationTargetFromRun(run);
  const requiresControlProfile = criteria.some((criterion) => criterion.verifierKey !== "workspace.file.v1");
  const controlProfileReceipt = controlProfileReceiptFromRow(run);
  const controlProfileVerifierDigest = verifierDefinitionDigest("npm.typecheck.v1");
  if (
    !target
    || !hasRunGeneration(run)
  ) return false;
  if (requiresControlProfile && !controlProfileReceipt) return false;
  // receipt가 존재하는 순간 어떤 criterion 조합이든 저장된 run의 immutable target에
  // 다시 결속해야 한다. workspace.file 전용 batch라는 이유로 이 결속을 건너뛰면
  // DB 사후 변조 receipt가 사람 승인 경로를 통과할 수 있다.
  if (controlProfileReceipt && (
    !controlProfileVerifierDigest
    || controlProfileReceipt.verifierDefinitionDigest !== controlProfileVerifierDigest
    || controlProfileReceipt.workspaceFingerprint !== run.workspaceFingerprint
    || controlProfileReceipt.generation.generationId !== run.generationId
    || controlProfileReceipt.generation.contentSha256 !== run.generationContentSha256
    || controlProfileReceipt.generation.stageFormatVersion !== run.generationStageFormatVersion
  )) return false;
  if ((controlProfileFromRow(run) === undefined) !== (controlProfileReceipt === undefined)) return false;
  if (controlProfileReceipt && (controlProfileReceipt.result.outcome !== "pass" || controlProfileReceipt.result.exitCode !== 0)) return false;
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
    controlProfileReceipt: controlProfileReceipt ?? null,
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

function sameControlProfile(left: RunnerControlProfile | null, right: RunnerControlProfile | null): boolean {
  if (left === null || right === null) return left === right;
  return left.id === right.id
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

type StoredVerificationTarget =
  | {
    kind: "stage_pin";
    pin: RunnerGenerationPin;
    verifierImageDigest: string;
    candidateProvenance: null;
  }
  | {
    kind: "candidate";
    pin: CandidateGenerationPin;
    verifierImageDigest: string;
    candidateProvenance: CandidateVerificationProvenance;
  };

/**
 * Runner 결과는 transport 경계에서 이미 strict parse하지만, DB persistence 경계도 별도로
 * parse한다. 그래야 이후 직접 DB 수정이나 오래된 worker의 부분 evidence가 승인에 섞이지 않는다.
 */
function verificationTargetStorageFromBatch(batch: VerificationBatch): StoredVerificationTarget | undefined {
  const rawTarget = batch.resolvedVerificationTarget;
  if (rawTarget === null) return undefined;
  const parsedTarget = runnerResolvedVerificationTargetSchema.safeParse(rawTarget);
  if (!parsedTarget.success) throw new Error("verification batch resolved target 형식이 올바르지 않습니다.");
  const parsedImageDigest = sha256Schema.safeParse(batch.environmentFingerprint.verifierImageDigest);
  if (!parsedImageDigest.success) throw new Error("verification batch verifier image digest 형식이 올바르지 않습니다.");
  const generation = batch.generation;
  const workspace = batch.workspace;
  if (generation === null || workspace === null) {
    throw new Error("resolved verifier target에는 generation과 logical workspace reference가 모두 필요합니다.");
  }
  const targetGeneration = generationPinFromTarget(parsedTarget.data);
  if (
    !sameRunnerGeneration(generation, targetGeneration)
    || !sameRunnerWorkspaceReference(workspace, targetGeneration.workspace)
    || batch.workspaceFingerprint !== targetGeneration.workspaceFingerprint
  ) {
    throw new Error("verification batch resolved target이 generation, workspace 또는 fingerprint evidence와 일치하지 않습니다.");
  }
  if (parsedTarget.data.kind === "stage_pin") {
    return {
      kind: "stage_pin",
      pin: parsedTarget.data.pin,
      verifierImageDigest: parsedImageDigest.data,
      candidateProvenance: null
    };
  }
  const provenance = candidateVerificationProvenanceSchema.parse({
    pin: parsedTarget.data.pin,
    verifierImageDigest: parsedImageDigest.data
  });
  return {
    kind: "candidate",
    pin: provenance.pin,
    verifierImageDigest: provenance.verifierImageDigest,
    candidateProvenance: provenance
  };
}

/** legacy/부분 row는 target을 복원하지 않는다. `NULL`은 backward compatibility용 저장값일 뿐 승인 근거가 아니다. */
function storedVerificationTargetFromRun(run: VerificationRunRow): StoredVerificationTarget | undefined {
  if (!hasRunGeneration(run)) return undefined;
  const parsedImageDigest = sha256Schema.safeParse(run.verifierImageDigest);
  if (!parsedImageDigest.success) return undefined;
  if (run.verificationTargetKind === "stage_pin") {
    if (run.candidateProvenance !== null) return undefined;
    return {
      kind: "stage_pin",
      pin: generationPinFromRun(run),
      verifierImageDigest: parsedImageDigest.data,
      candidateProvenance: null
    };
  }
  if (run.verificationTargetKind !== "candidate") return undefined;
  const parsedProvenance = candidateVerificationProvenanceSchema.safeParse(run.candidateProvenance);
  if (!parsedProvenance.success || parsedProvenance.data.verifierImageDigest !== parsedImageDigest.data) return undefined;
  if (!candidatePinMatchesRun(parsedProvenance.data.pin, run)) return undefined;
  return {
    kind: "candidate",
    pin: parsedProvenance.data.pin,
    verifierImageDigest: parsedImageDigest.data,
    candidateProvenance: parsedProvenance.data
  };
}

function pinnedReviewSourceFromRun(run: VerificationRunRow): PinnedReviewSource | undefined {
  if (run.source !== "worker") return undefined;
  const target = storedVerificationTargetFromRun(run);
  const controlProfile = controlProfileFromRow(run);
  if (!target) return undefined;
  return {
    verificationRunId: run.id,
    // DB storage metadata는 Runner request DTO가 아니다. image/provenance를 target에
    // 섞으면 strict runner schema가 Reviewer request를 거부하므로 exact pin만 복원한다.
    target: runnerResolvedVerificationTargetSchema.parse({ kind: target.kind, pin: target.pin }),
    verifierImageDigest: target.verifierImageDigest,
    controlProfile: controlProfile ?? null
  };
}

function generationPinFromRun(run: VerificationRunRow & {
  generationId: string;
  generationContentSha256: string;
  generationStageFormatVersion: typeof RUNNER_STAGE_FORMAT_VERSION;
  generationWorkspaceRootKey: string;
  generationWorkspaceRelativePath: string;
}): RunnerGenerationPin {
  return {
    generationId: run.generationId,
    contentSha256: run.generationContentSha256,
    stageFormatVersion: run.generationStageFormatVersion,
    workspace: {
      rootKey: run.generationWorkspaceRootKey,
      relativePath: run.generationWorkspaceRelativePath
    },
    workspaceFingerprint: run.workspaceFingerprint
  };
}

function generationPinFromTarget(target: RunnerResolvedVerificationTarget): RunnerGenerationPin {
  if (target.kind === "stage_pin") return target.pin;
  return {
    ...target.pin.generation,
    workspace: target.pin.workspace,
    workspaceFingerprint: target.pin.workspaceFingerprint
  };
}

function candidatePinMatchesRun(pin: CandidateGenerationPin, run: VerificationRunRow & {
  generationId: string;
  generationContentSha256: string;
  generationStageFormatVersion: typeof RUNNER_STAGE_FORMAT_VERSION;
  generationWorkspaceRootKey: string;
  generationWorkspaceRelativePath: string;
}): boolean {
  const generation = generationPinFromRun(run);
  if (
    !sameRunnerGeneration(pin.generation, generation)
    || !sameRunnerWorkspaceReference(pin.workspace, generation.workspace)
    || pin.workspaceFingerprint !== generation.workspaceFingerprint
    || pin.binding.issueId !== run.issueId
    || pin.binding.executionContractRevision !== run.executionContractRevision
    || pin.binding.executionContractDigest !== run.executionContractDigest
  ) return false;
  // candidate를 생성한 Builder heartbeat와 verifier row가 일치해야 foreign replay를
  // 막을 수 있다. Reviewer는 Builder pin을 재현하므로 자신의 별도 heartbeat와 비교하지 않는다.
  return run.source !== "worker" || (run.heartbeatRunId !== null && pin.binding.heartbeatRunId === run.heartbeatRunId);
}

function validateCandidateTargetBindingForPersist(
  pin: CandidateGenerationPin,
  input: Pick<Parameters<typeof persistVerificationBatch>[1], "issueId" | "executionContractRevision" | "executionContractDigest" | "source" | "heartbeatRunId">
): void {
  if (
    pin.binding.issueId !== input.issueId
    || pin.binding.executionContractRevision !== input.executionContractRevision
    || pin.binding.executionContractDigest !== input.executionContractDigest
  ) {
    throw new Error("candidate producer binding이 verification run의 Issue 또는 execution contract와 일치하지 않습니다.");
  }
  if (input.source === "worker" && (input.heartbeatRunId === null || pin.binding.heartbeatRunId !== input.heartbeatRunId)) {
    throw new Error("Builder candidate producer binding이 verification heartbeat와 일치하지 않습니다.");
  }
}

function sameStoredVerificationTarget(left: StoredVerificationTarget, right: PinnedReviewSource): boolean {
  if (left.kind !== right.target.kind || left.verifierImageDigest !== right.verifierImageDigest) return false;
  if (left.kind === "stage_pin" && right.target.kind === "stage_pin") return sameRunnerGenerationPin(left.pin, right.target.pin);
  return left.kind === "candidate"
    && right.target.kind === "candidate"
    && sameCandidateGenerationPin(left.pin, right.target.pin);
}

function sameRunnerGenerationPin(left: RunnerGenerationPin, right: RunnerGenerationPin): boolean {
  return sameRunnerGeneration(left, right)
    && sameRunnerWorkspaceReference(left.workspace, right.workspace)
    && left.workspaceFingerprint === right.workspaceFingerprint;
}

function canonicalCandidateProvenanceJson(value: CandidateVerificationProvenance): string {
  return JSON.stringify(candidateVerificationProvenanceSchema.parse(value));
}

export function criteriaDescriptions(criteria: readonly IssueCriterionContract[]): string[] {
  return criteria.map((criterion) => criterion.description);
}

export function criterionHasRegisteredVerifier(criterion: IssueCriterionContract): boolean {
  return !criterion.legacy && criterion.verifierKey !== null && getVerifierDefinition(criterion.verifierKey) !== undefined;
}
