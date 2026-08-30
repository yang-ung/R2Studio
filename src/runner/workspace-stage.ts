import { randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  RUNNER_STAGE_FORMAT_VERSION,
  stageGenerationContentSha256,
  type RunnerGeneration,
  type StageCurrentPointer,
  type StageGenerationManifest
} from "../shared/runner-generation.js";
import { fingerprintVerifierWorkspace, shouldExcludeVerifierWorkspacePath } from "../shared/verifier-workspace.js";
import {
  STAGE_CURRENT_POINTER_FILE,
  STAGE_GENERATION_MANIFEST_FILE,
  STAGE_GENERATIONS_DIRECTORY,
  STAGE_PUBLISHING_DIRECTORY
} from "./stage-generation.js";

export interface RunnerWorkspaceStageOptions {
  agentSource: string;
  projectSource: string;
  targetRoot: string;
}

export interface RunnerWorkspaceStageResult {
  generation: RunnerGeneration;
  agentsFingerprint: string;
  projectsFingerprint: string;
  stagedAgents: number;
  stagedProjectFiles: number;
  excludedEntries: number;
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
  const [agentSource, projectSource] = await Promise.all([
    canonicalDirectory(options.agentSource, "runner agent source를 확인할 수 없습니다."),
    canonicalDirectory(options.projectSource, "runner project source를 확인할 수 없습니다.")
  ]);
  const targetRoot = await prepareTargetRoot(options.targetRoot, [agentSource, projectSource]);
  const [publishingRoot, generationsRoot] = await Promise.all([
    prepareStageDirectory(targetRoot, STAGE_PUBLISHING_DIRECTORY),
    prepareStageDirectory(targetRoot, STAGE_GENERATIONS_DIRECTORY)
  ]);
  const generationId = randomUUID();
  const publishingPath = join(publishingRoot, generationId);
  const publishedPath = join(generationsRoot, generationId);
  await mkdir(publishingPath, { recursive: false, mode: 0o755 });

  let published = false;
  try {
    const [agentsFingerprintBefore, projectsFingerprintBefore] = await sourceFingerprints(agentSource, projectSource);
    const agentsTarget = join(publishingPath, "agents");
    const projectsTarget = join(publishingPath, "projects");
    await Promise.all([
      mkdir(agentsTarget, { recursive: true, mode: 0o755 }),
      mkdir(projectsTarget, { recursive: true, mode: 0o755 })
    ]);
    await Promise.all([chmod(agentsTarget, 0o755), chmod(projectsTarget, 0o755)]);

    const counters = { stagedAgents: 0, stagedProjectFiles: 0, excludedEntries: 0 };
    await copyTree(agentSource, agentsTarget, [], counters, "agents");
    await copyTree(projectSource, join(projectsTarget, "default"), [], counters, "project");

    const [agentsFingerprintAfter, projectsFingerprintAfter, stagedAgentsFingerprint, stagedProjectsFingerprint] = await Promise.all([
      fingerprintVerifierWorkspace(agentSource),
      fingerprintVerifierWorkspace(projectSource),
      fingerprintVerifierWorkspace(agentsTarget),
      fingerprintVerifierWorkspace(join(projectsTarget, "default"))
    ]).catch(() => {
      throw new RunnerWorkspaceStageError("runner workspace generation fingerprint를 계산할 수 없습니다.");
    });
    if (
      agentsFingerprintBefore !== agentsFingerprintAfter
      || projectsFingerprintBefore !== projectsFingerprintAfter
      || agentsFingerprintBefore !== stagedAgentsFingerprint
      || projectsFingerprintBefore !== stagedProjectsFingerprint
    ) {
      throw new RunnerWorkspaceStageError("raw source가 generation publish 중 변경되었거나 sanitized stage와 일치하지 않습니다.");
    }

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
    await writeJsonAtomically(join(publishingPath, STAGE_GENERATION_MANIFEST_FILE), manifest);

    // generation ID는 UUID이지만 기존 entry가 있으면 overwrite하지 않아 append-only를 유지한다.
    if (await lstat(publishedPath).then(() => true).catch(() => false)) {
      throw new RunnerWorkspaceStageError("동일 generation ID가 이미 publish되어 있습니다.");
    }
    await rename(publishingPath, publishedPath);
    published = true;
    const pointer: StageCurrentPointer = { version: 1, ...generation };
    await writeJsonAtomically(join(targetRoot, STAGE_CURRENT_POINTER_FILE), pointer);
    return { generation, agentsFingerprint: stagedAgentsFingerprint, projectsFingerprint: stagedProjectsFingerprint, ...counters };
  } catch (error: unknown) {
    if (!published) await rm(publishingPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    if (error instanceof RunnerWorkspaceStageError) throw error;
    throw new RunnerWorkspaceStageError("runner workspace generation을 publish하지 못했습니다.");
  }
}

async function sourceFingerprints(agentSource: string, projectSource: string): Promise<[string, string]> {
  try {
    return await Promise.all([
      fingerprintVerifierWorkspace(agentSource),
      fingerprintVerifierWorkspace(projectSource)
    ]);
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("symbolic link")) {
      throw new RunnerWorkspaceStageError("runner staging은 symbolic link를 허용하지 않습니다.");
    }
    throw new RunnerWorkspaceStageError("runner workspace source fingerprint를 계산할 수 없습니다.");
  }
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o644);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function prepareTargetRoot(targetRootValue: string, sources: readonly string[]): Promise<string> {
  if (!targetRootValue || !isAbsolute(targetRootValue)) {
    throw new RunnerWorkspaceStageError("runner workspace staging target은 절대 경로여야 합니다.");
  }
  const targetRoot = resolve(targetRootValue);
  if (targetRoot === parse(targetRoot).root) {
    throw new RunnerWorkspaceStageError("runner workspace staging target으로 filesystem root를 사용할 수 없습니다.");
  }
  const canonicalTargetCandidate = await canonicalTargetCandidateFor(targetRoot);
  if (sources.some((source) => isWithinDirectory(source, canonicalTargetCandidate))) {
    throw new RunnerWorkspaceStageError("runner workspace staging target은 source 밖에 있어야 합니다.");
  }
  await mkdir(targetRoot, { recursive: true, mode: 0o755 });
  const details = await lstat(targetRoot).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) {
    throw new RunnerWorkspaceStageError("runner workspace staging target은 symbolic link가 아닌 디렉터리여야 합니다.");
  }
  // Docker Desktop named-volume root는 mount driver가 mode 변경을 거부할 수 있다.
  // root 자체의 mode를 바꾸지 않고, 이 process가 만드는 하위 stage만 명시적으로 제한한다.
  return realpath(targetRoot);
}

