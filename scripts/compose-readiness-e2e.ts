import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifactsRoot = resolve(process.env.R2STUDIO_E2E_ARTIFACT_DIR ?? join(projectRoot, ".r2studio", "compose-readiness-e2e"));
const commandOutputLimit = 256 * 1024;
const composeStartupTimeoutMs = 8 * 60_000;
const cleanupTimeoutMs = 90_000;
const readinessTimeoutMs = 120_000;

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

interface ComposeStack {
  artifactDirectory: string;
  apiPort?: number;
  bootstrapToken: string;
  buildRevision: string;
  emptyEnvFile: string;
  environment: NodeJS.ProcessEnv;
  projectName: string;
  temporaryRoot: string;
  webPort?: number;
}

class CommandFailure extends Error {
  public constructor(public readonly label: string, public readonly result: CommandResult) {
    super(`${label} 실패(exit=${result.exitCode}): ${compactOutput(result.stderr || result.stdout)}`);
  }
}

async function main(): Promise<void> {
  await assertDockerAvailable();
  const stack = await createStack();
  let failed = false;
  try {
    await startStack(stack);
    await assertApiReadiness(stack);
    await assertAuthenticatedApi(stack);
    await assertWebProxy(stack);
    await assertImageRevisionLabels(stack);
    await assertWorkerReadiness(stack);
    console.info("P0-Ops-1 actual Compose readiness E2E: PASS");
  } catch (error: unknown) {
    failed = true;
    await captureFailureArtifacts(stack, error);
    throw error;
  } finally {
    await cleanupStack(stack, failed);
  }
}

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

async function createStack(): Promise<ComposeStack> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "r2studio-compose-readiness-"));
  const emptyEnvFile = join(temporaryRoot, "compose.env");
  await writeFile(emptyEnvFile, "# E2E는 호출자의 .env와 credential을 사용하지 않는다.\n", { encoding: "utf8", mode: 0o600 });

  const nonce = randomBytes(8).toString("hex");
  const buildRevision = `compose-e2e-${nonce}`;
  const bootstrapToken = randomBytes(32).toString("hex");
  const artifactDirectory = join(artifactsRoot, nonce);
  await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });

  return {
    artifactDirectory,
    bootstrapToken,
    buildRevision,
    emptyEnvFile,
    environment: composeEnvironment({
      // Docker가 host port를 원자적으로 할당하게 해 listen(0) 후 close하는 TOCTOU를 피한다.
      R2STUDIO_API_PORT: "",
      R2STUDIO_AUTH_MODE: "bootstrap",
      R2STUDIO_BOOTSTRAP_TOKEN: bootstrapToken,
      R2STUDIO_BUILD_REVISION: buildRevision,
      R2STUDIO_EXPECTED_BUILD_REVISION: buildRevision,
      R2STUDIO_POSTGRES_PORT: "",
      R2STUDIO_WEB_PORT: ""
    }),
    projectName: `r2ready${nonce}`,
    temporaryRoot
  };
}

async function startStack(stack: ComposeStack): Promise<void> {
  await runCompose(stack, ["up", "-d", "--build", "--force-recreate", "postgres", "api", "worker", "web"], "isolated Compose readiness stack startup", composeStartupTimeoutMs);
  stack.apiPort = await resolvePublishedPort(stack, "api", 3001);
  stack.webPort = await resolvePublishedPort(stack, "web", 5173);
}

async function assertApiReadiness(stack: ComposeStack): Promise<void> {
  const apiPort = requirePublishedPort(stack.apiPort, "API");
  const readyUrl = `http://127.0.0.1:${apiPort}/api/ready`;
  const readiness = await waitForJson(readyUrl, readinessTimeoutMs, (response) => response.status === 200);
  assert.equal(readiness.ready, true, "/api/ready는 ready=true이어야 합니다.");
  assert.equal(readiness.authMode, "bootstrap");
  assert.equal(readiness.buildRevision, stack.buildRevision);
  assert.equal(readiness.expectedBuildRevision, stack.buildRevision);
  assert.equal(readiness.authUsable, true);
  assert.deepEqual(readiness.reasons, []);
  const migration = asRecord(readiness.migration, "api readiness migration");
  assert.deepEqual(migration.missing, []);
  assert.deepEqual(migration.unexpected, []);

  const health = await fetch(`http://127.0.0.1:${apiPort}/api/health`);
  assert.equal(health.status, 200, "/api/health liveness는 공개 200을 유지해야 합니다.");
  await writeArtifact(stack, "api-ready.json", JSON.stringify(readiness, null, 2));
}

