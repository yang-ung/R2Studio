import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createRunnerClientFromEnvironment, parseRunnerVerificationBatchResult, type RunnerClient } from "./runner-client.js";
import { redactText } from "../shared/redaction.js";
import { relativeArtifactPathSchema, type ArtifactManifestEntry as SharedArtifactManifestEntry } from "../shared/verifier-artifact.js";
import { sameRunnerGeneration, sameRunnerWorkspaceReference, type RunnerGeneration, type RunnerGenerationPin } from "../shared/runner-generation.js";
import { sameCandidateGenerationPin } from "../shared/candidate-generation.js";
import type { RunnerControlProfile, RunnerControlProfileReceipt, RunnerResolvedVerificationTarget, RunnerVerificationBatchCriterion, RunnerVerificationBatchCriterionResult, RunnerVerificationTarget, RunnerWorkspaceReference } from "../shared/runner-contract.js";
import {
  VERIFIER_REGISTRY_DIGEST,
  getVerifierDefinition,
  listVerifierCatalog,
  verifierDefinitionDigest,
  verifierKeys,
  type CommandVerifierDefinition,
  type VerifierCatalogItem,
  type VerifierDefinition,
  type VerifierKey,
  type WorkspaceFileVerifierDefinition
} from "../shared/verifier-registry.js";

export {
  VERIFIER_REGISTRY_DIGEST,
  getVerifierDefinition,
  listVerifierCatalog,
  verifierDefinitionDigest,
  verifierKeys,
  type CommandVerifierDefinition,
  type VerifierCatalogItem,
  type VerifierDefinition,
  type VerifierKey
} from "../shared/verifier-registry.js";

const MAX_PROCESS_OUTPUT_EXCERPT_BYTES = 4 * 1024;

const criterionIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const criterionDescriptionSchema = z.string().trim().min(3).max(1_000);
const workspaceFileConfigSchema = z.object({ artifactPath: relativeArtifactPathSchema }).strict();
const emptyConfigSchema = z.object({}).strict().default({});

export const structuredIssueCriterionSchema = z.discriminatedUnion("verifierKey", [
  z.object({ id: criterionIdSchema, description: criterionDescriptionSchema, verifierKey: z.literal("workspace.file.v1"), verifierConfig: workspaceFileConfigSchema }),
  z.object({ id: criterionIdSchema, description: criterionDescriptionSchema, verifierKey: z.literal("npm.typecheck.v1"), verifierConfig: emptyConfigSchema }),
  z.object({ id: criterionIdSchema, description: criterionDescriptionSchema, verifierKey: z.literal("npm.test.v1"), verifierConfig: emptyConfigSchema }),
  z.object({ id: criterionIdSchema, description: criterionDescriptionSchema, verifierKey: z.literal("npm.build.v1"), verifierConfig: emptyConfigSchema })
]);

export type StructuredIssueCriterion = z.output<typeof structuredIssueCriterionSchema>;
export type IssueAcceptanceCriterionInput = string | StructuredIssueCriterion;

export const issueAcceptanceCriteriaInputSchema = z.array(z.union([z.string().trim().min(3).max(1_000), structuredIssueCriterionSchema])).min(1).max(30).superRefine((criteria, context) => {
  const legacyCount = criteria.filter((criterion) => typeof criterion === "string").length;
  if (legacyCount > 0 && legacyCount !== criteria.length) {
    context.addIssue({ code: "custom", message: "문자열 legacy 수락 조건과 구조화된 수락 조건을 함께 사용할 수 없습니다." });
  }
  const ids = criteria.filter((criterion): criterion is StructuredIssueCriterion => typeof criterion !== "string").map((criterion) => criterion.id);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: "수락 조건 id는 Issue 안에서 고유해야 합니다." });
});

export interface IssueCriterionContract {
  id: string;
  position: number;
  description: string;
  verifierKey: string | null;
  verifierConfig: Record<string, unknown>;
  legacy: boolean;
}

export type ArtifactManifestEntry = SharedArtifactManifestEntry;

export type VerificationOutcome = "pass" | "fail" | "timeout" | "error" | "configuration_error";
export type VerificationBatchOutcome = "passed" | "failed" | "timed_out" | "error" | "configuration_error";

/**
 * candidate target은 Runtime·checkpoint·공개 API가 아니라 Worker 내부의 trusted
 * receipt provider만 전달한다. 이 타입은 Runner DTO의 strict target union을 그대로
 * 사용해 response target과 full pin까지 비교할 수 있게 한다.
 */
