import { createHash } from "node:crypto";
import { arch, platform } from "node:os";
import {
  parseRunnerVerificationBatchResult,
  type RunnerVerificationBatchCriterion,
  type RunnerVerificationBatchCriterionResult,
  type RunnerVerificationBatchRequest,
  type RunnerVerificationBatchResult
} from "../shared/runner-contract.js";
import { VERIFIER_REGISTRY_DIGEST, getVerifierDefinition, verifierDefinitionDigest } from "../shared/verifier-registry.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference, type WorkspaceRoots } from "../worker/workspace-policy.js";
import { RunnerRequestError } from "./contracts.js";
import type { StageFreshnessValidator } from "./stage-freshness.js";
import type { CommandVerifierExecutor } from "./verifier-executor.js";
import type { WorkspaceFileVerifierExecutor } from "./workspace-file-executor.js";

export interface VerificationBatchExecutor {
  execute(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult>;
}

export interface FixedVerificationBatchExecutorOptions {
  workspaceRoots: WorkspaceRoots;
  commandVerifierExecutor: CommandVerifierExecutor;
  workspaceFileVerifierExecutor: WorkspaceFileVerifierExecutor;
  stageFreshnessValidator: StageFreshnessValidator;
}

/**
 * 하나의 trusted runner stage를 기준으로 criterion 전체를 실행한다. Worker는 raw
 * workspace path·fingerprint·artifact metadata를 보지 않고, 이 결과 계약만 저장한다.
 */
export class FixedVerificationBatchExecutor implements VerificationBatchExecutor {
  public constructor(private readonly options: FixedVerificationBatchExecutorOptions) {}

  public async execute(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
    const startedAt = new Date();
    this.assertCriteria(input.criteria);
    const workspace = await resolveWorkspaceReference(input.workspace, this.options.workspaceRoots).catch(() => {
      throw new RunnerRequestError(422, "runner workspace reference가 허용 root의 실제 디렉터리를 가리키지 않습니다.");
    });
    const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
      throw new RunnerRequestError(422, "runner staging workspace fingerprint를 계산할 수 없습니다.");
    });
    await this.options.stageFreshnessValidator.assertFresh(input.workspace, workspaceFingerprint);
    const results: RunnerVerificationBatchCriterionResult[] = [];
    for (const criterion of input.criteria) {
      if (criterion.verifierKey === "workspace.file.v1") {
        const result = await this.options.workspaceFileVerifierExecutor.execute({
          verifierKey: criterion.verifierKey,
          verifierDefinitionDigest: criterion.verifierDefinitionDigest,
          artifactPath: criterion.artifactPath,
          workspaceFingerprint,
          workspace: input.workspace
        });
        results.push({ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...result });
        continue;
      }
      const definition = getVerifierDefinition(criterion.verifierKey);
      if (!definition || definition.kind !== "command") {
        throw new RunnerRequestError(422, "verification batch에 등록되지 않은 command verifier가 포함되었습니다.");
      }
      const result = await this.options.commandVerifierExecutor.execute({
        verifierKey: criterion.verifierKey,
        verifierDefinitionDigest: criterion.verifierDefinitionDigest,
        timeoutMs: definition.timeoutMs,
        workspaceFingerprint,
        workspace: input.workspace
      });
      results.push({ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, artifact: null, ...result });
    }
    // batch 중 원본 source가 바뀌면 static stage의 결과를 현재 source evidence로
    // 승격하지 않는다. Worker는 source를 mount하지 않으므로 trusted stager만 확인한다.
    await this.options.stageFreshnessValidator.assertFresh(input.workspace, workspaceFingerprint);
    const artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const finishedAt = new Date();
    return parseRunnerVerificationBatchResult({
      requestId: input.requestId,
      registryDigest: VERIFIER_REGISTRY_DIGEST,
      criteriaContractDigest: input.criteriaContractDigest,
      workspaceFingerprint,
      environmentFingerprint: {
        runner: "r2studio-runner.v1",
        node: process.version,
        platform: platform(),
        arch: arch(),
        registryDigest: VERIFIER_REGISTRY_DIGEST
      },
      artifactManifest,
      artifactManifestSha256: sha256(stableJson(artifactManifest)),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      results
    });
  }

  private assertCriteria(criteria: readonly RunnerVerificationBatchCriterion[]): void {
    for (const criterion of criteria) {
      const definition = getVerifierDefinition(criterion.verifierKey);
      if (!definition) throw new RunnerRequestError(422, "verification batch에 등록되지 않은 verifier key가 포함되었습니다.");
      if (verifierDefinitionDigest(definition.key) !== criterion.verifierDefinitionDigest) {
        throw new RunnerRequestError(422, "verification batch verifier definition digest가 source-controlled registry와 일치하지 않습니다.");
      }
      if ((definition.kind === "workspace_file") !== (criterion.verifierKey === "workspace.file.v1")) {
        throw new RunnerRequestError(422, "verification batch verifier kind가 registry와 일치하지 않습니다.");
      }
    }
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("verification batch evidence에는 JSON 호환 값만 사용할 수 있습니다.");
}
