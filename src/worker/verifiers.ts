import { createHash } from "node:crypto";
import { arch, platform, release } from "node:os";
import { z } from "zod";
import { createRunnerClientFromEnvironment, parseRunnerCommandVerifierResult, parseRunnerWorkspaceFileVerifierResult, type RunnerClient } from "./runner-client.js";
import type { ResolvedWorkspaceReference } from "./workspace-policy.js";
import { redactText } from "../shared/redaction.js";
import { relativeArtifactPathSchema, type ArtifactManifestEntry as SharedArtifactManifestEntry } from "../shared/verifier-artifact.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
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
  workspaceFingerprint: string;
  environmentFingerprint: Record<string, string>;
  artifactManifest: ArtifactManifestEntry[];
  artifactManifestSha256: string;
  startedAt: Date;
  finishedAt: Date;
  results: VerificationResult[];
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

export async function evaluateVerificationBatch(input: { criteria: readonly IssueCriterionContract[]; workspace: ResolvedWorkspaceReference | null; runnerClient?: RunnerClient }): Promise<VerificationBatch> {
  const startedAt = new Date();
  const contractDigest = criteriaContractDigest(input.criteria);
  const requiresRunnerWorkspaceFingerprint = input.criteria.some((criterion) => criterion.verifierKey !== null && getVerifierDefinition(criterion.verifierKey) !== undefined);
  let workspaceFingerprint: string;
  let workspaceFingerprintError: string | undefined;
  if (input.workspace) {
    if (requiresRunnerWorkspaceFingerprint) {
      try {
        workspaceFingerprint = await fingerprintVerifierWorkspace(input.workspace.path);
      } catch (error: unknown) {
        workspaceFingerprint = sha256("unavailable:workspace-fingerprint");
        workspaceFingerprintError = redactText(error instanceof Error ? error.message : String(error));
      }
    } else {
      workspaceFingerprint = sha256(input.workspace.path);
    }
  } else {
    workspaceFingerprint = sha256("unavailable:workspace");
  }
  const environmentFingerprint = { node: process.version, platform: platform(), arch: arch(), kernel: release(), registryDigest: VERIFIER_REGISTRY_DIGEST };
  const results: VerificationResult[] = [];
  const runnerClient = input.runnerClient ?? createRunnerClientFromEnvironment();
  for (const criterion of input.criteria) {
    if (workspaceFingerprintError) results.push(workspaceFingerprintFailureResult(criterion, workspaceFingerprintError));
    else results.push(await evaluateCriterion(criterion, input.workspace, workspaceFingerprint, runnerClient));
  }
  if (input.workspace && requiresRunnerWorkspaceFingerprint && !workspaceFingerprintError) {
    try {
      const afterFingerprint = await fingerprintVerifierWorkspace(input.workspace.path);
      if (afterFingerprint !== workspaceFingerprint) invalidatePassingResults(results, "verifier 실행 중 workspace source revision이 변경되어 결과를 완료 근거로 사용할 수 없습니다.");
    } catch (error: unknown) {
      invalidatePassingResults(results, `verifier 실행 뒤 workspace fingerprint를 다시 확인할 수 없습니다: ${redactText(error instanceof Error ? error.message : String(error))}`);
    }
  }
  const artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const outcome = aggregateBatchOutcome(results);
  return {
    outcome,
    registryDigest: VERIFIER_REGISTRY_DIGEST,
    contractDigest,
    workspaceFingerprint,
    environmentFingerprint,
    artifactManifest,
    artifactManifestSha256: sha256(stableJson(artifactManifest)),
    startedAt,
    finishedAt: new Date(),
    results
  };
}

