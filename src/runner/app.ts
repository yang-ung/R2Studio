import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { runnerHealthSchema, type IsolatedRunnerOperation, type RunnerCandidateReceiptRequest, type RunnerCandidateWriterRequest, type RunnerCommandVerifierRequest, type RunnerVerificationBatchRequest, type RunnerWorkspaceFileVerifierRequest } from "../shared/runner-contract.js";
import { VERIFIER_REGISTRY_DIGEST } from "../shared/verifier-registry.js";
import { CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE } from "./control-plane-verifier-profile.js";
import { RunnerRequestError, runnerJobRequestSchema } from "./contracts.js";
import type { CommandVerifierExecutor } from "./verifier-executor.js";
import type { VerificationBatchExecutor } from "./verification-batch-executor.js";
import type { WorkspaceFileVerifierExecutor } from "./workspace-file-executor.js";
import type { CandidateReceiptExecutor } from "./candidate-receipt.js";
import type { CandidateWriterExecutor } from "./candidate-writer-executor.js";

export interface RunnerAppOptions {
  token: string;
  executor: CommandVerifierExecutor;
  workspaceFileVerifierExecutor?: WorkspaceFileVerifierExecutor;
  verificationBatchExecutor?: VerificationBatchExecutor;
  candidateReceiptExecutor?: CandidateReceiptExecutor;
  candidateWriterExecutor?: CandidateWriterExecutor;
  enableLegacyVerifierOperations?: boolean;
  readinessProbe?: () => Promise<boolean>;
  stagePublisher?: () => Promise<unknown>;
  maxConcurrentJobs: number;
  maxTimeoutMs: number;
}

export function createRunnerApp(options: RunnerAppOptions): express.Express {
  if (Buffer.byteLength(options.token, "utf8") < 32) throw new Error("runner token은 최소 32 byte여야 합니다.");
  const app = express();
  const legacyVerifierOperationsEnabled = options.enableLegacyVerifierOperations ?? true;
  let activeJobs = 0;
  const executeWithinCapacity = async <T>(limit: number, action: () => Promise<T>): Promise<T> => {
    if (activeJobs >= limit) throw new RunnerRequestError(429, "runner가 허용된 동시 job 수에 도달했습니다.");
    activeJobs += 1;
    try {
      return await action();
    } finally {
      activeJobs -= 1;
    }
  };
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb", strict: true }));

  app.get("/v1/health", async (request, response) => {
    if (!hasValidBearerToken(request, options.token)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    const ready = await probeReadiness(options.readinessProbe);
    const capabilities: IsolatedRunnerOperation[] = [];
    if (ready && legacyVerifierOperationsEnabled) {
      capabilities.push("command_verifier");
      if (options.workspaceFileVerifierExecutor) capabilities.push("workspace_file_verifier");
    }
    if (ready && options.verificationBatchExecutor) capabilities.push("verification_batch");
    if (ready && options.candidateReceiptExecutor) capabilities.push("candidate_receipt");
    if (ready && options.candidateWriterExecutor && await probeCandidateWriter(options.candidateWriterExecutor)) capabilities.push("candidate_writer");
    response.json(runnerHealthSchema.parse({
      version: 1,
      ready,
      capabilities,
      verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
      controlProfile: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE,
      limits: { maxConcurrentJobs: options.maxConcurrentJobs, maxTimeoutMs: options.maxTimeoutMs }
    }));
  });
  app.post("/v1/stage/rebuild", async (request, response, next) => {
    if (!hasValidBearerToken(request, options.token)) return response.status(401).json({ error: "unauthorized" });
    if (!options.stagePublisher) return response.status(409).json({ error: "stage_rebuild_unavailable" });
    try {
      const result = await executeWithinCapacity<unknown>(1, options.stagePublisher);
      response.status(200).json({ result });
    } catch (error: unknown) { next(error); }
  });

  app.post("/v1/jobs", async (request, response, next) => {
    if (!hasValidBearerToken(request, options.token)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const parsed = runnerJobRequestSchema.safeParse(request.body);
      if (!parsed.success) throw new RunnerRequestError(400, "runner job 요청 형식이 올바르지 않습니다.");
      const result = await executeWithinCapacity<unknown>(options.maxConcurrentJobs, () => {
        if (parsed.data.operation === "command_verifier") {
          if (!legacyVerifierOperationsEnabled) throw new RunnerRequestError(409, "runner가 legacy command verifier capability를 제공하지 않습니다.");
          return options.executor.execute(parsed.data.payload as RunnerCommandVerifierRequest);
        }
        if (parsed.data.operation === "workspace_file_verifier") {
          if (!legacyVerifierOperationsEnabled) throw new RunnerRequestError(409, "runner가 legacy workspace file verifier capability를 제공하지 않습니다.");
          if (!options.workspaceFileVerifierExecutor) throw new RunnerRequestError(409, "runner가 workspace file verifier capability를 제공하지 않습니다.");
          return options.workspaceFileVerifierExecutor.execute(parsed.data.payload as RunnerWorkspaceFileVerifierRequest);
        }
        if (parsed.data.operation === "verification_batch") {
          if (!options.verificationBatchExecutor) throw new RunnerRequestError(409, "runner가 verification batch capability를 제공하지 않습니다.");
          return options.verificationBatchExecutor.execute(parsed.data.payload as RunnerVerificationBatchRequest);
        }
        if (parsed.data.operation === "candidate_receipt") {
          if (!options.candidateReceiptExecutor) throw new RunnerRequestError(409, "runner가 candidate receipt capability를 제공하지 않습니다.");
          return options.candidateReceiptExecutor.resolve(parsed.data.payload as RunnerCandidateReceiptRequest);
        }
        if (parsed.data.operation === "candidate_writer") {
          if (!options.candidateWriterExecutor) throw new RunnerRequestError(409, "runner가 candidate writer capability를 제공하지 않습니다.");
          return options.candidateWriterExecutor.create(parsed.data.payload as RunnerCandidateWriterRequest);
        }
        throw new RunnerRequestError(409, "runner가 codex capability를 제공하지 않습니다.");
      });
      response.status(200).json({ result });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    // Runner client에는 내부 경로를 노출하지 않되, supervisor log에는 거절 사유를 남겨
    // 운영자가 verifier 계약/스테이징 오류를 재현할 수 있게 한다.
    if (error instanceof Error) console.error(`runner request rejected: ${error.message}`);
    if (error instanceof RunnerRequestError) {
      response.status(error.status).json({ error: "invalid_runner_job" });
      return;
    }
    const status = isHttpBodyError(error) ? error.status : 400;
    response.status(status).json({ error: status === 413 ? "payload_too_large" : "invalid_request" });
  });
  return app;
}

async function probeCandidateWriter(executor: CandidateWriterExecutor): Promise<boolean> {
  try {
    await executor.assertAvailable();
    return true;
  } catch {
    return false;
  }
}

async function probeReadiness(readinessProbe: RunnerAppOptions["readinessProbe"]): Promise<boolean> {
  if (!readinessProbe) return true;
  try {
    return await readinessProbe();
  } catch {
    return false;
  }
}

function hasValidBearerToken(request: Request, expectedToken: string): boolean {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || authorization.includes(",")) return false;
  const match = /^Bearer ([^\s]+)$/u.exec(authorization);
  if (!match?.[1]) return false;
  const supplied = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function isHttpBodyError(error: unknown): error is { status: 400 | 413 } {
  return typeof error === "object" && error !== null && "status" in error && ((error as { status?: unknown }).status === 400 || (error as { status?: unknown }).status === 413);
}
