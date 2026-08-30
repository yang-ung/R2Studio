import { createApp } from "./app.js";
import { ensureBootstrapAccessToken, hashAccessToken } from "./auth.js";
import { createPool } from "./db.js";
import { listMigrationNames } from "./migrate.js";
import { loadApiStartupConfig } from "./runtime-config.js";

const port = Number(process.env.PORT ?? 3001);
const startupConfig = loadApiStartupConfig(process.env);
const expectedMigrationNames = await listMigrationNames();
const pool = createPool();
if (startupConfig.bootstrapAccessToken) await ensureBootstrapAccessToken(pool, startupConfig.bootstrapAccessToken);
const app = createApp(pool, {
  readiness: {
    runtime: startupConfig.runtime,
    expectedMigrationNames,
    ...(startupConfig.bootstrapAccessToken ? { bootstrapTokenHash: hashAccessToken(startupConfig.bootstrapAccessToken.token) } : {})
  }
});
const server = app.listen(port, () => console.log(`R2Studio API listening on :${port}`));

async function stop(): Promise<void> {
  server.close();
  await pool.end();
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
