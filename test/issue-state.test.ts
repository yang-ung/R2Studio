import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { canTransitionIssue, IssueTransitionError, issueStatuses, transitionIssue, type IssueStatus, type IssueTransitionActor } from "../src/server/issue-state.js";

const allowedTransitions: Record<IssueTransitionActor, Partial<Record<IssueStatus, readonly IssueStatus[]>>> = {
  operator: {
    todo: ["in_progress", "blocked", "failed"],
    in_progress: ["blocked", "failed"],
    blocked: ["todo", "in_progress", "failed"],
    failed: ["todo"]
  },
  worker: {
    todo: ["in_progress", "blocked", "in_review", "failed"],
    in_progress: ["blocked", "in_review", "failed"]
  },
  reviewer: {
    in_review: ["done", "blocked"]
  }
};

interface RecordedQuery {
  sql: string;
  values: readonly unknown[] | undefined;
}

interface FakeIssueClientOptions {
  current?: { status: IssueStatus; statusVersion: number };
  blockers?: number;
  updateSucceeds?: boolean;
}

class FakeIssueClient {
  public readonly queries: RecordedQuery[] = [];

  public constructor(private readonly options: FakeIssueClientOptions) {}

  public async query<T extends Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<{ rows: T[] }> {
    this.queries.push({ sql, values });
    if (sql.startsWith("SELECT status::text")) return { rows: this.options.current ? [this.options.current as unknown as T] : [] };
    if (sql.startsWith("SELECT count(*)")) return { rows: [{ count: this.options.blockers ?? 0 } as unknown as T] };
    if (sql.startsWith("UPDATE issues")) {
      if (this.options.updateSucceeds === false) return { rows: [] };
      const targetStatus = values?.[0] as IssueStatus;
      return {
        rows: [{
          id: "issue-1",
          identifier: "R2-1",
          status: targetStatus,
          statusVersion: (this.options.current?.statusVersion ?? 0) + 1
        } as unknown as T]
      };
    }
    throw new Error(`예상하지 못한 query: ${sql}`);
  }
}

function asPoolClient(client: FakeIssueClient): pg.PoolClient {
  return client as unknown as pg.PoolClient;
}

async function assertTransitionError(action: Promise<unknown>, statusCode: 404 | 409): Promise<void> {
  await assert.rejects(action, (error: unknown) => error instanceof IssueTransitionError && error.statusCode === statusCode);
}

test("Issue 상태 전이표는 역할별 완료 경로와 terminal 상태를 분리한다", () => {
  const actors: IssueTransitionActor[] = ["operator", "worker", "reviewer"];
  for (const actor of actors) {
    for (const from of issueStatuses) {
      for (const to of issueStatuses) {
        const expected = allowedTransitions[actor][from]?.includes(to) ?? false;
        assert.equal(canTransitionIssue(actor, from, to), expected, `${actor}: ${from} -> ${to}`);
      }
    }
  }

  assert.equal(canTransitionIssue("operator", "in_progress", "done"), false);
  assert.equal(canTransitionIssue("worker", "in_progress", "done"), false);
  assert.equal(canTransitionIssue("reviewer", "in_review", "done"), true);
  assert.equal(canTransitionIssue("reviewer", "done", "todo"), false);
});

test("중앙 Issue 전이는 dependency 검사와 CAS 조건을 같은 정책으로 적용한다", async () => {
  const client = new FakeIssueClient({ current: { status: "todo", statusVersion: 7 } });

  const result = await transitionIssue(asPoolClient(client), {
    issueId: "issue-1",
    companyId: "company-1",
    actor: "worker",
    expectedStatusVersion: 7,
    targetStatus: "in_review"
  });

  assert.deepEqual(result, { id: "issue-1", identifier: "R2-1", status: "in_review", statusVersion: 8 });
  assert.equal(client.queries.length, 3);
  assert.equal(client.queries[1]?.sql.startsWith("SELECT count(*)"), true);
  const update = client.queries[2];
  assert.ok(update?.sql.includes("company_id = $3"));
  assert.ok(update?.sql.includes("status = $4::task_status"));
  assert.ok(update?.sql.includes("status_version = $5"));
  assert.deepEqual(update?.values, ["in_review", "issue-1", "company-1", "todo", 7]);
});

test("중앙 Issue 전이는 존재하지 않음·stale version·경로 위반에서 상태를 쓰지 않는다", async () => {
  const missing = new FakeIssueClient({});
  await assertTransitionError(transitionIssue(asPoolClient(missing), { issueId: "issue-1", companyId: "company-1", actor: "operator", expectedStatusVersion: 1, targetStatus: "in_progress" }), 404);
  assert.equal(missing.queries.length, 1);

  const stale = new FakeIssueClient({ current: { status: "todo", statusVersion: 2 } });
  await assertTransitionError(transitionIssue(asPoolClient(stale), { issueId: "issue-1", companyId: "company-1", actor: "operator", expectedStatusVersion: 1, targetStatus: "in_progress" }), 409);
  assert.equal(stale.queries.length, 1);

  const invalidPath = new FakeIssueClient({ current: { status: "in_progress", statusVersion: 2 } });
  await assertTransitionError(transitionIssue(asPoolClient(invalidPath), { issueId: "issue-1", companyId: "company-1", actor: "operator", expectedStatusVersion: 2, targetStatus: "done" }), 409);
  assert.equal(invalidPath.queries.length, 1);
});

test("중앙 Issue 전이는 열린 dependency와 경쟁 갱신을 CAS 충돌로 거부한다", async () => {
  const blocked = new FakeIssueClient({ current: { status: "todo", statusVersion: 1 }, blockers: 1 });
  await assertTransitionError(transitionIssue(asPoolClient(blocked), { issueId: "issue-1", companyId: "company-1", actor: "operator", expectedStatusVersion: 1, targetStatus: "in_progress" }), 409);
  assert.equal(blocked.queries.length, 2);

  const raced = new FakeIssueClient({ current: { status: "todo", statusVersion: 1 }, updateSucceeds: false });
  await assertTransitionError(transitionIssue(asPoolClient(raced), { issueId: "issue-1", companyId: "company-1", actor: "operator", expectedStatusVersion: 1, targetStatus: "in_progress" }), 409);
  assert.equal(raced.queries.length, 3);
});
