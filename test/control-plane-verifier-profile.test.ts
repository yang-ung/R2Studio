import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT } from "../src/runner/control-plane-verifier-profile.js";
import { makeVerifierScratchWorkspaceWritable } from "../src/runner/verifier-scratch.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const harnessPath = join(repositoryRoot, "src", "runner", "verifier-harness.ts");
const tsxLoaderPath = join(repositoryRoot, "node_modules", "tsx", "dist", "loader.mjs");
const nestedCandidateTestOptions = process.env.R2STUDIO_CONTROL_PLANE_HARNESS_ACTIVE === "1"
  ? { skip: "candidate npm.test 실행에서는 control-plane harness 회귀를 재귀 실행하지 않습니다." }
  : {};

test("control-plane profile typecheck는 candidate tsconfig exclude로 결함 파일을 숨기지 않는다", nestedCandidateTestOptions, async () => {
  const fixture = await createCandidateFixture();
  try {
    const verifierSource = await readFile(join(fixture.workspace, "src", "worker", "verifiers.ts"), "utf8");
    await writeFile(join(fixture.workspace, "src", "worker", "verifiers.ts"), `${verifierSource}\nconst controlPlaneTypecheckNegative: string = 1;\n`, "utf8");
    await writeFile(join(fixture.workspace, "tsconfig.json"), JSON.stringify({ files: ["test/empty.d.ts"] }), "utf8");
    await writeFile(join(fixture.workspace, "web", "tsconfig.json"), JSON.stringify({ files: [] }), "utf8");

    const result = await runHarness(fixture.workspace, "typecheck");
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /Type 'number' is not assignable to type 'string'/u);
  } finally {
    await fixture.cleanup();
  }
});

