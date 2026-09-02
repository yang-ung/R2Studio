import {
  runnerCandidateWriterRequestSchema,
  type RunnerCandidateReceipt,
  type RunnerCandidateWriterRequest
} from "../shared/runner-contract.js";
import { CandidateWorkspaceManager } from "./candidate-workspace.js";
import { FixedCandidateReceiptExecutor, type CandidateReceiptExecutor } from "./candidate-receipt.js";
import { resolveCurrentStageGeneration } from "./stage-generation.js";
import { resolveWorkspaceReference } from "../worker/workspace-policy.js";
import { fingerprintVerifierWorkspace } from "../shared/verifier-workspace.js";
import type { StageFreshnessValidator } from "./stage-freshness.js";

/** provider는 runner가 만든 private publish workspace만 받고, HTTP 요청의 경로·명령·비밀값은 받지 않는다. */
export interface CandidateWriterProvider {
  assertAvailable(): Promise<void>;
  writeCandidate(input: { workspacePath: string; instruction: string; maxRuntimeSeconds: number }): Promise<void>;
}

export interface CandidateWriterExecutor {
  create(input: RunnerCandidateWriterRequest): Promise<RunnerCandidateReceipt>;
  assertAvailable(): Promise<void>;
}

export interface FixedCandidateWriterExecutorOptions {
  candidateWorkspaceManager: CandidateWorkspaceManager;
  candidateReceiptExecutor: CandidateReceiptExecutor;
  provider: CandidateWriterProvider;
  maxRuntimeSeconds: number;
  stageRoot: string;
  stageFreshnessValidator: StageFreshnessValidator;
}

/**
 * writer의 실제 sandbox/provider는 이 adapter 뒤에만 연결한다. seal 전에 provider가
 * 실패하면 CandidateWorkspaceManager가 publishing tree를 제거하므로 receipt는 발급되지 않는다.
 */
export class FixedCandidateWriterExecutor implements CandidateWriterExecutor {
  public constructor(private readonly options: FixedCandidateWriterExecutorOptions) {}

  public async assertAvailable(): Promise<void> {
    await this.options.candidateWorkspaceManager.assertAvailable();
    await this.options.provider.assertAvailable();
  }

  public async create(inputValue: RunnerCandidateWriterRequest): Promise<RunnerCandidateReceipt> {
    const input = runnerCandidateWriterRequestSchema.parse(inputValue);
    if (!Number.isInteger(this.options.maxRuntimeSeconds) || this.options.maxRuntimeSeconds < 1 || this.options.maxRuntimeSeconds > 7_200) {
      throw new Error("candidate writer runtime 제한이 올바르지 않습니다.");
    }
    const stage = await resolveCurrentStageGeneration(this.options.stageRoot);
    const workspace = await resolveWorkspaceReference(input.workspace, stage.workspaceRoots);
    const workspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path);
    await this.options.stageFreshnessValidator.assertFresh(input.workspace, { generation: stage.generation, workspaceFingerprint });
    const { instruction, ...request } = input;
    await this.options.candidateWorkspaceManager.create({
      ...request,
      inputGeneration: { ...stage.generation, workspace: input.workspace, workspaceFingerprint }
    }, {
      write: (workspacePath) => this.options.provider.writeCandidate({
        workspacePath,
        instruction,
        // execution contract maximum은 Runner가 승인 manifest에서 고정한다.
        maxRuntimeSeconds: this.options.maxRuntimeSeconds
      })
    });
    return this.options.candidateReceiptExecutor.resolve({
      executionId: input.executionId,
      binding: input.binding,
      requireCurrentParent: true
    });
  }
}

/** candidate writer를 설치하지 않은 runner도 receipt 읽기 경로는 독립적으로 제공한다. */
export function fixedCandidateReceiptExecutor(options: ConstructorParameters<typeof FixedCandidateReceiptExecutor>[0]): CandidateReceiptExecutor {
  return new FixedCandidateReceiptExecutor(options);
}
