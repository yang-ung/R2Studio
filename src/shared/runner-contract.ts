import { z } from "zod";
import { artifactManifestEntrySchema, relativeArtifactPathSchema } from "./verifier-artifact.js";
import { runnerGenerationPinSchema, runnerGenerationSchema, runnerWorkspaceReferenceSchema, type RunnerWorkspaceReference } from "./runner-generation.js";
import { candidateExecutionBindingSchema, candidateGenerationPinSchema, candidateWorkspaceExecutionRequestSchema } from "./candidate-generation.js";

export const isolatedRunnerOperations = ["codex", "command_verifier", "workspace_file_verifier", "verification_batch", "candidate_writer", "candidate_receipt"] as const;
export type IsolatedRunnerOperation = (typeof isolatedRunnerOperations)[number];

export type { RunnerWorkspaceReference } from "./runner-generation.js";

export interface RunnerCodexRequest {
  agent: {
    id: string;
    slug: string;
    name: string;
    role: string;
    model: string | null;
    allowedTools: string[];
    maxRuntimeSeconds: number;
  };
  workspace: RunnerWorkspaceReference;
  prompt: string;
}

export interface RunnerCommandVerifierRequest {
  verifierKey: string;
  verifierDefinitionDigest: string;
  timeoutMs: number;
  workspaceFingerprint: string;
  workspace: RunnerWorkspaceReference;
}

export interface RunnerWorkspaceFileVerifierRequest {
  verifierKey: "workspace.file.v1";
  verifierDefinitionDigest: string;
  artifactPath: string;
  workspaceFingerprint: string;
  workspace: RunnerWorkspaceReference;
}

const commandVerifierKeys = ["npm.typecheck.v1", "npm.test.v1", "npm.build.v1"] as const;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const criterionIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const verificationBatchRequestIdSchema = z.string().uuid();
const commandVerificationBatchCriterionSchema = z.object({
  criterionId: criterionIdSchema,
  verifierKey: z.enum(commandVerifierKeys),
  verifierDefinitionDigest: sha256Schema
}).strict();

const workspaceFileVerificationBatchCriterionSchema = z.object({
  criterionId: criterionIdSchema,
  verifierKey: z.literal("workspace.file.v1"),
  verifierDefinitionDigest: sha256Schema,
  artifactPath: relativeArtifactPathSchema
}).strict();

export const runnerVerificationBatchCriterionSchema = z.discriminatedUnion("verifierKey", [
  commandVerificationBatchCriterionSchema,
  workspaceFileVerificationBatchCriterionSchema
]);

export type RunnerVerificationBatchCriterion = z.infer<typeof runnerVerificationBatchCriterionSchema>;

export const runnerControlProfileSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9._-]{0,119}$/),
  digest: sha256Schema,
  suiteDigest: sha256Schema,
  // local same-worktree build는 source stage와 실행 image를 runtime에서 분리해도 build
  // provenance까지 독립적이지 않다. independent는 외부 signed image/profile 도입 뒤에만 쓴다.
  trustLevel: z.enum(["self_hosted_untrusted", "separated_local_image", "independent"])
}).strict();

export type RunnerControlProfile = z.infer<typeof runnerControlProfileSchema>;

/** source current, historical source, sealed candidate를 같은 generation 값으로 평탄화하지 않는다. */
export const runnerVerificationTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("current_stage"),
    workspace: runnerWorkspaceReferenceSchema
  }).strict(),
  z.object({
    kind: z.literal("stage_pin"),
    pin: runnerGenerationPinSchema
  }).strict(),
  z.object({
    kind: z.literal("candidate"),
    pin: candidateGenerationPinSchema
  }).strict()
]);

export type RunnerVerificationTarget = z.infer<typeof runnerVerificationTargetSchema>;

/**
 * full candidate pin은 future runner-owned producer가 발급한 내부 receipt에서만
 * Worker로 전달한다. Runtime, checkpoint, 공개 API DTO에는 이 값을 노출하지 않는다.
 */
export const runnerCandidateReceiptRequestSchema = z.object({
  executionId: z.string().uuid(),
  binding: candidateExecutionBindingSchema,
  // Builder만 current parent와 raw source freshness를 전후로 다시 확인한다. Reviewer는
  // 이미 Builder가 pin한 sealed candidate를 historical evidence로 재현한다.
  requireCurrentParent: z.boolean()
}).strict();

export type RunnerCandidateReceiptRequest = z.infer<typeof runnerCandidateReceiptRequestSchema>;

export const runnerCandidateReceiptSchema = z.object({
  pin: candidateGenerationPinSchema
}).strict().superRefine((value, context) => {
  if (value.pin.executionId !== value.pin.generation.generationId) {
    context.addIssue({ code: "custom", path: ["pin"], message: "candidate receipt execution ID와 generation ID가 일치하지 않습니다." });
  }
});

export type RunnerCandidateReceipt = z.infer<typeof runnerCandidateReceiptSchema>;

