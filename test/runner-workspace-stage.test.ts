import assert from "node:assert/strict";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fingerprintVerifierWorkspace, VerifierWorkspaceError } from "../src/shared/verifier-workspace.js";
import { resolveCurrentStageGeneration } from "../src/runner/stage-generation.js";
import { stageRunnerWorkspaces } from "../src/runner/workspace-stage.js";
import { RunnerRequestError } from "../src/runner/contracts.js";
import { assertStageFreshnessServerReady, inspectStageFreshness, StageFreshnessRequestGate, startStageFreshnessServer, UnixSocketStageFreshnessValidator } from "../src/runner/stage-freshness.js";

test("runner staging은 verifier source에서 알려진 credential·생성물 경로를 제거한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  try {
    await Promise.all([
      mkdir(join(agentSource, "lin", "workspace"), { recursive: true }),
      mkdir(join(agentSource, "lin", "codex-home"), { recursive: true }),
      mkdir(join(agentSource, "lin", ".r2studio-codex-home"), { recursive: true }),
      mkdir(join(projectSource, "src"), { recursive: true }),
      mkdir(join(projectSource, "node_modules", "ignored"), { recursive: true }),
      mkdir(join(projectSource, "coverage"), { recursive: true }),
      mkdir(join(projectSource, "web", "dist"), { recursive: true })
    ]);
    await Promise.all([
      writeFile(join(agentSource, "lin", "workspace", "notes.md"), "safe-agent-source", "utf8"),
      writeFile(join(agentSource, "lin", "codex-home", "auth.json"), "secret", "utf8"),
      writeFile(join(agentSource, "lin", ".r2studio-codex-home", "auth.json"), "secret", "utf8"),
      writeFile(join(projectSource, "package.json"), '{"name":"safe"}', "utf8"),
      writeFile(join(projectSource, "src", "index.ts"), "export const value = 1;", "utf8"),
      writeFile(join(projectSource, ".env"), "OPENAI_API_KEY=secret", "utf8"),
      writeFile(join(projectSource, ".envrc"), "export OPENAI_API_KEY=secret", "utf8"),
      writeFile(join(projectSource, ".npmrc"), "//registry.npmjs.org/:_authToken=secret", "utf8"),
      writeFile(join(projectSource, "node_modules", "ignored", "index.js"), "secret", "utf8"),
      writeFile(join(projectSource, "coverage", "report.json"), "generated", "utf8"),
      writeFile(join(projectSource, "runtime.log"), "generated", "utf8"),
      writeFile(join(projectSource, "web", "dist", "bundle.js"), "generated", "utf8")
    ]);

    const result = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const generationRoot = join(targetRoot, "generations", result.generation.generationId);
    assert.equal(await readFile(join(generationRoot, "agents", "lin", "workspace", "notes.md"), "utf8"), "safe-agent-source");
    assert.equal(await readFile(join(generationRoot, "projects", "default", "src", "index.ts"), "utf8"), "export const value = 1;");
    assert.equal(result.stagedAgents, 1);
    assert.equal(result.stagedProjectFiles, 2);
    assert.ok(result.snapshotEntries > 0);
    assert.ok(result.snapshotBytes > 0);
    assert.ok(result.excludedEntries >= 8);
    assert.equal(
      await fingerprintVerifierWorkspace(projectSource),
      await fingerprintVerifierWorkspace(join(generationRoot, "projects", "default"))
    );
    await assert.rejects(access(join(generationRoot, "agents", "lin", "codex-home", "auth.json")));
    await assert.rejects(access(join(generationRoot, "agents", "lin", ".r2studio-codex-home", "auth.json")));
    await assert.rejects(access(join(generationRoot, "projects", "default", ".env")));
    await assert.rejects(access(join(generationRoot, "projects", "default", ".envrc")));
    await assert.rejects(access(join(generationRoot, "projects", "default", ".npmrc")));
    await assert.rejects(access(join(generationRoot, "projects", "default", "node_modules", "ignored", "index.js")));
    await assert.rejects(access(join(generationRoot, "projects", "default", "coverage", "report.json")));
    await assert.rejects(access(join(generationRoot, "projects", "default", "runtime.log")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner staging은 snapshot 항목·바이트 상한을 넘기면 이전 current pointer와 publish 임시 경로를 보존한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-limits-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  try {
    await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
    await writeFile(join(projectSource, "baseline.md"), "baseline", "utf8");
    const baseline = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const currentBefore = await readFile(join(targetRoot, "current.v1.json"), "utf8");

    await writeFile(join(projectSource, "second.md"), "second", "utf8");
    await assert.rejects(
      stageRunnerWorkspaces({
        agentSource,
        projectSource,
        targetRoot,
        limits: { maxEntries: 1, maxBytes: 1_024 }
      }),
      (error: unknown) => error instanceof Error && error.message.includes("항목 수")
    );
    assert.equal(await readFile(join(targetRoot, "current.v1.json"), "utf8"), currentBefore);
    assert.deepEqual(await readdir(join(targetRoot, ".publishing")), []);
    assert.deepEqual((await resolveCurrentStageGeneration(targetRoot)).generation, baseline.generation);

    await assert.rejects(
      stageRunnerWorkspaces({
        agentSource,
        projectSource,
        targetRoot,
        limits: { maxEntries: 10, maxBytes: 3 }
      }),
      (error: unknown) => error instanceof Error && error.message.includes("바이트 수")
    );
    assert.equal(await readFile(join(targetRoot, "current.v1.json"), "utf8"), currentBefore);
    assert.deepEqual(await readdir(join(targetRoot, ".publishing")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner staging은 snapshot deadline 또는 취소에서 새 current pointer를 publish하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-deadline-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  try {
    await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
    await Promise.all(Array.from({ length: 128 }, async (_value, index) => {
      await writeFile(join(projectSource, `source-${String(index).padStart(3, "0")}.txt`), "snapshot payload", "utf8");
    }));
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot, deadlineMs: 1 }),
      (error: unknown) => error instanceof Error && error.message.includes("제한 시간")
    );
    await assert.rejects(access(join(targetRoot, "current.v1.json")));
    assert.deepEqual(await readdir(join(targetRoot, ".publishing")).catch(() => []), []);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot, signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.message.includes("취소")
    );
    await assert.rejects(access(join(targetRoot, "current.v1.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner staging은 source symbolic link와 source 내부 target을 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-link-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  try {
    await Promise.all([mkdir(agentSource), mkdir(projectSource)]);
    await symlink("/etc/passwd", join(projectSource, "external"));
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: join(root, "stage") }),
      (error: unknown) => error instanceof Error && error.message.includes("symbolic link")
    );
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: join(projectSource, "stage") }),
      (error: unknown) => error instanceof Error && error.message.includes("source 밖")
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner staging은 G1을 보존하고 G2만 current generation으로 publish한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-generations-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  try {
    await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
    await writeFile(join(projectSource, "report.md"), "generation one", "utf8");
    const generationOne = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const generationOneWorkspace = join(targetRoot, "generations", generationOne.generation.generationId, "projects", "default");
    const generationOneFingerprint = await fingerprintVerifierWorkspace(generationOneWorkspace);

    await writeFile(join(projectSource, "report.md"), "generation two", "utf8");
    const generationTwo = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const generationTwoWorkspace = join(targetRoot, "generations", generationTwo.generation.generationId, "projects", "default");

    assert.notEqual(generationOne.generation.generationId, generationTwo.generation.generationId);
    assert.notEqual(generationOne.generation.contentSha256, generationTwo.generation.contentSha256);
    assert.deepEqual((await resolveCurrentStageGeneration(targetRoot)).generation, generationTwo.generation);
    assert.equal(await readFile(join(generationOneWorkspace, "report.md"), "utf8"), "generation one");
    assert.equal(await readFile(join(generationTwoWorkspace, "report.md"), "utf8"), "generation two");
    assert.equal(await fingerprintVerifierWorkspace(generationOneWorkspace), generationOneFingerprint);
    assert.notEqual(generationOneFingerprint, await fingerprintVerifierWorkspace(generationTwoWorkspace));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner staging publish 실패는 마지막 complete generation pointer를 유지한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-publish-failure-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  try {
    await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(projectSource, { recursive: true })]);
    await writeFile(join(projectSource, "report.md"), "last complete generation", "utf8");
    const generationOne = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const generationOneWorkspace = join(targetRoot, "generations", generationOne.generation.generationId, "projects", "default");

    await symlink("/etc/passwd", join(projectSource, "late-source-link"));
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot }),
      (error: unknown) => error instanceof Error && error.message.includes("symbolic link")
    );

    assert.deepEqual((await resolveCurrentStageGeneration(targetRoot)).generation, generationOne.generation);
    assert.equal(await readFile(join(generationOneWorkspace, "report.md"), "utf8"), "last complete generation");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner workspace fingerprint는 package script 실행 가능 권한 변경을 구분한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-mode-"));
  const script = join(root, "check.sh");
  try {
    await writeFile(script, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(script, 0o755);
    const executable = await fingerprintVerifierWorkspace(root);
    await chmod(script, 0o644);
    const regular = await fingerprintVerifierWorkspace(root);
    assert.notEqual(executable, regular);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persistent trusted stager는 raw source 변경 뒤 static stage verifier를 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-freshness-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  const socketRoot = await mkdtemp("/tmp/r2sf-");
  const socketPath = join(socketRoot, "stage-freshness.sock");
  try {
    await Promise.all([
      mkdir(agentSource, { recursive: true }),
      mkdir(join(projectSource, "src"), { recursive: true })
    ]);
    await writeFile(join(projectSource, "src", "index.ts"), "export const revision = 1;", "utf8");
    await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const workspace = { rootKey: "projects", relativePath: "default" };
    const initial = await inspectStageFreshness({ agentSource, projectSource, stageRoot: targetRoot }, workspace);
    assert.equal(initial.sourceFingerprint, initial.stageFingerprint);

    const server = await startStageFreshnessServer({ agentSource, projectSource, stageRoot: targetRoot, socketPath });
    try {
      await assertStageFreshnessServerReady(socketPath, 1_000);
      const validator = new UnixSocketStageFreshnessValidator({ socketPath, timeoutMs: 1_000 });
      await validator.assertFresh(workspace, { generation: initial.generation, workspaceFingerprint: initial.stageFingerprint });
      await writeFile(join(projectSource, "src", "index.ts"), "export const revision = 2;", "utf8");
      const stale = await inspectStageFreshness({ agentSource, projectSource, stageRoot: targetRoot }, workspace);
      assert.notEqual(stale.sourceFingerprint, stale.stageFingerprint);
      await assert.rejects(
        validator.assertFresh(workspace, { generation: initial.generation, workspaceFingerprint: initial.stageFingerprint }),
        (error: unknown) => error instanceof RunnerRequestError && error.status === 422
      );
    } finally {
      await server.close();
    }
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(socketRoot, { recursive: true, force: true })
    ]);
  }
});

