import { createServer, connect, type Server, type Socket } from "node:net";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { z } from "zod";
import type { RunnerWorkspaceReference } from "../shared/runner-contract.js";
import { runnerGenerationSchema, sameRunnerGeneration, type RunnerGeneration } from "../shared/runner-generation.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference, validateWorkspaceReference, type ResolvedWorkspaceReference } from "../worker/workspace-policy.js";
import { RunnerRequestError } from "./contracts.js";
import { resolveCurrentStageGeneration } from "./stage-generation.js";
import { stageRunnerWorkspaces } from "./workspace-stage.js";

const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 4 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const SERVER_READ_DEADLINE_MS = 500;
const SERVER_FRESHNESS_DEADLINE_MS = 4_000;
const MAX_SOCKET_PATH_BYTES = 100;
const MAX_OPEN_SOCKET_CONNECTIONS = 8;
const MAX_QUEUED_FRESHNESS_CHECKS = 2;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const workspaceReferenceSchema = z.object({
  rootKey: z.string().min(1).max(64),
  relativePath: z.string().min(1).max(500)
}).strict();
const freshnessExpectationSchema = z.object({
  generation: runnerGenerationSchema,
  workspaceFingerprint: sha256Schema
}).strict();
const requestSchema = z.discriminatedUnion("operation", [
  z.object({ version: z.literal(PROTOCOL_VERSION), operation: z.literal("probe") }).strict(),
  z.object({ version: z.literal(PROTOCOL_VERSION), operation: z.literal("republish") }).strict(),
  z.object({ version: z.literal(PROTOCOL_VERSION), operation: z.literal("freshness"), workspace: workspaceReferenceSchema, expected: freshnessExpectationSchema }).strict()
]);
const freshnessResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), generation: runnerGenerationSchema, sourceFingerprint: sha256Schema, stageFingerprint: sha256Schema }).strict(),
  z.object({ ok: z.literal(false), error: z.string().min(1).max(160) }).strict()
]);
const probeResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), ready: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), error: z.string().min(1).max(160) }).strict()
]);
const republishResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), generation: runnerGenerationSchema }).strict(),
  z.object({ ok: z.literal(false), error: z.string().min(1).max(160) }).strict()
]);

export interface StageFreshness {
  generation: RunnerGeneration;
  sourceFingerprint: string;
  stageFingerprint: string;
}

export interface StageFreshnessExpectation {
  generation: RunnerGeneration;
  workspaceFingerprint: string;
}

export interface StageFreshnessValidator {
  assertFresh(workspace: RunnerWorkspaceReference, expected: StageFreshnessExpectation): Promise<void>;
}

export interface UnixSocketStageFreshnessValidatorOptions {
  socketPath: string;
  timeoutMs?: number;
}

/**
 * Runner는 raw source를 mount하지 않는다. source mount를 가진 stager에게 Unix socket으로
 * current pointer·raw source·선택 generation의 동일성을 물어 stale Builder batch를 차단한다.
 */
export class UnixSocketStageFreshnessValidator implements StageFreshnessValidator {
  private readonly timeoutMs: number;

  public constructor(private readonly options: UnixSocketStageFreshnessValidatorOptions) {
    assertSocketPath(options.socketPath);
    this.timeoutMs = assertTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  public async assertFresh(workspace: RunnerWorkspaceReference, expected: StageFreshnessExpectation): Promise<void> {
    if (!sha256Schema.safeParse(expected.workspaceFingerprint).success || !runnerGenerationSchema.safeParse(expected.generation).success) {
      throw new RunnerRequestError(422, "runner stage generation expectation 형식이 올바르지 않습니다.");
    }
    const freshness = await requestStageFreshness(this.options.socketPath, workspace, expected, this.timeoutMs).catch(() => {
      throw new RunnerRequestError(422, "trusted stager freshness 확인을 수행할 수 없습니다.");
    });
    if (
      !sameRunnerGeneration(freshness.generation, expected.generation)
      || freshness.sourceFingerprint !== freshness.stageFingerprint
      || freshness.stageFingerprint !== expected.workspaceFingerprint
    ) {
      throw new RunnerRequestError(422, "published runner generation이 현재 trusted source와 일치하지 않습니다.");
    }
  }
}

export interface StageFreshnessServerOptions {
  agentSource: string;
  projectSource: string;
  stageRoot: string;
  socketPath: string;
}

export interface RunningStageFreshnessServer {
  close(): Promise<void>;
}

export interface StageFreshnessInspectionOptions {
  signal?: AbortSignal;
}

export interface StageFreshnessRequestGateOptions {
  maxConcurrentChecks?: number;
  maxQueuedChecks?: number;
}

/**
 * verifier child가 control socket을 직접 열어도 source fingerprint 계산을 병렬 폭주시키지
 * 않는다. timeout된 요청도 실제 계산이 끝날 때까지 slot을 보유하므로 orphan scan을 늘리지 않는다.
 */
export class StageFreshnessRequestGate {
  private activeChecks = 0;
  private readonly queuedChecks: Array<() => void> = [];
  private readonly maxConcurrentChecks: number;
  private readonly maxQueuedChecks: number;

