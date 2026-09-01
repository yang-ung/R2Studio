import assert from "node:assert/strict";
import test from "node:test";
import { knowledgePathSegment, memoryRequiresApproval } from "../src/worker/worker.js";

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