export function isCompletePassingBatch(criteria: readonly IssueCriterionContract[], batch: Pick<VerificationBatch, "outcome" | "registryDigest" | "contractDigest" | "artifactManifest">, results: readonly VerificationResult[]): boolean {
  if (criteria.length === 0 || batch.outcome !== "passed" || batch.registryDigest !== VERIFIER_REGISTRY_DIGEST || batch.contractDigest !== criteriaContractDigest(criteria)) return false;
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

async function evaluateCriterion(criterion: IssueCriterionContract, workspace: ResolvedWorkspaceReference | null, workspaceFingerprint: string, runnerClient: RunnerClient): Promise<VerificationResult> {
  const startedAt = Date.now();
  const fallbackKey = criterion.legacy ? "legacy.unconfigured.v1" : criterion.verifierKey ?? "unconfigured.v1";
  const fallbackDigest = sha256(fallbackKey);
  if (criterion.legacy || !criterion.verifierKey) return resultFromMessage(criterion.id, fallbackKey, fallbackDigest, "configuration_error", null, startedAt, "legacy 수락 조건에는 등록 verifier가 없습니다.");
  const definition = getVerifierDefinition(criterion.verifierKey);
  const definitionDigest = verifierDefinitionDigest(criterion.verifierKey) ?? fallbackDigest;
  if (!definition) return resultFromMessage(criterion.id, criterion.verifierKey, definitionDigest, "configuration_error", null, startedAt, "등록되지 않은 verifier key입니다.");
  if (!workspace) return resultFromMessage(criterion.id, definition.key, definitionDigest, "error", null, startedAt, "유효한 실행 workspace를 확인할 수 없습니다.");
  if (definition.kind === "workspace_file") {
    const config = workspaceFileConfigSchema.safeParse(criterion.verifierConfig);
    if (!config.success) return resultFromMessage(criterion.id, definition.key, definitionDigest, "configuration_error", null, startedAt, "workspace.file.v1 설정이 올바르지 않습니다.");
    return executeRunnerWorkspaceFile(criterion.id, definition, workspace, workspaceFingerprint, config.data.artifactPath, startedAt, runnerClient);
  }
  return executeRunnerCommand(criterion.id, definition, workspace, workspaceFingerprint, startedAt, runnerClient);
}

async function executeRunnerCommand(
  criterionId: string,
  definition: CommandVerifierDefinition,
  workspace: ResolvedWorkspaceReference,
  workspaceFingerprint: string,
  startedAt: number,
  runnerClient: RunnerClient
): Promise<VerificationResult> {
  const definitionDigest = verifierDefinitionDigest(definition.key) ?? sha256(definition.key);
  try {
    await runnerClient.preflight("command_verifier");
    const result = parseRunnerCommandVerifierResult(await runnerClient.runCommandVerifier({
      verifierKey: definition.key,
      verifierDefinitionDigest: definitionDigest,
      timeoutMs: definition.timeoutMs,
      workspaceFingerprint,
      workspace: { rootKey: workspace.rootKey, relativePath: workspace.relativePath }
    }));
    return {
      criterionId,
      verifierKey: definition.key,
      verifierDefinitionDigest: definitionDigest,
      outcome: result.outcome,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutSha256: result.stdoutSha256,
      stderrSha256: result.stderrSha256,
      outputExcerpt: redactText(result.outputExcerpt).slice(0, MAX_PROCESS_OUTPUT_EXCERPT_BYTES),
      artifact: null
    };
  } catch (error: unknown) {
    return resultFromMessage(
      criterionId,
      definition.key,
      definitionDigest,
      "error",
      null,
      startedAt,
      error instanceof Error ? error.message : String(error)
    );
  }
}

async function executeRunnerWorkspaceFile(
  criterionId: string,
  definition: WorkspaceFileVerifierDefinition,
  workspace: ResolvedWorkspaceReference,
  workspaceFingerprint: string,
  artifactPath: string,
  startedAt: number,
  runnerClient: RunnerClient
): Promise<VerificationResult> {
  const definitionDigest = verifierDefinitionDigest(definition.key) ?? sha256(definition.key);
  try {
    await runnerClient.preflight("workspace_file_verifier");
    const result = parseRunnerWorkspaceFileVerifierResult(await runnerClient.runWorkspaceFileVerifier({
      verifierKey: definition.key,
      verifierDefinitionDigest: definitionDigest,
      artifactPath,
      workspaceFingerprint,
      workspace: { rootKey: workspace.rootKey, relativePath: workspace.relativePath }
    }));
    if (result.outcome === "pass" && !matchesExpectedWorkspaceArtifact(result.artifact, artifactPath)) {
      return resultFromMessage(criterionId, definition.key, definitionDigest, "error", null, startedAt, "runner artifact manifest가 criterion의 요청 경로와 일치하지 않습니다.");
    }
    return {
      criterionId,
      verifierKey: definition.key,
      verifierDefinitionDigest: definitionDigest,
      outcome: result.outcome,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutSha256: result.stdoutSha256,
      stderrSha256: result.stderrSha256,
      outputExcerpt: redactText(result.outputExcerpt).slice(0, MAX_PROCESS_OUTPUT_EXCERPT_BYTES),
      artifact: result.artifact
    };
  } catch (error: unknown) {
    return resultFromMessage(
      criterionId,
      definition.key,
      definitionDigest,
      "error",
      null,
      startedAt,
      error instanceof Error ? error.message : String(error)
    );
  }
}

function workspaceFingerprintFailureResult(criterion: IssueCriterionContract, message: string): VerificationResult {
  const key = criterion.legacy ? "legacy.unconfigured.v1" : criterion.verifierKey ?? "unconfigured.v1";
  const digest = verifierDefinitionDigest(key) ?? sha256(key);
  return resultFromMessage(criterion.id, key, digest, "error", null, Date.now(), `workspace fingerprint를 확인할 수 없어 verifier를 실행하지 않습니다: ${message}`);
}

function invalidatePassingResults(results: VerificationResult[], message: string): void {
  for (const [index, result] of results.entries()) {
    if (result.outcome !== "pass") continue;
    results[index] = {
      ...result,
      outcome: "error",
      exitCode: null,
      stdoutSha256: sha256(""),
      stderrSha256: sha256(message),
      outputExcerpt: redactText(message).slice(0, MAX_PROCESS_OUTPUT_EXCERPT_BYTES),
      artifact: null
    };
  }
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