async function assertAuthenticatedApi(stack: ComposeStack): Promise<void> {
  const apiBase = `http://127.0.0.1:${requirePublishedPort(stack.apiPort, "API")}`;
  const unauthenticated = await fetch(`${apiBase}/api/goals`);
  assert.equal(unauthenticated.status, 401, "보호 API는 readiness와 별개로 Bearer 인증을 요구해야 합니다.");

  const session = await fetch(`${apiBase}/api/session`, { headers: { authorization: `Bearer ${stack.bootstrapToken}` } });
  assert.equal(session.status, 200, "bootstrap token은 인증된 API session을 열어야 합니다.");
  const sessionBody = asRecord(await session.json(), "authenticated session response");
  assert.equal(sessionBody.role, "owner");
}

async function assertWebProxy(stack: ComposeStack): Promise<void> {
  const webPort = requirePublishedPort(stack.webPort, "Web");
  const body = await waitForJson(`http://127.0.0.1:${webPort}/api/ready`, 60_000, (response) => response.status === 200);
  assert.equal(body.ready, true);
  assert.equal(body.buildRevision, stack.buildRevision);
}

async function assertImageRevisionLabels(stack: ComposeStack): Promise<void> {
  for (const service of ["api", "worker", "web"] as const) {
    const image = (await runCompose(stack, ["images", "-q", service], `${service} image ID query`, 20_000)).stdout.trim();
    if (!image) throw new Error(`${service} image ID를 찾지 못했습니다.`);
    const label = (await runRequired("docker", ["image", "inspect", "--format", "{{ index .Config.Labels \"org.opencontainers.image.revision\" }}", image], {
      cwd: projectRoot,
      env: stack.environment,
      label: `${service} OCI revision label query`,
      timeoutMs: 20_000
    })).stdout.trim();
    assert.equal(label, stack.buildRevision, `${service} image OCI revision label이 readiness revision과 같아야 합니다.`);
  }
}

async function assertWorkerReadiness(stack: ComposeStack): Promise<void> {
  const workerId = (await runCompose(stack, ["ps", "-q", "worker"], "worker container ID query", 20_000)).stdout.trim();
  if (!workerId) throw new Error("worker container를 찾지 못했습니다.");
  const deadline = Date.now() + readinessTimeoutMs;
  let health = "";
  while (Date.now() < deadline) {
    health = (await runRequired("docker", ["inspect", "--format", "{{.State.Health.Status}}", workerId], {
      cwd: projectRoot,
      env: stack.environment,
      label: "worker healthcheck state query",
      timeoutMs: 20_000
    })).stdout.trim();
    if (health === "healthy") break;
    await delay(1_000);
  }
  assert.equal(health, "healthy", "worker는 scheduler의 성공 tick 뒤 Compose healthcheck가 healthy여야 합니다.");
  const probe = await runCompose(stack, [
    "exec", "-T", "worker", "node", "--input-type=module", "-e",
    'const response = await fetch("http://127.0.0.1:3003/ready"); process.stdout.write(JSON.stringify({ status: response.status, body: await response.json() }));'
  ], "worker readiness endpoint query", 20_000);
  const response = asRecord(JSON.parse(probe.stdout), "worker readiness endpoint response");
  assert.equal(response.status, 200);
  const body = asRecord(response.body, "worker readiness endpoint body");
  assert.equal(body.live, true);
  assert.equal(body.ready, true);
  assert.equal(body.schedulerStarted, true);
  await writeArtifact(stack, "worker-ready.json", JSON.stringify(body, null, 2));
}