/**
 * Worker는 업무 텍스트와 sealed binding만 전달한다. 물리 경로, provider argv, secret은
 * runner의 closed configuration 밖에서 받지 않아 candidate writer의 실행 표면이 늘어나지 않는다.
 */
export const runnerCandidateWriterRequestSchema = z.object({
  executionId: candidateWorkspaceExecutionRequestSchema.shape.executionId,
  binding: candidateExecutionBindingSchema,
  workspace: runnerWorkspaceReferenceSchema,
  scope: candidateWorkspaceExecutionRequestSchema.shape.scope,
  instruction: z.string().trim().min(20).max(24_000)
}).strict();

export type RunnerCandidateWriterRequest = z.infer<typeof runnerCandidateWriterRequestSchema>;

/** current pointer는 batch 시작 시 historical stage pin으로 해석해 response에 고정한다. */
export const runnerResolvedVerificationTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("stage_pin"),
    pin: runnerGenerationPinSchema
  }).strict(),
  z.object({
    kind: z.literal("candidate"),
    pin: candidateGenerationPinSchema
  }).strict()
]);

export type RunnerResolvedVerificationTarget = z.infer<typeof runnerResolvedVerificationTargetSchema>;

export const runnerVerificationBatchRequestSchema = z.object({
  requestId: verificationBatchRequestIdSchema,
  criteriaContractDigest: sha256Schema,
  verificationTarget: runnerVerificationTargetSchema,
  criteria: z.array(runnerVerificationBatchCriterionSchema).min(1).max(30)
}).strict().superRefine((value, context) => {
  const ids = value.criteria.map((criterion) => criterion.criterionId);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["criteria"], message: "verification batch criterionId는 중복될 수 없습니다." });
  }
});

export type RunnerVerificationBatchRequest = z.infer<typeof runnerVerificationBatchRequestSchema>;

export type RunnerCommandVerifierOutcome = "pass" | "fail" | "timeout" | "error";

const commandVerifierResultBaseSchema = z.object({
  durationMs: z.number().int().nonnegative().max(10 * 60 * 1_000),
  stdoutSha256: z.string().regex(/^[a-f0-9]{64}$/),
  stderrSha256: z.string().regex(/^[a-f0-9]{64}$/),
  outputExcerpt: z.string().max(4_096)
}).strict();

export const runnerCommandVerifierResultSchema = z.discriminatedUnion("outcome", [
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("pass"), exitCode: z.literal(0) }),
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("fail"), exitCode: z.number().int().refine((code) => code !== 0, "fail 결과의 exitCode는 0이 아니어야 합니다.") }),
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("timeout"), exitCode: z.null() }),
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("error"), exitCode: z.null() })
]);

export type RunnerCommandVerifierResult = z.infer<typeof runnerCommandVerifierResultSchema>;

export function parseRunnerCommandVerifierResult(value: unknown): RunnerCommandVerifierResult {
  return runnerCommandVerifierResultSchema.parse(value);
}

/** 모든 batch가 먼저 통과해야 하는 image-owned control-plane baseline의 실행 receipt다. */
export const runnerControlProfileReceiptSchema = z.object({
  verifierKey: z.literal("npm.typecheck.v1"),
  verifierDefinitionDigest: sha256Schema,
  workspaceFingerprint: sha256Schema,
  generation: runnerGenerationSchema,
  result: commandVerifierResultBaseSchema.extend({ outcome: z.literal("pass"), exitCode: z.literal(0) })
}).strict();

export type RunnerControlProfileReceipt = z.infer<typeof runnerControlProfileReceiptSchema>;

const workspaceFileVerifierResultBaseSchema = z.object({
  durationMs: z.number().int().nonnegative().max(10 * 60 * 1_000),
  stdoutSha256: z.string().regex(/^[a-f0-9]{64}$/),
  stderrSha256: z.string().regex(/^[a-f0-9]{64}$/),
  outputExcerpt: z.string().max(4_096)
}).strict();

export const runnerWorkspaceFileVerifierResultSchema = z.discriminatedUnion("outcome", [
  workspaceFileVerifierResultBaseSchema.extend({ outcome: z.literal("pass"), exitCode: z.literal(0), artifact: artifactManifestEntrySchema }),
  workspaceFileVerifierResultBaseSchema.extend({ outcome: z.literal("fail"), exitCode: z.number().int().refine((code) => code !== 0, "fail 결과의 exitCode는 0이 아니어야 합니다."), artifact: z.null() }),
  workspaceFileVerifierResultBaseSchema.extend({ outcome: z.literal("error"), exitCode: z.null(), artifact: z.null() })
]);

export type RunnerWorkspaceFileVerifierResult = z.infer<typeof runnerWorkspaceFileVerifierResultSchema>;

export function parseRunnerWorkspaceFileVerifierResult(value: unknown): RunnerWorkspaceFileVerifierResult {
  return runnerWorkspaceFileVerifierResultSchema.parse(value);
}

