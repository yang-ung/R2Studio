import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { WorkspaceRoots } from "../worker/workspace-policy.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import {
  parseRunnerCommandVerifierResult,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult
} from "../shared/runner-contract.js";
import { MAX_COMMAND_VERIFIER_TIMEOUT_MS } from "../shared/verifier-registry.js";
import { redactText } from "../shared/redaction.js";
import { RunnerRequestError } from "./contracts.js";
import { CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT } from "./control-plane-verifier-profile.js";
import {
  assertDependencyLockDigest,
  fixedDefinitionFor,
  imageOwnedVerifierMode,
  resolveTrustedVerifierWorkspace,
  type CommandVerifierExecutionOptions,
  type CommandVerifierExecutor,
  type ResolvedVerifierWorkspace,
  type VerifierImageDigestResolver
} from "./verifier-executor.js";
import { resolveWorkspaceReference } from "../worker/workspace-policy.js";

const OUTPUT_EXCERPT_BYTES = 4_096;
const DOCKER_API_MIN_MINOR = 46;
const JOB_USER = "10002:10002";
const JOB_INPUT_PATH = "/input";
const JOB_WORKSPACE_PATH = "/tmp/workspace";
const JOB_EXECUTABLE_TMPFS_PATH = "/tmp/exec";
const JOB_HARNESS_PATH = "/app/src/runner/verifier-harness.ts";
const JOB_WATCHDOG_PATH = "/app/src/runner/verifier-watchdog.sh";
const JOB_NODE_PATH = "/usr/local/bin/node";
const JOB_TSX_LOADER_PATH = "/app/node_modules/tsx/dist/loader.mjs";
const JOB_WATCHDOG_START_GRACE_SECONDS = 5;
const JOB_WATCHDOG_KILL_GRACE_SECONDS = 5;
const JOB_TMPFS_PATH = "/tmp";
const JOB_MEMORY_BYTES = 1024 * 1024 * 1024;
const JOB_NANO_CPUS = 500_000_000;
const JOB_PIDS_LIMIT = 256;
const JOB_SHM_BYTES = 64 * 1024 * 1024;
const JOB_TMPFS_OPTIONS = "rw,noexec,nosuid,nodev,size=256m,mode=1777";
const JOB_EXECUTABLE_TMPFS_OPTIONS = "rw,exec,nosuid,nodev,size=64m,mode=1777";
const SANDBOX_SCOPE_LABEL = "com.r2studio.supervisor-scope";
const SANDBOX_SCOPE_VERSION_LABEL = "com.r2studio.supervisor-scope-version";
const SANDBOX_SCOPE_VERSION = "v3";
const JOB_ENVIRONMENT = Object.freeze([
  "HOME=/tmp/home",
  "TMPDIR=/tmp/exec",
  "NPM_CONFIG_CACHE=/tmp/npm-cache",
  "NPM_CONFIG_UPDATE_NOTIFIER=false",
  "NO_UPDATE_NOTIFIER=1",
  "CI=true",
  "FORCE_COLOR=0",
  "R2STUDIO_VERIFIER_INPUT_ROOT=/input",
  "R2STUDIO_VERIFIER_WORKSPACE_ROOT=/tmp/workspace",
  ...Object.entries(CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT).map(([name, value]) => `${name}=${value}`)
]);
const MAX_DOCKER_RESPONSE_BYTES = 256 * 1024;
const MAX_DOCKER_LOG_FRAME_BYTES = 1 * 1024 * 1024;
const DEFAULT_DOCKER_API_TIMEOUT_MS = 15_000;
const DOCKER_TERMINATION_API_TIMEOUT_MS = 5_000;
const DOCKER_WAIT_GRACE_MS = 5_000;

export interface DockerJobExecutorOptions {
  workspaceRoots: WorkspaceRoots;
  dockerSocketPath: string;
  stageVolumeName: string;
  candidateVolumeName: string;
  supervisorId: string;
  jobImage: string;
  maxConcurrentJobs: number;
  maxTimeoutMs: number;
  dependencyLockDigest?: string;
  sandbox?: DockerJobSandbox;
}

export interface DockerJobSpec {
  /** batch 시작 시 해석한 immutable Docker image ID (`sha256:<64 hex>`)다. */
  imageId: string;
  command: readonly string[];
  inputVolumeName: string;
  sandboxScope: string;
  workspaceSubpath: string;
  timeoutMs: number;
  jobId: string;
  verifierKey: string;
}

export interface DockerJobSandboxResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutSha256: string;
  stderrSha256: string;
  outputExcerpt: string;
}

export interface DockerJobSandbox {
  assertAvailable(imageReference: string, inputVolumeNames: readonly string[]): Promise<void>;
  /** mutable tag를 batch 시작 시 한 번만 Docker image ID로 해석한다. */
  resolveImageId(imageReference: string): Promise<string>;
  execute(spec: DockerJobSpec): Promise<DockerJobSandboxResult>;
  recoverOrphans?(): Promise<void>;
  shutdown?(): Promise<void>;
}

/**
 * Supervisor가 Docker API에 전달할 필드를 닫힌 집합으로 만든다. request payload가
 * command·env·mount·network를 지정할 수 없도록 이 함수 외에는 job config를 만들지 않는다.
 */
export function dockerContainerCreatePayload(spec: DockerJobSpec): Record<string, unknown> {
  const imageId = assertDockerImageId(spec.imageId);
  assertDockerInputMountSpec(spec.inputVolumeName, spec.workspaceSubpath);
  return {
    Image: imageId,
    // Image config의 ENTRYPOINT는 verifier 명령보다 먼저 실행된다. 명시적으로 비워
    // image-owned harness 외 실행 경로를 만들지 않는다.
    Entrypoint: [],
    Cmd: [...spec.command],
    WorkingDir: "/app",
    User: JOB_USER,
    Env: [...JOB_ENVIRONMENT],
    Tty: false,
    OpenStdin: false,
    Labels: {
      "com.r2studio.sandbox": "verifier-v1",
      [SANDBOX_SCOPE_LABEL]: spec.sandboxScope,
      [SANDBOX_SCOPE_VERSION_LABEL]: SANDBOX_SCOPE_VERSION,
      "com.r2studio.job-id": spec.jobId,
      "com.r2studio.verifier-key": spec.verifierKey
    },
    HostConfig: {
      AutoRemove: false,
      NetworkMode: "none",
      ReadonlyRootfs: true,
      Privileged: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      PidsLimit: JOB_PIDS_LIMIT,
      Memory: JOB_MEMORY_BYTES,
      MemorySwap: JOB_MEMORY_BYTES,
      NanoCpus: JOB_NANO_CPUS,
      ShmSize: JOB_SHM_BYTES,
      Init: true,
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": "1m", "max-file": "1" }
      },
      Tmpfs: {
        [JOB_TMPFS_PATH]: JOB_TMPFS_OPTIONS,
        [JOB_EXECUTABLE_TMPFS_PATH]: JOB_EXECUTABLE_TMPFS_OPTIONS
      },
      Mounts: [{
        Type: "volume",
        Source: spec.inputVolumeName,
        Target: JOB_INPUT_PATH,
        ReadOnly: true,
        VolumeOptions: {
          NoCopy: true,
          Subpath: spec.workspaceSubpath
        }
      }]
    }
  };
}

