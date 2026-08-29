import { createApp } from "./app.js";
import { createPool } from "./db.js";

const port = Number(process.env.PORT ?? 3001);
const pool = createPool();
const app = createApp(pool);
const server = app.listen(port, () => console.log(`R2Studio API listening on :${port}`));

async function stop(): Promise<void> {
  server.close();
  await pool.end();
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