async function cleanupStack(stack: ComposeStack, failed: boolean): Promise<void> {
  const result = await runComposeOptional(stack, ["down", "--volumes", "--remove-orphans", "--rmi", "local"], "isolated Compose readiness stack cleanup", cleanupTimeoutMs);
  let cleanupFailure: Error | undefined;
  if (result.exitCode !== 0) {
    cleanupFailure = new CommandFailure("isolated Compose readiness stack cleanup", result);
    await recordCleanupFailure(stack, "compose", cleanupFailure);
  }
  try {
    await rm(stack.temporaryRoot, { recursive: true, force: true });
  } catch (error: unknown) {
    const temporaryRootFailure = error instanceof Error ? error : new Error(String(error));
    cleanupFailure ??= temporaryRootFailure;
    await recordCleanupFailure(stack, "temporary-root", temporaryRootFailure);
  }
  if (!cleanupFailure) return;
  if (failed) {
    console.error(`P0-Ops-1 cleanup failed after a primary failure: ${cleanupFailure.message}`);
    return;
  }
  throw cleanupFailure;
}

async function captureFailureArtifacts(stack: ComposeStack, error: unknown): Promise<void> {
  await writeArtifact(stack, "failure.txt", error instanceof Error ? error.stack ?? error.message : String(error));
  const logs = await runComposeOptional(stack, ["logs", "--no-color"], "isolated Compose readiness stack logs", 60_000);
  await writeArtifact(stack, "compose.log", `${logs.stdout}\n${logs.stderr}`);
}

async function waitForJson(url: string, timeoutMs: number, predicate: (response: Response) => boolean): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "response 없음";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      const text = await response.text();
      if (predicate(response)) return asRecord(JSON.parse(text), `${url} response`);
      lastError = `HTTP ${response.status}: ${text.slice(0, 500)}`;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(1_000);
  }
  throw new Error(`${url} readiness timeout: ${lastError}`);
}

async function runCompose(stack: ComposeStack, args: readonly string[], label: string, timeoutMs: number): Promise<CommandResult> {
  const result = await runCommand("docker", composeArguments(stack, args), {
    cwd: projectRoot,
    env: stack.environment,
    label,
    timeoutMs
  });
  if (result.exitCode !== 0) throw new CommandFailure(label, result);
  return result;
}

async function resolvePublishedPort(stack: ComposeStack, service: "api" | "web", containerPort: number): Promise<number> {
  const output = await runCompose(stack, ["port", service, String(containerPort)], `${service} published host port query`, 20_000);
  const address = output.stdout.trim().split(/\r?\n/u)[0]?.trim();
  const matched = address?.match(/:(\d+)$/u);
  if (!matched) throw new Error(`${service} published host port 형식을 해석할 수 없습니다: ${address || "empty"}`);
  const port = Number(matched[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error(`${service} published host port가 유효하지 않습니다: ${matched[1]}`);
  return port;
}

function requirePublishedPort(port: number | undefined, service: string): number {
  if (port === undefined) throw new Error(`${service} published host port를 아직 확인하지 못했습니다.`);
  return port;
}

async function runComposeOptional(stack: ComposeStack, args: readonly string[], label: string, timeoutMs: number): Promise<CommandResult> {
  return await runCommand("docker", composeArguments(stack, args), {
    cwd: projectRoot,
    env: stack.environment,
    label,
    timeoutMs
  });
}

function composeArguments(stack: ComposeStack, args: readonly string[]): string[] {
  return ["compose", "--project-name", stack.projectName, "--env-file", stack.emptyEnvFile, "-f", join(projectRoot, "docker-compose.yml"), ...args];
}

async function runRequired(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  const result = await runCommand(command, args, options);
  if (result.exitCode !== 0) throw new CommandFailure(options.label, result);
  return result;
}

async function runCommand(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
  return await new Promise<CommandResult>((resolveResult, rejectResult) => {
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

async function writeArtifact(stack: ComposeStack, name: string, content: string): Promise<void> {
  await writeFile(join(stack.artifactDirectory, name), content, { encoding: "utf8", mode: 0o600 });
}

async function recordCleanupFailure(stack: ComposeStack, source: string, error: Error): Promise<void> {
  try {
    await writeArtifact(stack, `cleanup-${source}-failure.txt`, error.stack ?? error.message);
  } catch (artifactError: unknown) {
    const detail = artifactError instanceof Error ? artifactError.message : String(artifactError);
    console.error(`P0-Ops-1 cleanup failure artifact를 기록하지 못했습니다: ${detail}`);
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}가 object가 아닙니다.`);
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

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
