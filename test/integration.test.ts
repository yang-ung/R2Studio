import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import test from "node:test";
import { COMPANY_ID } from "../src/server/db.js";
import { DeterministicRuntime, type LlmRuntime, type RuntimeInvocation, type RuntimeResult } from "../src/worker/runtime.js";
import { CompanyWorker } from "../src/worker/worker.js";

const apiBase = process.env.R2STUDIO_API_URL;
const databaseUrl = process.env.DATABASE_URL;
const reviewerAgentId = "00000000-0000-4000-8000-000000000013";

test("API와 PostgreSQL의 스킬 승인·직원 배정 흐름", { skip: !apiBase || !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  let skillId: string | undefined;
  try {
    const created = await request<{ id: string }>("/api/skills", "POST", { slug: `integration-${Date.now()}`, title: "Integration Skill", description: "API와 PostgreSQL 흐름을 검증하는 스킬입니다.", contentMarkdown: "# Integration Skill\n\n검증 절차", scope: "company", scopeRef: null });
    skillId = created.id;
    const approved = await request<{ status: string }>(`/api/skills/${skillId}/approve`, "POST", { decisionNote: "integration test" });
    assert.equal(approved.status, "approved");
    const assigned = await fetch(`${apiBase}/api/agents/00000000-0000-4000-8000-000000000012/skills/${skillId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ required: true, enabled: true }) });
    assert.equal(assigned.status, 204);
    const row = await pool.query("SELECT s.status, asa.required FROM skills s JOIN agent_skill_assignments asa ON asa.skill_id = s.id WHERE s.id = $1", [skillId]);
    assert.deepEqual(row.rows[0], { status: "approved", required: true });
  } finally {
    if (skillId) {
      await pool.query("DELETE FROM agent_skill_assignments WHERE skill_id = $1", [skillId]);
      await pool.query("DELETE FROM skills WHERE id = $1", [skillId]);
    }
    await pool.end();
  }
});

test("Wiki 범위·권위·만료와 스킬 버전은 영속적으로 분리된다", { skip: !apiBase || !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = Date.now();
  const path = `company/knowledge/integration-${suffix}`;
  const slug = `versioned-${suffix}`;
  let skillIds: string[] = [];
  try {
    await request("/api/wiki", "POST", { path, title: "범위 지정 문서", bodyMarkdown: "# 범위 지정 문서\n\n통합 검증에 사용하는 문서입니다.", category: "knowledge", scope: "agent", scopeRef: "builder", tags: ["integration", "worker"], authority: "decision", expiresAt: null, source: "human" });
    const wiki = await request<Array<{ path: string; scope: string; scopeRef: string; tags: string[]; authority: string }>>("/api/wiki", "GET", undefined);
    const savedPage = wiki.find((page) => page.path === path);
    assert.equal(savedPage?.scope, "agent");
    assert.equal(savedPage?.scopeRef, "builder");
    assert.deepEqual(savedPage?.tags, ["integration", "worker"]);
    assert.equal(savedPage?.authority, "decision");

    const first = await request<{ id: string; version: number }>("/api/skills", "POST", { slug, title: "버전 스킬", description: "버전이 분리되는지 확인하는 통합 스킬입니다.", contentMarkdown: "# v1\n\n첫 번째 버전의 검증 가능한 실행 절차입니다.", scope: "company", scopeRef: null });
    const second = await request<{ id: string; version: number }>("/api/skills", "POST", { slug, title: "버전 스킬", description: "두 번째 버전이 독립적으로 저장되는지 확인합니다.", contentMarkdown: "# v2\n\n두 번째 버전의 검증 가능한 실행 절차입니다.", scope: "company", scopeRef: null });
    skillIds = [first.id, second.id];
    assert.deepEqual([first.version, second.version], [1, 2]);
  } finally {
    await pool.query("DELETE FROM wiki_pages WHERE company_id = $1 AND path = $2", ["00000000-0000-4000-8000-000000000001", path]);
    if (skillIds.length) await pool.query("DELETE FROM skills WHERE id = ANY($1::uuid[])", [skillIds]);
    await pool.end();
  }
});

test("Worker heartbeat는 업무 상태와 체크포인트를 하나의 DB 흐름으로 저장한다", { skip: !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const builderId = "00000000-0000-4000-8000-000000000012";
  let taskId: string | undefined;
  const priorAgents = await pool.query<{ id: string; status: string; last_heartbeat_at: Date | null }>("SELECT id, status, last_heartbeat_at FROM agents WHERE company_id = $1", [COMPANY_ID]);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL WHERE id = $1", [builderId]);
    const created = await pool.query<{ id: string }>("INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority, requires_review) VALUES ($1, $2, $3, $4, $5, 1, false) RETURNING id", [COMPANY_ID, builderId, "Worker E2E 업무", "heartbeat가 체크포인트를 남기는지 검증한다.", "결정론적 실행을 시작한다."]);
    taskId = created.rows[0]?.id;
    assert.ok(taskId);
    const worker = new CompanyWorker(pool, new DeterministicRuntime());
    assert.equal(await worker.tick(), 1);
    const task = await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId]);
    const checkpoint = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM task_checkpoints WHERE task_id = $1", [taskId]);
    assert.equal(task.rows[0]?.status, "in_progress");
    assert.equal(checkpoint.rows[0]?.count, 1);
  } finally {
    if (taskId) {
      await pool.query("DELETE FROM heartbeat_runs WHERE task_id = $1", [taskId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    }
    for (const agent of priorAgents.rows) await pool.query("UPDATE agents SET status = $1, last_heartbeat_at = $2 WHERE id = $3", [agent.status, agent.last_heartbeat_at, agent.id]);
    await pool.end();
  }
});

test("Goal→Project→Issue 계층과 blocker 상태 전환 정책이 API에서 강제된다", { skip: !apiBase || !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = Date.now();
  let goalId: string | undefined; let projectId: string | undefined; let priorReviewerStatus: string | undefined; const issueIds: string[] = [];
  try {
    const reviewer = await pool.query<{ status: string }>("SELECT status FROM agents WHERE id = $1 AND company_id = $2", [reviewerAgentId, COMPANY_ID]);
    priorReviewerStatus = reviewer.rows[0]?.status;
    await pool.query("UPDATE agents SET status = 'active' WHERE id = $1", [reviewerAgentId]);
    const goal = await request<{ id: string }>("/api/goals", "POST", { title: `통합 목표 ${suffix}`, description: "목표에서 이슈까지의 실행 계층을 검증합니다.", acceptanceCriteria: ["연결 Issue 상태 전환이 검증된다"], ownerAgentId: null, parentGoalId: null, targetAt: null }); goalId = goal.id;
    const project = await request<{ id: string }>("/api/projects", "POST", { goalId, slug: `e2e-${suffix}`, name: "통합 프로젝트", description: "이슈와 의존성을 검증합니다.", workspacePath: null }); projectId = project.id;
    const invalidCriteria = await fetch(`${apiBase}/api/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "빈 기준 이슈", description: "수락 조건이 없는 이슈는 API에서 거부되어야 합니다.", acceptanceCriteria: [], priority: 3 }) });
    assert.equal(invalidCriteria.status, 400);
    await assert.rejects(pool.query("INSERT INTO issues (company_id, project_id, goal_id, identifier, title, description, acceptance_criteria, priority) VALUES ($1, $2, $3, $4, $5, $6, $7, 3)", [COMPANY_ID, projectId, goalId, `R2-EMPTY-${suffix}`, "빈 기준 DB 이슈", "DB 우회 입력도 수락 조건 없이 저장되면 안 됩니다.", JSON.stringify([])]), /issues_acceptance_criteria_nonempty/);
    const blocker = await request<{ id: string; statusVersion: number }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "차단 이슈", description: "후속 이슈가 시작되기 전에 완료되어야 합니다.", acceptanceCriteria: ["완료 상태"], priority: 1 });
    const blocked = await request<{ id: string; statusVersion: number }>("/api/issues", "POST", { goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "후속 이슈", description: "차단 이슈 완료 후 실행되어야 합니다.", acceptanceCriteria: ["in_progress 전환"], priority: 2 }); issueIds.push(blocker.id, blocked.id);
    assert.equal(blocker.statusVersion, 1); assert.equal(blocked.statusVersion, 1);
    const dependency = await fetch(`${apiBase}/api/issues/${blocked.id}/dependencies`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ blockerIssueId: blocker.id }) }); assert.equal(dependency.status, 204);
    const denied = await fetch(`${apiBase}/api/issues/${blocked.id}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "in_progress", expectedStatusVersion: blocked.statusVersion }) }); assert.equal(denied.status, 409);
    const readyForReview = await pool.query<{ statusVersion: number }>("UPDATE issues SET status = 'in_review', status_version = status_version + 1 WHERE id = $1 RETURNING status_version AS \"statusVersion\"", [blocker.id]);
    const approved = await request<{ status: string; statusVersion: number }>(`/api/issues/${blocker.id}/review`, "POST", { reviewerAgentId, decision: "approve", expectedStatusVersion: readyForReview.rows[0]?.statusVersion, comment: "독립 검토로 차단 이슈의 완료 근거를 확인했다." });
    assert.equal(approved.status, "done"); assert.equal(approved.statusVersion, 3);
    const started = await request<{ status: string; statusVersion: number }>(`/api/issues/${blocked.id}/status`, "PATCH", { status: "in_progress", expectedStatusVersion: blocked.statusVersion, comment: "실행 시작" }); assert.equal(started.status, "in_progress"); assert.equal(started.statusVersion, 2);
    await request(`/api/goals/${goalId}/status`, "PATCH", { status: "cancelled", comment: "종료 목표에 새 Issue를 만들지 않는 정책을 검증한다." });
    const rejectedIssue = await fetch(`${apiBase}/api/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goalId, projectId, parentIssueId: null, assigneeAgentId: null, title: "종료 목표에 추가", description: "완료된 목표에는 생성되면 안 되는 Issue입니다.", acceptanceCriteria: ["생성 거부"], priority: 3 }) }); assert.equal(rejectedIssue.status, 409);
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    if (projectId) await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    if (goalId) await pool.query("DELETE FROM goals WHERE id = $1", [goalId]);
    if (priorReviewerStatus) await pool.query("UPDATE agents SET status = $1 WHERE id = $2", [priorReviewerStatus, reviewerAgentId]);
    await pool.end();
  }
});

