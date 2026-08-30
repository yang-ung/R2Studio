import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { runnerHealthSchema, type RunnerCommandVerifierRequest } from "../shared/runner-contract.js";
import { VERIFIER_REGISTRY_DIGEST } from "../shared/verifier-registry.js";
import { RunnerRequestError, runnerJobRequestSchema } from "./contracts.js";
import type { CommandVerifierExecutor } from "./verifier-executor.js";

export interface RunnerAppOptions {
  token: string;
  executor: CommandVerifierExecutor;
  maxConcurrentJobs: number;
  maxTimeoutMs: number;
}

export function createRunnerApp(options: RunnerAppOptions): express.Express {
  if (Buffer.byteLength(options.token, "utf8") < 32) throw new Error("runner token은 최소 32 byte여야 합니다.");
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb", strict: true }));

  app.get("/v1/health", (request, response) => {
    if (!hasValidBearerToken(request, options.token)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    response.json(runnerHealthSchema.parse({
      version: 1,
      ready: true,
      capabilities: ["command_verifier"],
      verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
      limits: { maxConcurrentJobs: options.maxConcurrentJobs, maxTimeoutMs: options.maxTimeoutMs }
    }));
  });

  app.post("/v1/jobs", async (request, response, next) => {
    if (!hasValidBearerToken(request, options.token)) {
      response.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const parsed = runnerJobRequestSchema.safeParse(request.body);
      if (!parsed.success) throw new RunnerRequestError(400, "runner job 요청 형식이 올바르지 않습니다.");
      if (parsed.data.operation !== "command_verifier") throw new RunnerRequestError(409, "runner가 codex capability를 제공하지 않습니다.");
      const result = await options.executor.execute(parsed.data.payload as RunnerCommandVerifierRequest);
      response.status(200).json({ result });
    } catch (error: unknown) {
      next(error);
    }
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (error instanceof RunnerRequestError) {
      response.status(error.status).json({ error: "invalid_runner_job" });
      return;
    }
    const status = isHttpBodyError(error) ? error.status : 400;
    response.status(status).json({ error: status === 413 ? "payload_too_large" : "invalid_request" });
  });
  return app;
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