/**
 * command child를 persistent supervisor PID namespace에서 분리한다. Docker daemon 또는
 * image가 없으면 local process fallback이 아니라 runner readiness를 fail-closed 한다.
 */
export class DockerCommandVerifierExecutor implements CommandVerifierExecutor, VerifierImageDigestResolver {
  private activeJobs = 0;
  private closing = false;
  private shutdownPromise: Promise<void> | undefined;
  private readonly inFlightExecutions = new Set<Promise<RunnerCommandVerifierResult>>();
  private readonly sandbox: DockerJobSandbox;
  private readonly sandboxScope: string;

  public constructor(private readonly options: DockerJobExecutorOptions) {
    if (!isAbsolute(options.dockerSocketPath)) throw new Error("Docker supervisor socket path는 절대 경로여야 합니다.");
    if (!isDockerVolumeName(options.stageVolumeName)) throw new Error("Docker supervisor stage volume name이 올바르지 않습니다.");
    if (!isDockerVolumeName(options.candidateVolumeName)) throw new Error("Docker supervisor candidate volume name이 올바르지 않습니다.");
    if (!isDockerImageReference(options.jobImage)) throw new Error("Docker supervisor job image reference가 올바르지 않습니다.");
    if (!Number.isInteger(options.maxConcurrentJobs) || options.maxConcurrentJobs < 1) throw new Error("Docker supervisor maxConcurrentJobs는 1 이상의 정수여야 합니다.");
    if (!Number.isInteger(options.maxTimeoutMs) || options.maxTimeoutMs < MAX_COMMAND_VERIFIER_TIMEOUT_MS) throw new Error(`Docker supervisor maxTimeoutMs는 지원 registry timeout(${MAX_COMMAND_VERIFIER_TIMEOUT_MS}ms) 이상이어야 합니다.`);
    if (options.dependencyLockDigest && !/^[a-f0-9]{64}$/u.test(options.dependencyLockDigest)) throw new Error("Docker supervisor dependency lock digest는 SHA-256 hex여야 합니다.");
    this.sandboxScope = dockerSandboxScope(options.stageVolumeName, options.candidateVolumeName, options.supervisorId);
    this.sandbox = options.sandbox ?? new DockerEngineJobSandbox({ socketPath: options.dockerSocketPath, sandboxScope: this.sandboxScope });
  }

  public async assertAvailable(): Promise<void> {
    await this.sandbox.assertAvailable(this.options.jobImage, [this.options.stageVolumeName, this.options.candidateVolumeName]);
  }

  /**
   * 배치가 시작할 때 mutable image reference를 한 번만 Docker image ID로 해석한다.
   * 이 값은 이후 모든 baseline/criterion container create에 그대로 전달된다.
   */
  public async resolveVerifierImageDigest(): Promise<string> {
    if (this.closing) throw new RunnerRequestError(503, "Docker verifier supervisor가 종료 중입니다.");
    const imageId = await this.sandbox.resolveImageId(this.options.jobImage);
    return dockerImageDigest(imageId);
  }

  /**
   * supervisor 재기동 뒤 남은 같은 deployment scope job만 readiness 전 force-remove한다.
   * 같은 scope의 runner는 단일 활성 인스턴스여야 하며, 병렬 replica lease는 별도 control-plane 작업이다.
   */
  public async recoverOrphans(): Promise<void> {
    if (this.closing) throw new Error("Docker verifier supervisor가 종료 중입니다.");
    await this.sandbox.recoverOrphans?.();
  }

  /** runner SIGTERM 시 실행 중인 disposable job을 먼저 제거해 orphan을 남기지 않는다. */
  public async shutdown(): Promise<void> {
    this.closing = true;
    if (!this.shutdownPromise) this.shutdownPromise = this.shutdownInternal();
    await this.shutdownPromise;
  }

  public execute(input: RunnerCommandVerifierRequest, executionOptions: CommandVerifierExecutionOptions = {}): Promise<RunnerCommandVerifierResult> {
    if (this.closing) return Promise.reject(new RunnerRequestError(503, "Docker verifier supervisor가 종료 중입니다."));
    const execution = this.executeInternal(input, executionOptions);
    this.inFlightExecutions.add(execution);
    execution.then(
      () => this.inFlightExecutions.delete(execution),
      () => this.inFlightExecutions.delete(execution)
    );
    return execution;
  }

  private async shutdownInternal(): Promise<void> {
    await this.sandbox.shutdown?.();
    // 종료를 시작한 뒤에 새 request는 503으로 거부된다. 이미 HTTP handler에 있던 request의
    // 거부 자체는 cleanup 실패가 아니므로, 결과와 무관하게 settle만 기다린다.
    await Promise.allSettled([...this.inFlightExecutions]);
  }

