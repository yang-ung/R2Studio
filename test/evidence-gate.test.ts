import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeResultSchema } from "../src/worker/runtime.js";
import { VERIFIER_REGISTRY_DIGEST, criteriaFromInput, evaluateVerificationBatch, isCompletePassingBatch, structuredIssueCriterionSchema } from "../src/worker/verifiers.js";
import { ensureWorkspaceReference } from "../src/worker/workspace-policy.js";

function workspaceFileCriterion(id: string, artifactPath: string): ReturnType<typeof structuredIssueCriterionSchema.parse> {
  return structuredIssueCriterionSchema.parse({ id, description: "등록된 산출물 파일이 workspace 안에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath } });
}

test("Runtime checkpoint의 verification 문자열은 완료 gate 입력이 아니다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-verifier-"));
  const workspace = join(root, "workspace");
  try {
    await mkdir(workspace);
    await writeFile(join(workspace, "report.md"), "verified", "utf8");
    const result = runtimeResultSchema.parse({ summary: "검증을 완료했다고 주장한다.", taskPatch: { status: "done", nextAction: "검토 요청" }, checkpoint: { artifacts: ["https://example.com/not-evidence"], verification: ["npm test: exit 0", "sh -c touch sentinel"], blockers: [], nextAction: "검토 진행" }, memoryCandidates: [] });
    const criteria = criteriaFromInput([workspaceFileCriterion("report-exists", "report.md")]);
    const batch = await evaluateVerificationBatch({ criteria, workspace: await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root }) });
    assert.equal(result.checkpoint?.verification.length, 2);
    assert.equal(batch.outcome, "passed");
    assert.equal(isCompletePassingBatch(criteria, batch, batch.results), true);
    assert.equal(batch.registryDigest, VERIFIER_REGISTRY_DIGEST);
    assert.equal(batch.results[0]?.artifact?.relativePath, "report.md");
    assert.match(batch.results[0]?.artifact?.sha256 ?? "", /^[0-9a-f]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace verifier는 누락 파일과 symbolic link escape를 fail-closed로 기록한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-verifier-workspace-"));
  const workspace = join(root, "workspace");
  const outside = await mkdtemp(join(tmpdir(), "r2studio-verifier-outside-"));
  try {
    await mkdir(workspace);
    await writeFile(join(outside, "external.md"), "outside", "utf8");
    await symlink(join(outside, "external.md"), join(workspace, "linked.md"));
    const missingCriteria = criteriaFromInput([workspaceFileCriterion("missing", "missing.md")]);
    const linkedCriteria = criteriaFromInput([workspaceFileCriterion("linked", "linked.md")]);
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const missing = await evaluateVerificationBatch({ criteria: missingCriteria, workspace: approvedWorkspace });
    const linked = await evaluateVerificationBatch({ criteria: linkedCriteria, workspace: approvedWorkspace });
    assert.equal(missing.outcome, "failed");
    assert.equal(linked.outcome, "failed");
    assert.equal(isCompletePassingBatch(missingCriteria, missing, missing.results), false);
    assert.equal(isCompletePassingBatch(linkedCriteria, linked, linked.results), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("legacy criterion, 누락 결과, registry fingerprint 불일치는 PASS를 만들지 못한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-verifier-contract-"));
  const workspace = join(root, "workspace");
  try {
    await mkdir(workspace);
    await writeFile(join(workspace, "report.md"), "verified", "utf8");
    const legacy = criteriaFromInput(["예전 문자열 수락 조건"]);
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const legacyBatch = await evaluateVerificationBatch({ criteria: legacy, workspace: approvedWorkspace });
    assert.equal(legacyBatch.outcome, "configuration_error");
    assert.equal(isCompletePassingBatch(legacy, legacyBatch, legacyBatch.results), false);

    const criteria = criteriaFromInput([workspaceFileCriterion("report", "report.md")]);
    const batch = await evaluateVerificationBatch({ criteria, workspace: approvedWorkspace });
    assert.equal(isCompletePassingBatch(criteria, { ...batch, registryDigest: "0".repeat(64) }, batch.results), false);
    assert.equal(isCompletePassingBatch(criteria, batch, []), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
