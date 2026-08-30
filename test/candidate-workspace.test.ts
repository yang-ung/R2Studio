import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CandidateWorkspaceError, CandidateWorkspaceManager } from "../src/runner/candidate-workspace.js";
import { resolveCurrentStageGeneration } from "../src/runner/stage-generation.js";
import {
  CANDIDATE_GENERATION_FORMAT_VERSION,
  candidateGenerationPinFromManifest,
  type CandidateExecutionBinding
} from "../src/shared/candidate-generation.js";
import { stageRunnerWorkspaces } from "../src/runner/workspace-stage.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";

interface CandidateFixture {
  root: string;
  stageRoot: string;
  candidateRoot: string;
  workspace: { rootKey: "projects"; relativePath: "default" };
  binding: CandidateExecutionBinding;
  inputGeneration: {
    generationId: string;
    contentSha256: string;
    stageFormatVersion: 1;
    workspace: { rootKey: "projects"; relativePath: "default" };
    workspaceFingerprint: string;
  };
  stageWorkspace: string;
  currentPointer: string;
}

test("candidate workspace는 pinned input을 복제해 허용 변경만 seal하고 source/current pointer를 보존한다", async () => {
  const fixture = await createFixture();
  const executionId = randomUUID();
  const manager = new CandidateWorkspaceManager({ stageRoot: fixture.stageRoot, candidateRoot: fixture.candidateRoot });
  try {
    const sourceBefore = await fingerprintVerifierWorkspace(fixture.stageWorkspace);
    const result = await manager.create({
      executionId,
      binding: fixture.binding,
      inputGeneration: fixture.inputGeneration,
      workspace: fixture.workspace,
      scope: { includePaths: ["src"], excludePaths: [] }
    }, {
      async write(workspacePath) {
        await writeFile(join(workspacePath, "src", "generated.ts"), "export const generated = true;\n", "utf8");
      }
    });

    assert.equal(result.manifest.executionId, executionId);
    assert.deepEqual(result.manifest.binding, fixture.binding);
    assert.deepEqual(result.manifest.inputGeneration, fixture.inputGeneration);
    assert.equal(result.manifest.changes.length, 1);
    assert.deepEqual(result.manifest.changes[0] && {
      kind: result.manifest.changes[0].kind,
      path: result.manifest.changes[0].path
    }, { kind: "added", path: "src/generated.ts" });
    assert.match(result.manifest.workspaceFingerprint, /^[a-f0-9]{64}$/u);
    assert.match(result.manifest.changeManifestSha256, /^[a-f0-9]{64}$/u);
    assert.match(result.manifest.generation.contentSha256, /^[a-f0-9]{64}$/u);

    assert.equal(await fingerprintVerifierWorkspace(fixture.stageWorkspace), sourceBefore);
    assert.equal(await readFile(join(fixture.stageRoot, "current.v1.json"), "utf8"), fixture.currentPointer);
    await assert.rejects(access(join(fixture.stageWorkspace, "src", "generated.ts")));

    const candidatePath = join(fixture.candidateRoot, "candidates", executionId);
    assert.equal(await readFile(join(candidatePath, "workspace", "src", "generated.ts"), "utf8"), "export const generated = true;\n");
    const manifestOnDisk = JSON.parse(await readFile(join(candidatePath, "candidate.v2.json"), "utf8")) as { executionId?: string; generation?: { contentSha256?: string } };
    assert.equal(manifestOnDisk.executionId, executionId);
    assert.equal(manifestOnDisk.generation?.contentSha256, result.manifest.generation.contentSha256);
    assert.equal((await lstat(join(candidatePath, "workspace", "src", "generated.ts"))).mode & 0o222, 0, "seal 뒤 candidate file은 writable하면 안 됩니다.");
    assert.deepEqual(await manager.resolve(executionId), result.manifest);
    const pin = candidateGenerationPinFromManifest(result.manifest);
    assert.deepEqual(await manager.resolvePinned(pin), result.manifest);
    await assert.rejects(
      manager.resolvePinned({ ...pin, binding: { ...pin.binding, issueId: randomUUID() } }),
      (error: unknown) => error instanceof CandidateWorkspaceError && /pin/u.test(error.message)
    );
  } finally {
    await cleanupFixture(fixture);
  }
});

