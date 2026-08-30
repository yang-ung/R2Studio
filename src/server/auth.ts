import { createHash } from "node:crypto";
import type pg from "pg";
import { COMPANY_ID } from "./db.js";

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

type Queryable = Pick<pg.Pool, "query">;
type TransactionalPool = Pick<pg.Pool, "connect">;

interface TokenPrincipalRow extends pg.QueryResultRow {
  principalId: string;
  displayName: string;
  principalStatus: PrincipalStatus;
}

interface MembershipRow extends pg.QueryResultRow {
  companyId: string;
  role: CompanyMembershipRole;
  status: MembershipStatus;
}

interface PrincipalRow extends pg.QueryResultRow {
  id: string;
  displayName: string;
  status: PrincipalStatus;
}

interface TokenRow extends pg.QueryResultRow {
  principalId: string;
  label: string;
  status: AccessTokenStatus;
  expiresAt: Date | null;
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
  pool: Queryable,
  authorizationHeader: string | readonly string[] | undefined,
  companyHeader: string | readonly string[] | undefined
): Promise<AuthenticatedRequest> {
  // 헤더 형식 오류를 token lookup보다 먼저 종료해 잘못된 UUID가 DB 오류로 바뀌지 않게 한다.
  const requestedCompanyId = parseCompanyHeader(companyHeader);
  const token = parseBearerToken(authorizationHeader);
  const tokenHash = hashAccessToken(token);
  const tokenResult = await pool.query<TokenPrincipalRow>(
    `SELECT p.id AS "principalId", p.display_name AS "displayName", p.status AS "principalStatus"
     FROM api_access_tokens t
     JOIN auth_principals p ON p.id = t.principal_id
     WHERE t.token_hash = $1
       AND t.status = 'active'
       AND (t.expires_at IS NULL OR t.expires_at > now())
     LIMIT 1`,
    [tokenHash]
  );
  const principal = tokenResult.rows[0];
  if (!principal) throw new AuthenticationError("인증 토큰이 유효하지 않습니다.");
  if (principal.principalStatus !== "active") throw new AuthorizationError("비활성화된 주체는 요청할 수 없습니다.");

  if (requestedCompanyId) {
    const membershipResult = await pool.query<MembershipRow>(
      `SELECT company_id AS "companyId", role, status
       FROM company_memberships
       WHERE principal_id = $1 AND company_id = $2
       LIMIT 1`,
      [principal.principalId, requestedCompanyId]
    );
    const membership = membershipResult.rows[0];
    if (!membership || membership.status !== "active") throw new AuthorizationError();
    return authenticatedRequest(principal, membership);
  }

  const membershipsResult = await pool.query<MembershipRow>(
    `SELECT company_id AS "companyId", role, status
     FROM company_memberships
     WHERE principal_id = $1 AND status = 'active'
     ORDER BY company_id`,
    [principal.principalId]
  );
  const memberships = membershipsResult.rows;
  if (memberships.length === 0) throw new AuthorizationError();
  if (memberships.length > 1) {
    throw new BadRequestError("여러 회사 멤버십이 있어 회사 식별 헤더가 필요합니다.");
  }
  const membership = memberships[0];
  if (!membership) throw new AuthorizationError();
  return authenticatedRequest(principal, membership);
}

