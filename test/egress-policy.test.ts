import assert from "node:assert/strict";
import test from "node:test";
import {
  EgressPolicyError,
  HTTP_RUNTIME_ORIGINS_ENV,
  httpRuntimeFetchOptions,
  loadHttpRuntimeOrigins,
  validateHttpRuntimeEndpoint
} from "../src/worker/egress-policy.js";

async function withHttpRuntimeOrigins<T>(serialized: string | undefined, action: () => Promise<T> | T): Promise<T> {
  const previous = process.env[HTTP_RUNTIME_ORIGINS_ENV];
  if (serialized === undefined) delete process.env[HTTP_RUNTIME_ORIGINS_ENV];
  else process.env[HTTP_RUNTIME_ORIGINS_ENV] = serialized;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env[HTTP_RUNTIME_ORIGINS_ENV];
    else process.env[HTTP_RUNTIME_ORIGINS_ENV] = previous;
  }
}

function hasEgressCode(code: EgressPolicyError["code"]): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof EgressPolicyError && error.code === code;
}

test("빈 HTTP runtime allowlist는 fail-closed하고 환경을 복구한다", async () => {
  await withHttpRuntimeOrigins(undefined, () => {
    assert.deepEqual(loadHttpRuntimeOrigins(), []);
    assert.throws(() => validateHttpRuntimeEndpoint("https://runtime.example.test/v1/run"), hasEgressCode("HTTP_RUNTIME_DISABLED"));
  });
});

test("정확히 allowlist된 HTTPS origin의 endpoint만 검증 결과로 반환하고 redirect를 금지한다", async () => {
  await withHttpRuntimeOrigins(JSON.stringify(["https://runtime.example.test"]), () => {
    const origins = loadHttpRuntimeOrigins();
    assert.deepEqual(origins, ["https://runtime.example.test"]);
    assert.deepEqual(
      validateHttpRuntimeEndpoint("https://runtime.example.test/v1/run?model=test", origins),
      { endpoint: "https://runtime.example.test/v1/run?model=test", origin: "https://runtime.example.test" }
    );
    assert.deepEqual(httpRuntimeFetchOptions({ method: "POST", redirect: "follow" }), { method: "POST", redirect: "error" });
  });
});

test("HTTP runtime endpoint는 HTTPS, userinfo 없는 public hostname, fragment 없는 URL만 허용한다", () => {
  const origins = ["https://runtime.example.test"];
  const cases: ReadonlyArray<readonly [string, EgressPolicyError["code"]]> = [
    ["http://runtime.example.test/v1/run", "HTTPS_REQUIRED"],
    ["https://user:secret@runtime.example.test/v1/run", "USERINFO_FORBIDDEN"],
    ["https://runtime.example.test/v1/run#fragment", "FRAGMENT_FORBIDDEN"],
    ["https://127.0.0.1/v1/run", "IP_LITERAL_FORBIDDEN"],
    ["https://10.0.0.1/v1/run", "IP_LITERAL_FORBIDDEN"],
    ["https://169.254.169.254/latest/meta-data", "IP_LITERAL_FORBIDDEN"],
    ["https://224.0.0.1/v1/run", "IP_LITERAL_FORBIDDEN"],
    ["https://[::1]/v1/run", "IP_LITERAL_FORBIDDEN"],
    ["https://localhost/v1/run", "LOOPBACK_FORBIDDEN"],
    ["https://service.localhost/v1/run", "LOOPBACK_FORBIDDEN"],
    ["https://other.example.test/v1/run", "ORIGIN_NOT_ALLOWED"]
  ];
  for (const [endpoint, code] of cases) {
    assert.throws(() => validateHttpRuntimeEndpoint(endpoint, origins), hasEgressCode(code), endpoint);
  }
});

test("HTTP runtime origin 환경 값은 정확한 public HTTPS origin JSON 배열이어야 한다", async () => {
  await withHttpRuntimeOrigins("{", () => {
    assert.throws(() => loadHttpRuntimeOrigins(), hasEgressCode("ORIGINS_JSON_INVALID"));
  });
  await withHttpRuntimeOrigins(JSON.stringify({ origin: "https://runtime.example.test" }), () => {
    assert.throws(() => loadHttpRuntimeOrigins(), hasEgressCode("ORIGINS_SHAPE_INVALID"));
  });
  await withHttpRuntimeOrigins(JSON.stringify(["http://runtime.example.test"]), () => {
    assert.throws(() => loadHttpRuntimeOrigins(), hasEgressCode("HTTPS_REQUIRED"));
  });
  await withHttpRuntimeOrigins(JSON.stringify(["https://runtime.example.test/"]), () => {
    assert.throws(() => loadHttpRuntimeOrigins(), hasEgressCode("ORIGIN_NOT_EXACT"));
  });
  await withHttpRuntimeOrigins(JSON.stringify(["https://127.0.0.1"]), () => {
    assert.throws(() => loadHttpRuntimeOrigins(), hasEgressCode("IP_LITERAL_FORBIDDEN"));
  });
  await withHttpRuntimeOrigins(JSON.stringify(["https://localhost"]), () => {
    assert.throws(() => loadHttpRuntimeOrigins(), hasEgressCode("LOOPBACK_FORBIDDEN"));
  });
});
