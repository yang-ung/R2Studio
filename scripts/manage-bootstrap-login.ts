import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadBootstrapLoginLifecycleFromEnvironment, manageBootstrapLogin } from "../src/server/bootstrap-login.js";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const databaseUrl = process.env.R2STUDIO_DATABASE_ADMIN_URL;
  if (!databaseUrl) throw new Error("R2STUDIO_DATABASE_ADMIN_URL이 필요합니다.");
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const result = await manageBootstrapLogin(pool, loadBootstrapLoginLifecycleFromEnvironment(process.env));
    console.log(`bootstrap LOGIN ${result.action}을 완료했습니다. priorLoginEnabled=${result.priorLoginEnabled}`);
  } finally {
    await pool.end();
  }
}
