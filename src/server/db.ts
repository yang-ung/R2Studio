import pg from "pg";
import { redactValue } from "../shared/redaction.js";

export const COMPANY_ID = "00000000-0000-4000-8000-000000000001";

export function createPool(): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL이 필요합니다.");
  const pool = new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
  attachDatabasePoolErrorHandler(pool);
  return pool;
}

/**
 * pg는 유휴 연결의 오류를 EventEmitter `error`로 전달한다. listener가 없으면
 * DB 재시작 같은 일시 장애가 Node 프로세스 종료로 승격되므로, 다음 tick/retry가
 * 새 연결을 만들 수 있도록 프로세스 경계에서만 기록한다.
 */
export function attachDatabasePoolErrorHandler(pool: pg.Pool): void {
  pool.on("error", (error: Error) => {
    const code = typeof (error as NodeJS.ErrnoException).code === "string"
      ? (error as NodeJS.ErrnoException).code
      : undefined;
    console.error("database pool idle client error", redactValue({ code, message: error.message }));
  });
}

export async function withTransaction<T>(pool: pg.Pool, action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let begun = false;
  try {
    await client.query("BEGIN");
    begun = true;
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    if (begun) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError: unknown) {
        // 최초 DB 오류가 복구 오류에 가려지면 scheduler의 transient 판단과 incident 분석이 왜곡된다.
        console.error("database transaction rollback failed", redactValue(rollbackError));
      }
    }
    throw error;
  } finally { client.release(); }
}
