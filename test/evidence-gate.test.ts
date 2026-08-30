import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeResultSchema } from "../src/worker/runtime.js";
import type {
  RunnerClient,
  RunnerCodexRequest,
  RunnerCommandVerifierRequest,
  RunnerCommandVerifierResult,
  RunnerVerificationBatchRequest,
  RunnerVerificationBatchResult,
  RunnerWorkspaceFileVerifierRequest,
  RunnerWorkspaceFileVerifierResult
} from "../src/worker/runner-client.js";
import { VERIFIER_REGISTRY_DIGEST, criteriaFromInput, evaluateVerificationBatch, isCompletePassingBatch, structuredIssueCriterionSchema, verifierDefinitionDigest } from "../src/worker/verifiers.js";
import { ensureWorkspaceReference } from "../src/worker/workspace-policy.js";
import { captureVerifierArtifact, VerifierArtifactError } from "../src/shared/verifier-artifact.js";
import { runnerVerificationBatchResultSchema } from "../src/shared/runner-contract.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";

const testControlProfile = {
  id: "evidence-gate-test.v1",
  digest: "a".repeat(64),
  suiteDigest: "b".repeat(64),
  trustLevel: "self_hosted_untrusted" as const
};

function controlProfileReceipt(workspaceFingerprint: string, generation: { generationId: string; contentSha256: string; stageFormatVersion: number }) {
  return {
    verifierKey: "npm.typecheck.v1" as const,
    verifierDefinitionDigest: verifierDefinitionDigest("npm.typecheck.v1")!,
    workspaceFingerprint,
    generation,
    result: { outcome: "pass" as const, exitCode: 0 as const, durationMs: 1, stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "control profile baseline pass" }
  };
}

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
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const batch = await evaluateVerificationBatch({ criteria, workspace: approvedWorkspace, runnerClient: workspaceFileRunner(approvedWorkspace.path) });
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
    const missingCriteria = criteriaFromInput([workspaceFileCriterion("missing", "missing.md")]);
    const linkedCriteria = criteriaFromInput([workspaceFileCriterion("linked", "linked.md")]);
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const runner = workspaceFileRunner(approvedWorkspace.path);
    const missing = await evaluateVerificationBatch({ criteria: missingCriteria, workspace: approvedWorkspace, runnerClient: runner });
    await symlink(join(outside, "external.md"), join(workspace, "linked.md"));
    const linked = await evaluateVerificationBatch({ criteria: linkedCriteria, workspace: approvedWorkspace, runnerClient: runner });
    assert.equal(missing.outcome, "failed");
    // runner stage는 symbolic link를 source fingerprint 단계에서 거부하므로,
    // evidence fail보다 먼저 batch error가 되어도 완료 근거로 승격될 수 없다.
    assert.equal(linked.outcome, "error");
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
    const batch = await evaluateVerificationBatch({ criteria, workspace: approvedWorkspace, runnerClient: workspaceFileRunner(approvedWorkspace.path) });
    assert.equal(isCompletePassingBatch(criteria, { ...batch, registryDigest: "0".repeat(64) }, batch.results), false);
    assert.equal(isCompletePassingBatch(criteria, { ...batch, controlProfileReceipt: null }, batch.results), false);
    assert.equal(isCompletePassingBatch(criteria, batch, []), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence gate는 criterion 경로와 다른 artifact manifest를 거부한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-verifier-artifact-binding-"));
  const workspace = join(root, "workspace");
  try {
    await mkdir(workspace);
    await writeFile(join(workspace, "report.md"), "verified", "utf8");
    const criteria = criteriaFromInput([workspaceFileCriterion("report", "report.md")]);
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const batch = await evaluateVerificationBatch({ criteria, workspace: approvedWorkspace, runnerClient: workspaceFileRunner(approvedWorkspace.path) });
    const mismatchedArtifact = {
      ...batch.results[0]!.artifact!,
      relativePath: "different-report.md",
      resolvedPathHash: sha256("workspace-relative:different-report.md")
    };
    const mismatchedResult = { ...batch.results[0]!, artifact: mismatchedArtifact };
    const mismatchedBatch = { ...batch, artifactManifest: [mismatchedArtifact] };
    assert.equal(isCompletePassingBatch(criteria, mismatchedBatch, [mismatchedResult]), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence gate는 같은 artifactPath를 쓰는 복수 criterion의 동일 manifest를 허용한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-verifier-artifact-duplicate-"));
  const workspace = join(root, "workspace");
  try {
    await mkdir(workspace);
    await writeFile(join(workspace, "report.md"), "verified", "utf8");
    const criteria = criteriaFromInput([
      workspaceFileCriterion("report-builder", "report.md"),
      workspaceFileCriterion("report-reviewer", "report.md")
    ]);
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const batch = await evaluateVerificationBatch({ criteria, workspace: approvedWorkspace, runnerClient: workspaceFileRunner(approvedWorkspace.path) });
    assert.equal(batch.outcome, "passed");
    assert.equal(batch.artifactManifest.length, 2);
    assert.equal(isCompletePassingBatch(criteria, batch, batch.results), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence gate는 이전 Worker-local 절대 경로 hash artifact를 재사용하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-verifier-legacy-artifact-hash-"));
  const workspace = join(root, "workspace");
  try {
    await mkdir(workspace);
    await writeFile(join(workspace, "report.md"), "verified", "utf8");
    const criteria = criteriaFromInput([workspaceFileCriterion("report", "report.md")]);
    const approvedWorkspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
    const batch = await evaluateVerificationBatch({ criteria, workspace: approvedWorkspace, runnerClient: workspaceFileRunner(approvedWorkspace.path) });
    const legacyArtifact = { ...batch.results[0]!.artifact!, resolvedPathHash: sha256("/legacy/worker/absolute/report.md") };
    const legacyResult = { ...batch.results[0]!, artifact: legacyArtifact };
    const legacyBatch = { ...batch, artifactManifest: [legacyArtifact] };
    assert.equal(isCompletePassingBatch(criteria, legacyBatch, [legacyResult]), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function workspaceFileRunner(workspacePath: string): RunnerClient {
  const executeArtifact = async (artifactPath: string): Promise<RunnerWorkspaceFileVerifierResult> => {
    try {
      const artifact = await captureVerifierArtifact(workspacePath, artifactPath);
      return { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: sha256(""), stderrSha256: sha256(""), outputExcerpt: "runner artifact pass", artifact };
    } catch (error: unknown) {
      const message = error instanceof VerifierArtifactError ? error.message : "runner artifact error";
      return { outcome: "fail", exitCode: 1, durationMs: 1, stdoutSha256: sha256(""), stderrSha256: sha256(message), outputExcerpt: message, artifact: null };
    }
  };
  return {
    assertAvailable(): void {
      // Evidence gate는 runner가 이미 checkout preflight를 통과한 경우만 다룬다.
    },
    async preflightReadiness(): Promise<void> {
      // Scheduler startup health는 이 unit fixture의 대상이 아니다.
    },
    async preflight(): Promise<void> {
      // artifact capture 결과 소비 규칙을 별도로 검증한다.
    },
    async runCodex(_input: RunnerCodexRequest): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(_input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
      return { outcome: "error", exitCode: null, durationMs: 0, stdoutSha256: sha256(""), stderrSha256: sha256("unused"), outputExcerpt: "unused" };
    },
    async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
      return executeArtifact(input.artifactPath);
    },
    async runVerificationBatch(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
      const startedAt = new Date();
      const workspaceFingerprint = await fingerprintVerifierWorkspace(workspacePath);
      const results = await Promise.all(input.criteria.map(async (criterion) => {
        if (criterion.verifierKey !== "workspace.file.v1") {
          return { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "error", exitCode: null, durationMs: 0, stdoutSha256: sha256(""), stderrSha256: sha256("unsupported"), outputExcerpt: "unsupported", artifact: null };
        }
        const result = await executeArtifact(criterion.artifactPath);
        return { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...result };
      }));
      const artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
      const generation = {
        generationId: "00000000-0000-4000-8000-000000000101",
        contentSha256: sha256("evidence-gate-generation"),
        stageFormatVersion: 1
      } as const;
      if (input.verificationTarget.kind !== "current_stage") throw new Error("evidence gate fixture는 current stage target만 허용합니다.");
      return runnerVerificationBatchResultSchema.parse({
        requestId: input.requestId,
        registryDigest: VERIFIER_REGISTRY_DIGEST,
        criteriaContractDigest: input.criteriaContractDigest,
        resolvedVerificationTarget: {
          kind: "stage_pin",
          pin: { ...generation, workspace: input.verificationTarget.workspace, workspaceFingerprint }
        },
        workspaceFingerprint,
        generation,
        controlProfile: testControlProfile,
        controlProfileReceipt: controlProfileReceipt(workspaceFingerprint, generation),
        environmentFingerprint: { runner: "evidence-gate-test", node: process.version, platform: process.platform, arch: process.arch, registryDigest: VERIFIER_REGISTRY_DIGEST, verifierImageDigest: "c".repeat(64) },
        artifactManifest,
        artifactManifestSha256: sha256(stableJson(artifactManifest)),
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        results
      });
    }
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("test evidence에는 JSON 호환 값만 허용됩니다.");
}
