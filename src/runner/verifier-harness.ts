import { access, cp, mkdir, readdir, symlink } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

type VerifierMode = "typecheck" | "test" | "build";

interface FixedProgram {
  executable: string;
  args: string[];
}

const CHILD_TERMINATION_GRACE_MS = 3_000;

/**
 * 이 entrypoint는 workspace의 npm lifecycle script를 전혀 호출하지 않는다. verifier
 * 의미를 source의 package.json에 위임하면 적대적인 script가 PASS를 위조할 수 있기 때문이다.
 */
async function main(): Promise<void> {
  const mode = parseMode(process.argv[2]);
  const workspace = await prepareWorkspace();
  const programs = await programsFor(mode, workspace);
  for (const program of programs) {
    const exitCode = await runProgram(program, workspace);
    if (exitCode !== 0) process.exitCode = exitCode;
    if (exitCode !== 0) return;
  }
}

/**
 * Docker job은 read-only generation을 직접 cwd로 쓰지 않는다. image-owned harness가
 * tmpfs scratch에만 복사해 build 같은 쓰기 작업도 selected input 밖으로 새지 않게 한다.
 */
async function prepareWorkspace(): Promise<string> {
  const inputRoot = process.env.R2STUDIO_VERIFIER_INPUT_ROOT;
  const scratchRoot = process.env.R2STUDIO_VERIFIER_WORKSPACE_ROOT;
  if (inputRoot === undefined && scratchRoot === undefined) return process.cwd();
  if (inputRoot !== "/input" || scratchRoot !== "/tmp/workspace") {
    throw new Error("image-owned verifier harness workspace mount 계약이 올바르지 않습니다.");
  }
  await cp(inputRoot, scratchRoot, { recursive: true, dereference: false, errorOnExist: true }).catch(() => {
    throw new Error("image-owned verifier harness가 read-only input을 private scratch로 복사하지 못했습니다.");
  });
  await linkImmutableToolchain(scratchRoot);
  return scratchRoot;
}

/**
 * dependency 자체는 image에서 읽되 node_modules 디렉터리는 scratch에 만든다. Vite가
 * .vite-temp를 만들 수 있어야 하며, 전체 node_modules를 symlink하면 read-only image에
 * 쓰기를 시도해 build가 실패하기 때문이다.
 */
async function linkImmutableToolchain(scratchRoot: string): Promise<void> {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const sourceRoot = join(appRoot, "node_modules");
  const targetRoot = join(scratchRoot, "node_modules");
  try {
    await mkdir(targetRoot, { recursive: false, mode: 0o755 });
    const entries = await readdir(sourceRoot, { withFileTypes: true });
    await Promise.all(entries
      .filter((entry) => entry.name !== ".vite-temp")
      .map(async (entry) => symlink(join(sourceRoot, entry.name), join(targetRoot, entry.name))));
  } catch {
    throw new Error("image-owned verifier harness가 immutable toolchain을 scratch workspace에 연결하지 못했습니다.");
  }
}

function parseMode(value: string | undefined): VerifierMode {
  if (value === "typecheck" || value === "test" || value === "build") return value;
  throw new Error("image-owned verifier harness mode가 올바르지 않습니다.");
}

async function programsFor(mode: VerifierMode, workspace: string): Promise<FixedProgram[]> {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const binary = (name: "tsc" | "vite"): string => join(appRoot, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
  if (mode === "typecheck") {
    return [
      { executable: binary("tsc"), args: ["--noEmit"] },
      { executable: binary("tsc"), args: ["--noEmit", "-p", "web/tsconfig.json"] }
    ];
  }
  if (mode === "build") return [{ executable: binary("vite"), args: ["build", "--config", "web/vite.config.ts"] }];
  const testDirectory = join(workspace, "test");
  const entries = await readdir(testDirectory, { withFileTypes: true }).catch(() => {
    throw new Error("image-owned verifier harness가 workspace test 디렉터리를 읽을 수 없습니다.");
  });
  const testFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => join("test", entry.name))
    .sort((left, right) => left.localeCompare(right));
  if (testFiles.length === 0) throw new Error("image-owned verifier harness는 workspace test 파일이 하나 이상 필요합니다.");
  return [{
    executable: process.execPath,
    // Node test runner의 파일별 병렬 child가 pids_limit를 무제한 소진하지 않도록
    // sandbox 내부에서는 동시성을 2로 고정한다. 각 파일은 같은 immutable toolchain을 사용한다.
    args: ["--import", join(appRoot, "node_modules", "tsx", "dist", "loader.mjs"), "--test", "--test-concurrency=2", ...testFiles]
  }];
}

async function runProgram(program: FixedProgram, workspace: string): Promise<number> {
  await access(program.executable).catch(() => {
    throw new Error("image-owned verifier toolchain을 찾을 수 없습니다.");
  });
  return await new Promise<number>((resolveExit, rejectExit) => {
    let child: ChildProcess;
    let killTimer: NodeJS.Timeout | undefined;
    let terminating = false;
    const clearTermination = (): void => {
      if (killTimer) clearTimeout(killTimer);
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGINT", terminate);
    };
    const terminate = (): void => {
      if (terminating) return;
      terminating = true;
      terminateProgramGroup(child, "SIGTERM");
      killTimer = setTimeout(() => terminateProgramGroup(child, "SIGKILL"), CHILD_TERMINATION_GRACE_MS);
      killTimer.unref();
    };
    try {
      child = spawn(program.executable, program.args, {
        cwd: workspace,
        env: process.env,
        stdio: "inherit",
        shell: false,
        // watchdog이 harness에 TERM을 주면 source test/build가 만든 보통의 descendant도
        // 같은 process group에서 함께 끝내도록 한다. 별도 namespace 탈출은 VM backend 전
        // hostile-source 보장 범위가 아니다.
        detached: process.platform !== "win32"
      });
    } catch (error: unknown) {
      rejectExit(error);
      return;
    }
    process.once("SIGTERM", terminate);
    process.once("SIGINT", terminate);
    child.once("error", (error: Error) => {
      clearTermination();
      rejectExit(error);
    });
    child.once("close", (code: number | null) => {
      clearTermination();
      resolveExit(code ?? 1);
    });
  });
}

function terminateProgramGroup(child: ChildProcess, signal: NodeJS.Signals): void {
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

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "image-owned verifier harness 실행에 실패했습니다.");
  process.exitCode = 1;
});
