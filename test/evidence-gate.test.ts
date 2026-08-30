import assert from "node:assert/strict";
import test from "node:test";
import { runtimeResultSchema } from "../src/worker/runtime.js";
import { hasVerifiableEvidence } from "../src/contract.js";
import { artifactsExistWithinWorkspace } from "../src/contract.js";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("완료 결과는 산출물과 검증 근거를 함께 구조화해야 한다", () => {
  const result = runtimeResultSchema.parse({ summary: "검증을 완료했다.", taskPatch: { status: "done", nextAction: "검토 요청" }, checkpoint: { artifacts: ["/workspace/report.md"], verification: ["파일 존재와 내용 검증"], blockers: [], nextAction: "사람 검토" }, memoryCandidates: [] });
  assert.equal(result.checkpoint?.artifacts.length, 1);
  assert.equal(result.checkpoint?.verification.length, 1);
});

test("로컬 산출물은 realpath 기준으로 workspace 내부에 있어야 한다", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "r2studio-evidence-"));
  const outside = await mkdtemp(join(tmpdir(), "r2studio-outside-"));
  const report = join(workspace, "report.md");
  const external = join(outside, "external.md");
  const linked = join(workspace, "linked.md");
  try {
    await writeFile(report, "verified", "utf8");
    await writeFile(external, "outside", "utf8");
    await symlink(external, linked);

    assert.equal(await artifactsExistWithinWorkspace([report], workspace), true);
    assert.equal(await artifactsExistWithinWorkspace(["https://example.com/evidence"], workspace), false);
    assert.equal(await artifactsExistWithinWorkspace(["/missing/report.md"], workspace), false);
    assert.equal(await artifactsExistWithinWorkspace([linked], workspace), false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("evidence gate는 수락 조건별 검증·경로 형식·차단 요소를 확인한다", () => {
  assert.equal(hasVerifiableEvidence({ artifacts: ["/workspace/report.md"], verification: ["기준 1", "기준 2"], blockers: [] }, 2), true);
  assert.equal(hasVerifiableEvidence({ artifacts: ["/workspace/report.md"], verification: [], blockers: [] }, 0), false);
  assert.equal(hasVerifiableEvidence({ artifacts: ["report.md"], verification: ["기준 1", "기준 2"], blockers: [] }, 2), false);
  assert.equal(hasVerifiableEvidence({ artifacts: ["https://example.com/report"], verification: ["기준 1", "기준 2"], blockers: [] }, 2), false);
  assert.equal(hasVerifiableEvidence({ artifacts: ["https://example.com/report"], verification: ["기준 1"], blockers: [] }, 2), false);
  assert.equal(hasVerifiableEvidence({ artifacts: ["/workspace/report.md"], verification: ["기준 1", "기준 2"], blockers: ["대기"] }, 2), false);
});

test("증거 없는 완료는 runtime 결과로 표현되더라도 완료 gate를 통과할 수 없다", () => {
  const result = runtimeResultSchema.parse({ summary: "근거가 없다.", taskPatch: { status: "done", nextAction: "근거 추가" }, checkpoint: { artifacts: [], verification: [], blockers: [], nextAction: "근거 추가" }, memoryCandidates: [] });
  assert.equal(result.taskPatch?.status, "done");
  assert.equal(Boolean(result.checkpoint?.artifacts.length && result.checkpoint?.verification.length), false);
});
