import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { attachDatabasePoolErrorHandler } from "../src/server/db.js";
import { WorkerScheduler, workerDurationFromEnvironment } from "../src/worker/scheduler.js";

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate: () => boolean, timeoutMs = 250): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("조건을 기다리는 시간이 초과되었습니다.");
    await delay(2);
  }
}

test("WorkerScheduler는 긴 tick 동안 다음 interval을 겹쳐 실행하지 않는다", async () => {
  let calls = 0;
  let concurrent = 0;
  let maximumConcurrent = 0;
  let releaseFirstTick: (() => void) | undefined;
  const firstTick = new Promise<void>((resolve) => {
    releaseFirstTick = resolve;
  });
  const scheduler = new WorkerScheduler(
    {
      async tick(): Promise<number> {
        calls += 1;
        concurrent += 1;
        maximumConcurrent = Math.max(maximumConcurrent, concurrent);
        if (calls === 1) await firstTick;
        concurrent -= 1;
        return 1;
      }
    },
    { intervalMs: 5 }
  );

  scheduler.start();
  await waitFor(() => calls === 1);
  await delay(30);
  assert.equal(calls, 1);
  assert.equal(maximumConcurrent, 1);

  releaseFirstTick?.();
  await waitFor(() => calls >= 2);
  assert.equal(maximumConcurrent, 1);
  assert.equal(await scheduler.stop(100), true);
});

test("WorkerScheduler는 stop 뒤 새 tick을 시작하지 않고 진행 중 tick만 drain한다", async () => {
  let calls = 0;
  let releaseTick: (() => void) | undefined;
  const activeTick = new Promise<void>((resolve) => {
    releaseTick = resolve;
  });
  const scheduler = new WorkerScheduler(
    {
      async tick(): Promise<number> {
        calls += 1;
        await activeTick;
        return 1;
      }
    },
    { intervalMs: 5 }
  );

  scheduler.start();
  await waitFor(() => calls === 1);
  const stopping = scheduler.stop(100);
  await delay(25);
  assert.equal(calls, 1);
  releaseTick?.();
  assert.equal(await stopping, true);
  await delay(15);
  assert.equal(calls, 1);
});

test("WorkerScheduler는 drain 제한을 넘기면 종료 대기 실패를 반환한다", async () => {
  let releaseTick: (() => void) | undefined;
  const activeTick = new Promise<void>((resolve) => {
    releaseTick = resolve;
  });
  const scheduler = new WorkerScheduler(
    { async tick(): Promise<number> { await activeTick; return 1; } },
    { intervalMs: 5 }
  );

  scheduler.start();
  await delay(5);
  assert.equal(await scheduler.stop(1), false);
  releaseTick?.();
});

test("WorkerScheduler는 tick 오류를 기록 hook으로 넘기고 다음 interval을 계속 실행한다", async () => {
  let calls = 0;
  const failures: unknown[] = [];
  const scheduler = new WorkerScheduler(
    {
      async tick(): Promise<number> {
        calls += 1;
        if (calls === 1) throw new Error("일시적인 PostgreSQL 연결 오류");
        return 1;
      }
    },
    { intervalMs: 5, onTickFailed: (error) => failures.push(error) }
  );

  scheduler.start();
  await waitFor(() => calls >= 2);
  assert.equal(failures.length, 1);
  assert.match(String(failures[0]), /일시적인 PostgreSQL 연결 오류/);
  assert.equal(await scheduler.stop(100), true);
});

test("database Pool은 유휴 연결 error listener를 등록한다", async () => {
  const pool = new pg.Pool({ connectionString: "postgresql://r2studio:r2studio@127.0.0.1:5432/r2studio" });
  attachDatabasePoolErrorHandler(pool);
  assert.equal(pool.listenerCount("error"), 1);
  await pool.end();
});

test("Worker 환경 숫자는 양의 안전한 정수만 허용한다", () => {
  assert.equal(workerDurationFromEnvironment(undefined, 30_000, "WORKER_TICK_MS"), 30_000);
  assert.equal(workerDurationFromEnvironment("120", 30_000, "WORKER_TICK_MS"), 120);
  assert.throws(() => workerDurationFromEnvironment("0", 30_000, "WORKER_TICK_MS"));
  assert.throws(() => workerDurationFromEnvironment("1.5", 30_000, "WORKER_TICK_MS"));
});
