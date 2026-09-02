import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  parseRunnerCommandVerifierResult,
  runnerCandidateReceiptSchema,
  parseRunnerVerificationBatchResult,
  parseRunnerWorkspaceFileVerifierResult,
  runnerHealthSchema,
  type IsolatedRunnerOperation,
  type RunnerCodexRequest,
  type RunnerCandidateReceipt,
  type RunnerCandidateReceiptRequest,
  type RunnerCandidateWriterRequest,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult,
  type RunnerControlProfile,
  type RunnerVerificationBatchRequest,
  type RunnerVerificationBatchResult,
  type RunnerWorkspaceFileVerifierRequest,
  type RunnerWorkspaceFileVerifierResult,
  type RunnerHealth
} from "../shared/runner-contract.js";
import { redactText } from "../shared/redaction.js";
import { MAX_COMMAND_VERIFIER_TIMEOUT_MS, VERIFIER_REGISTRY_DIGEST } from "../shared/verifier-registry.js";

export {
  parseRunnerCommandVerifierResult,
  parseRunnerVerificationBatchResult,
  parseRunnerWorkspaceFileVerifierResult,
  type IsolatedRunnerOperation,
  type RunnerCodexRequest,
  type RunnerCandidateReceipt,
  type RunnerCandidateReceiptRequest,
  type RunnerCandidateWriterRequest,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult,
  type RunnerVerificationBatchRequest,
  type RunnerVerificationBatchResult,
  type RunnerWorkspaceFileVerifierRequest,
  type RunnerWorkspaceFileVerifierResult,
  type RunnerHealth
} from "../shared/runner-contract.js";

export const RUNNER_URL_ENV = "R2STUDIO_RUNNER_URL";
export const RUNNER_TOKEN_ENV = "R2STUDIO_RUNNER_TOKEN";
export const RUNNER_TOKEN_FILE_ENV = "R2STUDIO_RUNNER_TOKEN_FILE";
export const RUNNER_STARTUP_WAIT_MS_ENV = "R2STUDIO_RUNNER_STARTUP_WAIT_MS";
export const RUNNER_REQUIRED_PROFILE_ID_ENV = "R2STUDIO_RUNNER_REQUIRED_PROFILE_ID";
export const RUNNER_REQUIRED_PROFILE_DIGEST_ENV = "R2STUDIO_RUNNER_REQUIRED_PROFILE_DIGEST";
export const RUNNER_REQUIRED_PROFILE_SUITE_DIGEST_ENV = "R2STUDIO_RUNNER_REQUIRED_PROFILE_SUITE_DIGEST";
export const RUNNER_REQUIRED_PROFILE_TRUST_LEVEL_ENV = "R2STUDIO_RUNNER_REQUIRED_PROFILE_TRUST_LEVEL";

const RUNNER_TOKEN_MIN_BYTES = 32;
// Docker job timeout 뒤 stop/kill/log/cleanup과 HTTP response 전달이 남는다. client가
// verifier의 정상 timeout을 transport 오류로 오인하지 않도록 command마다 여유를 둔다.
export const RUNNER_COMMAND_VERIFIER_TRANSPORT_GRACE_MS = 45_000;
const RUNNER_VERIFICATION_BATCH_STARTUP_GRACE_MS = 30_000;

