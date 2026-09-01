import assert from "node:assert/strict";
import test from "node:test";
import type pg from "pg";
import { CompanyWorker } from "../src/worker/worker.js";

interface RecordedQuery {
  text: string;
  values: readonly unknown[] | undefined;
}

test("대표 생산 루프는 웹 게임 QA Issue를 만들고 게이트를 실행 상태로 전이한다", async () => {
  const queries: RecordedQuery[] = [];
  const client = {
    async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<Row>> {
      queries.push({ text, values });
      if (text.includes("gate.status IN ('running', 'blocked')")) return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<Row>;
      if (text.includes("gate.status = 'blocked'")) return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<Row>;
      if (text.includes("gate.status = 'running'")) return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<Row>;
      if (text.includes("gate.status = 'pending'")) return { rows: [{ projectId: "project-1", projectSlug: "tetris", projectName: "테트리스", goalId: "goal-1", assigneeId: "designer-1", assigneeName: "Mina", assigneeRole: "Game Designer" }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      if (text.includes("nextval('issue_identifier_sequence')")) return { rows: [{ next: "9005" }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      if (text.startsWith("INSERT INTO issues")) return { rows: [{ id: "qa-issue-1", identifier: "R2-9005", criteriaRevision: 1, executionContractRevision: 1 }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      if (text.startsWith("INSERT INTO issue_execution_contracts")) return { rows: [{ createdAt: new Date("2026-09-01T00:00:00.000Z") }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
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
  const productionLoop = (CompanyWorker.prototype as unknown as {
    runExecutiveProductionLoop(agent: { id: string }): Promise<void>;
  }).runExecutiveProductionLoop;

  await productionLoop.call({ pool }, { id: "executive-1" });

  const issueInsert = queries.find((query) => query.text.startsWith("INSERT INTO issues"));
  assert.ok(issueInsert);
  assert.match(String(issueInsert.values?.[5]), /^\[게임 플레이 QA\]/);
  assert.match(String(issueInsert.values?.[6]), /## 실행 환경/);
  assert.match(String(issueInsert.values?.[6]), /gameplay-qa-scenario\.json/);
  const criteriaInserts = queries.filter((query) => query.text.startsWith("INSERT INTO issue_acceptance_criteria"));
  assert.equal(criteriaInserts.length, 4);
  assert.deepEqual(criteriaInserts.map((query) => query.values?.[2]), [
    "gameplay-qa-scenario",
    "gameplay-qa-evidence",
    "gameplay-qa-screenshot",
    "gameplay-qa-report"
  ]);
  const gateUpdate = queries.find((query) => query.text.startsWith("UPDATE project_delivery_gates SET status = 'running'"));
  assert.deepEqual(gateUpdate?.values, ["qa-issue-1", "project-1", "00000000-0000-4000-8000-000000000001"]);
});

test("대표 완료 집계는 미통과 납품 게이트가 있는 Project를 완료로 올리지 않는다", () => {
  const source = CompanyWorker.prototype["reconcileCompletedProjectsAndGoals"].toString();
  assert.match(source, /project_delivery_gates gate WHERE gate\.project_id = project\.id/);
  assert.match(source, /gate\.status <> 'passed'/);
});

test("대표 생산 루프는 구현 완료 뒤 독립 웹 UI QA Issue에 세 viewport evidence를 강제한다", async () => {
  const queries: RecordedQuery[] = [];
  const client = {
    async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<Row>> {
      queries.push({ text, values });
      if (text.includes("gate.kind = 'web_ui_qa' AND gate.status = 'running'")) return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<Row>;
      if (text.includes("gate.kind = 'web_ui_qa' AND gate.status = 'pending'")) return { rows: [{ projectId: "project-1", projectName: "운영 콘솔", goalId: "goal-1", assigneeId: "finish-gate-1", assigneeName: "Iris", assigneeRole: "UI Finish-Gate Reviewer" }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      if (text.includes("nextval('issue_identifier_sequence')")) return { rows: [{ next: "9006" }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      if (text.startsWith("INSERT INTO issues")) return { rows: [{ id: "ui-qa-issue-1", identifier: "R2-9006", criteriaRevision: 1, executionContractRevision: 1 }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      if (text.startsWith("INSERT INTO issue_execution_contracts")) return { rows: [{ createdAt: new Date("2026-09-02T00:00:00.000Z") }], rowCount: 1 } as unknown as pg.QueryResult<Row>;
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<Row>;
    }, release(): void {}
  };
  const pool = { async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(): Promise<pg.QueryResult<Row>> { return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<Row>; }, async connect(): Promise<pg.PoolClient> { return client as unknown as pg.PoolClient; }, async end(): Promise<void> {} };
  const productionLoop = (CompanyWorker.prototype as unknown as { runExecutiveWebUiQualityLoop(agent: { id: string }): Promise<void> }).runExecutiveWebUiQualityLoop;
  await productionLoop.call({ pool }, { id: "executive-1" });
  const issueInsert = queries.find((query) => query.text.startsWith("INSERT INTO issues"));
  assert.match(String(issueInsert?.values?.[5]), /^\[웹 UI 디자인 QA\]/);
  assert.match(String(issueInsert?.values?.[6]), /1440·768·390/);
  assert.deepEqual(queries.filter((query) => query.text.startsWith("INSERT INTO issue_acceptance_criteria")).map((query) => query.values?.[2]), ["web-ui-qa-scenario", "web-ui-qa-evidence", "web-ui-qa-desktop", "web-ui-qa-tablet", "web-ui-qa-mobile", "web-ui-qa-report"]);
  assert.deepEqual(queries.find((query) => query.text.startsWith("UPDATE project_delivery_gates SET status = 'running', qa_issue_id"))?.values, ["ui-qa-issue-1", "project-1", "00000000-0000-4000-8000-000000000001"]);
});
