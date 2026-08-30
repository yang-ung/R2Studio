import { z } from "zod";
import { artifactManifestEntrySchema } from "./verifier-artifact.js";

export const isolatedRunnerOperations = ["codex", "command_verifier", "workspace_file_verifier"] as const;
export type IsolatedRunnerOperation = (typeof isolatedRunnerOperations)[number];

export interface RunnerWorkspaceReference {
  rootKey: string;
  relativePath: string;
}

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

const runnerCapabilitiesSchema = z.array(z.enum(isolatedRunnerOperations)).max(isolatedRunnerOperations.length).refine(
  (capabilities) => new Set(capabilities).size === capabilities.length,
  "runner capability는 중복될 수 없습니다."
);

export const runnerHealthSchema = z.object({
  version: z.literal(1),
  ready: z.boolean(),
  capabilities: runnerCapabilitiesSchema,
  verifierRegistryDigest: z.string().regex(/^[a-f0-9]{64}$/),
  limits: z.object({
    maxConcurrentJobs: z.number().int().positive().max(16),
    maxTimeoutMs: z.number().int().positive().max(10 * 60 * 1_000)
  }).strict()
}).strict();

export type RunnerHealth = z.infer<typeof runnerHealthSchema>;
