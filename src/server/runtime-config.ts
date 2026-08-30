import type { BootstrapAccessTokenOptions } from "./auth.js";

export const apiAuthModeValues = ["bootstrap", "preprovisioned"] as const;
export type ApiAuthMode = (typeof apiAuthModeValues)[number];

export interface ApiRuntimeConfig {
  authMode: ApiAuthMode;
  buildRevision: string;
  expectedBuildRevision: string | null;
}

export interface ApiStartupConfig {
  runtime: ApiRuntimeConfig;
  bootstrapAccessToken: BootstrapAccessTokenOptions | undefined;
}

const unverifiedBuildRevision = "development-unverified";
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * API가 인증 주체를 만들지 않는 상태에서 정상 listen해 운영자가 health를 usable로
 * 오인하지 않도록, startup policy를 한 곳에서 명시적으로 해석한다.
 */
export function loadApiStartupConfig(environment: NodeJS.ProcessEnv = process.env): ApiStartupConfig {
  const authMode = parseAuthMode(environment.R2STUDIO_AUTH_MODE);
  const buildRevision = parseRevision(environment.R2STUDIO_BUILD_REVISION, "R2STUDIO_BUILD_REVISION", unverifiedBuildRevision);
  const expectedBuildRevision = parseOptionalRevision(environment.R2STUDIO_EXPECTED_BUILD_REVISION, "R2STUDIO_EXPECTED_BUILD_REVISION");
  const runtime: ApiRuntimeConfig = { authMode, buildRevision, expectedBuildRevision };
  const bootstrapToken = environment.R2STUDIO_BOOTSTRAP_TOKEN;

  if (authMode === "preprovisioned") {
    if (bootstrapToken?.trim()) throw new Error("R2STUDIO_AUTH_MODE=preprovisioned에서는 R2STUDIO_BOOTSTRAP_TOKEN을 설정할 수 없습니다.");
    return { runtime, bootstrapAccessToken: undefined };
  }

  const token = requireOpaqueEnvironmentValue(bootstrapToken, "R2STUDIO_BOOTSTRAP_TOKEN");
  const companyId = optionalTrim(environment.R2STUDIO_BOOTSTRAP_COMPANY_ID);
  return {
    runtime,
    bootstrapAccessToken: {
      token,
      principalSubject: optionalTrim(environment.R2STUDIO_BOOTSTRAP_SUBJECT) ?? "local-owner",
      displayName: optionalTrim(environment.R2STUDIO_BOOTSTRAP_DISPLAY_NAME) ?? "Local Owner",
      kind: "human",
      role: "owner",
      tokenLabel: "bootstrap",
      ...(companyId ? { companyId } : {})
    }
  };
}

export function unconfiguredApiRuntimeConfig(): ApiRuntimeConfig {
  return { authMode: "preprovisioned", buildRevision: unverifiedBuildRevision, expectedBuildRevision: null };
}

function parseAuthMode(value: string | undefined): ApiAuthMode {
  if (value === "bootstrap" || value === "preprovisioned") return value;
  throw new Error("R2STUDIO_AUTH_MODE은 bootstrap 또는 preprovisioned여야 합니다.");
}

function parseRevision(value: string | undefined, name: string, fallback: string): string {
  const normalized = optionalTrim(value) ?? fallback;
  if (!revisionPattern.test(normalized)) throw new Error(`${name}은 영문자·숫자·점·밑줄·하이픈만 쓸 수 있는 128자 이하 revision이어야 합니다.`);
  return normalized;
}

function parseOptionalRevision(value: string | undefined, name: string): string | null {
  const normalized = optionalTrim(value);
  return normalized ? parseRevision(normalized, name, unverifiedBuildRevision) : null;
}

function requireOpaqueEnvironmentValue(value: string | undefined, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || /\s/.test(value)) {
    throw new Error(`${name}은 비어 있지 않은 단일 opaque 값이어야 합니다.`);
  }
  return value;
}

function optionalTrim(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}