type WorkerVerificationTarget = RunnerVerificationTarget;

export interface VerificationResult {
  criterionId: string;
  verifierKey: string;
  verifierDefinitionDigest: string;
  outcome: VerificationOutcome;
  exitCode: number | null;
  durationMs: number;
  stdoutSha256: string;
  stderrSha256: string;
  outputExcerpt: string;
  artifact: ArtifactManifestEntry | null;
}

export interface VerificationBatch {
  outcome: VerificationBatchOutcome;
  registryDigest: string;
  contractDigest: string;
  workspace: RunnerWorkspaceReference | null;
  resolvedVerificationTarget: RunnerResolvedVerificationTarget | null;
  workspaceFingerprint: string;
  generation: RunnerGeneration | null;
  controlProfile: RunnerControlProfile | null;
  controlProfileReceipt: RunnerControlProfileReceipt | null;
  environmentFingerprint: Record<string, string>;
  artifactManifest: ArtifactManifestEntry[];
  artifactManifestSha256: string;
  startedAt: Date;
  finishedAt: Date;
  results: VerificationResult[];
}

export interface VerificationBatchRequest {
  criteria: readonly IssueCriterionContract[];
  workspace: RunnerWorkspaceReference | null;
  /** Worker 내부 caller가 이미 receipt/source에서 고정한 exact target이다. */
  verificationTarget?: WorkerVerificationTarget;
  /** 기존 stage-only Reviewer caller와의 호환을 위한 legacy internal input이다. */
  pinnedGeneration?: RunnerGenerationPin;
  pinnedControlProfile?: RunnerControlProfile | undefined;
  /** Reviewer가 Builder evidence와 동일한 verifier image를 재현하도록 강제한다. */
  expectedVerifierImageDigest?: string;
  runnerClient?: RunnerClient;
}

export function criteriaFromInput(input: readonly IssueAcceptanceCriterionInput[]): IssueCriterionContract[] {
  return input.map((criterion, index) => {
    if (typeof criterion === "string") return { id: `ac-${String(index + 1).padStart(3, "0")}`, position: index + 1, description: criterion, verifierKey: null, verifierConfig: {}, legacy: true };
    return { id: criterion.id, position: index + 1, description: criterion.description, verifierKey: criterion.verifierKey, verifierConfig: criterion.verifierConfig, legacy: false };
  });
}

export function criteriaContractDigest(criteria: readonly IssueCriterionContract[]): string {
  return sha256(stableJson(criteria.map((criterion) => ({ id: criterion.id, position: criterion.position, description: criterion.description, verifierKey: criterion.verifierKey, verifierConfig: criterion.verifierConfig, legacy: criterion.legacy }))));
}

/**
 * verification batch의 source 접근·fingerprint·artifact capture는 Runner만 한다.
 * Worker는 source-controlled criterion 계약과 Runner 응답의 상호 결속만 검증한다.
 */
