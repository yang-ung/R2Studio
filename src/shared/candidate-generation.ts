import { createHash } from "node:crypto";
import { isAbsolute, posix, win32 } from "node:path";
import { z } from "zod";
import { runnerGenerationPinSchema, runnerGenerationSchema, runnerWorkspaceReferenceSchema, sameRunnerWorkspaceReference } from "./runner-generation.js";

export const CANDIDATE_GENERATION_FORMAT_VERSION = 1 as const;
export const MAX_CANDIDATE_CHANGED_FILE_BYTES = 10 * 1024 * 1024;

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const safeWorkspaceRelativePathSchema = z.string().trim().min(1).max(500).superRefine((value, context) => {
  const segments = value.split("/");
  if (
    value.includes("\0")
    || value.includes("\\")
    || isAbsolute(value)
    || posix.isAbsolute(value)
    || win32.isAbsolute(value)
    || segments.some((segment) => segment.length === 0 || segment === ".." || (segment === "." && value !== "."))
  ) {
    context.addIssue({ code: "custom", message: "candidate scope 경로는 workspace 기준의 안전한 상대 경로여야 합니다." });
  }
});

export const candidateWorkspaceScopeSchema = z.object({
  includePaths: z.array(safeWorkspaceRelativePathSchema).min(1).max(40),
  excludePaths: z.array(safeWorkspaceRelativePathSchema).max(40).default([])
}).strict().superRefine((scope, context) => {
  if (new Set(scope.includePaths).size !== scope.includePaths.length) {
    context.addIssue({ code: "custom", path: ["includePaths"], message: "candidate scope includePaths에 중복 경로가 있습니다." });
  }
  if (new Set(scope.excludePaths).size !== scope.excludePaths.length) {
    context.addIssue({ code: "custom", path: ["excludePaths"], message: "candidate scope excludePaths에 중복 경로가 있습니다." });
  }
  for (const excluded of scope.excludePaths) {
    if (scope.includePaths.some((included) => isSameOrDescendant(included, excluded))) {
      context.addIssue({ code: "custom", path: ["excludePaths"], message: "candidate scope excludePaths는 includePaths 전체를 제외할 수 없습니다." });
      break;
    }
  }
});

export type CandidateWorkspaceScope = z.output<typeof candidateWorkspaceScopeSchema>;

export const candidateWorkspaceExecutionRequestSchema = z.object({
  executionId: z.string().uuid(),
  inputGeneration: runnerGenerationPinSchema,
  workspace: runnerWorkspaceReferenceSchema,
  scope: candidateWorkspaceScopeSchema
}).strict().superRefine((value, context) => {
  if (!sameRunnerWorkspaceReference(value.workspace, value.inputGeneration.workspace)) {
    context.addIssue({ code: "custom", path: ["workspace"], message: "candidate workspace는 input generation pin의 logical workspace와 일치해야 합니다." });
  }
});

export type CandidateWorkspaceExecutionRequest = z.output<typeof candidateWorkspaceExecutionRequestSchema>;

const candidateFileStateSchema = z.object({
  sha256: sha256Schema,
  byteSize: z.number().int().nonnegative().max(512 * 1024 * 1024),
  executable: z.boolean()
}).strict();

export const candidateChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("added"),
    path: safeWorkspaceRelativePathSchema,
    after: candidateFileStateSchema.extend({ byteSize: z.number().int().nonnegative().max(MAX_CANDIDATE_CHANGED_FILE_BYTES) })
  }).strict(),
  z.object({
    kind: z.literal("modified"),
    path: safeWorkspaceRelativePathSchema,
    before: candidateFileStateSchema,
    after: candidateFileStateSchema.extend({ byteSize: z.number().int().nonnegative().max(MAX_CANDIDATE_CHANGED_FILE_BYTES) })
  }).strict(),
  z.object({
    kind: z.literal("deleted"),
    path: safeWorkspaceRelativePathSchema,
    before: candidateFileStateSchema
  }).strict()
]);

export type CandidateChange = z.output<typeof candidateChangeSchema>;

export const candidateGenerationManifestSchema = z.object({
  version: z.literal(CANDIDATE_GENERATION_FORMAT_VERSION),
  executionId: z.string().uuid(),
  inputGeneration: runnerGenerationPinSchema,
  workspace: runnerWorkspaceReferenceSchema,
  scope: candidateWorkspaceScopeSchema,
  scopeSha256: sha256Schema,
  generation: runnerGenerationSchema,
  workspaceFingerprint: sha256Schema,
  changeManifestSha256: sha256Schema,
  changes: z.array(candidateChangeSchema).min(1).max(50_000),
  publishedAt: z.string().datetime({ offset: true })
}).strict();

export type CandidateGenerationManifest = z.output<typeof candidateGenerationManifestSchema>;

/** 실행 계약 scope 자체는 나중에 Worker가 제공하더라도, candidate manifest는 정규화한 값으로 묶는다. */
export function normalizeCandidateWorkspaceScope(scope: CandidateWorkspaceScope): CandidateWorkspaceScope {
  return {
    includePaths: [...scope.includePaths].sort(),
    excludePaths: [...scope.excludePaths].sort()
  };
}

export function candidateWorkspaceScopeSha256(scope: CandidateWorkspaceScope): string {
  return sha256(stableJson(normalizeCandidateWorkspaceScope(scope)));
}

export function candidateChangeManifestSha256(changes: readonly CandidateChange[]): string {
  return sha256(stableJson([...changes]));
}

/** 후보 generation은 parent provenance, scope, 완성 workspace bytes와 diff를 함께 묶는다. */
export function candidateGenerationContentSha256(input: {
  inputGeneration: CandidateWorkspaceExecutionRequest["inputGeneration"];
  workspace: CandidateWorkspaceExecutionRequest["workspace"];
  scopeSha256: string;
  workspaceFingerprint: string;
  changeManifestSha256: string;
}): string {
  return sha256(stableJson({
    inputGeneration: input.inputGeneration,
    workspace: input.workspace,
    scopeSha256: input.scopeSha256,
    workspaceFingerprint: input.workspaceFingerprint,
    changeManifestSha256: input.changeManifestSha256,
    stageFormatVersion: 1
  }));
}

export function isCandidateChangePathAllowed(path: string, scope: CandidateWorkspaceScope): boolean {
  const normalized = normalizeCandidateWorkspaceScope(scope);
  const included = normalized.includePaths.some((includedPath) => isSameOrDescendant(path, includedPath));
  const excluded = normalized.excludePaths.some((excludedPath) => isSameOrDescendant(path, excludedPath));
  return included && !excluded;
}

function isSameOrDescendant(candidate: string, parent: string): boolean {
  return parent === "." || candidate === parent || candidate.startsWith(`${parent}/`);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("candidate generation evidence에는 JSON 호환 값만 사용할 수 있습니다.");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