test("stage freshness gate는 무제한 raw source fingerprint 대기열을 만들지 않는다", async () => {
  const gate = new StageFreshnessRequestGate({ maxConcurrentChecks: 1, maxQueuedChecks: 1 });
  let releaseFirst: (() => void) | undefined;
  let markFirstStarted: (() => void) | undefined;
  const firstStarted = new Promise<void>((resolveStarted) => {
    markFirstStarted = resolveStarted;
  });
  const holdFirst = new Promise<void>((resolveHold) => {
    releaseFirst = resolveHold;
  });
  const first = gate.run(async () => {
    markFirstStarted?.();
    await holdFirst;
    return "first";
  });
  await firstStarted;

  const second = gate.run(async () => "second");
  await assert.rejects(gate.run(async () => "overflow"), /queue_full/u);
  assert.ok(releaseFirst);
  releaseFirst();
  assert.equal(await first, "first");
  assert.equal(await second, "second");
});

test("stage freshness validator는 응답을 계속 보내는 peer에도 전체 호출 deadline을 적용한다", async () => {
  const socketRoot = await mkdtemp("/tmp/r2sf-deadline-");
  const socketPath = join(socketRoot, "stage-freshness.sock");
  const server = createServer((socket) => {
    const interval = setInterval(() => {
      if (socket.destroyed) return;
      socket.write(" ");
    }, 10);
    const stop = (): void => clearInterval(interval);
    socket.once("close", stop);
    socket.once("error", stop);
  });
  try {
    await listenUnixServer(server, socketPath);
    const validator = new UnixSocketStageFreshnessValidator({ socketPath, timeoutMs: 200 });
    const startedAt = Date.now();
    await assert.rejects(
      validator.assertFresh({ rootKey: "projects", relativePath: "default" }, {
        generation: {
          generationId: "00000000-0000-4000-8000-000000000001",
          contentSha256: "0".repeat(64),
          stageFormatVersion: 1
        },
        workspaceFingerprint: "0".repeat(64)
      }),
      (error: unknown) => error instanceof RunnerRequestError && error.status === 422
    );
    assert.ok(Date.now() - startedAt < 1_000);
  } finally {
    await closeUnixServer(server);
    await rm(socketRoot, { recursive: true, force: true });
  }
});

