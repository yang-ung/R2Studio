import {
  candidateGenerationPinFromManifest,
  type CandidateExecutionBinding
} from "../shared/candidate-generation.js";
import {
  runnerCandidateReceiptRequestSchema,
  runnerCandidateReceiptSchema,
  type RunnerCandidateReceipt,
  type RunnerCandidateReceiptRequest
} from "../shared/runner-contract.js";
import { sameRunnerGeneration, sameRunnerWorkspaceReference } from "../shared/runner-generation.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference } from "../worker/workspace-policy.js";
import { CandidateWorkspaceManager } from "./candidate-workspace.js";
import { RunnerRequestError } from "./contracts.js";
import { resolveCurrentStageGeneration } from "./stage-generation.js";
import type { StageFreshnessValidator } from "./stage-freshness.js";

export interface CandidateReceiptExecutor {
  resolve(input: RunnerCandidateReceiptRequest): Promise<RunnerCandidateReceipt>;
}

export interface FixedCandidateReceiptExecutorOptions {
  stageRoot: string;
  candidateWorkspaceManager: CandidateWorkspaceManager;
  stageFreshnessValidator: StageFreshnessValidator;
}

/**
 * Candidate execution ID는 Runtime이 제안할 수 있어도 authority가 아니다. 이 resolver는
 * runner-owned sealed manifest를 다시 읽어 full pin을 만들고, Builder일 때만 parent가
 * 지금의 trusted stage/source와 같은지도 확인한다.
 */
export class FixedCandidateReceiptExecutor implements CandidateReceiptExecutor {
  public constructor(private readonly options: FixedCandidateReceiptExecutorOptions) {}

  public async resolve(inputValue: RunnerCandidateReceiptRequest): Promise<RunnerCandidateReceipt> {
    const input = runnerCandidateReceiptRequestSchema.parse(inputValue);
    const manifest = await this.options.candidateWorkspaceManager.resolve(input.executionId).catch(() => {
      throw new RunnerRequestError(422, "sealed candidate receipt를 확인할 수 없습니다.");
    });
    const pin = candidateGenerationPinFromManifest(manifest);
    if (!sameCandidateBinding(pin.binding, input.binding)) {
      throw new RunnerRequestError(422, "sealed candidate producer binding이 Worker claim과 일치하지 않습니다.");
    }
    if (input.requireCurrentParent) await this.assertCurrentParent(pin);
    return runnerCandidateReceiptSchema.parse({ pin });
  }

  private async assertCurrentParent(receipt: RunnerCandidateReceipt["pin"]): Promise<void> {
    const stage = await resolveCurrentStageGeneration(this.options.stageRoot).catch(() => {
      throw new RunnerRequestError(422, "candidate parent current stage를 확인할 수 없습니다.");
    });
    if (!sameRunnerGeneration(stage.generation, receipt.inputGeneration)) {
      throw new RunnerRequestError(422, "candidate parent generation이 current stage와 일치하지 않습니다.");
    }
    if (!sameRunnerWorkspaceReference(receipt.workspace, receipt.inputGeneration.workspace)) {
      throw new RunnerRequestError(422, "candidate workspace가 parent generation workspace와 일치하지 않습니다.");
    }
    const workspace = await resolveWorkspaceReference(receipt.workspace, stage.workspaceRoots).catch(() => {
      throw new RunnerRequestError(422, "candidate parent workspace를 current stage에서 해석할 수 없습니다.");
    });
    const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
      throw new RunnerRequestError(422, "candidate parent workspace fingerprint를 계산할 수 없습니다.");
    });
    if (workspaceFingerprint !== receipt.inputGeneration.workspaceFingerprint) {
      throw new RunnerRequestError(422, "candidate parent workspace fingerprint가 current stage와 일치하지 않습니다.");
    }
    await this.options.stageFreshnessValidator.assertFresh(receipt.workspace, {
      generation: stage.generation,
      workspaceFingerprint
    });
  }
}

function sameCandidateBinding(left: CandidateExecutionBinding, right: CandidateExecutionBinding): boolean {
  return left.issueId === right.issueId
    && left.heartbeatRunId === right.heartbeatRunId
    && left.executionContractRevision === right.executionContractRevision
    && left.executionContractDigest === right.executionContractDigest;
}
