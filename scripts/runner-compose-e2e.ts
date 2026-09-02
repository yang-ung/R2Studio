import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  runnerHealthSchema,
  runnerVerificationBatchResultSchema,
  type RunnerVerificationBatchRequest
} from "../src/shared/runner-contract.js";
import { candidateGenerationPinSchema, type CandidateGenerationPin } from "../src/shared/candidate-generation.js";
import { dockerSandboxScope } from "../src/runner/docker-job-executor.js";
import { verifierDefinitionDigest } from "../src/shared/verifier-registry.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifactsRoot = resolve(process.env.R2STUDIO_E2E_ARTIFACT_DIR ?? join(projectRoot, ".r2studio", "runner-e2e"));
const commandOutputLimit = 256 * 1024;
const runnerStartupTimeoutMs = 90_000;
const runnerRequestTimeoutMs = 390_000;
const sandboxDiscoveryTimeoutMs = 30_000;
const cleanupTimeoutMs = 90_000;

type CandidateKind = "positive" | "negative";

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  label: string;
  timeoutMs: number;
}

interface StartedCommand {
  wait: Promise<CommandResult>;
}

interface E2eStack {
  candidateRoot: string;
  candidateProject: string;
  agentsRoot: string;
  buildRevision: string;
  emptyEnvFile: string;
  projectName: string;
  jobImage: string;
  stageVolumeName: string;
  candidateVolumeName: string;
  supervisorId: string;
  token: string;
  environment: NodeJS.ProcessEnv;
  artifactDirectory: string;
  ownedSandboxName?: string;
  foreignSandboxName?: string;
  legacySandboxName?: string;
}

interface RunnerHttpResponse {
  status: number;
  body: unknown;
}

interface DockerMount {
  Type?: unknown;
  Name?: unknown;
  Source?: unknown;
  Destination?: unknown;
  RW?: unknown;
}

interface DockerInspect {
  Image?: unknown;
  Config?: {
    User?: unknown;
    Entrypoint?: unknown;
    Env?: unknown;
    Labels?: unknown;
    Image?: unknown;
  };
  HostConfig?: {
    NetworkMode?: unknown;
    ReadonlyRootfs?: unknown;
    CapDrop?: unknown;
    PidsLimit?: unknown;
    Memory?: unknown;
    MemorySwap?: unknown;
    NanoCpus?: unknown;
    Mounts?: unknown;
  };
  Mounts?: unknown;
}

class CommandFailure extends Error {
  public constructor(public readonly label: string, public readonly result: CommandResult) {
    super(`${label} 실패(exit=${result.exitCode}): ${compactOutput(result.stderr || result.stdout)}`);
  }
}

async function main(): Promise<void> {
  await mkdir(artifactsRoot, { recursive: true, mode: 0o700 });
  await assertDockerAvailable();
  await runPositiveStack();
  await runNegativeStack();
  console.info("P0-4b.1 actual Docker runner Compose E2E: PASS");
}

/** Docker daemon 부재를 skip으로 바꾸면 특권 경계 회귀를 숨기므로 명시적으로 실패한다. */
async function assertDockerAvailable(): Promise<void> {
  const environment = composeBaseEnvironment();
  await runRequired("docker", ["info", "--format", "{{.ServerVersion}}"], {
    cwd: projectRoot,
    env: environment,
    label: "Docker daemon probe",
    timeoutMs: 20_000
  });
  await runRequired("docker", ["compose", "version", "--short"], {
    cwd: projectRoot,
    env: environment,
    label: "Docker Compose v2 probe",
    timeoutMs: 20_000
  });
}

