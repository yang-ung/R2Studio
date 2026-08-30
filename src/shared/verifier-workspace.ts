import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_VERIFIER_WORKSPACE_MAX_ENTRIES = 50_000;
export const DEFAULT_VERIFIER_WORKSPACE_MAX_BYTES = 512 * 1024 * 1024;

export interface VerifierWorkspaceLimits {
  maxEntries: number;
  maxBytes: number;
}

export const DEFAULT_VERIFIER_WORKSPACE_LIMITS: Readonly<VerifierWorkspaceLimits> = Object.freeze({
  maxEntries: DEFAULT_VERIFIER_WORKSPACE_MAX_ENTRIES,
  maxBytes: DEFAULT_VERIFIER_WORKSPACE_MAX_BYTES
});

const FORBIDDEN_DIRECTORY_NAMES = new Set([
  ".aws",
  ".docker",
  ".direnv",
  ".git",
  ".gnupg",
  ".kube",
  ".npm",
  ".r2studio",
  ".r2studio-codex-home",
  ".runner-jobs",
  ".ssh",
  "codex-auth",
  "codex-home",
  "coverage",
  "node_modules"
]);

const FORBIDDEN_FILE_NAMES = new Set([
  ".DS_Store",
  ".netrc",
  ".envrc",
  ".npmrc",
  ".pypirc",
  "credentials.json",
  "id_ed25519",
  "id_rsa",
  "service-account.json"
]);

export class VerifierWorkspaceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "VerifierWorkspaceError";
  }
}

export interface FingerprintVerifierWorkspaceOptions {
  signal?: AbortSignal;
  limits?: VerifierWorkspaceLimits;
  budget?: VerifierWorkspaceTraversalBudget;
}

/**
 * 같은 snapshot에 속한 여러 root가 합산 한도를 우회하지 못하게 traversal마다 공유한다.
 * 파일의 선언 크기와 실제 stream 크기를 모두 대조해 순회 중 성장한 파일을 증거로 삼지 않는다.
 */
export class VerifierWorkspaceTraversalBudget {
  private entries = 0;
  private bytes = 0;

  public constructor(private readonly limits: VerifierWorkspaceLimits = DEFAULT_VERIFIER_WORKSPACE_LIMITS) {
    assertWorkspaceLimits(limits);
  }

  /** 디렉터리 전체를 배열로 읽기 전에 이름마다 소비해 열거 자체를 제한한다. */
  public observeEntry(): void {
    this.consumeEntry();
  }

  public observeFile(byteSize: number): void {
    if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
      throw new VerifierWorkspaceError("verifier workspace 파일 크기가 올바르지 않습니다.");
    }
    if (byteSize > Number.MAX_SAFE_INTEGER - this.bytes || byteSize > this.limits.maxBytes - this.bytes) {
      throw new VerifierWorkspaceError("verifier workspace 바이트 수가 허용 상한을 초과했습니다.");
    }
    this.bytes += byteSize;
  }

  public snapshot(): Readonly<{ entries: number; bytes: number }> {
    return Object.freeze({ entries: this.entries, bytes: this.bytes });
  }

  private consumeEntry(): void {
    this.entries += 1;
    if (this.entries > this.limits.maxEntries) {
      throw new VerifierWorkspaceError("verifier workspace 항목 수가 허용 상한을 초과했습니다.");
    }
  }
}

export function assertVerifierWorkspaceLimits(limits: VerifierWorkspaceLimits): void {
  assertWorkspaceLimits(limits);
}

/**
 * trusted stager와 Worker가 같은 source 집합을 식별하도록 credential·생성물 경로를
 * 일관되게 제외한다. 이 목록은 임의 파일의 비밀을 탐지하는 보안 스캐너가 아니다.
 */
export function shouldExcludeVerifierWorkspacePath(segments: readonly string[]): boolean {
  const name = segments.at(-1);
  if (!name) return false;
  if (segments.some((segment) => FORBIDDEN_DIRECTORY_NAMES.has(segment))) return true;
  if (name === ".env" || name.startsWith(".env.") || FORBIDDEN_FILE_NAMES.has(name)) return true;
  if (/\.(?:key|pem|p12|pfx|log)$/iu.test(name)) return true;
  if (segments[0] === "dist") return true;
  return segments[0] === "web" && segments[1] === "dist";
}

/**
 * runner가 실제 실행할 sanitized source tree의 내용만 SHA-256으로 묶는다.
 * mtime·ownership은 image/staging 과정에서 달라지므로 포함하지 않는다.
 */
export async function fingerprintVerifierWorkspace(workspacePath: string, options: FingerprintVerifierWorkspaceOptions = {}): Promise<string> {
  const budget = workspaceBudgetFor(options);
  const hash = createHash("sha256");
  throwIfAborted(options.signal);
  await fingerprintPath(hash, workspacePath, [], options.signal, budget);
  throwIfAborted(options.signal);
  return hash.digest("hex");
}

export async function sha256VerifierFile(path: string, options: FingerprintVerifierWorkspaceOptions = {}): Promise<string> {
  const hash = createHash("sha256");
  await hashFile(hash, path, options.signal);
  throwIfAborted(options.signal);
  return hash.digest("hex");
}

