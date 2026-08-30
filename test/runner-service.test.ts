import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type express from "express";
import { createRunnerApp } from "../src/runner/app.js";
import { FixedCommandVerifierExecutor, type CommandVerifierExecutor } from "../src/runner/verifier-executor.js";
import { FixedVerificationBatchExecutor } from "../src/runner/verification-batch-executor.js";
import { FixedWorkspaceFileVerifierExecutor } from "../src/runner/workspace-file-executor.js";
import { CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE } from "../src/runner/control-plane-verifier-profile.js";
import { RunnerRequestError } from "../src/runner/contracts.js";
import { stageRunnerWorkspaces } from "../src/runner/workspace-stage.js";
import type { StageFreshnessExpectation, StageFreshnessValidator } from "../src/runner/stage-freshness.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";
import { VERIFIER_REGISTRY_DIGEST, verifierDefinitionDigest } from "../src/shared/verifier-registry.js";
import type { RunnerCommandVerifierRequest, RunnerCommandVerifierResult, RunnerVerificationBatchRequest, RunnerVerificationBatchResult, RunnerWorkspaceFileVerifierRequest, RunnerWorkspaceFileVerifierResult } from "../src/shared/runner-contract.js";

const token = "0123456789abcdef0123456789abcdef";
const emptyHash = createHash("sha256").update("").digest("hex");

class RecordingExecutor implements CommandVerifierExecutor {
  public readonly requests: RunnerCommandVerifierRequest[] = [];

  public async execute(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    this.requests.push(input);
    return { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "verified" };
  }
}

class FailingControlProfileExecutor implements CommandVerifierExecutor {
  public readonly requests: RunnerCommandVerifierRequest[] = [];

  public async execute(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    this.requests.push(input);
    if (input.verifierKey === "npm.typecheck.v1") {
      return { outcome: "fail", exitCode: 1, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "control profile rejected candidate" };
    }
    return { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "verified" };
  }
}

class RecordingStageFreshnessValidator implements StageFreshnessValidator {
  public readonly requests: Array<{ rootKey: string; relativePath: string; expected: StageFreshnessExpectation }> = [];
  public rejectOnCall: number | undefined;

  public async assertFresh(workspace: { rootKey: string; relativePath: string }, expected: StageFreshnessExpectation): Promise<void> {
    this.requests.push({ ...workspace, expected });
    if (this.rejectOnCall === this.requests.length) {
      throw new RunnerRequestError(422, "published runner stage가 현재 trusted source와 일치하지 않습니다.");
    }
  }
}

test("runner는 bearer 인증과 strict request 계약을 child 실행 전에 강제한다", async () => {
  const executor = new RecordingExecutor();
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 }));
  try {
    const health = await fetch(`${runner.baseUrl}/v1/health`, { headers: authorizationHeaders() });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      version: 1,
      ready: true,
      capabilities: ["command_verifier"],
      verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
      controlProfile: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE,
      limits: { maxConcurrentJobs: 1, maxTimeoutMs: 300_000 }
    });

    const unauthorized = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(commandRequest())
    });
    assert.equal(unauthorized.status, 401);

    const malformed = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify({
        ...commandRequest(),
        payload: { ...commandRequest().payload, rawPath: "/host/secret" }
      })
    });
    assert.equal(malformed.status, 400);
    assert.equal(executor.requests.length, 0);

    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest())
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      result: { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "verified" }
    });
    assert.equal(executor.requests.length, 1);
  } finally {
    await runner.close();
  }
});

test("runner health는 trusted stager probe가 실패하면 capability를 광고하지 않는다", async () => {
  const executor = new RecordingExecutor();
  const runner = await startRunner(createRunnerApp({
    token,
    executor,
    readinessProbe: async () => false,
    maxConcurrentJobs: 1,
    maxTimeoutMs: 120_000
  }));
  try {
    const health = await fetch(`${runner.baseUrl}/v1/health`, { headers: authorizationHeaders() });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      version: 1,
      ready: false,
      capabilities: [],
      verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
      controlProfile: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE,
      limits: { maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }
    });
  } finally {
    await runner.close();
  }
});