async function runPositiveStack(): Promise<void> {
  const stack = await createStack("positive");
  let failed = false;
  try {
    await prepareStackForScopedRecovery(stack);
    await createOrphanSentinels(stack);
    await startRunner(stack);
    await waitForRunnerReady(stack);
    await assertDuplicateSupervisorLeaseBlocked(stack);
    await assertOwnedScopeSentinelRecovered(stack);
    await assertForeignScopeSentinelSurvived(stack);
    await assertLegacyScopeSentinelSurvived(stack);
    const expectedJobImageId = await assertJobImageWiring(stack);
    const candidatePin = await assertCandidateWorkspacePrimitive(stack);

    const currentStageRequest = verificationBatchRequest({
      criterionId: "candidate-tests",
      verifierKey: "npm.test.v1"
    });
    const currentStageRunningRequest = startRunnerRequest(stack, currentStageRequest, "positive current-stage npm.test.v1 batch");
    const currentStageSandbox = await waitForSandbox(stack, currentStageRunningRequest.wait, stack.stageVolumeName);
    assertSandboxInvariants(currentStageSandbox, stack, stack.stageVolumeName, undefined, expectedJobImageId);
    await writeArtifact(stack, "positive-current-stage-sandbox-inspect.json", JSON.stringify(currentStageSandbox, null, 2));

    const response = await parseRunnerResponse(await currentStageRunningRequest.wait);
    // assertion 이전에도 runner 응답을 남겨 CI에서 sandbox verifier의 실제 실패 원인을
    // 재현 없이 판별할 수 있게 한다.
    await writeArtifact(stack, "positive-current-stage-batch-response.json", JSON.stringify(response.body, null, 2));
    assert.equal(response.status, 200, "positive current-stage runner batch는 HTTP 200이어야 합니다.");
    const body = asRecord(response.body, "positive current-stage runner batch response body");
    const result = runnerVerificationBatchResultSchema.parse(body.result);
    if (!result.controlProfileReceipt) throw new Error("command batch는 control profile receipt를 반환해야 합니다.");
    if (result.resolvedVerificationTarget.kind !== "stage_pin") {
      throw new Error("current-stage batch는 response에 resolved stage_pin을 고정해야 합니다.");
    }
    const stagePin = result.resolvedVerificationTarget.pin;
    assert.equal(result.controlProfileReceipt.verifierKey, "npm.typecheck.v1");
    assert.equal(result.controlProfileReceipt.result.outcome, "pass");
    assert.equal(result.controlProfileReceipt.result.exitCode, 0);
    assert.equal(result.controlProfileReceipt.workspaceFingerprint, result.workspaceFingerprint);
    assert.deepEqual(result.controlProfileReceipt.generation, result.generation);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0]?.verifierKey, "npm.test.v1");
    assert.equal(result.results[0]?.outcome, "pass");
    assert.equal(result.results[0]?.exitCode, 0);
    await waitForNoSandbox(stack);

    const stagePinRequest = verificationBatchRequest({
      criterionId: "historical-stage-tests",
      verifierKey: "npm.test.v1",
      verificationTarget: { kind: "stage_pin", pin: stagePin }
    });
    const stagePinRunningRequest = startRunnerRequest(stack, stagePinRequest, "positive historical-stage npm.test.v1 batch");
    const stagePinSandbox = await waitForSandbox(stack, stagePinRunningRequest.wait, stack.stageVolumeName);
    assertSandboxInvariants(
      stagePinSandbox,
      stack,
      stack.stageVolumeName,
      `generations/${stagePin.generationId}/projects/default`,
      expectedJobImageId
    );
    await writeArtifact(stack, "positive-stage-pin-sandbox-inspect.json", JSON.stringify(stagePinSandbox, null, 2));

    const stagePinResponse = await parseRunnerResponse(await stagePinRunningRequest.wait);
    assert.equal(stagePinResponse.status, 200, "positive historical-stage runner batch는 HTTP 200이어야 합니다.");
    const stagePinBody = asRecord(stagePinResponse.body, "positive historical-stage runner batch response body");
    const stagePinResult = runnerVerificationBatchResultSchema.parse(stagePinBody.result);
    if (!stagePinResult.controlProfileReceipt) throw new Error("command batch는 control profile receipt를 반환해야 합니다.");
    assert.deepEqual(stagePinResult.resolvedVerificationTarget, { kind: "stage_pin", pin: stagePin });
    assert.equal(stagePinResult.workspaceFingerprint, stagePin.workspaceFingerprint);
    assert.equal(stagePinResult.generation.generationId, stagePin.generationId);
    assert.equal(stagePinResult.generation.contentSha256, stagePin.contentSha256);
    assert.equal(stagePinResult.generation.stageFormatVersion, stagePin.stageFormatVersion);
    assert.equal(stagePinResult.controlProfileReceipt.workspaceFingerprint, stagePin.workspaceFingerprint);
    assert.deepEqual(stagePinResult.controlProfileReceipt.generation, stagePinResult.generation);
    assert.equal(stagePinResult.results.length, 1);
    assert.equal(stagePinResult.results[0]?.verifierKey, "npm.test.v1");
    assert.equal(stagePinResult.results[0]?.outcome, "pass");
    assert.equal(stagePinResult.results[0]?.exitCode, 0);
    await writeArtifact(stack, "positive-stage-pin-batch-response.json", JSON.stringify(stagePinResponse.body, null, 2));

    await waitForNoSandbox(stack);

    const candidateRequest = verificationBatchRequest({
      criterionId: "sealed-candidate-tests",
      verifierKey: "npm.test.v1",
      verificationTarget: { kind: "candidate", pin: candidatePin }
    });
    const candidateRunningRequest = startRunnerRequest(stack, candidateRequest, "positive sealed-candidate npm.test.v1 batch");
    const candidateSandbox = await waitForSandbox(stack, candidateRunningRequest.wait, stack.candidateVolumeName);
    assertSandboxInvariants(
      candidateSandbox,
      stack,
      stack.candidateVolumeName,
      `candidates/${candidatePin.executionId}/workspace`,
      expectedJobImageId
    );
    await writeArtifact(stack, "positive-candidate-sandbox-inspect.json", JSON.stringify(candidateSandbox, null, 2));

    const candidateResponse = await parseRunnerResponse(await candidateRunningRequest.wait);
    // candidate baseline이 fail-closed하면 sandbox는 이미 cleanup되어 Docker log를 다시 읽을
    // 수 없다. HTTP evidence를 assertion 전에 남겨야 실패 원인을 재현 없이 판정할 수 있다.
    await writeArtifact(stack, "positive-candidate-batch-response.json", JSON.stringify(candidateResponse.body, null, 2));
    assert.equal(candidateResponse.status, 200, "positive sealed-candidate runner batch는 HTTP 200이어야 합니다.");
    const candidateBody = asRecord(candidateResponse.body, "positive sealed-candidate runner batch response body");
    const candidateResult = runnerVerificationBatchResultSchema.parse(candidateBody.result);
    if (!candidateResult.controlProfileReceipt) throw new Error("command batch는 control profile receipt를 반환해야 합니다.");
    assert.deepEqual(candidateResult.resolvedVerificationTarget, { kind: "candidate", pin: candidatePin });
    assert.equal(candidateResult.workspaceFingerprint, candidatePin.workspaceFingerprint);
    assert.deepEqual(candidateResult.generation, candidatePin.generation);
    assert.equal(candidateResult.controlProfileReceipt.workspaceFingerprint, candidatePin.workspaceFingerprint);
    assert.deepEqual(candidateResult.controlProfileReceipt.generation, candidatePin.generation);
    assert.equal(candidateResult.results.length, 1);
    assert.equal(candidateResult.results[0]?.verifierKey, "npm.test.v1");
    assert.equal(candidateResult.results[0]?.outcome, "pass");
    assert.equal(candidateResult.results[0]?.exitCode, 0);

    await waitForNoSandbox(stack);
  } catch (error: unknown) {
    failed = true;
    await captureFailureArtifacts(stack, error);
    throw error;
  } finally {
    await cleanupStack(stack, failed);
  }
}

async function runNegativeStack(): Promise<void> {
  const stack = await createStack("negative");
  let failed = false;
  try {
    await startStack(stack);
    await waitForRunnerReady(stack);

    // file-only batch는 command profile을 실행하지 않는다. artifact evidence가 실제
    // runner 경로에서 독립 실행됨을 먼저 확인한다.
    const artifactResponse = await invokeRunnerRequest(stack, verificationBatchRequest({
      criterionId: "readme-artifact",
      verifierKey: "workspace.file.v1",
      artifactPath: "README.md"
    }), "negative artifact-only batch");
    await writeArtifact(stack, "negative-artifact-batch-response.json", JSON.stringify(artifactResponse.body, null, 2));
    assert.equal(artifactResponse.status, 200, "artifact-only batch는 command baseline 없이 HTTP 200이어야 합니다.");
    const artifactBody = asRecord(artifactResponse.body, "negative artifact-only runner batch response body");
    const artifactResult = runnerVerificationBatchResultSchema.parse(artifactBody.result);
    assert.equal(artifactResult.controlProfileReceipt, null);
    assert.equal(artifactResult.results[0]?.outcome, "pass");

    // command criterion은 같은 candidate의 TypeScript 결함을 fixed profile baseline에서
    // 거부해야 한다. artifact-only fast path가 command gate까지 넓어지지 않는지 확인한다.
    const commandResponse = await invokeRunnerRequest(stack, verificationBatchRequest({
      criterionId: "negative-typecheck",
      verifierKey: "npm.typecheck.v1"
    }), "negative command baseline batch");
    await writeArtifact(stack, "negative-command-batch-response.json", JSON.stringify(commandResponse.body, null, 2));
    assert.equal(commandResponse.status, 422, "candidate TypeScript 오류가 있는 command batch는 baseline에서 HTTP 422여야 합니다.");
    const commandBody = asRecord(commandResponse.body, "negative command runner batch response body");
    assert.equal(commandBody.error, "invalid_runner_job");
    assert.equal("result" in commandBody, false, "실패 command batch가 PASS evidence를 반환하면 안 됩니다.");
    await waitForNoSandbox(stack);
  } catch (error: unknown) {
    failed = true;
    await captureFailureArtifacts(stack, error);
    throw error;
  } finally {
    await cleanupStack(stack, failed);
  }
}