test("candidate workspace는 scope 밖, 민감 경로, symlink, 큰 출력에서 publish를 취소한다", async () => {
  const cases: Array<{
    name: string;
    write: (workspace: string) => Promise<void>;
    expected: RegExp;
  }> = [
    {
      name: "scope 밖 파일",
      write: async (workspace) => writeFile(join(workspace, "README.md"), "outside scope\n", "utf8"),
      expected: /scope 밖/u
    },
    {
      name: "민감 경로",
      write: async (workspace) => writeFile(join(workspace, "src", ".env"), "OPENAI_API_KEY=forbidden\n", "utf8"),
      expected: /민감 경로/u
    },
    {
      name: "symbolic link",
      write: async (workspace) => symlink("/etc/passwd", join(workspace, "src", "external-link")),
      expected: /symbolic link/u
    },
    {
      name: "10 MiB 초과 출력",
      write: async (workspace) => writeFile(join(workspace, "src", "large.txt"), Buffer.alloc(10 * 1024 * 1024 + 1, 0x78)),
      expected: /10 MiB/u
    }
  ];

  for (const scenario of cases) {
    const fixture = await createFixture();
    const executionId = randomUUID();
    const manager = new CandidateWorkspaceManager({ stageRoot: fixture.stageRoot, candidateRoot: fixture.candidateRoot });
    try {
      await assert.rejects(
        manager.create({
          executionId,
          binding: fixture.binding,
          inputGeneration: fixture.inputGeneration,
          workspace: fixture.workspace,
          scope: { includePaths: ["src"], excludePaths: [] }
        }, { write: async (workspace) => scenario.write(workspace) }),
        (error: unknown) => error instanceof CandidateWorkspaceError && scenario.expected.test(error.message),
        scenario.name
      );
      await assert.rejects(access(join(fixture.candidateRoot, "candidates", executionId)));
      assert.deepEqual(await readdir(join(fixture.candidateRoot, ".publishing")), []);
      assert.equal(await readFile(join(fixture.stageRoot, "current.v1.json"), "utf8"), fixture.currentPointer);
    } finally {
      await cleanupFixture(fixture);
    }
  }
});

