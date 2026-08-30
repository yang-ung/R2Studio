import { ensureBootstrapAccessToken } from "./auth.js";
import { assertRuntimeDatabaseRole, createPool } from "./db.js";
import { loadApiStartupConfig } from "./runtime-config.js";

const startupConfig = loadApiStartupConfig(process.env);

if (!startupConfig.bootstrapAccessToken) {
  console.log("R2Studio auth bootstrap: preprovisioned mode이므로 쓰기 작업을 건너뜁니다.");
} else {
  const pool = createPool();
  try {
    await assertRuntimeDatabaseRole(pool, "r2studio_bootstrap");
    await ensureBootstrapAccessToken(pool, startupConfig.bootstrapAccessToken);
    console.log("R2Studio auth bootstrap: 활성 bootstrap principal/token을 확인했습니다.");
  } finally {
    await pool.end();
  }
}
