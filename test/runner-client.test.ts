import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createRunnerClientFromEnvironment,
  HttpRunnerClient,
  RunnerUnavailableError,
  UnavailableRunnerClient,
  verificationBatchTransportTimeoutMs,
  waitForConfiguredRunnerReady,
  type RunnerClient,
  type RunnerCodexRequest,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult,
  type RunnerVerificationBatchRequest,
  type RunnerVerificationBatchResult,
  type RunnerWorkspaceFileVerifierRequest,
  type RunnerWorkspaceFileVerifierResult
} from "../src/worker/runner-client.js";
import { RunnerCodexRuntime, type RuntimeAgent } from "../src/worker/runtime.js";
import { criteriaFromInput, evaluateVerificationBatch } from "../src/worker/verifiers.js";
import { ensureWorkspaceReference } from "../src/worker/workspace-policy.js";
import { VERIFIER_REGISTRY_DIGEST, verifierDefinitionDigest } from "../src/shared/verifier-registry.js";
import { runnerVerificationBatchResultSchema, type RunnerResolvedVerificationTarget } from "../src/shared/runner-contract.js";
import type { CandidateGenerationPin } from "../src/shared/candidate-generation.js";
import type { RunnerGenerationPin } from "../src/shared/runner-generation.js";

const emptyHash = createHash("sha256").update("").digest("hex");
const testControlProfile = {
  id: "runner-client-test.v1",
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
    result: { outcome: "pass" as const, exitCode: 0 as const, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "control profile baseline pass" }
  };
}

test("verification batch transport timeout은 항상 실행되는 control-plane baseline 슬롯을 포함한다", () => {
  assert.equal(verificationBatchTransportTimeoutMs(1), 720_000);
  assert.equal(verificationBatchTransportTimeoutMs(2), 1_065_000);
  assert.throws(() => verificationBatchTransportTimeoutMs(0));
});

class RecordingRunnerClient implements RunnerClient {
  public readonly codexRequests: RunnerCodexRequest[] = [];
  public readonly verifierRequests: RunnerCommandVerifierRequest[] = [];
  public readonly workspaceFileRequests: RunnerWorkspaceFileVerifierRequest[] = [];
  public readonly verificationBatchRequests: RunnerVerificationBatchRequest[] = [];

  public assertAvailable(): void {
    // Test double은 모든 capability를 명시적으로 허용한다.
  }

  public async preflight(): Promise<void> {
    // Test double은 health/capability를 모두 준비된 것으로 표현한다.
  }

  public async preflightReadiness(): Promise<void> {
    // scheduler 기동 대기는 test double의 ready 상태를 그대로 사용한다.
  }

  public async runCodex(input: RunnerCodexRequest): Promise<unknown> {
    this.codexRequests.push(input);
    return {
      summary: "격리 runner가 구조화 결과를 반환했습니다.",
      taskPatch: { status: "in_progress", nextAction: "다음 checkpoint를 기록합니다." },
      checkpoint: { artifacts: ["reports/result.md"], verification: [], blockers: [], nextAction: "독립 verifier를 기다립니다." }
    };
  }

  public async runCommandVerifier(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    this.verifierRequests.push(input);
    return {
      outcome: "pass",
      exitCode: 0,
      durationMs: 12,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "remote verifier pass"
    };
  }

  public async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
    this.workspaceFileRequests.push(input);
    return workspaceFilePass(input.artifactPath);
  }

  public async runVerificationBatch(input: RunnerVerificationBatchRequest): Promise<RunnerVerificationBatchResult> {
    this.verificationBatchRequests.push(input);
    const startedAt = new Date();
    const results = input.criteria.map((criterion) => criterion.verifierKey === "workspace.file.v1"
      ? { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...workspaceFilePass(criterion.artifactPath) }
      : { criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "pass", exitCode: 0, durationMs: 12, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "remote verifier pass", artifact: null }
    );
    const artifactManifest = results.flatMap((result) => result.artifact ? [result.artifact] : []).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const target = verificationTargetFixture(input, "recording", "00000000-0000-4000-8000-000000000201");
    const { workspaceFingerprint, generation, resolvedVerificationTarget } = target;
    return runnerVerificationBatchResultSchema.parse({
      requestId: input.requestId,
      registryDigest: VERIFIER_REGISTRY_DIGEST,
      criteriaContractDigest: input.criteriaContractDigest,
      resolvedVerificationTarget,
      workspaceFingerprint,
      generation,
      controlProfile: testControlProfile,
      controlProfileReceipt: controlProfileReceipt(workspaceFingerprint, generation),
      environmentFingerprint: { runner: "recording-runner", node: process.version, platform: process.platform, arch: process.arch, registryDigest: VERIFIER_REGISTRY_DIGEST, verifierImageDigest: "c".repeat(64) },
      artifactManifest,
      artifactManifestSha256: sha256(stableJson(artifactManifest)),
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      results
    });
  }
}

