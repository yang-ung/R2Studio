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
import { resolveWorkspaceReference } from "../worker/workspace-policy.js";
import { RunnerRequestError } from "./contracts.js";
import type { StageFreshnessValidator } from "./stage-freshness.js";
import { sameRunnerWorkspaceReference } from "../shared/runner-generation.js";
import { resolveCurrentStageGeneration, resolvePinnedStageGeneration } from "./stage-generation.js";
import { CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE } from "./control-plane-verifier-profile.js";
import type { CommandVerifierExecutor } from "./verifier-executor.js";
import type { WorkspaceFileVerifierExecutor } from "./workspace-file-executor.js";

export interface VerificationBatchExecutor {
  execute(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult>;
}

export interface FixedVerificationBatchExecutorOptions {
  stageRoot: string;
  commandVerifierExecutor: CommandVerifierExecutor;
  workspaceFileVerifierExecutor: WorkspaceFileVerifierExecutor;
  stageFreshnessValidator: StageFreshnessValidator;
}

/**
 * 하나의 trusted runner generation을 기준으로 criterion 전체를 실행한다. Worker는 raw
 * workspace path·fingerprint·artifact metadata를 보지 않고, 이 결과 계약만 저장한다.
 */
export class FixedVerificationBatchExecutor implements VerificationBatchExecutor {
  public constructor(private readonly options: FixedVerificationBatchExecutorOptions) {}

  public async execute(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
    const startedAt = new Date();
    this.assertCriteria(input.criteria);
    if (input.pinnedGeneration && !sameRunnerWorkspaceReference(input.workspace, input.pinnedGeneration.workspace)) {
      throw new RunnerRequestError(422, "pinned runner generation은 Builder가 검증한 logical workspace와 다른 경로에서 실행할 수 없습니다.");
    }
    const stage = await (input.pinnedGeneration
      ? resolvePinnedStageGeneration(this.options.stageRoot, input.pinnedGeneration)
      : resolveCurrentStageGeneration(this.options.stageRoot)
    ).catch(() => {
      throw new RunnerRequestError(422, "runner stage generation을 확인할 수 없습니다.");
    });
    const workspace = await resolveWorkspaceReference(input.workspace, stage.workspaceRoots).catch(() => {
      throw new RunnerRequestError(422, "runner workspace reference가 허용 root의 실제 디렉터리를 가리키지 않습니다.");
    });
    const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
      throw new RunnerRequestError(422, "runner staging workspace fingerprint를 계산할 수 없습니다.");
    });
    if (input.pinnedGeneration) {
      if (workspaceFingerprint !== input.pinnedGeneration.workspaceFingerprint) {
        throw new RunnerRequestError(422, "pinned runner generation의 workspace fingerprint가 저장된 evidence와 일치하지 않습니다.");
      }
    } else {
      await this.options.stageFreshnessValidator.assertFresh(input.workspace, { generation: stage.generation, workspaceFingerprint });
    }
    const controlProfileResult = await this.executeControlProfileBaseline(input.workspace, workspaceFingerprint, stage.workspaceRoots, stage.generation);
    const results: RunnerVerificationBatchCriterionResult[] = [];
    for (const criterion of input.criteria) {
      if (criterion.verifierKey === "workspace.file.v1") {
        const result = await this.options.workspaceFileVerifierExecutor.execute({
          verifierKey: criterion.verifierKey,
          verifierDefinitionDigest: criterion.verifierDefinitionDigest,
          artifactPath: criterion.artifactPath,
          workspaceFingerprint,
          workspace: input.workspace
        }, { workspaceRoots: stage.workspaceRoots });
        results.push({ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...result });
        continue;
      }
      const definition = getVerifierDefinition(criterion.verifierKey);
      if (!definition || definition.kind !== "command") {
        throw new RunnerRequestError(422, "verification batch에 등록되지 않은 command verifier가 포함되었습니다.");
      }
      // profile baseline 자체가 npm.typecheck.v1의 image-owned fixed typecheck/suite다.
      // Issue가 이 criterion을 명시한 경우 동일 generation에서 한 번 더 실행하지 않고 receipt를 재사용한다.
      const result = criterion.verifierKey === "npm.typecheck.v1"
        ? controlProfileResult
        : await this.options.commandVerifierExecutor.execute({
          verifierKey: criterion.verifierKey,
          verifierDefinitionDigest: criterion.verifierDefinitionDigest,
          timeoutMs: definition.timeoutMs,
          workspaceFingerprint,
          workspace: input.workspace
        }, {
          workspaceRoots: stage.workspaceRoots,
          stageRoot: this.options.stageRoot,
          stageGeneration: stage.generation
        });
      results.push({ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, artifact: null, ...result });
    }
    // Builder batch 중 current pointer 또는 raw source가 바뀌면 결과를 current evidence로
    // 승격하지 않는다. Reviewer는 이미 pinned generation만 재현하므로 raw source를 읽지 않는다.
    if (!input.pinnedGeneration) {
      await this.options.stageFreshnessValidator.assertFresh(input.workspace, { generation: stage.generation, workspaceFingerprint });
    }
    const artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const finishedAt = new Date();
    return parseRunnerVerificationBatchResult({
      requestId: input.requestId,
      registryDigest: VERIFIER_REGISTRY_DIGEST,
      criteriaContractDigest: input.criteriaContractDigest,
      workspaceFingerprint,
      generation: stage.generation,
      controlProfile: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE,
      controlProfileReceipt: {
        verifierKey: "npm.typecheck.v1",
        verifierDefinitionDigest: verifierDefinitionDigest("npm.typecheck.v1")!,
        workspaceFingerprint,
        generation: stage.generation,
        result: controlProfileResult
      },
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

  /**
 * Issue가 workspace.file만 요청해도 fixed typecheck/profile baseline은 항상 먼저 실행한다.
 * 그렇지 않으면 source-controlled criterion 선택이 command evaluator 전체를 우회할 수 있다.
   */
  private async executeControlProfileBaseline(
    workspace: RunnerVerificationBatchRequest["workspace"],
    workspaceFingerprint: string,
    workspaceRoots: Record<string, string>,
    generation: RunnerVerificationBatchResult["generation"]
  ) {
    const definition = getVerifierDefinition("npm.typecheck.v1");
    const definitionDigest = verifierDefinitionDigest("npm.typecheck.v1");
    if (!definition || definition.kind !== "command" || !definitionDigest) {
      throw new RunnerRequestError(422, "control-plane profile baseline registry를 초기화하지 못했습니다.");
    }
    const result = await this.options.commandVerifierExecutor.execute({
      verifierKey: definition.key,
      verifierDefinitionDigest: definitionDigest,
      timeoutMs: definition.timeoutMs,
      workspaceFingerprint,
      workspace
    }, {
      workspaceRoots,
      stageRoot: this.options.stageRoot,
      stageGeneration: generation
    });
    if (result.outcome !== "pass" || result.exitCode !== 0) {
      throw new RunnerRequestError(422, "control-plane verifier profile baseline이 PASS가 아닙니다.");
    }
    return result;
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
