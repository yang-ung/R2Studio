import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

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
  const hash = createHash("sha256");
  throwIfAborted(options.signal);
  await fingerprintPath(hash, workspacePath, [], options.signal);
  throwIfAborted(options.signal);
  return hash.digest("hex");
}

export async function sha256VerifierFile(path: string, options: FingerprintVerifierWorkspaceOptions = {}): Promise<string> {
  const hash = createHash("sha256");
  await hashFile(hash, path, options.signal);
  throwIfAborted(options.signal);
  return hash.digest("hex");
}

async function fingerprintPath(hash: Hash, absolutePath: string, relativeSegments: readonly string[], signal: AbortSignal | undefined): Promise<void> {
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
    const entries = await readDirectoryEntries(absolutePath, signal);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      throwIfAborted(signal);
      const entrySegments = [...relativeSegments, entry.name];
      if (shouldExcludeVerifierWorkspacePath(entrySegments)) continue;
      await fingerprintPath(hash, join(absolutePath, entry.name), entrySegments, signal);
    }
    return;
  }
  if (!details.isFile()) {
    throw new VerifierWorkspaceError(`verifier workspace에는 일반 파일과 디렉터리만 허용합니다: ${logicalPath}`);
  }
  // package script가 직접 실행하는 파일의 권한도 verifier 동작을 바꾸므로 content와
  // 함께 executable 여부만 기록한다. ownership·mtime은 staging 과정에서 달라진다.
  hash.update(`file\0${logicalPath}\0${details.size}\0${details.mode & 0o111 ? "executable" : "regular"}\0`);
  await hashFile(hash, absolutePath, signal);
}

async function readDirectoryEntries(path: string, signal: AbortSignal | undefined): Promise<Array<{ name: string }>> {
  throwIfAborted(signal);
  try {
    const entries = await readdir(path, { withFileTypes: true, encoding: "utf8" });
    throwIfAborted(signal);
    return entries;
  } catch {
    throwIfAborted(signal);
    throw new VerifierWorkspaceError("verifier workspace 디렉터리를 읽을 수 없습니다.");
  }
}

function hashFile(hash: Hash, path: string, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolveHash, rejectHash) => {
    if (signal?.aborted) {
      rejectHash(abortedFingerprintError());
      return;
    }
    const stream = createReadStream(path);
    let settled = false;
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
      hash.update(chunk);
    });
    stream.once("error", (error: unknown) => finish(() => {
      rejectHash(error instanceof VerifierWorkspaceError ? error : new VerifierWorkspaceError("verifier workspace 파일을 읽을 수 없습니다."));
    }));
    stream.once("end", () => finish(resolveHash));
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortedFingerprintError();
}

function abortedFingerprintError(): VerifierWorkspaceError {
  return new VerifierWorkspaceError("verifier workspace fingerprint 제한 시간을 초과했습니다.");
}
