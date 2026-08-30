import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createRunnerApp } from "./app.js";
import { FixedCommandVerifierExecutor } from "./verifier-executor.js";
import { FixedVerificationBatchExecutor } from "./verification-batch-executor.js";
import { FixedWorkspaceFileVerifierExecutor } from "./workspace-file-executor.js";
import { assertStageFreshnessServerReady, UnixSocketStageFreshnessValidator } from "./stage-freshness.js";
import { parseWorkspaceRoots } from "../worker/workspace-policy.js";
import { redactText } from "../shared/redaction.js";
import { MAX_COMMAND_VERIFIER_TIMEOUT_MS } from "../shared/verifier-registry.js";

const RUNNER_PORT_ENV = "R2STUDIO_RUNNER_PORT";
const RUNNER_WORKSPACE_ROOTS_ENV = "R2STUDIO_RUNNER_WORKSPACE_ROOTS_JSON";
const RUNNER_JOB_ROOT_ENV = "R2STUDIO_RUNNER_JOB_ROOT";
const RUNNER_TOKEN_ENV = "R2STUDIO_RUNNER_TOKEN";
const RUNNER_TOKEN_FILE_ENV = "R2STUDIO_RUNNER_TOKEN_FILE";
const RUNNER_MAX_CONCURRENT_JOBS_ENV = "R2STUDIO_RUNNER_MAX_CONCURRENT_JOBS";
const RUNNER_MAX_TIMEOUT_MS_ENV = "R2STUDIO_RUNNER_MAX_TIMEOUT_MS";
const RUNNER_DEPENDENCY_LOCK_DIGEST_FILE = ".runner-package-lock.sha256";
const RUNNER_STAGE_FRESHNESS_SOCKET_ENV = "R2STUDIO_RUNNER_STAGE_FRESHNESS_SOCKET";
const RUNNER_STAGE_ROOT_ENV = "R2STUDIO_RUNNER_STAGE_ROOT";

async function main(): Promise<void> {
  const token = loadToken(process.env);
  if (Buffer.byteLength(token, "utf8") < 32) throw new Error(`${RUNNER_TOKEN_ENV}은 최소 32 byte의 무작위 값이어야 합니다.`);
  const rootsSerialized = process.env[RUNNER_WORKSPACE_ROOTS_ENV]?.trim();
  if (!rootsSerialized) throw new Error(`${RUNNER_WORKSPACE_ROOTS_ENV}이 필요합니다.`);
  const workspaceRoots = parseWorkspaceRoots(rootsSerialized);
  const jobRoot = process.env[RUNNER_JOB_ROOT_ENV]?.trim();
  if (!jobRoot || !isAbsolute(jobRoot)) throw new Error(`${RUNNER_JOB_ROOT_ENV}은 절대 경로여야 합니다.`);
  const maxConcurrentJobs = parseBoundedInteger(process.env[RUNNER_MAX_CONCURRENT_JOBS_ENV], 1, RUNNER_MAX_CONCURRENT_JOBS_ENV, 1, 16);
  const maxTimeoutMs = parseBoundedInteger(process.env[RUNNER_MAX_TIMEOUT_MS_ENV], MAX_COMMAND_VERIFIER_TIMEOUT_MS, RUNNER_MAX_TIMEOUT_MS_ENV, MAX_COMMAND_VERIFIER_TIMEOUT_MS, 10 * 60 * 1_000);
  const port = parseBoundedInteger(process.env[RUNNER_PORT_ENV], 3_002, RUNNER_PORT_ENV, 1, 65_535);
  const dependencyLockDigest = loadDependencyLockDigest();
  const stageFreshnessSocket = process.env[RUNNER_STAGE_FRESHNESS_SOCKET_ENV]?.trim();
  if (!stageFreshnessSocket || !isAbsolute(stageFreshnessSocket)) throw new Error(`${RUNNER_STAGE_FRESHNESS_SOCKET_ENV}은 절대 경로여야 합니다.`);
  const stageRoot = process.env[RUNNER_STAGE_ROOT_ENV]?.trim();
  if (!stageRoot || !isAbsolute(stageRoot)) throw new Error(`${RUNNER_STAGE_ROOT_ENV}은 절대 경로여야 합니다.`);
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots, jobRoot, maxConcurrentJobs, maxTimeoutMs, dependencyLockDigest });
  const workspaceFileVerifierExecutor = new FixedWorkspaceFileVerifierExecutor({ workspaceRoots });
  const stageFreshnessValidator = new UnixSocketStageFreshnessValidator({ socketPath: stageFreshnessSocket });
  const verificationBatchExecutor = new FixedVerificationBatchExecutor({ stageRoot, commandVerifierExecutor: executor, workspaceFileVerifierExecutor, stageFreshnessValidator });
  const app = createRunnerApp({
    token,
    executor,
    workspaceFileVerifierExecutor,
    verificationBatchExecutor,
    enableLegacyVerifierOperations: false,
    readinessProbe: async () => {
      await assertStageFreshnessServerReady(stageFreshnessSocket);
      return true;
    },
    maxConcurrentJobs,
    maxTimeoutMs
  });
  const server = app.listen(port, "0.0.0.0", () => {
    console.info(`trusted verifier runner가 ${port} 포트에서 준비되었습니다.`);
  });
  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}

function loadDependencyLockDigest(): string {
  try {
    const digest = readFileSync(`${process.cwd()}/${RUNNER_DEPENDENCY_LOCK_DIGEST_FILE}`, "utf8").trim();
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("invalid");
    return digest;
  } catch {
    throw new Error("runner image dependency lock digest를 읽을 수 없습니다.");
  }
}

function loadToken(environment: NodeJS.ProcessEnv): string {
  const inlineToken = environment[RUNNER_TOKEN_ENV]?.trim();
  const tokenFile = environment[RUNNER_TOKEN_FILE_ENV]?.trim();
  if (inlineToken && tokenFile) throw new Error(`${RUNNER_TOKEN_ENV}과 ${RUNNER_TOKEN_FILE_ENV}은 함께 설정할 수 없습니다.`);
  if (tokenFile) {
    try {
      const token = readFileSync(tokenFile, "utf8").trim();
      if (!token) throw new Error("empty");
      return token;
    } catch {
      throw new Error(`${RUNNER_TOKEN_FILE_ENV}을 읽을 수 없습니다.`);
    }
  }
  if (!inlineToken) throw new Error(`${RUNNER_TOKEN_ENV} 또는 ${RUNNER_TOKEN_FILE_ENV}이 필요합니다.`);
  return inlineToken;
}

function parseBoundedInteger(raw: string | undefined, fallback: number, name: string, minimum: number, maximum: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error(`${name}은 ${minimum} 이상 ${maximum} 이하의 정수여야 합니다.`);
  return parsed;
}

main().catch((error: unknown) => {
  console.error("runner 시작 실패", redactText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