export async function evaluateVerificationBatch(input: VerificationBatchRequest): Promise<VerificationBatch> {
  const localStartedAt = new Date();
  const startedAtMs = localStartedAt.getTime();
  const contractDigest = criteriaContractDigest(input.criteria);
  const runnerClient = input.runnerClient ?? createRunnerClientFromEnvironment();
  // test/runtime callers가 확장된 workspace 객체를 넘겨도 root/path 같은 raw metadata가
  // runner transport에 섞이지 않게 계약 필드만 새 DTO로 축소한다.
  const workspace = input.workspace ? { rootKey: input.workspace.rootKey, relativePath: input.workspace.relativePath } : null;
  const targetResolution = workspace
    ? resolveWorkerVerificationTarget(workspace, input)
    : { target: null, error: null };
  const verificationTarget = targetResolution.target;
  const resultsByCriterionId = new Map<string, VerificationResult>();
  const prepared: Extract<PreparedRunnerCriterion, { kind: "runner" }>[] = [];
  for (const criterion of input.criteria) {
    const preparedCriterion = prepareRunnerCriterion(criterion, startedAtMs);
    if (preparedCriterion.kind === "result") {
      resultsByCriterionId.set(criterion.id, preparedCriterion.result);
      continue;
    }
    if (!workspace) {
      resultsByCriterionId.set(criterion.id, resultFromMessage(criterion.id, preparedCriterion.definition.key, preparedCriterion.definitionDigest, "error", null, startedAtMs, "유효한 logical workspace reference를 확인할 수 없습니다."));
      continue;
    }
    prepared.push(preparedCriterion);
  }

  let workspaceFingerprint = sha256(workspace ? "unavailable:runner-verification-batch" : "unavailable:workspace");
  let resolvedVerificationTarget: RunnerResolvedVerificationTarget | null = null;
  let generation: RunnerGeneration | null = null;
  let controlProfile: RunnerControlProfile | null = null;
  let controlProfileReceipt: RunnerControlProfileReceipt | null = null;
  let environmentFingerprint: Record<string, string> = { runner: "unavailable", registryDigest: VERIFIER_REGISTRY_DIGEST };
  let artifactManifest: ArtifactManifestEntry[] = [];
  let artifactManifestSha256 = sha256(stableJson(artifactManifest));
  let startedAt = localStartedAt;
  let finishedAt = new Date();
  if (prepared.length > 0 && workspace && verificationTarget) {
    const requestId = randomUUID();
    try {
      await runnerClient.preflight("verification_batch");
      const response = parseRunnerVerificationBatchResult(await runnerClient.runVerificationBatch({
        requestId,
        criteriaContractDigest: contractDigest,
        verificationTarget,
        criteria: prepared.map((item) => item.request)
      }));
      validateRunnerBatchResponse(response, requestId, contractDigest, prepared, verificationTarget, input.pinnedControlProfile, input.expectedVerifierImageDigest);
      workspaceFingerprint = response.workspaceFingerprint;
      resolvedVerificationTarget = response.resolvedVerificationTarget;
      generation = response.generation;
      controlProfile = response.controlProfile;
      controlProfileReceipt = response.controlProfileReceipt;
      environmentFingerprint = response.environmentFingerprint;
      artifactManifest = response.artifactManifest;
      artifactManifestSha256 = response.artifactManifestSha256;
      startedAt = new Date(response.startedAt);
      finishedAt = new Date(response.finishedAt);
      for (const criterion of prepared) {
        const result = response.results.find((candidate) => candidate.criterionId === criterion.criterion.id);
        if (!result) throw new Error("runner verification batch가 criterion 결과를 누락했습니다.");
        resultsByCriterionId.set(criterion.criterion.id, verificationResultFromRunner(criterion, result));
      }
    } catch (error: unknown) {
      const message = redactText(error instanceof Error ? error.message : String(error));
      // partial Runner response는 immutable provenance로 남기지 않는다. criteria 결과가
      // 완전하게 소비되기 전의 target/generation은 이후 DB pinning에 사용할 수 없다.
      workspaceFingerprint = sha256("unavailable:runner-verification-batch");
      resolvedVerificationTarget = null;
      generation = null;
      controlProfile = null;
      controlProfileReceipt = null;
      environmentFingerprint = { runner: "unavailable", registryDigest: VERIFIER_REGISTRY_DIGEST };
      artifactManifest = [];
      artifactManifestSha256 = sha256(stableJson(artifactManifest));
      for (const criterion of prepared) {
        resultsByCriterionId.set(criterion.criterion.id, resultFromMessage(criterion.criterion.id, criterion.definition.key, criterion.definitionDigest, "error", null, startedAtMs, message));
      }
      finishedAt = new Date();
    }
  } else if (prepared.length > 0 && workspace && !verificationTarget) {
    const message = targetResolution.error ?? "Reviewer가 pin한 generation의 logical workspace가 현재 평가 요청과 일치하지 않습니다.";
    for (const criterion of prepared) {
      resultsByCriterionId.set(criterion.criterion.id, resultFromMessage(criterion.criterion.id, criterion.definition.key, criterion.definitionDigest, "error", null, startedAtMs, message));
    }
    finishedAt = new Date();
  }
  const results = input.criteria.map((criterion) => resultsByCriterionId.get(criterion.id) ?? resultFromMessage(criterion.id, criterion.verifierKey ?? "unconfigured.v1", verifierDefinitionDigest(criterion.verifierKey ?? "") ?? sha256(criterion.verifierKey ?? "unconfigured.v1"), "error", null, startedAtMs, "verification batch 결과를 만들지 못했습니다."));
  if (artifactManifest.length === 0) {
    artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    artifactManifestSha256 = sha256(stableJson(artifactManifest));
  }
  return {
    outcome: aggregateBatchOutcome(results),
    registryDigest: VERIFIER_REGISTRY_DIGEST,
    contractDigest,
    workspace,
    resolvedVerificationTarget,
    workspaceFingerprint,
    generation,
    controlProfile,
    controlProfileReceipt,
    environmentFingerprint,
    artifactManifest,
    artifactManifestSha256,
    startedAt,
    finishedAt,
    results
  };
}

