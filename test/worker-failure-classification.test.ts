import assert from "node:assert/strict";
import test from "node:test";
import { classifyWorkerFailure } from "../src/worker/failure-classification.js";
import { WorkspacePolicyError } from "../src/worker/workspace-policy.js";

test("Worker failure fingerprint는 UUID·SHA-256·숫자가 달라도 같은 구조 오류를 묶는다", () => {
  const first = classifyWorkerFailure("worker", new Error("runner request 11111111-1111-4111-8111-111111111111이 digest aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa에서 timeout 30초로 끝났습니다."));
  const second = classifyWorkerFailure("worker", new Error("runner request 22222222-2222-4222-8222-222222222222이 digest bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb에서 timeout 90초로 끝났습니다."));
  assert.equal(first.errorClass, "runtime_timeout");
  assert.equal(first.errorFingerprint, second.errorFingerprint);
  assert.match(first.errorFingerprint, /^[0-9a-f]{64}$/);
});

test("Worker failure 분류는 workspace 정책과 source를 구분하고 redaction 뒤 digest한다", () => {
  const workspace = classifyWorkerFailure("worker", new WorkspacePolicyError("PATH_UNAVAILABLE", "workspace 탈출"));
  const reviewer = classifyWorkerFailure("reviewer", new Error("verifier evidence가 없습니다."));
  const worker = classifyWorkerFailure("worker", new Error("verifier evidence가 없습니다."));
  const secret = classifyWorkerFailure("task", new Error("Authorization: Bearer secret-value-1234567890"));
  assert.equal(workspace.errorClass, "workspace_policy_violation");
  assert.equal(reviewer.errorClass, "verification_failed");
  assert.notEqual(reviewer.errorFingerprint, worker.errorFingerprint);
  assert.equal(secret.message.includes("secret-value"), false);
});
