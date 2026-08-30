import assert from "node:assert/strict";
import test from "node:test";
import { LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV, LiveWriterConfigError, loadApprovedLiveWriterConfig, parseApprovedLiveWriterManifest } from "../src/runner/live-writer-config.js";

function approvedManifest(): Record<string, unknown> {
  return {
    version: 1,
    status: "approved",
    provider: { kind: "codex_cli", model: "gpt-5.6", origin: "https://api.openai.com" },
    writerImage: { reference: "registry.example.test/r2studio-writer", digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", reviewEvidence: "SBOM과 서명을 검토했습니다." },
    credential: { secretReference: "vault:prod/r2studio/writer", ttlSeconds: 900, rotationRunbook: "rotation-runbook-v1", revokeRunbook: "revoke-runbook-v1" },
    scope: { includePaths: ["src", "web"], excludePaths: ["src/generated"] },
    budget: { maxChangedFiles: 100, maxChangedBytes: 5_000_000, maxRuntimeSeconds: 900, maxCostCents: 10_000 },
    sourceApply: "human_approval_required"
  };
}

test("승인된 live writer manifest는 scope를 정규화하고 secret reference만 수용한다", () => {
  const parsed = parseApprovedLiveWriterManifest(approvedManifest());
  assert.deepEqual(parsed.scope, { includePaths: ["src", "web"], excludePaths: ["src/generated"] });
  assert.equal(parsed.credential.secretReference, "vault:prod/r2studio/writer");
  assert.equal(parsed.writerImage.digest, "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
});

test("부분 승인·비HTTPS origin·mutable image·source apply 권한은 live writer manifest로 수용하지 않는다", () => {
  const cases: unknown[] = [
    { ...approvedManifest(), status: "draft" },
    { ...approvedManifest(), provider: { kind: "codex_cli", model: "gpt-5.6", origin: "http://api.openai.com" } },
    { ...approvedManifest(), writerImage: { reference: "registry.example.test/r2studio-writer:latest", digest: "latest", reviewEvidence: "검토" } },
    { ...approvedManifest(), sourceApply: "automatic" }
  ];
  for (const value of cases) assert.throws(() => parseApprovedLiveWriterManifest(value), LiveWriterConfigError);
});

test("live writer manifest 경로는 미설정이면 capability 입력을 만들지 않고, 상대 경로와 malformed JSON은 fail-closed한다", () => {
  assert.equal(loadApprovedLiveWriterConfig({}), undefined);
  assert.throws(() => loadApprovedLiveWriterConfig({ [LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV]: "approval.json" }), LiveWriterConfigError);
  assert.throws(
    () => loadApprovedLiveWriterConfig({ [LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV]: "/secure/approval.json" }, () => "not-json"),
    LiveWriterConfigError
  );
});

test("live writer manifest loader는 approved JSON만 반환한다", () => {
  const loaded = loadApprovedLiveWriterConfig(
    { [LIVE_WRITER_APPROVAL_MANIFEST_FILE_ENV]: "/secure/approval.json" },
    () => JSON.stringify(approvedManifest())
  );
  assert.equal(loaded?.provider.origin, "https://api.openai.com");
});
