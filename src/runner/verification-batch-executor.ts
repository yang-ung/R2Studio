import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  parseRunnerVerificationBatchResult,
  type RunnerResolvedVerificationTarget,
  type RunnerVerificationBatchCriterion,
  type RunnerVerificationBatchCriterionResult,
  type RunnerVerificationBatchRequest,
  type RunnerVerificationBatchResult,
  type RunnerVerificationTarget
} from "../shared/runner-contract.js";
import {
  sameRunnerWorkspaceReference,
  type RunnerGeneration,
  type RunnerGenerationPin,
  type RunnerWorkspaceReference
} from "../shared/runner-generation.js";
import { VERIFIER_REGISTRY_DIGEST, getVerifierDefinition, verifierDefinitionDigest } from "../shared/verifier-registry.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference } from "../worker/workspace-policy.js";
import { CandidateWorkspaceManager } from "./candidate-workspace.js";
import { CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE } from "./control-plane-verifier-profile.js";
import { RunnerRequestError } from "./contracts.js";
import { resolveCurrentStageGeneration, resolvePinnedStageGeneration, type ResolvedStageGeneration } from "./stage-generation.js";
import type { StageFreshnessValidator } from "./stage-freshness.js";
import type { CommandVerifierExecutor, ResolvedVerifierWorkspace, VerifierImageDigestResolver } from "./verifier-executor.js";
import type { WorkspaceFileVerifierExecutor } from "./workspace-file-executor.js";

export interface VerificationBatchExecutor {
  execute(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult>;
}

export interface FixedVerificationBatchExecutorOptions {
  stageRoot: string;
  stageVolumeName: string;
  candidateVolumeName: string;
  /** stage-only test/legacy embedding은 candidate target을 422로 닫아 둔다. */
  candidateWorkspaceManager?: CandidateWorkspaceManager;
  commandVerifierExecutor: CommandVerifierExecutor;
  verifierImageDigestResolver: VerifierImageDigestResolver;
  workspaceFileVerifierExecutor: WorkspaceFileVerifierExecutor;
  stageFreshnessValidator: StageFreshnessValidator;
}

interface ResolvedBatchVerificationTarget {
  workspace: RunnerWorkspaceReference;
  workspaceFingerprint: string;
  generation: RunnerGeneration;
  resolvedVerificationTarget: RunnerResolvedVerificationTarget;
  verifierWorkspace: ResolvedVerifierWorkspace;
  requiresCurrentStageFreshness: boolean;
}

/**
 * 하나의 trusted runner target을 기준으로 criterion 전체를 실행한다. Worker는 raw
 * workspace path·fingerprint·artifact metadata를 보지 않고, 이 결과 계약만 저장한다.
 */
export class FixedVerificationBatchExecutor implements VerificationBatchExecutor {
  public constructor(private readonly options: FixedVerificationBatchExecutorOptions) {}

