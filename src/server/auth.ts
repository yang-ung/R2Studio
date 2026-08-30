import { createHash } from "node:crypto";
import type pg from "pg";
import { COMPANY_ID, type DatabaseQueryable } from "./db.js";

export const authPrincipalKinds = ["human", "service"] as const;
export type AuthPrincipalKind = (typeof authPrincipalKinds)[number];

export const companyMembershipRoles = ["owner", "operator", "reviewer", "approver", "viewer"] as const;
export type CompanyMembershipRole = (typeof companyMembershipRoles)[number];

type PrincipalStatus = "active" | "disabled";
type MembershipStatus = "active" | "disabled";
type AccessTokenStatus = "active" | "revoked";

export interface AuthenticatedRequest {
  principalId: string;
  companyId: string;
  role: CompanyMembershipRole;
  displayName: string;
}

export interface BootstrapAccessTokenOptions {
  token: string;
  companyId?: string;
  principalSubject?: string;
  displayName?: string;
  kind?: AuthPrincipalKind;
  role?: CompanyMembershipRole;
  tokenLabel?: string;
}

export class AuthenticationError extends Error {
  public readonly statusCode = 401;
  public readonly code = "authentication_required";

  public constructor(message = "유효한 Bearer 인증 토큰이 필요합니다.") {
    super(message);
    this.name = "AuthenticationError";
  }
}

export class AuthorizationError extends Error {
  public readonly statusCode = 403;
  public readonly code = "authorization_denied";

  public constructor(message = "요청한 회사에 대한 활성 권한이 없습니다.") {
    super(message);
    this.name = "AuthorizationError";
  }
}

export class BadRequestError extends Error {
  public readonly statusCode = 400;
  public readonly code = "bad_request";

  public constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

export class BootstrapAccessTokenError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BootstrapAccessTokenError";
  }
}

interface TokenMembershipRow extends pg.QueryResultRow {
  principalId: string;
  displayName: string;
  principalStatus: PrincipalStatus;
  companyId: string | null;
  role: CompanyMembershipRole | null;
  membershipStatus: MembershipStatus | null;
}

interface MembershipRow extends pg.QueryResultRow {
  companyId: string;
  role: CompanyMembershipRole;
  status: MembershipStatus;
}

interface BootstrapResultRow extends pg.QueryResultRow {
  principalId: string;
  companyId: string;
  role: CompanyMembershipRole;
  displayName: string;
}

const bearerPattern = /^Bearer[ \t]+([^\s]+)$/i;
const defaultBootstrapSubject = "r2studio-bootstrap";
const defaultBootstrapDisplayName = "R2Studio Bootstrap";
const defaultBootstrapTokenLabel = "bootstrap";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashAccessToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export const hashToken = hashAccessToken;

export function parseBearerToken(authorizationHeader: string | readonly string[] | undefined): string {
  if (typeof authorizationHeader !== "string") throw new AuthenticationError();
  const match = bearerPattern.exec(authorizationHeader);
  const token = match?.[1];
  if (!token) throw new AuthenticationError();
  return token;
}

export async function authenticateRequest(
  pool: DatabaseQueryable,
  authorizationHeader: string | readonly string[] | undefined,
  companyHeader: string | readonly string[] | undefined
): Promise<AuthenticatedRequest> {
  // 헤더 형식 오류를 token lookup보다 먼저 종료해 잘못된 UUID가 DB 오류로 바뀌지 않게 한다.
  const requestedCompanyId = parseCompanyHeader(companyHeader);
  const token = parseBearerToken(authorizationHeader);
  const tokenHash = hashAccessToken(token);
  const tokenResult = await pool.query<TokenMembershipRow>(
    `SELECT principal_id AS "principalId",
            display_name AS "displayName",
            principal_status AS "principalStatus",
            company_id AS "companyId",
            membership_role AS role,
            membership_status AS "membershipStatus"
     FROM r2studio_authenticate_access_token($1)`,
    [tokenHash]
  );
  const principal = tokenResult.rows[0];
  if (!principal) throw new AuthenticationError("인증 토큰이 유효하지 않습니다.");
  if (principal.principalStatus !== "active") throw new AuthorizationError("비활성화된 주체는 요청할 수 없습니다.");

  if (requestedCompanyId) {
    const membership = membershipForCompany(tokenResult.rows, requestedCompanyId);
    if (!membership || membership.status !== "active") throw new AuthorizationError();
    return authenticatedRequest(principal, membership);
  }

  const memberships = tokenResult.rows.flatMap((row) => {
    const membership = membershipFromTokenRow(row);
    return membership?.status === "active" ? [membership] : [];
  });
  if (memberships.length === 0) throw new AuthorizationError();
  if (memberships.length > 1) {
    throw new BadRequestError("여러 회사 멤버십이 있어 회사 식별 헤더가 필요합니다.");
  }
  const membership = memberships[0];
  if (!membership) throw new AuthorizationError();
  return authenticatedRequest(principal, membership);
}

