import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { access, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type express from "express";
import { createRunnerApp } from "../src/runner/app.js";
import { FixedCommandVerifierExecutor, type CommandVerifierExecutor } from "../src/runner/verifier-executor.js";
import { FixedWorkspaceFileVerifierExecutor } from "../src/runner/workspace-file-executor.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";
import { VERIFIER_REGISTRY_DIGEST, verifierDefinitionDigest } from "../src/shared/verifier-registry.js";
import type { RunnerCommandVerifierRequest, RunnerCommandVerifierResult, RunnerWorkspaceFileVerifierRequest, RunnerWorkspaceFileVerifierResult } from "../src/shared/runner-contract.js";

const token = "0123456789abcdef0123456789abcdef";
const emptyHash = createHash("sha256").update("").digest("hex");

class RecordingExecutor implements CommandVerifierExecutor {
  public readonly requests: RunnerCommandVerifierRequest[] = [];

  public async execute(input: RunnerCommandVerifierRequest): Promise<RunnerCommandVerifierResult> {
    this.requests.push(input);
    return { outcome: "pass", exitCode: 0, durationMs: 1, stdoutSha256: emptyHash, stderrSha256: emptyHash, outputExcerpt: "verified" };
  }
}

test("runner는 bearer 인증과 strict request 계약을 child 실행 전에 강제한다", async () => {
  const executor = new RecordingExecutor();
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    const health = await fetch(`${runner.baseUrl}/v1/health`, { headers: authorizationHeaders() });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      version: 1,
      ready: true,
      capabilities: ["command_verifier"],
      verifierRegistryDigest: VERIFIER_REGISTRY_DIGEST,
      limits: { maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }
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

test("runner는 registry digest 불일치에서 workspace process를 시작하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-digest-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  const jobRoot = join(root, "jobs");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('must-not-exist', 'no')\"" } }), "utf8");
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots: { projects: workspaceRoot }, jobRoot, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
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
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots: { projects: workspaceRoot }, jobRoot, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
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
    maxTimeoutMs: 120_000,
    dependencyLockDigest: "0".repeat(64)
  });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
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

test("runner는 읽기 전용 source 대신 임시 snapshot에서 고정 npm verifier를 실행하고 정리한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-snapshot-"));
  const workspaceRoot = join(root, "workspaces");
  const workspace = join(workspaceRoot, "project");
  const jobRoot = join(root, "jobs");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('created-in-snapshot', 'yes')\"" } }), "utf8");
  const executor = new FixedCommandVerifierExecutor({ workspaceRoots: { projects: workspaceRoot }, jobRoot, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 });
  const runner = await startRunner(createRunnerApp({ token, executor, maxConcurrentJobs: 1, maxTimeoutMs: 120_000 }));
  try {
    const response = await fetch(`${runner.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: authorizationHeaders(),
      body: JSON.stringify(commandRequest({ workspaceFingerprint: await fingerprintVerifierWorkspace(workspace) }))
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { result: RunnerCommandVerifierResult };
    assert.equal(body.result.outcome, "pass");
    assert.equal(body.result.exitCode, 0);
    await assert.rejects(access(join(workspace, "created-in-snapshot")));
    assert.deepEqual(await readdir(jobRoot), []);
  } finally {
    await runner.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runner snapshot은 Vite의 node_modules 임시 config 파일을 원본 대신 snapshot에 기록한다", async () => {
  const workspace = process.cwd();
  const jobRoot = await mkdtemp(join(tmpdir(), "r2studio-runner-vite-"));
  const originalViteTemp = join(workspace, "node_modules", ".vite-temp");
  const before = await fileMetadata(originalViteTemp);
  const executor = new FixedCommandVerifierExecutor({
    workspaceRoots: { project: dirname(workspace) },
    jobRoot,
    maxConcurrentJobs: 1,
    maxTimeoutMs: 120_000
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
    assert.deepEqual(await fileMetadata(originalViteTemp), before);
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
      timeoutMs: 120_000,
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

async function fileMetadata(path: string): Promise<{ size: number; modifiedAtMs: number; isDirectory: boolean } | undefined> {
  try {
    const details = await lstat(path);
    return { size: details.size, modifiedAtMs: details.mtimeMs, isDirectory: details.isDirectory() };
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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