export function hasVerificationGeneration(batch: Pick<VerificationBatch, "generation">): batch is Pick<VerificationBatch, "generation"> & { generation: RunnerGeneration } {
  return batch.generation !== null;
}

export function hasResolvedVerificationTarget(batch: Pick<VerificationBatch, "resolvedVerificationTarget">): batch is Pick<VerificationBatch, "resolvedVerificationTarget"> & { resolvedVerificationTarget: RunnerResolvedVerificationTarget } {
  return batch.resolvedVerificationTarget !== null;
}

export function isCompletePassingBatch(criteria: readonly IssueCriterionContract[], batch: Pick<VerificationBatch, "outcome" | "registryDigest" | "contractDigest" | "controlProfile" | "controlProfileReceipt" | "artifactManifest" | "artifactManifestSha256">, results: readonly VerificationResult[]): boolean {
  const requiresControlProfile = criteria.some((criterion) => criterion.verifierKey !== "workspace.file.v1");
  if (criteria.length === 0 || batch.outcome !== "passed" || batch.registryDigest !== VERIFIER_REGISTRY_DIGEST || batch.contractDigest !== criteriaContractDigest(criteria)) return false;
  if (requiresControlProfile && (batch.controlProfile === null || batch.controlProfileReceipt === null || batch.controlProfileReceipt.result.outcome !== "pass" || batch.controlProfileReceipt.result.exitCode !== 0)) return false;
  if ((batch.controlProfile === null) !== (batch.controlProfileReceipt === null)) return false;
  if (batch.controlProfileReceipt && (batch.controlProfileReceipt.result.outcome !== "pass" || batch.controlProfileReceipt.result.exitCode !== 0)) return false;
  if (batch.artifactManifestSha256 !== sha256(stableJson(batch.artifactManifest))) return false;
  const byCriterionId = new Map<string, VerificationResult>();
  for (const result of results) {
    if (byCriterionId.has(result.criterionId)) return false;
    byCriterionId.set(result.criterionId, result);
  }
  if (byCriterionId.size !== criteria.length) return false;
  const artifacts = new Map<string, ArtifactManifestEntry>();
  for (const artifact of batch.artifactManifest) {
    const existing = artifacts.get(artifact.relativePath);
    if (existing && !artifactsMatch(existing, artifact)) return false;
    artifacts.set(artifact.relativePath, artifact);
  }
  return criteria.every((criterion) => {
    if (criterion.legacy || !criterion.verifierKey) return false;
    const definition = getVerifierDefinition(criterion.verifierKey);
    const result = byCriterionId.get(criterion.id);
    if (!definition || !result || result.outcome !== "pass" || result.verifierKey !== definition.key || result.verifierDefinitionDigest !== verifierDefinitionDigest(definition.key)) return false;
    if (definition.kind !== "workspace_file") return true;
    const config = workspaceFileConfigSchema.safeParse(criterion.verifierConfig);
    if (!config.success || !result.artifact || !matchesExpectedWorkspaceArtifact(result.artifact, config.data.artifactPath)) return false;
    const manifestArtifact = artifacts.get(result.artifact.relativePath);
    return Boolean(manifestArtifact && artifactsMatch(manifestArtifact, result.artifact));
  });
}

type PreparedRunnerCriterion = {
  kind: "runner";
  criterion: IssueCriterionContract;
  definition: VerifierDefinition;
  definitionDigest: string;
  request: RunnerVerificationBatchCriterion;
} | {
  kind: "result";
  result: VerificationResult;
};

