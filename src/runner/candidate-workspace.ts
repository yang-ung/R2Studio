import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  rename,
  rm
} from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  candidateChangeManifestSha256,
  candidateGenerationContentSha256,
  candidateGenerationPinFromManifest,
  candidateGenerationPinSchema,
  candidateGenerationManifestSchema,
  CANDIDATE_GENERATION_FORMAT_VERSION,
  candidateWorkspaceExecutionRequestSchema,
  candidateWorkspaceScopeSha256,
  isCandidateChangePathAllowed,
  normalizeCandidateWorkspaceScope,
  sameCandidateGenerationPin,
  type CandidateChange,
  type CandidateGenerationManifest,
  type CandidateGenerationPin,
  type CandidateWorkspaceExecutionRequest
} from "../shared/candidate-generation.js";
import { sameRunnerWorkspaceReference } from "../shared/runner-generation.js";
import {
  DEFAULT_VERIFIER_WORKSPACE_LIMITS,
  VerifierWorkspaceTraversalBudget,
  assertVerifierWorkspaceLimits,
  fingerprintVerifierWorkspace,
  shouldExcludeVerifierWorkspacePath,
  type VerifierWorkspaceLimits
} from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference } from "../worker/workspace-policy.js";
import { resolvePinnedStageGeneration } from "./stage-generation.js";

const CANDIDATE_PUBLISHING_DIRECTORY = ".publishing";
const CANDIDATE_GENERATIONS_DIRECTORY = "candidates";
const CANDIDATE_MANIFEST_FILE = "candidate.v2.json";

export interface CandidateWorkspaceManagerOptions {
  stageRoot: string;
  candidateRoot: string;
  limits?: VerifierWorkspaceLimits;
}

export interface CandidateWorkspaceWriter {
  /** 이 callback은 runner가 고정한 candidate 경로만 받으며, 외부 요청에서 온 argv/env/path를 전달하지 않는다. */
  write(workspacePath: string): Promise<void>;
}

export interface CandidateWorkspaceResult {
  manifest: CandidateGenerationManifest;
}

interface CandidateFileState {
  sha256: string;
  byteSize: number;
  executable: boolean;
}

interface CandidateTree {
  files: Map<string, CandidateFileState>;
  directories: string[];
  fingerprint: string;
}

export class CandidateWorkspaceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CandidateWorkspaceError";
  }
}

/**
 * stage generation은 항상 읽기 전용 입력으로 취급하고, writer 결과는 candidate volume의
 * publish tree로만 남긴다. 이 primitive는 아직 provider 실행기나 Worker API를 열지 않는다.
 */
export class CandidateWorkspaceManager {
  private readonly limits: VerifierWorkspaceLimits;

  public constructor(private readonly options: CandidateWorkspaceManagerOptions) {
    if (!options.stageRoot || !isAbsolute(options.stageRoot)) throw new Error("candidate workspace stage root는 절대 경로여야 합니다.");
    if (!options.candidateRoot || !isAbsolute(options.candidateRoot)) throw new Error("candidate workspace root는 절대 경로여야 합니다.");
    if (resolve(options.candidateRoot) === parse(resolve(options.candidateRoot)).root) throw new Error("candidate workspace root에 filesystem root를 사용할 수 없습니다.");
    this.limits = options.limits ?? DEFAULT_VERIFIER_WORKSPACE_LIMITS;
    assertVerifierWorkspaceLimits(this.limits);
  }

  public async assertAvailable(): Promise<void> {
    await this.prepareCandidateRoot();
  }