  private async executeInternal(input: RunnerCommandVerifierRequest, executionOptions: CommandVerifierExecutionOptions): Promise<RunnerCommandVerifierResult> {
    const startedAt = Date.now();
    const definition = fixedDefinitionFor(input);
    if (this.activeJobs >= this.options.maxConcurrentJobs) throw new RunnerRequestError(429, "Docker supervisor가 허용된 동시 job 수에 도달했습니다.");
    this.activeJobs += 1;
    try {
      const resolvedTarget = executionOptions.resolvedWorkspace;
      const stageRoot = executionOptions.stageRoot;
      const generation = executionOptions.stageGeneration;
      const workspace = resolvedTarget
        ? await resolveTrustedVerifierWorkspace(resolvedTarget)
        : await resolveWorkspaceReference(input.workspace, executionOptions.workspaceRoots ?? this.options.workspaceRoots).catch(() => {
          throw new RunnerRequestError(422, "Docker verifier workspace reference가 허용 root의 실제 디렉터리를 가리키지 않습니다.");
        });
      const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
        throw new RunnerRequestError(422, "Docker verifier workspace fingerprint를 계산할 수 없습니다.");
      });
      if (workspaceFingerprint !== input.workspaceFingerprint) {
        throw new RunnerRequestError(422, "Docker verifier staging workspace가 Worker가 확인한 source revision과 일치하지 않습니다.");
      }
      await assertDependencyLockDigest(workspace.path, this.options.dependencyLockDigest);
      const inputMount = resolvedTarget
        ? resolvedDockerInputMount(resolvedTarget, this.options.stageVolumeName, this.options.candidateVolumeName)
        : await resolvedStageInputMount(stageRoot, generation, workspace.path, this.options.stageVolumeName);
      const mode = imageOwnedVerifierMode(definition);
      // batch가 넘긴 digest는 기준 verifier 실행 전체에 공통이며, legacy direct 호출도
      // create 전에 tag를 ID로 해석해 mutable tag를 container에 넘기지 않는다.
      const imageId = `sha256:${executionOptions.verifierImageDigest ?? await this.resolveVerifierImageDigest()}`;
      assertDockerImageId(imageId);
      if (this.closing) throw new RunnerRequestError(503, "Docker verifier supervisor가 종료 중입니다.");
      const result = await this.sandbox.execute({
        imageId,
        command: imageOwnedDockerVerifierCommand(mode, definition.timeoutMs),
        inputVolumeName: inputMount.inputVolumeName,
        sandboxScope: this.sandboxScope,
        workspaceSubpath: inputMount.workspaceSubpath,
        timeoutMs: definition.timeoutMs,
        jobId: randomUUID(),
        verifierKey: definition.key
      });
      const { exitCode, timedOut, ...evidence } = result;
      if (timedOut) return parseRunnerCommandVerifierResult({ outcome: "timeout", exitCode: null, ...evidence });
      if (exitCode === 0) return parseRunnerCommandVerifierResult({ outcome: "pass", exitCode: 0, ...evidence });
      if (typeof exitCode === "number") return parseRunnerCommandVerifierResult({ outcome: "fail", exitCode, ...evidence });
      return parseRunnerCommandVerifierResult({ outcome: "error", exitCode: null, ...evidence });
    } catch (error: unknown) {
      if (error instanceof RunnerRequestError) throw error;
      return dockerErrorResult(error, startedAt);
    } finally {
      this.activeJobs -= 1;
    }
  }
}

interface DockerEngineJobSandboxOptions {
  socketPath: string;
  sandboxScope: string;
}

/** Docker Engine API v1.46+의 volume subpath를 써서 selected workspace만 child에 노출한다. */
export class DockerEngineJobSandbox implements DockerJobSandbox {
  private readonly api: DockerEngineApi;
  private readonly sandboxScope: string;
  private readonly activeContainerNames = new Set<string>();
  private readonly idleResolvers = new Set<() => void>();
  private activeExecutions = 0;
  private closing = false;

  public constructor(options: DockerEngineJobSandboxOptions) {
    this.api = new DockerEngineApi(options.socketPath);
    if (!/^[a-f0-9]{64}$/u.test(options.sandboxScope)) throw new Error("Docker verifier sandbox scope가 SHA-256 hex가 아닙니다.");
    this.sandboxScope = options.sandboxScope;
  }

  public async assertAvailable(imageReference: string, inputVolumeNames: readonly string[]): Promise<void> {
    if (inputVolumeNames.length === 0 || new Set(inputVolumeNames).size !== inputVolumeNames.length || inputVolumeNames.some((name) => !isDockerVolumeName(name))) {
      throw new Error("Docker verifier input volume 목록이 올바르지 않습니다.");
    }
    const [version, info, image, ...volumes] = await Promise.all([
      this.api.getJson("GET", "/version"),
      this.api.getJson("GET", "/info"),
      this.api.getJson("GET", `/images/${encodeURIComponent(imageReference)}/json`),
      ...inputVolumeNames.map((volumeName) => this.api.getJson("GET", `/volumes/${encodeURIComponent(volumeName)}`))
    ]);
    assertDockerApiVersion(version);
    assertSeccompAvailable(info);
    assertDockerImage(image);
    volumes.forEach((volume, index) => assertDockerVolume(volume, inputVolumeNames[index]!));
  }

  public async resolveImageId(imageReference: string): Promise<string> {
    this.assertOpen();
    const image = await this.api.getJson("GET", `/images/${encodeURIComponent(imageReference)}/json`);
    return assertDockerImage(image);
  }

