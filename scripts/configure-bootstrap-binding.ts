import { fileURLToPath } from "node:url";
import pg from "pg";
import { configureBootstrapAccessBinding, loadBootstrapBindingFromEnvironment } from "../src/server/bootstrap-binding.js";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const databaseUrl = process.env.R2STUDIO_DATABASE_ADMIN_URL;
  if (!databaseUrl) throw new Error("R2STUDIO_DATABASE_ADMIN_URL이 필요합니다.");
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await configureBootstrapAccessBinding(pool, loadBootstrapBindingFromEnvironment(process.env));
    console.log("bootstrap access binding을 갱신했습니다.");
  } finally {
    await pool.end();
  }
}