  public async create(requestValue: CandidateWorkspaceExecutionRequest, writer: CandidateWorkspaceWriter): Promise<CandidateWorkspaceResult> {
    const request = candidateWorkspaceExecutionRequestSchema.parse(requestValue);
    const candidateRoot = await this.prepareCandidateRoot();
    const stage = await resolvePinnedStageGeneration(this.options.stageRoot, request.inputGeneration).catch(() => {
      throw new CandidateWorkspaceError("candidate input generation을 확인할 수 없습니다.");
    });
    if (!sameRunnerWorkspaceReference(request.workspace, request.inputGeneration.workspace)) {
      throw new CandidateWorkspaceError("candidate workspace가 input generation pin과 일치하지 않습니다.");
    }
    const inputWorkspace = await resolveWorkspaceReference(request.workspace, stage.workspaceRoots).catch(() => {
      throw new CandidateWorkspaceError("candidate workspace reference가 input generation 안에서 해석되지 않습니다.");
    });
    const inputFingerprint = await fingerprintVerifierWorkspace(inputWorkspace.path, { limits: this.limits }).catch(() => {
      throw new CandidateWorkspaceError("candidate input workspace fingerprint를 계산할 수 없습니다.");
    });
    if (inputFingerprint !== request.inputGeneration.workspaceFingerprint) {
      throw new CandidateWorkspaceError("candidate input generation의 workspace fingerprint가 pin과 일치하지 않습니다.");
    }

    const publishingRoot = await ensurePrivateDirectory(candidateRoot, CANDIDATE_PUBLISHING_DIRECTORY);
    const generationsRoot = await ensurePrivateDirectory(candidateRoot, CANDIDATE_GENERATIONS_DIRECTORY);
    const publishingPath = join(publishingRoot, request.executionId);
    const publishedPath = join(generationsRoot, request.executionId);
    if (await exists(publishingPath) || await exists(publishedPath)) {
      throw new CandidateWorkspaceError("동일 execution ID의 candidate generation이 이미 존재합니다.");
    }

    try {
      await mkdir(publishingPath, { recursive: false, mode: 0o700 });
      const candidateWorkspace = join(publishingPath, "workspace");
      await copyCandidateTree(inputWorkspace.path, candidateWorkspace, this.limits);
      await writer.write(candidateWorkspace);

      const [baseTree, candidateTree] = await Promise.all([
        collectCandidateTree(inputWorkspace.path, this.limits),
        collectCandidateTree(candidateWorkspace, this.limits)
      ]);
      const changes = collectChanges(baseTree.files, candidateTree.files, request);
      if (changes.length === 0) throw new CandidateWorkspaceError("candidate writer가 검증 가능한 파일 변경을 만들지 않았습니다.");

      const normalizedScope = normalizeCandidateWorkspaceScope(request.scope);
      const scopeSha256 = candidateWorkspaceScopeSha256(normalizedScope);
      const changeManifestSha256 = candidateChangeManifestSha256(changes);
      const manifest = candidateGenerationManifestSchema.parse({
        version: CANDIDATE_GENERATION_FORMAT_VERSION,
        executionId: request.executionId,
        binding: request.binding,
        inputGeneration: request.inputGeneration,
        workspace: request.workspace,
        scope: normalizedScope,
        scopeSha256,
        generation: {
          generationId: request.executionId,
          contentSha256: candidateGenerationContentSha256({
            binding: request.binding,
            inputGeneration: request.inputGeneration,
            workspace: request.workspace,
            scopeSha256,
            workspaceFingerprint: candidateTree.fingerprint,
            changeManifestSha256
          }),
          stageFormatVersion: 1
        },
        workspaceFingerprint: candidateTree.fingerprint,
        changeManifestSha256,
        changes,
        publishedAt: new Date().toISOString()
      });
      await writeJsonAtomically(join(publishingPath, CANDIDATE_MANIFEST_FILE), manifest);
      await rename(publishingPath, publishedPath);
      await sealCandidateTree(publishedPath);
      return { manifest };
    } catch (error: unknown) {
      const cleanup = await Promise.allSettled([
        rm(publishingPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
        rm(publishedPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      ]);
      const cleanupFailures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (cleanupFailures.length > 0) {
        throw new AggregateError([error, ...cleanupFailures.map((failure) => failure.reason)], "candidate publish 실패 뒤 cleanup을 완료하지 못했습니다.");
      }
      if (error instanceof CandidateWorkspaceError) throw error;
      throw new CandidateWorkspaceError("candidate workspace를 publish하지 못했습니다.");
    }
  }

  public async resolve(executionId: string): Promise<CandidateGenerationManifest> {
    const parsedExecutionId = candidateWorkspaceExecutionRequestSchema.shape.executionId.parse(executionId);
    const root = await this.prepareCandidateRoot();
    const candidatePath = await canonicalChildDirectory(await ensurePrivateDirectory(root, CANDIDATE_GENERATIONS_DIRECTORY), parsedExecutionId);
    const parsedManifest = candidateGenerationManifestSchema.safeParse(await readCandidateJson(join(candidatePath, CANDIDATE_MANIFEST_FILE)));
    if (!parsedManifest.success) {
      throw new CandidateWorkspaceError("candidate generation manifest 형식이 현재 sealed format과 일치하지 않습니다.");
    }
    const manifest = parsedManifest.data;
    if (manifest.executionId !== parsedExecutionId || manifest.generation.generationId !== parsedExecutionId) {
      throw new CandidateWorkspaceError("candidate generation manifest ID가 경로와 일치하지 않습니다.");
    }
    const workspace = await canonicalChildDirectory(candidatePath, "workspace");
    const fingerprint = await collectCandidateTree(workspace, this.limits).then((tree) => tree.fingerprint).catch(() => {
      throw new CandidateWorkspaceError("candidate generation workspace fingerprint를 계산할 수 없습니다.");
    });
    if (fingerprint !== manifest.workspaceFingerprint) {
      throw new CandidateWorkspaceError("candidate generation workspace fingerprint가 manifest와 일치하지 않습니다.");
    }
    const scopeSha256 = candidateWorkspaceScopeSha256(manifest.scope);
    if (scopeSha256 !== manifest.scopeSha256) {
      throw new CandidateWorkspaceError("candidate generation scope digest가 manifest와 일치하지 않습니다.");
    }
    const changeManifestSha256 = candidateChangeManifestSha256(manifest.changes);
    if (changeManifestSha256 !== manifest.changeManifestSha256) {
      throw new CandidateWorkspaceError("candidate generation change manifest digest가 일치하지 않습니다.");
    }
    const expectedContentSha256 = candidateGenerationContentSha256({
      binding: manifest.binding,
      inputGeneration: manifest.inputGeneration,
      workspace: manifest.workspace,
      scopeSha256,
      workspaceFingerprint: fingerprint,
      changeManifestSha256
    });
    if (expectedContentSha256 !== manifest.generation.contentSha256) {
      throw new CandidateWorkspaceError("candidate generation content digest가 manifest와 일치하지 않습니다.");
    }
    return manifest;
  }

  /**
   * 다음 verifier 단계는 ID만으로 candidate를 선택하지 않는다. sealed manifest를 다시
   * 검증하고 요청 pin 전체와 일치할 때만 candidate workspace를 사용할 수 있다.
   */
  public async resolvePinned(expectedValue: CandidateGenerationPin): Promise<CandidateGenerationManifest> {
    const parsedExpected = candidateGenerationPinSchema.safeParse(expectedValue);
    if (!parsedExpected.success) {
      throw new CandidateWorkspaceError("candidate generation pin 형식이 올바르지 않습니다.");
    }
    const expected = parsedExpected.data;
    const manifest = await this.resolve(expected.executionId);
    const actual = candidateGenerationPinFromManifest(manifest);
    if (!sameCandidateGenerationPin(actual, expected)) {
      throw new CandidateWorkspaceError("candidate generation pin이 sealed manifest와 일치하지 않습니다.");
    }
    return manifest;
  }

  private async prepareCandidateRoot(): Promise<string> {
    const candidateRoot = resolve(this.options.candidateRoot);
    await mkdir(candidateRoot, { recursive: true, mode: 0o700 });
    const details = await lstat(candidateRoot).catch(() => undefined);
    if (!details?.isDirectory() || details.isSymbolicLink()) {
      throw new CandidateWorkspaceError("candidate workspace root는 symbolic link가 아닌 directory여야 합니다.");
    }
    return realpath(candidateRoot);
  }
}

function collectChanges(
  before: ReadonlyMap<string, CandidateFileState>,
  after: ReadonlyMap<string, CandidateFileState>,
  request: CandidateWorkspaceExecutionRequest
): CandidateChange[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  const changes: CandidateChange[] = [];
  for (const path of [...paths].sort()) {
    const previous = before.get(path);
    const next = after.get(path);
    if (previous && next && sameFileState(previous, next)) continue;
    if (!isCandidateChangePathAllowed(path, request.scope)) {
      throw new CandidateWorkspaceError(`candidate 변경이 허용 scope 밖에 있습니다: ${path}`);
    }
    if (shouldExcludeVerifierWorkspacePath(path.split("/"))) {
      throw new CandidateWorkspaceError(`candidate 변경이 제외된 민감 경로에 있습니다: ${path}`);
    }
    if (next && next.byteSize > 10 * 1024 * 1024) {
      throw new CandidateWorkspaceError(`candidate 변경 파일이 10 MiB 제한을 초과했습니다: ${path}`);
    }
    if (!previous && next) changes.push({ kind: "added", path, after: next });
    else if (previous && !next) changes.push({ kind: "deleted", path, before: previous });
    else if (previous && next) changes.push({ kind: "modified", path, before: previous, after: next });
  }
  return changes;
}

function sameFileState(left: CandidateFileState, right: CandidateFileState): boolean {
  return left.sha256 === right.sha256 && left.byteSize === right.byteSize && left.executable === right.executable;
}

async function copyCandidateTree(source: string, destination: string, limits: VerifierWorkspaceLimits): Promise<void> {
  const budget = new VerifierWorkspaceTraversalBudget(limits);
  await copyCandidatePath(source, destination, [], budget);
}

async function copyCandidatePath(
  source: string,
  destination: string,
  segments: readonly string[],
  budget: VerifierWorkspaceTraversalBudget
): Promise<void> {
  const details = await lstat(source).catch(() => {
    throw new CandidateWorkspaceError("candidate input workspace를 읽을 수 없습니다.");
  });
  if (details.isSymbolicLink()) throw new CandidateWorkspaceError(`candidate input에 symbolic link가 있습니다: ${segments.join("/") || "."}`);
  if (details.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    const entries = await readDirectoryEntries(source, budget);
    for (const entry of entries) {
      const childSegments = [...segments, entry];
      if (shouldExcludeVerifierWorkspacePath(childSegments)) {
        throw new CandidateWorkspaceError(`candidate input에 제외된 경로가 있습니다: ${childSegments.join("/")}`);
      }
      await copyCandidatePath(join(source, entry), join(destination, entry), childSegments, budget);
    }
    return;
  }
  if (!details.isFile()) throw new CandidateWorkspaceError(`candidate input에는 일반 파일과 directory만 허용합니다: ${segments.join("/")}`);
  budget.observeFile(details.size);
  await mkdir(resolve(destination, ".."), { recursive: true, mode: 0o700 });
  await copyFile(source, destination);
  await chmod(destination, details.mode & 0o111 ? 0o700 : 0o600);
}

async function collectCandidateTree(root: string, limits: VerifierWorkspaceLimits): Promise<CandidateTree> {
  const budget = new VerifierWorkspaceTraversalBudget(limits);
  const files = new Map<string, CandidateFileState>();
  const directories: string[] = [];
  await collectCandidatePath(root, [], files, directories, budget);
  const normalizedFiles = [...files.entries()].sort(([left], [right]) => left.localeCompare(right));
  const fingerprint = sha256(stableJson({
    directories: [...directories].sort(),
    files: normalizedFiles.map(([path, state]) => ({ path, ...state }))
  }));
  return { files, directories, fingerprint };
}

async function collectCandidatePath(
  absolutePath: string,
  segments: readonly string[],
  files: Map<string, CandidateFileState>,
  directories: string[],
  budget: VerifierWorkspaceTraversalBudget
): Promise<void> {
  const details = await lstat(absolutePath).catch(() => {
    throw new CandidateWorkspaceError("candidate workspace 내용을 읽을 수 없습니다.");
  });
  const logicalPath = segments.join("/");
  if (details.isSymbolicLink()) throw new CandidateWorkspaceError(`candidate workspace는 symbolic link를 허용하지 않습니다: ${logicalPath || "."}`);
  if (details.isDirectory()) {
    directories.push(logicalPath || ".");
    const entries = await readDirectoryEntries(absolutePath, budget);
    for (const entry of entries) {
      const childSegments = [...segments, entry];
      if (shouldExcludeVerifierWorkspacePath(childSegments)) {
        throw new CandidateWorkspaceError(`candidate workspace에 제외된 민감 경로가 있습니다: ${childSegments.join("/")}`);
      }
      await collectCandidatePath(join(absolutePath, entry), childSegments, files, directories, budget);
    }
    return;
  }
  if (!details.isFile()) throw new CandidateWorkspaceError(`candidate workspace에는 일반 파일과 directory만 허용합니다: ${logicalPath}`);
  budget.observeFile(details.size);
  files.set(logicalPath, {
    sha256: await sha256File(absolutePath, details.size),
    byteSize: details.size,
    executable: (details.mode & 0o111) !== 0
  });
}

async function sealCandidateTree(root: string): Promise<void> {
  const details = await lstat(root).catch(() => {
    throw new CandidateWorkspaceError("candidate publish tree를 seal할 수 없습니다.");
  });
  if (details.isSymbolicLink()) throw new CandidateWorkspaceError("candidate publish tree에 symbolic link가 있습니다.");
  if (details.isDirectory()) {
    const directory = await opendir(root, { encoding: "utf8" }).catch(() => {
      throw new CandidateWorkspaceError("candidate publish tree를 seal할 수 없습니다.");
    });
    try {
      const entries: string[] = [];
      for await (const entry of directory) entries.push(entry.name);
      for (const entry of entries.sort()) await sealCandidateTree(join(root, entry));
    } finally {
      await directory.close().catch(() => undefined);
    }
    // candidate root은 runner만 mount하는 volume 아래에 있고, future collector/GC가
    // 정해진 execution subtree를 회수해야 한다. 파일은 immutable-like mode로 seal하되
    // directory 자체는 trusted runner가 recovery할 수 있게 private writable로 둔다.
    await chmod(root, 0o700);
    return;
  }
  if (!details.isFile()) throw new CandidateWorkspaceError("candidate publish tree에 지원되지 않는 filesystem entry가 있습니다.");
  await chmod(root, details.mode & 0o111 ? 0o500 : 0o400);
}

async function ensurePrivateDirectory(root: string, name: string): Promise<string> {
  const candidate = resolve(root, name);
  assertWithin(root, candidate);
  await mkdir(candidate, { recursive: true, mode: 0o700 });
  const details = await lstat(candidate).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) throw new CandidateWorkspaceError("candidate workspace metadata directory가 올바르지 않습니다.");
  await chmod(candidate, 0o700);
  const canonical = await realpath(candidate);
  assertWithin(root, canonical);
  return canonical;
}

async function canonicalChildDirectory(root: string, name: string): Promise<string> {
  const candidate = resolve(root, name);
  assertWithin(root, candidate);
  const details = await lstat(candidate).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) throw new CandidateWorkspaceError("candidate workspace directory를 확인할 수 없습니다.");
  const canonical = await realpath(candidate);
  assertWithin(root, canonical);
  return canonical;
}