export async function ensureBootstrapAccessToken(
  pool: TransactionalPool,
  options: BootstrapAccessTokenOptions
): Promise<AuthenticatedRequest> {
  const normalized = normalizeBootstrapOptions(options);
  const tokenHash = hashAccessToken(normalized.token);
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      `INSERT INTO auth_principals (kind, subject, display_name, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (kind, subject) DO NOTHING`,
      [normalized.kind, normalized.principalSubject, normalized.displayName]
    );
    const principalResult = await client.query<PrincipalRow>(
      `SELECT id, display_name AS "displayName", status
       FROM auth_principals
       WHERE kind = $1 AND subject = $2
       FOR UPDATE`,
      [normalized.kind, normalized.principalSubject]
    );
    const principal = principalResult.rows[0];
    if (!principal) throw new Error("bootstrap 주체를 저장하지 못했습니다.");
    if (principal.status !== "active") {
      throw new BootstrapAccessTokenError("비활성화된 bootstrap principal은 API 재기동으로 활성화할 수 없습니다.");
    }

    await client.query(
      `INSERT INTO company_memberships (principal_id, company_id, role, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (principal_id, company_id) DO NOTHING`,
      [principal.id, normalized.companyId, normalized.role]
    );
    const membershipResult = await client.query<MembershipRow>(
      `SELECT company_id AS "companyId", role, status
       FROM company_memberships
       WHERE principal_id = $1 AND company_id = $2
       FOR UPDATE`,
      [principal.id, normalized.companyId]
    );
    const membership = membershipResult.rows[0];
    if (!membership) throw new Error("bootstrap 회사 membership을 저장하지 못했습니다.");
    if (membership.status !== "active") {
      throw new BootstrapAccessTokenError("비활성화된 bootstrap membership은 API 재기동으로 활성화할 수 없습니다.");
    }

    let token = await findBootstrapToken(client, tokenHash);
    if (!token) {
      const insertedTokenResult = await client.query<TokenRow>(
        `INSERT INTO api_access_tokens (principal_id, token_hash, label, status)
         VALUES ($1, $2, $3, 'active')
         ON CONFLICT (token_hash) DO NOTHING
         RETURNING principal_id AS "principalId", label, status, expires_at AS "expiresAt"`,
        [principal.id, tokenHash, normalized.tokenLabel]
      );
      token = insertedTokenResult.rows[0] ?? await findBootstrapToken(client, tokenHash);
    }
    if (!token) throw new Error("bootstrap 토큰을 저장하지 못했습니다.");
    if (token.principalId !== principal.id) {
      throw new BootstrapAccessTokenError("bootstrap 토큰은 다른 principal에 이미 연결되어 있습니다.");
    }
    if (token.label !== normalized.tokenLabel) {
      throw new BootstrapAccessTokenError("bootstrap 토큰 label이 기존 정책과 달라 자동으로 변경할 수 없습니다.");
    }
    if (token.status !== "active" || isExpired(token.expiresAt)) {
      throw new BootstrapAccessTokenError("revoked 또는 만료된 bootstrap 토큰은 API 재기동으로 활성화할 수 없습니다.");
    }

    // 새 토큰이 이미 활성 상태임을 확정한 뒤에만 같은 label의 이전 활성 토큰을 폐기한다.
    await client.query(
      `UPDATE api_access_tokens
       SET status = 'revoked',
           revoked_at = COALESCE(revoked_at, now()),
           updated_at = now()
       WHERE principal_id = $1
         AND label = $2
         AND token_hash <> $3
         AND status = 'active'`,
      [principal.id, normalized.tokenLabel, tokenHash]
    );

    await client.query("COMMIT");
    return {
      principalId: principal.id,
      companyId: membership.companyId,
      role: membership.role,
      displayName: principal.displayName
    };
  } catch (error: unknown) {
    if (transactionStarted) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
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

async function findBootstrapToken(client: pg.PoolClient, tokenHash: string): Promise<TokenRow | undefined> {
  const tokenResult = await client.query<TokenRow>(
    `SELECT principal_id AS "principalId", label, status, expires_at AS "expiresAt"
     FROM api_access_tokens
     WHERE token_hash = $1
     FOR UPDATE`,
    [tokenHash]
  );
  return tokenResult.rows[0];
}

function isExpired(expiresAt: Date | null): boolean {
  return expiresAt !== null && expiresAt.getTime() <= Date.now();
}

function authenticatedRequest(principal: TokenPrincipalRow, membership: MembershipRow): AuthenticatedRequest {
  if (!isCompanyMembershipRole(membership.role)) throw new AuthorizationError();
  return {
    principalId: principal.principalId,
    companyId: membership.companyId,
    role: membership.role,
    displayName: principal.displayName
  };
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