async function createStack(kind: CandidateKind): Promise<E2eStack> {
  const candidateRoot = await mkdtemp(join(tmpdir(), `r2studio-runner-e2e-${kind}-`));
  const candidateProject = join(candidateRoot, "project");
  const agentsRoot = join(candidateRoot, "agents");
  const emptyEnvFile = join(candidateRoot, "compose.env");
  // GitHub-hosted Docker는 host UID를 그대로 쓰지 않을 수 있다. source를 read-only
  // bind mount하는 trusted stager가 임시 root를 traverse할 수 있게 fixture만 0755로 둔다.
  await chmod(candidateRoot, 0o755);
  await Promise.all([
    mkdir(candidateProject, { recursive: true, mode: 0o755 }),
    mkdir(agentsRoot, { recursive: true, mode: 0o755 }),
    // --env-file를 명시해 사용자의 repository .env가 E2E service interpolation에 섞이지 않게 한다.
    writeFile(emptyEnvFile, "# intentionally empty; process environment is constructed by this E2E\n", { encoding: "utf8", mode: 0o600 })
  ]);
  await copyCandidateProject(candidateProject, kind);

  const nonce = randomBytes(8).toString("hex");
  const projectName = `r2e2e${nonce}`;
  const buildRevision = `runner-e2e-${nonce}`;
  const jobImage = `r2studio-runner-e2e:${nonce}`;
  const stageVolumeName = `r2studio_e2e_stage_${nonce}`;
  const candidateVolumeName = `r2studio_e2e_candidate_${nonce}`;
  const supervisorId = `supervisor-${nonce}`;
  const token = randomBytes(32).toString("hex");
  const artifactDirectory = join(artifactsRoot, `${kind}-${nonce}`);
  await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });

  return {
    candidateRoot,
    candidateProject,
    agentsRoot,
    buildRevision,
    emptyEnvFile,
    projectName,
    jobImage,
    stageVolumeName,
    candidateVolumeName,
    supervisorId,
    token,
    environment: composeEnvironment({
      R2STUDIO_BUILD_REVISION: buildRevision,
      R2STUDIO_RUNNER_TOKEN: token,
      R2STUDIO_RUNNER_JOB_IMAGE: jobImage,
      R2STUDIO_RUNNER_STAGE_VOLUME_NAME: stageVolumeName,
      R2STUDIO_RUNNER_CANDIDATE_VOLUME_NAME: candidateVolumeName,
      R2STUDIO_RUNNER_SUPERVISOR_ID: supervisorId,
      R2STUDIO_PROJECT_WORKSPACE_HOST_PATH: candidateProject,
      R2STUDIO_RUNNER_STAGE_AGENT_SOURCE_HOST_PATH: agentsRoot,
      // shared CI filesystem에서도 candidate snapshot의 deadline을 test harness가
      // 임의로 좁히지 않는다. 제품 기본값보다 넉넉한 E2E-only 상한이다.
      R2STUDIO_RUNNER_STAGE_SNAPSHOT_DEADLINE_MS: "180000"
    }),
    artifactDirectory
  };
}

async function copyCandidateProject(destination: string, kind: CandidateKind): Promise<void> {
  // 이 E2E는 전체 제품 test corpus가 아니라 runner Engine wiring을 검증한다. 외부 DB와
  // vendored fixture를 읽는 unit test까지 복제하면 CI host 상태가 sandbox baseline에 섞인다.
  const entries = ["package.json", "package-lock.json", "tsconfig.json", "README.md", "src", "web"];
  for (const entry of entries) {
    await cp(join(projectRoot, entry), join(destination, entry), { recursive: true, force: false, errorOnExist: true });
  }
  await mkdir(join(destination, "test"), { recursive: true, mode: 0o755 });
  if (kind === "positive") {
    // 실제 sandbox inspect를 관찰할 시간이 있어야 한다. 이 test는 candidate corpus가
    // 실제 job에서 실행된다는 positive evidence도 함께 만든다.
    await writeFile(join(destination, "test", "runner-compose-e2e-hold.test.ts"), [
      "import test from \"node:test\";",
      "",
      "test(\"actual runner Compose E2E가 sandbox를 관찰할 시간을 제공한다\", async () => {",
      "  await new Promise<void>((resolveHold) => setTimeout(resolveHold, 4_000));",
      "});",
      ""
    ].join("\n"), { encoding: "utf8", mode: 0o644 });
  } else {
    await writeFile(join(destination, "src", "runner-compose-e2e-negative.ts"), [
      "// fixed control profile baseline이 candidate source의 실제 TypeScript 오류를 거부하는 fixture다.",
      "const mustBeString: string = 42;",
      "void mustBeString;",
      ""
    ].join("\n"), { encoding: "utf8", mode: 0o644 });
  }
  await writeFile(join(destination, "test", "runner-compose-e2e-hold.test.ts"), [
    "import assert from \"node:assert/strict\";",
    "import test from \"node:test\";",
    "",
    "test(\"actual runner Compose E2E가 sandbox를 관찰할 시간을 제공한다\", async () => {",
    kind === "positive" ? "  await new Promise<void>((resolveHold) => setTimeout(resolveHold, 4_000));" : "  assert.equal(1, 1);",
    "});",
    ""
  ].join("\n"), { encoding: "utf8", mode: 0o644 });
}

async function startStack(stack: E2eStack): Promise<void> {
  await runCompose(stack, ["up", "-d", "--build", "--force-recreate", "runner-stage", "runner-job-image", "runner"], "isolated runner Compose startup", 8 * 60_000);
}

async function prepareStackForScopedRecovery(stack: E2eStack): Promise<void> {
  // orphan recovery가 foreign-scope sentinel보다 먼저 실행되지 않도록 runner는 build만 해 둔다.
  // stage/job anchor가 준비된 뒤 sentinel을 만들고서 runner process를 기동한다.
  await runCompose(stack, ["build", "runner"], "isolated runner image build", 8 * 60_000);
  await runCompose(stack, ["up", "-d", "--build", "--force-recreate", "runner-stage", "runner-job-image"], "isolated runner image/stage startup", 8 * 60_000);
}

async function startRunner(stack: E2eStack): Promise<void> {
  await runCompose(stack, ["up", "-d", "--no-build", "runner"], "isolated runner startup", 90_000);
}