test("Issue 상태 API는 완료 우회와 stale update를 막고 Reviewer 결정을 감사한다", { skip: !apiBase || !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const issueIds: string[] = [];
  let priorReviewerStatus: string | undefined;
  try {
    const reviewer = await pool.query<{ status: string }>("SELECT status FROM agents WHERE id = $1 AND company_id = $2", [reviewerAgentId, COMPANY_ID]);
    priorReviewerStatus = reviewer.rows[0]?.status;
    await pool.query("UPDATE agents SET status = 'active' WHERE id = $1", [reviewerAgentId]);

    const primary = await request<{ id: string; status: string; statusVersion: number }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "상태 전이 API 검증", description: "일반 상태 API와 Reviewer 완료 경계를 검증합니다.", acceptanceCriteria: ["CAS 상태 전이가 검증된다"], priority: 3 });
    issueIds.push(primary.id);
    assert.equal(primary.status, "todo"); assert.equal(primary.statusVersion, 1);

    const missingVersion = await fetch(`${apiBase}/api/issues/${primary.id}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "in_progress" }) });
    assert.equal(missingVersion.status, 400);
    for (const restrictedStatus of ["done", "in_review", "needs_approval"] as const) {
      const forbidden: Response = await fetch(`${apiBase}/api/issues/${primary.id}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: restrictedStatus, expectedStatusVersion: primary.statusVersion }) });
      assert.equal(forbidden.status, 400);
    }

    const started = await request<{ status: string; statusVersion: number }>(`/api/issues/${primary.id}/status`, "PATCH", { status: "in_progress", expectedStatusVersion: primary.statusVersion, comment: "검증 가능한 구현을 시작한다." });
    assert.equal(started.status, "in_progress"); assert.equal(started.statusVersion, 2);
    const stale = await fetch(`${apiBase}/api/issues/${primary.id}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "blocked", expectedStatusVersion: primary.statusVersion }) });
    assert.equal(stale.status, 409);
    const invalidPath = await fetch(`${apiBase}/api/issues/${primary.id}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "todo", expectedStatusVersion: started.statusVersion }) });
    assert.equal(invalidPath.status, 409);
    const reviewBeforeReady = await fetch(`${apiBase}/api/issues/${primary.id}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewerAgentId, decision: "approve", expectedStatusVersion: started.statusVersion, comment: "리뷰 준비 전에는 완료할 수 없다." }) });
    assert.equal(reviewBeforeReady.status, 409);

    const approvedCandidate = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "Reviewer 승인 검증", description: "Reviewer 승인 경로와 감사 기록을 검증합니다.", acceptanceCriteria: ["승인으로 완료된다"], priority: 3 });
    issueIds.push(approvedCandidate.id);
    const approvedReady = await pool.query<{ statusVersion: number }>("UPDATE issues SET status = 'in_review', status_version = status_version + 1 WHERE id = $1 RETURNING status_version AS \"statusVersion\"", [approvedCandidate.id]);
    const nonReviewer = await fetch(`${apiBase}/api/issues/${approvedCandidate.id}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewerAgentId: "00000000-0000-4000-8000-000000000012", decision: "approve", expectedStatusVersion: approvedReady.rows[0]?.statusVersion, comment: "Builder는 자신의 완료를 승인할 수 없다." }) });
    assert.equal(nonReviewer.status, 409);
    const approved = await request<{ status: string; statusVersion: number }>(`/api/issues/${approvedCandidate.id}/review`, "POST", { reviewerAgentId, decision: "approve", expectedStatusVersion: approvedReady.rows[0]?.statusVersion, comment: "Reviewer가 산출물과 검증 근거를 독립 재현했다." });
    assert.equal(approved.status, "done"); assert.equal(approved.statusVersion, 3);
    const approvedState = await pool.query<{ status: string; statusVersion: number; closedAt: Date | null }>("SELECT status::text AS status, status_version AS \"statusVersion\", closed_at AS \"closedAt\" FROM issues WHERE id = $1", [approvedCandidate.id]);
    assert.equal(approvedState.rows[0]?.status, "done"); assert.equal(approvedState.rows[0]?.statusVersion, 3); assert.notEqual(approvedState.rows[0]?.closedAt, null);
    const reviewAudit = await pool.query<{ comments: number; events: number }>("SELECT (SELECT count(*)::int FROM issue_comments WHERE issue_id = $1 AND actor_id = $2 AND actor_type = 'agent') AS comments, (SELECT count(*)::int FROM activity_events WHERE issue_id = $1 AND actor_id = $2 AND event_type = 'issue.review.approved') AS events", [approvedCandidate.id, reviewerAgentId]);
    assert.equal(reviewAudit.rows[0]?.comments, 1); assert.equal(reviewAudit.rows[0]?.events, 1);
    const staleReview = await fetch(`${apiBase}/api/issues/${approvedCandidate.id}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewerAgentId, decision: "reject", expectedStatusVersion: approvedReady.rows[0]?.statusVersion, comment: "이미 처리된 리뷰를 다시 결정할 수 없다." }) });
    assert.equal(staleReview.status, 409);

    const rejectedCandidate = await request<{ id: string }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "Reviewer 반려 검증", description: "Reviewer 반려 경로와 열린 상태 복귀를 검증합니다.", acceptanceCriteria: ["반려로 차단된다"], priority: 3 });
    issueIds.push(rejectedCandidate.id);
    const rejectedReady = await pool.query<{ statusVersion: number }>("UPDATE issues SET status = 'in_review', status_version = status_version + 1 WHERE id = $1 RETURNING status_version AS \"statusVersion\"", [rejectedCandidate.id]);
    const rejected = await request<{ status: string; statusVersion: number }>(`/api/issues/${rejectedCandidate.id}/review`, "POST", { reviewerAgentId, decision: "reject", expectedStatusVersion: rejectedReady.rows[0]?.statusVersion, comment: "독립 검토에서 미충족 수락 조건을 확인했다." });
    assert.equal(rejected.status, "blocked"); assert.equal(rejected.statusVersion, 3);
    const rejectedState = await pool.query<{ status: string; closedAt: Date | null }>("SELECT status::text AS status, closed_at AS \"closedAt\" FROM issues WHERE id = $1", [rejectedCandidate.id]);
    assert.equal(rejectedState.rows[0]?.status, "blocked"); assert.equal(rejectedState.rows[0]?.closedAt, null);

    const raceCandidate = await request<{ id: string; statusVersion: number }>("/api/issues", "POST", { projectId: null, goalId: null, parentIssueId: null, assigneeAgentId: null, title: "병렬 상태 갱신 검증", description: "동일 버전의 병렬 상태 변경이 하나만 적용되는지 검증합니다.", acceptanceCriteria: ["CAS 충돌이 거부된다"], priority: 3 });
    issueIds.push(raceCandidate.id);
    const raceResponses = await Promise.all(["in_progress", "blocked"].map((status) => fetch(`${apiBase}/api/issues/${raceCandidate.id}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status, expectedStatusVersion: raceCandidate.statusVersion }) })));
    assert.deepEqual(raceResponses.map((response) => response.status).sort(), [200, 409]);
    const raceState = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [raceCandidate.id]);
    assert.equal(raceState.rows[0]?.statusVersion, 2); assert.ok(["in_progress", "blocked"].includes(raceState.rows[0]?.status ?? ""));
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    if (priorReviewerStatus) await pool.query("UPDATE agents SET status = $1 WHERE id = $2", [priorReviewerStatus, reviewerAgentId]);
    await pool.end();
  }
});