function prepareRunnerCriterion(criterion: IssueCriterionContract, startedAt: number): PreparedRunnerCriterion {
  const fallbackKey = criterion.legacy ? "legacy.unconfigured.v1" : criterion.verifierKey ?? "unconfigured.v1";
  const fallbackDigest = sha256(fallbackKey);
  if (criterion.legacy || !criterion.verifierKey) {
    return { kind: "result", result: resultFromMessage(criterion.id, fallbackKey, fallbackDigest, "configuration_error", null, startedAt, "legacy 수락 조건에는 등록 verifier가 없습니다.") };
  }
  const definition = getVerifierDefinition(criterion.verifierKey);
  const definitionDigest = verifierDefinitionDigest(criterion.verifierKey) ?? fallbackDigest;
  if (!definition) {
    return { kind: "result", result: resultFromMessage(criterion.id, criterion.verifierKey, definitionDigest, "configuration_error", null, startedAt, "등록되지 않은 verifier key입니다.") };
  }
  if (definition.kind === "workspace_file") {
    const config = workspaceFileConfigSchema.safeParse(criterion.verifierConfig);
    if (!config.success) {
      return { kind: "result", result: resultFromMessage(criterion.id, definition.key, definitionDigest, "configuration_error", null, startedAt, "workspace.file.v1 설정이 올바르지 않습니다.") };
    }
    return {
      kind: "runner",
      criterion,
      definition,
      definitionDigest,
      request: { criterionId: criterion.id, verifierKey: "workspace.file.v1", verifierDefinitionDigest: definitionDigest, artifactPath: config.data.artifactPath }
    };
  }
  return {
    kind: "runner",
    criterion,
    definition,
    definitionDigest,
    request: { criterionId: criterion.id, verifierKey: definition.key, verifierDefinitionDigest: definitionDigest }
  };
}

function validateRunnerBatchResponse(
  response: ReturnType<typeof parseRunnerVerificationBatchResult>,
  requestId: string,
  contractDigest: string,
  prepared: readonly Extract<PreparedRunnerCriterion, { kind: "runner" }>[],
  verificationTarget: WorkerVerificationTarget,
  pinnedControlProfile: RunnerControlProfile | undefined,
  expectedVerifierImageDigest: string | undefined
): void {
  if (response.requestId !== requestId) throw new Error("runner verification batch requestId가 요청과 일치하지 않습니다.");
  if (response.registryDigest !== VERIFIER_REGISTRY_DIGEST || response.environmentFingerprint.registryDigest !== VERIFIER_REGISTRY_DIGEST) {
    throw new Error("runner verification batch registry digest가 Worker registry와 일치하지 않습니다.");
  }
  if (response.criteriaContractDigest !== contractDigest) throw new Error("runner verification batch criteria contract digest가 요청과 일치하지 않습니다.");
  validateResolvedVerificationTarget(response.resolvedVerificationTarget, response.generation, response.workspaceFingerprint, verificationTarget);
  if (expectedVerifierImageDigest !== undefined && response.environmentFingerprint.verifierImageDigest !== expectedVerifierImageDigest) {
    throw new Error("runner verification batch verifier image digest가 Builder evidence와 일치하지 않습니다.");
  }
  const requiresControlProfile = prepared.some((criterion) => criterion.definition.kind === "command");
  if (requiresControlProfile && (!response.controlProfile || !response.controlProfileReceipt)) {
    throw new Error("command verifier batch가 control-plane profile receipt를 누락했습니다.");
  }
  if ((response.controlProfile === null) !== (response.controlProfileReceipt === null)) {
    throw new Error("runner verification batch control-plane profile과 receipt는 함께 존재하거나 함께 없어야 합니다.");
  }
  if (pinnedControlProfile && (!response.controlProfile || !sameControlProfile(response.controlProfile, pinnedControlProfile))) {
    throw new Error("runner verification batch control-plane profile이 Builder evidence와 일치하지 않습니다.");
  }
  const expectedControlProfileDigest = verifierDefinitionDigest("npm.typecheck.v1");
  const controlProfileReceipt = response.controlProfileReceipt;
  if (requiresControlProfile && (!controlProfileReceipt || (
    !expectedControlProfileDigest
    || controlProfileReceipt.verifierDefinitionDigest !== expectedControlProfileDigest
    || controlProfileReceipt.workspaceFingerprint !== response.workspaceFingerprint
    || !sameRunnerGeneration(controlProfileReceipt.generation, response.generation)
    || controlProfileReceipt.result.outcome !== "pass"
    || controlProfileReceipt.result.exitCode !== 0
  ))) {
    throw new Error("runner verification batch control-plane profile baseline receipt가 현재 generation과 일치하지 않습니다.");
  }
  const startedAt = Date.parse(response.startedAt);
  const finishedAt = Date.parse(response.finishedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || finishedAt < startedAt) throw new Error("runner verification batch timestamp가 올바르지 않습니다.");
  const expectedById = new Map(prepared.map((criterion) => [criterion.criterion.id, criterion]));
  if (response.results.length !== expectedById.size) throw new Error("runner verification batch criterion 결과 수가 요청과 일치하지 않습니다.");
  for (const result of response.results) {
    const expected = expectedById.get(result.criterionId);
    if (!expected) throw new Error("runner verification batch가 요청하지 않은 criterion 결과를 반환했습니다.");
    if (result.verifierKey !== expected.definition.key || result.verifierDefinitionDigest !== expected.definitionDigest) {
      throw new Error("runner verification batch criterion verifier binding이 요청과 일치하지 않습니다.");
    }
    if (expected.definition.kind === "workspace_file" && result.outcome === "pass") {
      const artifactPath = expected.request.verifierKey === "workspace.file.v1" ? expected.request.artifactPath : undefined;
      if (!artifactPath || !result.artifact || !matchesExpectedWorkspaceArtifact(result.artifact, artifactPath)) {
        throw new Error("runner verification batch artifact manifest가 criterion 요청 경로와 일치하지 않습니다.");
      }
    }
  }
  const expectedManifest = response.results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  if (!artifactManifestMatches(response.artifactManifest, expectedManifest)) throw new Error("runner verification batch artifact manifest가 result evidence와 일치하지 않습니다.");
  if (response.artifactManifestSha256 !== sha256(stableJson(response.artifactManifest))) throw new Error("runner verification batch artifact manifest digest가 일치하지 않습니다.");
}

