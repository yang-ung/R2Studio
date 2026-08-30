import { createApp } from "./app.js";
import { ensureBootstrapAccessToken } from "./auth.js";
import { createPool } from "./db.js";

const port = Number(process.env.PORT ?? 3001);
const pool = createPool();
const bootstrapToken = process.env.R2STUDIO_BOOTSTRAP_TOKEN;
if (bootstrapToken) {
  const bootstrapCompanyId = process.env.R2STUDIO_BOOTSTRAP_COMPANY_ID;
  await ensureBootstrapAccessToken(pool, {
    token: bootstrapToken,
    principalSubject: process.env.R2STUDIO_BOOTSTRAP_SUBJECT ?? "local-owner",
    displayName: process.env.R2STUDIO_BOOTSTRAP_DISPLAY_NAME ?? "Local Owner",
    kind: "human",
    role: "owner",
    tokenLabel: "bootstrap",
    ...(bootstrapCompanyId ? { companyId: bootstrapCompanyId } : {})
  });
} else {
  console.warn("R2STUDIO_BOOTSTRAP_TOKEN이 없어 API 인증 주체를 생성하지 않았습니다.");
}
const app = createApp(pool);
const server = app.listen(port, () => console.log(`R2Studio API listening on :${port}`));

async function stop(): Promise<void> {
  server.close();
  await pool.end();
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
