import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";

export const WORKSPACE_ROOTS_ENV = "R2STUDIO_WORKSPACE_ROOTS_JSON";
export const DEFAULT_WORKSPACE_ROOT_KEY = "agents";

export type WorkspacePolicyErrorCode =
  | "ROOTS_JSON_INVALID"
  | "ROOTS_SHAPE_INVALID"
  | "ROOT_KEY_INVALID"
  | "ROOT_PATH_INVALID"
  | "REFERENCE_INVALID"
  | "RELATIVE_PATH_ABSOLUTE"
  | "RELATIVE_PATH_TRAVERSAL"
  | "RELATIVE_PATH_BACKSLASH"
  | "ROOT_UNKNOWN"
  | "ROOT_UNAVAILABLE"
  | "ROOT_NOT_DIRECTORY"
  | "PATH_UNAVAILABLE"
  | "PATH_NOT_DIRECTORY"
  | "SYMLINK_ESCAPE"
  | "PATH_CREATION_FAILED";

export class WorkspacePolicyError extends Error {
  public constructor(public readonly code: WorkspacePolicyErrorCode, message: string) {
    super(message);
    this.name = "WorkspacePolicyError";
  }
}

export interface WorkspaceReference {
  rootKey: string;
  relativePath: string;
}

export type WorkspaceRoots = Readonly<Record<string, string>>;

export interface ResolvedWorkspaceReference {
  rootKey: string;
  relativePath: string;
  rootPath: string;
  path: string;
}

export function defaultWorkspaceRoots(cwd = process.cwd()): WorkspaceRoots {
  return Object.freeze({ [DEFAULT_WORKSPACE_ROOT_KEY]: resolve(cwd, "runtime", "agents") });
}

export function loadWorkspaceRoots(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  cwd = process.cwd()
): WorkspaceRoots {
  const serialized = environment[WORKSPACE_ROOTS_ENV];
  return serialized === undefined ? defaultWorkspaceRoots(cwd) : parseWorkspaceRoots(serialized);
}

export function parseWorkspaceRoots(serialized: string): WorkspaceRoots {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new WorkspacePolicyError("ROOTS_JSON_INVALID", `${WORKSPACE_ROOTS_ENV}는 JSON 객체여야 합니다.`);
  }
  if (!isRecord(parsed)) {
    throw new WorkspacePolicyError("ROOTS_SHAPE_INVALID", `${WORKSPACE_ROOTS_ENV}는 root key와 절대 경로의 객체여야 합니다.`);
  }

  const roots: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [rootKey, rootPath] of Object.entries(parsed)) {
    assertRootKey(rootKey);
    if (typeof rootPath !== "string" || rootPath.length === 0 || rootPath.includes("\0") || !isFilesystemAbsolute(rootPath)) {
      throw new WorkspacePolicyError("ROOT_PATH_INVALID", `workspace root '${rootKey}'는 비어 있지 않은 절대 경로여야 합니다.`);
    }
    roots[rootKey] = rootPath;
  }
  return Object.freeze(roots);
}

export function validateWorkspaceReference(input: unknown): WorkspaceReference {
  if (!isRecord(input) || !hasExactKeys(input, ["relativePath", "rootKey"])) {
    throw new WorkspacePolicyError("REFERENCE_INVALID", "workspace reference는 rootKey와 relativePath만 포함해야 합니다.");
  }
  const rootKey = input.rootKey;
  const relativePath = input.relativePath;
  if (typeof rootKey !== "string") {
    throw new WorkspacePolicyError("ROOT_KEY_INVALID", "workspace rootKey는 문자열이어야 합니다.");
  }
  assertRootKey(rootKey);
  if (typeof relativePath !== "string" || relativePath.length === 0 || relativePath.includes("\0")) {
    throw new WorkspacePolicyError("REFERENCE_INVALID", "workspace relativePath는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (relativePath.includes("\\")) {
    throw new WorkspacePolicyError("RELATIVE_PATH_BACKSLASH", "workspace relativePath에 역슬래시를 사용할 수 없습니다.");
  }
  if (isFilesystemAbsolute(relativePath)) {
    throw new WorkspacePolicyError("RELATIVE_PATH_ABSOLUTE", "workspace relativePath는 절대 경로일 수 없습니다.");
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new WorkspacePolicyError("RELATIVE_PATH_TRAVERSAL", "workspace relativePath에 상위 경로(..)를 사용할 수 없습니다.");
  }
  if (segments.some((segment) => segment.length === 0 || segment === ".")) {
    throw new WorkspacePolicyError("REFERENCE_INVALID", "workspace relativePath에는 빈 경로나 현재 경로(.)를 사용할 수 없습니다.");
  }
  return { rootKey, relativePath };
}

export async function resolveWorkspaceReference(
  reference: WorkspaceReference | unknown,
  roots: WorkspaceRoots = loadWorkspaceRoots()
): Promise<ResolvedWorkspaceReference> {
  const validated = validateWorkspaceReference(reference);
  const rootPath = await resolveCanonicalRoot(validated.rootKey, roots);
  const candidate = resolve(rootPath, validated.relativePath);
  assertContained(rootPath, candidate, "SYMLINK_ESCAPE", "workspace 경로가 허용 root 밖으로 벗어났습니다.");

  const canonicalPath = await canonicalExistingDirectory(candidate, "PATH_UNAVAILABLE", "PATH_NOT_DIRECTORY", "workspace 경로를 확인할 수 없습니다.");
  assertContained(rootPath, canonicalPath, "SYMLINK_ESCAPE", "workspace symbolic link가 허용 root 밖을 가리킵니다.");
  return { ...validated, rootPath, path: canonicalPath };
}

export async function ensureWorkspaceReference(
  reference: WorkspaceReference | unknown,
  roots: WorkspaceRoots = loadWorkspaceRoots()
): Promise<ResolvedWorkspaceReference> {
  const validated = validateWorkspaceReference(reference);
  const rootPath = await resolveCanonicalRoot(validated.rootKey, roots);
  let currentPath = rootPath;
  for (const segment of validated.relativePath.split("/")) {
    const candidate = resolve(currentPath, segment);
    assertContained(rootPath, candidate, "SYMLINK_ESCAPE", "workspace 생성 경로가 허용 root 밖으로 벗어났습니다.");
    currentPath = await ensureContainedDirectory(rootPath, candidate);
  }
  return { ...validated, rootPath, path: currentPath };
}

function assertRootKey(rootKey: string): void {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(rootKey)) {
    throw new WorkspacePolicyError("ROOT_KEY_INVALID", "workspace rootKey는 소문자 영숫자, 하이픈, 밑줄만 사용할 수 있습니다.");
  }
}

