import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireRunnerSupervisorLease } from "../src/runner/supervisor-lease.js";

const supervisorScope = "a".repeat(64);

test("runner supervisor lease는 같은 candidate volume/scope의 두 번째 startup을 fail-closed하고 정상 종료 뒤 재획득한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-supervisor-lease-"));
  try {
    const first = await acquireRunnerSupervisorLease(root, supervisorScope);
    await assert.rejects(
      acquireRunnerSupervisorLease(root, supervisorScope),
      /runner lease가 이미/u,
    );
    await first.release();
    const second = await acquireRunnerSupervisorLease(root, supervisorScope);
    await second.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner supervisor lease는 owner record 변조를 자동 정리하지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-supervisor-lease-"));
  try {
    const lease = await acquireRunnerSupervisorLease(root, supervisorScope);
    const ownerPath = join(
      root,
      ".r2studio-supervisor-leases",
      supervisorScope,
      "owner.v1.json",
    );
    const original = await readFile(ownerPath, "utf8");
    await writeFile(
      ownerPath,
      JSON.stringify({
        formatVersion: 1,
        ownerId: "00000000-0000-4000-8000-000000000000",
      }),
      "utf8",
    );
    await assert.rejects(lease.release(), /owner가 바뀌어/u);
    await assert.rejects(
      acquireRunnerSupervisorLease(root, supervisorScope),
      /runner lease가 이미/u,
    );
    await writeFile(ownerPath, original, "utf8");
    await lease.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner supervisor lease는 절대 candidate root와 scope digest만 수용한다", async () => {
  await assert.rejects(
    acquireRunnerSupervisorLease("relative", supervisorScope),
    /절대/u,
  );
  const root = await mkdtemp(join(tmpdir(), "r2studio-supervisor-lease-"));
  try {
    await assert.rejects(
      acquireRunnerSupervisorLease(root, "invalid"),
      /SHA-256/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
