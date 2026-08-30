import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { configureBootstrapAccessBinding, type BootstrapBindingInput } from "../src/server/bootstrap-binding.js";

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