function isFilesystemAbsolute(value: string): boolean {
  return isAbsolute(value) || posix.isAbsolute(value) || win32.isAbsolute(value);
}

async function resolveCanonicalRoot(rootKey: string, roots: WorkspaceRoots): Promise<string> {
  const configuredPath = roots[rootKey];
  if (typeof configuredPath !== "string") {
    throw new WorkspacePolicyError("ROOT_UNKNOWN", `허용되지 않은 workspace rootKey입니다: ${rootKey}`);
  }
  if (configuredPath.length === 0 || configuredPath.includes("\0") || !isFilesystemAbsolute(configuredPath)) {
    throw new WorkspacePolicyError("ROOT_PATH_INVALID", `workspace root '${rootKey}' 설정이 올바른 절대 경로가 아닙니다.`);
  }
  return canonicalExistingDirectory(configuredPath, "ROOT_UNAVAILABLE", "ROOT_NOT_DIRECTORY", `workspace root '${rootKey}'를 확인할 수 없습니다.`);
}

async function canonicalExistingDirectory(
  path: string,
  unavailableCode: "ROOT_UNAVAILABLE" | "PATH_UNAVAILABLE",
  nonDirectoryCode: "ROOT_NOT_DIRECTORY" | "PATH_NOT_DIRECTORY",
  unavailableMessage: string
): Promise<string> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(path);
  } catch {
    throw new WorkspacePolicyError(unavailableCode, unavailableMessage);
  }
  let details: Awaited<ReturnType<typeof stat>>;
  try {
    details = await stat(canonicalPath);
  } catch {
    throw new WorkspacePolicyError(unavailableCode, unavailableMessage);
  }
  if (!details.isDirectory()) {
    throw new WorkspacePolicyError(nonDirectoryCode, `${path}는 디렉터리가 아닙니다.`);
  }
  return canonicalPath;
}

async function ensureContainedDirectory(rootPath: string, candidate: string): Promise<string> {
  try {
    const details = await lstat(candidate);
    if (!details.isDirectory() && !details.isSymbolicLink()) {
      throw new WorkspacePolicyError("PATH_NOT_DIRECTORY", `${candidate}는 디렉터리가 아닙니다.`);
    }
  } catch (error: unknown) {
    if (error instanceof WorkspacePolicyError) throw error;
    if (!isMissingPathError(error)) {
      throw new WorkspacePolicyError("PATH_CREATION_FAILED", `${candidate} 경로를 검사할 수 없습니다.`);
    }
    try {
      await mkdir(candidate);
    } catch (mkdirError: unknown) {
      if (!isAlreadyExistsError(mkdirError)) {
        throw new WorkspacePolicyError("PATH_CREATION_FAILED", `${candidate} 디렉터리를 만들 수 없습니다.`);
      }
    }
  }
  const canonicalPath = await canonicalExistingDirectory(candidate, "PATH_UNAVAILABLE", "PATH_NOT_DIRECTORY", `${candidate} 경로를 확인할 수 없습니다.`);
  assertContained(rootPath, canonicalPath, "SYMLINK_ESCAPE", "workspace symbolic link가 허용 root 밖을 가리킵니다.");
  return canonicalPath;
}

function assertContained(rootPath: string, candidatePath: string, code: "SYMLINK_ESCAPE", message: string): void {
  const difference = relative(rootPath, candidatePath);
  if (difference === "" || (!difference.startsWith(`..${sep}`) && difference !== ".." && !isFilesystemAbsolute(difference))) return;
  throw new WorkspacePolicyError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length && actual.every((key, index) => key === sortedExpected[index]);
}

function isMissingPathError(error: unknown): boolean {
  return isNodeErrorWithCode(error, "ENOENT");
}

function isAlreadyExistsError(error: unknown): boolean {
  return isNodeErrorWithCode(error, "EEXIST");
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === code;
}
