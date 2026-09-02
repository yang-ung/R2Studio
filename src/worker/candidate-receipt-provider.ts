import { randomUUID } from "node:crypto";
import type { RunnerClient } from "./runner-client.js";
import type { TrustedCandidateReceiptProvider, TrustedCandidateReceiptRequest } from "./worker.js";
import type { RunnerCandidateReceipt } from "../shared/runner-contract.js";

/** Worker가 claim한 binding으로만 Runner candidate writer를 호출하는 내부 adapter다. */
export class RunnerCandidateReceiptProvider implements TrustedCandidateReceiptProvider {
  public constructor(private readonly runner: RunnerClient) {}

  public async preflight(): Promise<void> {
    await this.runner.preflight("candidate_writer");
  }

  public async resolveBuilderCandidateReceipt(input: TrustedCandidateReceiptRequest): Promise<RunnerCandidateReceipt | null> {
    const createCandidate = this.runner.createCandidate;
    if (!createCandidate) throw new Error("현재 Runner client는 candidate writer 요청을 지원하지 않습니다.");
    return createCandidate.call(this.runner, {
      executionId: randomUUID(),
      binding: {
        issueId: input.issueId,
        heartbeatRunId: input.heartbeatRunId,
        executionContractRevision: input.executionContractRevision,
        executionContractDigest: input.executionContractDigest
      },
      workspace: input.workspace,
      scope: input.scope,
      instruction: input.instruction
    });
  }
}
