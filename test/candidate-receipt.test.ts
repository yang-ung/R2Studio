import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CandidateWorkspaceManager } from "../src/runner/candidate-workspace.js";
import { FixedCandidateReceiptExecutor } from "../src/runner/candidate-receipt.js";
import { RunnerRequestError } from "../src/runner/contracts.js";
import { resolveCurrentStageGeneration } from "../src/runner/stage-generation.js";
import { stageRunnerWorkspaces } from "../src/runner/workspace-stage.js";
import { candidateGenerationPinFromManifest, type CandidateExecutionBinding } from "../src/shared/candidate-generation.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";

interface ReceiptFixture {
  root: string;
  agentSource: string;
  projectSource: string;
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
}

test("trusted candidate receipt는 sealed manifest와 Builder binding/current parent를 모두 다시 확인한다", async () => {
  const fixture = await createFixture();
  const executionId = randomUUID();
  const manager = new CandidateWorkspaceManager({ stageRoot: fixture.stageRoot, candidateRoot: fixture.candidateRoot });
  const freshnessChecks: string[] = [];
  const executor = new FixedCandidateReceiptExecutor({
    stageRoot: fixture.stageRoot,
    candidateWorkspaceManager: manager,
    stageFreshnessValidator: {
      async assertFresh(workspace, expected): Promise<void> {
        freshnessChecks.push(`${workspace.rootKey}/${workspace.relativePath}:${expected.generation.generationId}:${expected.workspaceFingerprint}`);
      }
    }
  });
  try {
    const candidate = await manager.create({
      executionId,
      binding: fixture.binding,
      inputGeneration: fixture.inputGeneration,
      workspace: fixture.workspace,
      scope: { includePaths: ["src"], excludePaths: [] }
    }, {
      async write(workspacePath): Promise<void> {
        await writeFile(join(workspacePath, "src", "candidate.ts"), "export const candidate = true;\n", "utf8");
      }
    });

    const receipt = await executor.resolve({ executionId, binding: fixture.binding, requireCurrentParent: true });
    assert.deepEqual(receipt.pin, candidateGenerationPinFromManifest(candidate.manifest));
    assert.equal(freshnessChecks.length, 1);

    await assert.rejects(
      executor.resolve({ executionId, binding: { ...fixture.binding, issueId: randomUUID() }, requireCurrentParent: true }),
      (error: unknown) => error instanceof RunnerRequestError && /binding/u.test(error.message)
    );

    await writeFile(join(fixture.projectSource, "src", "index.ts"), "export const source = false;\n", "utf8");
    await stageRunnerWorkspaces({ agentSource: fixture.agentSource, projectSource: fixture.projectSource, targetRoot: fixture.stageRoot });
    await assert.rejects(
      executor.resolve({ executionId, binding: fixture.binding, requireCurrentParent: true }),
      (error: unknown) => error instanceof RunnerRequestError && /parent generation/u.test(error.message)
    );

    // Reviewer replay는 historical sealed candidate를 읽을 수 있지만 Builder와 같은 current
    // parent freshness 승격 권한을 요구하지 않는다.
    const historicalReceipt = await executor.resolve({ executionId, binding: fixture.binding, requireCurrentParent: false });
    assert.deepEqual(historicalReceipt, receipt);
  } finally {
    await cleanupFixture(fixture);
  }
});

async function createFixture(): Promise<ReceiptFixture> {
  const root = await mkdtemp(join(tmpdir(), "r2studio-candidate-receipt-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  const candidateRoot = join(root, "candidate");
  await Promise.all([
    mkdir(agentSource, { recursive: true }),
    mkdir(join(projectSource, "src"), { recursive: true })
  ]);
  await writeFile(join(projectSource, "src", "index.ts"), "export const source = true;\n", "utf8");
  await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const stage = await resolveCurrentStageGeneration(stageRoot);
  const workspace = { rootKey: "projects" as const, relativePath: "default" as const };
  const stageWorkspace = join(stageRoot, "generations", stage.generation.generationId, "projects", "default");
  return {
    root,
    agentSource,
    projectSource,
    stageRoot,
    candidateRoot,
    workspace,
    binding: {
      issueId: randomUUID(),
      heartbeatRunId: randomUUID(),
      executionContractRevision: 1,
      executionContractDigest: "a".repeat(64)
    },
    inputGeneration: { ...stage.generation, workspace, workspaceFingerprint: await fingerprintVerifierWorkspace(stageWorkspace) }
  };
}

async function cleanupFixture(fixture: ReceiptFixture): Promise<void> {
  await makeTreeOwnerWritable(fixture.candidateRoot);
  await rm(fixture.root, { recursive: true, force: true });
}

async function makeTreeOwnerWritable(path: string): Promise<void> {
  const details = await lstat(path).catch(() => undefined);
  if (!details || details.isSymbolicLink()) return;
  if (!details.isDirectory()) {
    await chmod(path, 0o600).catch(() => undefined);
    return;
  }
  await chmod(path, 0o700).catch(() => undefined);
  const entries = await readdir(path).catch(() => [] as string[]);
  await Promise.all(entries.map((entry) => makeTreeOwnerWritable(join(path, entry))));
}
