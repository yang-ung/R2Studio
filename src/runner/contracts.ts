import { z } from "zod";
import { relativeArtifactPathSchema } from "../shared/verifier-artifact.js";
import { runnerCandidateReceiptRequestSchema, runnerCandidateWriterRequestSchema, runnerVerificationBatchRequestSchema } from "../shared/runner-contract.js";

const commandVerifierKeys = ["npm.typecheck.v1", "npm.test.v1", "npm.build.v1"] as const;

const workspaceReferenceSchema = z.object({
  rootKey: z.string().min(1).max(64),
  relativePath: z.string().min(1).max(500)
}).strict();

export const commandVerifierPayloadSchema = z.object({
  verifierKey: z.enum(commandVerifierKeys),
  verifierDefinitionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  timeoutMs: z.number().int().positive().max(10 * 60 * 1_000),
  workspaceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: workspaceReferenceSchema
}).strict();

export const workspaceFileVerifierPayloadSchema = z.object({
  verifierKey: z.literal("workspace.file.v1"),
  verifierDefinitionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  artifactPath: relativeArtifactPathSchema,
  workspaceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: workspaceReferenceSchema
}).strict();

const codexPayloadSchema = z.object({
  agent: z.object({
    id: z.string().min(1).max(120),
    slug: z.string().min(1).max(120),
    name: z.string().min(1).max(240),
    role: z.string().min(1).max(120),
    model: z.string().min(1).max(120).nullable(),
    allowedTools: z.array(z.string().min(1).max(80)).max(8),
    maxRuntimeSeconds: z.number().int().positive().max(7_200)
  }).strict(),
  workspace: workspaceReferenceSchema,
  prompt: z.string().min(1).max(24_000)
}).strict();

export const runnerJobRequestSchema = z.discriminatedUnion("operation", [
  z.object({ version: z.literal(1), operation: z.literal("command_verifier"), payload: commandVerifierPayloadSchema }).strict(),
  z.object({ version: z.literal(1), operation: z.literal("workspace_file_verifier"), payload: workspaceFileVerifierPayloadSchema }).strict(),
  z.object({ version: z.literal(1), operation: z.literal("verification_batch"), payload: runnerVerificationBatchRequestSchema }).strict(),
  z.object({ version: z.literal(1), operation: z.literal("candidate_receipt"), payload: runnerCandidateReceiptRequestSchema }).strict(),
  z.object({ version: z.literal(1), operation: z.literal("candidate_writer"), payload: runnerCandidateWriterRequestSchema }).strict(),
  z.object({ version: z.literal(1), operation: z.literal("codex"), payload: codexPayloadSchema }).strict()
]);

export type RunnerJobRequest = z.infer<typeof runnerJobRequestSchema>;

export class RunnerRequestError extends Error {
  public constructor(
    public readonly status: 400 | 409 | 422 | 429 | 503,
    message: string
  ) {
    super(message);
    this.name = "RunnerRequestError";
  }
}
