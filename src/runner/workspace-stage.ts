import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, opendir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  RUNNER_STAGE_FORMAT_VERSION,
  stageGenerationContentSha256,
  type RunnerGeneration,
  type StageCurrentPointer,
  type StageGenerationManifest
} from "../shared/runner-generation.js";
import {
  DEFAULT_VERIFIER_WORKSPACE_LIMITS,
  VerifierWorkspaceTraversalBudget,
  assertVerifierWorkspaceLimits,
  fingerprintVerifierWorkspace,
  shouldExcludeVerifierWorkspacePath,
  type VerifierWorkspaceLimits
} from "../shared/verifier-workspace.js";
import {
  STAGE_CURRENT_POINTER_FILE,
  STAGE_GENERATION_MANIFEST_FILE,
  STAGE_GENERATIONS_DIRECTORY,
  STAGE_PUBLISHING_DIRECTORY
} from "./stage-generation.js";

// CI의 overlay filesystem에서도 source fingerprint·copy·재지문이 정상적으로 끝날 수
// 있도록 제한을 둔다. 이 값은 무제한 대기를 허용하는 대신 snapshot 작업 전체를 90초로
// fail-closed 한다.
export const DEFAULT_RUNNER_STAGE_SNAPSHOT_DEADLINE_MS = 90_000;

export interface RunnerWorkspaceStageOptions {
  agentSource: string;
  projectSource: string;
  targetRoot: string;
  limits?: VerifierWorkspaceLimits;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface RunnerWorkspaceStageResult {
  generation: RunnerGeneration;
  agentsFingerprint: string;
  projectsFingerprint: string;
  stagedAgents: number;
  stagedProjectFiles: number;
  excludedEntries: number;
  snapshotEntries: number;
  snapshotBytes: number;
}

export class RunnerWorkspaceStageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RunnerWorkspaceStageError";
  }
}

/**
 * 신뢰된 stager만 raw source를 읽어 완성된 generation을 publish한다. 기존 current
 * generation은 삭제하지 않고 pointer만 rename으로 교체하므로 Runner는 partial tree를
 * 관찰하지 않는다. 이는 source symlink TOCTOU나 host-level tamper proof를 해결하지는 않는다.
 */
export async function stageRunnerWorkspaces(options: RunnerWorkspaceStageOptions): Promise<RunnerWorkspaceStageResult> {
  const limits = stageWorkspaceLimits(options.limits);
  const deadline = stageDeadline(options.deadlineMs ?? DEFAULT_RUNNER_STAGE_SNAPSHOT_DEADLINE_MS);
  const cancellation = createStageCancellation(options.signal, deadline);
  try {
    return await stageRunnerWorkspacesWithinDeadline(options, limits, cancellation);
  } finally {
    cancellation.dispose();
  }
}

