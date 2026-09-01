import assert from "node:assert/strict";
import test from "node:test";
import { knowledgePathSegment, knowledgeTags, memoryRequiresApproval } from "../src/worker/worker.js";
import { selectWiki, type WikiContext } from "../src/worker/prompt.js";

test("프로젝트가 있는 일반 실행 지식은 사람 승인 없이 축적한다", () => {
  assert.equal(memoryRequiresApproval("a3f0190e-d7ca-4f55-b1c1-9a3c3a9ecf12", "테트리스 조작 검증은 브라우저 입력으로 재현했다."), false);
});

test("중요 신호와 미결정 프로젝트 지식은 승인으로 보낸다", () => {
  assert.equal(memoryRequiresApproval("a3f0190e-d7ca-4f55-b1c1-9a3c3a9ecf12", "배포 권한을 변경한다."), true);
  assert.equal(memoryRequiresApproval(null, "테스트에서 확인한 작업 순서"), true);
});

test("프로젝트 Wiki 경로 세그먼트는 안정적이고 안전한 이름을 만든다", () => {
  assert.equal(knowledgePathSegment("테트리스 · 충돌 판정/검증"), "테트리스-충돌-판정-검증");
  assert.equal(knowledgePathSegment("///"), "knowledge");
});

test("게임 개발 지식은 재사용 질의를 위한 태그를 함께 저장한다", () => {
  const tags = knowledgeTags("테트리스 하드 드롭 조작", "스페이스 키는 활성 블록을 바닥까지 내린 뒤 고정한다.", "하드 드롭 회귀 테스트에서 사용한다.");
  assert.deepEqual(tags.slice(0, 5), ["테트리스", "하드", "드롭", "조작", "스페이스"]);
  assert.ok(tags.includes("회귀"));
});

test("게임 조작 지식은 최신 무관 문서보다 관련 작업에 우선 선택된다", () => {
  const gameKnowledge: WikiContext = {
    path: "projects/neon-fall/knowledge/hard-drop", title: "하드 드롭 조작", bodyMarkdown: "스페이스 키가 블록을 고정한다.", scope: "project", scopeRef: "neon-fall", tags: knowledgeTags("하드 드롭 조작", "스페이스 키로 블록을 고정한다."), authority: "learned", expiresAt: null, updatedAt: "2026-09-01T00:00:00Z"
  };
  const recentUnrelated = Array.from({ length: 10 }, (_, index): WikiContext => ({
    path: `projects/neon-fall/knowledge/unrelated-${index}`, title: `무관한 지식 ${index}`, bodyMarkdown: "색상 패널에 관한 메모", scope: "project", scopeRef: "neon-fall", tags: ["색상", "패널"], authority: "learned", expiresAt: null, updatedAt: `2026-09-${String(index + 2).padStart(2, "0")}T00:00:00Z`
  }));
  const selected = selectWiki([gameKnowledge, ...recentUnrelated], { departmentSlug: "engineering", agentSlug: "builder", projectSlug: "neon-fall", taskText: "스페이스 하드 드롭 조작을 회귀 검증한다" });
  assert.ok(selected.some((page) => page.path === gameKnowledge.path));
});
