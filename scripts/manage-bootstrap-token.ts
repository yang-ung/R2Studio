import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  loadBootstrapTokenLifecycleFromEnvironment,
  revokeBootstrapAccessTokens,
  rotateBootstrapAccessToken
} from "../src/server/bootstrap-binding.js";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const databaseUrl = process.env.R2STUDIO_DATABASE_ADMIN_URL;
  if (!databaseUrl) throw new Error("R2STUDIO_DATABASE_ADMIN_URL이 필요합니다.");
  const lifecycle = loadBootstrapTokenLifecycleFromEnvironment(process.env);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const result = lifecycle.action === "rotate"
      ? await rotateBootstrapAccessToken(pool, lifecycle.token!)
      : await revokeBootstrapAccessTokens(pool);
    console.log(`bootstrap token ${lifecycle.action}을 완료했습니다. revoked=${result.revokedTokenCount}`);
  } finally {
    await pool.end();
  }
}