test("동시 Issue 생성은 PostgreSQL sequence로 고유 identifier를 만든다", { skip: !apiBase || !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = Date.now();
  let goalId: string | undefined;
  let projectId: string | undefined;
  const issueIds: string[] = [];
  try {
    const goal = await request<{ id: string }>("/api/goals", "POST", { title: `동시성 목표 ${suffix}`, description: "병렬 Issue 생성의 identifier 충돌을 검증합니다.", acceptanceCriteria: ["모든 Issue가 고유 identifier를 가진다"], ownerAgentId: null, parentGoalId: null, targetAt: null });
    goalId = goal.id;
    const project = await request<{ id: string }>("/api/projects", "POST", { goalId, slug: `concurrency-${suffix}`, name: "동시성 프로젝트", description: "Issue sequence를 검증합니다.", workspacePath: null });
    projectId = project.id;

    const created = await Promise.all(Array.from({ length: 20 }, (_, index) => request<{ id: string; identifier: string }>("/api/issues", "POST", {
      goalId,
      projectId,
      parentIssueId: null,
      assigneeAgentId: null,
      title: `병렬 Issue ${index}`,
      description: "PostgreSQL sequence가 동시 요청마다 고유한 identifier를 생성하는지 검증합니다.",
      acceptanceCriteria: ["고유 identifier가 반환된다"],
      priority: 3
    })));
    issueIds.push(...created.map((issue) => issue.id));

    const identifiers = created.map((issue) => issue.identifier);
    assert.equal(new Set(identifiers).size, created.length);
    assert.equal(identifiers.every((identifier) => /^R2-\d+$/.test(identifier)), true);
  } finally {
    if (issueIds.length) await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    if (projectId) await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    if (goalId) await pool.query("DELETE FROM goals WHERE id = $1", [goalId]);
    await pool.end();
  }
});