async function createOrphanSentinels(stack: E2eStack): Promise<void> {
  const ownedSandboxName = `r2studio-verifier-${randomUUID()}`;
  const foreignSandboxName = `r2studio-verifier-${randomUUID()}`;
  const legacySandboxName = `r2studio-verifier-${randomUUID()}`;
  const foreignSupervisorId = `foreign-${randomUUID()}`;
  await createOrphanSentinel(stack, ownedSandboxName, dockerSandboxScope(stack.stageVolumeName, stack.candidateVolumeName, stack.supervisorId), "same-scope orphan sentinel create");
  await createOrphanSentinel(stack, foreignSandboxName, dockerSandboxScope(stack.stageVolumeName, stack.candidateVolumeName, foreignSupervisorId), "foreign-scope orphan sentinel create");
  // legacy job은 scope-version label이 없었다. 같은 scope value를 의도적으로 붙여 version
  // filter가 빠져도 테스트가 통과하지 않게 한다.
  await createOrphanSentinel(stack, legacySandboxName, dockerSandboxScope(stack.stageVolumeName, stack.candidateVolumeName, stack.supervisorId), "legacy-scope orphan sentinel create", null);
  stack.ownedSandboxName = ownedSandboxName;
  stack.foreignSandboxName = foreignSandboxName;
  stack.legacySandboxName = legacySandboxName;
}

async function createOrphanSentinel(stack: E2eStack, name: string, scope: string, label: string, scopeVersion: "v3" | null = "v3"): Promise<void> {
  const argumentsForCreate = [
    "create",
    "--name",
    name,
    "--label",
    "com.r2studio.sandbox=verifier-v1"
  ];
  if (scopeVersion !== null) argumentsForCreate.push("--label", `com.r2studio.supervisor-scope-version=${scopeVersion}`);
  argumentsForCreate.push(
    "--label",
    `com.r2studio.supervisor-scope=${scope}`,
    "--entrypoint",
    "/bin/true",
    stack.jobImage
  );
  await runRequired("docker", argumentsForCreate, {
    cwd: projectRoot,
    env: stack.environment,
    label,
    timeoutMs: 30_000
  });
}

async function assertDuplicateSupervisorLeaseBlocked(stack: E2eStack): Promise<void> {
  const duplicate = await runComposeOptional(
    stack,
    ["run", "--rm", "--no-deps", "runner"],
    "duplicate runner supervisor lease",
    30_000
  );
  assert.notEqual(duplicate.exitCode, 0, "같은 scope의 두 번째 runner는 startup에 실패해야 합니다.");
  assert.match([duplicate.stdout, duplicate.stderr].join("\n"), /runner lease가 이미/u, "중복 runner는 supervisor lease 오류를 남겨야 합니다.");
}

async function assertOwnedScopeSentinelRecovered(stack: E2eStack): Promise<void> {
  if (!stack.ownedSandboxName) throw new Error("same-scope orphan sentinel 이름이 없습니다.");
  const inspection = await startCommand("docker", ["inspect", stack.ownedSandboxName], {
    cwd: projectRoot,
    env: stack.environment,
    label: "same-scope orphan sentinel recovery 확인",
    timeoutMs: 20_000
  }).wait;
  assert.notEqual(inspection.exitCode, 0, "runner startup recovery가 same-scope orphan sentinel을 회수해야 합니다.");
}

async function assertForeignScopeSentinelSurvived(stack: E2eStack): Promise<void> {
  if (!stack.foreignSandboxName) throw new Error("foreign-scope orphan sentinel 이름이 없습니다.");
  await runRequired("docker", ["inspect", stack.foreignSandboxName], {
    cwd: projectRoot,
    env: stack.environment,
    label: "foreign-scope orphan sentinel survival 확인",
    timeoutMs: 20_000
  });
}

async function assertLegacyScopeSentinelSurvived(stack: E2eStack): Promise<void> {
  if (!stack.legacySandboxName) throw new Error("legacy-scope orphan sentinel 이름이 없습니다.");
  await runRequired("docker", ["inspect", stack.legacySandboxName], {
    cwd: projectRoot,
    env: stack.environment,
    label: "legacy-scope orphan sentinel survival 확인",
    timeoutMs: 20_000
  });
}

async function waitForRunnerReady(stack: E2eStack): Promise<void> {
  const deadline = Date.now() + runnerStartupTimeoutMs;
  let lastFailure = "runner health 응답 없음";
  while (Date.now() < deadline) {
    try {
      const response = await invokeRunnerRequest(stack, undefined, "runner health probe", 15_000);
      if (response.status === 200) {
        const health = runnerHealthSchema.parse(response.body);
        // candidate receipt consumer는 same sealed target boundary를 제공하며 runner
        // readiness를 약화하지 않는다. E2E는 command batch가 제공되는지만 요구한다.
        if (health.ready && health.capabilities.includes("verification_batch")) return;
        lastFailure = `runner health가 ready/capability 조건을 만족하지 않습니다: ${JSON.stringify(health)}`;
      } else {
        lastFailure = `runner health HTTP ${response.status}`;
      }
    } catch (error: unknown) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await delay(500);
  }
  throw new Error(`isolated runner가 ${runnerStartupTimeoutMs}ms 안에 ready되지 않았습니다: ${lastFailure}`);
}

function verificationBatchRequest(input: {
  criterionId: string;
  verifierKey: "npm.test.v1" | "npm.typecheck.v1" | "workspace.file.v1";
  artifactPath?: string;
  verificationTarget?: RunnerVerificationBatchRequest["verificationTarget"];
}): RunnerVerificationBatchRequest {
  const definitionDigest = verifierDefinitionDigest(input.verifierKey);
  if (!definitionDigest) throw new Error(`E2E verifier registry에 ${input.verifierKey}가 없습니다.`);
  const criterion = input.verifierKey === "workspace.file.v1"
    ? {
      criterionId: input.criterionId,
      verifierKey: input.verifierKey,
      verifierDefinitionDigest: definitionDigest,
      artifactPath: input.artifactPath ?? "README.md"
    }
    : {
      criterionId: input.criterionId,
      verifierKey: input.verifierKey,
      verifierDefinitionDigest: definitionDigest
    };
  return {
    requestId: randomUUID(),
    criteriaContractDigest: sha256(`runner-compose-e2e:${input.criterionId}:${randomUUID()}`),
    verificationTarget: input.verificationTarget ?? {
      kind: "current_stage",
      workspace: { rootKey: "projects", relativePath: "default" }
    },
    criteria: [criterion]
  };
}

function startRunnerRequest(stack: E2eStack, request: RunnerVerificationBatchRequest, label: string): StartedCommand {
  return startRunnerHttp(stack, "/v1/jobs", "POST", request, label, runnerRequestTimeoutMs);
}

