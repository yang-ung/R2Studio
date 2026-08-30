import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const leaseDirectoryName = ".r2studio-supervisor-leases";
const leaseOwnerFileName = "owner.v1.json";

export interface RunnerSupervisorLease {
  release(): Promise<void>;
}

/**
 * candidate volume은 같은 deployment supervisor만 쓰는 runner-owned storage다.
 * PID는 container 경계를 넘으면 재사용될 수 있어, 공유 volume의 atomic mkdir을 lease
 * 원자로 쓰고 crash 뒤 stale lease는 자동 삭제하지 않아 이중 supervisor를 fail-closed 한다.
 */
export async function acquireRunnerSupervisorLease(
  candidateRoot: string,
  supervisorScope: string,
): Promise<RunnerSupervisorLease> {
  if (!isAbsolute(candidateRoot))
    throw new Error(
      "runner supervisor lease candidate root는 절대 경로여야 합니다.",
    );
  if (!/^[a-f0-9]{64}$/u.test(supervisorScope))
    throw new Error("runner supervisor lease scope는 SHA-256 hex여야 합니다.");

  const root = await realpath(candidateRoot);
  const leasesRoot = join(root, leaseDirectoryName);
  await mkdir(leasesRoot, { recursive: true, mode: 0o700 });
  const leasePath = join(leasesRoot, supervisorScope);
  const ownerId = randomUUID();
  try {
    await mkdir(leasePath, { mode: 0o700 });
  } catch (error: unknown) {
    if (isAlreadyExistsError(error)) {
      throw new Error(
        "같은 stage/candidate volume과 supervisor ID를 사용하는 runner lease가 이미 있습니다. 기존 runner 종료 또는 운영자 확인 뒤 stale lease 정리가 필요합니다.",
      );
    }
    throw error;
  }

  const ownerPath = join(leasePath, leaseOwnerFileName);
  try {
    await writeFile(ownerPath, JSON.stringify({ formatVersion: 1, ownerId }), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  } catch (error: unknown) {
    await rm(leasePath, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }

  let released = false;
  return {
    release: async (): Promise<void> => {
      if (released) return;
      const content = await readFile(ownerPath, "utf8");
      const storedOwnerId = parseOwnerId(content);
      if (storedOwnerId !== ownerId)
        throw new Error(
          "runner supervisor lease owner가 바뀌어 lease를 해제하지 않습니다.",
        );
      await rm(ownerPath, { force: false });
      await rmdir(leasePath);
      released = true;
    },
  };
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

function parseOwnerId(content: string): string {
  try {
    const value = JSON.parse(content) as {
      formatVersion?: unknown;
      ownerId?: unknown;
    };
    if (
      value.formatVersion !== 1 ||
      typeof value.ownerId !== "string" ||
      !/^[0-9a-f-]{36}$/iu.test(value.ownerId)
    )
      throw new Error("invalid");
    return value.ownerId;
  } catch {
    throw new Error(
      "runner supervisor lease owner record가 올바르지 않습니다.",
    );
  }
}