export interface RunnerClient {
  assertAvailable(operation: IsolatedRunnerOperation): void;
  preflightReadiness(): Promise<void>;
  preflight(operation: IsolatedRunnerOperation): Promise<void>;
  runCodex(input: RunnerCodexRequest): Promise<unknown>;
  createCandidate?(input: RunnerCandidateWriterRequest): Promise<RunnerCandidateReceipt>;
  resolveCandidateReceipt?(input: RunnerCandidateReceiptRequest): Promise<RunnerCandidateReceipt>;
  runCommandVerifier(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult>;
  runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult>;
  runVerificationBatch(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult>;
  republishStage?(): Promise<void>;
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

  public async preflight(operation: IsolatedRunnerOperation): Promise<void> {
    this.assertAvailable(operation);
  }

  public async preflightReadiness(): Promise<void> {
    this.assertAvailable("command_verifier");
  }

  public async runCodex(_input: RunnerCodexRequest): Promise<unknown> {
    throw new RunnerUnavailableError("codex", this.reason);
  }

  public async createCandidate(_input: RunnerCandidateWriterRequest): Promise<RunnerCandidateReceipt> {
    throw new RunnerUnavailableError("candidate_writer", this.reason);
  }

  public async resolveCandidateReceipt(_input: RunnerCandidateReceiptRequest): Promise<RunnerCandidateReceipt> {
    throw new RunnerUnavailableError("candidate_receipt", this.reason);
  }

  public async runCommandVerifier(_input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    throw new RunnerUnavailableError("command_verifier", this.reason);
  }

  public async runWorkspaceFileVerifier(_input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
    throw new RunnerUnavailableError("workspace_file_verifier", this.reason);
  }

  public async runVerificationBatch(_input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
    throw new RunnerUnavailableError("verification_batch", this.reason);
  }
  public async republishStage(): Promise<void> { throw new RunnerUnavailableError("verification_batch", this.reason); }
}

export type RunnerFetch = typeof fetch;

/**
 * 신뢰된 runner supervisor의 job/health API adapter다. stager socket readiness는 짧은
 * 시간에도 바뀔 수 있으므로 Issue별 preflight는 live health를 다시 확인한다.
 */
export class HttpRunnerClient implements RunnerClient {
  private readonly jobsEndpoint: URL;
  private readonly healthEndpoint: URL;
  private readonly stageRebuildEndpoint: URL;
  private healthInFlight: Promise<RunnerHealth> | undefined;

  public constructor(
    endpoint: string,
    private readonly token: string,
    private readonly fetchImplementation: RunnerFetch = fetch,
    private readonly requiredControlProfile: RunnerControlProfile | undefined = undefined
  ) {
    this.jobsEndpoint = runnerEndpoint(endpoint, "v1/jobs");
    this.healthEndpoint = runnerEndpoint(endpoint, "v1/health");
    this.stageRebuildEndpoint = runnerEndpoint(endpoint, "v1/stage/rebuild");
    if (Buffer.byteLength(token, "utf8") < RUNNER_TOKEN_MIN_BYTES) {
      throw new Error(`${RUNNER_TOKEN_ENV}은 최소 ${RUNNER_TOKEN_MIN_BYTES} byte의 무작위 값이어야 합니다.`);
    }
  }

  public assertAvailable(_operation: IsolatedRunnerOperation): void {
    // constructor가 URL과 token의 정적 계약을 검증한다. live capability는
    // checkout 전에 preflight에서 확인해 run/lease/cost 예약보다 앞선다.
  }

  public async preflight(operation: IsolatedRunnerOperation): Promise<void> {
    const health = await this.assertReady(operation);
    if (!health.capabilities.includes(operation)) throw new RunnerUnavailableError(operation, `runner가 ${operation} capability를 광고하지 않습니다.`);
    if ((operation === "command_verifier" || operation === "workspace_file_verifier" || operation === "verification_batch") && health.verifierRegistryDigest !== VERIFIER_REGISTRY_DIGEST) {
      throw new RunnerUnavailableError(operation, "runner verifier registry digest가 Worker registry와 일치하지 않습니다.");
    }
  }

  public async preflightReadiness(): Promise<void> {
    await this.assertReady("command_verifier");
  }

  public async runCodex(input: RunnerCodexRequest): Promise<unknown> {
    return this.post("codex", input, Math.max(input.agent.maxRuntimeSeconds * 1_000 + 10_000, 10_000));
  }

  public async createCandidate(input: RunnerCandidateWriterRequest): Promise<RunnerCandidateReceipt> {
    await this.preflight("candidate_writer");
    const result = await this.post("candidate_writer", input, 90_000);
    try {
      return runnerCandidateReceiptSchema.parse(result);
    } catch (error: unknown) {
      throw new RunnerUnavailableError("candidate_writer", redactText(`runner candidate writer 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  public async resolveCandidateReceipt(input: RunnerCandidateReceiptRequest): Promise<RunnerCandidateReceipt> {
    await this.preflight("candidate_receipt");
    const result = await this.post("candidate_receipt", input, 15_000);
    try {
      return runnerCandidateReceiptSchema.parse(result);
    } catch (error: unknown) {
      throw new RunnerUnavailableError("candidate_receipt", redactText(`runner candidate receipt 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  public async runCommandVerifier(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    const result = await this.post("command_verifier", input, Math.max(input.timeoutMs + RUNNER_COMMAND_VERIFIER_TRANSPORT_GRACE_MS, 10_000));
    try {
      return parseRunnerCommandVerifierResult(result);
    } catch (error: unknown) {
      throw new RunnerUnavailableError("command_verifier", redactText(`runner command verifier 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  public async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
    const result = await this.post("workspace_file_verifier", input, 30_000);
    try {
      return parseRunnerWorkspaceFileVerifierResult(result);
    } catch (error: unknown) {
      throw new RunnerUnavailableError("workspace_file_verifier", redactText(`runner workspace file verifier 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  public async runVerificationBatch(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
    // 모든 batch는 criterion 목록과 무관하게 control-plane baseline을 먼저 실행한다.
    // 따라서 criterion 수만으로 계산하면 artifact-only 또는 단일 typecheck batch의
    // 정상 baseline까지 Worker transport timeout이 먼저 끊을 수 있다.
    const result = await this.post(
      "verification_batch",
      input,
      verificationBatchTransportTimeoutMs(input.criteria.length)
    );
    try {
      const parsed = parseRunnerVerificationBatchResult(result);
      if (parsed.controlProfile !== null) this.assertExpectedControlProfile(parsed.controlProfile, "verification_batch");
      return parsed;
    } catch (error: unknown) {
      throw new RunnerUnavailableError("verification_batch", redactText(`runner verification batch 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  public async republishStage(): Promise<void> {
    await this.assertReady("verification_batch");
    let response: Response;
    try {
      response = await this.fetchImplementation(this.stageRebuildEndpoint, { method: "POST", headers: { authorization: `Bearer ${this.token}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(45_000) });
    } catch (error: unknown) {
      throw new RunnerUnavailableError("verification_batch", redactText(`runner stage 재발행 요청 실패: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (!response.ok) throw new RunnerUnavailableError("verification_batch", `runner stage 재발행 HTTP ${response.status}`);
    await response.json().catch(() => { throw new RunnerUnavailableError("verification_batch", "runner stage 재발행 응답이 JSON이 아닙니다."); });
  }

  private async getHealth(operation: IsolatedRunnerOperation): Promise<RunnerHealth> {
    if (this.healthInFlight) return this.healthInFlight;
    const request = this.fetchHealth(operation);
    this.healthInFlight = request;
    try {
      return await request;
    } finally {
      this.healthInFlight = undefined;
    }
  }

  private async assertReady(operation: IsolatedRunnerOperation): Promise<RunnerHealth> {
    this.assertAvailable(operation);
    const health = await this.getHealth(operation);
    if (!health.ready) throw new RunnerUnavailableError(operation, "runner health가 ready=false입니다.");
    this.assertExpectedControlProfile(health.controlProfile, operation);
    return health;
  }

  private assertExpectedControlProfile(actual: RunnerControlProfile, operation: IsolatedRunnerOperation): void {
    const required = this.requiredControlProfile;
    if (!required) return;
    if (actual.id !== required.id || actual.digest !== required.digest || actual.suiteDigest !== required.suiteDigest || actual.trustLevel !== required.trustLevel) {
      throw new RunnerUnavailableError(operation, "runner control-plane profile receipt가 운영 profile pin과 일치하지 않습니다.");
    }
  }

  private async fetchHealth(operation: IsolatedRunnerOperation): Promise<RunnerHealth> {
    let response: Response;
    try {
      response = await this.fetchImplementation(this.healthEndpoint, {
        method: "GET",
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000)
      });
    } catch (error: unknown) {
      throw new RunnerUnavailableError(operation, redactText(`runner health 요청 실패: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (!response.ok) throw new RunnerUnavailableError(operation, `runner health HTTP ${response.status}`);
    try {
      return runnerHealthSchema.parse(await response.json());
    } catch (error: unknown) {
      throw new RunnerUnavailableError(operation, redactText(`runner health 응답 계약 위반: ${error instanceof Error ? error.message : String(error)}`));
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

/** control-plane baseline 한 슬롯과 request criterion별 보수적 슬롯을 함께 예약한다. */
export function verificationBatchTransportTimeoutMs(criteriaCount: number): number {
  if (!Number.isInteger(criteriaCount) || criteriaCount < 1) throw new Error("verification batch criterion 수가 올바르지 않습니다.");
  const verifierSlotMs = MAX_COMMAND_VERIFIER_TIMEOUT_MS + RUNNER_COMMAND_VERIFIER_TRANSPORT_GRACE_MS;
  return Math.max((criteriaCount + 1) * verifierSlotMs + RUNNER_VERIFICATION_BATCH_STARTUP_GRACE_MS, 10_000);
}

export function createRunnerClientFromEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  fetchImplementation: RunnerFetch = fetch
): RunnerClient {
  const endpoint = environment[RUNNER_URL_ENV]?.trim();
  if (!endpoint) return new UnavailableRunnerClient(`${RUNNER_URL_ENV}이 설정되지 않았습니다.`);
  let token: string | undefined;
  try {
    token = runnerTokenFromEnvironment(environment);
  } catch (error: unknown) {
    return new UnavailableRunnerClient(redactText(error instanceof Error ? error.message : String(error)));
  }
  if (!token) return new UnavailableRunnerClient(`${RUNNER_TOKEN_ENV} 또는 ${RUNNER_TOKEN_FILE_ENV}이 설정되지 않았습니다.`);
  try {
    return new HttpRunnerClient(endpoint, token, fetchImplementation, requiredControlProfileFromEnvironment(environment));
  } catch (error: unknown) {
    return new UnavailableRunnerClient(redactText(error instanceof Error ? error.message : String(error)));
  }
}

function requiredControlProfileFromEnvironment(environment: Readonly<Record<string, string | undefined>>): RunnerControlProfile | undefined {
  const id = environment[RUNNER_REQUIRED_PROFILE_ID_ENV]?.trim();
  const digest = environment[RUNNER_REQUIRED_PROFILE_DIGEST_ENV]?.trim();
  const suiteDigest = environment[RUNNER_REQUIRED_PROFILE_SUITE_DIGEST_ENV]?.trim();
  const trustLevel = environment[RUNNER_REQUIRED_PROFILE_TRUST_LEVEL_ENV]?.trim();
  const supplied = [id, digest, suiteDigest, trustLevel].filter((value) => value !== undefined && value !== "");
  if (supplied.length === 0) return undefined;
  if (supplied.length !== 4) throw new Error("runner control-plane profile pin은 id, digest, suite digest, trust level을 모두 설정해야 합니다.");
  if (trustLevel !== "self_hosted_untrusted" && trustLevel !== "separated_local_image" && trustLevel !== "independent") {
    throw new Error(`${RUNNER_REQUIRED_PROFILE_TRUST_LEVEL_ENV} 값이 올바르지 않습니다.`);
  }
  if (!id || !digest || !suiteDigest) throw new Error("runner control-plane profile pin 값이 비어 있습니다.");
  if (!/^[a-z][a-z0-9._-]{0,119}$/u.test(id) || !/^[a-f0-9]{64}$/u.test(digest) || !/^[a-f0-9]{64}$/u.test(suiteDigest)) {
    throw new Error("runner control-plane profile pin 형식이 올바르지 않습니다.");
  }
  return { id, digest, suiteDigest, trustLevel };
}

export interface RunnerStartupWaitOptions {
  maxWaitMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  fetchImplementation?: RunnerFetch;
  sleep?: (milliseconds: number) => Promise<void>;
}

/**
 * Compose가 runner service를 막 기동한 경우에만 scheduler 시작을 잠시 늦춘다.
 * capability는 Issue별 preflight가 확인하므로 여기서는 authenticated ready만 본다.
 */
export async function waitForConfiguredRunnerReady(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  options: RunnerStartupWaitOptions = {}
): Promise<void> {
  const endpoint = environment[RUNNER_URL_ENV]?.trim();
  const inlineToken = environment[RUNNER_TOKEN_ENV]?.trim();
  const tokenFile = environment[RUNNER_TOKEN_FILE_ENV]?.trim();
  const hasCredential = Boolean(inlineToken || tokenFile);
  if (!endpoint && !hasCredential) return;
  if (!endpoint || !hasCredential) {
    throw new Error(`${RUNNER_URL_ENV}과 ${RUNNER_TOKEN_ENV} 또는 ${RUNNER_TOKEN_FILE_ENV}은 함께 설정해야 합니다.`);
  }
  const runner = createRunnerClientFromEnvironment(environment, options.fetchImplementation);
  if (!(runner instanceof HttpRunnerClient)) {
    throw new Error("configured runner 설정을 초기화할 수 없습니다.");
  }
  const maxWaitMs = boundedStartupWait(options.maxWaitMs ?? 30_000, "maxWaitMs");
  let delayMs = boundedStartupWait(options.initialDelayMs ?? 250, "initialDelayMs");
  const maxDelayMs = boundedStartupWait(options.maxDelayMs ?? 2_000, "maxDelayMs");
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds)));
  const deadline = Date.now() + maxWaitMs;
  let lastError: unknown;
  while (true) {
    try {
      await runner.preflightReadiness();
      return;
    } catch (error: unknown) {
      lastError = error;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const detail = redactText(lastError instanceof Error ? lastError.message : String(lastError));
      throw new Error(`configured runner가 ${maxWaitMs}ms 안에 ready 상태가 되지 않았습니다: ${detail}`);
    }
    await sleep(Math.min(delayMs, remainingMs));
    delayMs = Math.min(delayMs * 2, maxDelayMs);
  }
}

function runnerTokenFromEnvironment(environment: Readonly<Record<string, string | undefined>>): string | undefined {
  const inlineToken = environment[RUNNER_TOKEN_ENV]?.trim();
  const tokenFile = environment[RUNNER_TOKEN_FILE_ENV]?.trim();
  if (inlineToken && tokenFile) throw new Error(`${RUNNER_TOKEN_ENV}과 ${RUNNER_TOKEN_FILE_ENV}은 함께 설정할 수 없습니다.`);
  if (!tokenFile) return inlineToken;
  try {
    return readFileSync(tokenFile, "utf8").trim();
  } catch {
    throw new Error(`${RUNNER_TOKEN_FILE_ENV}을 읽을 수 없습니다.`);
  }
}

function boundedStartupWait(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 120_000) throw new Error(`${name}은 1 이상 120000 이하의 정수여야 합니다.`);
  return value;
}

function runnerEndpoint(endpoint: string, path: string): URL {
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
  return new URL(path, base);
}
