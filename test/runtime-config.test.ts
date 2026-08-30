import assert from "node:assert/strict";
import test from "node:test";
import { loadApiStartupConfig } from "../src/server/runtime-config.js";

test("API startup config은 bootstrap과 preprovisioned 인증 경계를 명시적으로 분리한다", () => {
  const bootstrap = loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "bootstrap",
    R2STUDIO_BOOTSTRAP_TOKEN: "bootstrap-token",
    R2STUDIO_BUILD_REVISION: "build-123",
    R2STUDIO_EXPECTED_BUILD_REVISION: "build-123"
  });
  assert.equal(bootstrap.runtime.authMode, "bootstrap");
  assert.equal(bootstrap.runtime.buildRevision, "build-123");
  assert.equal(bootstrap.bootstrapAccessToken?.token, "bootstrap-token");

  const preprovisioned = loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "preprovisioned",
    R2STUDIO_BUILD_REVISION: "build-123",
    R2STUDIO_EXPECTED_BUILD_REVISION: "build-123"
  });
  assert.equal(preprovisioned.runtime.authMode, "preprovisioned");
  assert.equal(preprovisioned.bootstrapAccessToken, undefined);

  const preprovisionedWithComposeBlank = loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "preprovisioned",
    R2STUDIO_BOOTSTRAP_TOKEN: "",
    R2STUDIO_BUILD_REVISION: "build-123",
    R2STUDIO_EXPECTED_BUILD_REVISION: "build-123"
  });
  assert.equal(preprovisionedWithComposeBlank.bootstrapAccessToken, undefined);
});

test("API startup config은 암묵적 인증 설정과 bootstrap token 혼용을 fail-closed한다", () => {
  assert.throws(() => loadApiStartupConfig({ R2STUDIO_BUILD_REVISION: "build-123" }), /R2STUDIO_AUTH_MODE/);
  assert.throws(() => loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "bootstrap",
    R2STUDIO_BUILD_REVISION: "build-123"
  }), /R2STUDIO_BOOTSTRAP_TOKEN/);
  assert.throws(() => loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "preprovisioned",
    R2STUDIO_BOOTSTRAP_TOKEN: "must-not-bootstrap",
    R2STUDIO_BUILD_REVISION: "build-123"
  }), /preprovisioned/);
});

test("API startup config은 build revision의 안전한 형식만 readiness 입력으로 수락한다", () => {
  assert.throws(() => loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "preprovisioned",
    R2STUDIO_BUILD_REVISION: "not a revision"
  }), /revision/);
  const config = loadApiStartupConfig({
    R2STUDIO_AUTH_MODE: "preprovisioned",
    R2STUDIO_BUILD_REVISION: "build_123.4",
    R2STUDIO_EXPECTED_BUILD_REVISION: "expected-123"
  });
  assert.equal(config.runtime.buildRevision, "build_123.4");
  assert.equal(config.runtime.expectedBuildRevision, "expected-123");
});