test("Worker는 Paperclip식 Issue를 우선 checkout하고 checkpoint와 activity를 남긴다", { skip: !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const builderId = "00000000-0000-4000-8000-000000000012";
  let issueId: string | undefined;
  const priorAgents = await pool.query<{ id: string; status: string; last_heartbeat_at: Date | null }>("SELECT id, status, last_heartbeat_at FROM agents WHERE company_id = $1", [COMPANY_ID]);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL WHERE id = $1", [builderId]);
    const created = await pool.query<{ id: string }>("INSERT INTO issues (company_id, project_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority) VALUES ($1, $2, $3, $4, $5, $6, $7, 1) RETURNING id", [COMPANY_ID, "00000000-0000-4000-8000-000000000301", builderId, `R2-WORKER-${Date.now()}`, "Issue Worker E2E", "Worker가 Issue 실행을 우선하는지 검증한다.", JSON.stringify(["checkpoint가 생성된다"])]);
    issueId = created.rows[0]?.id; assert.ok(issueId);
    const worker = new CompanyWorker(pool, new DeterministicRuntime());
    assert.equal(await worker.tick(), 1);
    const issue = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issueId]);
    const checkpoint = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_checkpoints WHERE issue_id = $1", [issueId]);
    const activity = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.heartbeat.updated'", [issueId]);
    assert.equal(issue.rows[0]?.status, "in_progress"); assert.equal(issue.rows[0]?.statusVersion, 2); assert.equal(checkpoint.rows[0]?.count, 1); assert.equal(activity.rows[0]?.count, 1);
  } finally {
    if (issueId) { await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = $1", [issueId]); await pool.query("DELETE FROM issues WHERE id = $1", [issueId]); }
    for (const agent of priorAgents.rows) await pool.query("UPDATE agents SET status = $1, last_heartbeat_at = $2 WHERE id = $3", [agent.status, agent.last_heartbeat_at, agent.id]);
    await pool.end();
  }
});

