import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { CompanyWorker } from "../src/worker/worker.js";

interface RecordedQuery {
  text: string;
  values: readonly unknown[] | undefined;
}

test("대표는 완료 Issue와 산출물이 모두 있을 때만 Project와 Goal을 집계 완료한다", async () => {
  const queries: RecordedQuery[] = [];
  const client = {
    async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<Row>> {
      queries.push({ text, values });
      if (text.includes("FROM projects project")) {
        return { rows: [{ id: "project-1", name: "테스트 프로젝트", goalId: "goal-1" }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      }
      if (text.includes("FROM goals goal")) {
        return { rows: [{ id: "goal-1", title: "테스트 목표" }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      }
      if (text.startsWith("UPDATE projects") || text.startsWith("UPDATE goals")) {
        return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      }
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<Row>;
    },
    release(): void {}
  };
  const pool = {
    async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(): Promise<pg.QueryResult<Row>> {
      return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<Row>;
    },
    async connect(): Promise<pg.PoolClient> {
      return client as unknown as pg.PoolClient;
    },
    async end(): Promise<void> {}
  };
  const reconcile = (CompanyWorker.prototype as unknown as {
    reconcileCompletedProjectsAndGoals(agent: { id: string }): Promise<void>;
  }).reconcileCompletedProjectsAndGoals;

  await reconcile.call({ pool }, { id: "executive-1" });

  const projectSelection = queries.find((query) => query.text.includes("FROM projects project"));
  const goalSelection = queries.find((query) => query.text.includes("FROM goals goal"));
  assert.ok(projectSelection?.text.includes("NOT EXISTS (SELECT 1 FROM issues issue WHERE issue.project_id = project.id AND issue.status <> 'done')"));
  assert.ok(projectSelection?.text.includes("EXISTS (SELECT 1 FROM work_products product JOIN issues issue ON issue.id = product.issue_id WHERE issue.project_id = project.id)"));
  assert.ok(projectSelection?.text.includes("FROM project_delivery_gates gate WHERE gate.project_id = project.id"));
  assert.ok(goalSelection?.text.includes("NOT EXISTS (SELECT 1 FROM issues issue WHERE issue.goal_id = goal.id AND issue.status <> 'done')"));
  assert.ok(goalSelection?.text.includes("EXISTS (SELECT 1 FROM work_products product JOIN issues issue ON issue.id = product.issue_id WHERE issue.goal_id = goal.id)"));
  assert.ok(goalSelection?.text.includes("JOIN project_delivery_gates gate ON gate.project_id = project.id"));
  assert.equal(queries.filter((query) => query.text.startsWith("UPDATE projects")).length, 1);
  assert.equal(queries.filter((query) => query.text.startsWith("UPDATE goals")).length, 1);
  assert.equal(queries.filter((query) => query.text.includes("'project.completed'")).length, 2);
  assert.equal(queries.filter((query) => query.text.includes("'goal.achieved'")).length, 2);
});
