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
  waitForConfiguredRunnerReady,
  type RunnerClient,
  type RunnerCodexRequest,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult,
  type RunnerWorkspaceFileVerifierRequest,
  type RunnerWorkspaceFileVerifierResult
} from "../src/worker/runner-client.js";
import { RunnerCodexRuntime, type RuntimeAgent } from "../src/worker/runtime.js";
import { criteriaFromInput, evaluateVerificationBatch } from "../src/worker/verifiers.js";
import { ensureWorkspaceReference } from "../src/worker/workspace-policy.js";
import { VERIFIER_REGISTRY_DIGEST, verifierDefinitionDigest } from "../src/shared/verifier-registry.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";

const emptyHash = createHash("sha256").update("").digest("hex");

class RecordingRunnerClient implements RunnerClient {
  public readonly codexRequests: RunnerCodexRequest[] = [];
  public readonly verifierRequests: RunnerCommandVerifierRequest[] = [];
  public readonly workspaceFileRequests: RunnerWorkspaceFileVerifierRequest[] = [];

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
  for (const operation of ["codex", "command_verifier", "workspace_file_verifier"] as const) {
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

test("runner health capability가 없으면 checkout 전 preflight가 fail-closed 한다", async () => {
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
      limits: { maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const runner = new HttpRunnerClient("https://runner.example.test", "0123456789abcdef0123456789abcdef", fetchImplementation);
  await runner.preflight("command_verifier");
  await assert.rejects(() => runner.preflight("workspace_file_verifier"), (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "workspace_file_verifier");
  await assert.rejects(() => runner.preflight("codex"), (error: unknown) => error instanceof RunnerUnavailableError && error.operation === "codex");
  assert.equal(healthRequests, 1);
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
    assert.equal(runner.verifierRequests.length, 1);
    assert.deepEqual(runner.verifierRequests[0]?.workspace, { rootKey: "test", relativePath: "workspace" });
    assert.match(runner.verifierRequests[0]?.verifierDefinitionDigest ?? "", /^[a-f0-9]{64}$/);
    await assert.rejects(access(join(workspace.path, "local-sentinel")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifier 실행 중 source revision이 바뀌면 원격 PASS를 완료 근거로 승격하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-source-race-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const mutatingRunner: RunnerClient = {
    assertAvailable(): void {
      // test double은 transport/capability preflight를 통과한다.
    },
    async preflightReadiness(): Promise<void> {
      // 이 test는 verifier 결과와 source revision 결합만 검증한다.
    },
    async preflight(): Promise<void> {
      // 이 test는 verifier 결과와 source revision 결합만 검증한다.
    },
    async runCodex(): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(): Promise<RunnerCommandVerifierResult> {
      await writeFile(join(workspace.path, "changed-during-verification.txt"), "changed", "utf8");
      return { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "remote pass" };
    },
    async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
      return workspaceFilePass(input.artifactPath);
    }
  };
  try {
    await writeFile(join(workspace.path, "package.json"), "{}", "utf8");
    const sourceBefore = await fingerprintVerifierWorkspace(workspace.path);
    const criteria = criteriaFromInput([{ id: "npm-test", description: "source revision race를 검증한다.", verifierKey: "npm.test.v1", verifierConfig: {} }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: mutatingRunner });
    assert.equal(batch.workspaceFingerprint, sourceBefore);
    assert.equal(batch.outcome, "error");
    assert.equal(batch.results[0]?.outcome, "error");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in-process runner가 모순된 verifier 결과를 반환해도 PASS evidence로 저장하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-invalid-result-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const malformedRunner: RunnerClient = {
    assertAvailable(): void {
      // transport 검증을 우회한 결과도 소비 지점에서 다시 거부해야 한다.
    },
    async preflight(): Promise<void> {
      // malformed result 검증은 health probe와 독립적으로 소비 지점에서 수행한다.
    },
    async preflightReadiness(): Promise<void> {
      // 테스트는 verifier 결과 소비 경로만 검증한다.
    },
    async runCodex(): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(): Promise<RunnerCommandVerifierResult> {
      return {
        outcome: "pass",
        exitCode: null,
        durationMs: 1,
        stdoutSha256: emptyHash,
        stderrSha256: emptyHash,
        outputExcerpt: "malformed"
      } as unknown as RunnerCommandVerifierResult;
    },
    async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
      return workspaceFilePass(input.artifactPath);
    }
  };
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
    assert.equal(runner.workspaceFileRequests.length, 1);
    assert.deepEqual(runner.workspaceFileRequests[0]?.workspace, { rootKey: "test", relativePath: "workspace" });
    assert.equal(runner.workspaceFileRequests[0]?.artifactPath, "report.md");
    assert.equal(runner.workspaceFileRequests[0]?.verifierKey, "workspace.file.v1");
    assert.match(runner.workspaceFileRequests[0]?.verifierDefinitionDigest ?? "", /^[a-f0-9]{64}$/);
    const serializedRequest = JSON.stringify(runner.workspaceFileRequests[0]);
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
  const mismatchedRunner: RunnerClient = {
    assertAvailable(): void {
      // 이 fixture는 health preflight 뒤 result 소비 검증만 다룬다.
    },
    async preflight(): Promise<void> {
      // transport 준비 상태는 artifact binding과 독립적이다.
    },
    async preflightReadiness(): Promise<void> {
      // scheduler 기동 대기는 이 fixture의 범위 밖이다.
    },
    async runCodex(): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(): Promise<RunnerCommandVerifierResult> {
      return { outcome: "error", exitCode: null, durationMs: 0, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "unused" };
    },
    async runWorkspaceFileVerifier(): Promise<RunnerWorkspaceFileVerifierResult> {
      return workspaceFilePass("different-report.md");
    }
  };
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

test("workspace.file verifier 실행 중 source revision이 바뀌면 원격 PASS를 완료 근거로 승격하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-artifact-race-"));
  const workspace = await ensureWorkspaceReference({ rootKey: "test", relativePath: "workspace" }, { test: root });
  const mutatingRunner: RunnerClient = {
    assertAvailable(): void {
      // test double은 checkout capability를 통과한 상태다.
    },
    async preflightReadiness(): Promise<void> {
      // scheduler 대기는 이 test의 범위 밖이다.
    },
    async preflight(): Promise<void> {
      // 이 test는 source revision 결합을 검증한다.
    },
    async runCodex(): Promise<unknown> {
      return { summary: "unused" };
    },
    async runCommandVerifier(): Promise<RunnerCommandVerifierResult> {
      return { outcome: "error", exitCode: null, durationMs: 0, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "unused" };
    },
    async runWorkspaceFileVerifier(input: RunnerWorkspaceFileVerifierRequest): Promise<RunnerWorkspaceFileVerifierResult> {
      await writeFile(join(workspace.path, "changed-during-artifact-verification.txt"), "changed", "utf8");
      return workspaceFilePass(input.artifactPath);
    }
  };
  try {
    await writeFile(join(workspace.path, "report.md"), "before", "utf8");
    const criteria = criteriaFromInput([{ id: "report", description: "artifact source revision race를 검증한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "report.md" } }]);
    const batch = await evaluateVerificationBatch({ criteria, workspace, runnerClient: mutatingRunner });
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
