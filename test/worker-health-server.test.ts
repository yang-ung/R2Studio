import assert from "node:assert/strict";
import test from "node:test";
import { startWorkerHealthServer, WorkerRuntimeHealth, workerHealthPortFromEnvironment } from "../src/worker/health-server.js";

test("Worker health는 scheduler의 첫 성공 tick 전에는 live만, 성공 뒤에는 ready를 반환한다", async () => {
  const health = new WorkerRuntimeHealth();
  const server = await startWorkerHealthServer(health, 0);
  try {
    const healthResponse = await fetch(`http://127.0.0.1:${server.port}/health`);
    assert.equal(healthResponse.status, 200);
    assert.deepEqual(await healthResponse.json(), {
      live: true,
      ready: false,
      schedulerStarted: false,
      stopping: false,
      lastTickSucceededAt: null,
      lastTickFailedAt: null
    });
    const unavailable = await fetch(`http://127.0.0.1:${server.port}/ready`);
    assert.equal(unavailable.status, 503);
    health.markSchedulerStarted();
    health.markTickSucceeded();
    const ready = await fetch(`http://127.0.0.1:${server.port}/ready`);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json() as { ready: boolean }).ready, true);
    const unknown = await fetch(`http://127.0.0.1:${server.port}/internal`);
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
  }
});

test("WorkerRuntimeHealth는 실패 뒤 ready를 내리고 다음 성공으로만 복구한다", () => {
  const health = new WorkerRuntimeHealth();
  assert.deepEqual(health.snapshot(), {
    live: true,
    ready: false,
    schedulerStarted: false,
    stopping: false,
    lastTickSucceededAt: null,
    lastTickFailedAt: null
  });
  health.markSchedulerStarted();
  health.markTickSucceeded();
  assert.equal(health.snapshot().ready, true);
  health.markTickFailed();
  assert.equal(health.snapshot().ready, false);
  health.markTickSucceeded();
  assert.equal(health.snapshot().ready, true);
  health.markStopping();
  assert.deepEqual(health.snapshot().live, false);
  assert.equal(health.snapshot().ready, false);
});

test("Worker health port는 안전한 loopback port만 수용한다", () => {
  assert.equal(workerHealthPortFromEnvironment(undefined), 3_003);
  assert.equal(workerHealthPortFromEnvironment("3010"), 3010);
  assert.throws(() => workerHealthPortFromEnvironment("0"));
  assert.throws(() => workerHealthPortFromEnvironment("65536"));
  assert.throws(() => workerHealthPortFromEnvironment("1.5"));
});