test("runner는 staged workspace에서 workspace.file artifact를 만들고 raw path·stale stage를 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-artifact-service-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "report.md"), "verified artifact", "utf8");
  const executor = new RecordingExecutor();
  const workspaceFileVerifierExecutor = new FixedWorkspaceFileVerifierExecutor({ workspaceRoots: { projects: workspaceRoot } });
  const runner = await startRunner(createRunnerApp({ token, executor, workspaceFileVerifierExecutor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    const health = await fetch(`${runner.baseUrl}/v1/health`, { headers: authorizationHeaders() });
    const healthBody = await health.json() as { capabilities: string[] };
    assert.equal(health.status, 200);
    assert.deepEqual(healthBody.capabilities, ["command_verifier", "workspace_file_verifier"]);

    const fingerprint = await fingerprintVerifierWorkspace(workspace);
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(workspaceFileRequest({ workspaceFingerprint: fingerprint }))
    });
    const body = await response.json() as { result: RunnerWorkspaceFileVerifierResult };
    assert.equal(response.status, 200);
    assert.equal(body.result.outcome, "pass");
    assert.equal(body.result.exitCode, 0);
    assert.equal(body.result.artifact?.relativePath, "report.md");
    assert.equal(body.result.artifact?.byteSize, Buffer.byteLength("verified artifact", "utf8"));
    assert.equal(body.result.outputExcerpt.includes(workspace), false);
    assert.equal(body.result.artifact?.resolvedPathHash, createHash("sha256").update("workspace-relative:report.md").digest("hex"));

    const malformed = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify({ ...workspaceFileRequest({ workspaceFingerprint: fingerprint }), payload: { ...workspaceFileRequest({ workspaceFingerprint: fingerprint }).payload, rawPath: "/host/secret" } })
    });
    assert.equal(malformed.status, 400);

    const traversal = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(workspaceFileRequest({ workspaceFingerprint: fingerprint, artifactPath: "../secret.md" }))
    });
    assert.equal(traversal.status, 400);

    const stale = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(workspaceFileRequest({ workspaceFingerprint: "0".repeat(64) }))
    });
    assert.equal(stale.status, 422);

    const definitionMismatch = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(workspaceFileRequest({ workspaceFingerprint: fingerprint, verifierDefinitionDigest: "f".repeat(64) }))
    });
    assert.equal(definitionMismatch.status, 422);

    const missing = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(workspaceFileRequest({ workspaceFingerprint: fingerprint, artifactPath: "missing.md" }))
    });
    const missingBody = await missing.json() as { result: RunnerWorkspaceFileVerifierResult };
    assert.equal(missing.status, 200);
    assert.equal(missingBody.result.outcome, "fail");
    assert.equal(missingBody.result.exitCode, 1);
    assert.equal(missingBody.result.artifact, null);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner verification batch는 하나의 stage fingerprint로 command·artifact evidence를 묶고 strict 계약을 강제한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-batch-service-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
  await writeFile(join(projectSource, "report.md"), "verified batch artifact", "utf8");
  const staged = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const workspace = join(stageRoot, "generations", staged.generation.generationId, "projects", "default");
  const commandExecutor = new RecordingExecutor();
  const workspaceFileVerifierExecutor = new FixedWorkspaceFileVerifierExecutor({ workspaceRoots: {} });
  const stageFreshnessValidator = new RecordingStageFreshnessValidator();
  const verificationBatchExecutor = new FixedVerificationBatchExecutor({
    stageRoot,
    commandVerifierExecutor: commandExecutor,
    workspaceFileVerifierExecutor,
    stageFreshnessValidator
  });
  const runner = await startRunner(createRunnerApp({ token, executor: commandExecutor, workspaceFileVerifierExecutor, verificationBatchExecutor, enableLegacyVerifierOperations: false, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    const health = await fetch(`${runner.baseUrl}/v1/health`, { headers: authorizationHeaders() });
    const healthBody = await health.json() as { capabilities: string[] };
    assert.equal(health.status, 200);
    assert.deepEqual(healthBody.capabilities, ["verification_batch"]);

    const legacyDirect = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest({ workspaceFingerprint: await fingerprintVerifierWorkspace(workspace) }))
    });
    assert.equal(legacyDirect.status, 409);
    assert.equal(commandExecutor.requests.length, 0);

    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest())
    });
    const body = await response.json() as { result: RunnerVerificationBatchResult };
    assert.equal(response.status, 200);
    assert.match(body.result.workspaceFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(body.result.registryDigest, VERIFIER_REGISTRY_DIGEST);
    assert.deepEqual(body.result.generation, staged.generation);
    assert.equal(body.result.results.length, 2);
    assert.equal(body.result.results[0]?.outcome, "pass");
    assert.equal(body.result.results[1]?.artifact?.relativePath, "report.md");
    assert.equal(body.result.artifactManifest.length, 1);
    assert.deepEqual(commandExecutor.requests.map((request) => request.verifierKey), ["npm.typecheck.v1"]);
    assert.equal(commandExecutor.requests[0]?.workspaceFingerprint, body.result.workspaceFingerprint);
    assert.deepEqual(body.result.controlProfile, CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE);
    assert.equal(stageFreshnessValidator.requests.length, 2);
    assert.equal(stageFreshnessValidator.requests[0]?.expected.workspaceFingerprint, body.result.workspaceFingerprint);
    assert.equal(stageFreshnessValidator.requests[1]?.expected.workspaceFingerprint, body.result.workspaceFingerprint);
    assert.deepEqual(stageFreshnessValidator.requests[0]?.expected.generation, staged.generation);
    assert.deepEqual(stageFreshnessValidator.requests[1]?.expected.generation, staged.generation);
    assert.equal(JSON.stringify(body).includes(workspace), false);

    const artifactOnly = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({
        requestId: "00000000-0000-4000-8000-000000000002",
        criteria: [{
          criterionId: "report-only",
          verifierKey: "workspace.file.v1",
          verifierDefinitionDigest: verifierDefinitionDigest("workspace.file.v1")!,
          artifactPath: "report.md"
        }]
      }))
    });
    assert.equal(artifactOnly.status, 200);
    assert.deepEqual(commandExecutor.requests.map((request) => request.verifierKey), ["npm.typecheck.v1", "npm.typecheck.v1"]);

    const rawPath = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify({ ...verificationBatchRequest(), payload: { ...verificationBatchRequest().payload, workspaceFingerprint: "0".repeat(64) } })
    });
    assert.equal(rawPath.status, 400);
    assert.equal(commandExecutor.requests.length, 2);

    const duplicateCriterion = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify({ ...verificationBatchRequest(), payload: { ...verificationBatchRequest().payload, criteria: [verificationBatchRequest().payload.criteria[0], { ...verificationBatchRequest().payload.criteria[0], verifierKey: "workspace.file.v1", artifactPath: "report.md" }] } })
    });
    assert.equal(duplicateCriterion.status, 400);
    assert.equal(commandExecutor.requests.length, 2);

    const definitionMismatch = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({ criteria: [{ criterionId: "typecheck", verifierKey: "npm.typecheck.v1", verifierDefinitionDigest: "f".repeat(64) }] }))
    });
    assert.equal(definitionMismatch.status, 422);
    assert.equal(commandExecutor.requests.length, 2);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Reviewer batch는 G2 current pointer와 무관하게 pin된 G1만 실행하고 잘못된 pin을 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-review-generation-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
  await writeFile(join(projectSource, "report.md"), "generation one artifact", "utf8");
  const generationOne = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const generationOneWorkspace = join(stageRoot, "generations", generationOne.generation.generationId, "projects", "default");
  const generationOneWorkspaceFingerprint = await fingerprintVerifierWorkspace(generationOneWorkspace);
  const reviewerPin = {
    ...generationOne.generation,
    workspace: { rootKey: "projects", relativePath: "default" },
    workspaceFingerprint: generationOneWorkspaceFingerprint
  };
  await writeFile(join(projectSource, "report.md"), "generation two artifact", "utf8");
  const generationTwo = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });

  const commandExecutor = new RecordingExecutor();
  const workspaceFileVerifierExecutor = new FixedWorkspaceFileVerifierExecutor({ workspaceRoots: {} });
  const stageFreshnessValidator = new RecordingStageFreshnessValidator();
  const verificationBatchExecutor = new FixedVerificationBatchExecutor({
    stageRoot,
    commandVerifierExecutor: commandExecutor,
    workspaceFileVerifierExecutor,
    stageFreshnessValidator
  });
  const runner = await startRunner(createRunnerApp({ token, executor: commandExecutor, workspaceFileVerifierExecutor, verificationBatchExecutor, enableLegacyVerifierOperations: false, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    assert.notEqual(generationOne.generation.generationId, generationTwo.generation.generationId);
    const reviewerResponse = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({ pinnedGeneration: reviewerPin }))
    });
    const reviewerBody = await reviewerResponse.json() as { result: RunnerVerificationBatchResult };
    assert.equal(reviewerResponse.status, 200);
    assert.deepEqual(reviewerBody.result.generation, generationOne.generation);
    assert.equal(reviewerBody.result.workspaceFingerprint, generationOneWorkspaceFingerprint);
    assert.equal(reviewerBody.result.artifactManifest[0]?.sha256, createHash("sha256").update("generation one artifact").digest("hex"));
    assert.equal(stageFreshnessValidator.requests.length, 0);
    assert.equal(commandExecutor.requests.length, 1);

    const executedJobs = commandExecutor.requests.length;
    const unknownGeneration = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({
        pinnedGeneration: { ...reviewerPin, generationId: "00000000-0000-4000-8000-000000000997" }
      }))
    });
    assert.equal(unknownGeneration.status, 422);

    const mismatchedGenerationMetadata = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({
        pinnedGeneration: { ...reviewerPin, contentSha256: "0".repeat(64) }
      }))
    });
    assert.equal(mismatchedGenerationMetadata.status, 422);

    const mismatchedWorkspaceFingerprint = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({
        pinnedGeneration: { ...reviewerPin, workspaceFingerprint: "0".repeat(64) }
      }))
    });
    assert.equal(mismatchedWorkspaceFingerprint.status, 422);

    const mismatchedLogicalWorkspace = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({
        workspace: { rootKey: "agents", relativePath: "default" },
        pinnedGeneration: reviewerPin
      }))
    });
    assert.equal(mismatchedLogicalWorkspace.status, 422);
    assert.equal(commandExecutor.requests.length, executedJobs);
    assert.equal(stageFreshnessValidator.requests.length, 0);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("control-plane profile baseline 실패는 workspace.file-only batch도 PASS로 만들지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-profile-baseline-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
  await writeFile(join(projectSource, "report.md"), "verified batch artifact", "utf8");
  await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const commandExecutor = new FailingControlProfileExecutor();
  const verificationBatchExecutor = new FixedVerificationBatchExecutor({
    stageRoot,
    commandVerifierExecutor: commandExecutor,
    workspaceFileVerifierExecutor: new FixedWorkspaceFileVerifierExecutor({ workspaceRoots: {} }),
    stageFreshnessValidator: new RecordingStageFreshnessValidator()
  });
  const runner = await startRunner(createRunnerApp({
    token,
    executor: commandExecutor,
    verificationBatchExecutor,
    enableLegacyVerifierOperations: false,
    maxConcurrentJobs: 1,
    maxTimeoutMs: 120_000
  }));
  try {
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest({
        criteria: [{
          criterionId: "report-only",
          verifierKey: "workspace.file.v1",
          verifierDefinitionDigest: verifierDefinitionDigest("workspace.file.v1")!,
          artifactPath: "report.md"
        }]
      }))
    });
    assert.equal(response.status, 422);
    assert.deepEqual(commandExecutor.requests.map((request) => request.verifierKey), ["npm.typecheck.v1"]);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner verification batch는 trusted stager freshness가 없거나 batch 중 source가 바뀌면 PASS를 반환하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-batch-stale-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
  await writeFile(join(projectSource, "report.md"), "verified batch artifact", "utf8");
  await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const commandExecutor = new RecordingExecutor();
  const workspaceFileVerifierExecutor = new FixedWorkspaceFileVerifierExecutor({ workspaceRoots: {} });
  const stageFreshnessValidator = new RecordingStageFreshnessValidator();
  const verificationBatchExecutor = new FixedVerificationBatchExecutor({
    stageRoot,
    commandVerifierExecutor: commandExecutor,
    workspaceFileVerifierExecutor,
    stageFreshnessValidator
  });
  const runner = await startRunner(createRunnerApp({ token, executor: commandExecutor, workspaceFileVerifierExecutor, verificationBatchExecutor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    stageFreshnessValidator.rejectOnCall = 1;
    const staleBefore = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest())
    });
    assert.equal(staleBefore.status, 422);
    assert.equal(commandExecutor.requests.length, 0);

    stageFreshnessValidator.rejectOnCall = 3;
    const staleAfter = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(verificationBatchRequest())
    });
    assert.equal(staleAfter.status, 422);
    assert.equal(commandExecutor.requests.length, 1);
    assert.equal(stageFreshnessValidator.requests.length, 3);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner는 registry digest 불일치에서 workspace process를 시작하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-digest-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  const jobRoot = join(root, "jobs");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('must-not-exist', 'no')\"" } }), "utf8");
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots: { projects: workspaceRoot }, jobRoot, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 }));
  try {
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest({ verifierDefinitionDigest: "f".repeat(64) }))
    });
    assert.equal(response.status, 422);
    await assert.rejects(access(join(workspace, "must-not-exist")));
    await assert.rejects(access(jobRoot));
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner는 stale staging fingerprint에서 verifier child를 시작하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stale-stage-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  const jobRoot = join(root, "jobs");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('must-not-exist', 'no')\"" } }), "utf8");
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots: { projects: workspaceRoot }, jobRoot, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 }));
  try {
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest({ workspaceFingerprint: "0".repeat(64) }))
    });
    assert.equal(response.status, 422);
    await assert.rejects(access(join(workspace, "must-not-exist")));
    await assert.rejects(access(jobRoot));
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner는 staged lockfile이 image dependency와 다르면 verifier child를 시작하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-lock-mismatch-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  const jobRoot = join(root, "jobs");
  await mkdir(workspace, { recursive: true });
  await Promise.all([
    writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('must-not-exist', 'no')\"" } }), "utf8"),
    writeFile(join(workspace, "package-lock.json"), '{"lockfileVersion":3}', "utf8")
  ]);
  const executor = new FixedCommandVerifierExecutor({
    workspaceRoots: { projects: workspaceRoot },
    jobRoot,
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000,
    dependencyLockDigest: "0".repeat(64)
  });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 }));
  try {
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest({ workspaceFingerprint: await fingerprintVerifierWorkspace(workspace) }))
    });
    assert.equal(response.status, 422);
    await assert.rejects(access(join(workspace, "must-not-exist")));
    await assert.rejects(access(jobRoot));
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner는 image-owned harness를 실행하고 workspace npm lifecycle script를 호출하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-snapshot-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  const jobRoot = join(root, "jobs");
  const lifecycleSentinel = join(root, "package-lifecycle-ran");
  const lifecycleCommand = `node -e ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(lifecycleSentinel)}, "yes")`)}`;
  const [controlPlaneVerifierRegistryReference, controlPlaneWorkerVerifierReference] = await Promise.all([
    readFile(join(process.cwd(), "src", "shared", "verifier-registry.ts"), "utf8"),
    readFile(join(process.cwd(), "src", "worker", "verifiers.ts"), "utf8")
  ]);
  await Promise.all([
    mkdir(join(workspace, "test"), { recursive: true }),
    mkdir(join(workspace, "src", "shared"), { recursive: true }),
    mkdir(join(workspace, "src", "worker"), { recursive: true }),
    mkdir(join(workspace, "web", "src"), { recursive: true })
  ]);
  await Promise.all([
    writeFile(join(workspace, "package.json"), JSON.stringify({ private: true, type: "module", scripts: {
      pretypecheck: lifecycleCommand,
      typecheck: lifecycleCommand,
      posttypecheck: lifecycleCommand,
      pretest: lifecycleCommand,
      test: lifecycleCommand,
      posttest: lifecycleCommand,
      prebuild: lifecycleCommand,
      build: lifecycleCommand,
      postbuild: lifecycleCommand
    } }), "utf8"),
    writeFile(join(workspace, "test", "pass.test.ts"), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('image-owned harness', () => assert.equal(1, 1));\n", "utf8"),
    writeFile(join(workspace, "src", "shared", "verifier-registry.ts"), controlPlaneVerifierRegistryReference, "utf8"),
    writeFile(join(workspace, "src", "worker", "verifiers.ts"), controlPlaneWorkerVerifierReference, "utf8"),
    writeFile(join(workspace, "web", "index.html"), "<!doctype html><html><body><div id=\"root\"></div><script type=\"module\" src=\"/src/main.tsx\"></script></body></html>\n", "utf8"),
    writeFile(join(workspace, "web", "src", "main.tsx"), "export {};\n", "utf8")
  ]);
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots: { projects: workspaceRoot }, jobRoot, maxConcurrentJobs: 1, maxTimeoutMs: 300_000 });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest({ workspaceFingerprint: await fingerprintVerifierWorkspace(workspace) }))
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { result: RunnerCommandVerifierResult };
    assert.equal(body.result.outcome, "pass", body.result.outputExcerpt);
    assert.equal(body.result.exitCode, 0);
    await assert.rejects(access(lifecycleSentinel));
    assert.deepEqual(await readdir(jobRoot), []);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner snapshot build는 candidate Vite config 대신 control-plane config로 실행한다", async () => {
  const workspace = process.cwd();
  const jobRoot = await mkdtemp(join(tmpdir(), "r2studio-runner-vite-"));
  const executor = new FixedCommandVerifierExecutor({
    workspaceRoots: { project: dirname(workspace) },
    jobRoot,
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000
  });
  try {
    const result = await executor.execute({
      verifierKey: "npm.build.v1",
      verifierDefinitionDigest: verifierDefinitionDigest("npm.build.v1")!,
      timeoutMs: 120_000,
      workspaceFingerprint: await fingerprintVerifierWorkspace(workspace),
      workspace: { rootKey: "project", relativePath: basename(workspace) }
    });
    assert.equal(result.outcome, "pass", result.outputExcerpt);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(await readdir(jobRoot), []);
  } finally {
    await rm(jobRoot, { recursive: true, force: true });
  }
});

function commandRequest(overrides: Partial<RunnerCommandVerifierRequest> = {}): { version: 1; operation: "command_verifier"; payload: RunnerCommandVerifierRequest } {
  return {
    version: 1,
    operation: "command_verifier",
    payload: {
      verifierKey: "npm.test.v1",
      verifierDefinitionDigest: verifierDefinitionDigest("npm.test.v1")!,
      timeoutMs: 300_000,
      workspaceFingerprint: "0".repeat(64),
      workspace: { rootKey: "projects", relativePath: "project" },
      ...overrides
    }
  };
}

function workspaceFileRequest(overrides: Partial<RunnerWorkspaceFileVerifierRequest> = {}): { version: 1; operation: "workspace_file_verifier"; payload: RunnerWorkspaceFileVerifierRequest } {
  return {
    version: 1,
    operation: "workspace_file_verifier",
    payload: {
      verifierKey: "workspace.file.v1",
      verifierDefinitionDigest: verifierDefinitionDigest("workspace.file.v1")!,
      artifactPath: "report.md",
      workspaceFingerprint: "0".repeat(64),
      workspace: { rootKey: "projects", relativePath: "project" },
      ...overrides
    }
  };
}

function verificationBatchRequest(overrides: Partial<RunnerVerificationBatchRequest> = {}): { version: 1; operation: "verification_batch"; payload: RunnerVerificationBatchRequest } {
  return {
    version: 1,
    operation: "verification_batch",
    payload: {
      requestId: "00000000-0000-4000-8000-000000000001",
      criteriaContractDigest: "a".repeat(64),
      workspace: { rootKey: "projects", relativePath: "default" },
      criteria: [
        { criterionId: "typecheck", verifierKey: "npm.typecheck.v1", verifierDefinitionDigest: verifierDefinitionDigest("npm.typecheck.v1")! },
        { criterionId: "report", verifierKey: "workspace.file.v1", verifierDefinitionDigest: verifierDefinitionDigest("workspace.file.v1")!, artifactPath: "report.md" }
      ],
      ...overrides
    }
  };
}

function authorizationHeaders(): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function startRunner(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(app);
  await new Promise<void>((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectStart);
      resolveStart();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("runner test server 주소를 확인할 수 없습니다.");
  return { baseUrl: `http://127.0.0.1:${address.port}`, close: () => closeServer(server) };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}