async function fingerprintPath(
  hash: Hash,
  absolutePath: string,
  relativeSegments: readonly string[],
  signal: AbortSignal | undefined,
  budget: VerifierWorkspaceTraversalBudget
): Promise<void> {
  throwIfAborted(signal);
  let details: Awaited<ReturnType<typeof lstat>>;
  try {
    details = await lstat(absolutePath);
  } catch {
    throwIfAborted(signal);
    throw new VerifierWorkspaceError("verifier workspace 내용을 읽을 수 없습니다.");
  }
  throwIfAborted(signal);
  const logicalPath = relativeSegments.join("/");
  if (details.isSymbolicLink()) {
    throw new VerifierWorkspaceError(`verifier workspace의 symbolic link는 허용하지 않습니다: ${logicalPath || "."}`);
  }
  if (details.isDirectory()) {
    hash.update(`directory\0${logicalPath}\0`);
    const entries = await readDirectoryEntries(absolutePath, signal, budget);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      throwIfAborted(signal);
      const entrySegments = [...relativeSegments, entry.name];
      if (shouldExcludeVerifierWorkspacePath(entrySegments)) continue;
      await fingerprintPath(hash, join(absolutePath, entry.name), entrySegments, signal, budget);
    }
    return;
  }
  if (!details.isFile()) {
    throw new VerifierWorkspaceError(`verifier workspace에는 일반 파일과 디렉터리만 허용합니다: ${logicalPath}`);
  }
  if (relativeSegments.length === 0) budget.observeEntry();
  // package script가 직접 실행하는 파일의 권한도 verifier 동작을 바꾸므로 content와
  // 함께 executable 여부만 기록한다. ownership·mtime은 staging 과정에서 달라진다.
  budget.observeFile(details.size);
  hash.update(`file\0${logicalPath}\0${details.size}\0${details.mode & 0o111 ? "executable" : "regular"}\0`);
  await hashFile(hash, absolutePath, signal, details.size);
}

async function readDirectoryEntries(
  path: string,
  signal: AbortSignal | undefined,
  budget: VerifierWorkspaceTraversalBudget
): Promise<Array<{ name: string }>> {
  throwIfAborted(signal);
  let directory: Awaited<ReturnType<typeof opendir>> | undefined;
  try {
    directory = await opendir(path, { encoding: "utf8" });
    const entries: Array<{ name: string }> = [];
    for await (const entry of directory) {
      throwIfAborted(signal);
      budget.observeEntry();
      entries.push({ name: entry.name });
    }
    return entries;
  } catch (error: unknown) {
    throwIfAborted(signal);
    if (error instanceof VerifierWorkspaceError) throw error;
    throw new VerifierWorkspaceError("verifier workspace 디렉터리를 읽을 수 없습니다.");
  } finally {
    await directory?.close().catch(() => undefined);
  }
}

function hashFile(hash: Hash, path: string, signal: AbortSignal | undefined, expectedByteSize?: number): Promise<void> {
  return new Promise((resolveHash, rejectHash) => {
    if (signal?.aborted) {
      rejectHash(abortedFingerprintError());
      return;
    }
    const stream = createReadStream(path);
    let settled = false;
    let streamedBytes = 0;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => {
      stream.destroy(abortedFingerprintError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: Buffer) => {
      if (signal?.aborted) {
        stream.destroy(abortedFingerprintError());
        return;
      }
      streamedBytes += chunk.byteLength;
      if (expectedByteSize !== undefined && streamedBytes > expectedByteSize) {
        stream.destroy(new VerifierWorkspaceError("verifier workspace 파일이 순회 중 변경되었습니다."));
        return;
      }
      hash.update(chunk);
    });
    stream.once("error", (error: unknown) => finish(() => {
      rejectHash(error instanceof VerifierWorkspaceError ? error : new VerifierWorkspaceError("verifier workspace 파일을 읽을 수 없습니다."));
    }));
    stream.once("end", () => finish(() => {
      if (expectedByteSize !== undefined && streamedBytes !== expectedByteSize) {
        rejectHash(new VerifierWorkspaceError("verifier workspace 파일이 순회 중 변경되었습니다."));
        return;
      }
      resolveHash();
    }));
  });
}

function workspaceBudgetFor(options: FingerprintVerifierWorkspaceOptions): VerifierWorkspaceTraversalBudget {
  if (options.budget && options.limits) {
    throw new VerifierWorkspaceError("verifier workspace fingerprint에는 budget 또는 limits 중 하나만 지정할 수 있습니다.");
  }
  return options.budget ?? new VerifierWorkspaceTraversalBudget(options.limits);
}

function assertWorkspaceLimits(limits: VerifierWorkspaceLimits): void {
  if (!Number.isSafeInteger(limits.maxEntries) || limits.maxEntries < 1) {
    throw new VerifierWorkspaceError("verifier workspace 최대 항목 수는 양의 안전한 정수여야 합니다.");
  }
  if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1) {
    throw new VerifierWorkspaceError("verifier workspace 최대 바이트 수는 양의 안전한 정수여야 합니다.");
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortedFingerprintError();
}

function abortedFingerprintError(): VerifierWorkspaceError {
  return new VerifierWorkspaceError("verifier workspace fingerprint 제한 시간을 초과했습니다.");
}