async function invokeRunnerRequest(
  stack: E2eStack,
  request: RunnerVerificationBatchRequest | undefined,
  label: string,
  timeoutMs = runnerRequestTimeoutMs
): Promise<RunnerHttpResponse> {
  const path = request ? "/v1/jobs" : "/v1/health";
  const method = request ? "POST" : "GET";
  return parseRunnerResponse(await startRunnerHttp(stack, path, method, request, label, timeoutMs).wait);
}

function startRunnerHttp(
  stack: E2eStack,
  path: "/v1/health" | "/v1/jobs",
  method: "GET" | "POST",
  payload: RunnerVerificationBatchRequest | undefined,
  label: string,
  timeoutMs: number
): StartedCommand {
  const program = [
    `const response = await fetch(${JSON.stringify(`http://127.0.0.1:3002${path}`)}, {`,
    `  method: ${JSON.stringify(method)},`,
    `  headers: { authorization: ${JSON.stringify(`Bearer ${stack.token}`)}, "content-type": "application/json" },`,
    // runner HTTP contract는 raw batch payload가 아니라 operation envelope를 요구한다.
    payload ? `  body: ${JSON.stringify(JSON.stringify({ version: 1, operation: "verification_batch", payload }))}` : "",
    "});",
    "const body = await response.text();",
    "process.stdout.write(JSON.stringify({ status: response.status, body }));"
  ].filter((line) => line !== "").join("\n");
  return startCompose(stack, ["exec", "-T", "runner", "/usr/local/bin/node", "--input-type=module", "-e", program], label, timeoutMs);
}

async function parseRunnerResponse(result: CommandResult): Promise<RunnerHttpResponse> {
  if (result.exitCode !== 0) throw new CommandFailure("runner HTTP command", result);
  const parsed = parseLastJsonLine(result.stdout, "runner HTTP response");
  const response = asRecord(parsed, "runner HTTP envelope");
  if (typeof response.status !== "number" || !Number.isInteger(response.status)) throw new Error("runner HTTP envelope status가 정수가 아닙니다.");
  if (typeof response.body !== "string") throw new Error("runner HTTP envelope body가 문자열이 아닙니다.");
  try {
    return { status: response.status, body: JSON.parse(response.body) };
  } catch {
    throw new Error("runner HTTP response body가 JSON이 아닙니다.");
  }
}

async function waitForSandbox(stack: E2eStack, completion: Promise<CommandResult>, inputVolumeName: string): Promise<DockerInspect> {
  const deadline = Date.now() + sandboxDiscoveryTimeoutMs;
  let completed: CommandResult | undefined;
  let completionFailure: string | undefined;
  void completion.then(
    (result) => { completed = result; },
    (error: unknown) => { completionFailure = error instanceof Error ? error.message : String(error); }
  );
  while (Date.now() < deadline) {
    const inspect = await findStackSandbox(stack, inputVolumeName);
    if (inspect) return inspect;
    if (completionFailure) throw new Error(`positive runner batch가 sandbox 관찰 전 실패했습니다: ${completionFailure}`);
    if (completed) {
      throw new Error(`positive runner batch가 sandbox 관찰 전 종료했습니다(exit=${completed.exitCode}): ${compactOutput(completed.stderr || completed.stdout)}`);
    }
    await delay(100);
  }
  throw new Error("positive runner batch 실행 중 isolated sandbox container를 발견하지 못했습니다.");
}

async function waitForNoSandbox(stack: E2eStack): Promise<void> {
  const deadline = Date.now() + sandboxDiscoveryTimeoutMs;
  while (Date.now() < deadline) {
    if (!await findStackSandbox(stack)) return;
    await delay(100);
  }
  throw new Error("runner batch 종료 뒤 isolated sandbox container가 남아 있습니다.");
}

async function assertJobImageWiring(stack: E2eStack): Promise<string> {
  const image = await runRequired("docker", ["image", "inspect", "--format", "{{json .}}", stack.jobImage], {
    cwd: projectRoot,
    env: stack.environment,
    label: "E2E job image inspect",
    timeoutMs: 20_000
  });
  const imageRecord = asRecord(parseLastJsonLine(image.stdout, "E2E job image inspect"), "E2E job image record");
  const imageId = imageRecord.Id;
  if (typeof imageId !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(imageId)) throw new Error("E2E job image ID가 SHA-256 Docker image ID가 아닙니다.");
  const tags = imageRecord.RepoTags;
  assert.ok(Array.isArray(tags) && tags.includes(stack.jobImage), "E2E job image tag가 resolved image에 연결되어야 합니다.");
  await assertImageRevisionLabel(stack, imageId, "runner-job-image");

  const anchor = await inspectComposeService(stack, "runner-job-image");
  assert.equal(anchor.Image, imageId, "runner-job-image anchor가 E2E job image ID를 사용해야 합니다.");

  const runner = await inspectComposeService(stack, "runner");
  if (typeof runner.Image !== "string") throw new Error("runner image ID를 읽지 못했습니다.");
  await assertImageRevisionLabel(stack, runner.Image, "runner");
  const stage = await inspectComposeService(stack, "runner-stage");
  if (typeof stage.Image !== "string") throw new Error("runner-stage image ID를 읽지 못했습니다.");
  await assertImageRevisionLabel(stack, stage.Image, "runner-stage");
  const runnerConfig = asRecord(runner.Config, "runner Config");
  const runnerEnvironment = runnerConfig.Env;
  assert.ok(Array.isArray(runnerEnvironment), "runner Config.Env가 배열이어야 합니다.");
  assert.ok(runnerEnvironment.includes(`R2STUDIO_RUNNER_JOB_IMAGE=${stack.jobImage}`), "runner가 E2E job image reference를 받아야 합니다.");
  assert.ok(runnerEnvironment.includes(`R2STUDIO_RUNNER_SUPERVISOR_ID=${stack.supervisorId}`), "runner가 E2E supervisor ID를 받아야 합니다.");
  assert.ok(runnerEnvironment.includes(`R2STUDIO_RUNNER_CANDIDATE_VOLUME=${stack.candidateVolumeName}`), "runner가 E2E candidate volume reference를 받아야 합니다.");
  assert.ok(runnerEnvironment.includes("R2STUDIO_RUNNER_CANDIDATE_ROOT=/runner-candidates"), "runner가 candidate root를 받아야 합니다.");
  assertRunnerCandidateMount(runner, stack.candidateVolumeName);
  return imageId;
}

async function assertImageRevisionLabel(stack: E2eStack, image: string, name: string): Promise<void> {
  const result = await runRequired("docker", ["image", "inspect", "--format", "{{ index .Config.Labels \"org.opencontainers.image.revision\" }}", image], {
    cwd: projectRoot,
    env: stack.environment,
    label: `${name} OCI revision label inspect`,
    timeoutMs: 20_000
  });
  assert.equal(result.stdout.trim(), stack.buildRevision, `${name} image는 E2E revision label을 가져야 합니다.`);
}

