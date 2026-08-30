import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import {
  AuthenticationError,
  AuthorizationError,
  BadRequestError,
  BootstrapAccessTokenError,
  authenticateRequest,
  ensureBootstrapAccessToken,
  hashAccessToken,
  parseCompanyHeader,
  parseBearerToken,
  type BootstrapAccessTokenOptions
} from "../src/server/auth.js";

interface RecordedQuery {
  sql: string;
  values: readonly unknown[] | undefined;
}

class FakeAuthenticationPool {
  public readonly queries: RecordedQuery[] = [];

  public constructor(
    private readonly tokenRow: Record<string, unknown> | undefined,
    private readonly membershipRows: readonly Record<string, unknown>[]
  ) {}

  public async query<T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> {
    this.queries.push({ sql, values });
    if (sql.includes("FROM api_access_tokens t")) return { rows: this.tokenRow ? [this.tokenRow as T] : [], rowCount: this.tokenRow ? 1 : 0, command: "SELECT", oid: 0, fields: [] };
    if (sql.includes("FROM company_memberships")) return { rows: this.membershipRows as T[], rowCount: this.membershipRows.length, command: "SELECT", oid: 0, fields: [] };
    throw new Error(`예상하지 못한 query: ${sql}`);
  }
}

interface BootstrapFixture {
  principal?: { id: string; displayName: string; status: "active" | "disabled" };
  membership?: { companyId: string; role: "owner" | "operator" | "reviewer" | "approver" | "viewer"; status: "active" | "disabled" };
  token?: { principalId: string; label: string; status: "active" | "revoked"; expiresAt: Date | null };
}

class FakeBootstrapClient {
  public readonly queries: RecordedQuery[] = [];
  public released = false;

  public constructor(private readonly fixture: BootstrapFixture = {}) {}

  public async query<T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> {
    this.queries.push({ sql, values });
    if (sql.includes("INSERT INTO auth_principals") || sql.includes("INSERT INTO company_memberships")) {
      return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
    }
    if (sql.includes("FROM auth_principals")) {
      const principal = this.fixture.principal ?? { id: "principal-1", displayName: "Bootstrap", status: "active" as const };
      return { rows: [principal as unknown as T], rowCount: 1, command: "SELECT", oid: 0, fields: [] };
    }
    if (sql.includes("FROM company_memberships")) {
      const membership = this.fixture.membership ?? { companyId: "00000000-0000-4000-8000-000000000001", role: "owner" as const, status: "active" as const };
      return { rows: [membership as unknown as T], rowCount: 1, command: "SELECT", oid: 0, fields: [] };
    }
    if (sql.includes("FROM api_access_tokens")) {
      const token = this.fixture.token;
      return { rows: token ? [token as unknown as T] : [], rowCount: token ? 1 : 0, command: "SELECT", oid: 0, fields: [] };
    }
    if (sql.includes("INSERT INTO api_access_tokens")) {
      return {
        rows: [{ principalId: "principal-1", label: values?.[2], status: "active", expiresAt: null } as unknown as T],
        rowCount: 1,
        command: "INSERT",
        oid: 0,
        fields: []
      };
    }
    return { rows: [], rowCount: 1, command: "UPDATE", oid: 0, fields: [] };
  }

  public release(): void {
    this.released = true;
  }
}

class FakeBootstrapPool {
  public constructor(public readonly client: FakeBootstrapClient) {}

  public async connect(): Promise<pg.PoolClient> {
    return this.client as unknown as pg.PoolClient;
  }
}

function asAuthenticationPool(pool: FakeAuthenticationPool): Pick<pg.Pool, "query"> {
  return pool as unknown as Pick<pg.Pool, "query">;
}

test("Bearer parser와 SHA-256 hash는 원문을 정규화하지 않고 결정적으로 처리한다", () => {
  assert.equal(parseBearerToken("Bearer opaque-token_123"), "opaque-token_123");
  assert.equal(parseBearerToken("bearer opaque-token_123"), "opaque-token_123");
  assert.equal(hashAccessToken("opaque-token_123"), "e219d8fba4406a3e3dc6f1a76287fe9ab0513d76558df664666b99ebc8647e7e");
  assert.throws(() => parseBearerToken(undefined), AuthenticationError);
  assert.throws(() => parseBearerToken("Basic opaque-token_123"), AuthenticationError);
  assert.throws(() => parseBearerToken("Bearer two tokens"), AuthenticationError);
  assert.throws(() => parseBearerToken(["Bearer opaque-token_123"]), AuthenticationError);
});