  public constructor(options: StageFreshnessRequestGateOptions = {}) {
    this.maxConcurrentChecks = assertPositiveInteger(options.maxConcurrentChecks ?? 1, "stage freshness 동시 검사 수");
    this.maxQueuedChecks = assertNonNegativeInteger(options.maxQueuedChecks ?? MAX_QUEUED_FRESHNESS_CHECKS, "stage freshness 대기 검사 수");
  }

  public run<T>(action: () => Promise<T>): Promise<T> {
    if (this.activeChecks < this.maxConcurrentChecks) return this.runActive(action);
    if (this.queuedChecks.length >= this.maxQueuedChecks) {
      return Promise.reject(new Error("stage_freshness_queue_full"));
    }
    return new Promise<T>((resolveResult, rejectResult) => {
      this.queuedChecks.push(() => {
        void this.runActive(action).then(resolveResult, rejectResult);
      });
    });
  }

  private async runActive<T>(action: () => Promise<T>): Promise<T> {
    this.activeChecks += 1;
    try {
      return await action();
    } finally {
      this.activeChecks -= 1;
      this.queuedChecks.shift()?.();
    }
  }
}

/**
 * raw source mount를 가진 stager만 source/current generation 동등성을 계산한다. 응답에는
 * hash와 opaque generation metadata만 있고 Runner가 raw workspace path를 얻는 경로는 없다.
 */
export async function startStageFreshnessServer(options: StageFreshnessServerOptions): Promise<RunningStageFreshnessServer> {
  assertAbsolutePath(options.agentSource, "runner agent source");
  assertAbsolutePath(options.projectSource, "runner project source");
  assertAbsolutePath(options.stageRoot, "runner stage root");
  await clearStageFreshnessSocket(options.socketPath);

  let closing = false;
  const openSockets = new Set<Socket>();
  const activeControllers = new Set<AbortController>();
  const freshnessGate = new StageFreshnessRequestGate();
  const server = createServer((socket) => {
    if (closing || openSockets.size >= MAX_OPEN_SOCKET_CONNECTIONS) {
      socket.destroy();
      return;
    }
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    void handleSocket(socket, options, freshnessGate, activeControllers);
  });
  server.maxConnections = MAX_OPEN_SOCKET_CONNECTIONS;
  await new Promise<void>((resolveServer, rejectServer) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectServer(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveServer();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.socketPath);
  });
  await chmod(options.socketPath, 0o666);
  return {
    close: async () => {
      closing = true;
      for (const controller of activeControllers) controller.abort();
      for (const socket of openSockets) socket.destroy();
      try {
        await closeServer(server);
      } finally {
        await unlink(options.socketPath).catch(() => undefined);
      }
    }
  };
}

/**
 * runner-stage 시작의 첫 단계에서 이전 비정상 종료가 남긴 socket inode를 없앤다. healthcheck는
 * 별도 probe round-trip을 사용하므로 publish 중 stale inode가 ready로 보이지 않는다.
 */
export async function clearStageFreshnessSocket(socketPath: string): Promise<void> {
  assertSocketPath(socketPath);
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o755 });
  await removeExistingSocket(socketPath);
}

/** healthcheck는 raw tree hash 없이 현재 stager process의 protocol 응답만 확인한다. */
export async function assertStageFreshnessServerReady(socketPath: string, timeoutMs = 1_000): Promise<void> {
  assertSocketPath(socketPath);
  await requestStageProbe(socketPath, assertTimeout(timeoutMs));
}

/** Runner는 raw source를 보지 않고, raw source mount를 가진 stager에게만 새 generation publish를 요청한다. */
export async function requestStageRepublish(socketPath: string, timeoutMs = 30_000): Promise<RunnerGeneration> {
  assertSocketPath(socketPath);
  const response = await requestStageSocket(socketPath, { version: PROTOCOL_VERSION, operation: "republish" }, assertTimeout(timeoutMs));
  const parsed = republishResponseSchema.parse(response);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.generation;
}