/** P0-4b.1은 image-owned fixture가 만든 sealed pin을 candidate-only verifier target으로 재사용한다. 외부 Codex/provider capability는 열지 않는다. */
async function assertCandidateWorkspacePrimitive(stack: E2eStack): Promise<CandidateGenerationPin> {
  const program = [
    'import { randomUUID } from "node:crypto";',
    'import { readFile, writeFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    'import { CandidateWorkspaceManager } from "./src/runner/candidate-workspace.ts";',
    'import { resolveCurrentStageGeneration } from "./src/runner/stage-generation.ts";',
    'import { candidateGenerationPinFromManifest } from "./src/shared/candidate-generation.ts";',
    'import { fingerprintVerifierWorkspace } from "./src/shared/verifier-workspace.ts";',
    'const stageRoot = "/runner-workspaces";',
    'const workspace = { rootKey: "projects", relativePath: "default" };',
    'const stage = await resolveCurrentStageGeneration(stageRoot);',
    'const stageWorkspace = join(stageRoot, "generations", stage.generation.generationId, "projects", "default");',
    'const beforeFingerprint = await fingerprintVerifierWorkspace(stageWorkspace);',
    'const pointerBefore = await readFile(join(stageRoot, "current.v1.json"), "utf8");',
    'const manager = new CandidateWorkspaceManager({ stageRoot, candidateRoot: "/runner-candidates" });',
    'const executionId = randomUUID();',
    'const binding = { issueId: randomUUID(), heartbeatRunId: randomUUID(), executionContractRevision: 1, executionContractDigest: "a".repeat(64) };',
    'const result = await manager.create({ executionId, binding, inputGeneration: { ...stage.generation, workspace, workspaceFingerprint: beforeFingerprint }, workspace, scope: { includePaths: ["src"], excludePaths: [] } }, { write: async (candidateWorkspace) => writeFile(join(candidateWorkspace, "src", "candidate-e2e.ts"), "export const candidateE2e = true;\\n", "utf8") });',
    'if (JSON.stringify(result.manifest.binding) !== JSON.stringify(binding)) throw new Error("candidate manifest producer binding mismatch");',
    'await manager.resolvePinned(candidateGenerationPinFromManifest(result.manifest));',
    'const afterFingerprint = await fingerprintVerifierWorkspace(stageWorkspace);',
    'const pointerAfter = await readFile(join(stageRoot, "current.v1.json"), "utf8");',
    'process.stdout.write(JSON.stringify({ beforeFingerprint, afterFingerprint, pointerBefore, pointerAfter, manifest: result.manifest, pin: candidateGenerationPinFromManifest(result.manifest) }));'
  ].join("\n");
  const result = await runCompose(stack, [
    "exec",
    "-T",
    "runner",
    "/usr/local/bin/node",
    "--import",
    "/app/node_modules/tsx/dist/loader.mjs",
    "--input-type=module",
    "-e",
    program
  ], "runner-owned candidate workspace fixture", 90_000);
  const value = asRecord(parseLastJsonLine(result.stdout, "candidate workspace fixture response"), "candidate workspace fixture response");
  assert.equal(value.beforeFingerprint, value.afterFingerprint, "candidate writer가 immutable stage bytes를 바꾸면 안 됩니다.");
  assert.equal(value.pointerBefore, value.pointerAfter, "candidate writer가 current pointer를 바꾸면 안 됩니다.");
  const manifest = asRecord(value.manifest, "candidate generation manifest");
  assert.equal(typeof manifest.executionId, "string");
  const binding = asRecord(manifest.binding, "candidate execution binding");
  assert.equal(typeof binding.issueId, "string");
  assert.equal(typeof binding.heartbeatRunId, "string");
  assert.equal(binding.executionContractRevision, 1);
  assert.equal(typeof binding.executionContractDigest, "string");
  const changes = manifest.changes;
  assert.ok(Array.isArray(changes) && changes.length === 1, "candidate manifest에는 fixture 변경 하나가 있어야 합니다.");
  const change = asRecord(changes[0], "candidate change");
  assert.equal(change.kind, "added");
  assert.equal(change.path, "src/candidate-e2e.ts");
  assert.equal(typeof manifest.workspaceFingerprint, "string");
  assert.equal(typeof manifest.changeManifestSha256, "string");
  const pin = candidateGenerationPinSchema.parse(value.pin);
  assert.equal(pin.executionId, manifest.executionId, "candidate verifier target은 sealed candidate execution ID를 유지해야 합니다.");
  assert.equal(pin.workspaceFingerprint, manifest.workspaceFingerprint, "candidate verifier target은 sealed workspace fingerprint를 유지해야 합니다.");
  return pin;
}

function assertRunnerCandidateMount(runner: DockerInspect, candidateVolumeName: string): void {
  const mounts = runner.Mounts;
  assert.ok(Array.isArray(mounts), "runner Mounts가 배열이어야 합니다.");
  const candidateMount = mounts.map((value) => asOptionalRecord(value) as DockerMount | undefined).find((mount) => mount?.Destination === "/runner-candidates");
  assert.ok(candidateMount, "runner에 candidate volume mount가 없습니다.");
  assert.equal(candidateMount.Type, "volume");
  assert.equal(candidateMount.Name, candidateVolumeName);
  assert.equal(candidateMount.RW, true, "candidate volume은 runner-owned publish를 위해 writable이어야 합니다.");
  const stageMount = mounts.map((value) => asOptionalRecord(value) as DockerMount | undefined).find((mount) => mount?.Destination === "/runner-workspaces");
  assert.ok(stageMount, "runner에 immutable stage mount가 없습니다.");
  assert.equal(stageMount.RW, false, "runner stage mount는 candidate writer에게 writable하면 안 됩니다.");
}

async function inspectComposeService(stack: E2eStack, service: "runner" | "runner-job-image" | "runner-stage"): Promise<DockerInspect> {
  const serviceIds = await runCompose(stack, ["ps", "-q", "--all", service], `${service} container ID 조회`, 20_000);
  const ids = serviceIds.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  assert.equal(ids.length, 1, `${service} container가 정확히 하나여야 합니다.`);
  const inspected = await runRequired("docker", ["inspect", "--format", "{{json .}}", ids[0] as string], {
    cwd: projectRoot,
    env: stack.environment,
    label: `${service} container inspect`,
    timeoutMs: 20_000
  });
  return asRecord(parseLastJsonLine(inspected.stdout, `${service} Docker inspect`), `${service} Docker inspect record`) as DockerInspect;
}