test("회사 식별 헤더는 canonical UUID만 허용하고 DB 조회 전에 거부한다", async () => {
  assert.equal(parseCompanyHeader("00000000-0000-4000-8000-000000000001"), "00000000-0000-4000-8000-000000000001");
  assert.equal(parseCompanyHeader("00000000-0000-4000-8000-000000000001".toUpperCase()), "00000000-0000-4000-8000-000000000001");
  assert.throws(() => parseCompanyHeader("company-1"), BadRequestError);
  assert.throws(() => parseCompanyHeader(["00000000-0000-4000-8000-000000000001"]), BadRequestError);

  const pool = new FakeAuthenticationPool(
    { principalId: "principal-1", displayName: "Ada", principalStatus: "active" },
    [{ companyId: "00000000-0000-4000-8000-000000000001", role: "operator", status: "active" }]
  );
  await assert.rejects(
    authenticateRequest(asAuthenticationPool(pool), "Bearer test-token", "malformed-company-id"),
    (error: unknown) => error instanceof BadRequestError && error.statusCode === 400
  );
  assert.equal(pool.queries.length, 0);
});

test("인증은 활성 principal의 단일 활성 membership을 회사 헤더 없이 선택한다", async () => {
  const pool = new FakeAuthenticationPool(
    { principalId: "principal-1", displayName: "Ada", principalStatus: "active" },
    [{ companyId: "company-1", role: "operator", status: "active" }]
  );

  const authenticated = await authenticateRequest(asAuthenticationPool(pool), "Bearer test-token", undefined);

  assert.deepEqual(authenticated, { principalId: "principal-1", companyId: "company-1", role: "operator", displayName: "Ada" });
  assert.equal(pool.queries.length, 2);
  assert.equal(pool.queries[0]?.values?.[0], hashAccessToken("test-token"));
  assert.equal(pool.queries.some((query) => query.values?.includes("test-token")), false);
});

test("인증은 잘못된 token과 비활성 principal을 서로 다른 401/403으로 분리한다", async () => {
  const missingToken = new FakeAuthenticationPool(undefined, []);
  await assert.rejects(
    authenticateRequest(asAuthenticationPool(missingToken), "Bearer test-token", undefined),
    (error: unknown) => error instanceof AuthenticationError && error.statusCode === 401
  );

  const disabledPrincipal = new FakeAuthenticationPool(
    { principalId: "principal-1", displayName: "Ada", principalStatus: "disabled" },
    []
  );
  await assert.rejects(
    authenticateRequest(asAuthenticationPool(disabledPrincipal), "Bearer test-token", undefined),
    (error: unknown) => error instanceof AuthorizationError && error.statusCode === 403
  );
});

test("인증은 선택 회사의 disabled membership을 403으로 거부하고 복수 membership에는 회사 헤더를 요구한다", async () => {
  const disabledMembership = new FakeAuthenticationPool(
    { principalId: "principal-1", displayName: "Ada", principalStatus: "active" },
    [{ companyId: "company-1", role: "viewer", status: "disabled" }]
  );
  await assert.rejects(
    authenticateRequest(asAuthenticationPool(disabledMembership), "Bearer test-token", "00000000-0000-4000-8000-000000000001"),
    (error: unknown) => error instanceof AuthorizationError && error.statusCode === 403
  );

  const multipleMemberships = new FakeAuthenticationPool(
    { principalId: "principal-1", displayName: "Ada", principalStatus: "active" },
    [
      { companyId: "company-1", role: "viewer", status: "active" },
      { companyId: "company-2", role: "reviewer", status: "active" }
    ]
  );
  await assert.rejects(
    authenticateRequest(asAuthenticationPool(multipleMemberships), "Bearer test-token", undefined),
    (error: unknown) => error instanceof BadRequestError && error.statusCode === 400
  );
});