  public async recoverOrphans(): Promise<void> {
    this.assertOpen();
    const filters = encodeURIComponent(JSON.stringify({ label: ["com.r2studio.sandbox=verifier-v1", `${SANDBOX_SCOPE_VERSION_LABEL}=${SANDBOX_SCOPE_VERSION}`, `${SANDBOX_SCOPE_LABEL}=${this.sandboxScope}`] }));
    const listed = await this.api.getJson("GET", `/containers/json?all=1&filters=${filters}`);
    const containerIds = sandboxOrphanContainerIds(listed, this.sandboxScope);
    const removals = await Promise.allSettled(containerIds.map(async (containerId) => {
      await this.removeContainerIfPresent(containerId, DOCKER_TERMINATION_API_TIMEOUT_MS);
    }));
    const failures = removals.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map((failure) => failure.reason), "이전 Docker verifier job cleanup을 완료하지 못했습니다.");
  }

  public async execute(spec: DockerJobSpec): Promise<DockerJobSandboxResult> {
    this.assertOpen();
    this.activeExecutions += 1;
    try {
      return await this.executeJob(spec);
    } finally {
      this.activeExecutions -= 1;
      if (this.activeExecutions === 0) {
        for (const resolveIdle of this.idleResolvers) resolveIdle();
        this.idleResolvers.clear();
      }
    }
  }

  private async executeJob(spec: DockerJobSpec): Promise<DockerJobSandboxResult> {
    const startedAt = Date.now();
    const containerName = `r2studio-verifier-${spec.jobId}`;
    let cleanupTarget: string | undefined;
    let primaryError: unknown;
    let result: DockerJobSandboxResult | undefined;
    try {
      // `spec.imageId`는 batch 시작 시 해석된 local image ID다. 여기서 tag를 다시
      // 조회하면 baseline과 criterion이 서로 다른 image를 실행할 수 있다.
      const imageId = assertDockerImageId(spec.imageId);
      this.assertOpen();
      // create 응답이 유실돼도 deterministic name으로 force-remove를 시도할 수 있게 target을
      // 먼저 기록한다. job은 runner 요청으로 입력된 이름을 절대 쓰지 않는다.
      cleanupTarget = containerName;
      this.activeContainerNames.add(containerName);
      const create = await this.api.getJson("POST", `/containers/create?name=${encodeURIComponent(containerName)}`, dockerContainerCreatePayload(spec));
      cleanupTarget = assertContainerId(create);
      this.assertOpen();
      const inspectBeforeStart = await this.api.getJson("GET", `/containers/${encodeURIComponent(cleanupTarget)}/json`);
      assertDockerSandboxInspect(inspectBeforeStart, spec);
      this.assertOpen();
      await this.api.getJson("POST", `/containers/${encodeURIComponent(cleanupTarget)}/start`);
      const waited = await this.waitForContainer(cleanupTarget, spec.timeoutMs);
      const logs = new DockerLogCapture();
      await this.api.getStream("GET", `/containers/${encodeURIComponent(cleanupTarget)}/logs?stdout=1&stderr=1&timestamps=0&follow=0`, (chunk) => logs.write(chunk));
      logs.finish();
      result = {
        exitCode: waited.exitCode,
        timedOut: waited.timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...logs.evidence()
      };
    } catch (error: unknown) {
      primaryError = error;
    }
    if (cleanupTarget) {
      let cleanupSucceeded = false;
      try {
        // stage/candidate는 named volume이며 job이 anonymous volume을 만들지 않는다.
        // container만 삭제하고 volume 보존 동작을 API path에도 명시한다.
        await this.removeContainerIfPresent(cleanupTarget);
        cleanupSucceeded = true;
      } catch (cleanupError: unknown) {
        const cleanupFailure = new Error("Docker verifier job cleanup을 확인하지 못했습니다.", { cause: cleanupError });
        primaryError = primaryError
          ? new AggregateError([primaryError, cleanupFailure], "Docker verifier job 실행과 cleanup이 모두 실패했습니다.")
          : cleanupFailure;
      }
      if (cleanupSucceeded) this.activeContainerNames.delete(containerName);
    } else {
      this.activeContainerNames.delete(containerName);
    }
    if (primaryError) throw primaryError;
    if (!result) throw new Error("Docker verifier job 결과를 만들지 못했습니다.");
    return result;
  }

  public async shutdown(): Promise<void> {
    this.closing = true;
    // create 요청은 daemon에서 늦게 완료될 수 있다. 먼저 현재 target을 제거하고 실행 중인
    // 요청이 cleanup 경로까지 도달할 때까지 기다린 뒤 한 번 더 제거한다.
    await this.forceRemoveTrackedContainers(false, false);
    await this.waitForIdleExecutions();
    await this.forceRemoveTrackedContainers(true, true);
  }

  private assertOpen(): void {
    if (this.closing) throw new Error("Docker verifier sandbox가 종료 중입니다.");
  }

  private async forceRemoveTrackedContainers(requireSuccess: boolean, forgetTargets: boolean): Promise<void> {
    const targets = [...this.activeContainerNames];
    const removals = await Promise.allSettled(targets.map(async (target) => {
      await this.removeContainerIfPresent(target, DOCKER_TERMINATION_API_TIMEOUT_MS);
    }));
    const failures = removals.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (requireSuccess && failures.length > 0) throw new AggregateError(failures.map((failure) => failure.reason), "Docker verifier shutdown cleanup을 완료하지 못했습니다.");
    if (forgetTargets && failures.length === 0) {
      for (const target of targets) this.activeContainerNames.delete(target);
    }
  }

  /** Docker DELETE는 concurrent force-remove 뒤 404를 줄 수 있으므로 absent도 cleanup 완료다. */
  private async removeContainerIfPresent(target: string, timeoutMs = DEFAULT_DOCKER_API_TIMEOUT_MS): Promise<void> {
    try {
      await this.api.getJson("DELETE", `/containers/${encodeURIComponent(target)}?force=1`, undefined, timeoutMs);
    } catch (error: unknown) {
      if (isDockerNotFoundError(error)) return;
      throw error;
    }
  }

  private async waitForIdleExecutions(): Promise<void> {
    if (this.activeExecutions === 0) return;
    await new Promise<void>((resolveIdle) => this.idleResolvers.add(resolveIdle));
  }

  private async waitForContainer(containerId: string, timeoutMs: number): Promise<{ exitCode: number | null; timedOut: boolean }> {
    const waitPromise = this.api
      .getJson("POST", `/containers/${encodeURIComponent(containerId)}/wait?condition=not-running`, undefined, timeoutMs + DOCKER_WAIT_GRACE_MS)
      .then(assertWaitExitCode);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
    });
    const settled = await Promise.race([waitPromise, timeout]);
    if (timer) clearTimeout(timer);
    if (settled !== "timeout") return { exitCode: settled, timedOut: false };
    void waitPromise.catch(() => undefined);
    await this.api.getJson("POST", `/containers/${encodeURIComponent(containerId)}/stop?t=1`, undefined, DOCKER_TERMINATION_API_TIMEOUT_MS).catch(() => undefined);
    await delay(1_000);
    await this.api.getJson("POST", `/containers/${encodeURIComponent(containerId)}/kill?signal=SIGKILL`, undefined, DOCKER_TERMINATION_API_TIMEOUT_MS).catch(() => undefined);
    // 두 번째 wait를 기다리면 멈춘 daemon에서 finally의 force-remove까지 도달할 수 없다.
    // timeout 결과는 exit code와 무관하게 PASS가 될 수 없고, 이후 finally가 제거를 확인한다.
    return { exitCode: null, timedOut: true };
  }
}

class DockerEngineApi {
  private readonly socketPath: string;

  public constructor(socketPath: string) {
    if (!isAbsolute(socketPath)) throw new Error("Docker Engine socket path는 절대 경로여야 합니다.");
    this.socketPath = socketPath;
  }

  public async getJson(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, requestTimeoutMs = DEFAULT_DOCKER_API_TIMEOUT_MS): Promise<unknown> {
    const response = await this.request(method, path, body, requestTimeoutMs);
    if (response.statusCode < 200 || response.statusCode >= 300) throw new DockerEngineHttpError(method, path, response.statusCode);
    if (response.body.byteLength === 0) return {};
    try {
      return JSON.parse(response.body.toString("utf8")) as unknown;
    } catch {
      throw new Error(`Docker Engine API ${method} ${path}의 JSON 응답이 올바르지 않습니다.`);
    }
  }