test("stage freshness server 종료는 idle socket을 강제 종료해 재stage shutdown을 붙잡지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-close-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  const socketRoot = await mkdtemp("/tmp/r2sf-close-");
  const socketPath = join(socketRoot, "stage-freshness.sock");
  try {
    await Promise.all([
      mkdir(agentSource, { recursive: true }),
      mkdir(projectSource, { recursive: true })
    ]);
    await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    const freshnessServer = await startStageFreshnessServer({ agentSource, projectSource, stageRoot: targetRoot, socketPath });
    const client = await connectUnixSocket(socketPath);
    try {
      await Promise.race([
        freshnessServer.close(),
        new Promise<never>((_resolveTimeout, rejectTimeout) => setTimeout(() => rejectTimeout(new Error("stage freshness shutdown timeout")), 1_000))
      ]);
      await assert.rejects(access(socketPath));
    } finally {
      client.destroy();
    }
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(socketRoot, { recursive: true, force: true })
    ]);
  }
});

test("workspace fingerprint는 이미 취소된 freshness 요청을 읽기 전에 중단한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-abort-"));
  const controller = new AbortController();
  try {
    await writeFile(join(root, "source.ts"), "export const value = 1;", "utf8");
    controller.abort();
    await assert.rejects(
      fingerprintVerifierWorkspace(root, { signal: controller.signal }),
      (error: unknown) => error instanceof VerifierWorkspaceError && error.message.includes("제한 시간")
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function listenUnixServer(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
}

async function closeUnixServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

async function connectUnixSocket(socketPath: string): Promise<import("node:net").Socket> {
  const socket = (await import("node:net")).connect(socketPath);
  await once(socket, "connect");
  return socket;
}
