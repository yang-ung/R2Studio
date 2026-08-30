import { createPool } from "../server/db.js";
import { redactValue } from "../shared/redaction.js";
import { WorkerScheduler, workerDurationFromEnvironment } from "./scheduler.js";
import { CompanyWorker } from "./worker.js";

const pool = createPool();
const worker = new CompanyWorker(pool);
const intervalMs = workerDurationFromEnvironment(process.env.WORKER_TICK_MS, 30_000, "WORKER_TICK_MS");
const shutdownTimeoutMs = workerDurationFromEnvironment(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 90_000, "WORKER_SHUTDOWN_TIMEOUT_MS");
const scheduler = new WorkerScheduler(worker, {
  intervalMs,
  onTickCompleted: (count) => {
    if (count > 0) console.log(`worker: ${count} heartbeat 실행`);
  },
  onTickFailed: (error) => {
    console.error("worker tick failed", redactValue(error));
  }
});

scheduler.start();

let shutdown: Promise<void> | undefined;

function stop(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shutdown) return shutdown;
  shutdown = (async () => {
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
  })();
  return shutdown;
}

process.once("SIGINT", () => void stop("SIGINT"));
process.once("SIGTERM", () => void stop("SIGTERM"));