test("Worker evidence gate는 local artifact가 있는 done과 in_review 요청만 review로 전환한다", { skip: !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const builderId = "00000000-0000-4000-8000-000000000012";
  const workspace = await mkdtemp(join(tmpdir(), "r2studio-worker-evidence-"));
  const report = join(workspace, "report.md");
  const prior = await pool.query<{ id: string; status: string; lastHeartbeatAt: Date | null; workspacePath: string | null }>("SELECT id, status, last_heartbeat_at AS \"lastHeartbeatAt\", workspace_path AS \"workspacePath\" FROM agents WHERE company_id = $1", [COMPANY_ID]);
  const issueIds: string[] = [];

  class FixedRuntime implements LlmRuntime {
    public constructor(private readonly requestedStatus: "done" | "in_progress" | "in_review" | "needs_approval", private readonly checkpoint: RuntimeResult["checkpoint"]) {}

    public async run(_input: RuntimeInvocation): Promise<RuntimeResult> {
      return { summary: "evidence gate integration", taskPatch: { status: this.requestedStatus, nextAction: "review" }, checkpoint: this.checkpoint };
    }
  }

  try {
    await writeFile(report, "verified report", "utf8");
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]);
    await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL, workspace_path = $2 WHERE id = $1", [builderId, workspace]);

    for (const [suffix, initialStatus, requestedStatus, artifacts, verification, expected, expectedStatusVersion] of [
      ["done-local", "todo", "done", [report], ["criterion one", "criterion two"], "in_review", 2],
      ["review-local", "todo", "in_review", [report], ["criterion one", "criterion two"], "in_review", 2],
      ["remote-url", "todo", "done", ["https://example.com/report"], ["criterion one", "criterion two"], "blocked", 2],
      ["missing-evidence", "todo", "done", [], [], "blocked", 2],
      ["approval-unimplemented", "todo", "needs_approval", [report], ["criterion one", "criterion two"], "blocked", 2],
      ["no-op-in-progress", "in_progress", "in_progress", [], [], "in_progress", 1]
    ] as const) {
      const created = await pool.query<{ id: string }>("INSERT INTO issues (company_id, project_id, assignee_agent_id, identifier, title, description, acceptance_criteria, status, priority) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::task_status, 1) RETURNING id", [COMPANY_ID, "00000000-0000-4000-8000-000000000301", builderId, `R2-EVIDENCE-${suffix}-${Date.now()}`, "Evidence gate", "Worker 완료 상태 전이를 검증한다.", JSON.stringify(["criterion one", "criterion two"]), initialStatus]);
      const issueId = created.rows[0]?.id;
      assert.ok(issueId);
      issueIds.push(issueId);
      await pool.query("UPDATE agents SET last_heartbeat_at = NULL WHERE id = $1", [builderId]);
      await new CompanyWorker(pool, new FixedRuntime(requestedStatus, { artifacts: [...artifacts], verification: [...verification], blockers: [], nextAction: "review" })).tick();
      const status = await pool.query<{ status: string; statusVersion: number }>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1", [issueId]);
      const activity = await pool.query<{ payload: { status: string } }>("SELECT payload FROM activity_events WHERE issue_id = $1 AND event_type = 'issue.heartbeat.updated' ORDER BY created_at DESC LIMIT 1", [issueId]);
      assert.equal(status.rows[0]?.status, expected); assert.equal(status.rows[0]?.statusVersion, expectedStatusVersion); assert.equal(activity.rows[0]?.payload.status, expected);
    }
  } finally {
    if (issueIds.length) {
      await pool.query("DELETE FROM heartbeat_runs WHERE issue_id = ANY($1::uuid[])", [issueIds]);
      await pool.query("DELETE FROM issues WHERE id = ANY($1::uuid[])", [issueIds]);
    }
    for (const agent of prior.rows) await pool.query("UPDATE agents SET status = $1, last_heartbeat_at = $2, workspace_path = $3 WHERE id = $4", [agent.status, agent.lastHeartbeatAt, agent.workspacePath, agent.id]);
    await rm(workspace, { recursive: true, force: true });
    await pool.end();
  }
});

