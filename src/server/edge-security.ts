import type { RequestHandler } from "express";

const defaultRateLimitMaxRequests = 300;
const defaultRateLimitWindowSeconds = 60;
const maxTrackedClients = 10_000;

export interface ApiEdgeSecurityConfig {
  readonly corsAllowedOrigins: readonly string[];
  readonly rateLimitMaxRequests: number;
  readonly rateLimitWindowSeconds: number;
}

interface RateLimitEntry {
  readonly windowStartedAt: number;
  requestCount: number;
}

/**
 * 브라우저가 credential을 지닌 API를 호출할 수 있는 origin을 startup 단계에서만
 * 확정해, 요청마다 느슨한 wildcard 정책으로 해석되는 일을 막는다.
 */
export function loadApiEdgeSecurityConfig(environment: NodeJS.ProcessEnv = process.env): ApiEdgeSecurityConfig {
  return {
    corsAllowedOrigins: parseAllowedOrigins(environment.R2STUDIO_API_CORS_ALLOWED_ORIGINS),
    rateLimitMaxRequests: parsePositiveInteger(
      environment.R2STUDIO_API_RATE_LIMIT_MAX_REQUESTS,
      "R2STUDIO_API_RATE_LIMIT_MAX_REQUESTS",
      defaultRateLimitMaxRequests,
      10_000
    ),
    rateLimitWindowSeconds: parsePositiveInteger(
      environment.R2STUDIO_API_RATE_LIMIT_WINDOW_SECONDS,
      "R2STUDIO_API_RATE_LIMIT_WINDOW_SECONDS",
      defaultRateLimitWindowSeconds,
      3_600
    )
  };
}

export function createCorsAllowlistMiddleware(config: Pick<ApiEdgeSecurityConfig, "corsAllowedOrigins">): RequestHandler {
  const allowedOrigins = new Set(config.corsAllowedOrigins);
  return (request, response, next) => {
    const origin = request.get("origin");
    if (!origin) return next();
    if (!allowedOrigins.has(origin)) {
      return response.status(403).json({ error: "허용되지 않은 browser origin입니다.", code: "CORS_ORIGIN_DENIED" });
    }

    response.vary("Origin");
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH");
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-R2-Company-Id, X-Request-Id");
    response.setHeader("Access-Control-Max-Age", "600");
    if (request.method === "OPTIONS" && request.get("access-control-request-method")) return response.status(204).end();
    next();
  };
}

/**
 * 신뢰할 proxy 범위를 배포에서 확정하기 전에는 X-Forwarded-For를 쓰지 않아,
 * 외부 요청자가 식별자를 임의로 바꾸어 limit을 우회할 수 없게 한다.
 */
export function createBoundedRateLimitMiddleware(
  config: Pick<ApiEdgeSecurityConfig, "rateLimitMaxRequests" | "rateLimitWindowSeconds">,
  now: () => number = Date.now
): RequestHandler {
  const entries = new Map<string, RateLimitEntry>();
  const windowMilliseconds = config.rateLimitWindowSeconds * 1_000;
  let nextPruneAt = 0;

  return (request, response, next) => {
    const timestamp = now();
    const clientKey = request.socket.remoteAddress ?? "unknown";
    const existing = entries.get(clientKey);
    if (existing && timestamp - existing.windowStartedAt < windowMilliseconds) {
      existing.requestCount += 1;
      if (existing.requestCount <= config.rateLimitMaxRequests) return next();
      return rateLimitExceeded(response, windowMilliseconds - (timestamp - existing.windowStartedAt));
    }

    if (existing) entries.delete(clientKey);
    if (timestamp >= nextPruneAt || entries.size >= maxTrackedClients) {
      pruneExpiredEntries(entries, timestamp, windowMilliseconds);
      nextPruneAt = timestamp + windowMilliseconds;
    }
    if (entries.size >= maxTrackedClients) {
      return response.status(429).json({ error: "요청 추적 용량이 포화되었습니다.", code: "RATE_LIMIT_CAPACITY" });
    }
    entries.set(clientKey, { windowStartedAt: timestamp, requestCount: 1 });
    next();
  };
}

function rateLimitExceeded(response: Parameters<RequestHandler>[1], remainingMilliseconds: number): void {
  response.setHeader("Retry-After", String(Math.max(1, Math.ceil(remainingMilliseconds / 1_000))));
  response.status(429).json({ error: "요청 한도를 초과했습니다.", code: "RATE_LIMITED" });
}

function pruneExpiredEntries(entries: Map<string, RateLimitEntry>, timestamp: number, windowMilliseconds: number): void {
  for (const [clientKey, entry] of entries) {
    if (timestamp - entry.windowStartedAt < windowMilliseconds) continue;
    entries.delete(clientKey);
  }
}

function parseAllowedOrigins(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return [];
  const origins = value.split(",").map((origin) => origin.trim());
  if (origins.some((origin) => origin.length === 0)) throw new Error("R2STUDIO_API_CORS_ALLOWED_ORIGINS에는 빈 origin을 넣을 수 없습니다.");
  const normalized = origins.map((origin) => normalizeHttpsOrigin(origin));
  if (new Set(normalized).size !== normalized.length) throw new Error("R2STUDIO_API_CORS_ALLOWED_ORIGINS에 중복 origin을 넣을 수 없습니다.");
  return normalized;
}

function normalizeHttpsOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("R2STUDIO_API_CORS_ALLOWED_ORIGINS의 origin 형식이 올바르지 않습니다.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("R2STUDIO_API_CORS_ALLOWED_ORIGINS는 path 없는 HTTPS origin만 허용합니다.");
  }
  return url.origin;
}

function parsePositiveInteger(value: string | undefined, name: string, fallback: number, maximum: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^[1-9][0-9]*$/u.test(value)) throw new Error(`${name}은 양의 정수여야 합니다.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new Error(`${name}은 ${maximum} 이하의 양의 정수여야 합니다.`);
  return parsed;
}
