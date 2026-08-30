import { createApp } from "./app.js";
import { hashAccessToken } from "./auth.js";
import { assertRuntimeDatabaseRole, createPool } from "./db.js";
import { listMigrationManifest } from "./migrate.js";
import { loadApiStartupConfig } from "./runtime-config.js";
import { loadApiEdgeSecurityConfig } from "./edge-security.js";

const port = Number(process.env.PORT ?? 3001);
const startupConfig = loadApiStartupConfig(process.env);
const edgeSecurityConfig = loadApiEdgeSecurityConfig(process.env);
const expectedMigrations = await listMigrationManifest();
const pool = createPool();
await assertRuntimeDatabaseRole(pool, "r2studio_api");
const app = createApp(pool, {
  readiness: {
    runtime: startupConfig.runtime,
    expectedMigrations,
    ...(startupConfig.bootstrapAccessToken ? { bootstrapTokenHash: hashAccessToken(startupConfig.bootstrapAccessToken.token) } : {})
  },
  edgeSecurity: edgeSecurityConfig
});
const server = app.listen(port, () => console.log(`R2Studio API listening on :${port}`));

async function stop(): Promise<void> {
  server.close();
  await pool.end();
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
