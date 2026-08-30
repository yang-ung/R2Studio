import { createPool } from "../server/db.js";
import { redactValue } from "../shared/redaction.js";
import { CompanyWorker } from "./worker.js";

const pool = createPool();
const worker = new CompanyWorker(pool);
const intervalMs = Number(process.env.WORKER_TICK_MS ?? 30_000);

async function tick(): Promise<void> {
  try { const count = await worker.tick(); if (count > 0) console.log(`worker: ${count} heartbeat 실행`); }
  catch (error) { console.error("worker tick failed", redactValue(error)); }
}
await tick();
const timer = setInterval(() => void tick(), intervalMs);
async function stop(): Promise<void> { clearInterval(timer); await pool.end(); }
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
