import { isIP } from "node:net";

export const HTTP_RUNTIME_ORIGINS_ENV = "R2STUDIO_HTTP_RUNTIME_ORIGINS";

export type EgressPolicyErrorCode =
  | "ORIGINS_JSON_INVALID"
  | "ORIGINS_SHAPE_INVALID"
  | "ORIGIN_INVALID"
  | "ORIGIN_NOT_EXACT"
  | "ORIGIN_DUPLICATE"
  | "ENDPOINT_INVALID"
  | "HTTPS_REQUIRED"
  | "USERINFO_FORBIDDEN"
  | "FRAGMENT_FORBIDDEN"
  | "IP_LITERAL_FORBIDDEN"
  | "LOOPBACK_FORBIDDEN"
  | "HTTP_RUNTIME_DISABLED"
  | "ORIGIN_NOT_ALLOWED";

export class EgressPolicyError extends Error {
  public constructor(public readonly code: EgressPolicyErrorCode, message: string) {
    super(message);
    this.name = "EgressPolicyError";
  }
}

export interface ValidatedHttpRuntimeEndpoint {
  endpoint: string;
  origin: string;
}

export function loadHttpRuntimeOrigins(
  environment: Readonly<Record<string, string | undefined>> = process.env
): readonly string[] {
  const serialized = environment[HTTP_RUNTIME_ORIGINS_ENV];
  if (serialized === undefined) return Object.freeze([] as string[]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new EgressPolicyError("ORIGINS_JSON_INVALID", `${HTTP_RUNTIME_ORIGINS_ENV}는 JSON 배열이어야 합니다.`);
  }
  if (!Array.isArray(parsed) || !parsed.every((origin) => typeof origin === "string")) {
    throw new EgressPolicyError("ORIGINS_SHAPE_INVALID", `${HTTP_RUNTIME_ORIGINS_ENV}는 HTTPS origin 문자열 배열이어야 합니다.`);
  }
  return canonicalizeOrigins(parsed);
}

export function validateHttpRuntimeEndpoint(
  endpoint: string | URL,
  allowedOrigins: readonly string[] = loadHttpRuntimeOrigins()
): ValidatedHttpRuntimeEndpoint {
  const origins = canonicalizeOrigins(allowedOrigins);
  if (origins.length === 0) {
    throw new EgressPolicyError("HTTP_RUNTIME_DISABLED", "HTTP runtime egress origin allowlist가 비어 있습니다.");
  }

  const url = parseUrl(endpoint, "ENDPOINT_INVALID", "HTTP runtime endpoint가 올바른 URL이 아닙니다.");
  assertSafeHttpsUrl(url);
  if (!origins.includes(url.origin)) {
    throw new EgressPolicyError("ORIGIN_NOT_ALLOWED", `HTTP runtime endpoint origin이 allowlist에 없습니다: ${url.origin}`);
  }
  return { endpoint: url.toString(), origin: url.origin };
}

export function httpRuntimeFetchOptions(init: RequestInit = {}): RequestInit {
  return { ...init, redirect: "error" };
}

function canonicalizeOrigins(origins: readonly string[]): readonly string[] {
  const canonicalOrigins: string[] = [];
  const seen = new Set<string>();
  for (const origin of origins) {
    if (typeof origin !== "string") {
      throw new EgressPolicyError("ORIGINS_SHAPE_INVALID", "HTTP runtime origin은 문자열이어야 합니다.");
    }
    const canonicalOrigin = canonicalizeOrigin(origin);
    if (seen.has(canonicalOrigin)) {
      throw new EgressPolicyError("ORIGIN_DUPLICATE", `HTTP runtime origin이 중복되었습니다: ${canonicalOrigin}`);
    }
    seen.add(canonicalOrigin);
    canonicalOrigins.push(canonicalOrigin);
  }
  return Object.freeze(canonicalOrigins);
}

function canonicalizeOrigin(origin: string): string {
  const url = parseUrl(origin, "ORIGIN_INVALID", "HTTP runtime origin이 올바른 URL이 아닙니다.");
  assertSafeHttpsUrl(url);
  if (url.pathname !== "/" || url.search !== "" || origin !== url.origin) {
    throw new EgressPolicyError("ORIGIN_NOT_EXACT", "HTTP runtime allowlist 항목은 경로, query, fragment 없는 정확한 HTTPS origin이어야 합니다.");
  }
  return url.origin;
}

function parseUrl(value: string | URL, code: "ORIGIN_INVALID" | "ENDPOINT_INVALID", message: string): URL {
  if (typeof value === "string" && (value.length === 0 || value.trim() !== value)) {
    throw new EgressPolicyError(code, message);
  }
  try {
    return new URL(value.toString());
  } catch {
    throw new EgressPolicyError(code, message);
  }
}

function assertSafeHttpsUrl(url: URL): void {
  if (url.protocol !== "https:") {
    throw new EgressPolicyError("HTTPS_REQUIRED", "HTTP runtime endpoint는 HTTPS만 사용할 수 있습니다.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new EgressPolicyError("USERINFO_FORBIDDEN", "HTTP runtime endpoint에 userinfo를 사용할 수 없습니다.");
  }
  if (url.hash.length > 0) {
    throw new EgressPolicyError("FRAGMENT_FORBIDDEN", "HTTP runtime endpoint에 fragment를 사용할 수 없습니다.");
  }
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(hostname) !== 0) {
    throw new EgressPolicyError("IP_LITERAL_FORBIDDEN", "HTTP runtime endpoint에 IP literal을 사용할 수 없습니다.");
  }
  const normalizedHostname = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (normalizedHostname === "localhost" || normalizedHostname.endsWith(".localhost")) {
    throw new EgressPolicyError("LOOPBACK_FORBIDDEN", "HTTP runtime endpoint에 loopback host를 사용할 수 없습니다.");
  }
}