async function stageRunnerWorkspacesWithinDeadline(
  options: RunnerWorkspaceStageOptions,
  limits: VerifierWorkspaceLimits,
  cancellation: StageCancellation
): Promise<RunnerWorkspaceStageResult> {
  let publishingPath: string | undefined;
  let published = false;
  try {
    assertStageActive(cancellation);
    const [agentSource, projectSource] = await Promise.all([
      canonicalDirectory(options.agentSource, "runner agent source를 확인할 수 없습니다.", cancellation),
      canonicalDirectory(options.projectSource, "runner project source를 확인할 수 없습니다.", cancellation)
    ]);
    const targetRoot = await prepareTargetRoot(options.targetRoot, [agentSource, projectSource], cancellation);
    const [publishingRoot, generationsRoot] = await Promise.all([
      prepareStageDirectory(targetRoot, STAGE_PUBLISHING_DIRECTORY, cancellation),
      prepareStageDirectory(targetRoot, STAGE_GENERATIONS_DIRECTORY, cancellation)
    ]);
    const generationId = randomUUID();
    publishingPath = join(publishingRoot, generationId);
    const publishedPath = join(generationsRoot, generationId);
    await mkdir(publishingPath, { recursive: false, mode: 0o755 });
    assertStageActive(cancellation);

    const [agentsFingerprintBefore, projectsFingerprintBefore] = await sourceFingerprints(agentSource, projectSource, limits, cancellation);
    const agentsTarget = join(publishingPath, "agents");
    const projectsTarget = join(publishingPath, "projects");
    await Promise.all([
      mkdir(agentsTarget, { recursive: true, mode: 0o755 }),
      mkdir(projectsTarget, { recursive: true, mode: 0o755 })
    ]);
    assertStageActive(cancellation);
    await Promise.all([chmod(agentsTarget, 0o755), chmod(projectsTarget, 0o755)]);

    const counters = { stagedAgents: 0, stagedProjectFiles: 0, excludedEntries: 0 };
    const copyBudget = new VerifierWorkspaceTraversalBudget(limits);
    await copyTree(agentSource, agentsTarget, [], counters, "agents", copyBudget, cancellation);
    // legacy `projects/default` verifier generation을 보존하면서, 실제 Project의
    // logical relativePath(예: tetris)도 같은 generation root에서 해석할 수 있게 한다.
    // 두 copy 모두 동일한 trusted source에서 한 publish transaction 안에 생성된다.
    await copyTree(projectSource, join(projectsTarget, "default"), [], counters, "project", copyBudget, cancellation);
    await copyTree(projectSource, projectsTarget, [], { stagedAgents: 0, stagedProjectFiles: 0, excludedEntries: 0 }, "project", copyBudget, cancellation);
    const copied = copyBudget.snapshot();

    const [agentsFingerprintAfter, projectsFingerprintAfter] = await sourceFingerprints(agentSource, projectSource, limits, cancellation);
    const [stagedAgentsFingerprint, stagedProjectsFingerprint] = await sourceFingerprints(agentsTarget, join(projectsTarget, "default"), limits, cancellation);
    if (
      agentsFingerprintBefore !== agentsFingerprintAfter
      || projectsFingerprintBefore !== projectsFingerprintAfter
      || agentsFingerprintBefore !== stagedAgentsFingerprint
      || projectsFingerprintBefore !== stagedProjectsFingerprint
    ) {
      throw new RunnerWorkspaceStageError("raw source가 generation publish 중 변경되었거나 sanitized stage와 일치하지 않습니다.");
    }
    assertStageActive(cancellation);

    const generation: RunnerGeneration = {
      generationId,
      contentSha256: stageGenerationContentSha256({
        agentsFingerprint: stagedAgentsFingerprint,
        projectsFingerprint: stagedProjectsFingerprint,
        stageFormatVersion: RUNNER_STAGE_FORMAT_VERSION
      }),
      stageFormatVersion: RUNNER_STAGE_FORMAT_VERSION
    };
    const manifest: StageGenerationManifest = {
      version: 1,
      ...generation,
      agentsFingerprint: stagedAgentsFingerprint,
      projectsFingerprint: stagedProjectsFingerprint,
      publishedAt: new Date().toISOString()
    };
    await writeJsonAtomically(join(publishingPath, STAGE_GENERATION_MANIFEST_FILE), manifest, cancellation);

    // generation ID는 UUID이지만 기존 entry가 있으면 overwrite하지 않아 append-only를 유지한다.
    if (await lstat(publishedPath).then(() => true).catch(() => false)) {
      throw new RunnerWorkspaceStageError("동일 generation ID가 이미 publish되어 있습니다.");
    }
    assertStageActive(cancellation);
    await rename(publishingPath, publishedPath);
    published = true;
    const pointer: StageCurrentPointer = { version: 1, ...generation };
    await writeJsonAtomically(join(targetRoot, STAGE_CURRENT_POINTER_FILE), pointer, cancellation);
    return {
      generation,
      agentsFingerprint: stagedAgentsFingerprint,
      projectsFingerprint: stagedProjectsFingerprint,
      ...counters,
      snapshotEntries: copied.entries,
      snapshotBytes: copied.bytes
    };
  } catch (error: unknown) {
    if (!published && publishingPath) await rm(publishingPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    if (cancellation.signal.aborted) throw cancellation.error();
    if (error instanceof RunnerWorkspaceStageError) throw error;
    if (error instanceof Error && error.message.includes("symbolic link")) {
      throw new RunnerWorkspaceStageError("runner staging은 symbolic link를 허용하지 않습니다.");
    }
    if (error instanceof Error && (error.message.includes("항목 수") || error.message.includes("바이트 수"))) {
      throw new RunnerWorkspaceStageError(error.message);
    }
    throw new RunnerWorkspaceStageError("runner workspace generation을 publish하지 못했습니다.");
  }
}

async function sourceFingerprints(
  agentSource: string,
  projectSource: string,
  limits: VerifierWorkspaceLimits,
  cancellation: StageCancellation
): Promise<[string, string]> {
  try {
    const budget = new VerifierWorkspaceTraversalBudget(limits);
    const agentsFingerprint = await fingerprintVerifierWorkspace(agentSource, { signal: cancellation.signal, budget });
    const projectsFingerprint = await fingerprintVerifierWorkspace(projectSource, { signal: cancellation.signal, budget });
    assertStageActive(cancellation);
    return [agentsFingerprint, projectsFingerprint];
  } catch (error: unknown) {
    if (cancellation.signal.aborted) throw cancellation.error();
    if (error instanceof Error && error.message.includes("symbolic link")) {
      throw new RunnerWorkspaceStageError("runner staging은 symbolic link를 허용하지 않습니다.");
    }
    if (error instanceof Error && (error.message.includes("항목 수") || error.message.includes("바이트 수"))) {
      throw new RunnerWorkspaceStageError(error.message);
    }
    // verifier fingerprint가 이미 정규화한 오류만 전달한다. CI stager 실패를 원인 없이
    // 하나로 뭉개면 source 권한·형식·상한 문제를 구분해 복구할 수 없다.
    if (error instanceof Error && error.message.startsWith("verifier workspace")) {
      throw new RunnerWorkspaceStageError(`runner workspace source fingerprint 실패: ${error.message}`);
    }
    throw new RunnerWorkspaceStageError("runner workspace source fingerprint를 계산할 수 없습니다.");
  }
}

async function writeJsonAtomically(path: string, value: unknown, cancellation: StageCancellation): Promise<void> {
  assertStageActive(cancellation);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o644);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    assertStageActive(cancellation);
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function prepareTargetRoot(targetRootValue: string, sources: readonly string[], cancellation: StageCancellation): Promise<string> {
  assertStageActive(cancellation);
  if (!targetRootValue || !isAbsolute(targetRootValue)) {
    throw new RunnerWorkspaceStageError("runner workspace staging target은 절대 경로여야 합니다.");
  }
  const targetRoot = resolve(targetRootValue);
  if (targetRoot === parse(targetRoot).root) {
    throw new RunnerWorkspaceStageError("runner workspace staging target으로 filesystem root를 사용할 수 없습니다.");
  }
  const canonicalTargetCandidate = await canonicalTargetCandidateFor(targetRoot, cancellation);
  if (sources.some((source) => isWithinDirectory(source, canonicalTargetCandidate))) {
    throw new RunnerWorkspaceStageError("runner workspace staging target은 source 밖에 있어야 합니다.");
  }
  await mkdir(targetRoot, { recursive: true, mode: 0o755 });
  assertStageActive(cancellation);
  const details = await lstat(targetRoot).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) {
    throw new RunnerWorkspaceStageError("runner workspace staging target은 symbolic link가 아닌 디렉터리여야 합니다.");
  }
  // Docker Desktop named-volume root는 mount driver가 mode 변경을 거부할 수 있다.
  // root 자체의 mode를 바꾸지 않고, 이 process가 만드는 하위 stage만 명시적으로 제한한다.
  return realpath(targetRoot);
}

