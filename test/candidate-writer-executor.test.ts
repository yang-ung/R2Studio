import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CandidateWorkspaceManager } from "../src/runner/candidate-workspace.js";
import { FixedCandidateReceiptExecutor } from "../src/runner/candidate-receipt.js";
import { FixedCandidateWriterExecutor, type CandidateWriterProvider } from "../src/runner/candidate-writer-executor.js";
import { stageRunnerWorkspaces } from "../src/runner/workspace-stage.js";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";

test("candidate writer executor는 current stage만 복제하고 provider 결과를 sealed receipt로 반환한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-candidate-writer-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const stageRoot = join(root, "stage");
  const candidateRoot = join(root, "candidate");
  await Promise.all([mkdir(agentSource, { recursive: true }), mkdir(join(projectSource, "src"), { recursive: true })]);
  await writeFile(join(projectSource, "src", "index.ts"), "export const source = true;\n", "utf8");
  const stage = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: stageRoot });
  const workspace = { rootKey: "projects", relativePath: "default" };
  const stagedWorkspace = join(stageRoot, "generations", stage.generation.generationId, "projects", "default");
  const instructions: string[] = [];
  const provider: CandidateWriterProvider = {
    async assertAvailable() {},
    async writeCandidate(input) {
      instructions.push(input.instruction);
      await writeFile(join(input.workspacePath, "src", "candidate.ts"), "export const candidate = true;\n", "utf8");
    }
  };
  const manager = new CandidateWorkspaceManager({ stageRoot, candidateRoot });
  const freshness = { async assertFresh() {} };
  const receiptExecutor = new FixedCandidateReceiptExecutor({ stageRoot, candidateWorkspaceManager: manager, stageFreshnessValidator: freshness });
  const executor = new FixedCandidateWriterExecutor({
    candidateWorkspaceManager: manager,
    candidateReceiptExecutor: receiptExecutor,
    provider,
    maxRuntimeSeconds: 60,
    stageRoot,
    stageFreshnessValidator: freshness
  });
  try {
    const receipt = await executor.create({
      executionId: "00000000-0000-4000-8000-000000000731",
      binding: {
        issueId: "00000000-0000-4000-8000-000000000732",
        heartbeatRunId: "00000000-0000-4000-8000-000000000733",
        executionContractRevision: 1,
        executionContractDigest: "a".repeat(64)
      },
      workspace,
      scope: { includePaths: ["src"], excludePaths: [] },
      instruction: "src 안에 검증 가능한 candidate 파일을 추가하고 source workspace는 변경하지 않습니다."
    });
    assert.deepEqual(instructions, ["src 안에 검증 가능한 candidate 파일을 추가하고 source workspace는 변경하지 않습니다."]);
    assert.equal(receipt.pin.executionId, "00000000-0000-4000-8000-000000000731");
    assert.equal(receipt.pin.workspaceFingerprint, await fingerprintVerifierWorkspace(join(candidateRoot, "candidates", receipt.pin.executionId, "workspace")));
    await assert.rejects(access(join(projectSource, "src", "candidate.ts")));
    await assert.rejects(access(join(stagedWorkspace, "src", "candidate.ts")));
  } finally {
    await makeOwnerWritable(candidateRoot);
    await rm(root, { recursive: true, force: true });
  }
});

async function makeOwnerWritable(path: string): Promise<void> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.map(async (entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await makeOwnerWritable(child);
    await chmod(child, entry.isDirectory() ? 0o700 : 0o600).catch(() => undefined);
  }));
  await chmod(path, 0o700).catch(() => undefined);
}
