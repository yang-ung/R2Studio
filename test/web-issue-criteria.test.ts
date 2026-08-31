import assert from "node:assert/strict";
import test from "node:test";
import { parseIssueCriteria } from "../web/src/issue-criteria.js";

test("Issue 수락 기준 parser는 등록 verifier 형식만 구조화한다", () => {
  const criteria = parseIssueCriteria([
    "typecheck | 타입 검사가 통과한다. | npm.typecheck.v1",
    "report | 검증 보고서를 만든다. | workspace.file.v1 | reports/verification.md"
  ].join("\n"));

  assert.deepEqual(criteria, [
    { id: "typecheck", description: "타입 검사가 통과한다.", verifierKey: "npm.typecheck.v1", verifierConfig: {} },
    { id: "report", description: "검증 보고서를 만든다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "reports/verification.md" } }
  ]);
});

test("Issue 수락 기준 parser는 자연어 조사 기준을 legacy 문자열로 보존한다", () => {
  assert.deepEqual(parseIssueCriteria("현재 구조와 위험을 정리한다"), ["현재 구조와 위험을 정리한다"]);
});

test("Issue 수락 기준 parser는 손실되거나 실행 불가능한 파이프 입력을 저장 전에 거부한다", () => {
  assert.throws(() => parseIssueCriteria("legacy | 기존 설명 |"), /verifierKey/);
  assert.throws(() => parseIssueCriteria("report | 검증 보고서 | workspace.file.v1"), /artifactPath/);
  assert.throws(() => parseIssueCriteria("typecheck | 타입 검사 | npm.typecheck.v1 | ignored"), /artifactPath를 받을 수 없습니다/);
  assert.throws(() => parseIssueCriteria("report | 검증 보고서 | workspace.file.v1 | ../secret.txt"), /artifactPath/);
  assert.throws(() => parseIssueCriteria(["same | 첫 기준 | npm.test.v1", "same | 둘째 기준 | npm.build.v1"].join("\n")), /중복/);
});