export async function ensureBootstrapAccessToken(
  pool: DatabaseQueryable,
  options: BootstrapAccessTokenOptions
): Promise<AuthenticatedRequest> {
  const normalized = normalizeBootstrapOptions(options);
  const tokenHash = hashAccessToken(normalized.token);
  try {
    const result = await pool.query<BootstrapResultRow>(
      `SELECT principal_id AS "principalId",
              company_id AS "companyId",
              membership_role AS role,
              display_name AS "displayName"
       FROM r2studio_ensure_bootstrap_access_token($1, $2, $3, $4, $5, $6, $7)`,
      [
        tokenHash,
        normalized.companyId,
        normalized.principalSubject,
        normalized.displayName,
        normalized.kind,
        normalized.role,
        normalized.tokenLabel
      ]
    );
    const bootstrap = result.rows[0];
    if (!bootstrap || !isCompanyMembershipRole(bootstrap.role)) {
      throw new Error("bootstrap 인증 결과를 읽지 못했습니다.");
    }
    return {
      principalId: bootstrap.principalId,
      companyId: bootstrap.companyId,
      role: bootstrap.role,
      displayName: bootstrap.displayName
    };
  } catch (error: unknown) {
    if (isBootstrapDatabaseError(error)) throw new BootstrapAccessTokenError(error.message.replace(/^R2STUDIO_BOOTSTRAP:\s*/u, ""));
    throw error;
  }
}

export function parseCompanyHeader(companyHeader: string | readonly string[] | undefined): string | undefined {
  if (companyHeader === undefined) return undefined;
  if (typeof companyHeader !== "string") throw new BadRequestError("회사 식별 헤더는 하나의 값이어야 합니다.");
  const companyId = companyHeader.trim();
  if (!companyId) throw new BadRequestError("회사 식별 헤더는 비워 둘 수 없습니다.");
  if (!uuidPattern.test(companyId)) throw new BadRequestError("회사 식별 헤더는 UUID 형식이어야 합니다.");
  return companyId.toLowerCase();
}

function authenticatedRequest(principal: TokenMembershipRow, membership: MembershipRow): AuthenticatedRequest {
  if (!isCompanyMembershipRole(membership.role)) throw new AuthorizationError();
  return {
    principalId: principal.principalId,
    companyId: membership.companyId,
    role: membership.role,
    displayName: principal.displayName
  };
}

function membershipForCompany(rows: readonly TokenMembershipRow[], companyId: string): MembershipRow | undefined {
  for (const row of rows) {
    const membership = membershipFromTokenRow(row);
    if (membership?.companyId === companyId) return membership;
  }
  return undefined;
}

function membershipFromTokenRow(row: TokenMembershipRow): MembershipRow | undefined {
  if (!row.companyId || !row.role || !row.membershipStatus) return undefined;
  return { companyId: row.companyId, role: row.role, status: row.membershipStatus };
}

function isBootstrapDatabaseError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("R2STUDIO_BOOTSTRAP:");
}

function normalizeBootstrapOptions(options: BootstrapAccessTokenOptions): Required<BootstrapAccessTokenOptions> {
  const token = requireOpaqueToken(options.token, "bootstrap 토큰");
  const companyId = requireNonBlank(options.companyId ?? COMPANY_ID, "companyId", 255);
  const principalSubject = requireNonBlank(options.principalSubject ?? defaultBootstrapSubject, "principalSubject", 255);
  const displayName = requireNonBlank(options.displayName ?? defaultBootstrapDisplayName, "displayName", 255);
  const tokenLabel = requireNonBlank(options.tokenLabel ?? defaultBootstrapTokenLabel, "tokenLabel", 120);
  const kind = options.kind ?? "service";
  const role = options.role ?? "owner";

  if (!isAuthPrincipalKind(kind)) throw new Error("지원하지 않는 bootstrap principal kind입니다.");
  if (!isCompanyMembershipRole(role)) throw new Error("지원하지 않는 bootstrap company role입니다.");
  return { token, companyId, principalSubject, displayName, kind, role, tokenLabel };
}

function requireOpaqueToken(value: string, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || /\s/.test(value)) {
    throw new Error(`${name}은 비어 있지 않은 단일 opaque 값이어야 합니다.`);
  }
  return value;
}

function requireNonBlank(value: string, name: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`${name}은 문자열이어야 합니다.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) throw new Error(`${name}의 길이가 올바르지 않습니다.`);
  return normalized;
}

function isAuthPrincipalKind(value: string): value is AuthPrincipalKind {
  return (authPrincipalKinds as readonly string[]).includes(value);
}

function isCompanyMembershipRole(value: string): value is CompanyMembershipRole {
  return (companyMembershipRoles as readonly string[]).includes(value);
}
