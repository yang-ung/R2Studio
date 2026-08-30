import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { candidateWorkspaceScopeSchema, normalizeCandidateWorkspaceScope, type CandidateWorkspaceScope } from "../shared/candidate-generation.js";

export const LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV = "R2STUDIO_LIVE_WRITER_APPROVAL_MANIFEST_FILE";

const providerOriginSchema = z.string().min(1).max(500).superRefine((value, context) => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      context.addIssue({ code: "custom", message: "writer provider origin은 userinfo·path·query·fragment 없는 정확한 HTTPS origin이어야 합니다." });
    }
  } catch {
    context.addIssue({ code: "custom", message: "writer provider origin 형식이 올바르지 않습니다." });
  }
});

const imageReferenceSchema = z.string().trim().min(1).max(500).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/u);
const sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const secretReferenceSchema = z.string().trim().min(3).max(500).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u);

export const approvedLiveWriterManifestSchema = z.object({
  version: z.literal(1),
  status: z.literal("approved"),
  provider: z.object({
    kind: z.enum(["codex_cli", "openai_responses"]),
    model: z.string().trim().min(1).max(200),
    origin: providerOriginSchema
  }).strict(),
  writerImage: z.object({
    reference: imageReferenceSchema,
    digest: sha256DigestSchema,
    reviewEvidence: z.string().trim().min(3).max(2_000)
  }).strict(),
  credential: z.object({
    secretReference: secretReferenceSchema,
    ttlSeconds: z.number().int().min(60).max(86_400),
    rotationRunbook: z.string().trim().min(3).max(2_000),
    revokeRunbook: z.string().trim().min(3).max(2_000)
  }).strict(),
  scope: candidateWorkspaceScopeSchema,
  budget: z.object({
    maxChangedFiles: z.number().int().min(1).max(50_000),
    maxChangedBytes: z.number().int().min(1).max(512 * 1024 * 1024),
    maxRuntimeSeconds: z.number().int().min(1).max(7_200),
    maxCostCents: z.number().int().min(1).max(10_000_000)
  }).strict(),
  sourceApply: z.literal("human_approval_required")
}).strict();

export interface ApprovedLiveWriterConfig extends Omit<z.output<typeof approvedLiveWriterManifestSchema>, "scope"> {
  scope: CandidateWorkspaceScope;
}

export class LiveWriterConfigError extends Error {}

export function parseApprovedLiveWriterManifest(value: unknown): ApprovedLiveWriterConfig {
  const parsed = approvedLiveWriterManifestSchema.safeParse(value);
  if (!parsed.success) throw new LiveWriterConfigError("live writer approval manifest 형식이 올바르지 않습니다.");
  return { ...parsed.data, scope: normalizeCandidateWorkspaceScope(parsed.data.scope) };
}

export function loadApprovedLiveWriterConfig(
  environment: NodeJS.ProcessEnv = process.env,
  readManifest: (path: string, encoding: "utf8") => string = readFileSync
): ApprovedLiveWriterConfig | undefined {
  const path = environment[LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV]?.trim();
  if (!path) return undefined;
  if (!isAbsolute(path)) throw new LiveWriterConfigError(`${LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV}은 절대 경로여야 합니다.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readManifest(path, "utf8"));
  } catch {
    throw new LiveWriterConfigError("live writer approval manifest를 읽거나 JSON으로 해석하지 못했습니다.");
  }
  return parseApprovedLiveWriterManifest(parsed);
}