  public async getStream(method: "GET", path: string, onChunk: (chunk: Buffer) => void, requestTimeoutMs = DEFAULT_DOCKER_API_TIMEOUT_MS): Promise<void> {
    await new Promise<void>((resolveStream, rejectStream) => {
      let settled = false;
      const rejectOnce = (error: unknown): void => {
        if (settled) return;
        settled = true;
        rejectStream(error);
      };
      const resolveOnce = (): void => {
        if (settled) return;
        settled = true;
        resolveStream();
      };
      const request = httpRequest({ socketPath: this.socketPath, path: `/v1.46${path}`, method }, (response) => {
        const statusCode = response.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          response.resume();
          rejectOnce(new Error(`Docker Engine API ${method} ${path}가 HTTP ${statusCode}를 반환했습니다.`));
          return;
        }
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          try {
            onChunk(chunk);
          } catch (error: unknown) {
            const failure = error instanceof Error ? error : new Error("Docker verifier log stream을 처리하지 못했습니다.");
            rejectOnce(failure);
            request.destroy(failure);
          }
        });
        response.once("error", rejectOnce);
        response.once("end", resolveOnce);
      });
      request.once("error", rejectOnce);
      request.setTimeout(requestTimeoutMs, () => {
        const failure = new Error(`Docker Engine API ${method} ${path}가 ${requestTimeoutMs}ms 안에 응답하지 않았습니다.`);
        rejectOnce(failure);
        request.destroy(failure);
      });
      request.end();
    });
  }

  private async request(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, requestTimeoutMs = DEFAULT_DOCKER_API_TIMEOUT_MS): Promise<{ statusCode: number; body: Buffer }> {
    const serialized = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    return await new Promise<{ statusCode: number; body: Buffer }>((resolveResponse, rejectResponse) => {
      let settled = false;
      const rejectOnce = (error: unknown): void => {
        if (settled) return;
        settled = true;
        rejectResponse(error);
      };
      const resolveOnce = (value: { statusCode: number; body: Buffer }): void => {
        if (settled) return;
        settled = true;
        resolveResponse(value);
      };
      const request = httpRequest({
        socketPath: this.socketPath,
        path: `/v1.46${path}`,
        method,
        headers: serialized ? { "content-type": "application/json", "content-length": String(serialized.byteLength) } : undefined
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_DOCKER_RESPONSE_BYTES) {
            const failure = new Error("Docker Engine API 응답이 허용 크기를 초과했습니다.");
            rejectOnce(failure);
            request.destroy(failure);
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", rejectOnce);
        response.once("end", () => resolveOnce({ statusCode: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      request.once("error", rejectOnce);
      request.setTimeout(requestTimeoutMs, () => {
        const failure = new Error(`Docker Engine API ${method} ${path}가 ${requestTimeoutMs}ms 안에 응답하지 않았습니다.`);
        rejectOnce(failure);
        request.destroy(failure);
      });
      if (serialized) request.write(serialized);
      request.end();
    });
  }
}

class DockerEngineHttpError extends Error {
  public constructor(
    public readonly method: string,
    public readonly path: string,
    public readonly statusCode: number
  ) {
    super(`Docker Engine API ${method} ${path}가 HTTP ${statusCode}를 반환했습니다.`);
    this.name = "DockerEngineHttpError";
  }
}

class DockerLogCapture {
  private remaining: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readonly stdoutHash = createHash("sha256");
  private readonly stderrHash = createHash("sha256");
  private readonly stdout = new BoundedOutput(OUTPUT_EXCERPT_BYTES / 2);
  private readonly stderr = new BoundedOutput(OUTPUT_EXCERPT_BYTES / 2);

  public write(chunk: Buffer): void {
    this.remaining = this.remaining.byteLength === 0 ? chunk : Buffer.concat([this.remaining, chunk]);
    while (this.remaining.byteLength >= 8) {
      const stream = this.remaining[0];
      const size = this.remaining.readUInt32BE(4);
      if (size > MAX_DOCKER_LOG_FRAME_BYTES) throw new Error("Docker verifier log frame이 허용 크기를 초과했습니다.");
      if (this.remaining.byteLength < 8 + size) return;
      const payload = this.remaining.subarray(8, 8 + size);
      this.remaining = this.remaining.subarray(8 + size);
      if (stream === 1) {
        this.stdoutHash.update(payload);
        this.stdout.write(payload);
      } else if (stream === 2) {
        this.stderrHash.update(payload);
        this.stderr.write(payload);
      } else {
        throw new Error("Docker verifier log stream type이 올바르지 않습니다.");
      }
    }
  }

  public finish(): void {
    if (this.remaining.byteLength !== 0) throw new Error("Docker verifier log framing이 불완전합니다.");
  }

  public evidence(): Pick<DockerJobSandboxResult, "stdoutSha256" | "stderrSha256" | "outputExcerpt"> {
    // Docker json-file rotation 뒤 `logs` API가 보존한 stream만 읽는다. 이 hash는 full
    // process stdout/stderr의 WORM 증명이 아니며, 그 보장은 후속 evidence store에서 만든다.
    return {
      stdoutSha256: this.stdoutHash.digest("hex"),
      stderrSha256: this.stderrHash.digest("hex"),
      outputExcerpt: redactText([this.stdout.toString() ? `stdout:\n${this.stdout.toString()}` : "", this.stderr.toString() ? `stderr:\n${this.stderr.toString()}` : ""].filter(Boolean).join("\n") || "(출력 없음)", {
        secretValues: [JOB_INPUT_PATH, JOB_WORKSPACE_PATH, JOB_HARNESS_PATH]
      }).slice(0, OUTPUT_EXCERPT_BYTES)
    };
  }
}

class BoundedOutput {
  private readonly chunks: Buffer[] = [];
  private size = 0;

  public constructor(private readonly limit: number) {}

  public write(chunk: Buffer): void {
    if (this.size >= this.limit) return;
    const allowed = Math.min(chunk.byteLength, this.limit - this.size);
    this.chunks.push(chunk.subarray(0, allowed));
    this.size += allowed;
  }

  public toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

async function stageWorkspaceSubpath(stageRoot: string, workspacePath: string, generationId: string): Promise<string> {
  if (!isAbsolute(stageRoot) || !isAbsolute(workspacePath)) throw new RunnerRequestError(422, "Docker verifier stage 경로는 절대 경로여야 합니다.");
  const canonicalStageRoot = await realpath(stageRoot).catch(() => {
    throw new RunnerRequestError(422, "Docker verifier stage root를 canonical 경로로 확인할 수 없습니다.");
  });
  const subpath = relative(canonicalStageRoot, workspacePath).split(sep).join("/");
  if (!subpath || subpath === "." || subpath.startsWith("../") || subpath.includes("/../") || subpath.includes("\\")) {
    throw new RunnerRequestError(422, "Docker verifier workspace가 runner stage 밖을 가리킵니다.");
  }
  const prefix = `generations/${generationId}/`;
  if (!subpath.startsWith(prefix)) throw new RunnerRequestError(422, "Docker verifier workspace가 selected generation과 일치하지 않습니다.");
  return subpath;
}

interface DockerInputMount {
  inputVolumeName: string;
  workspaceSubpath: string;
}

async function resolvedStageInputMount(
  stageRoot: string | undefined,
  generation: CommandVerifierExecutionOptions["stageGeneration"],
  workspacePath: string,
  stageVolumeName: string
): Promise<DockerInputMount> {
  if (!stageRoot || !generation) throw new RunnerRequestError(422, "Docker verifier job에는 resolved runner generation이 필요합니다.");
  return {
    inputVolumeName: stageVolumeName,
    workspaceSubpath: await stageWorkspaceSubpath(stageRoot, workspacePath, generation.generationId)
  };
}

/** batch resolver가 만든 대상만 허용해 candidate 전체 volume이나 임의 host path의 mount를 막는다. */
function resolvedDockerInputMount(
  value: ResolvedVerifierWorkspace,
  stageVolumeName: string,
  candidateVolumeName: string
): DockerInputMount {
  if (value.inputVolumeName !== stageVolumeName && value.inputVolumeName !== candidateVolumeName) {
    throw new RunnerRequestError(422, "Docker verifier target input volume이 runner 허용 volume과 일치하지 않습니다.");
  }
  try {
    assertDockerInputMountSpec(value.inputVolumeName, value.inputVolumeSubpath);
  } catch {
    throw new RunnerRequestError(422, "Docker verifier target volume subpath가 올바르지 않습니다.");
  }
  return { inputVolumeName: value.inputVolumeName, workspaceSubpath: value.inputVolumeSubpath };
}

/**
 * runner가 살아 있으면 supervisor timer가 먼저 timeout을 판정한다. supervisor가 갑자기
 * 사라진 경우에는 image-owned watchdog이 같은 UID의 남은 job process를 TERM/KILL해
 * daemon 안의 disposable container가 무기한 실행되지 않게 한다.
 */
function imageOwnedDockerVerifierCommand(
  mode: "typecheck" | "test" | "build",
  timeoutMs: number
): readonly string[] {
  const watchdogDeadlineSeconds = Math.ceil(timeoutMs / 1_000) + JOB_WATCHDOG_START_GRACE_SECONDS;
  return [
    JOB_WATCHDOG_PATH,
    String(watchdogDeadlineSeconds),
    String(JOB_WATCHDOG_KILL_GRACE_SECONDS),
    JOB_NODE_PATH,
    "--import",
    JOB_TSX_LOADER_PATH,
    JOB_HARNESS_PATH,
    mode
  ];
}

function dockerErrorResult(error: unknown, startedAt: number): RunnerCommandVerifierResult {
  const message = `Docker verifier supervisor가 job을 안전하게 완료하지 못했습니다. (${safeDockerFailureCategory(error)})`;
  const stderr = Buffer.from(message, "utf8");
  return parseRunnerCommandVerifierResult({
    outcome: "error",
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    stdoutSha256: createHash("sha256").update("").digest("hex"),
    stderrSha256: createHash("sha256").update(stderr).digest("hex"),
    // daemon error에는 host path·runtime 설정이 포함될 수 있어 Worker-facing evidence에는
    // 세부 원인을 싣지 않는다. 운영자는 supervisor 로그/daemon 로그로 별도 조사한다.
    outputExcerpt: redactText(message).slice(0, OUTPUT_EXCERPT_BYTES)
  });
}

/**
 * Docker daemon의 원문 오류에는 host socket·경로·runtime 설정이 섞일 수 있다. 반면
 * inspect 계약 위반처럼 product가 안전하게 분류할 수 있는 오류만 Worker evidence에 남긴다.
 */
function safeDockerFailureCategory(error: unknown): string {
  if (error instanceof DockerEngineHttpError) return `Docker Engine API HTTP ${error.statusCode}`;
  const message = error instanceof Error ? error.message : "";
  const safePrefixes = [
    "Docker verifier inspect가 ",
    "Docker verifier log ",
    "Docker verifier job cleanup을 ",
    "Docker verifier job 실행과 cleanup이 모두 실패했습니다.",
    "Docker verifier job 결과를 만들지 못했습니다.",
    "Docker Engine API 응답이 허용 크기를 초과했습니다."
  ];
  const matched = safePrefixes.find((prefix) => message.startsWith(prefix));
  return matched ? message : "Docker Engine supervisor internal error";
}

function isDockerNotFoundError(error: unknown): boolean {
  return error instanceof DockerEngineHttpError && error.statusCode === 404;
}

function isDockerVolumeName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
}

function isDockerImageReference(value: string): boolean {
  const registry = "(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?/)?";
  const component = "[a-z0-9]+(?:[._-][a-z0-9]+)*";
  const tag = "(?::[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?";
  const digest = "(?:@sha256:[a-f0-9]{64})?";
  return new RegExp(`^${registry}${component}(?:/${component})*${tag}${digest}$`, "u").test(value);
}

function assertDockerApiVersion(value: unknown): void {
  const apiVersion = record(value).ApiVersion;
  if (typeof apiVersion !== "string") throw new Error("Docker Engine API version을 확인할 수 없습니다.");
  const matched = /^(\d+)\.(\d+)$/u.exec(apiVersion);
  if (!matched) throw new Error("Docker Engine API version 형식이 올바르지 않습니다.");
  const major = Number(matched[1]);
  const minor = Number(matched[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 1 || (major === 1 && minor < DOCKER_API_MIN_MINOR)) {
    throw new Error(`Docker Engine API v1.${DOCKER_API_MIN_MINOR}+가 필요합니다.`);
  }
}

function assertSeccompAvailable(value: unknown): void {
  const securityOptions = record(value).SecurityOptions;
  if (!Array.isArray(securityOptions) || !securityOptions.some((option) => typeof option === "string" && option.startsWith("name=seccomp"))) {
    throw new Error("Docker daemon이 seccomp 기본 profile을 제공하지 않습니다.");
  }
}

function assertDockerImage(value: unknown): string {
  return assertDockerImageId(record(value).Id);
}

function assertDockerImageId(value: unknown): string {
  const id = value;
  if (typeof id !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(id)) throw new Error("Docker verifier image digest를 확인할 수 없습니다.");
  return id;
}

function dockerImageDigest(imageId: string): string {
  return assertDockerImageId(imageId).slice("sha256:".length);
}

/**
 * orphan sweep은 같은 stage/candidate volume과 stable deployment supervisor ID를 가진 job만 회수한다.
 * 전역 sandbox label 또는 한 volume만 쓰면 별도 Compose deployment의 실행 중 job까지 삭제할 수 있다.
 */
export function dockerSandboxScope(stageVolumeName: string, candidateVolumeName: string, supervisorId: string): string {
  if (!isDockerVolumeName(stageVolumeName)) throw new Error("Docker verifier stage volume name이 sandbox scope에 적합하지 않습니다.");
  if (!isDockerVolumeName(candidateVolumeName)) throw new Error("Docker verifier candidate volume name이 sandbox scope에 적합하지 않습니다.");
  if (!isDockerSupervisorId(supervisorId)) throw new Error("Docker verifier supervisor ID가 scope에 적합하지 않습니다.");
  return createHash("sha256")
    .update("r2studio-verifier-scope.v3\0")
    .update(supervisorId)
    .update("\0")
    .update(stageVolumeName)
    .update("\0")
    .update(candidateVolumeName)
    .digest("hex");
}

function isDockerSupervisorId(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value);
}

function assertDockerVolume(value: unknown, expectedName: string): void {
  if (record(value).Name !== expectedName) throw new Error("Docker verifier input volume을 확인할 수 없습니다.");
}

function assertContainerId(value: unknown): string {
  const id = record(value).Id;
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/u.test(id)) throw new Error("Docker verifier container ID를 확인할 수 없습니다.");
  return id;
}

function assertWaitExitCode(value: unknown): number | null {
  const statusCode = record(value).StatusCode;
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode) || statusCode < 0 || statusCode > 255) return null;
  return statusCode;
}

export function assertDockerSandboxInspect(value: unknown, spec: DockerJobSpec): void {
  const imageId = assertDockerImageId(spec.imageId);
  const inspected = record(value);
  const config = record(inspected.Config);
  const hostConfig = record(inspected.HostConfig);
  if (inspected.Image !== imageId || config.Image !== imageId || config.User !== JOB_USER || !sameStringArray(config.Cmd, spec.command)) {
    throw new Error("Docker verifier inspect가 image/user/command 불변식을 만족하지 않습니다.");
  }
  if (
    config.WorkingDir !== "/app"
    || config.Tty !== false
    || config.OpenStdin !== false
    || config.StdinOnce !== false
    || !isAbsentOrEmptyArray(config.Entrypoint)
    || !isAbsentOrEmptyRecord(config.Volumes)
  ) {
    throw new Error("Docker verifier inspect가 process/stdio 불변식을 만족하지 않습니다.");
  }
  assertSandboxEnvironment(config.Env);
  if (
    hostConfig.NetworkMode !== "none"
    || hostConfig.PublishAllPorts !== false
    // Docker Engine은 port를 전혀 선언하지 않은 create payload를 inspect할 때 `{}` 또는
    // `null`로 직렬화한다. 둘 다 publish 경로가 없다는 같은 안전 상태다.
    || !isAbsentOrEmptyRecord(hostConfig.PortBindings)
    || hostConfig.ReadonlyRootfs !== true
    || hostConfig.Privileged !== false
    || hostConfig.Init !== true
    || hostConfig.AutoRemove !== false
  ) {
    throw new Error("Docker verifier inspect가 filesystem/network 불변식을 만족하지 않습니다.");
  }
  if (
    !sameStringArray(hostConfig.CapDrop, ["ALL"])
    || !isAbsentOrEmptyArray(hostConfig.CapAdd)
    || !hasSafeSecurityOptions(hostConfig.SecurityOpt)
  ) {
    throw new Error("Docker verifier inspect가 capability/security option 불변식을 만족하지 않습니다.");
  }
  if (
    hostConfig.PidsLimit !== JOB_PIDS_LIMIT
    || hostConfig.Memory !== JOB_MEMORY_BYTES
    || hostConfig.MemorySwap !== JOB_MEMORY_BYTES
    || hostConfig.NanoCpus !== JOB_NANO_CPUS
    || hostConfig.ShmSize !== JOB_SHM_BYTES
    || hostConfig.OomKillDisable !== false
  ) {
    throw new Error("Docker verifier inspect가 resource limit 불변식을 만족하지 않습니다.");
  }
  if (
    !safeNamespaceMode(hostConfig.PidMode, ["", "private"])
    || !safeNamespaceMode(hostConfig.IpcMode, ["", "private"])
    || !safeNamespaceMode(hostConfig.UTSMode, [""])
    || !safeNamespaceMode(hostConfig.UsernsMode, [""])
    || !safeNamespaceMode(hostConfig.CgroupnsMode, ["", "private"])
    || !isAbsentOrEmptyArray(hostConfig.Devices)
    || !isAbsentOrEmptyArray(hostConfig.DeviceCgroupRules)
    || !isAbsentOrEmptyArray(hostConfig.DeviceRequests)
    || !isAbsentOrEmptyArray(hostConfig.Binds)
    || !isAbsentOrEmptyArray(hostConfig.VolumesFrom)
    || !isAbsentOrEmptyArray(hostConfig.Links)
    || !isAbsentOrEmptyArray(hostConfig.GroupAdd)
    || !isAbsentOrEmptyArray(hostConfig.Dns)
    || !isAbsentOrEmptyArray(hostConfig.DnsOptions)
    || !isAbsentOrEmptyArray(hostConfig.DnsSearch)
    || !isAbsentOrEmptyArray(hostConfig.ExtraHosts)
  ) {
    throw new Error("Docker verifier inspect가 host namespace/device/bind mount를 허용합니다.");
  }
  if (!sameStringRecord(hostConfig.Tmpfs, {
    [JOB_TMPFS_PATH]: JOB_TMPFS_OPTIONS,
    [JOB_EXECUTABLE_TMPFS_PATH]: JOB_EXECUTABLE_TMPFS_OPTIONS
  })) {
    throw new Error("Docker verifier inspect가 private tmpfs scratch를 보장하지 않습니다.");
  }
  const logConfig = record(hostConfig.LogConfig);
  if (logConfig.Type !== "json-file" || !sameStringRecord(logConfig.Config, { "max-size": "1m", "max-file": "1" })) {
    throw new Error("Docker verifier inspect가 bounded job log 설정을 만족하지 않습니다.");
  }
  assertDeclaredVolumeSubpath(hostConfig.Mounts, spec);
  const mounts = Array.isArray(inspected.Mounts) ? inspected.Mounts : [];
  if (mounts.length !== 1) throw new Error("Docker verifier inspect가 예상 밖 mount를 포함합니다.");
  const mount = record(mounts[0]);
  if (mount.Type !== "volume" || mount.Name !== spec.inputVolumeName || mount.Destination !== JOB_INPUT_PATH || mount.RW !== false) {
    throw new Error("Docker verifier inspect가 selected workspace read-only volume mount를 보장하지 않습니다.");
  }
  const labels = record(config.Labels);
  if (
    labels["com.r2studio.sandbox"] !== "verifier-v1"
    || labels[SANDBOX_SCOPE_VERSION_LABEL] !== SANDBOX_SCOPE_VERSION
    || labels[SANDBOX_SCOPE_LABEL] !== spec.sandboxScope
    || labels["com.r2studio.job-id"] !== spec.jobId
    || labels["com.r2studio.verifier-key"] !== spec.verifierKey
  ) {
    throw new Error("Docker verifier inspect label이 supervisor job과 일치하지 않습니다.");
  }
}

function sameStringArray(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((item, index) => item === expected[index]);
}

function assertSandboxEnvironment(value: unknown): void {
  const actual = environmentMap(value);
  const expected = environmentMap(JOB_ENVIRONMENT);
  for (const [name, expectedValue] of expected) {
    if (actual.get(name) !== expectedValue) throw new Error("Docker verifier inspect가 image-owned environment 계약을 만족하지 않습니다.");
  }
  const allowed = new Set([...expected.keys(), "PATH", "NODE_VERSION", "YARN_VERSION"]);
  for (const name of actual.keys()) {
    if (!allowed.has(name) || /(?:^|_)(?:token|secret|password|pass|api_key|private_key|database|connection|credential|docker|runner|worker|openai|llm)(?:$|_)/iu.test(name)) {
      throw new Error("Docker verifier inspect가 job에 허용되지 않은 environment를 포함합니다.");
    }
  }
}

function environmentMap(value: unknown): Map<string, string> {
  if (!Array.isArray(value)) throw new Error("Docker verifier inspect environment 형식이 올바르지 않습니다.");
  const result = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error("Docker verifier inspect environment 형식이 올바르지 않습니다.");
    const separator = item.indexOf("=");
    const name = item.slice(0, separator);
    if (separator < 1 || result.has(name)) throw new Error("Docker verifier inspect environment 형식이 올바르지 않습니다.");
    result.set(name, item.slice(separator + 1));
  }
  return result;
}

