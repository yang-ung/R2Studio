import assert from "node:assert/strict";
import test from "node:test";
import { executionContractDigest, executionContractInputSchema } from "../src/server/issue-execution-contract.js";

const baseContract = {
  scope: { includePaths: ["."], excludePaths: [], summary: "저위험 내부 문서와 코드 작업만 허용한다." },
  allowedTools: ["filesystem"],
  deliveryMode: "evidence_only",
  riskClass: "low",
  budget: { maxIterations: 2, maxRuntimeSeconds: 600, maxCostCents: 100, maxFailures: 1, maxExternalActions: 0 },
  stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
  rollbackPlan: { strategy: "not_applicable", instructions: "외부 상태를 바꾸지 않는 업무다." },
  escalationOwner: "회사 대표"
};

test("새 실행 계약은 필수 협업 전달 계획을 digest에 결속한다", () => {
  const empty = executionContractInputSchema.parse(baseContract);
  const planned = executionContractInputSchema.parse({
    ...baseContract,
    collaborationPlan: [{ toAgentSlug: "reviewer", kind: "review", message: "산출물의 수락 조건 충족 여부를 검토한다." }]
  });
  assert.deepEqual(empty.collaborationPlan, []);
  assert.notEqual(executionContractDigest(empty), executionContractDigest(planned));
});

test("필수 협업 전달 계획은 안전한 활성 직원 slug만 수용한다", () => {
  assert.throws(() => executionContractInputSchema.parse({
    ...baseContract,
    collaborationPlan: [{ toAgentSlug: "../reviewer", kind: "review", message: "검토한다." }]
  }));
});