async function prepareStageDirectory(targetRoot: string, name: string, cancellation: StageCancellation): Promise<string> {
  assertStageActive(cancellation);
  const candidate = join(targetRoot, name);
  await mkdir(candidate, { recursive: true, mode: 0o755 });
  assertStageActive(cancellation);
  const details = await lstat(candidate).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) {
    throw new RunnerWorkspaceStageError("runner workspace generation directory가 올바르지 않습니다.");
  }
  await chmod(candidate, 0o755);
  return realpath(candidate);
}

async function canonicalTargetCandidateFor(targetRoot: string, cancellation: StageCancellation): Promise<string> {
  const missingSegments: string[] = [];
  let existingPath = targetRoot;
  while (true) {
    try {
      assertStageActive(cancellation);
      const canonicalExistingPath = await realpath(existingPath);
      return resolve(canonicalExistingPath, ...missingSegments);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) {
        throw new RunnerWorkspaceStageError("runner workspace staging target parent를 확인할 수 없습니다.");
      }
      const parent = dirname(existingPath);
      if (parent === existingPath) {
        throw new RunnerWorkspaceStageError("runner workspace staging target parent를 확인할 수 없습니다.");
      }
      missingSegments.unshift(basename(existingPath));
      existingPath = parent;
    }
  }
}