export async function inspectStageFreshness(
  options: Pick<StageFreshnessServerOptions, "agentSource" | "projectSource" | "stageRoot">,
  workspace: RunnerWorkspaceReference,
  expected?: StageFreshnessExpectation,
  inspectionOptions: StageFreshnessInspectionOptions = {}
): Promise<StageFreshness> {
  assertInspectionActive(inspectionOptions.signal);
  const reference = validateWorkspaceReference(workspace);
  const generationBefore = await resolveCurrentStageGeneration(options.stageRoot);
  if (expected && !sameRunnerGeneration(generationBefore.generation, expected.generation)) {
    throw new Error("stage_generation_not_current");
  }
  const [sourceWorkspace, stageWorkspace] = await Promise.all([
    resolveSourceWorkspace(options, reference),
    resolveWorkspaceReference(reference, generationBefore.workspaceRoots)
  ]);
  assertInspectionActive(inspectionOptions.signal);
  const stageFingerprintBefore = await fingerprintVerifierWorkspace(stageWorkspace.path, inspectionOptions);
  const sourceFingerprintBefore = await fingerprintVerifierWorkspace(sourceWorkspace.path, inspectionOptions);
  const sourceFingerprintAfter = await fingerprintVerifierWorkspace(sourceWorkspace.path, inspectionOptions);
  const stageFingerprintAfter = await fingerprintVerifierWorkspace(stageWorkspace.path, inspectionOptions);
  const generationAfter = await resolveCurrentStageGeneration(options.stageRoot);
  assertInspectionActive(inspectionOptions.signal);
  if (
    sourceFingerprintBefore !== sourceFingerprintAfter
    || stageFingerprintBefore !== stageFingerprintAfter
    || !sameRunnerGeneration(generationBefore.generation, generationAfter.generation)
  ) {
    throw new Error("source_or_generation_changed_during_freshness_check");
  }
  if (expected && stageFingerprintBefore !== expected.workspaceFingerprint) {
    throw new Error("stage_workspace_fingerprint_mismatch");
  }
  return { generation: generationBefore.generation, sourceFingerprint: sourceFingerprintBefore, stageFingerprint: stageFingerprintBefore };
}

async function handleSocket(
  socket: Socket,
  options: StageFreshnessServerOptions,
  freshnessGate: StageFreshnessRequestGate,
  activeControllers: Set<AbortController>
): Promise<void> {
  socket.setEncoding("utf8");
  let received = "";
  let handled = false;
  const readDeadline = setTimeout(() => socket.destroy(), SERVER_READ_DEADLINE_MS);
  const clearReadDeadline = (): void => clearTimeout(readDeadline);
  socket.once("close", clearReadDeadline);
  const reply = (payload: unknown): void => {
    if (!socket.destroyed && !socket.writableEnded) socket.end(`${JSON.stringify(payload)}\n`);
  };
  const handle = async (): Promise<void> => {
    if (handled) return;
    handled = true;
    clearReadDeadline();
    socket.pause();
    try {
      if (Buffer.byteLength(received, "utf8") > MAX_MESSAGE_BYTES) throw new Error("too_large");
      const request = requestSchema.parse(JSON.parse(received.trim()));
      if (request.operation === "probe") {
        reply({ ok: true, ready: true });
        return;
      }
      const controller = new AbortController();
      const abortForSocketClose = (): void => controller.abort();
      const freshnessDeadline = setTimeout(() => controller.abort(), SERVER_FRESHNESS_DEADLINE_MS);
      activeControllers.add(controller);
      socket.once("close", abortForSocketClose);
      try {
        if (request.operation === "republish") {
          const staged = await awaitAbort(freshnessGate.run(() => stageRunnerWorkspaces({
            agentSource: options.agentSource,
            projectSource: options.projectSource,
            targetRoot: options.stageRoot,
            signal: controller.signal
          })), controller.signal);
          reply({ ok: true, generation: staged.generation });
          return;
        }
        const freshness = await awaitAbort(
          freshnessGate.run(async () => {
            assertInspectionActive(controller.signal);
            return inspectStageFreshness(options, request.workspace, request.expected, { signal: controller.signal });
          }),
          controller.signal
        );
        reply({ ok: true, ...freshness });
      } finally {
        clearTimeout(freshnessDeadline);
        activeControllers.delete(controller);
        socket.off("close", abortForSocketClose);
      }
    } catch (error: unknown) {
      // 상태 코드는 외부 API에만 일반화된다. control socket은 trusted runner/stager
      // 사이의 내부 경계이므로, 경로·credential 없이 재현 가능한 failure code만 전달한다.
      const message = error instanceof Error ? error.message : "stage_freshness_unavailable";
      reply({ ok: false, error: /^[a-z0-9_:-]{1,160}$/u.test(message) ? message : "stage_freshness_unavailable" });
    }
  };
  socket.on("data", (chunk: string) => {
    if (handled) return;
    received += chunk;
    if (Buffer.byteLength(received, "utf8") > MAX_MESSAGE_BYTES || received.includes("\n")) void handle();
  });
  socket.on("end", () => {
    void handle();
  });
  socket.on("error", () => undefined);
}

