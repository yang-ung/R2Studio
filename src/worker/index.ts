import { assertRuntimeDatabaseRole, createPool } from "../server/db.js";
import { redactValue } from "../shared/redaction.js";
import { RUNNER_STARTUP_WAIT_MS_ENV, createRunnerClientFromEnvironment, waitForConfiguredRunnerReady } from "./runner-client.js";
import { RunnerCandidateReceiptProvider } from "./candidate-receipt-provider.js";
import { startWorkerHealthServer, WorkerRuntimeHealth, workerHealthPortFromEnvironment } from "./health-server.js";
import { WorkerScheduler, workerDurationFromEnvironment } from "./scheduler.js";
import { CompanyWorker } from "./worker.js";

const pool = createPool();
await assertRuntimeDatabaseRole(pool, "r2studio_worker");
const runnerClient = createRunnerClientFromEnvironment();
const worker = new CompanyWorker(pool, undefined, runnerClient, new RunnerCandidateReceiptProvider(runnerClient));
const intervalMs = workerDurationFromEnvironment(process.env.WORKER_TICK_MS, 30_000, "WORKER_TICK_MS");
const shutdownTimeoutMs = workerDurationFromEnvironment(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 90_000, "WORKER_SHUTDOWN_TIMEOUT_MS");
// stage snapshot의 90초 upper bound와 runner 기동 시간을 포함해야 profile 동시 기동이
// 정상적인 fail-closed snapshot을 runner 부재로 오인하지 않는다.
const runnerStartupWaitMs = workerDurationFromEnvironment(process.env[RUNNER_STARTUP_WAIT_MS_ENV], 120_000, RUNNER_STARTUP_WAIT_MS_ENV);
const runtimeHealth = new WorkerRuntimeHealth();
const healthServer = await startWorkerHealthServer(runtimeHealth, workerHealthPortFromEnvironment(process.env.R2STUDIO_WORKER_HEALTH_PORT));
const scheduler = new WorkerScheduler(worker, {
  intervalMs,
  onTickCompleted: (count) => {
    runtimeHealth.markTickSucceeded();
    if (count > 0) console.log(`worker: ${count} heartbeat 실행`);
  },
  onTickFailed: (error) => {
    runtimeHealth.markTickFailed();
    console.error("worker tick failed", redactValue(error));
  }
});

let shutdown: Promise<void> | undefined;

async function start(): Promise<void> {
  try {
    // profile로 runner와 Worker를 함께 올릴 때 첫 tick이 기동 race를 영구 blocked로
    // 기록하지 않도록, configured runner의 transport-ready만 scheduler보다 앞서 기다린다.
    await waitForConfiguredRunnerReady(process.env, { maxWaitMs: runnerStartupWaitMs });
    if (shutdown) return;
    scheduler.start();
    runtimeHealth.markSchedulerStarted();
  } catch (error: unknown) {
    process.exitCode = 1;
    console.error("worker runner startup preflight 실패", redactValue(error));
    await stop("SIGTERM");
  }
}

function stop(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shutdown) return shutdown;
  shutdown = (async () => {
    runtimeHealth.markStopping();
    const drained = await scheduler.stop(shutdownTimeoutMs);
    if (!drained) {
      process.exitCode = 1;
      console.error(`worker ${signal} 종료 대기 시간이 ${shutdownTimeoutMs}ms를 초과했습니다.`);
    }
    try {
      await pool.end();
    } catch (error: unknown) {
      process.exitCode = 1;
      console.error("worker database pool 종료 실패", redactValue(error));
    }
    try {
      await healthServer.close();
    } catch (error: unknown) {
      process.exitCode = 1;
      console.error("worker health server 종료 실패", redactValue(error));
    }
  })();
  return shutdown;
}

process.once("SIGINT", () => void stop("SIGINT"));
process.once("SIGTERM", () => void stop("SIGTERM"));

void start();
