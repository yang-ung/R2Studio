import assert from "node:assert/strict";
import test from "node:test";
import { effectivePromptSha256, promptProfileContentSha256 } from "../src/shared/prompt-profile.js";
import { compilePrompt } from "../src/worker/prompt.js";

test("프롬프트 프로필 hash는 역할 지침과 직원 overlay 변경을 구분한다", () => {
  const base = { roleTemplateName: "builder-v1", roleTemplateMarkdown: "작은 변경과 검증만 수행한다.", agentOverlayMarkdown: "" };
  assert.equal(promptProfileContentSha256(base), promptProfileContentSha256({ ...base }));
  assert.notEqual(promptProfileContentSha256(base), promptProfileContentSha256({ ...base, agentOverlayMarkdown: "문서는 한국어로 작성한다." }));
});

test("최종 프롬프트는 역할 템플릿과 직원별 지침을 분리하고 해시로 재현한다", () => {
  const prompt = compilePrompt({
    companyMission: "검증 가능한 제품을 만든다.",
    agent: { name: "Lin", role: "Builder", roleTemplateName: "builder-v1", roleTemplateMarkdown: "후보 변경과 테스트를 수행한다.", agentOverlayMarkdown: "UI 변경은 화면 캡처를 남긴다.", departmentPolicy: null, allowedActions: ["코드 변경"], allowedTools: ["filesystem", "test"] },
    task: undefined,
    checkpoint: undefined,
    wiki: [],
    skills: [],
    subagentSpecs: [{ slug: "evidence-review", title: "근거 검토 분업", version: 2, invocationWhen: "검증 근거가 서로 충돌할 때", instructionsMarkdown: "독립적으로 근거를 대조하고, 결론과 불확실성을 분리한다." }],
    handoffs: [{ fromAgentName: "Ada", issueIdentifier: "R2-42", issueTitle: "접근성 개선", kind: "review", message: "구현안을 검토하세요.", workProductTitles: ["접근성 점검 보고서"] }]
  });
  assert.match(prompt, /적용 역할 템플릿: builder-v1/);
  assert.match(prompt, /# 직원별 추가 지침/);
  assert.match(prompt, /UI 변경은 화면 캡처를 남긴다/);
  assert.match(prompt, /# 수신 협업 요청/);
  assert.match(prompt, /접근성 점검 보고서/);
  assert.match(prompt, /# 승인된 subagent 실행 지침/);
  assert.match(prompt, /근거 검토 분업 \(evidence-review v2\)/);
  assert.equal(effectivePromptSha256(prompt), effectivePromptSha256(prompt));
});
