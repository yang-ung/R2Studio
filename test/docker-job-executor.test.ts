import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DockerCommandVerifierExecutor,
  assertDockerSandboxInspect,
  dockerContainerCreatePayload,
  dockerSandboxScope,
  type DockerJobSandbox,
  type DockerJobSandboxResult,
  type DockerJobSpec
} from "../src/runner/docker-job-executor.js";
import { RunnerRequestError } from "../src/runner/contracts.js";
import { CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT } from "../src/runner/control-plane-verifier-profile.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";
import { verifierDefinitionDigest } from "../src/shared/verifier-registry.js";
import type { RunnerCommandVerifierRequest } from "../src/shared/runner-contract.js";

const generationId = "00000000-0000-4000-8000-000000000701";
const candidateExecutionId = "00000000-0000-4000-8000-000000000703";
const contentSha256 = "a".repeat(64);
const emptyHash = createHash("sha256").update("").digest("hex");
const supervisorId = "test-deployment";
const stageVolumeName = "r2studio_runner_workspace_stage";
const candidateVolumeName = "r2studio_runner_candidate_workspace";

class RecordingSandbox implements DockerJobSandbox {
  public readonly availability: Array<{ imageReference: string; inputVolumeNames: string[] }> = [];
  public readonly imageResolutionRequests: string[] = [];
  public readonly jobs: DockerJobSpec[] = [];
  public imageId = `sha256:${"d".repeat(64)}`;
  public result: DockerJobSandboxResult = {
    exitCode: 0,
    timedOut: false,
    durationMs: 12,
    stdoutSha256: emptyHash,
    stderrSha256: emptyHash,
    outputExcerpt: "image-owned verifier completed"
  };
  public failure: Error | undefined;
  public shutdownCalls = 0;

  public async assertAvailable(imageReference: string, inputVolumeNames: readonly string[]): Promise<void> {
    this.availability.push({ imageReference, inputVolumeNames: [...inputVolumeNames] });
  }

  public async resolveImageId(imageReference: string): Promise<string> {
    this.imageResolutionRequests.push(imageReference);
    return this.imageId;
  }

  public async execute(spec: DockerJobSpec): Promise<DockerJobSandboxResult> {
    this.jobs.push(spec);
    if (this.failure) throw this.failure;
    return this.result;
  }

  public async shutdown(): Promise<void> {
    this.shutdownCalls += 1;
  }
}

test("Docker supervisor는 selected generation workspace만 read-only job spec으로 전달한다", async () => {
  const fixture = await createStageFixture();
  const sandbox = new RecordingSandbox();
  const executor = new DockerCommandVerifierExecutor({
    workspaceRoots: fixture.workspaceRoots,
    dockerSocketPath: "/var/run/docker.sock",
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    jobImage: "r2studio-runner-job:latest",
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000,
    sandbox
  });
  try {
    await executor.assertAvailable();
    const result = await executor.execute(commandRequest(fixture.workspaceFingerprint), {
      workspaceRoots: fixture.workspaceRoots,
      stageRoot: fixture.stageRoot,
      stageGeneration: {
        generationId,
        contentSha256,
        stageFormatVersion: 1
      },
      verifierImageDigest: "c".repeat(64)
    });
    assert.equal(result.outcome, "pass");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(sandbox.availability, [{ imageReference: "r2studio-runner-job:latest", inputVolumeNames: [stageVolumeName, candidateVolumeName] }]);
    assert.equal(sandbox.jobs.length, 1);
    const job = sandbox.jobs[0];
    assert.equal(job?.workspaceSubpath, `generations/${generationId}/projects/default`);
    assert.deepEqual(job?.command, ["/app/src/runner/verifier-watchdog.sh", "125", "5", "/usr/local/bin/node", "--import", "/app/node_modules/tsx/dist/loader.mjs", "/app/src/runner/verifier-harness.ts", "typecheck"]);
    assert.equal(job?.inputVolumeName, stageVolumeName);
    assert.equal(job?.imageId, `sha256:${"c".repeat(64)}`);
    assert.deepEqual(sandbox.imageResolutionRequests, []);
    assert.equal(job?.sandboxScope, dockerSandboxScope(stageVolumeName, candidateVolumeName, supervisorId));
  } finally {
    await fixture.cleanup();
  }
});