  public async execute(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
    const startedAt = new Date();
    this.assertCriteria(input.criteria);
    const target = await this.resolveVerificationTarget(input.verificationTarget);
    const verifierImageDigest = await this.resolveVerifierImageDigest();
    if (target.requiresCurrentStageFreshness) {
      await this.options.stageFreshnessValidator.assertFresh(target.workspace, {
        generation: target.generation,
        workspaceFingerprint: target.workspaceFingerprint
      });
    }

    const requiresControlProfile = input.criteria.some((criterion) => criterion.verifierKey !== "workspace.file.v1");
    const controlProfileResult = requiresControlProfile
      ? await this.executeControlProfileBaseline(target, verifierImageDigest)
      : null;
    const results: RunnerVerificationBatchCriterionResult[] = [];
    for (const criterion of input.criteria) {
      if (criterion.verifierKey === "workspace.file.v1") {
        const result = await this.options.workspaceFileVerifierExecutor.execute({
          verifierKey: criterion.verifierKey,
          verifierDefinitionDigest: criterion.verifierDefinitionDigest,
          artifactPath: criterion.artifactPath,
          workspaceFingerprint: target.workspaceFingerprint,
          workspace: target.workspace
        }, { resolvedWorkspace: target.verifierWorkspace });
        results.push({ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...result });
        continue;
      }
      const definition = getVerifierDefinition(criterion.verifierKey);
      if (!definition || definition.kind !== "command") {
        throw new RunnerRequestError(422, "verification batch에 등록되지 않은 command verifier가 포함되었습니다.");
      }
      // profile baseline 자체가 npm.typecheck.v1의 image-owned fixed typecheck/suite다.
      // Issue가 이 criterion을 명시한 경우 동일 sealed target에서 한 번 더 실행하지 않는다.
      const result = criterion.verifierKey === "npm.typecheck.v1"
        ? controlProfileResult
        : await this.options.commandVerifierExecutor.execute({
          verifierKey: criterion.verifierKey,
          verifierDefinitionDigest: criterion.verifierDefinitionDigest,
          timeoutMs: definition.timeoutMs,
          workspaceFingerprint: target.workspaceFingerprint,
          workspace: target.workspace
        }, { resolvedWorkspace: target.verifierWorkspace, verifierImageDigest });
      if (result === null) throw new RunnerRequestError(422, "command verifier batch에 control-plane baseline이 없습니다.");
      results.push({ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, artifact: null, ...result });
    }

    // current_stage만 raw source/current pointer와의 동등성을 다시 확인한다. historical stage와
    // candidate는 요청 시점에 이미 pin으로 고정되어 있으므로 이후 pointer 이동을 stale로 취급하지 않는다.
    if (target.requiresCurrentStageFreshness) {
      await this.options.stageFreshnessValidator.assertFresh(target.workspace, {
        generation: target.generation,
        workspaceFingerprint: target.workspaceFingerprint
      });
    }
    const artifactManifest = results
      .flatMap((result) => result.artifact ? [result.artifact] : [])
      .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const finishedAt = new Date();
    return parseRunnerVerificationBatchResult({
      requestId: input.requestId,
      registryDigest: VERIFIER_REGISTRY_DIGEST,
      criteriaContractDigest: input.criteriaContractDigest,
      resolvedVerificationTarget: target.resolvedVerificationTarget,
      workspaceFingerprint: target.workspaceFingerprint,
      generation: target.generation,
      controlProfile: requiresControlProfile ? CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE : null,
      controlProfileReceipt: controlProfileResult ? {
        verifierKey: "npm.typecheck.v1",
        verifierDefinitionDigest: verifierDefinitionDigest("npm.typecheck.v1")!,
        workspaceFingerprint: target.workspaceFingerprint,
        generation: target.generation,
        result: controlProfileResult
      } : null,
      environmentFingerprint: {
        runner: "r2studio-runner.v1",
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        registryDigest: VERIFIER_REGISTRY_DIGEST,
        verifierImageDigest
      },
      artifactManifest,
      artifactManifestSha256: sha256(stableJson(artifactManifest)),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      results
    });
  }

  private async resolveVerificationTarget(target: RunnerVerificationTarget): Promise<ResolvedBatchVerificationTarget> {
    if (target.kind === "current_stage") {
      const stage = await resolveCurrentStageGeneration(this.options.stageRoot).catch(() => {
        throw new RunnerRequestError(422, "runner stage current generation을 확인할 수 없습니다.");
      });
      return this.resolveStageTarget(stage, target.workspace, true);
    }
    if (target.kind === "stage_pin") {
      const stage = await resolvePinnedStageGeneration(this.options.stageRoot, target.pin).catch(() => {
        throw new RunnerRequestError(422, "pinned runner stage generation을 확인할 수 없습니다.");
      });
      return this.resolveStageTarget(stage, target.pin.workspace, false, target.pin);
    }
    return this.resolveCandidateTarget(target);
  }

