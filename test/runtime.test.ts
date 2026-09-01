import assert from "node:assert/strict";
import test from "node:test";
import { runtimeResultSchema } from "../src/worker/runtime.js";

test("LLM 결과는 근거 있는 기억 후보만 허용한다", () => {
  const parsed = runtimeResultSchema.parse({
    summary: "테스트가 통과했다.",
    memoryCandidates: [{ title: "테스트 기준", claim: "타입 검사가 통과했다.", evidence: "npm run typecheck", reuseWhen: "코드 변경 후", confidence: 0.9 }]
  });
  assert.equal(parsed.memoryCandidates?.[0]?.confidence, 0.9);
  assert.throws(() => runtimeResultSchema.parse({ summary: "x", memoryCandidates: [{ title: "x", claim: "x", evidence: "", reuseWhen: "x", confidence: 1.1 }] }));
});

test("LLM 결과는 제한된 협업 요청만 허용한다", () => {
  const parsed = runtimeResultSchema.parse({
    summary: "전문 검토가 필요합니다.",
    collaborationRequests: [{ toAgentSlug: "game-designer", kind: "consultation", message: "핵심 재미 가설의 위험을 검토해 달라." }]
  });
  assert.equal(parsed.collaborationRequests?.[0]?.toAgentSlug, "game-designer");
  assert.throws(() => runtimeResultSchema.parse({ summary: "x", collaborationRequests: [{ toAgentSlug: "../invalid", kind: "review", message: "검토" }] }));
});
