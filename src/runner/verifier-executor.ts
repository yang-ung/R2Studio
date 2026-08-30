import { createHash } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  parseRunnerCommandVerifierResult,
  type RunnerCommandVerifierRequest,
  type RunnerCommandVerifierResult
} from "../shared/runner-contract.js";
import { MAX_COMMAND_VERIFIER_TIMEOUT_MS, getVerifierDefinition, verifierDefinitionDigest, type CommandVerifierDefinition } from "../shared/verifier-registry.js";
import { redactText } from "../shared/redaction.js";
import { fingerprintVerifierWorkspace, sha256VerifierFile, shouldExcludeVerifierWorkspacePath } from "../shared/verifier-workspace.js";
import { resolveWorkspaceReference, type WorkspaceRoots } from "../worker/workspace-policy.js";
import { RunnerRequestError } from "./contracts.js";
import type { RunnerGeneration } from "../shared/runner-generation.js";

const OUTPUT_EXCERPT_BYTES = 4_096;
const TERMINATION_GRACE_MS = 250;
const CLOSE_GRACE_MS = 1_000;

export interface CommandVerifierExecutor {
  execute(input: RunnerCommandVerifierRequest, executionOptions?: CommandVerifierExecutionOptions): Promise<RunnerCommandVerifierResult>;
}

/**
 * verification batch가 시작한 시점의 Docker image ID를 한 번만 해석한다. image tag를
 * criterion마다 다시 해석하면 같은 batch의 evidence가 서로 다른 runtime을 가리킬 수 있다.
 */
export interface VerifierImageDigestResolver {
  resolveVerifierImageDigest(): Promise<string>;
}

export interface CommandVerifierExecutionOptions {
  workspaceRoots?: WorkspaceRoots;
  /** runner target resolver가 만든 canonical workspace와 Docker exact volume mount다. */
  resolvedWorkspace?: ResolvedVerifierWorkspace;
  /** batch가 해석한 Docker image ID의 SHA-256 hex다. command executor는 이를 다시 tag로 해석하지 않는다. */
  verifierImageDigest?: string;
  // legacy direct executor 호환 경로다. verification_batch는 resolvedWorkspace만 사용한다.
  stageRoot?: string;
  stageGeneration?: RunnerGeneration;
}

export interface ResolvedVerifierWorkspace {
  path: string;
  inputVolumeName: string;
  inputVolumeSubpath: string;
}

export interface FixedCommandVerifierExecutorOptions {
  workspaceRoots: WorkspaceRoots;
  jobRoot: string;
  maxConcurrentJobs: number;
  maxTimeoutMs: number;
  dependencyLockDigest?: string;
  nodeExecutable?: string;
  verifierHarnessPath?: string;
}

/**
 * 입력 command/argv를 받지 않고 image-owned verifier harness만 source mount와 분리된
 * 임시 사본에서 실행한다. workspace npm lifecycle script를 호출하지 않아 source가
 * verifier entrypoint를 바꾸지 못하지만, 이 class 자체는 physical sandbox가 아니다.
 */
export class FixedCommandVerifierExecutor implements CommandVerifierExecutor {
  private activeJobs = 0;
  private readonly nodeExecutable: string;
  private readonly verifierHarnessPath: string;

  public constructor(private readonly options: FixedCommandVerifierExecutorOptions) {
    if (!Number.isInteger(options.maxConcurrentJobs) || options.maxConcurrentJobs < 1) throw new Error("runner maxConcurrentJobs는 1 이상의 정수여야 합니다.");
    if (!Number.isInteger(options.maxTimeoutMs) || options.maxTimeoutMs < MAX_COMMAND_VERIFIER_TIMEOUT_MS) throw new Error(`runner maxTimeoutMs는 지원 registry timeout(${MAX_COMMAND_VERIFIER_TIMEOUT_MS}ms) 이상이어야 합니다.`);
    if (!isAbsolute(options.jobRoot)) throw new Error("runner job root는 절대 경로여야 합니다.");
    if (options.dependencyLockDigest && !/^[a-f0-9]{64}$/u.test(options.dependencyLockDigest)) throw new Error("runner dependency lock digest는 SHA-256 hex여야 합니다.");
    if (options.nodeExecutable && !isAbsolute(options.nodeExecutable)) throw new Error("runner node executable은 절대 경로여야 합니다.");
    if (options.verifierHarnessPath && !isAbsolute(options.verifierHarnessPath)) throw new Error("runner verifier harness path는 절대 경로여야 합니다.");
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
    this.verifierHarnessPath = options.verifierHarnessPath ?? fileURLToPath(new URL("./verifier-harness.ts", import.meta.url));
  }

