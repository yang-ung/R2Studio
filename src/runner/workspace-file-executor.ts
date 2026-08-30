import { createHash } from "node:crypto";
import {
  captureVerifierArtifact,
  relativeArtifactPathSchema,
  VerifierArtifactError
} from "../shared/verifier-artifact.js";
import {
  parseRunnerWorkspaceFileVerifierResult,
  type RunnerWorkspaceFileVerifierRequest,
  type RunnerWorkspaceFileVerifierResult
} from "../shared/runner-contract.js";
import { verifierDefinitionDigest } from "../shared/verifier-registry.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference, type WorkspaceRoots } from "../worker/workspace-policy.js";
import { RunnerRequestError } from "./contracts.js";
import { resolveTrustedVerifierWorkspace, type ResolvedVerifierWorkspace } from "./verifier-executor.js";

export interface WorkspaceFileVerifierExecutor {
  execute(input: RunnerWorkspaceFileVerifierRequest, executionOptions?: WorkspaceFileVerifierExecutionOptions): Promise<RunnerWorkspaceFileVerifierResult>;
}

export interface WorkspaceFileVerifierExecutionOptions {
  workspaceRoots?: WorkspaceRoots;
  /** verification_batch target resolver가 정한 canonical stage/candidate workspace다. */
  resolvedWorkspace?: ResolvedVerifierWorkspace;
}

export interface FixedWorkspaceFileVerifierExecutorOptions {
  workspaceRoots: WorkspaceRoots;
}

/**
 * Worker는 artifact manifest용 metadata·realpath·SHA-256을 만들지 않는다. 다만
 * source fingerprint 계산을 위한 tree streaming read는 남아 있으며, runner가 static
 * sanitized stage의 fingerprint를 먼저 고정한 뒤 안전한 상대 artifact를 evidence로 변환한다.
 */
export class FixedWorkspaceFileVerifierExecutor implements WorkspaceFileVerifierExecutor {
  public constructor(private readonly options: FixedWorkspaceFileVerifierExecutorOptions) {}

  public async execute(input: RunnerWorkspaceFileVerifierRequest, executionOptions: WorkspaceFileVerifierExecutionOptions = {}): Promise<RunnerWorkspaceFileVerifierResult> {
    const startedAt = Date.now();
    if (input.verifierDefinitionDigest !== verifierDefinitionDigest(input.verifierKey)) {
      throw new RunnerRequestError(422, "runner workspace file verifier definition digest가 registry와 일치하지 않습니다.");
    }
    if (!relativeArtifactPathSchema.safeParse(input.artifactPath).success) {
      throw new RunnerRequestError(422, "runner artifactPath가 안전한 상대 경로가 아닙니다.");
    }
    const workspace = executionOptions.resolvedWorkspace
      ? await resolveTrustedVerifierWorkspace(executionOptions.resolvedWorkspace)
      : await resolveWorkspaceReference(input.workspace, executionOptions.workspaceRoots ?? this.options.workspaceRoots).catch(() => {
        throw new RunnerRequestError(422, "runner workspace reference가 허용 root의 실제 디렉터리를 가리키지 않습니다.");
      });
    const stagedWorkspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
      throw new RunnerRequestError(422, "runner workspace fingerprint를 계산할 수 없습니다.");
    });
    if (stagedWorkspaceFingerprint !== input.workspaceFingerprint) {
      throw new RunnerRequestError(422, "runner staging workspace가 Worker가 확인한 source revision과 일치하지 않습니다.");
    }

    try {
      const artifact = await captureVerifierArtifact(workspace.path, input.artifactPath);
      return parseRunnerWorkspaceFileVerifierResult({
        outcome: "pass",
        exitCode: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdoutSha256: sha256(""),
        stderrSha256: sha256(""),
        outputExcerpt: `artifact_sha256=${artifact.sha256} bytes=${artifact.byteSize}`,
        artifact
      });
    } catch (error: unknown) {
      if (error instanceof VerifierArtifactError) {
        return fileFailureResult(error.message, startedAt);
      }
      return fileErrorResult(startedAt);
    }
  }
}

function fileFailureResult(message: string, startedAt: number): RunnerWorkspaceFileVerifierResult {
  return parseRunnerWorkspaceFileVerifierResult({
    outcome: "fail",
    exitCode: 1,
    durationMs: Math.max(0, Date.now() - startedAt),
    stdoutSha256: sha256(""),
    stderrSha256: sha256(message),
    outputExcerpt: message,
    artifact: null
  });
}

function fileErrorResult(startedAt: number): RunnerWorkspaceFileVerifierResult {
  const message = "runner가 artifact evidence를 만들지 못했습니다.";
  return parseRunnerWorkspaceFileVerifierResult({
    outcome: "error",
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    stdoutSha256: sha256(""),
    stderrSha256: sha256(message),
    outputExcerpt: message,
    artifact: null
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
