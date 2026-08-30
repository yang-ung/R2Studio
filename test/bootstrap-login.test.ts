import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { loadBootstrapLoginLifecycleFromEnvironment, manageBootstrapLogin } from "../src/server/bootstrap-login.js";

test("bootstrap LOGIN disable은 superuser가 usable token handoff와 종료된 one-shot session을 확인한 뒤에만 수행한다", async () => {
  const pool = new FakeBootstrapLoginPool({ roleCanLogin: true });

  const result = await manageBootstrapLogin(pool as unknown as pg.Pool, { action: "disable" });

  assert.deepEqual(result, { action: "disable", priorLoginEnabled: true });
  assert.equal(pool.queries.some((query) => query.sql.includes("FROM public.bootstrap_access_binding")), true);
  assert.equal(pool.queries.some((query) => query.sql.includes("pg_stat_activity")), true);
  assert.equal(pool.queries.some((query) => query.sql === "ALTER ROLE r2studio_bootstrap NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 1"), true);
  assert.equal(pool.queries.some((query) => query.sql === "COMMIT"), true);
  assert.equal(pool.released, true);
});

test("bootstrap LOGIN enable은 새 비밀번호를 요구하고 least-privilege LOGIN 속성을 다시 고정한다", async () => {
  const password = "p".repeat(32);
  const pool = new FakeBootstrapLoginPool({ roleCanLogin: false });

  const result = await manageBootstrapLogin(pool as unknown as pg.Pool, { action: "enable", password });

  assert.deepEqual(result, { action: "enable", priorLoginEnabled: false });
  const alter = pool.queries.find((query) => query.sql.startsWith("ALTER ROLE r2studio_bootstrap LOGIN"));
  assert.match(alter?.sql ?? "", /NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 1/u);
  assert.match(alter?.sql ?? "", /PASSWORD 'p{32}'/u);
});

test("bootstrap LOGIN lifecycle은 runtime credential·활성 session·불완전 환경 입력을 fail-closed한다", async () => {
  await assert.rejects(
    manageBootstrapLogin(new FakeBootstrapLoginPool({ isSuperuser: false }) as unknown as pg.Pool, { action: "disable" }),
    /PostgreSQL superuser/u
  );
  const activeSessionPool = new FakeBootstrapLoginPool({ activeBootstrapSessions: 1 });
  await assert.rejects(
    manageBootstrapLogin(activeSessionPool as unknown as pg.Pool, { action: "disable" }),
    /활성 r2studio_bootstrap session/u
  );
  assert.equal(activeSessionPool.queries.some((query) => query.sql === "ROLLBACK"), true);
  assert.throws(
    () => loadBootstrapLoginLifecycleFromEnvironment({ R2STUDIO_BOOTSTRAP_LOGIN_ACTION: "enable" }),
    /R2STUDIO_BOOTSTRAP_LOGIN_PASSWORD/u
  );
});

interface RecordedQuery {
  readonly sql: string;
}

class FakeBootstrapLoginPool {
  public readonly queries: RecordedQuery[] = [];
  public released = false;
  private readonly activeBootstrapSessions: number;
  private readonly isSuperuser: boolean;
  private readonly roleCanLogin: boolean;

  public constructor(input: { activeBootstrapSessions?: number; isSuperuser?: boolean; roleCanLogin?: boolean } = {}) {
    this.activeBootstrapSessions = input.activeBootstrapSessions ?? 0;
    this.isSuperuser = input.isSuperuser ?? true;
    this.roleCanLogin = input.roleCanLogin ?? true;
  }

  public async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(sql: string): Promise<pg.QueryResult<Row>> {
    this.queries.push({ sql });
    if (sql.includes("rolsuper FROM pg_roles")) return this.result([{ isSuperuser: this.isSuperuser }] as unknown as Row[]);
    if (sql.includes("FROM public.bootstrap_access_binding")) return this.result([{ tokenId: "token-1" }] as unknown as Row[]);
    if (sql.includes("rolcanlogin AS \"canLogin\"")) return this.result([{ canLogin: this.roleCanLogin }] as unknown as Row[]);
    if (sql.includes("pg_stat_activity")) return this.result(Array.from({ length: this.activeBootstrapSessions }, (_, index) => ({ pid: index + 1 })) as unknown as Row[]);
    return this.result([] as Row[]);
  }

  public async connect(): Promise<pg.PoolClient> {
    return {
      query: this.query.bind(this),
      release: (): void => { this.released = true; }
    } as unknown as pg.PoolClient;
  }

  private result<Row extends pg.QueryResultRow>(rows: Row[]): pg.QueryResult<Row> {
    return { command: "SELECT", rowCount: rows.length, oid: 0, fields: [], rows };
  }
}