function workerVerificationTarget(workspace: RunnerWorkspaceReference, pinnedGeneration: RunnerGenerationPin | undefined): Extract<WorkerVerificationTarget, { kind: "current_stage" | "stage_pin" }> {
  if (pinnedGeneration) return { kind: "stage_pin", pin: pinnedGeneration };
  return { kind: "current_stage", workspace };
}

function resolveWorkerVerificationTarget(
  workspace: RunnerWorkspaceReference,
  input: Pick<VerificationBatchRequest, "verificationTarget" | "pinnedGeneration">
): { target: WorkerVerificationTarget | null; error: string | null } {
  if (input.verificationTarget && input.pinnedGeneration) {
    return {
      target: null,
      error: "verification batch는 explicit target과 legacy stage pin을 동시에 받을 수 없습니다."
    };
  }
  const target = input.verificationTarget ?? workerVerificationTarget(workspace, input.pinnedGeneration);
  const targetWorkspace = workspaceForVerificationTarget(target);
  if (!sameRunnerWorkspaceReference(workspace, targetWorkspace)) {
    return {
      target: null,
      error: "verification target의 logical workspace가 현재 평가 요청과 일치하지 않습니다."
    };
  }
  return { target, error: null };
}

function workspaceForVerificationTarget(target: WorkerVerificationTarget): RunnerWorkspaceReference {
  return target.kind === "current_stage" ? target.workspace : target.pin.workspace;
}

/**
 * runner가 실제로 읽은 target은 response의 generation/fingerprint와도 일치해야 한다.
 * 그렇지 않으면 target 태그만 맞춰 다른 bytes를 evidence로 바꾸는 응답을 막을 수 없다.
 */
function validateResolvedVerificationTarget(
  resolvedTarget: RunnerResolvedVerificationTarget,
  generation: RunnerGeneration,
  workspaceFingerprint: string,
  requestedTarget: WorkerVerificationTarget
): void {
  const resolvedGeneration = resolvedTarget.kind === "candidate"
    ? resolvedTarget.pin.generation
    : resolvedTarget.pin;
  if (
    !sameRunnerGeneration(generation, resolvedGeneration)
    || workspaceFingerprint !== resolvedTarget.pin.workspaceFingerprint
  ) {
    throw new Error("runner verification batch resolved target이 반환 generation 또는 workspace fingerprint와 일치하지 않습니다.");
  }

  if (requestedTarget.kind === "current_stage") {
    if (
      resolvedTarget.kind !== "stage_pin"
      || !sameRunnerWorkspaceReference(resolvedTarget.pin.workspace, requestedTarget.workspace)
    ) {
      throw new Error("runner verification batch current stage target이 같은 logical workspace의 historical stage pin으로 해석되지 않았습니다.");
    }
    return;
  }

  if (requestedTarget.kind === "candidate") {
    if (
      resolvedTarget.kind !== "candidate"
      || !sameCandidateGenerationPin(resolvedTarget.pin, requestedTarget.pin)
    ) {
      throw new Error("runner verification batch resolved target이 Worker가 receipt에서 받은 candidate full pin과 일치하지 않습니다.");
    }
    return;
  }

  if (
    resolvedTarget.kind !== "stage_pin"
    || !sameRunnerGenerationPin(resolvedTarget.pin, requestedTarget.pin)
  ) {
    throw new Error("runner verification batch resolved target이 Reviewer가 pin한 Builder stage generation과 일치하지 않습니다.");
  }
}

