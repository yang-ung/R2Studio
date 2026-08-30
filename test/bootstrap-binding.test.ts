import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import {
  configureBootstrapAccessBinding,
  loadBootstrapTokenLifecycleFromEnvironment,
  revokeBootstrapAccessTokens,
  rotateBootstrapAccessToken,
  type BootstrapBindingInput
} from "../src/server/bootstrap-binding.js";

interface RecordedQuery {
  sql: string;
  values: readonly unknown[] | undefined;
}

class FakeBindingPool {
  public readonly queries: RecordedQuery[] = [];
  public released = false;

  public constructor(private readonly isSuperuser: boolean) {}

  public async query<T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> {
    this.queries.push({ sql, values });
    if (sql.includes("rolsuper")) {
      return { rows: [{ isSuperuser: this.isSuperuser }] as unknown as T[] } as pg.QueryResult<T>;
    }
    throw new Error(`예상하지 못한 pool query: ${sql}`);
  }

  public async connect(): Promise<pg.PoolClient> {
    return {
      query: async (sql: string, values?: readonly unknown[]): Promise<pg.QueryResult> => {
        this.queries.push({ sql, values });
        return { rows: [], rowCount: 1 } as unknown as pg.QueryResult;
      },
      release: (): void => { this.released = true; }
    } as unknown as pg.PoolClient;
  }
}

class FakeLifecyclePool {
  public readonly queries: RecordedQuery[] = [];
  public released = false;

  public constructor(
    private readonly isSuperuser: boolean,
    private readonly existingToken: { expiresAt: Date | null; label: string; principalId: string; status: string } | undefined = undefined
  ) {}

  public async query<T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> {
    this.queries.push({ sql, values });
    if (sql.includes("rolsuper")) {
      return { rows: [{ isSuperuser: this.isSuperuser }] as unknown as T[] } as pg.QueryResult<T>;
    }
    throw new Error(`예상하지 못한 pool query: ${sql}`);
  }

  public async connect(): Promise<pg.PoolClient> {
    return {
      query: async <T extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>> => {
        this.queries.push({ sql, values });
        if (sql.includes("FROM public.bootstrap_access_binding")) {
          return { rows: [binding] as unknown as T[] } as pg.QueryResult<T>;
        }
        if (sql.includes("FROM public.auth_principals principal")) {
          return { rows: [{ principalId: "principal-1" }] as unknown as T[] } as pg.QueryResult<T>;
        }
        if (sql.includes("FROM public.api_access_tokens") && sql.includes("WHERE token_hash")) {
          return { rows: this.existingToken ? [this.existingToken] as unknown as T[] : [] } as pg.QueryResult<T>;
        }
        if (sql.startsWith("UPDATE public.api_access_tokens")) {
          return { rows: [], rowCount: 2 } as unknown as pg.QueryResult<T>;
        }
        return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
      },
      release: (): void => { this.released = true; }
    } as unknown as pg.PoolClient;
  }
}

const binding: BootstrapBindingInput = {
  companyId: "00000000-0000-4000-8000-000000000001",
  principalSubject: "local-owner",
  displayName: "Local Owner",
  principalKind: "human",
  membershipRole: "owner",
  tokenLabel: "bootstrap"
};

test("bootstrap binding 변경은 superuser transaction에서만 singleton을 갱신한다", async () => {
  const pool = new FakeBindingPool(true);

  await configureBootstrapAccessBinding(pool as unknown as pg.Pool, binding);

  assert.equal(pool.released, true);
  assert.equal(pool.queries.some((query) => query.sql === "BEGIN"), true);
  assert.equal(pool.queries.some((query) => query.sql.includes("INSERT INTO public.bootstrap_access_binding")), true);
  const update = pool.queries.find((query) => query.sql.includes("INSERT INTO public.bootstrap_access_binding"));
  assert.deepEqual(update?.values, [binding.companyId, binding.principalSubject, binding.displayName, binding.principalKind, binding.membershipRole, binding.tokenLabel]);
  assert.equal(pool.queries.some((query) => query.sql === "COMMIT"), true);
});

test("bootstrap binding 변경은 runtime credential에서 거부된다", async () => {
  const pool = new FakeBindingPool(false);

  await assert.rejects(
    configureBootstrapAccessBinding(pool as unknown as pg.Pool, binding),
    /PostgreSQL superuser/u
  );
  assert.equal(pool.queries.some((query) => query.sql === "BEGIN"), false);
  assert.equal(pool.released, false);
});

test("bootstrap token rotation은 replacement hash를 먼저 저장하고 같은 binding label의 기존 active token만 폐기한다", async () => {
  const pool = new FakeLifecyclePool(true);

  const result = await rotateBootstrapAccessToken(pool as unknown as pg.Pool, "replacement-token-123");

  assert.deepEqual(result, { revokedTokenCount: 2 });
  const insert = pool.queries.find((query) => query.sql.startsWith("INSERT INTO public.api_access_tokens"));
  assert.equal(typeof insert?.values?.[1], "string");
  assert.notEqual(insert?.values?.[1], "replacement-token-123");
  const revoke = pool.queries.find((query) => query.sql.startsWith("UPDATE public.api_access_tokens"));
  assert.deepEqual(revoke?.values?.slice(0, 2), ["principal-1", "bootstrap"]);
  assert.equal(pool.queries.some((query) => query.sql === "COMMIT"), true);
  assert.equal(pool.released, true);
});

test("bootstrap token revoke는 binding 밖 selector 없이 현재 active token만 폐기하고 runtime credential은 lifecycle을 열지 못한다", async () => {
  const pool = new FakeLifecyclePool(true);

  const result = await revokeBootstrapAccessTokens(pool as unknown as pg.Pool);

  assert.deepEqual(result, { revokedTokenCount: 2 });
  const revoke = pool.queries.find((query) => query.sql.startsWith("UPDATE public.api_access_tokens"));
  assert.deepEqual(revoke?.values, ["principal-1", "bootstrap", null]);
  await assert.rejects(
    rotateBootstrapAccessToken(new FakeLifecyclePool(false) as unknown as pg.Pool, "replacement-token-123"),
    /PostgreSQL superuser/u
  );
});

test("bootstrap token lifecycle 환경은 rotate token을 요구하고 revoke에는 token을 받지 않는다", () => {
  assert.deepEqual(
    loadBootstrapTokenLifecycleFromEnvironment({ R2STUDIO_BOOTSTRAP_TOKEN_ACTION: "revoke" }),
    { action: "revoke" }
  );
  assert.deepEqual(
    loadBootstrapTokenLifecycleFromEnvironment({ R2STUDIO_BOOTSTRAP_TOKEN_ACTION: "rotate", R2STUDIO_BOOTSTRAP_TOKEN: "replacement-token-123" }),
    { action: "rotate", token: "replacement-token-123" }
  );
  assert.throws(
    () => loadBootstrapTokenLifecycleFromEnvironment({ R2STUDIO_BOOTSTRAP_TOKEN_ACTION: "rotate" }),
    /R2STUDIO_BOOTSTRAP_TOKEN/u
  );
});