function agent(overrides: Partial<RuntimeAgent> = {}): RuntimeAgent {
  return {
    id: "agent-1",
    slug: "builder",
    name: "Builder",
    role: "Builder",
    runtimeType: "codex_cli",
    model: null,
    workspacePath: "/raw/path-must-not-leave-worker",
    workspaceRootKey: "projects",
    workspaceRelativePath: "r2studio",
    codexHomePath: "/raw/codex-home-must-not-leave-worker",
    maxRuntimeSeconds: 30,
    maxMonthlyCents: 1_000,
    monthlySpendCents: 0,
    estimatedRunCents: 1,
    allowedTools: ["filesystem", "test"],
    ...overrides
  };
}

test("runner 설정이 없으면 Codex와 모든 verifier capability를 fail-closed 한다", () => {
  const runner = createRunnerClientFromEnvironment({});
  for (const operation of ["codex", "command_verifier", "workspace_file_verifier", "verification_batch"] as const) {
    assert.throws(
      () => runner.assertAvailable(operation),
      (error: unknown) => error instanceof RunnerUnavailableError && error.operation === operation
    );
  }
});

test("runner HTTP 응답의 verifier outcome과 exit code가 모순되면 fail-closed 한다", async () => {
  let requestInit: RequestInit | undefined;
  const fetchImplementation = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requestInit = init;
    return new Response(JSON.stringify({
      result: {
        outcome: "pass",
        exitCode: null,
        durationMs: 1,
        stdoutSha256: emptyHash,
        stderrSha256: emptyHash,
        outputExcerpt: "invalid pass"
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const runner = new HttpRunnerClient("https://runner.example.test", "0123456789abcdef0123456789abcdef", fetchImplementation);
  await assert.rejects(
    () => runner.runCommandVerifier({
      verifierKey: "npm.test.v1",
      verifierDefinitionDigest: "0".repeat(64),
      timeoutMs: 1_000,
      workspaceFingerprint: "0".repeat(64),
      workspace: { rootKey: "projects", relativePath: "r2studio" }
    }),
    RunnerUnavailableError
  );
  assert.equal(requestInit?.redirect, "error");
});

test("runner HTTP 응답의 workspace artifact PASS가 artifact 없이 오면 fail-closed 한다", async () => {
  const fetchImplementation = (async (): Promise<Response> => new Response(JSON.stringify({
    result: {
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "artifact missing",
      artifact: null
    }
  }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const runner = new HttpRunnerClient("https://runner.example.test", "0123456789abcdef0123456789abcdef", fetchImplementation);
  await assert.rejects(
    () => runner.runWorkspaceFileVerifier({ verifierKey: "workspace.file.v1", verifierDefinitionDigest: verifierDefinitionDigest("workspace.file.v1")!, artifactPath: "report.md", workspaceFingerprint: "0".repeat(64), workspace: { rootKey: "projects", relativePath: "r2studio" } }),
    (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "workspace_file_verifier"
  );
});

test("runner health capability가 없으면 매 checkout preflight에서 live health로 fail-closed 한다", async () => {
  let healthRequests = 0;
  const fetchImplementation = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/v1/health");
    healthRequests += 1;
    return new Response(JSON.stringify({
      version: 1,
      ready: true,
      capabilities: ["command_verifier"],
      verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
      controlProfile: testControlProfile,
      limits: { maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const runner = new HttpRunnerClient("https://runner.example.test", "0123456789abcdef0123456789abcdef", fetchImplementation);
  await runner.preflight("command_verifier");
  await assert.rejects(() => runner.preflight("verification_batch"), (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "verification_batch");
  await assert.rejects(() => runner.preflight("workspace_file_verifier"), (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "workspace_file_verifier");
  await assert.rejects(() => runner.preflight("codex"), (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "codex");
  assert.equal(healthRequests, 4);
});

test("command verifier registry digest 불일치와 runner 기동 race는 lease 전 preflight에서 차단한다", async () => {
  let healthRequests = 0;
  const fetchImplementation = (async (): Promise<Response> => {
    healthRequests += 1;
    return new Response(JSON.stringify({
      version: 1,
      ready: healthRequests >= 2,
      capabilities: ["command_verifier"],
      verifierRegistryDigest: "0".repeat(64),
      controlProfile: testControlProfile,
      limits: { maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const environment = {
    R2STUDIO_RUNNER_URL: "https://runner.example.test",
    R2STUDIO_RUNNER_TOKEN: "0123456789abcdef0123456789abcdef"
  };
  await waitForConfiguredRunnerReady(environment, {
    maxWaitMs: 100,
    initialDelayMs: 1,
    maxDelayMs: 1,
    fetchImplementation,
    sleep: async () => undefined
  });
  const runner = new HttpRunnerClient("https://runner.example.test", environment.R2STUDIO_RUNNER_TOKEN, fetchImplementation);
  await assert.rejects(() => runner.preflight("command_verifier"), RunnerUnavailableError);
  assert.ok(healthRequests >= 3);
});

test("운영 control-plane profile pin과 다른 runner health는 checkout 전에 차단된다", async () => {
  const fetchImplementation = (async (): Promise<Response> => new Response(JSON.stringify({
    version: 1,
    ready: true,
    capabilities: ["verification_batch"],
    verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
    controlProfile: { ...testControlProfile, suiteDigest: "c".repeat(64) },
    limits: { maxConcurrentJobs: 1, maxTimeoutMs: 300_000 }
  }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const runner = createRunnerClientFromEnvironment({
    R2STUDIO_RUNNER_URL: "https://runner.example.test",
    R2STUDIO_RUNNER_TOKEN: "0123456789abcdef0123456789abcdef",
    R2STUDIO_RUNNER_REQUIRED_PROFILE_ID: testControlProfile.id,
    R2STUDIO_RUNNER_REQUIRED_PROFILE_DIGEST: testControlProfile.digest,
    R2STUDIO_RUNNER_REQUIRED_PROFILE_SUITE_DIGEST: testControlProfile.suiteDigest,
    R2STUDIO_RUNNER_REQUIRED_PROFILE_TRUST_LEVEL: testControlProfile.trustLevel
  }, fetchImplementation);
  await assert.rejects(() => runner.preflight("verification_batch"), (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "verification_batch");
});

test("Codex runner 요청에는 logical workspace와 prompt만 포함하고 raw 경로를 보내지 않는다", async () => {
  const runner = new RecordingRunnerClient();
  const result = await new RunnerCodexRuntime(runner).run({
    prompt: "현재 Issue를 처리한다.",
    agent: agent(),
    task: { id: "issue-1", title: "격리 실행", workspacePath: "/raw/task-must-not-leave-worker" },
    wiki: [{ title: "운영 규약", sourcePath: "/raw/wiki-must-not-leave-worker" }],
    skills: [{ slug: "typescript", sourcePath: "/raw/skill-must-not-leave-worker" }]
  });
  assert.equal(result.summary, "격리 runner가 구조화 결과를 반환했습니다.");
  assert.deepEqual(runner.codexRequests[0]?.workspace, { rootKey: "projects", relativePath: "r2studio" });
  const serializedRequest = JSON.stringify(runner.codexRequests[0]);
  assert.equal(serializedRequest.includes("/raw/path-must-not-leave-worker"), false);
  assert.equal(serializedRequest.includes("/raw/codex-home-must-not-leave-worker"), false);
  assert.equal(serializedRequest.includes("/raw/task-must-not-leave-worker"), false);
  assert.equal(serializedRequest.includes("/raw/wiki-must-not-leave-worker"), false);
  assert.equal(serializedRequest.includes("/raw/skill-must-not-leave-worker"), false);
});

test("command verifier는 local npm을 실행하지 않고 runner의 logical workspace 요청을 사용한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-command-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const runner = new RecordingRunnerClient();
  try {
    await writeFile(join(workspace.path, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('local-sentinel', 'must-not-run')\"" } }), "utf8");
    const criteria = criteriaFromInput([{ id: "npm-test", description: "격리 runner가 npm test를 실행한다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: runner });
    assert.equal(batch.outcome, "passed");
    assert.equal(runner.verificationBatchRequests.length, 1);
    assert.deepEqual(runner.verificationBatchRequests[0]?.verificationTarget, { kind: "current_stage", workspace: { rootKey: "test", relativePath: "workspace" } });
    assert.match(runner.verificationBatchRequests[0]?.criteria[0]?.verifierDefinitionDigest ?? "", /^[a-f0-9]{64}$/);
    await assert.rejects(access(join(workspace.path, "local-sentinel")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Worker는 source fingerprint를 계산하지 않고 Runner snapshot hash만 evidence로 저장한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-source-race-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const runner = runnerWithBatch(async (input) => {
      await writeFile(join(workspace.path, "changed-during-verification.txt"), "changed", "utf8");
      const criterion = input.criteria[0]!;
      return batchResult(input, [{ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "runner snapshot pass", artifact: null }]);
    });
  try {
    await writeFile(join(workspace.path, "package.json"), "{}", "utf8");
    const criteria = criteriaFromInput([{ id: "npm-test", description: "source revision race를 검증한다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: runner });
    assert.equal(batch.outcome, "passed");
    assert.equal(batch.workspaceFingerprint, sha256("test-runner-stage:test:workspace"));
    await access(join(workspace.path, "changed-during-verification.txt"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Reviewer는 Builder generation과 logical workspace를 runner 요청에 pin하고 generation 불일치 응답을 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-reviewer-pin-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const pin: RunnerGenerationPin = {
    generationId: "00000000-0000-4000-8000-000000000301",
    contentSha256: sha256("builder-generation-content"),
    stageFormatVersion: 1,
    workspace: { rootKey: "test", relativePath: "workspace" },
    workspaceFingerprint: sha256("builder-workspace-fingerprint")
  };
  let pinnedRequest: RunnerVerificationBatchRequest | undefined;
  const matchingRunner = runnerWithBatch(async (input) => {
    pinnedRequest = input;
    const criterion = input.criteria[0]!;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "pinned generation pass",
      artifact: null
    }]);
  });
  const mismatchedGenerationRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "wrong generation pass",
      artifact: null
    }], {
      generation: {
        generationId: "00000000-0000-4000-8000-000000000302",
        contentSha256: sha256("different-generation-content"),
        stageFormatVersion: 1
      }
    });
  });
  const mismatchedProfileRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "wrong profile pass",
      artifact: null
    }], {
      controlProfile: { ...testControlProfile, digest: "c".repeat(64) }
    });
  });
  const mismatchedReceiptRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    const generation = verificationTargetFixture(input, "test-runner", "00000000-0000-4000-8000-000000000202").generation;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "wrong baseline receipt pass",
      artifact: null
    }], {
      controlProfileReceipt: controlProfileReceipt("0".repeat(64), generation)
    });
  });
  try {
    const criteria = criteriaFromInput([{ id: "npm-test", description: "Reviewer는 Builder가 검증한 generation만 재검증한다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const matchingBatch = await evaluateVerificationBatch({ criteria, workspace, pinnedGeneration: pin, runnerClient: matchingRunner });
    assert.equal(matchingBatch.outcome, "passed");
    assert.deepEqual(pinnedRequest?.verificationTarget, { kind: "stage_pin", pin });
    assert.equal(matchingBatch.workspaceFingerprint, pin.workspaceFingerprint);
    assert.deepEqual(matchingBatch.generation, {
      generationId: pin.generationId,
      contentSha256: pin.contentSha256,
      stageFormatVersion: pin.stageFormatVersion
    });

    const mismatchedBatch = await evaluateVerificationBatch({ criteria, workspace, pinnedGeneration: pin, runnerClient: mismatchedGenerationRunner });
    assert.equal(mismatchedBatch.outcome, "error");
    assert.equal(mismatchedBatch.generation, null);
    assert.equal(mismatchedBatch.results[0]?.outcome, "error");

    const mismatchedProfileBatch = await evaluateVerificationBatch({
      criteria,
      workspace,
      pinnedGeneration: pin,
      pinnedControlProfile: testControlProfile,
      runnerClient: mismatchedProfileRunner
    });
    assert.equal(mismatchedProfileBatch.outcome, "error");
    assert.equal(mismatchedProfileBatch.controlProfile, null);

    const mismatchedReceiptBatch = await evaluateVerificationBatch({
      criteria,
      workspace,
      pinnedGeneration: pin,
      pinnedControlProfile: testControlProfile,
      runnerClient: mismatchedReceiptRunner
    });
    assert.equal(mismatchedReceiptBatch.outcome, "error");
    assert.equal(mismatchedReceiptBatch.controlProfileReceipt, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Worker는 resolved verification target의 downgrade·pin 불일치·current-stage workspace 대체를 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-resolved-target-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const pin: RunnerGenerationPin = {
    generationId: "00000000-0000-4000-8000-000000000304",
    contentSha256: sha256("resolved-target-builder-content"),
    stageFormatVersion: 1,
    workspace: { rootKey: "test", relativePath: "workspace" },
    workspaceFingerprint: sha256("resolved-target-builder-workspace")
  };
  const pinnedMismatchRunner = runnerWithBatch(async (input) => {
    if (input.verificationTarget.kind !== "stage_pin") throw new Error("stage pin target이 필요합니다.");
    const criterion = input.criteria[0]!;
    const substitutedPin: RunnerGenerationPin = {
      ...input.verificationTarget.pin,
      generationId: "00000000-0000-4000-8000-000000000305",
      contentSha256: sha256("substituted-stage-content")
    };
    const substitutedGeneration = runnerGenerationFromPin(substitutedPin);
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "substituted stage pin",
      artifact: null
    }], {
      workspaceFingerprint: substitutedPin.workspaceFingerprint,
      generation: substitutedGeneration,
      resolvedVerificationTarget: { kind: "stage_pin", pin: substitutedPin },
      controlProfileReceipt: controlProfileReceipt(substitutedPin.workspaceFingerprint, substitutedGeneration)
    });
  });
  const currentWorkspaceSubstitutionRunner = runnerWithBatch(async (input) => {
    if (input.verificationTarget.kind !== "current_stage") throw new Error("current stage target이 필요합니다.");
    const criterion = input.criteria[0]!;
    const substitutedPin: RunnerGenerationPin = {
      generationId: "00000000-0000-4000-8000-000000000306",
      contentSha256: sha256("substituted-current-stage-content"),
      stageFormatVersion: 1,
      workspace: { rootKey: "test", relativePath: "different-workspace" },
      workspaceFingerprint: sha256("substituted-current-stage-workspace")
    };
    const substitutedGeneration = runnerGenerationFromPin(substitutedPin);
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "substituted current stage workspace",
      artifact: null
    }], {
      workspaceFingerprint: substitutedPin.workspaceFingerprint,
      generation: substitutedGeneration,
      resolvedVerificationTarget: { kind: "stage_pin", pin: substitutedPin },
      controlProfileReceipt: controlProfileReceipt(substitutedPin.workspaceFingerprint, substitutedGeneration)
    });
  });
  const candidateDowngradeRunner = runnerWithBatch(async (input) => {
    if (input.verificationTarget.kind !== "stage_pin") throw new Error("stage pin target이 필요합니다.");
    const criterion = input.criteria[0]!;
    const candidateGenerationId = "00000000-0000-4000-8000-000000000307";
    const candidatePin: CandidateGenerationPin = {
      executionId: candidateGenerationId,
      binding: {
        issueId: "00000000-0000-4000-8000-000000000308",
        heartbeatRunId: "00000000-0000-4000-8000-000000000309",
        executionContractRevision: 1,
        executionContractDigest: sha256("candidate-downgrade-contract")
      },
      inputGeneration: input.verificationTarget.pin,
      workspace: input.verificationTarget.pin.workspace,
      scopeSha256: sha256("candidate-downgrade-scope"),
      generation: {
        generationId: candidateGenerationId,
        contentSha256: sha256("candidate-downgrade-content"),
        stageFormatVersion: 1
      },
      workspaceFingerprint: sha256("candidate-downgrade-workspace"),
      changeManifestSha256: sha256("candidate-downgrade-changes"),
      manifestSha256: sha256("candidate-downgrade-manifest")
    };
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "candidate target substituted for stage pin",
      artifact: null
    }], {
      workspaceFingerprint: candidatePin.workspaceFingerprint,
      generation: candidatePin.generation,
      resolvedVerificationTarget: { kind: "candidate", pin: candidatePin },
      controlProfileReceipt: controlProfileReceipt(candidatePin.workspaceFingerprint, candidatePin.generation)
    });
  });
  try {
    const criteria = criteriaFromInput([{ id: "npm-test", description: "resolved target은 요청한 source evidence에 정확히 결속된다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const pinnedBatch = await evaluateVerificationBatch({ criteria, workspace, pinnedGeneration: pin, runnerClient: pinnedMismatchRunner });
    assert.equal(pinnedBatch.outcome, "error");
    assert.equal(pinnedBatch.generation, null);
    assert.match(pinnedBatch.results[0]?.outputExcerpt ?? "", /resolved target이 Reviewer가 pin한 Builder stage generation/);

    const currentBatch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: currentWorkspaceSubstitutionRunner });
    assert.equal(currentBatch.outcome, "error");
    assert.equal(currentBatch.generation, null);
    assert.match(currentBatch.results[0]?.outputExcerpt ?? "", /current stage target이 같은 logical workspace/);

    const downgradedBatch = await evaluateVerificationBatch({ criteria, workspace, pinnedGeneration: pin, runnerClient: candidateDowngradeRunner });
    assert.equal(downgradedBatch.outcome, "error");
    assert.equal(downgradedBatch.generation, null);
    assert.match(downgradedBatch.results[0]?.outputExcerpt ?? "", /resolved target이 Reviewer가 pin한 Builder stage generation/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("candidate verification target은 full pin과 verifier image digest가 정확히 일치할 때만 evidence로 소비한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-candidate-target-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const candidateGenerationId = "00000000-0000-4000-8000-000000000351";
  const parentGeneration: RunnerGenerationPin = {
    generationId: "00000000-0000-4000-8000-000000000352",
    contentSha256: sha256("candidate-parent-content"),
    stageFormatVersion: 1,
    workspace: { rootKey: "test", relativePath: "workspace" },
    workspaceFingerprint: sha256("candidate-parent-workspace")
  };
  const pin: CandidateGenerationPin = {
    executionId: candidateGenerationId,
    binding: {
      issueId: "00000000-0000-4000-8000-000000000353",
      heartbeatRunId: "00000000-0000-4000-8000-000000000354",
      executionContractRevision: 2,
      executionContractDigest: sha256("candidate-contract")
    },
    inputGeneration: parentGeneration,
    workspace: parentGeneration.workspace,
    scopeSha256: sha256("candidate-scope"),
    generation: {
      generationId: candidateGenerationId,
      contentSha256: sha256("candidate-content"),
      stageFormatVersion: 1
    },
    workspaceFingerprint: sha256("candidate-workspace"),
    changeManifestSha256: sha256("candidate-change-manifest"),
    manifestSha256: sha256("candidate-manifest")
  };
  let requestedTarget: RunnerVerificationBatchRequest["verificationTarget"] | undefined;
  const matchingRunner = runnerWithBatch(async (input) => {
    requestedTarget = input.verificationTarget;
    const criterion = input.criteria[0]!;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "candidate full pin pass",
      artifact: null
    }]);
  });
  const replayedPin: CandidateGenerationPin = {
    ...pin,
    manifestSha256: sha256("candidate-replayed-manifest")
  };
  const replayedRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "candidate replayed manifest",
      artifact: null
    }], {
      workspaceFingerprint: replayedPin.workspaceFingerprint,
      generation: replayedPin.generation,
      resolvedVerificationTarget: { kind: "candidate", pin: replayedPin },
      controlProfileReceipt: controlProfileReceipt(replayedPin.workspaceFingerprint, replayedPin.generation)
    });
  });
  const imageMismatchRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    return batchResult(input, [{
      criterionId: criterion.criterionId,
      verifierKey: criterion.verifierKey,
      verifierDefinitionDigest: criterion.verifierDefinitionDigest,
      outcome: "pass",
      exitCode: 0,
      durationMs: 1,
      stdoutSha256: emptyHash,
      stderrSha256: emptyHash,
      outputExcerpt: "candidate different image",
      artifact: null
    }], {
      environmentFingerprint: {
        runner: "runner-client-test",
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        registryDigest: VERIFIER_REGISTRY_DIGEST,
        verifierImageDigest: "d".repeat(64)
      }
    });
  });
  try {
    const criteria = criteriaFromInput([{ id: "npm-test", description: "candidate full pin과 verifier image가 동일해야 한다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const matching = await evaluateVerificationBatch({
      criteria,
      workspace,
      verificationTarget: { kind: "candidate", pin },
      expectedVerifierImageDigest: "c".repeat(64),
      runnerClient: matchingRunner
    });
    assert.equal(matching.outcome, "passed");
    assert.deepEqual(requestedTarget, { kind: "candidate", pin });
    assert.deepEqual(matching.resolvedVerificationTarget, { kind: "candidate", pin });

    const replayed = await evaluateVerificationBatch({
      criteria,
      workspace,
      verificationTarget: { kind: "candidate", pin },
      runnerClient: replayedRunner
    });
    assert.equal(replayed.outcome, "error");
    assert.equal(replayed.resolvedVerificationTarget, null);
    assert.match(replayed.results[0]?.outputExcerpt ?? "", /candidate full pin과 일치하지 않습니다/);

    const imageMismatch = await evaluateVerificationBatch({
      criteria,
      workspace,
      verificationTarget: { kind: "candidate", pin },
      expectedVerifierImageDigest: "c".repeat(64),
      runnerClient: imageMismatchRunner
    });
    assert.equal(imageMismatch.outcome, "error");
    assert.equal(imageMismatch.resolvedVerificationTarget, null);
    assert.match(imageMismatch.results[0]?.outputExcerpt ?? "", /verifier image digest가 Builder evidence와 일치하지 않습니다/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in-process runner가 모순된 verifier 결과를 반환해도 PASS evidence로 저장하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-invalid-result-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const malformedRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    return {
      requestId: input.requestId,
      registryDigest: VERIFIER_REGISTRY_DIGEST,
      criteriaContractDigest: input.criteriaContractDigest,
      workspaceFingerprint: sha256("malformed"),
      controlProfile: testControlProfile,
      environmentFingerprint: { runner: "malformed", node: process.version, platform: process.platform, arch: process.arch, registryDigest: VERIFIER_REGISTRY_DIGEST },
      artifactManifest: [],
      artifactManifestSha256: sha256("[]"),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      results: [{ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, outcome: "pass", exitCode: null, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "malformed", artifact: null }]
    } as unknown as RunnerVerificationBatchResult;
  });
  try {
    const criteria = criteriaFromInput([{ id: "npm-test", description: "모순된 결과는 evidence가 될 수 없다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: malformedRunner });
    assert.equal(batch.outcome, "error");
    assert.equal(batch.results[0]?.outcome, "error");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace.file verifier는 Worker가 artifact manifest를 만들지 않고 logical workspace 요청만 runner에 전달한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-artifact-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const runner = new RecordingRunnerClient();
  try {
    await writeFile(join(workspace.path, "report.md"), "local artifact must stay unread by Worker test double", "utf8");
    const criteria = criteriaFromInput([{ id: "report", description: "runner가 artifact evidence를 생성한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "report.md" } }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: runner });
    assert.equal(batch.outcome, "passed");
    assert.equal(runner.verificationBatchRequests.length, 1);
    assert.deepEqual(runner.verificationBatchRequests[0]?.verificationTarget, { kind: "current_stage", workspace: { rootKey: "test", relativePath: "workspace" } });
    const requestCriterion = runner.verificationBatchRequests[0]?.criteria[0];
    assert.equal(requestCriterion?.verifierKey, "workspace.file.v1");
    if (!requestCriterion || requestCriterion.verifierKey !== "workspace.file.v1") assert.fail("workspace.file criterion이 필요합니다.");
    assert.equal(requestCriterion.artifactPath, "report.md");
    assert.match(requestCriterion.verifierDefinitionDigest, /^[a-f0-9]{64}$/);
    const serializedRequest = JSON.stringify(runner.verificationBatchRequests[0]);
    assert.equal(serializedRequest.includes(workspace.path), false);
    assert.equal(serializedRequest.includes("/raw/path-must-not-leave-worker"), false);
    assert.equal(batch.results[0]?.artifact?.relativePath, "report.md");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace.file verifier는 criterion과 다른 artifact manifest를 완료 근거로 허용하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-artifact-mismatch-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const mismatchedRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    const wrong = workspaceFilePass("different-report.md");
    return batchResult(input, [{ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...wrong }]);
  });
  try {
    await writeFile(join(workspace.path, "report.md"), "expected artifact", "utf8");
    const criteria = criteriaFromInput([{ id: "report", description: "요청한 artifact만 완료 근거가 된다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "report.md" } }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: mismatchedRunner });
    assert.equal(batch.outcome, "error");
    assert.equal(batch.results[0]?.outcome, "error");
    assert.equal(batch.results[0]?.artifact, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace.file batch의 artifact manifest digest 불일치는 PASS evidence로 승격하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-artifact-race-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const corruptManifestRunner = runnerWithBatch(async (input) => {
    const criterion = input.criteria[0]!;
    const result = workspaceFilePass(criterion.verifierKey === "workspace.file.v1" ? criterion.artifactPath : "report.md");
    return batchResult(input, [{ criterionId: criterion.criterionId, verifierKey: criterion.verifierKey, verifierDefinitionDigest: criterion.verifierDefinitionDigest, ...result }], { artifactManifestSha256: "0".repeat(64) });
  });
  try {
    await writeFile(join(workspace.path, "report.md"), "before", "utf8");
    const criteria = criteriaFromInput([{ id: "report", description: "artifact source revision race를 검증한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "report.md" } }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: corruptManifestRunner });
    assert.equal(batch.outcome, "error");
    assert.equal(batch.results[0]?.outcome, "error");
    assert.equal(batch.results[0]?.artifact, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function workspaceFilePass(artifactPath: string): RunnerWorkspaceFileVerifierResult {
  const artifactHash = createHash("sha256").update(`artifact:${artifactPath}`).digest("hex");
  return {
    outcome: "pass",
    exitCode: 0,
    durationMs: 12,
    stdoutSha256: emptyHash,
    stderrSha256: emptyHash,
    outputExcerpt: "remote workspace artifact pass",
    artifact: {
      relativePath: artifactPath,
      sha256: artifactHash,
      byteSize: 1,
      mediaType: "text/plain",
      resolvedPathHash: createHash("sha256").update(`workspace-relative:${artifactPath}`).digest("hex")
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

function runnerWithBatch(runVerificationBatch: (input: RunnerVerificationBatchRequest) => Promise<RunnerVerificationBatchResult>): RunnerClient {
  return {
    assertAvailable(): void {
      // 각 test가 runner preflight를 통과한 뒤 batch 소비 계약만 검증한다.
    },
    async preflightReadiness(): Promise<void> {
      // startup race는 runner-client transport test가 검증한다.
    },
    async preflight(): Promise<void> {
      // batch response binding과 독립적인 capability fixture다.
    },
    async runCodex(): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(): Promise<RunnerCommandVerifierResult> {
      return { outcome: "error", exitCode: null, durationMs: 0, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "unused" };
    },
    async runWorkspaceFileVerifier(): Promise<RunnerWorkspaceFileVerifierResult> {
      return { outcome: "error", exitCode: null, durationMs: 0, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "unused", artifact: null };
    },
    runVerificationBatch
  };
}

function batchResult(input: RunnerVerificationBatchRequest, results: readonly Record<string, unknown>[], overrides: Partial<Record<string, unknown>> = {}): RunnerVerificationBatchResult {
  const artifactManifest = results.flatMap((result) => {
    const artifact = result.artifact;
    return artifact !== null && typeof artifact === "object" ? [artifact] : [];
  }).sort((left, right) => String((left as { relativePath?: unknown }).relativePath ?? "").localeCompare(String((right as { relativePath?: unknown }).relativePath ?? "")));
  const startedAt = new Date().toISOString();
  const target = verificationTargetFixture(input, "test-runner", "00000000-0000-4000-8000-000000000202");
  const { workspaceFingerprint, generation, resolvedVerificationTarget } = target;
  return runnerVerificationBatchResultSchema.parse({
    requestId: input.requestId,
    registryDigest: VERIFIER_REGISTRY_DIGEST,
    criteriaContractDigest: input.criteriaContractDigest,
    resolvedVerificationTarget,
    workspaceFingerprint,
    generation,
    controlProfile: testControlProfile,
    controlProfileReceipt: controlProfileReceipt(workspaceFingerprint, generation),
    environmentFingerprint: { runner: "runner-client-test", node: process.version, platform: process.platform, arch: process.arch, registryDigest: VERIFIER_REGISTRY_DIGEST, verifierImageDigest: "c".repeat(64) },
    artifactManifest,
    artifactManifestSha256: sha256(stableJson(artifactManifest)),
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
    ...overrides
  });
}

function verificationTargetFixture(
  input: RunnerVerificationBatchRequest,
  source: string,
  currentGenerationId: string
): {
  workspaceFingerprint: string;
  generation: { generationId: string; contentSha256: string; stageFormatVersion: 1 };
  resolvedVerificationTarget: RunnerResolvedVerificationTarget;
} {
  const target = input.verificationTarget;
  if (target.kind === "stage_pin") {
    const generation = runnerGenerationFromPin(target.pin);
    return {
      workspaceFingerprint: target.pin.workspaceFingerprint,
      generation,
      resolvedVerificationTarget: { kind: "stage_pin", pin: target.pin }
    };
  }
  if (target.kind === "candidate") {
    return {
      workspaceFingerprint: target.pin.workspaceFingerprint,
      generation: target.pin.generation,
      resolvedVerificationTarget: { kind: "candidate", pin: target.pin }
    };
  }
  const workspaceFingerprint = sha256(`${source}-stage:${target.workspace.rootKey}:${target.workspace.relativePath}`);
  const generation = {
    generationId: currentGenerationId,
    contentSha256: sha256(`${source}-generation:${target.workspace.rootKey}:${target.workspace.relativePath}`),
    stageFormatVersion: 1 as const
  };
  const pin: RunnerGenerationPin = { ...generation, workspace: target.workspace, workspaceFingerprint };
  return {
    workspaceFingerprint,
    generation,
    resolvedVerificationTarget: { kind: "stage_pin", pin }
  };
}

function runnerGenerationFromPin(pin: RunnerGenerationPin): { generationId: string; contentSha256: string; stageFormatVersion: 1 } {
  return {
    generationId: pin.generationId,
    contentSha256: pin.contentSha256,
    stageFormatVersion: pin.stageFormatVersion
  };
}

test("사용 불가능한 runner는 command verifier를 error로 기록하고 local script를 실행하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-unavailable-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  try {
    await writeFile(join(workspace.path, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('local-sentinel', 'must-not-run')\"" } }), "utf8");
    const criteria = criteriaFromInput([{ id: "npm-test", description: "설정 없는 runner는 검증을 중단한다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: new UnavailableRunnerClient("test fixture") });
    assert.equal(batch.outcome, "error");
    assert.equal(batch.results[0]?.outcome, "error");
    await assert.rejects(access(join(workspace.path, "local-sentinel")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