const verificationBatchResultBaseSchema = z.object({
  criterionId: criterionIdSchema,
  verifierDefinitionDigest: sha256Schema,
  durationMs: z.number().int().nonnegative().max(10 * 60 * 1_000),
  stdoutSha256: sha256Schema,
  stderrSha256: sha256Schema,
  outputExcerpt: z.string().max(4_096)
}).strict();

const commandVerificationBatchResultSchema = z.discriminatedUnion("outcome", [
  verificationBatchResultBaseSchema.extend({ verifierKey: z.enum(commandVerifierKeys), outcome: z.literal("pass"), exitCode: z.literal(0), artifact: z.null() }),
  verificationBatchResultBaseSchema.extend({ verifierKey: z.enum(commandVerifierKeys), outcome: z.literal("fail"), exitCode: z.number().int().refine((code) => code !== 0, "fail 결과의 exitCode는 0이 아니어야 합니다."), artifact: z.null() }),
  verificationBatchResultBaseSchema.extend({ verifierKey: z.enum(commandVerifierKeys), outcome: z.literal("timeout"), exitCode: z.null(), artifact: z.null() }),
  verificationBatchResultBaseSchema.extend({ verifierKey: z.enum(commandVerifierKeys), outcome: z.literal("error"), exitCode: z.null(), artifact: z.null() })
]);

const workspaceFileVerificationBatchResultSchema = z.discriminatedUnion("outcome", [
  verificationBatchResultBaseSchema.extend({ verifierKey: z.literal("workspace.file.v1"), outcome: z.literal("pass"), exitCode: z.literal(0), artifact: artifactManifestEntrySchema }),
  verificationBatchResultBaseSchema.extend({ verifierKey: z.literal("workspace.file.v1"), outcome: z.literal("fail"), exitCode: z.number().int().refine((code) => code !== 0, "fail 결과의 exitCode는 0이 아니어야 합니다."), artifact: z.null() }),
  verificationBatchResultBaseSchema.extend({ verifierKey: z.literal("workspace.file.v1"), outcome: z.literal("error"), exitCode: z.null(), artifact: z.null() })
]);

export const runnerVerificationBatchCriterionResultSchema = z.union([
  commandVerificationBatchResultSchema,
  workspaceFileVerificationBatchResultSchema
]);

export type RunnerVerificationBatchCriterionResult = z.infer<typeof runnerVerificationBatchCriterionResultSchema>;

export const runnerVerificationBatchResultSchema = z.object({
  requestId: verificationBatchRequestIdSchema,
  registryDigest: sha256Schema,
  criteriaContractDigest: sha256Schema,
  resolvedVerificationTarget: runnerResolvedVerificationTargetSchema,
  workspaceFingerprint: sha256Schema,
  generation: runnerGenerationSchema,
  // workspace.file 전용 업무는 실행 가능한 소스 트리가 아닐 수 있다. 이 경우 파일
  // verifier 자체가 complete evidence이며 R2Studio code profile을 강제로 적용하지 않는다.
  controlProfile: runnerControlProfileSchema.nullable(),
  controlProfileReceipt: runnerControlProfileReceiptSchema.nullable(),
  environmentFingerprint: z.object({
    runner: z.string().min(1).max(120),
    node: z.string().min(1).max(120),
    platform: z.string().min(1).max(120),
    arch: z.string().min(1).max(120),
    registryDigest: sha256Schema,
    // Docker가 tag를 실제 job image ID로 해석한 값이다. local hash evidence이며 OCI
    // 서명·attestation 또는 독립 evaluator provenance를 뜻하지 않는다.
    verifierImageDigest: sha256Schema
  }).strict(),
  artifactManifest: z.array(artifactManifestEntrySchema).max(30),
  artifactManifestSha256: sha256Schema,
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }),
  results: z.array(runnerVerificationBatchCriterionResultSchema).min(1).max(30)
}).strict().superRefine((value, context) => {
  const ids = value.results.map((result) => result.criterionId);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["results"], message: "verification batch 결과 criterionId는 중복될 수 없습니다." });
  }
});

export type RunnerVerificationBatchResult = z.infer<typeof runnerVerificationBatchResultSchema>;

export function parseRunnerVerificationBatchResult(value: unknown): RunnerVerificationBatchResult {
  return runnerVerificationBatchResultSchema.parse(value);
}

const runnerCapabilitiesSchema = z.array(z.enum(isolatedRunnerOperations)).max(isolatedRunnerOperations.length).refine(
  (capabilities) => new Set(capabilities).size === capabilities.length,
  "runner capability는 중복될 수 없습니다."
);

export const runnerHealthSchema = z.object({
  version: z.literal(1),
  ready: z.boolean(),
  capabilities: runnerCapabilitiesSchema,
  verifierRegistryDigest: z.string().regex(/^[a-f0-9]{64}$/),
  controlProfile: runnerControlProfileSchema,
  limits: z.object({
    maxConcurrentJobs: z.number().int().positive().max(16),
    maxTimeoutMs: z.number().int().positive().max(10 * 60 * 1_000)
  }).strict()
}).strict();

export type RunnerHealth = z.infer<typeof runnerHealthSchema>;