test("할당 업무가 없는 직원은 LLM 실행을 만들지 않고 idle heartbeat만 남긴다", { skip: !databaseUrl }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl }); const builderId = "00000000-0000-4000-8000-000000000012";
  const prior = await pool.query<{ id: string; status: string; last_heartbeat_at: Date | null }>("SELECT id, status, last_heartbeat_at FROM agents WHERE company_id = $1", [COMPANY_ID]);
  try {
    await pool.query("UPDATE agents SET status = 'paused' WHERE company_id = $1", [COMPANY_ID]); await pool.query("UPDATE agents SET status = 'active', last_heartbeat_at = NULL WHERE id = $1", [builderId]);
    const before = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE agent_id = $1", [builderId]);
    assert.equal(await new CompanyWorker(pool, new DeterministicRuntime()).tick(), 1);
    const after = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM heartbeat_runs WHERE agent_id = $1", [builderId]);
    assert.equal(after.rows[0]?.count, before.rows[0]?.count);
  } finally { for (const agent of prior.rows) await pool.query("UPDATE agents SET status = $1, last_heartbeat_at = $2 WHERE id = $3", [agent.status, agent.last_heartbeat_at, agent.id]); await pool.end(); }
});

async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error(`API ${method} ${path}: ${response.status}`);
  return response.json() as Promise<T>;
}