test("Docker supervisor는 sealed candidate workspace만 candidate volume subpath로 read-only 전달한다", async () => {
  const fixture = await createStageFixture();
  const sandbox = new RecordingSandbox();
  const executor = new DockerCommandVerifierExecutor({
    workspaceRoots: fixture.workspaceRoots,
    dockerSocketPath: "/var/run/docker.sock",
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    jobImage: "r2studio-runner-job:latest",
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000,
    sandbox
  });
  try {
    const result = await executor.execute(commandRequest(fixture.candidateWorkspaceFingerprint), {
      resolvedWorkspace: {
        path: fixture.candidateWorkspace,
        inputVolumeName: candidateVolumeName,
        inputVolumeSubpath: `candidates/${candidateExecutionId}/workspace`
      }
    });
    assert.equal(result.outcome, "pass");
    assert.equal(result.exitCode, 0);
    assert.equal(sandbox.jobs.length, 1);
    const job = sandbox.jobs[0];
    assert.equal(job?.inputVolumeName, candidateVolumeName);
    assert.equal(job?.workspaceSubpath, `candidates/${candidateExecutionId}/workspace`);
    assert.equal(job?.sandboxScope, dockerSandboxScope(stageVolumeName, candidateVolumeName, supervisorId));
    assert.equal(job?.imageId, `sha256:${"d".repeat(64)}`);
    assert.deepEqual(sandbox.imageResolutionRequests, ["r2studio-runner-job:latest"]);
  } finally {
    await fixture.cleanup();
  }
});

test("Docker sandbox scope는 stage·candidate volume 및 deployment supervisor를 함께 분리한다", () => {
  assert.equal(
    dockerSandboxScope(stageVolumeName, candidateVolumeName, "deployment-a"),
    dockerSandboxScope(stageVolumeName, candidateVolumeName, "deployment-a")
  );
  assert.notEqual(
    dockerSandboxScope(stageVolumeName, candidateVolumeName, "deployment-a"),
    dockerSandboxScope(stageVolumeName, candidateVolumeName, "deployment-b")
  );
  assert.notEqual(
    dockerSandboxScope(stageVolumeName, candidateVolumeName, "deployment-a"),
    dockerSandboxScope("other_runner_workspace_stage", candidateVolumeName, "deployment-a")
  );
  assert.notEqual(
    dockerSandboxScope(stageVolumeName, candidateVolumeName, "deployment-a"),
    dockerSandboxScope(stageVolumeName, "other_runner_candidate_workspace", "deployment-a")
  );
});

