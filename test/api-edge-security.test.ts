import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import pg from "pg";
import { createApp } from "../src/server/app.js";
import { loadApiEdgeSecurityConfig, type ApiEdgeSecurityConfig } from "../src/server/edge-security.js";
import type { DatabasePool } from "../src/server/db.js";

const testEdgeConfig: ApiEdgeSecurityConfig = {
  corsAllowedOrigins: ["https://console.example.com"],
  rateLimitMaxRequests: 2,
  rateLimitWindowSeconds: 60
};

test("API edge 설정은 HTTPS CORS origin과 bounded rate-limit 환경값만 수용한다", () => {
  assert.deepEqual(loadApiEdgeSecurityConfig({
    R2STUDIO_API_CORS_ALLOWED_ORIGINS: "https://console.example.com,https://admin.example.com",
    R2STUDIO_API_RATE_LIMIT_MAX_REQUESTS: "42",
    R2STUDIO_API_RATE_LIMIT_WINDOW_SECONDS: "90"
  }), {
    corsAllowedOrigins: ["https://console.example.com", "https://admin.example.com"],
    rateLimitMaxRequests: 42,
    rateLimitWindowSeconds: 90
  });
  assert.throws(() => loadApiEdgeSecurityConfig({ R2STUDIO_API_CORS_ALLOWED_ORIGINS: "http://localhost:5173" }), /HTTPS origin/u);
  assert.throws(() => loadApiEdgeSecurityConfig({ R2STUDIO_API_CORS_ALLOWED_ORIGINS: "https://console.example.com/path" }), /HTTPS origin/u);
  assert.throws(() => loadApiEdgeSecurityConfig({ R2STUDIO_API_RATE_LIMIT_MAX_REQUESTS: "0" }), /양의 정수/u);
});

test("API edge는 allowlist preflight만 열고, 비허용 origin과 초과 본문을 명시적으로 거부한다", async () => {
  const fixture = await startEdgeApi(testEdgeConfig);
  try {
    const preflight = await fetch(`${fixture.baseUrl}/api/session`, {
      method: "OPTIONS",
      headers: {
        origin: "https://console.example.com",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization, x-r2-company-id"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://console.example.com");
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /PUT/u);
    assert.match(preflight.headers.get("vary") ?? "", /origin/i);

    const deniedOrigin = await fetch(`${fixture.baseUrl}/api/health`, { headers: { origin: "https://attacker.example.com" } });
    assert.equal(deniedOrigin.status, 403);
    assert.deepEqual(await deniedOrigin.json(), { error: "허용되지 않은 browser origin입니다.", code: "CORS_ORIGIN_DENIED" });

    const tooLarge = await fetch(`${fixture.baseUrl}/api/goals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "x".repeat(256 * 1024) })
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(await tooLarge.json(), { error: "요청 본문은 256 KiB 이하여야 합니다.", code: "REQUEST_BODY_TOO_LARGE" });
  } finally {
    await fixture.close();
  }
});

test("API edge rate-limit은 proxy header가 아닌 socket client별로 bounded window를 적용한다", async () => {
  const fixture = await startEdgeApi(testEdgeConfig);
  try {
    const first = await fetch(`${fixture.baseUrl}/api/session`, { headers: { "x-forwarded-for": "198.51.100.1" } });
    const second = await fetch(`${fixture.baseUrl}/api/session`, { headers: { "x-forwarded-for": "198.51.100.2" } });
    const limited = await fetch(`${fixture.baseUrl}/api/session`, { headers: { "x-forwarded-for": "198.51.100.3" } });
    assert.equal(first.status, 401);
    assert.equal(second.status, 401);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(await limited.json(), { error: "요청 한도를 초과했습니다.", code: "RATE_LIMITED" });
  } finally {
    await fixture.close();
  }
});

interface EdgeApiFixture {
  readonly baseUrl: string;
  close(): Promise<void>;
}

async function startEdgeApi(edgeSecurity: ApiEdgeSecurityConfig): Promise<EdgeApiFixture> {
  const server = createServer(createApp(fakePool(), { edgeSecurity }));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("edge test API의 TCP 주소를 확인하지 못했습니다.");
  return { baseUrl: `http://127.0.0.1:${address.port}`, close: () => closeServer(server) };
}

function fakePool(): DatabasePool {
  return {
    query: async <Row extends pg.QueryResultRow>(): Promise<pg.QueryResult<Row>> => ({ command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] }),
    connect: async (): Promise<pg.PoolClient> => {
      throw new Error("edge test의 인증 경로는 pool.connect를 사용하지 않아야 합니다.");
    },
    end: async (): Promise<void> => undefined
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