async function findStackSandbox(stack: E2eStack, inputVolumeName?: string): Promise<DockerInspect | undefined> {
  const listed = await runRequired("docker", [
    "ps",
    "-aq",
    "--filter",
    "label=com.r2studio.sandbox=verifier-v1",
    "--filter",
    "label=com.r2studio.supervisor-scope-version=v3",
    "--filter",
    `label=com.r2studio.supervisor-scope=${dockerSandboxScope(stack.stageVolumeName, stack.candidateVolumeName, stack.supervisorId)}`
  ], {
    cwd: projectRoot,
    env: stack.environment,
    label: "sandbox container list",
    timeoutMs: 20_000
  });
  const ids = listed.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  for (const id of ids) {
    const inspected = await runRequired("docker", ["inspect", "--format", "{{json .}}", id], {
      cwd: projectRoot,
      env: stack.environment,
      label: "sandbox container inspect",
      timeoutMs: 20_000
    });
    const value = parseLastJsonLine(inspected.stdout, "sandbox Docker inspect");
    const record = asRecord(value, "sandbox Docker inspect record") as DockerInspect;
    if (isStackSandbox(record, stack, inputVolumeName)) return record;
  }
  return undefined;
}

function isStackSandbox(inspect: DockerInspect, stack: E2eStack, inputVolumeName: string | undefined): boolean {
  if (!Array.isArray(inspect.Mounts)) return false;
  return inspect.Mounts.some((value) => {
    const mount = asOptionalRecord(value) as DockerMount | undefined;
    return mount?.Type === "volume"
      && mount.Destination === "/input"
      && (inputVolumeName
        ? mount.Name === inputVolumeName
        : mount.Name === stack.stageVolumeName || mount.Name === stack.candidateVolumeName);
  });
}

function assertSandboxInvariants(
  inspect: DockerInspect,
  stack: E2eStack,
  inputVolumeName: string,
  expectedWorkspaceSubpath: string | undefined,
  expectedJobImageId: string
): void {
  const config = asRecord(inspect.Config, "sandbox Config");
  const hostConfig = asRecord(inspect.HostConfig, "sandbox HostConfig");
  assert.equal(config.User, "10002:10002");
  assert.deepEqual(config.Entrypoint, []);
  assert.equal(hostConfig.NetworkMode, "none");
  assert.equal(hostConfig.ReadonlyRootfs, true);
  assert.deepEqual(hostConfig.CapDrop, ["ALL"]);
  assert.equal(hostConfig.PidsLimit, 256);
  assert.equal(hostConfig.Memory, 1024 * 1024 * 1024);
  assert.equal(hostConfig.MemorySwap, 1024 * 1024 * 1024);
  assert.equal(hostConfig.NanoCpus, 500_000_000);
  const labels = asRecord(config.Labels, "sandbox labels");
  assert.equal(labels["com.r2studio.sandbox"], "verifier-v1");
  assert.equal(labels["com.r2studio.supervisor-scope-version"], "v3");
  assert.equal(labels["com.r2studio.supervisor-scope"], dockerSandboxScope(stack.stageVolumeName, stack.candidateVolumeName, stack.supervisorId));
  assert.equal(inspect.Image, expectedJobImageId, "sandbox가 E2E job image ID를 사용해야 합니다.");
  assert.equal(config.Image, expectedJobImageId, "sandbox Config.Image가 E2E job image ID를 보존해야 합니다.");

  const configuredMounts = hostConfig.Mounts;
  assert.ok(Array.isArray(configuredMounts), "sandbox HostConfig.Mounts가 배열이어야 합니다.");
  assert.equal(configuredMounts.length, 1, "sandbox에는 선택된 verifier input volume mount 하나만 있어야 합니다.");
  const configuredMount = asRecord(configuredMounts[0], "sandbox HostConfig mount");
  assert.equal(configuredMount.Type, "volume");
  assert.equal(configuredMount.Source, inputVolumeName);
  assert.equal(configuredMount.Target, "/input");
  assert.equal(configuredMount.ReadOnly, true);
  const volumeOptions = asRecord(configuredMount.VolumeOptions, "sandbox VolumeOptions");
  assert.equal(volumeOptions.NoCopy, true);
  assert.equal(typeof volumeOptions.Subpath, "string");
  if (expectedWorkspaceSubpath) {
    assert.equal(volumeOptions.Subpath, expectedWorkspaceSubpath, "sandbox는 candidate workspace의 exact volume subpath만 mount해야 합니다.");
  } else {
    assert.ok((volumeOptions.Subpath as string).startsWith("generations/"), "current-stage verifier는 stage generation subpath만 mount해야 합니다.");
  }

  const mounts = inspect.Mounts;
  assert.ok(Array.isArray(mounts), "sandbox Mounts가 배열이어야 합니다.");
  const inputMount = mounts.map((value) => asOptionalRecord(value) as DockerMount | undefined).find((mount) => mount?.Destination === "/input");
  assert.ok(inputMount, "sandbox의 /input mount가 없습니다.");
  assert.equal(inputMount.Type, "volume");
  assert.equal(inputMount.Name, inputVolumeName);
  assert.equal(inputMount.RW, false);
  assert.equal(mounts.some((value) => {
    const mount = asOptionalRecord(value) as DockerMount | undefined;
    return mount?.Type === "bind" || mount?.Source === "/var/run/docker.sock";
  }), false, "sandbox에 host bind 또는 Docker socket mount가 있으면 안 됩니다.");

  assert.ok(Array.isArray(config.Env), "sandbox Config.Env가 배열이어야 합니다.");
  const environmentNames = new Set(config.Env.map((value) => typeof value === "string" ? value.split("=", 1)[0] : ""));
  for (const forbidden of ["R2STUDIO_RUNNER_TOKEN", "R2STUDIO_BOOTSTRAP_TOKEN", "DATABASE_URL", "OPENAI_API_KEY", "LLM_RUNTIME_TOKEN", "DOCKER_HOST"]) {
    assert.equal(environmentNames.has(forbidden), false, `sandbox Env에 ${forbidden}이 있으면 안 됩니다.`);
  }
}

async function captureFailureArtifacts(stack: E2eStack, error: unknown): Promise<void> {
  await writeArtifact(stack, "failure.txt", `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  const logs = await runComposeOptional(stack, ["logs", "--no-color", "--timestamps"], "failure Compose logs", 30_000);
  await writeArtifact(stack, "compose.log", `${logs.stdout}${logs.stderr}`);
}

async function cleanupStack(stack: E2eStack, preservePrimaryFailure: boolean): Promise<void> {
  let resourcesRemoved = false;
  try {
    await removeOrphanSentinels(stack);
    await runCompose(stack, ["down", "--volumes", "--remove-orphans", "--rmi", "local"], "isolated runner Compose cleanup", cleanupTimeoutMs);
    await assertStackResourcesRemoved(stack);
    resourcesRemoved = true;
  } catch (error: unknown) {
    await writeArtifact(stack, "cleanup.log", `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    if (!preservePrimaryFailure) throw error;
  } finally {
    await rm(stack.candidateRoot, { recursive: true, force: true });
    // 성공 실행은 로컬 작업공간을 오염시키지 않고, 실패 diagnostics만 CI와 개발자에게 남긴다.
    if (!preservePrimaryFailure && resourcesRemoved) await rm(stack.artifactDirectory, { recursive: true, force: true });
  }
}