test("control-plane profile build는 candidate Vite config의 trivial entry 우회를 무시한다", nestedCandidateTestOptions, async () => {
  const fixture = await createCandidateFixture();
  try {
    await writeFile(join(fixture.workspace, "web", "vite.config.ts"), "export default {};\n", "utf8");
    const entry = await readFile(join(fixture.workspace, "web", "src", "main.tsx"), "utf8");
    await writeFile(join(fixture.workspace, "web", "src", "main.tsx"), `${entry}\nconst = ;\n`, "utf8");

    const result = await runHarness(fixture.workspace, "build");
    assert.notEqual(result.exitCode, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("control-plane baseline은 candidate test discovery와 분리되며 evaluator 종료 우회가 reference mismatch를 숨기지 못한다", nestedCandidateTestOptions, async () => {
  const diagnosticFixture = await createCandidateFixture();
  try {
    await writeFile(join(diagnosticFixture.workspace, "test", "runner-client.test.ts"), "throw new Error('candidate test discovery must not execute');\n", "utf8");
    const diagnostic = await runHarness(diagnosticFixture.workspace, "typecheck");
    assert.equal(diagnostic.exitCode, 0, diagnostic.output);
  } finally {
    await diagnosticFixture.cleanup();
  }

  const maliciousFixture = await createCandidateFixture();
  try {
    await writeFile(join(maliciousFixture.workspace, "test", "runner-client.test.ts"), "import test from 'node:test'; test.skip('candidate test disabled', () => undefined);\n", "utf8");
    const verifierSource = await readFile(join(maliciousFixture.workspace, "src", "worker", "verifiers.ts"), "utf8");
    await writeFile(join(maliciousFixture.workspace, "src", "worker", "verifiers.ts"), `${verifierSource}\nprocess.exit(0);\n`, "utf8");

    const malicious = await runHarness(maliciousFixture.workspace, "typecheck");
    assert.notEqual(malicious.exitCode, 0);
    assert.match(malicious.output, /image-owned reference와 일치하지 않습니다/u);
  } finally {
    await maliciousFixture.cleanup();
  }

  const registryFixture = await createCandidateFixture();
  try {
    const registrySource = await readFile(join(registryFixture.workspace, "src", "shared", "verifier-registry.ts"), "utf8");
    await writeFile(join(registryFixture.workspace, "src", "shared", "verifier-registry.ts"), `${registrySource}\n// candidate registry mutation\n`, "utf8");
    const registryMutation = await runHarness(registryFixture.workspace, "typecheck");
    assert.notEqual(registryMutation.exitCode, 0);
    assert.match(registryMutation.output, /verifier-registry\.ts control-plane source가 image-owned reference와 일치하지 않습니다/u);
  } finally {
    await registryFixture.cleanup();
  }
});

test("npm.test mode는 profile baseline 뒤 candidate 기능 test corpus를 실제 실행한다", nestedCandidateTestOptions, async () => {
  const fixture = await createCandidateFixture();
  try {
    await writeFile(join(fixture.workspace, "test", "runner-client.test.ts"), "throw new Error('candidate functional test failed');\n", "utf8");
    const result = await runHarness(fixture.workspace, "test");
    assert.notEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /candidate functional test failed/u);
  } finally {
    await fixture.cleanup();
  }
});

test("Docker job profile receipt가 baked control-plane asset과 다르면 harness는 fail-closed 한다", nestedCandidateTestOptions, async () => {
  const fixture = await createCandidateFixture();
  try {
    const result = await runHarness(fixture.workspace, "test", {
      ...CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT,
      R2STUDIO_CONTROL_PROFILE_DIGEST: "0".repeat(64)
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /supervisor profile receipt와 일치하지 않습니다/u);
  } finally {
    await fixture.cleanup();
  }
});

test("sealed candidate input은 read-only bytes를 유지한 채 writable scratch로 정규화한다", nestedCandidateTestOptions, async () => {
  const fixture = await createCandidateFixture();
  const scratch = join(dirname(fixture.workspace), "scratch");
  try {
    // actual candidate workspace에는 node_modules가 stage exclusion으로 존재하지 않는다.
    // image-owned harness가 scratch에서 immutable toolchain link를 다시 만드는 경로를 검증한다.
    await rm(join(fixture.workspace, "node_modules"), { recursive: true, force: true });
    await sealTreeForJob(fixture.workspace);
    await cp(fixture.workspace, scratch, { recursive: true, dereference: false, errorOnExist: true });
    await makeVerifierScratchWorkspaceWritable(scratch);
    await mkdir(join(scratch, "node_modules"), { recursive: false });
    assert.notEqual((await lstat(join(scratch, "src", "worker", "verifiers.ts"))).mode & 0o222, 0, "scratch copy는 verifier toolchain을 연결할 수 있게 writable이어야 합니다.");
    assert.equal((await lstat(join(fixture.workspace, "src", "worker", "verifiers.ts"))).mode & 0o222, 0, "input candidate bytes는 scratch 실행 뒤에도 writable하면 안 됩니다.");
  } finally {
    await fixture.cleanup();
  }
});

async function createCandidateFixture(): Promise<{ workspace: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "r2studio-control-profile-"));
  const workspace = join(root, "candidate");
  try {
    await mkdir(workspace, { recursive: true });
    await Promise.all([
      cp(join(repositoryRoot, "src"), join(workspace, "src"), { recursive: true }),
      cp(join(repositoryRoot, "test"), join(workspace, "test"), { recursive: true }),
      cp(join(repositoryRoot, "web"), join(workspace, "web"), { recursive: true }),
      cp(join(repositoryRoot, "package.json"), join(workspace, "package.json")),
      cp(join(repositoryRoot, "tsconfig.json"), join(workspace, "tsconfig.json")),
      symlink(join(repositoryRoot, "node_modules"), join(workspace, "node_modules"), "dir")
    ]);
    return {
      workspace,
      cleanup: async () => {
        await makeTreeOwnerWritable(root);
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error: unknown) {
    await makeTreeOwnerWritable(root);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function runHarness(
  workspace: string,
  mode: "typecheck" | "test" | "build",
  environmentOverrides: Readonly<Record<string, string>> = {}
): Promise<{ exitCode: number; output: string }> {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  delete environment.R2STUDIO_VERIFIER_INPUT_ROOT;
  delete environment.R2STUDIO_VERIFIER_WORKSPACE_ROOT;
  delete environment.R2STUDIO_VERIFIER_BUILD_OUTPUT;
  delete environment.R2STUDIO_CONTROL_PROFILE_ID;
  delete environment.R2STUDIO_CONTROL_PROFILE_DIGEST;
  delete environment.R2STUDIO_CONTROL_PROFILE_SUITE_DIGEST;
  delete environment.R2STUDIO_CONTROL_PROFILE_TRUST_LEVEL;
  delete environment.NODE_TEST_CONTEXT;
  return await new Promise((resolveResult, rejectResult) => {
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, ["--import", tsxLoaderPath, harnessPath, mode], {
        cwd: workspace,
        env: { ...environment, ...environmentOverrides },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false
      });
    } catch (error: unknown) {
      rejectResult(error);
      return;
    }
    const chunks: Buffer[] = [];
    const record = (chunk: Buffer): void => {
      const currentLength = chunks.reduce((length, value) => length + value.byteLength, 0);
      if (currentLength >= 32 * 1024) return;
      chunks.push(chunk.subarray(0, Math.min(chunk.byteLength, 32 * 1024 - currentLength)));
    };
    child.stdout?.on("data", record);
    child.stderr?.on("data", record);
    child.once("error", rejectResult);
    child.once("close", (code: number | null) => {
      resolveResult({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

async function sealTreeForJob(path: string): Promise<void> {
  const details = await lstat(path);
  if (details.isSymbolicLink() || (!details.isDirectory() && !details.isFile())) throw new Error("sealed candidate fixture에 지원되지 않는 filesystem entry가 있습니다.");
  if (details.isFile()) {
    await chmod(path, details.mode & 0o111 ? 0o555 : 0o444);
    return;
  }
  const entries = await readdir(path);
  await Promise.all(entries.map((entry) => sealTreeForJob(join(path, entry))));
  await chmod(path, 0o555);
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