test("candidate workspace는 pin fingerprint가 변조되면 writer를 호출하지 않고 fail-closed 한다", async () => {
  const fixture = await createFixture();
  const manager = new CandidateWorkspaceManager({ stageRoot: fixture.stageRoot, candidateRoot: fixture.candidateRoot });
  let writerCalled = false;
  try {
    await assert.rejects(
      manager.create({
        executionId: randomUUID(),
        binding: fixture.binding,
        inputGeneration: { ...fixture.inputGeneration, workspaceFingerprint: "0".repeat(64) },
        workspace: fixture.workspace,
        scope: { includePaths: ["src"], excludePaths: [] }
      }, {
        async write() {
          writerCalled = true;
        }
      }),
      (error: unknown) => error instanceof CandidateWorkspaceError && /fingerprint/u.test(error.message)
    );
    assert.equal(writerCalled, false);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("sealed candidate의 workspace 또는 manifest digest 변조는 재해석에서 fail-closed 한다", async () => {
  const fixture = await createFixture();
  const executionId = randomUUID();
  const manager = new CandidateWorkspaceManager({ stageRoot: fixture.stageRoot, candidateRoot: fixture.candidateRoot });
  const candidatePath = join(fixture.candidateRoot, "candidates", executionId);
  const generatedPath = join(candidatePath, "workspace", "src", "generated.ts");
  const manifestPath = join(candidatePath, "candidate.v2.json");
  try {
    await manager.create({
      executionId,
      binding: fixture.binding,
      inputGeneration: fixture.inputGeneration,
      workspace: fixture.workspace,
      scope: { includePaths: ["src"], excludePaths: [] }
    }, {
      async write(workspacePath) {
        await writeFile(join(workspacePath, "src", "generated.ts"), "export const generated = true;\n", "utf8");
      }
    });

    await chmod(generatedPath, 0o600);
    await writeFile(generatedPath, "export const generated = false;\n", "utf8");
    await chmod(generatedPath, 0o400);
    await assert.rejects(
      manager.resolve(executionId),
      (error: unknown) => error instanceof CandidateWorkspaceError && /workspace fingerprint/u.test(error.message)
    );

    await chmod(generatedPath, 0o600);
    await writeFile(generatedPath, "export const generated = true;\n", "utf8");
    await chmod(generatedPath, 0o400);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { scopeSha256: string };
    await chmod(manifestPath, 0o600);
    manifest.scopeSha256 = "0".repeat(64);
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    await chmod(manifestPath, 0o400);
    await assert.rejects(
      manager.resolve(executionId),
      (error: unknown) => error instanceof CandidateWorkspaceError && /scope digest/u.test(error.message)
    );
  } finally {
    await cleanupFixture(fixture);
  }
});

test("legacy manifest와 producer binding 변조는 재해석에서 fail-closed 한다", async () => {
  const fixture = await createFixture();
  const executionId = randomUUID();
  const manager = new CandidateWorkspaceManager({ stageRoot: fixture.stageRoot, candidateRoot: fixture.candidateRoot });
  const manifestPath = join(fixture.candidateRoot, "candidates", executionId, "candidate.v2.json");
  try {
    await manager.create({
      executionId,
      binding: fixture.binding,
      inputGeneration: fixture.inputGeneration,
      workspace: fixture.workspace,
      scope: { includePaths: ["src"], excludePaths: [] }
    }, {
      async write(workspacePath) {
        await writeFile(join(workspacePath, "src", "generated.ts"), "export const generated = true;\n", "utf8");
      }
    });

    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version: number; binding: CandidateExecutionBinding };
    await chmod(manifestPath, 0o600);
    manifest.version = 1;
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    await chmod(manifestPath, 0o400);
    await assert.rejects(
      manager.resolve(executionId),
      (error: unknown) => error instanceof CandidateWorkspaceError && /sealed format/u.test(error.message)
    );

    await chmod(manifestPath, 0o600);
    manifest.version = CANDIDATE_GENERATION_FORMAT_VERSION;
    manifest.binding = { ...manifest.binding, issueId: randomUUID() };
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    await chmod(manifestPath, 0o400);
    await assert.rejects(
      manager.resolve(executionId),
      (error: unknown) => error instanceof CandidateWorkspaceError && /content digest/u.test(error.message)
    );
  } finally {
    await cleanupFixture(fixture);
  }
});

async function createFixture(): Promise<CandidateFixture> {
  const root = await mkdtemp(join(tmpdir(), "r2studio-candidate-workspace-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  const candidateRoot = join(root, "candidate");
  await Promise.all([
    mkdir(agentSource, { recursive: true }),
    mkdir(join(projectSource, "src"), { recursive: true })
  ]);
  await Promise.all([
    writeFile(join(projectSource, "README.md"), "candidate fixture\n", "utf8"),
    writeFile(join(projectSource, "src", "index.ts"), "export const source = true;\n", "utf8")
  ]);
  await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const stage = await resolveCurrentStageGeneration(stageRoot);
  const workspace = { rootKey: "projects" as const, relativePath: "default" as const };
  const stageWorkspace = join(stageRoot, "generations", stage.generation.generationId, "projects", "default");
  const workspaceFingerprint = await fingerprintVerifierWorkspace(stageWorkspace);
  return {
    root,
    stageRoot,
    candidateRoot,
    workspace,
    binding: {
      issueId: randomUUID(),
      heartbeatRunId: randomUUID(),
      executionContractRevision: 1,
      executionContractDigest: "a".repeat(64)
    },
    inputGeneration: { ...stage.generation, workspace, workspaceFingerprint },
    stageWorkspace,
    currentPointer: await readFile(join(stageRoot, "current.v1.json"), "utf8")
  };
}

async function cleanupFixture(fixture: CandidateFixture): Promise<void> {
  // sealed candidate는 job mount에서 읽기만 허용하므로 test process가 만든 tree도 먼저
  // owner-writable로 복구해야 macOS/Linux 모두에서 fixture cleanup을 재현할 수 있다.
  await makeTreeOwnerWritable(fixture.candidateRoot);
  await rm(fixture.root, { recursive: true, force: true });
}

async function makeTreeOwnerWritable(path: string): Promise<void> {
  const details = await lstat(path).catch(() => undefined);
  if (!details) return;
  // chmod는 symlink 대상 권한을 바꾸므로 fixture 밖 링크를 절대 따라가지 않는다.
  if (details.isSymbolicLink()) return;
  if (!details.isDirectory()) {
    await chmod(path, 0o600).catch(() => undefined);
    return;
  }
  await chmod(path, 0o700).catch(() => undefined);
  const entries = await readdir(path).catch(() => [] as string[]);
  await Promise.all(entries.map((entry) => makeTreeOwnerWritable(join(path, entry))));
}
