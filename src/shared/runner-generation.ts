import { createHash } from "node:crypto";
import { z } from "zod";

export const RUNNER_STAGE_FORMAT_VERSION = 1 as const;

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * generation pin은 bytes digest만이 아니라 Builder가 검증한 logical workspace까지
 * 고정한다. 같은 bytes를 가진 다른 workspace를 Reviewer가 대체 실행하지 못하게 한다.
 */
export const runnerWorkspaceReferenceSchema = z.object({
  rootKey: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  relativePath: z.string().min(1).max(500)
}).strict();

export type RunnerWorkspaceReference = z.infer<typeof runnerWorkspaceReferenceSchema>;

export const runnerGenerationSchema = z.object({
  generationId: z.string().uuid(),
  contentSha256: sha256Schema,
  stageFormatVersion: z.literal(RUNNER_STAGE_FORMAT_VERSION)
}).strict();

export type RunnerGeneration = z.infer<typeof runnerGenerationSchema>;

export const runnerGenerationPinSchema = runnerGenerationSchema.extend({
  workspace: runnerWorkspaceReferenceSchema,
  workspaceFingerprint: sha256Schema
}).strict();

export type RunnerGenerationPin = z.infer<typeof runnerGenerationPinSchema>;

export const stageGenerationManifestSchema = runnerGenerationSchema.extend({
  version: z.literal(1),
  agentsFingerprint: sha256Schema,
  projectsFingerprint: sha256Schema,
  publishedAt: z.string().datetime({ offset: true })
}).strict();

export type StageGenerationManifest = z.infer<typeof stageGenerationManifestSchema>;

export const stageCurrentPointerSchema = runnerGenerationSchema.extend({
  version: z.literal(1)
}).strict();

export type StageCurrentPointer = z.infer<typeof stageCurrentPointerSchema>;

/**
 * generation ID와 publish 시각을 content hash에서 제외해 같은 sanitized source가
 * 재발행되어도 evidence provenance가 bytes 기준으로 비교되게 한다.
 */
export function stageGenerationContentSha256(input: {
  agentsFingerprint: string;
  projectsFingerprint: string;
  stageFormatVersion?: typeof RUNNER_STAGE_FORMAT_VERSION;
}): string {
  return createHash("sha256").update(stableJson({
    agentsFingerprint: input.agentsFingerprint,
    projectsFingerprint: input.projectsFingerprint,
    stageFormatVersion: input.stageFormatVersion ?? RUNNER_STAGE_FORMAT_VERSION
  })).digest("hex");
}

export function generationFromManifest(manifest: StageGenerationManifest): RunnerGeneration {
  return {
    generationId: manifest.generationId,
    contentSha256: manifest.contentSha256,
    stageFormatVersion: manifest.stageFormatVersion
  };
}

export function sameRunnerGeneration(left: RunnerGeneration, right: RunnerGeneration): boolean {
  return left.generationId === right.generationId
    && left.contentSha256 === right.contentSha256
    && left.stageFormatVersion === right.stageFormatVersion;
}

export function sameRunnerWorkspaceReference(left: RunnerWorkspaceReference, right: RunnerWorkspaceReference): boolean {
  return left.rootKey === right.rootKey && left.relativePath === right.relativePath;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("stage generation metadata에는 JSON 호환 값만 사용할 수 있습니다.");
}
