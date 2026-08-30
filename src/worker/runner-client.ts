import { z } from "zod";
import type { WorkspaceReference } from "./workspace-policy.js";
import { redactText } from "../shared/redaction.js";

export const RUNNER_URL_ENV = "R2STUDIO_RUNNER_URL";
export const RUNNER_TOKEN_ENV = "R2STUDIO_RUNNER_TOKEN";

export type IsolatedRunnerOperation = "codex" | "command_verifier";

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
  workspace: WorkspaceReference;
  prompt: string;
}

export interface RunnerCommandVerifierRequest {
  verifierKey: string;
  verifierDefinitionDigest: string;
  timeoutMs: number;
  workspace: WorkspaceReference;
}

export type RunnerCommandVerifierOutcome = "pass" | "fail" | "timeout" | "error";

export interface RunnerClient {
  assertAvailable(operation: IsolatedRunnerOperation): void;
  runCodex(input: RunnerCodexRequest): Promise<unknown>;
  runCommandVerifier(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult>;
}

export class RunnerUnavailableError extends Error {
  public readonly code = "RUNNER_UNAVAILABLE";

  public constructor(
    public readonly operation: IsolatedRunnerOperation,
    reason: string
  ) {
    super(`격리 runner를 사용할 수 없어 ${operation} 실행을 시작하지 않습니다: ${reason}`);
    this.name = "RunnerUnavailableError";
  }
}

const commandVerifierResultBaseSchema = z.object({
  durationMs: z.number().int().nonnegative().max(10 * 60 * 1_000),
  stdoutSha256: z.string().regex(/^[a-f0-9]{64}$/),
  stderrSha256: z.string().regex(/^[a-f0-9]{64}$/),
  outputExcerpt: z.string().max(4_096)
}).strict();

const commandVerifierResultSchema = z.discriminatedUnion("outcome", [
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("pass"), exitCode: z.literal(0) }),
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("fail"), exitCode: z.number().int().refine((code) => code !== 0, "fail 결과의 exitCode는 0이 아니어야 합니다.") }),
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("timeout"), exitCode: z.null() }),
  commandVerifierResultBaseSchema.extend({ outcome: z.literal("error"), exitCode: z.null() })
]);

export type RunnerCommandVerifierResult = z.infer<typeof commandVerifierResultSchema>;

/**
 * HTTP adapter 밖의 test double이나 future transport도 동일한 evidence 불변식을
 * 우회하지 못하도록 verifier 결과를 소비 직전에 다시 검증한다.
 */
export function parseRunnerCommandVerifierResult(value: unknown): RunnerCommandVerifierResult {
  return commandVerifierResultSchema.parse(value);
}

const responseEnvelopeSchema = z.object({ result: z.unknown() }).strict();

/**
 * Worker가 runner endpoint를 설정하지 않은 환경에서 직접 process 실행으로
 * 우회하지 않도록, 실행 시작 전에 일관된 fail-closed 오류를 제공한다.
 */
export class UnavailableRunnerClient implements RunnerClient {
  public constructor(private readonly reason: string) {}

  public assertAvailable(operation: IsolatedRunnerOperation): void {
    throw new RunnerUnavailableError(operation, this.reason);
  }

  public async runCodex(_input: RunnerCodexRequest): Promise<unknown> {
    throw new RunnerUnavailableError("codex", this.reason);
  }

  public async runCommandVerifier(_input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    throw new RunnerUnavailableError("command_verifier", this.reason);
  }
}

export type RunnerFetch = typeof fetch;

/**
 * 신뢰된 runner supervisor의 단일 job API adapter다. 이 client는 host path,
 * DB credential, API token을 전달하지 않고 logical workspace reference만 보낸다.
 */
export class HttpRunnerClient implements RunnerClient {
  private readonly jobsEndpoint: URL;

  public constructor(
    endpoint: string,
    private readonly token: string,
    private readonly fetchImplementation: RunnerFetch = fetch
  ) {
    this.jobsEndpoint = runnerJobsEndpoint(endpoint);
    if (!token.trim()) {
      throw new Error(`${RUNNER_TOKEN_ENV}은 비어 있을 수 없습니다.`);
    }
  }

  public assertAvailable(_operation: IsolatedRunnerOperation): void {
    // endpoint와 token은 constructor에서 검증했다. live health는 실제 job 요청의
    // 결과로 판정해 stale probe가 실행 허용 근거가 되지 않게 한다.
  }

  public async runCodex(input: RunnerCodexRequest): Promise<unknown> {
    return this.post("codex", input, Math.max(input.agent.maxRuntimeSeconds * 1_000 + 10_000, 10_000));
  }

  public async runCommandVerifier(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    const result = await this.post("command_verifier", input, Math.max(input.timeoutMs + 10_000, 10_000));
    try {
      return parseRunnerCommandVerifierResult(result);
    } catch (error: unknown) {
      throw new RunnerUnavailableError("command_verifier", redactText(`runner command verifier 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  private async post(operation: IsolatedRunnerOperation, payload: unknown, timeoutMs: number): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImplementation(this.jobsEndpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({ version: 1, operation, payload }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error: unknown) {
      throw new RunnerUnavailableError(operation, redactText(`runner 요청 실패: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (!response.ok) {
      throw new RunnerUnavailableError(operation, `runner HTTP ${response.status}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error: unknown) {
      throw new RunnerUnavailableError(operation, redactText(`runner JSON 응답 해석 실패: ${error instanceof Error ? error.message : String(error)}`));
    }
    try {
      return responseEnvelopeSchema.parse(body).result;
    } catch (error: unknown) {
      throw new RunnerUnavailableError(operation, redactText(`runner 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
}

export function createRunnerClientFromEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  fetchImplementation: RunnerFetch = fetch
): RunnerClient {
  const endpoint = environment[RUNNER_URL_ENV]?.trim();
  const token = environment[RUNNER_TOKEN_ENV]?.trim();
  if (!endpoint) return new UnavailableRunnerClient(`${RUNNER_URL_ENV}이 설정되지 않았습니다.`);
  if (!token) return new UnavailableRunnerClient(`${RUNNER_TOKEN_ENV}이 설정되지 않았습니다.`);
  try {
    return new HttpRunnerClient(endpoint, token, fetchImplementation);
  } catch (error: unknown) {
    return new UnavailableRunnerClient(redactText(error instanceof Error ? error.message : String(error)));
  }
}

function runnerJobsEndpoint(endpoint: string): URL {
  let base: URL;
  try {
    base = new URL(endpoint);
  } catch {
    throw new Error(`${RUNNER_URL_ENV}은 절대 HTTP(S) URL이어야 합니다.`);
  }
  if ((base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password || base.search || base.hash) {
    throw new Error(`${RUNNER_URL_ENV}은 credential, query, fragment 없는 HTTP(S) base URL이어야 합니다.`);
  }
  base.pathname = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  return new URL("v1/jobs", base);
}