async function canonicalDirectory(path: string, message: string, cancellation: StageCancellation): Promise<string> {
  assertStageActive(cancellation);
  if (!path || !isAbsolute(path)) throw new RunnerWorkspaceStageError(message);
  try {
    const canonicalPath = await realpath(path);
    assertStageActive(cancellation);
    const details = await stat(canonicalPath);
    if (!details.isDirectory()) throw new Error("not-directory");
    return canonicalPath;
  } catch {
    throw new RunnerWorkspaceStageError(message);
  }
}

async function copyTree(
  sourcePath: string,
  targetPath: string,
  relativeSegments: readonly string[],
  counters: { stagedAgents: number; stagedProjectFiles: number; excludedEntries: number },
  sourceKind: "agents" | "project",
  budget: VerifierWorkspaceTraversalBudget,
  cancellation: StageCancellation
): Promise<void> {
  assertStageActive(cancellation);
  const sourceDetails = await lstat(sourcePath).catch(() => {
    throw new RunnerWorkspaceStageError("runner workspace staging source를 읽을 수 없습니다.");
  });
  assertStageActive(cancellation);
  if (sourceDetails.isSymbolicLink()) {
    throw new RunnerWorkspaceStageError(`runner staging은 symbolic link를 허용하지 않습니다: ${relativeSegments.join("/") || "."}`);
  }
  if (sourceDetails.isDirectory()) {
    await mkdir(targetPath, { recursive: true, mode: 0o755 });
    assertStageActive(cancellation);
    await chmod(targetPath, 0o755);
    const entries = await readStageDirectoryEntries(sourcePath, budget, cancellation);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const entrySegments = [...relativeSegments, entry.name];
      if (shouldExcludeVerifierWorkspacePath(entrySegments)) {
        counters.excludedEntries += 1;
        continue;
      }
      await copyTree(join(sourcePath, entry.name), join(targetPath, entry.name), entrySegments, counters, sourceKind, budget, cancellation);
    }
    return;
  }
  if (!sourceDetails.isFile()) {
    throw new RunnerWorkspaceStageError(`runner staging은 일반 파일과 디렉터리만 허용합니다: ${relativeSegments.join("/")}`);
  }
  if (relativeSegments.length === 0) budget.observeEntry();
  budget.observeFile(sourceDetails.size);
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o755 });
  assertStageActive(cancellation);
  await copyRegularFile(sourcePath, targetPath, sourceDetails.size, sourceDetails.mode & 0o111 ? 0o755 : 0o644, cancellation);
  if (sourceKind === "agents") counters.stagedAgents += 1;
  else counters.stagedProjectFiles += 1;
}