async function prepareStageDirectory(targetRoot: string, name: string): Promise<string> {
  const candidate = join(targetRoot, name);
  await mkdir(candidate, { recursive: true, mode: 0o755 });
  const details = await lstat(candidate).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) {
    throw new RunnerWorkspaceStageError("runner workspace generation directory가 올바르지 않습니다.");
  }
  await chmod(candidate, 0o755);
  return realpath(candidate);
}

async function canonicalTargetCandidateFor(targetRoot: string): Promise<string> {
  const missingSegments: string[] = [];
  let existingPath = targetRoot;
  while (true) {
    try {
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

async function canonicalDirectory(path: string, message: string): Promise<string> {
  if (!path || !isAbsolute(path)) throw new RunnerWorkspaceStageError(message);
  try {
    const canonicalPath = await realpath(path);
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
  sourceKind: "agents" | "project"
): Promise<void> {
  const sourceDetails = await lstat(sourcePath).catch(() => {
    throw new RunnerWorkspaceStageError("runner workspace staging source를 읽을 수 없습니다.");
  });
  if (sourceDetails.isSymbolicLink()) {
    throw new RunnerWorkspaceStageError(`runner staging은 symbolic link를 허용하지 않습니다: ${relativeSegments.join("/") || "."}`);
  }
  if (sourceDetails.isDirectory()) {
    await mkdir(targetPath, { recursive: true, mode: 0o755 });
    await chmod(targetPath, 0o755);
    const entries = await readdir(sourcePath, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const entrySegments = [...relativeSegments, entry.name];
      if (shouldExcludeVerifierWorkspacePath(entrySegments)) {
        counters.excludedEntries += 1;
        continue;
      }
      await copyTree(join(sourcePath, entry.name), join(targetPath, entry.name), entrySegments, counters, sourceKind);
    }
    return;
  }
  if (!sourceDetails.isFile()) {
    throw new RunnerWorkspaceStageError(`runner staging은 일반 파일과 디렉터리만 허용합니다: ${relativeSegments.join("/")}`);
  }
  await mkdir(join(targetPath, ".."), { recursive: true, mode: 0o755 });
  await copyFile(sourcePath, targetPath);
  await chmod(targetPath, sourceDetails.mode & 0o111 ? 0o755 : 0o644);
  if (sourceKind === "agents") counters.stagedAgents += 1;
  else counters.stagedProjectFiles += 1;
}

function isWithinDirectory(directory: string, candidatePath: string): boolean {
  const candidateRelativePath = relative(directory, candidatePath);
  return candidateRelativePath === "" || (!candidateRelativePath.startsWith(`..${sep}`) && candidateRelativePath !== ".." && !isAbsolute(candidateRelativePath));
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
