import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createRunnerApp } from "./app.js";
import { DockerCommandVerifierExecutor, dockerSandboxScope } from "./docker-job-executor.js";
import { FixedVerificationBatchExecutor } from "./verification-batch-executor.js";
import { FixedWorkspaceFileVerifierExecutor } from "./workspace-file-executor.js";
import { assertStageFreshnessServerReady, requestStageRepublish, UnixSocketStageFreshnessValidator } from "./stage-freshness.js";
import { CandidateWorkspaceManager } from "./candidate-workspace.js";
import { FixedCandidateReceiptExecutor } from "./candidate-receipt.js";
import { createHostCodexOauthCandidateWriterProvider } from "./host-codex-oauth-candidate-writer-provider.js";
import { FixedCandidateWriterExecutor } from "./candidate-writer-executor.js";
import { acquireRunnerSupervisorLease } from "./supervisor-lease.js";
import { parseWorkspaceRoots } from "../worker/workspace-policy.js";
import { redactText } from "../shared/redaction.js";
import { MAX_COMMAND_VERIFIER_TIMEOUT_MS } from "../shared/verifier-registry.js";

const RUNNER_PORT_ENV = "R2STUDIO_RUNNER_PORT";
const RUNNER_WORKSPACE_ROOTS_ENV = "R2STUDIO_RUNNER_WORKSPACE_ROOTS_JSON";
const RUNNER_TOKEN_ENV = "R2STUDIO_RUNNER_TOKEN";
const RUNNER_TOKEN_FILE_ENV = "R2STUDIO_RUNNER_TOKEN_FILE";
const RUNNER_MAX_CONCURRENT_JOBS_ENV = "R2STUDIO_RUNNER_MAX_CONCURRENT_JOBS";
const RUNNER_MAX_TIMEOUT_MS_ENV = "R2STUDIO_RUNNER_MAX_TIMEOUT_MS";
const RUNNER_DEPENDENCY_LOCK_DIGEST_FILE = ".runner-package-lock.sha256";
const RUNNER_STAGE_FRESHNESS_SOCKET_ENV = "R2STUDIO_RUNNER_STAGE_FRESHNESS_SOCKET";
const RUNNER_STAGE_ROOT_ENV = "R2STUDIO_RUNNER_STAGE_ROOT";
const RUNNER_DOCKER_SOCKET_ENV = "R2STUDIO_DOCKER_SOCKET_PATH";
const RUNNER_STAGE_VOLUME_ENV = "R2STUDIO_RUNNER_STAGE_VOLUME";
const RUNNER_CANDIDATE_VOLUME_ENV = "R2STUDIO_RUNNER_CANDIDATE_VOLUME";
const RUNNER_SUPERVISOR_ID_ENV = "R2STUDIO_RUNNER_SUPERVISOR_ID";
const RUNNER_JOB_IMAGE_ENV = "R2STUDIO_RUNNER_JOB_IMAGE";
const RUNNER_CANDIDATE_ROOT_ENV = "R2STUDIO_RUNNER_CANDIDATE_ROOT";
const RUNNER_SHUTDOWN_TIMEOUT_MS = 30_000;