/** Builder/Reviewer DB provenance가 source 종류를 바꾸거나 pin 일부만 대체하지 못하게 한다. */
export function sameResolvedVerificationTarget(left: RunnerResolvedVerificationTarget, right: RunnerResolvedVerificationTarget): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "candidate" && right.kind === "candidate") {
    return sameCandidateGenerationPin(left.pin, right.pin);
  }
  if (left.kind === "stage_pin" && right.kind === "stage_pin") {
    return sameRunnerGenerationPin(left.pin, right.pin);
  }
  return false;
}

function sameRunnerGenerationPin(left: RunnerGenerationPin, right: RunnerGenerationPin): boolean {
  return sameRunnerGeneration(left, right)
    && sameRunnerWorkspaceReference(left.workspace, right.workspace)
    && left.workspaceFingerprint === right.workspaceFingerprint;
}

function sameControlProfile(left: RunnerControlProfile, right: RunnerControlProfile): boolean {
  return left.id === right.id
    && left.digest === right.digest
    && left.suiteDigest === right.suiteDigest
    && left.trustLevel === right.trustLevel;
}

function verificationResultFromRunner(
  criterion: Extract<PreparedRunnerCriterion, { kind: "runner" }>,
  result: RunnerVerificationBatchCriterionResult
): VerificationResult {
  return {
    criterionId: criterion.criterion.id,
    verifierKey: criterion.definition.key,
    verifierDefinitionDigest: criterion.definitionDigest,
    outcome: result.outcome,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    stdoutSha256: result.stdoutSha256,
    stderrSha256: result.stderrSha256,
    outputExcerpt: redactText(result.outputExcerpt).slice(0, MAX_PROCESS_OUTPUT_EXCERPT_BYTES),
    artifact: result.artifact
  };
}

function artifactManifestMatches(actual: readonly ArtifactManifestEntry[], expected: readonly ArtifactManifestEntry[]): boolean {
  return actual.length === expected.length && actual.every((artifact, index) => {
    const expectedArtifact = expected[index];
    return expectedArtifact !== undefined && artifactsMatch(artifact, expectedArtifact);
  });
}

function resultFromMessage(criterionId: string, verifierKey: string, verifierDefinitionDigest: string, outcome: VerificationOutcome, exitCode: number | null, startedAt: number, message: string, artifact: ArtifactManifestEntry | null = null): VerificationResult {
  return { criterionId, verifierKey, verifierDefinitionDigest, outcome, exitCode, durationMs: Date.now() - startedAt, stdoutSha256: sha256(""), stderrSha256: sha256(message), outputExcerpt: redactText(message).slice(0, MAX_PROCESS_OUTPUT_EXCERPT_BYTES), artifact };
}

function matchesExpectedWorkspaceArtifact(artifact: ArtifactManifestEntry, artifactPath: string): boolean {
  return artifact.relativePath === artifactPath && artifact.resolvedPathHash === sha256(`workspace-relative:${artifactPath}`);
}

function artifactsMatch(left: ArtifactManifestEntry, right: ArtifactManifestEntry): boolean {
  return left.relativePath === right.relativePath
    && left.sha256 === right.sha256
    && left.byteSize === right.byteSize
    && left.mediaType === right.mediaType
    && left.resolvedPathHash === right.resolvedPathHash;
}

function aggregateBatchOutcome(results: readonly VerificationResult[]): VerificationBatchOutcome {
  if (results.length === 0) return "configuration_error";
  if (results.every((result) => result.outcome === "pass")) return "passed";
  if (results.some((result) => result.outcome === "timeout")) return "timed_out";
  if (results.some((result) => result.outcome === "configuration_error")) return "configuration_error";
  if (results.some((result) => result.outcome === "error")) return "error";
  return "failed";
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
  throw new Error("verifier 계약에는 JSON 호환 값만 사용할 수 있습니다.");
}