async function readStageDirectoryEntries(
  sourcePath: string,
  budget: VerifierWorkspaceTraversalBudget,
  cancellation: StageCancellation
): Promise<Array<{ name: string }>> {
  let directory: Awaited<ReturnType<typeof opendir>> | undefined;
  try {
    directory = await opendir(sourcePath, { encoding: "utf8" });
    const entries: Array<{ name: string }> = [];
    for await (const entry of directory) {
      assertStageActive(cancellation);
      budget.observeEntry();
      entries.push({ name: entry.name });
    }
    return entries;
  } finally {
    await directory?.close().catch(() => undefined);
  }
}

async function copyRegularFile(
  sourcePath: string,
  targetPath: string,
  expectedByteSize: number,
  mode: number,
  cancellation: StageCancellation
): Promise<void> {
  let copied = false;
  try {
    await pipeline(
      createReadStream(sourcePath),
      createWriteStream(targetPath, { flags: "wx", mode }),
      { signal: cancellation.signal }
    );
    assertStageActive(cancellation);
    const copiedDetails = await lstat(targetPath);
    if (!copiedDetails.isFile() || copiedDetails.isSymbolicLink() || copiedDetails.size !== expectedByteSize) {
      throw new RunnerWorkspaceStageError("runner staging source 파일이 복사 중 변경되었습니다.");
    }
    await chmod(targetPath, mode);
    assertStageActive(cancellation);
    copied = true;
  } finally {
    if (!copied) await rm(targetPath, { force: true }).catch(() => undefined);
  }
}

interface StageCancellation {
  signal: AbortSignal;
  error(): RunnerWorkspaceStageError;
  dispose(): void;
}

function createStageCancellation(externalSignal: AbortSignal | undefined, deadlineMs: number): StageCancellation {
  const controller = new AbortController();
  let deadlineExceeded = false;
  const abortForExternalSignal = (): void => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener("abort", abortForExternalSignal, { once: true });
  const timer = setTimeout(() => {
    deadlineExceeded = true;
    controller.abort();
  }, deadlineMs);
  timer.unref();
  return {
    signal: controller.signal,
    error: () => new RunnerWorkspaceStageError(deadlineExceeded
      ? "runner workspace snapshot 제한 시간을 초과했습니다."
      : "runner workspace snapshot이 취소되었습니다."),
    dispose: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abortForExternalSignal);
    }
  };
}

function assertStageActive(cancellation: StageCancellation): void {
  if (cancellation.signal.aborted) throw cancellation.error();
}

function stageWorkspaceLimits(limits: VerifierWorkspaceLimits | undefined): VerifierWorkspaceLimits {
  const resolved = limits ?? DEFAULT_VERIFIER_WORKSPACE_LIMITS;
  try {
    assertVerifierWorkspaceLimits(resolved);
  } catch (error: unknown) {
    throw new RunnerWorkspaceStageError(error instanceof Error ? error.message : "runner workspace snapshot limit이 올바르지 않습니다.");
  }
  return resolved;
}

function stageDeadline(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 10 * 60_000) {
    throw new RunnerWorkspaceStageError("runner workspace snapshot deadline은 1~600000ms 정수여야 합니다.");
  }
  return value;
}

function isWithinDirectory(directory: string, candidatePath: string): boolean {
  const candidateRelativePath = relative(directory, candidatePath);
  return candidateRelativePath === "" || (!candidateRelativePath.startsWith(`..${sep}`) && candidateRelativePath !== ".." && !isAbsolute(candidateRelativePath));
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