async function requestStageFreshness(
  socketPath: string,
  workspace: RunnerWorkspaceReference,
  expected: StageFreshnessExpectation,
  timeoutMs: number
): Promise<StageFreshness> {
  validateWorkspaceReference(workspace);
  const response = await requestStageSocket(
    socketPath,
    { version: PROTOCOL_VERSION, operation: "freshness", workspace, expected },
    timeoutMs
  );
  const parsed = freshnessResponseSchema.parse(response);
  if (!parsed.ok) throw new Error(parsed.error);
  return { generation: parsed.generation, sourceFingerprint: parsed.sourceFingerprint, stageFingerprint: parsed.stageFingerprint };
}

async function requestStageProbe(socketPath: string, timeoutMs: number): Promise<void> {
  const response = await requestStageSocket(socketPath, { version: PROTOCOL_VERSION, operation: "probe" }, timeoutMs);
  const parsed = probeResponseSchema.parse(response);
  if (!parsed.ok) throw new Error(parsed.error);
}

function requestStageSocket(socketPath: string, request: unknown, timeoutMs: number): Promise<unknown> {
  return new Promise<unknown>((resolveResult, rejectResult) => {
    let received = "";
    let settled = false;
    const socket = connect(socketPath);
    const deadline = setTimeout(() => finish(() => rejectResult(new Error("timeout"))), timeoutMs);
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      callback();
    };
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (Buffer.byteLength(received, "utf8") > MAX_MESSAGE_BYTES) {
        finish(() => rejectResult(new Error("response_too_large")));
      }
    });
    socket.once("end", () => {
      finish(() => {
        try {
          resolveResult(JSON.parse(received.trim()));
        } catch (error: unknown) {
          rejectResult(error);
        }
      });
    });
    socket.once("error", (error: Error) => finish(() => rejectResult(error)));
  });
}

function awaitAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("stage_freshness_aborted"));
  return new Promise<T>((resolveResult, rejectResult) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => finish(() => rejectResult(new Error("stage_freshness_aborted")));
    signal.addEventListener("abort", onAbort, { once: true });
    void operation.then(
      (result) => finish(() => resolveResult(result)),
      (error: unknown) => finish(() => rejectResult(error))
    );
  });
}

async function resolveSourceWorkspace(
  options: Pick<StageFreshnessServerOptions, "agentSource" | "projectSource">,
  workspace: RunnerWorkspaceReference
): Promise<ResolvedWorkspaceReference> {
  if (workspace.rootKey === "agents") {
    return resolveWorkspaceReference(workspace, { agents: options.agentSource });
  }
  if (workspace.rootKey !== "projects") {
    throw new Error("unsupported_root");
  }
  const segments = workspace.relativePath.split("/");
  // `projects/default`는 초기 단일-project stage의 호환 alias다. 실제 Project는
  // source root 아래 자신의 logical 경로(예: `projects/tetris`)로 freshness를
  // 비교해야 하며, verifier와 stager도 같은 경로를 사용한다.
  if (segments[0] !== "default") {
    return resolveWorkspaceReference({ rootKey: "source", relativePath: workspace.relativePath }, { source: options.projectSource });
  }
  const sourceRelativePath = segments.slice(1).join("/");
  if (!sourceRelativePath) {
    return resolveWorkspaceReference({ rootKey: "source", relativePath: basename(options.projectSource) }, { source: dirname(options.projectSource) });
  }
  return resolveWorkspaceReference({ rootKey: "source", relativePath: sourceRelativePath }, { source: options.projectSource });
}

async function removeExistingSocket(socketPath: string): Promise<void> {
  const existing = await lstat(socketPath).catch(() => undefined);
  if (!existing) return;
  if (!existing.isSocket()) throw new Error("runner stage freshness socket 경로에 socket이 아닌 파일이 있습니다.");
  await unlink(socketPath);
}

function assertAbsolutePath(path: string, label: string): void {
  if (!path || !isAbsolute(path)) throw new Error(`${label}은 절대 경로여야 합니다.`);
}

function assertSocketPath(path: string): void {
  assertAbsolutePath(path, "runner stage freshness socket");
  if (Buffer.byteLength(path, "utf8") > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`runner stage freshness socket 경로는 ${MAX_SOCKET_PATH_BYTES} byte 이하여야 합니다.`);
  }
}

function assertTimeout(timeoutMs: number): number {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new Error("runner stage freshness timeout은 100ms 이상 30000ms 이하여야 합니다.");
  }
  return timeoutMs;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label}은 1 이상 정수여야 합니다.`);
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label}은 0 이상 정수여야 합니다.`);
  return value;
}

function assertInspectionActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("stage_freshness_aborted");
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}