async function removeOrphanSentinels(stack: E2eStack): Promise<void> {
  for (const name of [stack.ownedSandboxName, stack.foreignSandboxName, stack.legacySandboxName]) {
    if (!name) continue;
    const inspection = await startCommand("docker", ["inspect", name], {
      cwd: projectRoot,
      env: stack.environment,
      label: "orphan sentinel cleanup inspect",
      timeoutMs: 20_000
    }).wait;
    if (inspection.exitCode !== 0) continue;
    await runRequired("docker", ["rm", "--force", name], {
      cwd: projectRoot,
      env: stack.environment,
      label: "orphan sentinel cleanup",
      timeoutMs: 20_000
    });
  }
}

async function assertStackResourcesRemoved(stack: E2eStack): Promise<void> {
  const scope = dockerSandboxScope(stack.stageVolumeName, stack.candidateVolumeName, stack.supervisorId);
  const containers = await runRequired("docker", ["ps", "-aq", "--filter", `label=com.r2studio.supervisor-scope=${scope}`], {
    cwd: projectRoot,
    env: stack.environment,
    label: "isolated sandbox cleanup 확인",
    timeoutMs: 20_000
  });
  assert.equal(containers.stdout.trim(), "", "E2E sandbox container가 cleanup 뒤 남아 있습니다.");

  const volume = await startCommand("docker", ["volume", "inspect", stack.stageVolumeName], {
    cwd: projectRoot,
    env: stack.environment,
    label: "isolated stage volume cleanup 확인",
    timeoutMs: 20_000
  }).wait;
  assert.notEqual(volume.exitCode, 0, "E2E stage volume이 cleanup 뒤 남아 있습니다.");

  const candidateVolume = await startCommand("docker", ["volume", "inspect", stack.candidateVolumeName], {
    cwd: projectRoot,
    env: stack.environment,
    label: "isolated candidate volume cleanup 확인",
    timeoutMs: 20_000
  }).wait;
  assert.notEqual(candidateVolume.exitCode, 0, "E2E candidate volume이 cleanup 뒤 남아 있습니다.");

  const image = await startCommand("docker", ["image", "inspect", stack.jobImage], {
    cwd: projectRoot,
    env: stack.environment,
    label: "isolated job image cleanup 확인",
    timeoutMs: 20_000
  }).wait;
  if (image.exitCode === 0) {
    await runRequired("docker", ["image", "rm", stack.jobImage], {
      cwd: projectRoot,
      env: stack.environment,
      label: "isolated job image cleanup",
      timeoutMs: 30_000
    });
  }
  const afterImageRemoval = await startCommand("docker", ["image", "inspect", stack.jobImage], {
    cwd: projectRoot,
    env: stack.environment,
    label: "isolated job image removal 확인",
    timeoutMs: 20_000
  }).wait;
  assert.notEqual(afterImageRemoval.exitCode, 0, "E2E job image tag가 cleanup 뒤 남아 있습니다.");
}

function startCompose(stack: E2eStack, args: readonly string[], label: string, timeoutMs: number): StartedCommand {
  return startCommand("docker", composeArguments(stack, args), {
    cwd: projectRoot,
    env: stack.environment,
    label,
    timeoutMs
  });
}

async function runCompose(stack: E2eStack, args: readonly string[], label: string, timeoutMs: number): Promise<CommandResult> {
  const result = await startCompose(stack, args, label, timeoutMs).wait;
  if (result.exitCode !== 0) throw new CommandFailure(label, result);
  return result;
}

async function runComposeOptional(stack: E2eStack, args: readonly string[], label: string, timeoutMs: number): Promise<CommandResult> {
  return startCompose(stack, args, label, timeoutMs).wait;
}

function composeArguments(stack: E2eStack, args: readonly string[]): string[] {
  return ["compose", "--project-name", stack.projectName, "--env-file", stack.emptyEnvFile, "--profile", "runner", "-f", join(projectRoot, "docker-compose.yml"), ...args];
}

async function runRequired(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  const result = await startCommand(command, args, options).wait;
  if (result.exitCode !== 0) throw new CommandFailure(options.label, result);
  return result;
}

function startCommand(command: string, args: readonly string[], options: CommandOptions): StartedCommand {
  const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
  return { wait: collectCommand(child, options) };
}

function collectCommand(child: ChildProcess, options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolveResult, rejectResult) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      resolveResult(result);
    };
    const reject = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      rejectResult(error);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    }, options.timeoutMs);
    timeout.unref();
    child.stdout?.on("data", (chunk: Buffer | string) => { stdout = appendBounded(stdout, String(chunk)); });
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr = appendBounded(stderr, String(chunk)); });
    child.once("error", (error) => reject(new Error(`${options.label}을 시작할 수 없습니다: ${error.message}`)));
    child.once("close", (code) => finish({
      exitCode: timedOut ? 124 : code ?? 1,
      stdout,
      stderr: timedOut ? appendBounded(stderr, `\n${options.label} timeout\n`) : stderr
    }));
  });
}

function composeBaseEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (
      key.startsWith("R2STUDIO_")
      || key.startsWith("COMPOSE_")
      || key === "DATABASE_URL"
      || key === "LLM_RUNTIME_URL"
      || key === "LLM_RUNTIME_TOKEN"
      || key === "OPENAI_API_KEY"
    ) delete environment[key];
  }
  return environment;
}

function composeEnvironment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...composeBaseEnvironment(), ...overrides };
}

async function writeArtifact(stack: E2eStack, name: string, content: string): Promise<void> {
  const destination = join(stack.artifactDirectory, name);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, content, { encoding: "utf8", mode: 0o600 });
}

function parseLastJsonLine(output: string, label: string): unknown {
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (const line of lines.reverse()) {
    try {
      return JSON.parse(line);
    } catch {
      // Compose가 diagnostic을 stdout으로 쓰는 환경에서도 마지막 JSON response만 소비한다.
    }
  }
  throw new Error(`${label}에서 JSON 출력을 찾을 수 없습니다.`);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}가 object가 아닙니다.`);
  return value as Record<string, unknown>;
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function appendBounded(current: string, next: string): string {
  const combined = current + next;
  if (Buffer.byteLength(combined, "utf8") <= commandOutputLimit) return combined;
  return combined.slice(Math.max(0, combined.length - commandOutputLimit));
}

function compactOutput(value: string): string {
  const compacted = value.replace(/\s+/gu, " ").trim();
  return compacted.length <= 1_000 ? compacted : `${compacted.slice(0, 1_000)}…`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