  public async execute(input: RunnerCommandVerifierRequest, executionOptions: CommandVerifierExecutionOptions = {}): Promise<RunnerCommandVerifierResult> {
    const definition = fixedDefinitionFor(input);
    if (this.activeJobs >= this.options.maxConcurrentJobs) throw new RunnerRequestError(429, "runner가 허용된 동시 job 수에 도달했습니다.");
    this.activeJobs += 1;
    let jobDirectory: string | undefined;
    try {
      const workspace = executionOptions.resolvedWorkspace
        ? await resolveTrustedVerifierWorkspace(executionOptions.resolvedWorkspace)
        : await resolveWorkspaceReference(input.workspace, executionOptions.workspaceRoots ?? this.options.workspaceRoots).catch(() => {
          throw new RunnerRequestError(422, "runner workspace reference가 허용 root의 실제 디렉터리를 가리키지 않습니다.");
        });
      const stagedWorkspaceFingerprint = await fingerprintVerifierWorkspace(workspace.path).catch(() => {
        throw new RunnerRequestError(422, "runner workspace fingerprint를 계산할 수 없습니다.");
      });
      if (stagedWorkspaceFingerprint !== input.workspaceFingerprint) {
        throw new RunnerRequestError(422, "runner staging workspace가 Worker가 확인한 source revision과 일치하지 않습니다.");
      }
      await assertDependencyLockDigest(workspace.path, this.options.dependencyLockDigest);
      if (isWithinDirectory(workspace.path, this.options.jobRoot)) {
        return processErrorResult("runner job root는 verifier workspace 밖에 있어야 합니다.", Date.now());
      }
      await mkdir(this.options.jobRoot, { recursive: true, mode: 0o700 });
      jobDirectory = await mkdtemp(join(this.options.jobRoot, "job-"));
      const snapshotPath = join(jobDirectory, "workspace");
      try {
        await cp(workspace.path, snapshotPath, {
          recursive: true,
          dereference: false,
          // runner image 또는 job root의 상위 dependency tree를 재사용한다. host
          // node_modules/.git을 복사하면 source mutation 방지용 tmpfs가 쉽게 소진된다.
          filter: (sourcePath) => shouldCopyWorkspacePath(workspace.path, sourcePath) && !isWithinDirectory(this.options.jobRoot, sourcePath)
        });
        await linkRunnerDependencies(snapshotPath);
      } catch {
        return processErrorResult("runner가 verifier workspace snapshot을 만들지 못했습니다.", Date.now());
      }
      const program = imageOwnedVerifierProgram(definition, {
        nodeExecutable: this.nodeExecutable,
        verifierHarnessPath: this.verifierHarnessPath
      });
      return await executeFixedCommand({
        executable: program.executable,
        args: program.args,
        cwd: snapshotPath,
        jobDirectory,
        timeoutMs: definition.timeoutMs,
        redactionValues: [workspace.path, snapshotPath, jobDirectory]
      });
    } finally {
      this.activeJobs -= 1;
      if (jobDirectory) await rm(jobDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    }
  }
}

/** batch resolver 밖의 path 주입을 막기 위해 candidate/stage canonical path가 변하지 않았는지 다시 확인한다. */
export async function resolveTrustedVerifierWorkspace(value: ResolvedVerifierWorkspace): Promise<{ path: string }> {
  if (!isAbsolute(value.path)) throw new RunnerRequestError(422, "runner resolved verifier workspace는 절대 경로여야 합니다.");
  const canonical = await realpath(value.path).catch(() => {
    throw new RunnerRequestError(422, "runner resolved verifier workspace를 확인할 수 없습니다.");
  });
  if (canonical !== value.path) throw new RunnerRequestError(422, "runner resolved verifier workspace가 canonical path와 일치하지 않습니다.");
  return { path: canonical };
}

export async function assertDependencyLockDigest(workspacePath: string, expectedDigest: string | undefined): Promise<void> {
  if (!expectedDigest) return;
  const stagedDigest = await sha256VerifierFile(join(workspacePath, "package-lock.json")).catch(() => {
    throw new RunnerRequestError(422, "runner staging workspace의 package-lock.json을 확인할 수 없습니다.");
  });
  if (stagedDigest !== expectedDigest) {
    throw new RunnerRequestError(422, "runner staging workspace의 package-lock.json이 runner image dependency와 일치하지 않습니다.");
  }
}

export function fixedDefinitionFor(input: RunnerCommandVerifierRequest): CommandVerifierDefinition {
  const definition = getVerifierDefinition(input.verifierKey);
  if (!definition || definition.kind !== "command") throw new RunnerRequestError(422, "등록된 command verifier key가 아닙니다.");
  if (input.verifierDefinitionDigest !== verifierDefinitionDigest(definition.key)) throw new RunnerRequestError(422, "verifier definition digest가 source-controlled registry와 일치하지 않습니다.");
  if (input.timeoutMs !== definition.timeoutMs) throw new RunnerRequestError(422, "verifier timeout은 source-controlled registry 값과 일치해야 합니다.");
  return definition;
}

export interface ImageOwnedVerifierProgramOptions {
  nodeExecutable: string;
  verifierHarnessPath: string;
}

export interface FixedVerifierProgram {
  executable: string;
  args: string[];
}

/** 이미지에 포함된 harness만 resolver가 실행하도록 registry command를 닫힌 집합으로 제한한다. */
export function imageOwnedVerifierMode(definition: CommandVerifierDefinition): "typecheck" | "test" | "build" {
  if (definition.command !== "r2studio-verifier" || definition.args.length !== 1) {
    throw new RunnerRequestError(422, "runner verifier registry가 image-owned harness 계약과 일치하지 않습니다.");
  }
  const mode = definition.args[0];
  if (mode !== "typecheck" && mode !== "test" && mode !== "build") {
    throw new RunnerRequestError(422, "runner verifier harness mode가 허용되지 않았습니다.");
  }
  return mode;
}

export function imageOwnedVerifierProgram(
  definition: CommandVerifierDefinition,
  options: ImageOwnedVerifierProgramOptions
): FixedVerifierProgram {
  const mode = imageOwnedVerifierMode(definition);
  // local compatibility executor도 Docker job과 같은 TS ESM resolution을 사용한다. harness가
  // control-plane module을 .js specifier로 import하므로 plain node 실행은 source .ts를 찾지 못한다.
  return {
    executable: options.nodeExecutable,
    args: ["--import", join(process.cwd(), "node_modules", "tsx", "dist", "loader.mjs"), options.verifierHarnessPath, mode]
  };
}

function shouldCopyWorkspacePath(workspacePath: string, candidatePath: string): boolean {
  const segments = relative(workspacePath, candidatePath).split(/[\\/]/u).filter(Boolean);
  return !shouldExcludeVerifierWorkspacePath(segments);
}

function isWithinDirectory(directory: string, candidatePath: string): boolean {
  const candidateRelativePath = relative(directory, candidatePath);
  return candidateRelativePath === "" || (!candidateRelativePath.startsWith("..") && !isAbsolute(candidateRelativePath));
}

async function linkRunnerDependencies(snapshotPath: string): Promise<void> {
  const dependencyRoot = join(process.cwd(), "node_modules");
  const snapshotDependencies = join(snapshotPath, "node_modules");
  await mkdir(snapshotDependencies, { recursive: true, mode: 0o700 });
  const dependencies = await readdir(dependencyRoot, { withFileTypes: true });
  await Promise.all(dependencies.filter((entry) => entry.name !== ".vite-temp").map(async (entry) => {
    const target = join(dependencyRoot, entry.name);
    const link = join(snapshotDependencies, entry.name);
    const linkType = process.platform === "win32" && entry.isDirectory() ? "junction" : entry.isDirectory() ? "dir" : "file";
    await symlink(target, link, linkType);
  }));
}

interface FixedCommandInput {
  executable: string;
  args: string[];
  cwd: string;
  jobDirectory: string;
  timeoutMs: number;
  redactionValues: string[];
}

async function executeFixedCommand(input: FixedCommandInput): Promise<RunnerCommandVerifierResult> {
  const startedAt = Date.now();
  try {
    await access(input.executable);
  } catch {
    return processErrorResult("runner의 image-owned verifier executable을 사용할 수 없습니다.", startedAt);
  }
  await Promise.all([
    mkdir(join(input.jobDirectory, "home"), { recursive: true, mode: 0o700 }),
    mkdir(join(input.jobDirectory, "tmp"), { recursive: true, mode: 0o700 }),
    mkdir(join(input.jobDirectory, "npm-cache"), { recursive: true, mode: 0o700 })
  ]);
  return runProcess(input, startedAt);
}

function runProcess(input: FixedCommandInput, startedAt: number): Promise<RunnerCommandVerifierResult> {
  return new Promise((resolveResult) => {
    let child: ChildProcess;
    try {
      child = spawn(input.executable, input.args, {
        cwd: input.cwd,
        env: childEnvironment(input),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32"
      });
    } catch {
      resolveResult(processErrorResult("runner가 고정 verifier process를 시작하지 못했습니다.", startedAt));
      return;
    }

    const stdoutHash = createHash("sha256");
    const stderrHash = createHash("sha256");
    const stdoutExcerpt = new BoundedOutput(OUTPUT_EXCERPT_BYTES / 2);
    const stderrExcerpt = new BoundedOutput(OUTPUT_EXCERPT_BYTES / 2);
    let timedOut = false;
    let settled = false;
    let terminationTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    const clearTimers = (): void => {
      if (terminationTimer) clearTimeout(terminationTimer);
      if (killTimer) clearTimeout(killTimer);
      if (closeTimer) clearTimeout(closeTimer);
    };
    const finish = (result: RunnerCommandVerifierResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolveResult(result);
    };
    const evidence = (): Pick<RunnerCommandVerifierResult, "durationMs" | "stdoutSha256" | "stderrSha256" | "outputExcerpt"> => ({
      durationMs: Math.max(0, Date.now() - startedAt),
      stdoutSha256: stdoutHash.digest("hex"),
      stderrSha256: stderrHash.digest("hex"),
      outputExcerpt: redactExcerpt(stdoutExcerpt.toString(), stderrExcerpt.toString(), input.redactionValues)
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutHash.update(chunk);
      stdoutExcerpt.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrHash.update(chunk);
      stderrExcerpt.write(chunk);
    });
    child.once("error", () => finish({ outcome: "error", exitCode: null, ...evidence() }));
    child.once("close", (code, signal) => {
      if (settled) return;
      const resultEvidence = evidence();
      if (timedOut) {
        finish({ outcome: "timeout", exitCode: null, ...resultEvidence });
      } else if (code === 0) {
        finish({ outcome: "pass", exitCode: 0, ...resultEvidence });
      } else if (code !== null) {
        finish({ outcome: "fail", exitCode: code, ...resultEvidence });
      } else {
        finish({ outcome: "error", exitCode: null, ...resultEvidence, outputExcerpt: appendSignal(resultEvidence.outputExcerpt, signal) });
      }
    });

    terminationTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        terminateProcessGroup(child, "SIGKILL");
        closeTimer = setTimeout(() => {
          if (settled) return;
          finish({ outcome: "timeout", exitCode: null, ...evidence() });
        }, CLOSE_GRACE_MS);
      }, TERMINATION_GRACE_MS);
    }, input.timeoutMs);
  });
}

