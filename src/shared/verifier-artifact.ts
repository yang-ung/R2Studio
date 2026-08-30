import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, win32 } from "node:path";
import { z } from "zod";

export const MAX_VERIFIER_ARTIFACT_BYTES = 10 * 1024 * 1024;

export const relativeArtifactPathSchema = z.string().trim().min(1).max(500).superRefine((value, context) => {
  const segments = value.split("/");
  if (value.includes("\0") || isFilesystemAbsolute(value) || value.includes("\\") || segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    context.addIssue({ code: "custom", message: "artifactPath는 workspace 기준의 안전한 상대 경로여야 합니다." });
  }
});

export const artifactManifestEntrySchema = z.object({
  relativePath: relativeArtifactPathSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: z.number().int().nonnegative().max(MAX_VERIFIER_ARTIFACT_BYTES),
  mediaType: z.string().min(1).max(128),
  resolvedPathHash: z.string().regex(/^[a-f0-9]{64}$/)
}).strict();

export type ArtifactManifestEntry = z.infer<typeof artifactManifestEntrySchema>;

export class VerifierArtifactError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "VerifierArtifactError";
  }
}

/**
 * artifact manifest용 metadata·realpath·SHA-256은 Worker가 만들지 않고 trusted
 * runner가 이미 검증한 stage에서만 확인한다. 모든 파일시스템 오류를 정규화해 host
 * 절대 경로가 evidence에 섞이지 않게 한다.
 */
export async function captureVerifierArtifact(workspacePath: string, artifactPath: string): Promise<ArtifactManifestEntry> {
  const candidate = resolve(workspacePath, artifactPath);
  const candidateRelativePath = relative(workspacePath, candidate);
  if (!isContainedRelativePath(candidateRelativePath)) {
    throw new VerifierArtifactError("artifact 경로가 workspace 밖을 가리킵니다.");
  }

  let candidateStat: Awaited<ReturnType<typeof lstat>>;
  try {
    candidateStat = await lstat(candidate);
  } catch {
    throw new VerifierArtifactError("artifact 파일을 확인할 수 없습니다.");
  }
  if (candidateStat.isSymbolicLink()) {
    throw new VerifierArtifactError("symbolic link artifact는 완료 근거로 허용하지 않습니다.");
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(candidate);
  } catch {
    throw new VerifierArtifactError("artifact 파일을 확인할 수 없습니다.");
  }
  const resolvedRelativePath = relative(workspacePath, resolvedTarget);
  if (!isContainedRelativePath(resolvedRelativePath)) {
    throw new VerifierArtifactError("artifact realpath가 workspace 밖을 가리킵니다.");
  }

  let targetStat: Awaited<ReturnType<typeof stat>>;
  try {
    targetStat = await stat(resolvedTarget);
  } catch {
    throw new VerifierArtifactError("artifact 파일을 확인할 수 없습니다.");
  }
  if (!targetStat.isFile()) {
    throw new VerifierArtifactError("artifact는 일반 파일이어야 합니다.");
  }
  if (targetStat.size > MAX_VERIFIER_ARTIFACT_BYTES) {
    throw new VerifierArtifactError(`artifact가 ${MAX_VERIFIER_ARTIFACT_BYTES} byte 제한을 초과합니다.`);
  }

  return artifactManifestEntrySchema.parse({
    relativePath: resolvedRelativePath,
    sha256: await hashFile(resolvedTarget),
    byteSize: targetStat.size,
    mediaType: mediaTypeFor(resolvedRelativePath),
    // stage 절대 경로는 job·host마다 달라 evidence provenance로 안정적이지 않다.
    // canonical workspace 내 논리 경로만 해시해 raw host path를 계약 밖에 둔다.
    resolvedPathHash: sha256(`workspace-relative:${resolvedRelativePath}`)
  });
}

function isFilesystemAbsolute(value: string): boolean {
  return isAbsolute(value) || posix.isAbsolute(value) || win32.isAbsolute(value);
}

function isContainedRelativePath(value: string): boolean {
  return value.length > 0 && value !== ".." && !value.startsWith("../") && !value.startsWith(`..${win32.sep}`) && !isFilesystemAbsolute(value);
}

async function hashFile(path: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk: Buffer) => hash.update(chunk));
    stream.once("error", () => rejectHash(new VerifierArtifactError("artifact 내용을 읽을 수 없습니다.")));
    stream.once("end", () => resolveHash(hash.digest("hex")));
  });
}

function mediaTypeFor(path: string): string {
  const extension = path.split(".").at(-1)?.toLocaleLowerCase("en-US");
  if (extension === "json") return "application/json";
  if (extension === "md") return "text/markdown";
  if (extension === "txt" || extension === "log") return "text/plain";
  if (extension === "xml") return "application/xml";
  if (extension === "html") return "text/html";
  return "application/octet-stream";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