async function main(): Promise<void> {
  const token = loadToken(process.env);
  if (Buffer.byteLength(token, "utf8") < 32) throw new Error(`${RUNNER_TOKEN_ENV}은 최소 32 byte의 무작위 값이어야 합니다.`);
  const rootsSerialized = process.env[RUNNER_WORKSPACE_ROOTS_ENV]?.trim();
  if (!rootsSerialized) throw new Error(`${RUNNER_WORKSPACE_ROOTS_ENV}이 필요합니다.`);
  const workspaceRoots = parseWorkspaceRoots(rootsSerialized);
  const maxConcurrentJobs = parseBoundedInteger(process.env[RUNNER_MAX_CONCURRENT_JOBS_ENV], 1, RUNNER_MAX_CONCURRENT_JOBS_ENV, 1, 16);
  const maxTimeoutMs = parseBoundedInteger(process.env[RUNNER_MAX_TIMEOUT_MS_ENV], MAX_COMMAND_VERIFIER_TIMEOUT_MS, RUNNER_MAX_TIMEOUT_MS_ENV, MAX_COMMAND_VERIFIER_TIMEOUT_MS, 10 * 60 * 1_000);
  const port = parseBoundedInteger(process.env[RUNNER_PORT_ENV], 3_002, RUNNER_PORT_ENV, 1, 65_535);
  const dependencyLockDigest = loadDependencyLockDigest();
  const stageFreshnessSocket = process.env[RUNNER_STAGE_FRESHNESS_SOCKET_ENV]?.trim();
  if (!stageFreshnessSocket || !isAbsolute(stageFreshnessSocket)) throw new Error(`${RUNNER_STAGE_FRESHNESS_SOCKET_ENV}은 절대 경로여야 합니다.`);
  const stageRoot = process.env[RUNNER_STAGE_ROOT_ENV]?.trim();
  if (!stageRoot || !isAbsolute(stageRoot)) throw new Error(`${RUNNER_STAGE_ROOT_ENV}은 절대 경로여야 합니다.`);
  const candidateRoot = process.env[RUNNER_CANDIDATE_ROOT_ENV]?.trim();
  if (!candidateRoot || !isAbsolute(candidateRoot)) throw new Error(`${RUNNER_CANDIDATE_ROOT_ENV}은 절대 경로여야 합니다.`);
  const dockerSocketPath = process.env[RUNNER_DOCKER_SOCKET_ENV]?.trim();
  if (!dockerSocketPath || !isAbsolute(dockerSocketPath)) throw new Error(`${RUNNER_DOCKER_SOCKET_ENV}은 절대 경로여야 합니다.`);
  const stageVolumeName = process.env[RUNNER_STAGE_VOLUME_ENV]?.trim();
  if (!stageVolumeName) throw new Error(`${RUNNER_STAGE_VOLUME_ENV}이 필요합니다.`);
  const candidateVolumeName = process.env[RUNNER_CANDIDATE_VOLUME_ENV]?.trim();
  if (!candidateVolumeName) throw new Error(`${RUNNER_CANDIDATE_VOLUME_ENV}이 필요합니다.`);
  const supervisorId = process.env[RUNNER_SUPERVISOR_ID_ENV]?.trim();
  if (!supervisorId) throw new Error(`${RUNNER_SUPERVISOR_ID_ENV}이 필요합니다.`);
  const jobImage = process.env[RUNNER_JOB_IMAGE_ENV]?.trim();
  if (!jobImage) throw new Error(`${RUNNER_JOB_IMAGE_ENV}이 필요합니다.`);
  const executor = new DockerCommandVerifierExecutor({
    workspaceRoots,
    dockerSocketPath,
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    jobImage,
    maxConcurrentJobs,
    maxTimeoutMs,
    dependencyLockDigest
  });
  const workspaceFileVerifierExecutor = new FixedWorkspaceFileVerifierExecutor({ workspaceRoots });
  const stageFreshnessValidator = new UnixSocketStageFreshnessValidator({ socketPath: stageFreshnessSocket });
  const candidateWorkspaceManager = new CandidateWorkspaceManager({ stageRoot, candidateRoot });
  await candidateWorkspaceManager.assertAvailable();
  const supervisorLease = await acquireRunnerSupervisorLease(
    candidateRoot,
    dockerSandboxScope(stageVolumeName, candidateVolumeName, supervisorId)
  );
  try {
    // 이전 process가 강제 종료된 뒤 남은 같은 deployment scope job만 새 request 전에
    // 제거한다. recovery 실패는 runner readiness를 열지 않는 startup failure다.
    await executor.recoverOrphans();
    const verificationBatchExecutor = new FixedVerificationBatchExecutor({
      stageRoot,
      stageVolumeName,
      candidateVolumeName,
      candidateWorkspaceManager,
      commandVerifierExecutor: executor,
      verifierImageDigestResolver: executor,
      workspaceFileVerifierExecutor,
      stageFreshnessValidator
    });
    const candidateReceiptExecutor = new FixedCandidateReceiptExecutor({
      stageRoot,
      candidateWorkspaceManager,
      stageFreshnessValidator
    });
    const candidateWriterProvider = createHostCodexOauthCandidateWriterProvider(process.env, candidateRoot);
    const candidateWriterExecutor = candidateWriterProvider
      ? new FixedCandidateWriterExecutor({
        candidateWorkspaceManager,
        candidateReceiptExecutor,
        provider: candidateWriterProvider,
        maxRuntimeSeconds: 7_200,
        stageRoot,
        stageFreshnessValidator
      })
      : undefined;
    const app = createRunnerApp({
      token,
      executor,
      workspaceFileVerifierExecutor,
      verificationBatchExecutor,
      candidateReceiptExecutor,
      ...(candidateWriterExecutor ? { candidateWriterExecutor } : {}),
      enableLegacyVerifierOperations: false,
      readinessProbe: async () => {
        await assertStageFreshnessServerReady(stageFreshnessSocket);
        await executor.assertAvailable();
        await candidateWorkspaceManager.assertAvailable();
        return true;
      },
      stagePublisher: () => requestStageRepublish(stageFreshnessSocket),
      maxConcurrentJobs,
      maxTimeoutMs
    });
    const server = app.listen(port, "0.0.0.0", () => {
      console.info(`trusted verifier runner가  포트에서 준비되었습니다.`);
    });
    server.once("error", (error: Error) => {
      void supervisorLease.release()
        .catch((releaseError: unknown) => console.error("runner startup lease cleanup 실패", redactText(releaseError instanceof Error ? releaseError.message : String(releaseError))))
        .finally(() => {
          console.error("runner listener startup 실패", redactText(error.message));
          process.exit(1);
        });
    });
    let closing = false;
    const close = (): void => {
      if (closing) return;
      closing = true;
      // listener를 먼저 닫아 새 job을 막고, 실행 중인 Docker create/wait 경로와 force-remove
      // cleanup이 끝날 때까지 기다린다. daemon 장애는 bounded non-zero exit로 남기고 다음
      // startup의 orphan recovery가 같은 deployment scope job만 다시 회수한다.
      const serverClosed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      const forcedExit = setTimeout(() => process.exit(1), RUNNER_SHUTDOWN_TIMEOUT_MS);
      forcedExit.unref();
      void (async () => {
        let failed = false;
        try {
          await executor.shutdown();
          await supervisorLease.release();
          server.closeAllConnections();
          await serverClosed;
        } catch (error: unknown) {
          failed = true;
          console.error("runner 종료 cleanup 실패", redactText(error instanceof Error ? error.message : String(error)));
        } finally {
          clearTimeout(forcedExit);
          process.exit(failed ? 1 : 0);
        }
      })();
    };
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
  } catch (error: unknown) {
    await supervisorLease.release().catch(() => undefined);
    throw error;
  }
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
