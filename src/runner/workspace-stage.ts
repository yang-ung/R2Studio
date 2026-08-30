import { chmod, copyFile, lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { shouldExcludeVerifierWorkspacePath } from "../shared/verifier-workspace.js";

export interface RunnerWorkspaceStageOptions {
  agentSource: string;
  projectSource: string;
  targetRoot: string;
}

export interface RunnerWorkspaceStageResult {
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
 * 신뢰된 staging process만 원본 mount를 읽고, verifier가 볼 volume에는 명시적으로
 * 허용한 일반 source 파일만 남긴다. 이는 secret scanner나 hostile code sandbox가 아니다.
 */
export async function stageRunnerWorkspaces(options: RunnerWorkspaceStageOptions): Promise<RunnerWorkspaceStageResult> {
  const [agentSource, projectSource] = await Promise.all([
    canonicalDirectory(options.agentSource, "runner agent source를 확인할 수 없습니다."),
    canonicalDirectory(options.projectSource, "runner project source를 확인할 수 없습니다.")
  ]);
  const targetRoot = await prepareTargetRoot(options.targetRoot, [agentSource, projectSource]);
  const agentsTarget = join(targetRoot, "agents");
  const projectsTarget = join(targetRoot, "projects");

  await Promise.all([
    rm(agentsTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
    rm(projectsTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  ]);
  await Promise.all([
    mkdir(agentsTarget, { recursive: true, mode: 0o755 }),
    mkdir(projectsTarget, { recursive: true, mode: 0o755 })
  ]);
  await Promise.all([chmod(agentsTarget, 0o755), chmod(projectsTarget, 0o755)]);

  const counters = { stagedAgents: 0, stagedProjectFiles: 0, excludedEntries: 0 };
  await copyTree(agentSource, agentsTarget, [], counters, "agents");
  await copyTree(projectSource, join(projectsTarget, "default"), [], counters, "project");
  return counters;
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