test("bootstrap token upsert는 token 원문 대신 SHA-256만 SQL에 전달하고 transaction을 정리한다", async () => {
  const client = new FakeBootstrapClient();
  const pool = new FakeBootstrapPool(client);
  const options: BootstrapAccessTokenOptions = {
    token: "bootstrap-secret-token",
    companyId: "00000000-0000-4000-8000-000000000001",
    principalSubject: "bootstrap-service",
    displayName: "Bootstrap",
    kind: "service",
    role: "owner",
    tokenLabel: "bootstrap"
  };

  const result = await ensureBootstrapAccessToken(pool, options);

  assert.deepEqual(result, { principalId: "principal-1", companyId: "00000000-0000-4000-8000-000000000001", role: "owner", displayName: "Bootstrap" });
  assert.equal(client.released, true);
  assert.equal(client.queries[0]?.sql, "BEGIN");
  assert.equal(client.queries.at(-1)?.sql, "COMMIT");
  assert.equal(client.queries.some((query) => query.values?.includes(options.token)), false);
  assert.equal(client.queries.some((query) => query.values?.includes(hashAccessToken(options.token))), true);
  const tokenInsert = client.queries.findIndex((query) => query.sql.includes("INSERT INTO api_access_tokens"));
  const tokenRotation = client.queries.findIndex((query) => query.sql.includes("UPDATE api_access_tokens"));
  assert.ok(tokenInsert >= 0 && tokenRotation > tokenInsert);
});

test("bootstrap은 disabled principal 또는 membership을 재기동으로 활성화하지 않는다", async () => {
  const options: BootstrapAccessTokenOptions = {
    token: "bootstrap-secret-token",
    companyId: "00000000-0000-4000-8000-000000000001",
    principalSubject: "bootstrap-service",
    displayName: "Bootstrap",
    kind: "service",
    role: "owner",
    tokenLabel: "bootstrap"
  };

  const disabledPrincipalClient = new FakeBootstrapClient({
    principal: { id: "principal-1", displayName: "Bootstrap", status: "disabled" }
  });
  await assert.rejects(
    ensureBootstrapAccessToken(new FakeBootstrapPool(disabledPrincipalClient), options),
    (error: unknown) => error instanceof BootstrapAccessTokenError
  );
  assert.equal(disabledPrincipalClient.queries.at(-1)?.sql, "ROLLBACK");
  assert.equal(disabledPrincipalClient.queries.some((query) => query.sql.includes("SET status = 'active'")), false);
  assert.equal(disabledPrincipalClient.queries.some((query) => query.sql.includes("company_memberships")), false);

  const disabledMembershipClient = new FakeBootstrapClient({
    membership: { companyId: "00000000-0000-4000-8000-000000000001", role: "owner", status: "disabled" }
  });
  await assert.rejects(
    ensureBootstrapAccessToken(new FakeBootstrapPool(disabledMembershipClient), options),
    (error: unknown) => error instanceof BootstrapAccessTokenError
  );
  assert.equal(disabledMembershipClient.queries.at(-1)?.sql, "ROLLBACK");
  assert.equal(disabledMembershipClient.queries.some((query) => query.sql.includes("SET status = 'active'")), false);
  assert.equal(disabledMembershipClient.queries.some((query) => query.sql.includes("api_access_tokens")), false);
});

test("bootstrap은 revoked token을 재활성화하지 않고 활성 token만 rotation한다", async () => {
  const options: BootstrapAccessTokenOptions = {
    token: "bootstrap-secret-token",
    companyId: "00000000-0000-4000-8000-000000000001",
    principalSubject: "bootstrap-service",
    displayName: "Bootstrap",
    kind: "service",
    role: "owner",
    tokenLabel: "bootstrap"
  };
  const revokedTokenClient = new FakeBootstrapClient({
    token: { principalId: "principal-1", label: "bootstrap", status: "revoked", expiresAt: null }
  });

  await assert.rejects(
    ensureBootstrapAccessToken(new FakeBootstrapPool(revokedTokenClient), options),
    (error: unknown) => error instanceof BootstrapAccessTokenError
  );
  assert.equal(revokedTokenClient.queries.at(-1)?.sql, "ROLLBACK");
  assert.equal(revokedTokenClient.queries.some((query) => query.sql.includes("SET status = 'active'")), false);
  assert.equal(revokedTokenClient.queries.some((query) => query.sql.includes("UPDATE api_access_tokens")), false);
});