function childEnvironment(input: FixedCommandInput): NodeJS.ProcessEnv {
  const executableDirectory = dirname(input.executable);
  const runnerBinaryDirectory = join(process.cwd(), "node_modules", ".bin");
  const path = [runnerBinaryDirectory, executableDirectory, process.env.PATH ?? ""].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
  return {
    PATH: path,
    HOME: join(input.jobDirectory, "home"),
    TMPDIR: join(input.jobDirectory, "tmp"),
    NPM_CONFIG_CACHE: join(input.jobDirectory, "npm-cache"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    NO_UPDATE_NOTIFIER: "1",
    CI: "true",
    FORCE_COLOR: "0"
  };
}

function terminateProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 이미 종료한 child를 다시 signal하지 않는다.
    }
  }
}

class BoundedOutput {
  private readonly chunks: Buffer[] = [];
  private size = 0;

  public constructor(private readonly limit: number) {}

  public write(chunk: Buffer): void {
    if (this.size >= this.limit) return;
    const allowed = Math.min(chunk.byteLength, this.limit - this.size);
    this.chunks.push(chunk.subarray(0, allowed));
    this.size += allowed;
  }

  public toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function redactExcerpt(stdout: string, stderr: string, secretValues: readonly string[]): string {
  const sections = [stdout ? `stdout:\n${stdout}` : "", stderr ? `stderr:\n${stderr}` : ""].filter(Boolean).join("\n");
  return redactText(sections || "(출력 없음)", { secretValues }).slice(0, OUTPUT_EXCERPT_BYTES);
}

function appendSignal(outputExcerpt: string, signal: NodeJS.Signals | null): string {
  return `${outputExcerpt}\nprocess signal=${signal ?? "unknown"}`.slice(0, OUTPUT_EXCERPT_BYTES);
}

function processErrorResult(message: string, startedAt: number): RunnerCommandVerifierResult {
  const stderr = Buffer.from(message, "utf8");
  return parseRunnerCommandVerifierResult({
    outcome: "error",
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    stdoutSha256: createHash("sha256").update("").digest("hex"),
    stderrSha256: createHash("sha256").update(stderr).digest("hex"),
    outputExcerpt: message
  });
}
