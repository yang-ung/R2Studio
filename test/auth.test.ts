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
    if (sql.includes("r2studio_authenticate_access_token")) {
      const rows = this.tokenRow
        ? (this.membershipRows.length > 0
          ? this.membershipRows.map((membership) => ({
            ...this.tokenRow,
            companyId: membership.companyId,
            role: membership.role,
            membershipStatus: membership.status
          }))
          : [{ ...this.tokenRow, companyId: null, role: null, membershipStatus: null }])
        : [];
      return { rows: rows as unknown as T[], rowCount: rows.length, command: "SELECT", oid: 0, fields: [] };
    }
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

  public constructor(private readonly fixture: BootstrapFixture = {}) {}

  public async query<T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> {
    this.queries.push({ sql, values });
    if (sql.includes("r2studio_ensure_bootstrap_access_token")) {
      const principal = this.fixture.principal ?? { id: "principal-1", displayName: "Bootstrap", status: "active" as const };
      const membership = this.fixture.membership ?? { companyId: "00000000-0000-4000-8000-000000000001", role: "owner" as const, status: "active" as const };
      const token = this.fixture.token ?? { principalId: "principal-1", label: "bootstrap", status: "active" as const, expiresAt: null };
      if (principal.status !== "active") throw new Error("R2STUDIO_BOOTSTRAP: 비활성화된 bootstrap principal은 자동으로 활성화할 수 없습니다.");
      if (membership.status !== "active") throw new Error("R2STUDIO_BOOTSTRAP: 비활성화된 bootstrap membership은 자동으로 활성화할 수 없습니다.");
      if (token.status !== "active") throw new Error("R2STUDIO_BOOTSTRAP: revoked 또는 만료된 bootstrap token은 자동으로 활성화할 수 없습니다.");
      return {
        rows: [{ principalId: principal.id, companyId: membership.companyId, role: membership.role, displayName: principal.displayName } as unknown as T],
        rowCount: 1,
        command: "SELECT",
        oid: 0,
        fields: []
      };
    }
    throw new Error(`예상하지 못한 query: ${sql}`);
  }
}

class FakeBootstrapPool {
  public constructor(public readonly client: FakeBootstrapClient) {}

  public async query<T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> {
    return this.client.query<T>(sql, values);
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
  assert.equal(pool.queries.length, 1);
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

test("bootstrap은 제한된 DB 함수를 호출하며 token 원문 대신 SHA-256만 전달한다", async () => {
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
  assert.equal(client.queries.length, 1);
  assert.match(client.queries[0]?.sql ?? "", /r2studio_ensure_bootstrap_access_token/u);
  assert.equal(client.queries.some((query) => query.values?.includes(options.token)), false);
  assert.equal(client.queries.some((query) => query.values?.includes(hashAccessToken(options.token))), true);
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
  assert.equal(disabledPrincipalClient.queries.length, 1);
  assert.match(disabledPrincipalClient.queries[0]?.sql ?? "", /r2studio_ensure_bootstrap_access_token/u);

  const disabledMembershipClient = new FakeBootstrapClient({
    membership: { companyId: "00000000-0000-4000-8000-000000000001", role: "owner", status: "disabled" }
  });
  await assert.rejects(
    ensureBootstrapAccessToken(new FakeBootstrapPool(disabledMembershipClient), options),
    (error: unknown) => error instanceof BootstrapAccessTokenError
  );
  assert.equal(disabledMembershipClient.queries.length, 1);
  assert.match(disabledMembershipClient.queries[0]?.sql ?? "", /r2studio_ensure_bootstrap_access_token/u);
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
  assert.equal(revokedTokenClient.queries.length, 1);
  assert.match(revokedTokenClient.queries[0]?.sql ?? "", /r2studio_ensure_bootstrap_access_token/u);
});
