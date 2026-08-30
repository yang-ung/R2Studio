import assert from "node:assert/strict";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fingerprintVerifierWorkspace, VerifierWorkspaceError } from "../src/shared/verifier-workspace.js";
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
    assert.equal(await readFile(join(targetRoot, "agents", "lin", "workspace", "notes.md"), "utf8"), "safe-agent-source");
    assert.equal(await readFile(join(targetRoot, "projects", "default", "src", "index.ts"), "utf8"), "export const value = 1;");
    assert.equal(result.stagedAgents, 1);
    assert.equal(result.stagedProjectFiles, 2);
    assert.ok(result.excludedEntries >= 8);
    assert.equal(
      await fingerprintVerifierWorkspace(projectSource),
      await fingerprintVerifierWorkspace(join(targetRoot, "projects", "default"))
    );
    await assert.rejects(access(join(targetRoot, "agents", "lin", "codex-home", "auth.json")));
    await assert.rejects(access(join(targetRoot, "agents", "lin", ".r2studio-codex-home", "auth.json")));
    await assert.rejects(access(join(targetRoot, "projects", "default", ".env")));
    await assert.rejects(access(join(targetRoot, "projects", "default", ".envrc")));
    await assert.rejects(access(join(targetRoot, "projects", "default", ".npmrc")));
    await assert.rejects(access(join(targetRoot, "projects", "default", "node_modules", "ignored", "index.js")));
    await assert.rejects(access(join(targetRoot, "projects", "default", "coverage", "report.json")));
    await assert.rejects(access(join(targetRoot, "projects", "default", "runtime.log")));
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
      await validator.assertFresh(workspace, initial.stageFingerprint);
      await writeFile(join(projectSource, "src", "index.ts"), "export const revision = 2;", "utf8");
      const stale = await inspectStageFreshness({ agentSource, projectSource, stageRoot: targetRoot }, workspace);
      assert.notEqual(stale.sourceFingerprint, stale.stageFingerprint);
      await assert.rejects(
        validator.assertFresh(workspace, initial.stageFingerprint),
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
      validator.assertFresh({ rootKey: "projects", relativePath: "default" }, "0".repeat(64)),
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