async function readDirectoryEntries(path: string, budget: VerifierWorkspaceTraversalBudget): Promise<string[]> {
  const directory = await opendir(path, { encoding: "utf8" }).catch(() => {
    throw new CandidateWorkspaceError("candidate workspace directory를 읽을 수 없습니다.");
  });
  try {
    const entries: string[] = [];
    for await (const entry of directory) {
      budget.observeEntry();
      entries.push(entry.name);
    }
    return entries.sort();
  } finally {
    await directory.close().catch(() => undefined);
  }
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, path);
  } catch (error: unknown) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readCandidateJson(path: string): Promise<unknown> {
  const details = await lstat(path).catch(() => undefined);
  if (!details?.isFile() || details.isSymbolicLink() || details.size > 2 * 1024 * 1024) {
    throw new CandidateWorkspaceError("candidate generation manifest를 읽을 수 없습니다.");
  }
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new CandidateWorkspaceError("candidate generation manifest를 읽을 수 없습니다.");
  }
}

async function sha256File(path: string, expectedSize: number): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    let bytes = 0;
    stream.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > expectedSize) {
        stream.destroy(new CandidateWorkspaceError("candidate 파일이 검사 중 변경되었습니다."));
        return;
      }
      hash.update(chunk);
    });
    stream.once("error", () => rejectHash(new CandidateWorkspaceError("candidate 파일 내용을 읽을 수 없습니다.")));
    stream.once("end", () => {
      if (bytes !== expectedSize) {
        rejectHash(new CandidateWorkspaceError("candidate 파일이 검사 중 변경되었습니다."));
        return;
      }
      resolveHash(hash.digest("hex"));
    });
  });
}

function assertWithin(root: string, candidate: string): void {
  const difference = relative(root, candidate);
  if (difference === "" || (!difference.startsWith(`..${sep}`) && difference !== ".." && !isAbsolute(difference))) return;
  throw new CandidateWorkspaceError("candidate workspace 경로가 root 밖을 가리킵니다.");
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true).catch(() => false);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new CandidateWorkspaceError("candidate workspace evidence에는 JSON 호환 값만 사용할 수 있습니다.");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