test("Docker supervisor failure는 PASS로 승격되지 않고 invalid generation은 create 전에 거부된다", async () => {
  const fixture = await createStageFixture();
  const sandbox = new RecordingSandbox();
  sandbox.failure = new Error("daemon unavailable");
  const executor = new DockerCommandVerifierExecutor({
    workspaceRoots: fixture.workspaceRoots,
    dockerSocketPath: "/var/run/docker.sock",
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    jobImage: "r2studio-runner-job:latest",
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000,
    sandbox
  });
  try {
    const failure = await executor.execute(commandRequest(fixture.workspaceFingerprint), {
      workspaceRoots: fixture.workspaceRoots,
      stageRoot: fixture.stageRoot,
      stageGeneration: { generationId, contentSha256, stageFormatVersion: 1 }
    });
    assert.equal(failure.outcome, "error");
    assert.equal(failure.exitCode, null);
    assert.match(failure.outputExcerpt, /Docker Engine supervisor internal error/u);
    assert.doesNotMatch(failure.outputExcerpt, /daemon unavailable/u);
    assert.equal(sandbox.jobs.length, 1);

    await assert.rejects(
      () => executor.execute(commandRequest(fixture.workspaceFingerprint), { workspaceRoots: fixture.workspaceRoots }),
      (error: unknown) => error instanceof RunnerRequestError && error.status === 422
    );
    assert.equal(sandbox.jobs.length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("Docker supervisor 종료는 sandbox cleanup을 위임한다", async () => {
  const sandbox = new RecordingSandbox();
  const executor = new DockerCommandVerifierExecutor({
    workspaceRoots: {},
    dockerSocketPath: "/var/run/docker.sock",
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    jobImage: "registry.example:5000/r2studio/runner-job@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000,
    sandbox
  });
  await executor.shutdown();
  assert.equal(sandbox.shutdownCalls, 1);
});

test("Docker supervisor는 종료 중 새 job을 거부하고 이미 시작한 execution의 settle을 기다린다", async () => {
  const fixture = await createStageFixture();
  const sandbox = new PendingSandbox();
  const executor = new DockerCommandVerifierExecutor({
    workspaceRoots: fixture.workspaceRoots,
    dockerSocketPath: "/var/run/docker.sock",
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    jobImage: "r2studio-runner-job:latest",
    maxConcurrentJobs: 1,
    maxTimeoutMs: 300_000,
    sandbox
  });
  try {
    const execution = executor.execute(commandRequest(fixture.workspaceFingerprint), {
      workspaceRoots: fixture.workspaceRoots,
      stageRoot: fixture.stageRoot,
      stageGeneration: { generationId, contentSha256, stageFormatVersion: 1 }
    });
    await sandbox.started;
    let shutdownSettled = false;
    const shutdown = executor.shutdown().then(() => { shutdownSettled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false);
    await assert.rejects(
      () => executor.execute(commandRequest(fixture.workspaceFingerprint), {
        workspaceRoots: fixture.workspaceRoots,
        stageRoot: fixture.stageRoot,
        stageGeneration: { generationId, contentSha256, stageFormatVersion: 1 }
      }),
      (error: unknown) => error instanceof RunnerRequestError && error.status === 503
    );
    sandbox.release();
    await execution;
    await shutdown;
    assert.equal(sandbox.shutdownCalls, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("Docker create payload와 inspect verifier는 network, privilege, mount drift를 fail-closed 한다", () => {
  const spec: DockerJobSpec = {
    imageId: `sha256:${"b".repeat(64)}`,
    command: ["/usr/local/bin/node", "--import", "/app/node_modules/tsx/dist/loader.mjs", "/app/src/runner/verifier-harness.ts", "typecheck"],
    inputVolumeName: stageVolumeName,
    sandboxScope: dockerSandboxScope(stageVolumeName, candidateVolumeName, supervisorId),
    workspaceSubpath: `generations/${generationId}/projects/default`,
    timeoutMs: 120_000,
    jobId: "00000000-0000-4000-8000-000000000702",
    verifierKey: "npm.typecheck.v1"
  };
  const imageId = `sha256:${"b".repeat(64)}`;
  const payload = dockerContainerCreatePayload(spec) as {
    Image: string;
    HostConfig: { NetworkMode: string; ReadonlyRootfs: boolean; CapDrop: string[]; SecurityOpt: string[]; Mounts: Array<{ ReadOnly: boolean; Source: string; Target: string; VolumeOptions: { Subpath: string } }> };
    Env: string[];
    User: string;
    Entrypoint: string[];
  };
  assert.equal(payload.Image, imageId);
  assert.equal(payload.User, "10002:10002");
  assert.deepEqual(payload.Entrypoint, []);
  assert.equal(payload.HostConfig.NetworkMode, "none");
  assert.equal(payload.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(payload.HostConfig.CapDrop, ["ALL"]);
  assert.deepEqual(payload.HostConfig.SecurityOpt, ["no-new-privileges:true"]);
  assert.deepEqual(payload.HostConfig.Mounts, [{
    Type: "volume",
    Source: stageVolumeName,
    Target: "/input",
    ReadOnly: true,
    VolumeOptions: { NoCopy: true, Subpath: `generations/${generationId}/projects/default` }
  }]);
  assert.equal(payload.Env.some((value) => /(?:TOKEN|DATABASE_URL|OPENAI_API_KEY|DOCKER)/u.test(value)), false);
  assert.throws(() => dockerContainerCreatePayload({ ...spec, imageId: "r2studio-runner-job:latest" }));

  const inspect = safeInspect(spec, imageId);
  assert.doesNotThrow(() => assertDockerSandboxInspect(inspect, spec));
  const nullPortBindings = structuredClone(inspect) as Record<string, unknown>;
  (nullPortBindings.HostConfig as Record<string, unknown>).PortBindings = null;
  assert.doesNotThrow(() => assertDockerSandboxInspect(nullPortBindings, spec));
  const networkDrift = structuredClone(inspect) as Record<string, unknown>;
  (networkDrift.HostConfig as Record<string, unknown>).NetworkMode = "bridge";
  assert.throws(() => assertDockerSandboxInspect(networkDrift, spec));
  const mountDrift = structuredClone(inspect) as Record<string, unknown>;
  ((mountDrift.Mounts as Array<Record<string, unknown>>)[0] as Record<string, unknown>).RW = true;
  assert.throws(() => assertDockerSandboxInspect(mountDrift, spec));
  const scopeVersionDrift = structuredClone(inspect) as Record<string, unknown>;
  const scopeVersionLabels = (scopeVersionDrift.Config as Record<string, unknown>).Labels as Record<string, unknown>;
  scopeVersionLabels["com.r2studio.supervisor-scope-version"] = "v1";
  assert.throws(() => assertDockerSandboxInspect(scopeVersionDrift, spec));
  const subpathDrift = structuredClone(inspect) as Record<string, unknown>;
  const declaredMount = ((subpathDrift.HostConfig as Record<string, unknown>).Mounts as Array<Record<string, unknown>>)[0]!;
  (declaredMount.VolumeOptions as Record<string, unknown>).Subpath = `generations/${generationId}/projects/other`;
  assert.throws(() => assertDockerSandboxInspect(subpathDrift, spec));
  const environmentDrift = structuredClone(inspect) as Record<string, unknown>;
  ((environmentDrift.Config as Record<string, unknown>).Env as string[]).push("R2STUDIO_RUNNER_TOKEN=must-not-reach-job");
  assert.throws(() => assertDockerSandboxInspect(environmentDrift, spec));
  const scopeDrift = structuredClone(inspect) as Record<string, unknown>;
  ((scopeDrift.Config as Record<string, unknown>).Labels as Record<string, unknown>)["com.r2studio.supervisor-scope"] = "f".repeat(64);
  assert.throws(() => assertDockerSandboxInspect(scopeDrift, spec));
  const entrypointDrift = structuredClone(inspect) as Record<string, unknown>;
  (entrypointDrift.Config as Record<string, unknown>).Entrypoint = ["/bin/true"];
  assert.throws(() => assertDockerSandboxInspect(entrypointDrift, spec));
});

function commandRequest(workspaceFingerprint: string): RunnerCommandVerifierRequest {
  return {
    verifierKey: "npm.typecheck.v1",
    verifierDefinitionDigest: verifierDefinitionDigest("npm.typecheck.v1")!,
    timeoutMs: 120_000,
    workspaceFingerprint,
    workspace: { rootKey: "projects", relativePath: "default" }
  };
}

async function createStageFixture(): Promise<{
  stageRoot: string;
  workspaceRoots: { projects: string };
  workspaceFingerprint: string;
  candidateWorkspace: string;
  candidateWorkspaceFingerprint: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "r2studio-docker-supervisor-"));
  const stageRoot = join(root, "stage");
  const projectsRoot = join(stageRoot, "generations", generationId, "projects");
  const workspace = join(projectsRoot, "default");
  const candidateWorkspacePath = join(root, "candidate", "candidates", candidateExecutionId, "workspace");
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(candidateWorkspacePath, { recursive: true })
  ]);
  await Promise.all([
    writeFile(join(workspace, "package.json"), "{\"private\":true}", "utf8"),
    writeFile(join(candidateWorkspacePath, "package.json"), "{\"private\":true}", "utf8")
  ]);
  // trusted resolver는 symlink aliases를 허용하지 않는다. macOS의 /var alias가 fixture를
  // 우회시키지 않도록 resolver에 전달할 path도 canonical form으로 고정한다.
  const candidateWorkspace = await realpath(candidateWorkspacePath);
  return {
    stageRoot,
    workspaceRoots: { projects: projectsRoot },
    workspaceFingerprint: await fingerprintVerifierWorkspace(workspace),
    candidateWorkspace,
    candidateWorkspaceFingerprint: await fingerprintVerifierWorkspace(candidateWorkspace),
    cleanup: () => rm(root, { recursive: true, force: true })
  };
}

function safeInspect(spec: DockerJobSpec, imageId: string): Record<string, unknown> {
  return {
    Image: imageId,
    Config: {
      Image: imageId,
      User: "10002:10002",
      Entrypoint: [],
      Cmd: [...spec.command],
      WorkingDir: "/app",
      Tty: false,
      OpenStdin: false,
      StdinOnce: false,
      Volumes: null,
      Env: [
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "NODE_VERSION=25.9.0",
        "YARN_VERSION=1.22.22",
        "HOME=/tmp/home",
        "TMPDIR=/tmp/exec",
        "NPM_CONFIG_CACHE=/tmp/npm-cache",
        "NPM_CONFIG_UPDATE_NOTIFIER=false",
        "NO_UPDATE_NOTIFIER=1",
        "CI=true",
        "FORCE_COLOR=0",
        "R2STUDIO_VERIFIER_INPUT_ROOT=/input",
        "R2STUDIO_VERIFIER_WORKSPACE_ROOT=/tmp/workspace",
        ...Object.entries(CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT).map(([name, value]) => `${name}=${value}`)
      ],
      Labels: {
        "com.r2studio.sandbox": "verifier-v1",
        "com.r2studio.supervisor-scope": spec.sandboxScope,
        "com.r2studio.supervisor-scope-version": "v3",
        "com.r2studio.job-id": spec.jobId,
        "com.r2studio.verifier-key": spec.verifierKey
      }
    },
    HostConfig: {
      AutoRemove: false,
      NetworkMode: "none",
      PublishAllPorts: false,
      PortBindings: {},
      ReadonlyRootfs: true,
      Privileged: false,
      Init: true,
      CapDrop: ["ALL"],
      CapAdd: null,
      SecurityOpt: ["no-new-privileges:true"],
      PidsLimit: 256,
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      NanoCpus: 500_000_000,
      ShmSize: 64 * 1024 * 1024,
      OomKillDisable: false,
      PidMode: "",
      IpcMode: "private",
      UTSMode: "",
      UsernsMode: "",
      CgroupnsMode: "private",
      Devices: [],
      DeviceCgroupRules: null,
      DeviceRequests: null,
      Binds: null,
      VolumesFrom: null,
      Links: null,
      GroupAdd: null,
      Dns: null,
      DnsOptions: [],
      DnsSearch: [],
      ExtraHosts: null,
      Tmpfs: {
        "/tmp": "rw,noexec,nosuid,nodev,size=256m,mode=1777",
        "/tmp/exec": "rw,exec,nosuid,nodev,size=64m,mode=1777"
      },
      LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
      Mounts: [{
        Type: "volume",
        Source: spec.inputVolumeName,
        Target: "/input",
        ReadOnly: true,
        VolumeOptions: { NoCopy: true, Subpath: spec.workspaceSubpath }
      }]
    },
    Mounts: [{
      Type: "volume",
      Name: spec.inputVolumeName,
      Destination: "/input",
      RW: false
    }]
  };
}

class PendingSandbox extends RecordingSandbox {
  private releaseExecution: (() => void) | undefined;
  private resolveStarted: (() => void) | undefined;
  public readonly started = new Promise<void>((resolveStarted) => { this.resolveStarted = resolveStarted; });

  public override async execute(spec: DockerJobSpec): Promise<DockerJobSandboxResult> {
    this.jobs.push(spec);
    this.resolveStarted?.();
    return await new Promise<DockerJobSandboxResult>((resolveExecution) => {
      this.releaseExecution = () => resolveExecution(this.result);
    });
  }

  public release(): void {
    this.releaseExecution?.();
  }
}