function hasSafeSecurityOptions(value: unknown): boolean {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string") || !value.includes("no-new-privileges:true")) return false;
  return !value.some((item) => /^(?:seccomp|apparmor)=unconfined$/iu.test(item) || /^label=disable$/iu.test(item));
}

function safeNamespaceMode(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === "string" && allowed.includes(value);
}

function isAbsentOrEmptyArray(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function isEmptyRecord(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

function isAbsentOrEmptyRecord(value: unknown): boolean {
  return value === undefined || value === null || isEmptyRecord(value);
}

function sameStringRecord(value: unknown, expected: Readonly<Record<string, string>>): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = value as Record<string, unknown>;
  const expectedEntries = Object.entries(expected);
  return Object.keys(actual).length === expectedEntries.length && expectedEntries.every(([key, expectedValue]) => actual[key] === expectedValue);
}

function assertDeclaredVolumeSubpath(value: unknown, spec: DockerJobSpec): void {
  if (!Array.isArray(value) || value.length !== 1) throw new Error("Docker verifier inspect가 volume subpath mount 계약을 만족하지 않습니다.");
  const mount = record(value[0]);
  if (mount.Type !== "volume" || mount.Source !== spec.inputVolumeName || mount.Target !== JOB_INPUT_PATH || mount.ReadOnly !== true) {
    throw new Error("Docker verifier inspect가 selected target volume mount를 만족하지 않습니다.");
  }
  const volumeOptions = record(mount.VolumeOptions);
  if (volumeOptions.NoCopy !== true || volumeOptions.Subpath !== spec.workspaceSubpath) {
    throw new Error("Docker verifier inspect가 selected target volume subpath를 만족하지 않습니다.");
  }
}

function assertDockerInputMountSpec(inputVolumeName: string, workspaceSubpath: string): void {
  if (!isDockerVolumeName(inputVolumeName)) throw new Error("Docker verifier input volume name이 올바르지 않습니다.");
  if (!isDockerVolumeSubpath(workspaceSubpath)) throw new Error("Docker verifier input volume subpath가 올바르지 않습니다.");
}

function isDockerVolumeSubpath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function sandboxOrphanContainerIds(value: unknown, expectedScope: string): string[] {
  if (!Array.isArray(value)) throw new Error("Docker verifier orphan 목록 형식이 올바르지 않습니다.");
  return value.map((item) => {
    const container = record(item);
    const id = container.Id;
    const labels = record(container.Labels);
    const names = container.Names;
    if (
      typeof id !== "string"
      || !/^[a-f0-9]{64}$/u.test(id)
      || labels["com.r2studio.sandbox"] !== "verifier-v1"
      || labels[SANDBOX_SCOPE_VERSION_LABEL] !== SANDBOX_SCOPE_VERSION
      || labels[SANDBOX_SCOPE_LABEL] !== expectedScope
      || !Array.isArray(names)
      || !names.some((name) => typeof name === "string" && /^\/r2studio-verifier-[a-f0-9-]{36}$/u.test(name))
    ) {
      throw new Error("Docker verifier orphan 목록에 허용되지 않은 container가 포함되었습니다.");
    }
    return id;
  });
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Docker Engine API 응답 형식이 올바르지 않습니다.");
  return value as Record<string, unknown>;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