  private async resolveStageTarget(
    stage: ResolvedStageGeneration,
    workspaceReference: RunnerWorkspaceReference,
    requiresCurrentStageFreshness: boolean,
    expectedPin?: RunnerGenerationPin
  ): Promise<ResolvedBatchVerificationTarget> {
    const workspace = await resolveWorkspaceReference(workspaceReference, stage.workspaceRoots).catch(() => {
      throw new RunnerRequestError(422, "runner workspace reference가 selected stage generation의 허용 root를 가리키지 않습니다.");
    });
    const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
      throw new RunnerRequestError(422, "runner staging workspace fingerprint를 계산할 수 없습니다.");
    });
    if (expectedPin && workspaceFingerprint !== expectedPin.workspaceFingerprint) {
      throw new RunnerRequestError(422, "pinned runner generation의 workspace fingerprint가 sealed evidence와 일치하지 않습니다.");
    }
    const pin: RunnerGenerationPin = expectedPin ?? {
      ...stage.generation,
      workspace: workspaceReference,
      workspaceFingerprint
    };
    if (!sameRunnerWorkspaceReference(workspaceReference, pin.workspace)) {
      throw new RunnerRequestError(422, "runner stage target workspace가 resolved pin과 일치하지 않습니다.");
    }
    return {
      workspace: workspaceReference,
      workspaceFingerprint,
      generation: stage.generation,
      resolvedVerificationTarget: { kind: "stage_pin", pin },
      verifierWorkspace: {
        path: workspace.path,
        inputVolumeName: this.options.stageVolumeName,
        inputVolumeSubpath: await stageWorkspaceVolumeSubpath(this.options.stageRoot, workspace.path, stage.generation.generationId)
      },
      requiresCurrentStageFreshness
    };
  }

  private async resolveCandidateTarget(target: Extract<RunnerVerificationTarget, { kind: "candidate" }>): Promise<ResolvedBatchVerificationTarget> {
    if (!this.options.candidateWorkspaceManager) {
      throw new RunnerRequestError(422, "이 runner는 candidate verification target을 제공하지 않습니다.");
    }
    const resolved = await this.options.candidateWorkspaceManager.resolvePinnedWorkspace(target.pin).catch(() => {
      throw new RunnerRequestError(422, "candidate generation pin 또는 sealed workspace를 확인할 수 없습니다.");
    });
    if (!sameRunnerWorkspaceReference(resolved.manifest.workspace, target.pin.workspace)) {
      throw new RunnerRequestError(422, "candidate workspace가 sealed candidate pin과 일치하지 않습니다.");
    }
    const workspaceFingerprint = await fingerprintVerifierWorkspace(resolved.workspacePath).catch(() => {
      throw new RunnerRequestError(422, "candidate verifier workspace fingerprint를 계산할 수 없습니다.");
    });
    if (workspaceFingerprint !== target.pin.workspaceFingerprint) {
      throw new RunnerRequestError(422, "candidate verifier workspace fingerprint가 sealed candidate pin과 일치하지 않습니다.");
    }
    return {
      workspace: target.pin.workspace,
      workspaceFingerprint,
      generation: target.pin.generation,
      resolvedVerificationTarget: { kind: "candidate", pin: target.pin },
      verifierWorkspace: {
        path: resolved.workspacePath,
        inputVolumeName: this.options.candidateVolumeName,
        inputVolumeSubpath: resolved.volumeSubpath
      },
      requiresCurrentStageFreshness: false
    };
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

  /** Issue가 workspace.file만 요청해도 fixed typecheck/profile baseline은 항상 먼저 실행한다. */
  private async executeControlProfileBaseline(target: ResolvedBatchVerificationTarget, verifierImageDigest: string) {
    const definition = getVerifierDefinition("npm.typecheck.v1");
    const definitionDigest = verifierDefinitionDigest("npm.typecheck.v1");
    if (!definition || definition.kind !== "command" || !definitionDigest) {
      throw new RunnerRequestError(422, "control-plane profile baseline registry를 초기화하지 못했습니다.");
    }
    const result = await this.options.commandVerifierExecutor.execute({
      verifierKey: definition.key,
      verifierDefinitionDigest: definitionDigest,
      timeoutMs: definition.timeoutMs,
      workspaceFingerprint: target.workspaceFingerprint,
      workspace: target.workspace
    }, { resolvedWorkspace: target.verifierWorkspace, verifierImageDigest });
    if (result.outcome !== "pass" || result.exitCode !== 0) {
      // command executor가 이미 redaction·크기 상한을 적용한 excerpt만 내보낸다. baseline
      // 실패가 HTTP 422로 축약되면 CI에서 source/permission/typecheck 원인을 복구할 수 없다.
      throw new RunnerRequestError(422, `control-plane verifier profile baseline이 PASS가 아닙니다: ${result.outputExcerpt}`);
    }
    return result;
  }

  private async resolveVerifierImageDigest(): Promise<string> {
    const digest = await this.options.verifierImageDigestResolver.resolveVerifierImageDigest();
    if (!/^[a-f0-9]{64}$/u.test(digest)) {
      throw new RunnerRequestError(422, "runner verifier image digest가 SHA-256 hex가 아닙니다.");
    }
    return digest;
  }
}

async function stageWorkspaceVolumeSubpath(stageRoot: string, workspacePath: string, generationId: string): Promise<string> {
  if (!isAbsolute(stageRoot) || !isAbsolute(workspacePath)) {
    throw new RunnerRequestError(422, "runner stage workspace 경로는 절대 경로여야 합니다.");
  }
  const canonicalStageRoot = await realpath(stageRoot).catch(() => {
    throw new RunnerRequestError(422, "runner stage root를 canonical 경로로 확인할 수 없습니다.");
  });
  const subpath = relative(canonicalStageRoot, workspacePath).split(sep).join("/");
  if (!isSafeVolumeSubpath(subpath) || !subpath.startsWith(`generations/${generationId}/`)) {
    throw new RunnerRequestError(422, "runner workspace가 selected stage generation volume subpath와 일치하지 않습니다.");
  }
  return subpath;
}

function isSafeVolumeSubpath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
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
