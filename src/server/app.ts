import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { contextualDatabasePool, runWithDatabaseContext, withTransaction, type DatabasePool, type DatabaseQueryable } from "./db.js";
import { authenticateRequest, AuthenticationError, AuthorizationError, BadRequestError, type AuthenticatedRequest, type CompanyMembershipRole } from "./auth.js";
import { executionContractForResponse, executionContractInputSchema, insertIssueExecutionContract } from "./issue-execution-contract.js";
import { clearIssueReviewSource, hasCurrentPinnedReviewerVerificationBatch, insertIssueCriteria } from "./issue-verification.js";
import { IssueTransitionError, transitionIssue } from "./issue-state.js";
import { criteriaFromInput, issueAcceptanceCriteriaInputSchema, listVerifierCatalog } from "../worker/verifiers.js";
import { DEFAULT_WORKSPACE_ROOT_KEY, WorkspacePolicyError, ensureWorkspaceReference, loadWorkspaceRoots, validateWorkspaceReference, type WorkspaceReference } from "../worker/workspace-policy.js";
import { redactText, redactValue } from "../shared/redaction.js";
import { inspectApiReadiness, type ApiReadinessConfig } from "./readiness.js";
import { createBoundedRateLimitMiddleware, createCorsAllowlistMiddleware, loadApiEdgeSecurityConfig, type ApiEdgeSecurityConfig } from "./edge-security.js";
import { unconfiguredApiRuntimeConfig } from "./runtime-config.js";
import { promptProfileContentSha256, type PromptProfileStatus } from "../shared/prompt-profile.js";
import { createCompanyPlan, PlannerUnavailableError, type PlannerAgent } from "./company-planner.js";
import { listAgencyAgentTemplates, loadAgencyAgentTemplate } from "./agency-agent-library.js";
import { curatedSkillSlugsForRole } from "./curated-skills.js";

const taskInput = z.object({
  title: z.string().min(3).max(180),
  objective: z.string().min(5).max(5_000),
  nextAction: z.string().min(3).max(1_000),
  ownerAgentId: z.string().uuid().nullable(),
  priority: z.number().int().min(1).max(5).default(3)
});
const wikiInput = z.object({
  path: z.string().regex(/^[a-z0-9][a-z0-9/_-]*$/),
  title: z.string().min(2).max(180),
  bodyMarkdown: z.string().min(10).max(50_000),
  category: z.enum(["charter", "policy", "project", "agent", "knowledge", "decision"]),
  scope: z.enum(["company", "department", "agent", "project"]).default("company"),
  scopeRef: z.string().max(100).nullable().default(null),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
  authority: z.enum(["policy", "decision", "learned", "reference"]).default("reference"),
  expiresAt: z.string().datetime().nullable().default(null),
  source: z.enum(["human", "approved_agent", "import"]).default("human")
});
const taskStatusInput = z.object({ status: z.enum(["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed"]), nextAction: z.string().min(3).max(1_000) });
const decisionInput = z.object({ decisionNote: z.string().min(3).max(2_000) });
const skillInput = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), title: z.string().min(3).max(180), description: z.string().min(10).max(1_000), contentMarkdown: z.string().min(20).max(50_000), scope: z.enum(["company", "department", "agent", "project"]), scopeRef: z.string().max(100).nullable() });
const agentPolicyInput = z.object({ runtimeType: z.enum(["deterministic", "openai_responses", "codex_cli", "http"]), model: z.string().max(120).nullable(), heartbeatMode: z.enum(["task_assigned", "executive"]), wakeIntervalSeconds: z.number().int().min(60).max(86_400), maxRuntimeSeconds: z.number().int().min(30).max(7_200), maxMonthlyCents: z.number().int().min(0), estimatedRunCents: z.number().int().min(0).max(1_000_000), allowedTools: z.array(z.enum(["filesystem", "git", "test", "web"])).max(8), status: z.enum(["active", "paused"]), workspace: z.unknown().nullable().optional() });
const agentHireInput = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), name: z.string().trim().min(2).max(180), templateSlug: z.string().trim().min(3).max(500), runtimeType: z.enum(["deterministic", "openai_responses", "codex_cli", "http"]).default("codex_cli"), model: z.string().trim().max(120).nullable().default(null) }).strict();
const collaborationHandoffInput = z.object({ issueId: z.string().uuid(), fromAgentId: z.string().uuid(), toAgentId: z.string().uuid(), kind: z.enum(["review", "reuse", "consultation"]), message: z.string().trim().min(3).max(2_000) }).strict();
const collaborationHandoffStatusInput = z.object({ status: z.enum(["accepted", "completed", "cancelled"]) }).strict();
const inboxReceiptStatusInput = z.object({ status: z.enum(["delivered", "acknowledged", "acted", "expired", "cancelled"]), expectedStatusVersion: z.number().int().min(1) }).strict();
const learningProposalInput = z.object({ issueId: z.string().uuid(), sourceAgentId: z.string().uuid().nullable().default(null), heartbeatRunId: z.string().uuid().nullable().default(null), verificationRunId: z.string().uuid(), executionContractRevision: z.number().int().min(1), executionContractDigest: z.string().regex(/^[0-9a-f]{64}$/), targetKind: z.enum(["memory", "prompt_profile", "skill", "subagent_spec"]), scope: z.enum(["issue", "project", "company"]), title: z.string().trim().min(3).max(180), rationale: z.string().trim().min(10).max(5_000), expectedOutcome: z.string().trim().min(10).max(2_000), payload: z.record(z.string(), z.unknown()) }).strict();
const learningMemoryPayload = z.object({ claim: z.string().min(10).max(5_000), evidence: z.string().min(5).max(5_000), reuseWhen: z.string().min(5).max(2_000), confidence: z.number().min(0).max(1), visibility: z.enum(["personal", "shared"]).default("shared") }).strict();
const learningPromptProfilePayload = z.object({ targetAgentSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), roleTemplateName: z.string().min(2).max(120), roleTemplateMarkdown: z.string().min(10).max(50_000), agentOverlayMarkdown: z.string().max(50_000).default("") }).strict();
const learningSkillPayload = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), description: z.string().min(10).max(1_000), contentMarkdown: z.string().min(20).max(50_000), scopeRef: z.string().max(100).nullable().default(null), targetAgentSlugs: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/)).min(1).max(12) }).strict();
const learningSubagentPayload = z.object({ targetAgentSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), instructionsMarkdown: z.string().min(20).max(50_000), invocationWhen: z.string().min(10).max(2_000) }).strict();
const promptProfileInput = z.object({
  roleTemplateName: z.string().trim().min(2).max(120),
  roleTemplateMarkdown: z.string().trim().min(10).max(50_000),
  agentOverlayMarkdown: z.string().trim().max(50_000).default("")
});
const goalInput = z.object({ title: z.string().min(3).max(180), description: z.string().min(10).max(5_000), acceptanceCriteria: z.array(z.string().min(3).max(1_000)).min(1).max(30), ownerAgentId: z.string().uuid().nullable().default(null), parentGoalId: z.string().uuid().nullable().default(null), targetAt: z.string().datetime().nullable().default(null) });
const projectInput = z.object({ goalId: z.string().uuid().nullable().default(null), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), name: z.string().min(3).max(180), description: z.string().max(5_000).default(""), deliveryProfile: z.enum(["standard", "web_game", "web_app"]).default("standard"), engineProfile: z.enum(["auto", "vanilla_canvas", "phaser_2d", "godot_2d", "unity_3d"]).default("auto"), workspace: z.unknown().nullable().default(null) }).strict();
const issueInput = z.object({ projectId: z.string().uuid().nullable().default(null), goalId: z.string().uuid().nullable().default(null), parentIssueId: z.string().uuid().nullable().default(null), assigneeAgentId: z.string().uuid().nullable().default(null), title: z.string().min(3).max(180), description: z.string().min(10).max(10_000), acceptanceCriteria: issueAcceptanceCriteriaInputSchema, executionContract: executionContractInputSchema, priority: z.number().int().min(1).max(5).default(3) });
const issueCriteriaUpdateInput = z.object({ acceptanceCriteria: issueAcceptanceCriteriaInputSchema, expectedStatusVersion: z.number().int().min(1), comment: z.string().min(3).max(5_000).optional() });
const issueExecutionContractUpdateInput = z.object({ executionContract: executionContractInputSchema, expectedStatusVersion: z.number().int().min(1), comment: z.string().min(3).max(5_000).optional() });
const issueStatusInput = z.object({ status: z.enum(["todo", "in_progress", "blocked", "failed", "paused", "cancelled"]), expectedStatusVersion: z.number().int().min(1), comment: z.string().min(3).max(5_000).optional() });
const issueReviewInput = z.object({ decision: z.enum(["approve", "reject"]), expectedStatusVersion: z.number().int().min(1), comment: z.string().min(3).max(5_000) }).strict();
const issueCommentInput = z.object({ bodyMarkdown: z.string().trim().min(1).max(5_000) }).strict();
const gameplayQaDecisionInput = z.object({ decisionNote: z.string().trim().min(10).max(2_000) }).strict();
const goalStatusInput = z.object({ status: z.enum(["draft", "active", "paused", "achieved", "cancelled"]), comment: z.string().min(3).max(5_000) });
const companyCommandInput = z.object({ instruction: z.string().trim().min(10).max(5_000) }).strict();

type PipelineStageKey = "planning" | "implementation" | "verification" | "release" | "work" | "gameplay_qa" | "web_ui_qa";
type PipelineIssueRow = {
  id: string;
  identifier: string;
  parentIssueId: string | null;
  title: string;
  status: string;
  assigneeName: string | null;
  assigneeRole: string | null;
  createdAt: string;
  runCount: number;
  verificationRunCount: number;
  passedVerificationRunCount: number;
  workProductCount: number;
  meetingCount: number;
  handoffCount: number;
  latestVerificationOutcome: string | null;
};

const gameProjectPattern = /(?:game|게임|테트리스|tetris|로그라이크|roguelite)/iu;
const gameplayQaPattern = /(?:게임\s*플레이\s*QA|플레이\s*테스트|gameplay\s*qa|playtest)/iu;
const webUiQaPattern = /(?:웹\s*UI\s*디자인\s*QA|visual\s*qa|web\s*ui\s*qa)/iu;

function pipelineStageForIssue(issue: PipelineIssueRow): PipelineStageKey {
  const text = `${issue.title} ${issue.assigneeRole ?? ""}`;
  if (webUiQaPattern.test(text)) return "web_ui_qa";
  if (gameplayQaPattern.test(text)) return "gameplay_qa";
  if (/(?:릴리스|release)/iu.test(text)) return "release";
  if (/(?:검증|검토|review|verif)/iu.test(text)) return "verification";
  if (/(?:구현|개발|제작|\bimplement\b|\bdevelop\b|\bbuild\b)/iu.test(text)) return "implementation";
  if (!issue.parentIssueId) return "planning";
  return "work";
}

function pipelineStageLabel(stage: PipelineStageKey): string {
  return ({ planning: "기획", implementation: "구현", verification: "독립 검증", release: "릴리스 점검", work: "후속 업무", gameplay_qa: "게임 플레이 QA", web_ui_qa: "웹 UI 품질 QA" } as const)[stage];
}

function pipelineStageStatus(issues: PipelineIssueRow[]): "completed" | "active" | "blocked" | "waiting" {
  if (issues.some((issue) => ["blocked", "failed", "paused"].includes(issue.status))) return "blocked";
  if (issues.every((issue) => ["done", "cancelled"].includes(issue.status))) return "completed";
  if (issues.some((issue) => issue.status === "in_progress" || issue.status === "in_review")) return "active";
  return "waiting";
}

const requestAuthStorage = new AsyncLocalStorage<AuthenticatedRequest>();
type Queryable = DatabaseQueryable;
const passwordLoginInput = z.object({ password: z.string().min(1).max(512) }).strict();
const sessionCookieName = "r2studio_session";

interface CuratedSkillAssignmentResult {
  assigned: number;
  skillSlugs: string[];
}

interface LearningProposalRow {
  id: string;
  issue_id: string;
  source_agent_id: string | null;
  verification_run_id: string;
  execution_contract_revision: number;
  execution_contract_sha256: string;
  target_kind: "memory" | "prompt_profile" | "skill" | "subagent_spec";
  scope: "issue" | "project" | "company";
  title: string;
  payload: unknown;
  rollback_state: unknown;
  applied_target_id: string | null;
  applied_revision: number | null;
  projectId: string | null;
}

/** Skill은 직원 권한을 넓히지 않는다. 역할에 맞는 승인된 지침만 명시적으로 배정한다. */
async function assignCuratedSkills(client: DatabaseQueryable, agentId: string, ...identityParts: readonly (string | null | undefined)[]): Promise<CuratedSkillAssignmentResult> {
  const skillSlugs = curatedSkillSlugsForRole(...identityParts);
  if (skillSlugs.length === 0) return { assigned: 0, skillSlugs };
  const available = await client.query<{ id: string; slug: string }>(
    "SELECT id, slug FROM skills WHERE company_id = $1 AND status = 'approved' AND slug = ANY($2::text[]) ORDER BY slug",
    [currentCompanyId(), skillSlugs]
  );
  if (available.rowCount !== skillSlugs.length) throw new Error("역할에 필요한 승인 Skill이 모두 준비되지 않았습니다.");
  const result = await client.query(
    `INSERT INTO agent_skill_assignments (agent_id, skill_id, required, enabled)
     SELECT $1, skill.id, FALSE, TRUE
     FROM skills AS skill
     WHERE skill.company_id = $2 AND skill.status = 'approved' AND skill.slug = ANY($3::text[])
     ON CONFLICT (agent_id, skill_id) DO UPDATE SET enabled = TRUE`,
    [agentId, currentCompanyId(), skillSlugs]
  );
  return { assigned: result.rowCount ?? 0, skillSlugs: available.rows.map((row) => row.slug) };
}

export interface CreateAppOptions {
  readiness?: ApiReadinessConfig;
  edgeSecurity?: ApiEdgeSecurityConfig;
}

export function createApp(poolInput: DatabasePool, options: CreateAppOptions = {}): express.Express {
  const pool = contextualDatabasePool(poolInput);
  const readinessConfig = options.readiness ?? { runtime: unconfiguredApiRuntimeConfig(), expectedMigrations: [] };
  const edgeSecurityConfig = options.edgeSecurity ?? loadApiEdgeSecurityConfig();
  const app = express();
  app.use((request, response, next) => {
    const requestId = request.get("x-request-id");
    response.locals.requestId = requestId && /^[A-Za-z0-9_-]{8,128}$/.test(requestId) ? requestId : randomUUID();
    response.setHeader("X-Request-Id", response.locals.requestId as string);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const originalJson = response.json.bind(response) as (body?: unknown) => Response;
    response.json = ((body?: unknown) => originalJson(redactValue(body))) as typeof response.json;
    next();
  });
  app.use(createCorsAllowlistMiddleware(edgeSecurityConfig));
  app.use(express.json({ limit: "256kb" }));
  app.use((request, _response, next) => {
    // 로그인 password는 handler가 timing-safe 비교하기 전까지 원문이 필요하다.
    // 이 route는 값을 응답·audit·activity에 기록하지 않으며 이후 공통 redaction은 유지된다.
    if (request.originalUrl.split("?", 1)[0] !== "/api/access/login" && request.body !== undefined) request.body = redactValue(request.body);
    next();
  });

  app.get("/api/health", async (_request, response) => {
    await pool.query("SELECT 1");
    response.json({ ok: true, now: new Date().toISOString() });
  });

  app.get("/api/ready", async (_request, response) => {
    const readiness = await inspectApiReadiness(pool, readinessConfig);
    response.status(readiness.ready ? 200 : 503).json(readiness);
  });

  app.use("/api", createBoundedRateLimitMiddleware(edgeSecurityConfig));
  app.post("/api/access/login", async (request, response) => {
    const input = passwordLoginInput.parse(request.body);
    const expectedPassword = process.env.R2STUDIO_WEB_PASSWORD;
    // 단기 local preview는 이미 API 안에만 주입된 bootstrap token을 재사용할 수 있다.
    // 운영 배포는 별도 최소 권한 session token을 반드시 명시한다.
    const sessionToken = process.env.R2STUDIO_WEB_SESSION_TOKEN || process.env.R2STUDIO_BOOTSTRAP_TOKEN;
    if (!expectedPassword || !sessionToken || !sameSecret(input.password, expectedPassword)) throw new AuthenticationError("비밀번호가 올바르지 않습니다.");
    await authenticateRequest(pool, `Bearer ${sessionToken}`, undefined);
    response.cookie(sessionCookieName, sessionToken, {
      httpOnly: true,
      secure: request.secure || request.get("x-forwarded-proto") === "https",
      sameSite: "lax",
      path: "/api",
      maxAge: 1000 * 60 * 60 * 12
    });
    response.status(204).end();
  });
  app.post("/api/access/logout", (_request, response) => {
    response.clearCookie(sessionCookieName, { httpOnly: true, sameSite: "lax", path: "/api" });
    response.status(204).end();
  });
  app.use("/api", (request, _response, next) => {
    const cookieToken = cookieValue(request.get("cookie"), sessionCookieName);
    const authorization = request.get("authorization") ?? (cookieToken ? `Bearer ${cookieToken}` : undefined);
    void authenticateRequest(pool, authorization, request.get("x-r2-company-id"))
      .then((auth) => requestAuthStorage.run(auth, () => runWithDatabaseContext({
        companyId: auth.companyId,
        principalId: auth.principalId,
        source: "api"
      }, next)))
      .catch(next);
  });

  app.get("/api/verifiers", (_request, response) => {
    response.json(listVerifierCatalog());
  });

  app.get("/api/session", (_request, response) => {
    const auth = currentAuth();
    response.json({
      principalId: auth.principalId,
      companyId: auth.companyId,
      role: auth.role,
      displayName: auth.displayName
    });
  });

  app.get("/api/dashboard", async (_request, response) => {
    const [company, agents, tasks, proposals, runs] = await Promise.all([
      pool.query("SELECT id, name, mission FROM companies WHERE id = $1", [currentCompanyId()]),
      pool.query("SELECT id, slug, name, role, status, heartbeat_mode AS \"heartbeatMode\", wake_interval_seconds AS \"wakeIntervalSeconds\", last_heartbeat_at AS \"lastHeartbeatAt\" FROM agents WHERE company_id = $1 ORDER BY heartbeat_mode DESC, role", [currentCompanyId()]),
      pool.query("SELECT status, count(*)::int AS count FROM tasks WHERE company_id = $1 GROUP BY status", [currentCompanyId()]),
      pool.query("SELECT count(*)::int AS count FROM memory_proposals WHERE company_id = $1 AND status = 'pending'", [currentCompanyId()]),
      pool.query("SELECT id, agent_id AS \"agentId\", status, summary, error_message AS \"errorMessage\", started_at AS \"startedAt\", finished_at AS \"finishedAt\" FROM heartbeat_runs WHERE company_id = $1 ORDER BY started_at DESC LIMIT 12", [currentCompanyId()])
    ]);
    response.json({ company: company.rows[0], agents: agents.rows, taskCounts: tasks.rows, pendingMemoryProposals: proposals.rows[0]?.count ?? 0, recentRuns: runs.rows });
  });

  app.get("/api/goals", async (_request, response) => {
    const result = await pool.query("SELECT g.id, g.parent_goal_id AS \"parentGoalId\", g.title, g.description, g.acceptance_criteria AS \"acceptanceCriteria\", g.status, g.target_at AS \"targetAt\", g.updated_at AS \"updatedAt\", a.name AS \"ownerName\", (SELECT count(*)::int FROM issues i WHERE i.goal_id = g.id) AS \"issueCount\", (SELECT count(*)::int FROM issues i WHERE i.goal_id = g.id AND i.status = 'done') AS \"doneIssueCount\", (SELECT count(*)::int FROM work_products wp JOIN issues i ON i.id = wp.issue_id WHERE i.goal_id = g.id) AS \"workProductCount\" FROM goals g LEFT JOIN agents a ON a.id = g.owner_agent_id WHERE g.company_id = $1 ORDER BY g.status, g.updated_at DESC", [currentCompanyId()]);
    response.json(result.rows);
  });
  app.get("/api/goals/:id/timeline", async (request, response) => {
    await assertGoal(pool, request.params.id);
    const [goal, issues, checkpoints, runs, budgets] = await Promise.all([
      pool.query(`SELECT id, title, status, updated_at AS "updatedAt" FROM goals WHERE id = $1 AND company_id = $2`, [request.params.id, currentCompanyId()]),
      pool.query(`SELECT i.id, i.identifier, i.title, i.status, i.execution_lock_expires_at AS "leaseExpiresAt", i.review_source_verification_run_id AS "reviewSourceVerificationRunId", a.name AS "assigneeName", a.wake_interval_seconds AS "wakeIntervalSeconds", a.last_heartbeat_at AS "lastHeartbeatAt", CASE WHEN a.last_heartbeat_at IS NULL THEN now() ELSE a.last_heartbeat_at + a.wake_interval_seconds * interval '1 second' END AS "nextEligibleWakeAt", i.updated_at AS "updatedAt" FROM issues i LEFT JOIN agents a ON a.id = i.assignee_agent_id AND a.company_id = i.company_id WHERE i.goal_id = $1 AND i.company_id = $2 ORDER BY i.updated_at DESC`, [request.params.id, currentCompanyId()]),
      pool.query(`SELECT DISTINCT ON (i.id) i.id AS "issueId", c.summary, c.next_action AS "nextAction", c.blockers, c.created_at AS "createdAt" FROM issues i LEFT JOIN issue_checkpoints c ON c.issue_id = i.id WHERE i.goal_id = $1 AND i.company_id = $2 ORDER BY i.id, c.created_at DESC`, [request.params.id, currentCompanyId()]),
      pool.query(`SELECT h.issue_id AS "issueId", h.id, h.status, h.started_at AS "startedAt", h.finished_at AS "finishedAt", h.summary, h.error_message AS "errorMessage", h.error_class AS "errorClass", h.execution_contract_revision AS "executionContractRevision" FROM heartbeat_runs h JOIN issues i ON i.id = h.issue_id WHERE i.goal_id = $1 AND h.company_id = $2 ORDER BY h.started_at DESC LIMIT 50`, [request.params.id, currentCompanyId()]),
      pool.query(`SELECT i.id AS "issueId", COALESCE(SUM(h.reserved_cents), 0)::int AS "reservedCents", c.max_cost_cents AS "maxCostCents", count(h.id)::int AS "runCount", c.max_iterations AS "maxIterations" FROM issues i LEFT JOIN heartbeat_runs h ON h.issue_id = i.id AND h.execution_contract_revision = i.execution_contract_revision LEFT JOIN issue_execution_contracts c ON c.issue_id = i.id AND c.execution_contract_revision = i.execution_contract_revision WHERE i.goal_id = $1 AND i.company_id = $2 GROUP BY i.id, c.max_cost_cents, c.max_iterations`, [request.params.id, currentCompanyId()])
    ]);
    if (!goal.rows[0]) throw new ResourceNotFoundError("목표를 찾을 수 없습니다.");
    response.json({ goal: goal.rows[0], issues: issues.rows, checkpoints: checkpoints.rows, runs: runs.rows, budgets: budgets.rows, generatedAt: new Date().toISOString() });
  });
  app.post("/api/commands", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = companyCommandInput.parse(request.body);
    const agents = await pool.query<PlannerAgent>("SELECT id, name, role FROM agents WHERE company_id = $1 AND status = 'active' ORDER BY role, name", [currentCompanyId()]);
    let plan;
    try {
      plan = await createCompanyPlan(input.instruction, agents.rows);
    } catch (error: unknown) {
      if (error instanceof PlannerUnavailableError) return response.status(503).json({ error: error.message });
      throw error;
    }
    const result = await withTransaction(pool, async (client) => {
      const createdGoal = await client.query<{ id: string; title: string; status: string }>("INSERT INTO goals (company_id, title, description, acceptance_criteria, owner_agent_id) VALUES ($1, $2, $3, $4, $5) RETURNING id, title, status", [currentCompanyId(), plan.goal.title, plan.goal.description, JSON.stringify(plan.goal.acceptanceCriteria), plan.issue.assigneeAgentId]);
      const goal = createdGoal.rows[0];
      if (!goal) throw new Error("생성한 Goal을 읽지 못했습니다.");
      const sequence = await client.query<{ next: string }>("SELECT nextval('issue_identifier_sequence')::text AS next");
      const next = sequence.rows[0]?.next;
      if (!next) throw new Error("Issue identifier sequence에서 다음 값을 읽지 못했습니다.");
      const criteria = criteriaFromInput(plan.issue.acceptanceCriteria);
      const createdIssue = await client.query<{ id: string; identifier: string; title: string; criteriaRevision: number; executionContractRevision: number }>("INSERT INTO issues (company_id, goal_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority, execution_contract_revision) VALUES ($1, $2, $3, $4, $5, $6, $7, 2, 1) RETURNING id, identifier, title, criteria_revision AS \"criteriaRevision\", execution_contract_revision AS \"executionContractRevision\"", [currentCompanyId(), goal.id, plan.issue.assigneeAgentId, `R2-${next}`, plan.issue.title, plan.issue.description, JSON.stringify(criteria.map((criterion) => criterion.description))]);
      const issue = createdIssue.rows[0];
      if (!issue) throw new Error("생성한 Issue를 읽지 못했습니다.");
      await insertIssueCriteria(client, issue.id, issue.criteriaRevision, criteria);
      const contract = await insertIssueExecutionContract(client, {
        issueId: issue.id,
        revision: issue.executionContractRevision,
        contract: {
          scope: { includePaths: ["."], excludePaths: [], summary: "LLM이 만든 첫 업무의 조사·계획 범위만 다루며, 변경·외부 행동은 사람 검토 뒤 별도 Issue로 분리한다." },
          allowedTools: ["filesystem"],
          riskClass: "low",
          deliveryMode: "evidence_only",
          collaborationPlan: [],
          budget: { maxIterations: 2, maxRuntimeSeconds: 300, maxCostCents: 100, maxFailures: 1, maxExternalActions: 0 },
          stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
          rollbackPlan: { strategy: "not_applicable", instructions: "조사·계획 업무는 외부 상태나 소스 변경을 수행하지 않는다." },
          escalationOwner: currentAuth().displayName
        }
      });
      await activity(client, null, "human", null, "planner.command.created", { goalId: goal.id, issueId: issue.id, instruction: input.instruction });
      await activity(client, issue.id, "human", null, "issue.created", { identifier: issue.identifier, executionContractRevision: contract.revision, executionContractDigest: contract.digest, deliveryMode: contract.contract.deliveryMode, plannerNextAction: plan.issue.nextAction });
      return { goal, issue, assigneeAgentId: plan.issue.assigneeAgentId, nextAction: plan.issue.nextAction };
    });
    response.status(201).json(result);
  });
  app.post("/api/goals", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = goalInput.parse(request.body);
    if (input.ownerAgentId) await assertAgent(pool, input.ownerAgentId);
    if (input.parentGoalId) await assertGoal(pool, input.parentGoalId);
    const result = await withTransaction(pool, async (client) => {
      const created = await client.query("INSERT INTO goals (company_id, parent_goal_id, title, description, acceptance_criteria, owner_agent_id, target_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, title, status", [currentCompanyId(), input.parentGoalId, input.title, input.description, JSON.stringify(input.acceptanceCriteria), input.ownerAgentId, input.targetAt]);
      const goal = created.rows[0];
      if (!goal) throw new Error("생성한 Goal을 읽지 못했습니다.");
      await activity(client, null, "human", null, "goal.created", { goalId: goal.id });
      return goal;
    });
    response.status(201).json(result);
  });
  app.patch("/api/goals/:id/status", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = goalStatusInput.parse(request.body);
    await assertGoal(pool, request.params.id);
    if (input.status === "achieved") {
      const evidence = await pool.query<{ total: number; done: number; products: number }>("SELECT count(i.id)::int AS total, count(i.id) FILTER (WHERE i.status = 'done')::int AS done, (SELECT count(*)::int FROM work_products wp JOIN issues wi ON wi.id = wp.issue_id WHERE wi.goal_id = $1) AS products FROM issues i WHERE i.goal_id = $1", [request.params.id]);
      const row = evidence.rows[0];
      if (!row || row.total === 0 || row.total !== row.done || row.products === 0) return response.status(409).json({ error: "목표를 달성 처리하려면 연결된 모든 Issue가 완료되고 검증 산출물이 하나 이상 있어야 합니다." });
    }
    const result = await withTransaction(pool, async (client) => {
      const updated = await client.query("UPDATE goals SET status = $1 WHERE id = $2 AND company_id = $3 RETURNING id, title, status", [input.status, request.params.id, currentCompanyId()]);
      if (updated.rowCount) await audit(client, "human", null, "goal.status.changed", { goalId: request.params.id, status: input.status, comment: input.comment });
      return updated;
    });
    if (!result.rowCount) return response.status(404).json({ error: "목표를 찾을 수 없습니다." });
    response.json(result.rows[0]);
  });
  app.get("/api/projects", async (_request, response) => {
    const result = await pool.query("SELECT p.id, p.goal_id AS \"goalId\", p.slug, p.name, p.description, p.delivery_profile AS \"deliveryProfile\", p.game_engine_profile AS \"engineProfile\", p.status, p.workspace_root_key AS \"workspaceRootKey\", p.workspace_relative_path AS \"workspaceRelativePath\", p.updated_at AS \"updatedAt\", g.title AS \"goalTitle\" FROM projects p LEFT JOIN goals g ON g.id = p.goal_id WHERE p.company_id = $1 ORDER BY p.updated_at DESC", [currentCompanyId()]);
    response.json(result.rows);
  });
  app.get("/api/projects/:id/pipeline", async (request, response) => {
    const projectResult = await pool.query<{ id: string; slug: string; name: string; description: string; deliveryProfile: "standard" | "web_game" | "web_app"; engineProfile: "auto" | "vanilla_canvas" | "phaser_2d" | "godot_2d" | "unity_3d"; status: string; goalTitle: string | null }>(
      "SELECT p.id, p.slug, p.name, p.description, p.delivery_profile AS \"deliveryProfile\", p.game_engine_profile AS \"engineProfile\", p.status, g.title AS \"goalTitle\" FROM projects p LEFT JOIN goals g ON g.id = p.goal_id WHERE p.id = $1 AND p.company_id = $2",
      [request.params.id, currentCompanyId()]
    );
    const project = projectResult.rows[0];
    if (!project) return response.status(404).json({ error: "프로젝트를 찾을 수 없습니다." });
    const issues = await pool.query<PipelineIssueRow>(
      `SELECT issue.id, issue.identifier, issue.parent_issue_id AS "parentIssueId", issue.title, issue.status,
              agent.name AS "assigneeName", agent.role AS "assigneeRole", issue.created_at AS "createdAt",
              (SELECT count(*)::int FROM heartbeat_runs run WHERE run.issue_id = issue.id) AS "runCount",
              (SELECT count(*)::int FROM issue_verification_runs verification WHERE verification.issue_id = issue.id) AS "verificationRunCount",
              (SELECT count(*)::int FROM issue_verification_runs verification WHERE verification.issue_id = issue.id AND verification.outcome = 'passed') AS "passedVerificationRunCount",
              (SELECT count(*)::int FROM work_products product WHERE product.issue_id = issue.id) AS "workProductCount",
              (SELECT count(*)::int FROM agent_meetings meeting WHERE meeting.issue_id = issue.id) AS "meetingCount",
              (SELECT count(*)::int FROM agent_collaboration_handoffs handoff WHERE handoff.issue_id = issue.id) AS "handoffCount",
              (SELECT verification.outcome FROM issue_verification_runs verification WHERE verification.issue_id = issue.id ORDER BY verification.finished_at DESC LIMIT 1) AS "latestVerificationOutcome"
       FROM issues issue
       LEFT JOIN agents agent ON agent.id = issue.assignee_agent_id
       WHERE issue.company_id = $1 AND issue.project_id = $2
       ORDER BY issue.created_at ASC`,
      [currentCompanyId(), project.id]
    );
    const stages = (["planning", "implementation", "verification", "release", "work", "gameplay_qa", "web_ui_qa"] as const)
      .map((key) => {
        const stageIssues = issues.rows.filter((issue) => pipelineStageForIssue(issue) === key);
        if (stageIssues.length === 0) return null;
        return {
          key,
          label: pipelineStageLabel(key),
          status: pipelineStageStatus(stageIssues),
          issues: stageIssues,
          evidence: {
            runs: stageIssues.reduce((total, issue) => total + issue.runCount, 0),
            verificationRuns: stageIssues.reduce((total, issue) => total + issue.verificationRunCount, 0),
            passedVerificationRuns: stageIssues.reduce((total, issue) => total + issue.passedVerificationRunCount, 0),
            workProducts: stageIssues.reduce((total, issue) => total + issue.workProductCount, 0),
            meetings: stageIssues.reduce((total, issue) => total + issue.meetingCount, 0),
            handoffs: stageIssues.reduce((total, issue) => total + issue.handoffCount, 0)
          }
        };
      })
      .filter((stage): stage is NonNullable<typeof stage> => stage !== null);
    const gateResult = await pool.query<{ status: "pending" | "running" | "needs_approval" | "passed" | "blocked"; qaIssueId: string | null; decisionNote: string | null; decidedAt: string | null }>(
      "SELECT status, qa_issue_id AS \"qaIssueId\", decision_note AS \"decisionNote\", decided_at AS \"decidedAt\" FROM project_delivery_gates WHERE project_id = $1 AND company_id = $2 AND kind = 'gameplay_qa'",
      [project.id, currentCompanyId()]
    );
    const gate = gateResult.rows[0];
    const gameProject = project.deliveryProfile === "web_game" || gameProjectPattern.test(`${project.slug} ${project.name} ${project.description}`);
    const gameplayIssues = issues.rows.filter((issue) => pipelineStageForIssue(issue) === "gameplay_qa");
    const gameplayQa = !gameProject
      ? { applicable: false, status: "not_applicable", message: "게임 프로젝트가 아니므로 플레이 QA 게이트를 적용하지 않습니다.", issues: [] }
      : !gate
        ? { applicable: true, status: "missing", message: "기존 게임에는 플레이 QA 게이트가 아직 생성되지 않았습니다. 대표 Worker가 다음 생산 루프에서 QA 업무를 만듭니다.", issues: gameplayIssues, decisionNote: null, decidedAt: null }
        : {
            applicable: true,
            status: gate.status,
            message: gate.status === "pending" ? "대표가 QA 담당자와 수락 조건을 배정할 차례입니다." : gate.status === "running" ? "QA 담당자가 조작 시나리오·난이도·재미 관찰을 보고서와 검증 근거로 남기는 중입니다." : gate.status === "needs_approval" ? "QA 보고서와 독립 검증이 완료되었습니다. 실제 플레이 경험의 최종 수용 여부는 사용자 승인 대상입니다." : gate.status === "passed" ? "사용자가 플레이 QA 결과를 수용했습니다. 대표는 다른 완료 조건도 모두 충족될 때만 프로젝트를 닫습니다." : "QA 게이트가 차단되었습니다. Issue 상세의 근거와 blocker를 확인해야 합니다.",
            issues: gameplayIssues,
            decisionNote: gate.decisionNote,
            decidedAt: gate.decidedAt
          };
    const visualGateResult = await pool.query<{ status: "pending" | "running" | "needs_approval" | "passed" | "blocked"; qaIssueId: string | null }>(
      "SELECT status, qa_issue_id AS \"qaIssueId\" FROM project_delivery_gates WHERE project_id = $1 AND company_id = $2 AND kind = 'web_ui_qa'",
      [project.id, currentCompanyId()]
    );
    const visualGate = visualGateResult.rows[0];
    const visualProject = project.deliveryProfile === "web_game" || project.deliveryProfile === "web_app";
    const webUiIssues = issues.rows.filter((issue) => pipelineStageForIssue(issue) === "web_ui_qa");
    const webUiQa = !visualProject
      ? { applicable: false, status: "not_applicable", message: "웹 UI 납품 프로필이 아니므로 시각 품질 게이트를 적용하지 않습니다.", issues: [] }
      : !visualGate
        ? { applicable: true, status: "missing", message: "기존 웹 프로젝트에는 시각 품질 게이트가 아직 생성되지 않았습니다.", issues: webUiIssues }
        : { applicable: true, status: visualGate.status, message: visualGate.status === "pending" ? "대표가 구현 완료 뒤 독립 UI QA를 배정합니다." : visualGate.status === "running" ? "독립 Reviewer가 1440·768·390 캡처, console 오류, overflow를 검증 중입니다." : visualGate.status === "passed" ? "독립 Web UI QA가 실제 browser evidence를 통과했습니다." : "웹 UI 품질 게이트가 차단되었습니다. Issue 근거와 blocker를 확인해야 합니다.", issues: webUiIssues };
    response.json({
      project,
      stages,
      summary: {
        issues: issues.rows.length,
        runs: issues.rows.reduce((total, issue) => total + issue.runCount, 0),
        verificationRuns: issues.rows.reduce((total, issue) => total + issue.verificationRunCount, 0),
        workProducts: issues.rows.reduce((total, issue) => total + issue.workProductCount, 0),
        meetings: issues.rows.reduce((total, issue) => total + issue.meetingCount, 0),
        handoffs: issues.rows.reduce((total, issue) => total + issue.handoffCount, 0)
      },
      gameplayQa,
      webUiQa
    });
  });
  app.post("/api/projects", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = projectInput.parse(request.body);
    if (input.goalId) await assertGoal(pool, input.goalId);
    // Project는 Issue 실행·Wiki·산출물이 공유하는 repository 단위이므로, 별도 경로를
    // 지정하지 않은 경우에도 현재 runtime이 기본으로 허용하는 root 아래에 workspace를
    // 부여한다. 존재하지 않는 별도 `projects` root를 암묵적으로 가정하면 API 배포가
    // 기본 policy와 불일치해 Project 생성 자체가 실패한다.
    const workspace = input.workspace === null
      ? { rootKey: DEFAULT_WORKSPACE_ROOT_KEY, relativePath: input.slug }
      : configuredWorkspaceReference(input.workspace);
    // 첫 업무가 존재하지 않는 workspace에서 막히지 않도록, 검증된 허용 root 안에서만 project directory를 준비한다.
    await ensureWorkspaceReference(workspace);
    const result = await withTransaction(pool, async (client) => {
      const created = await client.query("INSERT INTO projects (company_id, goal_id, slug, name, description, delivery_profile, game_engine_profile, workspace_root_key, workspace_relative_path) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, slug, name, delivery_profile AS \"deliveryProfile\", game_engine_profile AS \"engineProfile\", status, workspace_root_key AS \"workspaceRootKey\", workspace_relative_path AS \"workspaceRelativePath\"", [currentCompanyId(), input.goalId, input.slug, input.name, input.description, input.deliveryProfile, input.engineProfile, workspace?.rootKey ?? null, workspace?.relativePath ?? null]);
      const project = created.rows[0];
      if (!project) throw new Error("생성한 Project를 읽지 못했습니다.");
      if (input.deliveryProfile === "web_game") await client.query("INSERT INTO project_delivery_gates (project_id, company_id, kind) VALUES ($1, $2, 'gameplay_qa')", [project.id, currentCompanyId()]);
      if (input.deliveryProfile === "web_game" || input.deliveryProfile === "web_app") await client.query("INSERT INTO project_delivery_gates (project_id, company_id, kind) VALUES ($1, $2, 'web_ui_qa')", [project.id, currentCompanyId()]);
      await activity(client, null, "human", null, "project.created", { projectId: project.id });
      return project;
    });
    response.status(201).json(result);
  });
  app.post("/api/projects/:id/gameplay-qa/approve", async (request, response) => {
    requireAnyRole("owner", "approver");
    const input = gameplayQaDecisionInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const updated = await client.query<{ projectId: string; status: string }>(
        `UPDATE project_delivery_gates gate
            SET status = 'passed', decision_note = $1, decided_by_actor_id = $2, decided_at = now()
           FROM projects project
          WHERE gate.project_id = project.id AND gate.project_id = $3 AND gate.company_id = $4
            AND project.delivery_profile = 'web_game' AND gate.kind = 'gameplay_qa'
            AND gate.status = 'needs_approval'
            AND EXISTS (SELECT 1 FROM issues issue WHERE issue.id = gate.qa_issue_id AND issue.company_id = gate.company_id AND issue.status = 'done')
          RETURNING gate.project_id AS "projectId", gate.status`,
        [input.decisionNote, currentAuth().principalId, request.params.id, currentCompanyId()]
      );
      const gate = updated.rows[0];
      if (!gate) return undefined;
      await activity(client, null, "human", null, "project.gameplay_qa.approved", { projectId: gate.projectId, decisionNote: input.decisionNote });
      await audit(client, "human", null, "project.gameplay_qa.approved", { projectId: gate.projectId, decisionNote: input.decisionNote });
      return gate;
    });
    if (!result) return response.status(409).json({ error: "QA Issue의 독립 검증 완료 뒤에만 플레이 QA를 승인할 수 있습니다." });
    response.json(result);
  });
  app.get("/api/issues", async (request, response) => {
    const projectId = z.string().uuid().optional().parse(request.query.projectId);
    const result = await pool.query(
      `SELECT i.id, i.identifier, i.project_id AS "projectId", i.goal_id AS "goalId", i.parent_issue_id AS "parentIssueId",
              i.assignee_agent_id AS "assigneeAgentId", i.title, i.description, i.acceptance_criteria AS "acceptanceCriteria",
              i.status, i.priority, i.status_version AS "statusVersion", i.criteria_revision AS "criteriaRevision",
              i.execution_contract_revision AS "executionContractRevision", i.updated_at AS "updatedAt",
              a.name AS "assigneeName", p.name AS "projectName", g.title AS "goalTitle",
              CASE WHEN contract.issue_id IS NULL THEN NULL ELSE jsonb_build_object(
                'scope', contract.scope,
                'allowedTools', contract.allowed_tools,
                'riskClass', contract.risk_class,
                'deliveryMode', contract.delivery_mode,
                'formatVersion', CASE WHEN contract.delivery_mode IS NULL THEN 1 ELSE 2 END,
                'budget', jsonb_build_object(
                  'maxIterations', contract.max_iterations,
                  'maxRuntimeSeconds', contract.max_runtime_seconds,
                  'maxCostCents', contract.max_cost_cents,
                  'maxFailures', contract.max_failures,
                  'maxExternalActions', contract.max_external_actions
                ),
                'stopConditions', contract.stop_conditions,
                'rollbackPlan', jsonb_build_object('strategy', contract.rollback_strategy, 'instructions', contract.rollback_instructions),
                'escalationOwner', contract.escalation_owner
              ) END AS "executionContract",
              contract.contract_sha256 AS "executionContractDigest",
              (contract.issue_id IS NOT NULL) AS "executionReady",
              COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.criterion_id, 'description', c.description, 'verifierKey', c.verifier_key, 'verifierConfig', c.verifier_config, 'legacy', c.is_legacy) ORDER BY c.position) FROM issue_acceptance_criteria c WHERE c.issue_id = i.id AND c.criteria_revision = i.criteria_revision), '[]'::jsonb) AS criteria,
              (SELECT count(*)::int FROM issue_dependencies d JOIN issues b ON b.id = d.blocker_issue_id WHERE d.issue_id = i.id AND b.status <> 'done') AS "openBlockerCount"
       FROM issues i
       LEFT JOIN agents a ON a.id = i.assignee_agent_id
       LEFT JOIN projects p ON p.id = i.project_id
       LEFT JOIN goals g ON g.id = i.goal_id
       LEFT JOIN issue_execution_contracts contract ON contract.issue_id = i.id AND contract.execution_contract_revision = i.execution_contract_revision
       WHERE i.company_id = $1 ${projectId ? "AND i.project_id = $2" : ""}
       ORDER BY i.priority, i.updated_at DESC`,
      projectId ? [currentCompanyId(), projectId] : [currentCompanyId()]
    );
    response.json(result.rows);
  });
  app.post("/api/issues", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = issueInput.parse(request.body);
    const criteria = criteriaFromInput(input.acceptanceCriteria);
    if (input.assigneeAgentId) await assertAgent(pool, input.assigneeAgentId);
    if (input.projectId) await assertProject(pool, input.projectId);
    if (input.parentIssueId) await assertIssue(pool, input.parentIssueId);
    if (input.goalId) {
      const goal = await pool.query<{ status: string }>("SELECT status FROM goals WHERE id = $1 AND company_id = $2", [input.goalId, currentCompanyId()]);
      if (!goal.rowCount) return response.status(404).json({ error: "연결할 목표를 찾을 수 없습니다." });
      if (goal.rows[0]?.status === "achieved" || goal.rows[0]?.status === "cancelled") return response.status(409).json({ error: "달성 또는 취소된 목표에는 새 Issue를 추가할 수 없습니다. 새 목표를 생성하거나 목표를 재개해야 합니다." });
    }
    const result = await withTransaction(pool, async (client) => {
      const sequence = await client.query<{ next: string }>("SELECT nextval('issue_identifier_sequence')::text AS next");
      const next = sequence.rows[0]?.next;
      if (!next) throw new Error("Issue identifier sequence에서 다음 값을 읽지 못했습니다.");
      const created = await client.query("INSERT INTO issues (company_id, project_id, goal_id, parent_issue_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority, execution_contract_revision) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1) RETURNING id, identifier, title, status, status_version AS \"statusVersion\", criteria_revision AS \"criteriaRevision\", execution_contract_revision AS \"executionContractRevision\"", [currentCompanyId(), input.projectId, input.goalId, input.parentIssueId, input.assigneeAgentId, `R2-${next}`, input.title, input.description, JSON.stringify(criteria.map((criterion) => criterion.description)), input.priority]);
      const issue = created.rows[0];
      if (!issue) throw new Error("생성한 Issue를 읽지 못했습니다.");
      await insertIssueCriteria(client, issue.id, issue.criteriaRevision, criteria);
      const contract = await insertIssueExecutionContract(client, { issueId: issue.id, revision: issue.executionContractRevision, contract: input.executionContract });
      await activity(client, issue.id, "human", null, "issue.created", { identifier: issue.identifier, executionContractRevision: contract.revision, executionContractDigest: contract.digest, deliveryMode: contract.contract.deliveryMode });
      return { issue, contract };
    });
    response.status(201).json({ ...result.issue, executionContract: executionContractForResponse(result.contract.contract), executionContractDigest: result.contract.digest, executionReady: true });
  });
  app.put("/api/issues/:id/acceptance-criteria", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = issueCriteriaUpdateInput.parse(request.body);
    const criteria = criteriaFromInput(input.acceptanceCriteria);
    const result = await withTransaction(pool, async (client) => {
      const current = await client.query<{ status: string; statusVersion: number; criteriaRevision: number; executionLockId: string | null; executionLockExpiresAt: Date | null }>("SELECT status::text AS status, status_version AS \"statusVersion\", criteria_revision AS \"criteriaRevision\", execution_lock_id AS \"executionLockId\", execution_lock_expires_at AS \"executionLockExpiresAt\" FROM issues WHERE id = $1 AND company_id = $2 FOR UPDATE", [request.params.id, currentCompanyId()]);
      const issue = current.rows[0];
      if (!issue) throw new IssueTransitionError(404, "Issue를 찾을 수 없습니다.");
      if (issue.statusVersion !== input.expectedStatusVersion) throw new IssueTransitionError(409, "다른 실행이 Issue 계약을 변경했습니다. 최신 상태를 다시 읽으십시오.");
      if (hasActiveExecutionLock(issue.executionLockId, issue.executionLockExpiresAt)) throw new IssueTransitionError(409, "실행 중인 Issue의 수락 조건은 checkout 종료 뒤에만 바꿀 수 있습니다.");
      if (!(["todo", "blocked", "failed"] as const).includes(issue.status as "todo" | "blocked" | "failed")) throw new IssueTransitionError(409, "수락 조건은 todo, blocked, failed 상태에서만 바꿀 수 있습니다.");
      const updated = await client.query<{ id: string; criteriaRevision: number; statusVersion: number }>("UPDATE issues SET acceptance_criteria = $1, criteria_revision = criteria_revision + 1, status_version = status_version + 1 WHERE id = $2 AND company_id = $3 AND status_version = $4 RETURNING id, criteria_revision AS \"criteriaRevision\", status_version AS \"statusVersion\"", [JSON.stringify(criteria.map((criterion) => criterion.description)), request.params.id, currentCompanyId(), input.expectedStatusVersion]);
      const next = updated.rows[0];
      if (!next) throw new IssueTransitionError(409, "다른 실행이 Issue 계약을 변경했습니다. 최신 상태를 다시 읽으십시오.");
      await insertIssueCriteria(client, next.id, next.criteriaRevision, criteria);
      if (input.comment) await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_principal_id, body_markdown) VALUES ($1, 'human', $2, $3)", [next.id, currentAuth().principalId, input.comment]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_principal_id, event_type, payload) VALUES ($1, $2, 'human', $3, 'issue.criteria.updated', $4)", [currentCompanyId(), next.id, currentAuth().principalId, JSON.stringify(redactValue({ criteriaRevision: next.criteriaRevision, statusVersion: next.statusVersion }))]);
      return next;
    });
    response.json(result);
  });
  app.put("/api/issues/:id/execution-contract", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = issueExecutionContractUpdateInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const current = await client.query<{ id: string; status: string; statusVersion: number; executionContractRevision: number | null; executionLockId: string | null; executionLockExpiresAt: Date | null }>(
        `SELECT id, status::text AS status, status_version AS "statusVersion", execution_contract_revision AS "executionContractRevision",
                execution_lock_id AS "executionLockId", execution_lock_expires_at AS "executionLockExpiresAt"
         FROM issues WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [request.params.id, currentCompanyId()]
      );
      const issue = current.rows[0];
      if (!issue) throw new IssueTransitionError(404, "Issue를 찾을 수 없습니다.");
      if (issue.statusVersion !== input.expectedStatusVersion) throw new IssueTransitionError(409, "다른 실행이 Issue 계약을 변경했습니다. 최신 상태를 다시 읽으십시오.");
      if (!(["todo", "blocked", "failed"] as const).includes(issue.status as "todo" | "blocked" | "failed")) throw new IssueTransitionError(409, "실행 계약은 todo, blocked, failed 상태에서만 바꿀 수 있습니다.");
      if (hasActiveExecutionLock(issue.executionLockId, issue.executionLockExpiresAt)) throw new IssueTransitionError(409, "실행 중인 Issue의 계약은 checkout 종료 뒤에만 바꿀 수 있습니다.");
      const nextRevision = (issue.executionContractRevision ?? 0) + 1;
      const updated = await client.query<{ id: string; statusVersion: number; executionContractRevision: number }>(
        `UPDATE issues
         SET execution_contract_revision = $1,
             status_version = status_version + 1,
             execution_lock_id = NULL,
             execution_lock_expires_at = NULL
         WHERE id = $2 AND company_id = $3 AND status_version = $4
         RETURNING id, status_version AS "statusVersion", execution_contract_revision AS "executionContractRevision"`,
        [nextRevision, issue.id, currentCompanyId(), input.expectedStatusVersion]
      );
      const next = updated.rows[0];
      if (!next) throw new IssueTransitionError(409, "다른 실행이 Issue 계약을 변경했습니다. 최신 상태를 다시 읽으십시오.");
      const contract = await insertIssueExecutionContract(client, { issueId: next.id, revision: next.executionContractRevision, contract: input.executionContract });
      if (input.comment) await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_principal_id, body_markdown) VALUES ($1, 'human', $2, $3)", [next.id, currentAuth().principalId, input.comment]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_principal_id, event_type, payload) VALUES ($1, $2, 'human', $3, 'issue.execution_contract.updated', $4)", [currentCompanyId(), next.id, currentAuth().principalId, JSON.stringify(redactValue({ executionContractRevision: next.executionContractRevision, executionContractDigest: contract.digest, deliveryMode: contract.contract.deliveryMode, statusVersion: next.statusVersion }))]);
      return { ...next, executionContract: executionContractForResponse(contract.contract), executionContractDigest: contract.digest, executionReady: true };
    });
    response.json(result);
  });
  app.patch("/api/issues/:id/status", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = issueStatusInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const transition = await transitionIssue(client, { issueId: request.params.id, companyId: currentCompanyId(), actor: "operator", expectedStatusVersion: input.expectedStatusVersion, targetStatus: input.status });
      if (input.comment) await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_principal_id, body_markdown) VALUES ($1, 'human', $2, $3)", [request.params.id, currentAuth().principalId, input.comment]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_principal_id, event_type, payload) VALUES ($1, $2, 'human', $3, 'issue.status.changed', $4)", [currentCompanyId(), request.params.id, currentAuth().principalId, JSON.stringify(redactValue({ status: transition.status, statusVersion: transition.statusVersion }))]);
      return transition;
    });
    response.json(result);
  });
  app.post("/api/issues/:id/review", async (request, response) => {
    requireAnyRole("owner", "reviewer");
    const input = issueReviewInput.parse(request.body);
    await assertIssue(pool, request.params.id);
    const targetStatus = input.decision === "approve" ? "done" : "blocked";
    const reviewEventType = input.decision === "approve" ? "issue.review.approved" : "issue.review.rejected";
    const result = await withTransaction(pool, async (client) => {
      if (input.decision === "approve" && !(await hasCurrentPinnedReviewerVerificationBatch(client, request.params.id))) throw new IssueTransitionError(409, "현재 Builder generation과 동일한 Reviewer verifier PASS batch가 없어 완료를 결정할 수 없습니다.");
      const transition = await transitionIssue(client, { issueId: request.params.id, companyId: currentCompanyId(), actor: "reviewer", expectedStatusVersion: input.expectedStatusVersion, targetStatus });
      await clearIssueReviewSource(client, { companyId: currentCompanyId(), issueId: request.params.id });
      await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_principal_id, body_markdown) VALUES ($1, 'human', $2, $3)", [request.params.id, currentAuth().principalId, input.comment]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_principal_id, event_type, payload) VALUES ($1, $2, 'human', $3, $4, $5)", [currentCompanyId(), request.params.id, currentAuth().principalId, reviewEventType, JSON.stringify(redactValue({ status: transition.status, statusVersion: transition.statusVersion, comment: input.comment }))]);
      return transition;
    });
    response.json(result);
  });
  app.post("/api/issues/:id/dependencies", async (request, response) => {
    requireAnyRole("owner", "operator");
    const blockerIssueId = z.object({ blockerIssueId: z.string().uuid() }).parse(request.body).blockerIssueId;
    if (blockerIssueId === request.params.id) return response.status(400).json({ error: "자기 자신을 차단 이슈로 지정할 수 없습니다." });
    await withTransaction(pool, async (client) => {
      // Cycle 판정은 graph 전체를 읽으므로 회사별 writer를 하나로 직렬화한다. row lock만으로는
      // 서로 다른 두 요청이 반대쪽 edge를 동시에 추가하는 write-skew를 막을 수 없다.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [currentCompanyId()]);
      const issueRows = await client.query<{ id: string; status: string }>(
        "SELECT id, status::text AS status FROM issues WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE",
        [currentCompanyId(), [request.params.id, blockerIssueId]]
      );
      const issues = new Map(issueRows.rows.map((issue) => [issue.id, issue]));
      const issue = issues.get(request.params.id);
      if (!issue) throw new ResourceNotFoundError("Issue를 찾을 수 없습니다.");
      if (!issues.has(blockerIssueId)) throw new ResourceNotFoundError("차단 Issue를 찾을 수 없습니다.");

      const existing = await client.query("SELECT 1 FROM issue_dependencies WHERE issue_id = $1 AND blocker_issue_id = $2", [request.params.id, blockerIssueId]);
      if (existing.rowCount) return;
      if (issue.status === "in_review" || issue.status === "done") {
        throw new IssueTransitionError(409, "in_review 또는 done Issue에는 새 차단 Issue를 추가할 수 없습니다.");
      }

      const cycle = await client.query<{ cycle: boolean }>(
        `WITH RECURSIVE reachable(issue_id) AS (
           VALUES ($1::uuid)
           UNION
           SELECT dependency.blocker_issue_id
           FROM issue_dependencies dependency
           JOIN reachable ON dependency.issue_id = reachable.issue_id
           JOIN issues dependent ON dependent.id = dependency.issue_id AND dependent.company_id = $3
         )
         SELECT EXISTS (SELECT 1 FROM reachable WHERE issue_id = $2::uuid) AS cycle`,
        [blockerIssueId, request.params.id, currentCompanyId()]
      );
      if (cycle.rows[0]?.cycle) throw new IssueTransitionError(409, "차단 Issue 연결이 순환 의존성을 만듭니다.");

      await client.query("INSERT INTO issue_dependencies (issue_id, blocker_issue_id) VALUES ($1, $2)", [request.params.id, blockerIssueId]);
      await activity(client, request.params.id, "human", null, "issue.dependency.added", { blockerIssueId });
    });
    response.status(204).end();
  });
  app.post("/api/issues/:id/comments", async (request, response) => {
    requireAnyRole("owner", "operator", "reviewer", "approver");
    const input = issueCommentInput.parse(request.body);
    const created = await withTransaction(pool, async (client) => {
      await assertIssue(client, request.params.id);
      const result = await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_principal_id, body_markdown) VALUES ($1, 'human', $2, $3) RETURNING id, actor_type AS \"actorType\", body_markdown AS \"bodyMarkdown\", created_at AS \"createdAt\"", [request.params.id, currentAuth().principalId, input.bodyMarkdown]);
      if (!result.rows[0]) throw new Error("Issue 댓글을 저장하지 못했습니다.");
      await activity(client, request.params.id, "human", null, "issue.comment.created", { commentId: result.rows[0].id });
      return result.rows[0];
    });
    response.status(201).json(created);
  });
  app.get("/api/issues/:id/activity", async (request, response) => {
    await assertIssue(pool, request.params.id);
    const [comments, events, products, checkpoints, runs, verificationRuns, verificationResults, executionContracts, reviewSource, meetings] = await Promise.all([
      pool.query("SELECT id, actor_type AS \"actorType\", body_markdown AS \"bodyMarkdown\", created_at AS \"createdAt\" FROM issue_comments WHERE issue_id = $1 ORDER BY created_at DESC", [request.params.id]),
      pool.query("SELECT id, actor_type AS \"actorType\", event_type AS \"eventType\", payload, created_at AS \"createdAt\" FROM activity_events WHERE issue_id = $1 ORDER BY created_at DESC", [request.params.id]),
      pool.query("SELECT id, kind, title, reference, verification, created_at AS \"createdAt\" FROM work_products WHERE issue_id = $1 ORDER BY created_at DESC", [request.params.id]),
      pool.query("SELECT id, summary, artifacts, verification, blockers, next_action AS \"nextAction\", error_class AS \"errorClass\", error_fingerprint AS \"errorFingerprint\", created_at AS \"createdAt\" FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC", [request.params.id]),
      pool.query("SELECT id, status, summary, error_message AS \"errorMessage\", error_class AS \"errorClass\", error_fingerprint AS \"errorFingerprint\", execution_contract_revision AS \"executionContractRevision\", execution_contract_sha256 AS \"executionContractDigest\", prompt_profile_version AS \"promptProfileVersion\", prompt_profile_sha256 AS \"promptProfileDigest\", effective_prompt_sha256 AS \"effectivePromptDigest\", started_at AS \"startedAt\", finished_at AS \"finishedAt\" FROM heartbeat_runs WHERE issue_id = $1 ORDER BY started_at DESC LIMIT 20", [request.params.id]),
      // CandidateGenerationPin은 Worker 내부의 capability이므로 activity API에 그 일부를
      // 조합해 재생할 수 있는 execution/generation/workspace 값을 노출하지 않는다.
      pool.query("SELECT id, source, outcome, criteria_revision AS \"criteriaRevision\", execution_contract_revision AS \"executionContractRevision\", execution_contract_sha256 AS \"executionContractDigest\", registry_fingerprint_sha256 AS \"registryDigest\", criteria_fingerprint_sha256 AS \"contractDigest\", CASE WHEN verification_target_kind = 'candidate' THEN NULL ELSE workspace_fingerprint_sha256 END AS \"workspaceFingerprint\", CASE WHEN verification_target_kind = 'candidate' THEN NULL ELSE workspace_generation_id END AS \"generationId\", CASE WHEN verification_target_kind = 'candidate' THEN NULL ELSE workspace_generation_content_sha256 END AS \"generationContentSha256\", CASE WHEN verification_target_kind = 'candidate' THEN NULL ELSE workspace_generation_stage_format_version END AS \"generationStageFormatVersion\", CASE WHEN verification_target_kind = 'candidate' THEN NULL ELSE workspace_generation_root_key END AS \"generationWorkspaceRootKey\", CASE WHEN verification_target_kind = 'candidate' THEN NULL ELSE workspace_generation_relative_path END AS \"generationWorkspaceRelativePath\", verification_target_kind AS \"verificationTargetKind\", verifier_image_digest AS \"verifierImageDigest\", CASE WHEN verification_target_kind = 'candidate' THEN environment_fingerprint - 'controlProfileReceipt' ELSE environment_fingerprint END AS \"environmentFingerprint\", artifact_manifest AS \"artifactManifest\", artifact_manifest_sha256 AS \"artifactManifestSha256\", started_at AS \"startedAt\", finished_at AS \"finishedAt\" FROM issue_verification_runs WHERE issue_id = $1 ORDER BY finished_at DESC LIMIT 20", [request.params.id]),
      pool.query("SELECT verification_run_id AS \"verificationRunId\", criterion_id AS \"criterionId\", verifier_key AS \"verifierKey\", outcome, exit_code AS \"exitCode\", duration_ms AS \"durationMs\", output_excerpt AS \"outputExcerpt\", artifact_relative_path AS \"artifactRelativePath\", artifact_sha256 AS \"artifactSha256\", artifact_byte_size AS \"artifactByteSize\" FROM issue_verification_results WHERE issue_id = $1 ORDER BY created_at DESC", [request.params.id]),
      pool.query("SELECT execution_contract_revision AS \"executionContractRevision\", scope, allowed_tools AS \"allowedTools\", risk_class AS \"riskClass\", delivery_mode AS \"deliveryMode\", CASE WHEN delivery_mode IS NULL THEN 1 ELSE 2 END AS \"formatVersion\", max_iterations AS \"maxIterations\", max_runtime_seconds AS \"maxRuntimeSeconds\", max_cost_cents AS \"maxCostCents\", max_failures AS \"maxFailures\", max_external_actions AS \"maxExternalActions\", stop_conditions AS \"stopConditions\", rollback_strategy AS \"rollbackStrategy\", rollback_instructions AS \"rollbackInstructions\", escalation_owner AS \"escalationOwner\", contract_sha256 AS \"executionContractDigest\", created_at AS \"createdAt\" FROM issue_execution_contracts WHERE issue_id = $1 ORDER BY execution_contract_revision DESC", [request.params.id]),
      pool.query("SELECT review_source_verification_run_id AS \"reviewSourceVerificationRunId\" FROM issues WHERE id = $1", [request.params.id]),
      pool.query(`SELECT meeting.id, meeting.agenda, meeting.status, meeting.decision_markdown AS "decisionMarkdown", meeting.decision_reason AS "decisionReason", meeting.created_at AS "createdAt", meeting.decided_at AS "decidedAt",
        COALESCE(json_agg(json_build_object('id', contribution.id, 'agentName', agent.name, 'kind', contribution.kind, 'bodyMarkdown', contribution.body_markdown, 'confidence', contribution.confidence, 'createdAt', contribution.created_at) ORDER BY contribution.created_at) FILTER (WHERE contribution.id IS NOT NULL), '[]'::json) AS contributions
        FROM agent_meetings meeting LEFT JOIN agent_meeting_contributions contribution ON contribution.meeting_id = meeting.id
        LEFT JOIN agents agent ON agent.id = contribution.agent_id
        WHERE meeting.company_id = $1 AND meeting.issue_id = $2
        GROUP BY meeting.id ORDER BY meeting.created_at DESC`, [currentCompanyId(), request.params.id])
    ]); response.json({ comments: comments.rows, events: events.rows.map((event) => ({ ...event, payload: publicActivityEventPayload(event.payload) })), workProducts: products.rows, checkpoints: checkpoints.rows, runs: runs.rows, verificationRuns: verificationRuns.rows, verificationResults: verificationResults.rows, executionContracts: executionContracts.rows, reviewSourceVerificationRunId: reviewSource.rows[0]?.reviewSourceVerificationRunId ?? null, meetings: meetings.rows });
  });

  app.get("/api/agents", async (_request, response) => {
    requireAnyRole("owner");
    const result = await pool.query("SELECT a.id, a.slug, a.name, a.role, a.runtime_type AS \"runtimeType\", a.model, a.heartbeat_mode AS \"heartbeatMode\", a.wake_interval_seconds AS \"wakeIntervalSeconds\", a.max_runtime_seconds AS \"maxRuntimeSeconds\", a.max_monthly_cents AS \"maxMonthlyCents\", a.monthly_spend_cents AS \"monthlySpendCents\", a.estimated_run_cents AS \"estimatedRunCents\", a.allowed_tools AS \"allowedTools\", a.workspace_root_key AS \"workspaceRootKey\", a.workspace_relative_path AS \"workspaceRelativePath\", a.status, profile.id AS \"activePromptProfileId\", profile.version AS \"activePromptProfileVersion\", profile.content_sha256 AS \"activePromptProfileDigest\" FROM agents a LEFT JOIN agent_prompt_profiles profile ON profile.id = a.active_prompt_profile_id WHERE a.company_id = $1 ORDER BY a.heartbeat_mode DESC, a.role", [currentCompanyId()]);
    response.json(result.rows);
  });

  app.get("/api/agency-agent-templates", async (_request, response) => {
    requireAnyRole("owner");
    response.json(await listAgencyAgentTemplates());
  });

  app.get("/api/collaboration-handoffs", async (_request, response) => {
    const result = await pool.query(`SELECT h.id, h.issue_id AS "issueId", i.identifier AS "issueIdentifier", i.title AS "issueTitle", h.from_agent_id AS "fromAgentId", source.name AS "fromAgentName", h.to_agent_id AS "toAgentId", recipient.name AS "toAgentName", h.kind, h.message, h.status, h.created_at AS "createdAt", h.completed_at AS "completedAt", receipt.status AS "inboxStatus", receipt.status_version AS "inboxStatusVersion", receipt.delivered_at AS "deliveredAt", receipt.acknowledged_at AS "acknowledgedAt", receipt.acted_at AS "actedAt", COALESCE(array_agg(DISTINCT product.title) FILTER (WHERE product.id IS NOT NULL), '{}') AS "workProductTitles" FROM agent_collaboration_handoffs h JOIN issues i ON i.id = h.issue_id AND i.company_id = h.company_id JOIN agents source ON source.id = h.from_agent_id AND source.company_id = h.company_id JOIN agents recipient ON recipient.id = h.to_agent_id AND recipient.company_id = h.company_id LEFT JOIN agent_inbox_receipts receipt ON receipt.handoff_id = h.id AND receipt.company_id = h.company_id LEFT JOIN work_products product ON product.issue_id = i.id AND product.company_id = h.company_id WHERE h.company_id = $1 GROUP BY h.id, i.identifier, i.title, source.name, recipient.name, receipt.status, receipt.status_version, receipt.delivered_at, receipt.acknowledged_at, receipt.acted_at ORDER BY CASE receipt.status WHEN 'queued' THEN 0 WHEN 'delivered' THEN 1 WHEN 'acknowledged' THEN 2 ELSE 3 END, h.created_at DESC`, [currentCompanyId()]);
    response.json(result.rows);
  });
  app.post("/api/collaboration-handoffs", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = collaborationHandoffInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      if (input.fromAgentId === input.toAgentId) throw new BadRequestError("협업 요청의 발신자와 수신자는 서로 달라야 합니다.");
      await assertAgent(client, input.fromAgentId);
      await assertAgent(client, input.toAgentId);
      const created = await client.query(`INSERT INTO agent_collaboration_handoffs (company_id, issue_id, from_agent_id, to_agent_id, kind, message) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, issue_id AS "issueId", from_agent_id AS "fromAgentId", to_agent_id AS "toAgentId", kind, message, status, created_at AS "createdAt"`, [currentCompanyId(), input.issueId, input.fromAgentId, input.toAgentId, input.kind, input.message]);
      if (!created.rows[0]) throw new Error("협업 요청을 만들지 못했습니다.");
      await client.query("INSERT INTO agent_inbox_receipts (company_id, handoff_id, recipient_agent_id) VALUES ($1, $2, $3)", [currentCompanyId(), created.rows[0].id, input.toAgentId]);
      await activity(client, input.issueId, "human", null, "agent.collaboration.requested", { handoffId: created.rows[0].id, fromAgentId: input.fromAgentId, toAgentId: input.toAgentId, kind: input.kind });
      return created.rows[0];
    });
    response.status(201).json(result);
  });
  app.patch("/api/agent-inbox/:handoffId", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = inboxReceiptStatusInput.parse(request.body);
    const result = await pool.query(`UPDATE agent_inbox_receipts
      SET status = $1, status_version = status_version + 1,
          delivered_at = CASE WHEN $1 = 'delivered' THEN now() ELSE delivered_at END,
          acknowledged_at = CASE WHEN $1 = 'acknowledged' THEN now() ELSE acknowledged_at END,
          acted_at = CASE WHEN $1 = 'acted' THEN now() ELSE acted_at END
      WHERE handoff_id = $2 AND company_id = $3 AND status_version = $4
        AND (
          ($1 = 'delivered' AND status = 'queued')
          OR ($1 = 'acknowledged' AND status = 'delivered')
          OR ($1 = 'acted' AND status = 'acknowledged')
          OR ($1 IN ('expired', 'cancelled') AND status IN ('queued', 'delivered', 'acknowledged'))
        )
      RETURNING status, status_version AS "statusVersion"`, [input.status, request.params.handoffId, currentCompanyId(), input.expectedStatusVersion]);
    if (!result.rows[0]) {
      const receipt = await pool.query("SELECT 1 FROM agent_inbox_receipts WHERE handoff_id = $1 AND company_id = $2", [request.params.handoffId, currentCompanyId()]);
      if (!receipt.rowCount) throw new ResourceNotFoundError("Inbox receipt를 찾을 수 없습니다.");
      return response.status(409).json({ error: "Inbox receipt가 이미 변경되었거나 허용되지 않은 전이입니다." });
    }
    response.json(result.rows[0]);
  });
  app.patch("/api/collaboration-handoffs/:id", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = collaborationHandoffStatusInput.parse(request.body);
    const result = await pool.query(`UPDATE agent_collaboration_handoffs SET status = $1, completed_at = CASE WHEN $1 = 'completed' THEN now() ELSE NULL END WHERE id = $2 AND company_id = $3 AND status IN ('pending', 'accepted') RETURNING id, status, completed_at AS "completedAt"`, [input.status, request.params.id, currentCompanyId()]);
    if (!result.rows[0]) throw new ResourceNotFoundError("변경 가능한 협업 요청을 찾을 수 없습니다.");
    response.json(result.rows[0]);
  });

  app.post("/api/agents", async (request, response) => {
    requireAnyRole("owner");
    const input = agentHireInput.parse(request.body);
    const template = await loadAgencyAgentTemplate(input.templateSlug);
    const created = await withTransaction(pool, async (client) => {
      // 활성 profile 제약은 transaction 종료 시점에 검증된다. 두 ID를 먼저 고정해야
      // 직원 생성과 immutable v1 profile 생성이 하나의 유효한 상태로 commit된다.
      const employeeId = randomUUID();
      const profileId = randomUUID();
      await client.query("SET CONSTRAINTS agents_active_prompt_profile_fk DEFERRED");
      const agent = await client.query<{ id: string; slug: string; name: string; role: string }>(
        `INSERT INTO agents (id, company_id, slug, name, role, system_prompt, runtime_type, model, allowed_tools, wake_interval_seconds, workspace_root_key, workspace_relative_path, active_prompt_profile_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '["filesystem"]', 300, 'agents', $3 || '/workspace', $9)
         RETURNING id, slug, name, role`,
        [employeeId, currentCompanyId(), input.slug, input.name, template.name, template.prompt, input.runtimeType, input.model, profileId]
      );
      const employee = agent.rows[0];
      if (!employee) throw new Error("고용한 직원을 읽지 못했습니다.");
      const profileInput = { roleTemplateName: `agency-agents/${template.slug}`, roleTemplateMarkdown: template.prompt, agentOverlayMarkdown: "" };
      const profile = await client.query<{ id: string; version: number; contentSha256: string }>(
        `INSERT INTO agent_prompt_profiles (id, company_id, agent_id, version, status, role_template_name, role_template_markdown, agent_overlay_markdown, content_sha256, approved_at, activated_at)
         VALUES ($1, $2, $3, 1, 'active', $4, $5, '', $6, now(), now())
         RETURNING id, version, content_sha256 AS "contentSha256"`,
        [profileId, currentCompanyId(), employee.id, profileInput.roleTemplateName, profileInput.roleTemplateMarkdown, promptProfileContentSha256(profileInput)]
      );
      const activeProfile = profile.rows[0];
      if (!activeProfile) throw new Error("기본 Agency Agents 프롬프트 프로필을 만들지 못했습니다.");
      const curatedSkills = await assignCuratedSkills(client, employee.id, template.slug, template.name);
      await audit(client, "human", null, "agent.hired.from_agency_template", { agentId: employee.id, templateSlug: template.slug, sourcePath: template.sourcePath, promptProfileVersion: activeProfile.version, contentSha256: activeProfile.contentSha256, curatedSkillSlugs: curatedSkills.skillSlugs });
      return { ...employee, templateSlug: template.slug, promptProfileVersion: activeProfile.version, curatedSkillSlugs: curatedSkills.skillSlugs };
    });
    response.status(201).json(created);
  });

  app.get("/api/agents/execution-profiles", async (_request, response) => {
    requireAnyRole("owner", "operator");
    const result = await pool.query(
      `SELECT id, name, role, status, allowed_tools AS "allowedTools",
              (workspace_path IS NULL) AS "workspaceConfigured"
       FROM agents
       WHERE company_id = $1
       ORDER BY role`,
      [currentCompanyId()]
    );
    response.json(result.rows);
  });

  app.post("/api/agents/:id/sync-curated-skills", async (request, response) => {
    requireAnyRole("owner");
    const agentId = z.string().uuid().parse(request.params.id);
    const result = await withTransaction(pool, async (client) => {
      const agent = await client.query<{ role: string; roleTemplateName: string | null }>(
        `SELECT agent.role, profile.role_template_name AS "roleTemplateName"
         FROM agents AS agent
         LEFT JOIN agent_prompt_profiles AS profile ON profile.id = agent.active_prompt_profile_id
         WHERE agent.id = $1 AND agent.company_id = $2`,
        [agentId, currentCompanyId()]
      );
      const employee = agent.rows[0];
      if (!employee) throw new ResourceNotFoundError("직원을 찾을 수 없습니다.");
      const assigned = await assignCuratedSkills(client, agentId, employee.roleTemplateName, employee.role);
      await audit(client, "human", null, "agent.curated_skills.synced", { agentId, skillSlugs: assigned.skillSlugs });
      return assigned;
    });
    response.json(result);
  });

  app.get("/api/agents/:id/prompt-profiles", async (request, response) => {
    requireAnyRole("owner");
    await assertAgent(pool, request.params.id);
    const result = await pool.query(
      `SELECT profile.id, profile.version, profile.status, profile.role_template_name AS "roleTemplateName",
              profile.role_template_markdown AS "roleTemplateMarkdown", profile.agent_overlay_markdown AS "agentOverlayMarkdown",
              profile.content_sha256 AS "contentSha256", profile.approved_at AS "approvedAt",
              profile.activated_at AS "activatedAt", profile.created_at AS "createdAt",
              (agent.active_prompt_profile_id = profile.id) AS "isActive"
       FROM agent_prompt_profiles profile
       JOIN agents agent ON agent.id = profile.agent_id
       WHERE profile.company_id = $1 AND profile.agent_id = $2
       ORDER BY profile.version DESC`,
      [currentCompanyId(), request.params.id]
    );
    response.json(result.rows);
  });

  app.post("/api/agents/:id/prompt-profiles", async (request, response) => {
    requireAnyRole("owner");
    const input = promptProfileInput.parse(request.body);
    const created = await withTransaction(pool, async (client) => {
      await assertAgent(client, request.params.id);
      // 같은 Agent row lock으로 revision 번호 생성 경쟁을 직렬화한다. 집계 SELECT에는 FOR UPDATE를 붙일 수 없다.
      await client.query("SELECT id FROM agents WHERE id = $1 AND company_id = $2 FOR UPDATE", [request.params.id, currentCompanyId()]);
      const version = await client.query<{ version: number }>("SELECT COALESCE(max(version), 0)::int + 1 AS version FROM agent_prompt_profiles WHERE company_id = $1 AND agent_id = $2", [currentCompanyId(), request.params.id]);
      const nextVersion = version.rows[0]?.version;
      if (!nextVersion) throw new Error("프롬프트 프로필 version을 만들지 못했습니다.");
      const contentSha256 = promptProfileContentSha256(input);
      const result = await client.query(
        `INSERT INTO agent_prompt_profiles (company_id, agent_id, version, status, role_template_name, role_template_markdown, agent_overlay_markdown, content_sha256)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7)
         RETURNING id, version, status, role_template_name AS "roleTemplateName", role_template_markdown AS "roleTemplateMarkdown", agent_overlay_markdown AS "agentOverlayMarkdown", content_sha256 AS "contentSha256", created_at AS "createdAt"`,
        [currentCompanyId(), request.params.id, nextVersion, input.roleTemplateName, input.roleTemplateMarkdown, input.agentOverlayMarkdown, contentSha256]
      );
      await audit(client, "human", null, "agent.prompt_profile.drafted", { agentId: request.params.id, version: nextVersion, contentSha256 });
      return result.rows[0];
    });
    response.status(201).json(created);
  });

  app.post("/api/agents/:id/prompt-profiles/:profileId/approve", async (request, response) => {
    requireAnyRole("owner");
    response.json(await transitionPromptProfile(pool, request.params.id, request.params.profileId, "approve"));
  });

  app.post("/api/agents/:id/prompt-profiles/:profileId/activate", async (request, response) => {
    requireAnyRole("owner");
    response.json(await transitionPromptProfile(pool, request.params.id, request.params.profileId, "activate"));
  });

  app.patch("/api/agents/:id/policy", async (request, response) => {
    requireAnyRole("owner");
    const input = agentPolicyInput.parse(request.body);
    const workspace = input.workspace === undefined
      ? undefined
      : input.workspace === null
        ? null
        : configuredWorkspaceReference(input.workspace);
    const workspaceChanged = workspace !== undefined;
    const result = await withTransaction(pool, async (client) => {
      if (input.heartbeatMode === "executive" && input.status !== "active") {
        throw new BadRequestError("전체총괄은 active 상태여야 합니다.");
      }
      if (input.heartbeatMode === "executive") {
        const existing = await client.query<{ id: string }>("SELECT id FROM agents WHERE company_id = $1 AND heartbeat_mode = 'executive' AND id <> $2 FOR UPDATE", [currentCompanyId(), request.params.id]);
        if (existing.rowCount) throw new BadRequestError("회사 전체총괄은 한 명만 지정할 수 있습니다.");
      } else {
        const existing = await client.query<{ id: string }>("SELECT id FROM agents WHERE company_id = $1 AND heartbeat_mode = 'executive' AND id <> $2 FOR UPDATE", [currentCompanyId(), request.params.id]);
        if (!existing.rowCount) throw new BadRequestError("전체총괄을 먼저 다른 직원에게 지정해야 합니다.");
      }
      const updated = await client.query(
        `UPDATE agents
         SET runtime_type = $1,
             model = $2,
             heartbeat_mode = $3,
             wake_interval_seconds = $4,
             max_runtime_seconds = $5,
             max_monthly_cents = $6,
             estimated_run_cents = $7,
             allowed_tools = $8,
             status = $9,
             workspace_path = CASE WHEN $10 THEN NULL ELSE workspace_path END,
             workspace_root_key = CASE WHEN $10 THEN $11 ELSE workspace_root_key END,
             workspace_relative_path = CASE WHEN $10 THEN $12 ELSE workspace_relative_path END
         WHERE id = $13 AND company_id = $14
         RETURNING id, runtime_type AS "runtimeType", model, heartbeat_mode AS "heartbeatMode", status,
                   workspace_root_key AS "workspaceRootKey", workspace_relative_path AS "workspaceRelativePath"`,
        [input.runtimeType, input.model, input.heartbeatMode, input.wakeIntervalSeconds, input.maxRuntimeSeconds, input.maxMonthlyCents, input.estimatedRunCents, JSON.stringify(input.allowedTools), input.status, workspaceChanged, workspace?.rootKey ?? null, workspace?.relativePath ?? null, request.params.id, currentCompanyId()]
      );
      if (updated.rowCount) {
        await audit(client, "human", null, "agent.policy.updated", {
          agentId: request.params.id,
          runtimeType: input.runtimeType,
          heartbeatMode: input.heartbeatMode,
          allowedTools: input.allowedTools,
          workspaceChanged,
          workspace: workspaceChanged ? workspace ?? null : "unchanged"
        });
      }
      return updated;
    });
    if (!result.rowCount) return response.status(404).json({ error: "직원을 찾을 수 없습니다." });
    response.json(result.rows[0]);
  });


  app.get("/api/tasks", async (request, response) => {
    const status = typeof request.query.status === "string" ? request.query.status : undefined;
    const result = await pool.query(
      `SELECT t.id, t.title, t.objective, t.next_action AS "nextAction", t.status, t.priority, t.updated_at AS "updatedAt",
              a.id AS "ownerAgentId", a.name AS "ownerName", a.role AS "ownerRole"
       FROM tasks t LEFT JOIN agents a ON a.id = t.owner_agent_id
       WHERE t.company_id = $1 ${status ? "AND t.status = $2" : ""}
       ORDER BY t.priority ASC, t.updated_at DESC`,
      status ? [currentCompanyId(), status] : [currentCompanyId()]
    );
    response.json(result.rows);
  });

  app.post("/api/tasks", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = taskInput.parse(request.body);
    if (input.ownerAgentId) await assertAgent(pool, input.ownerAgentId);
    const result = await withTransaction(pool, async (client) => {
      const created = await client.query(
        `INSERT INTO tasks (company_id, owner_agent_id, title, objective, next_action, priority)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, title, objective, next_action AS "nextAction", status, priority, updated_at AS "updatedAt"`,
        [currentCompanyId(), input.ownerAgentId, input.title, input.objective, input.nextAction, input.priority]
      );
      const task = created.rows[0];
      if (!task) throw new Error("생성한 Task를 읽지 못했습니다.");
      await audit(client, "human", null, "task.created", { taskId: task.id });
      return task;
    });
    response.status(201).json(result);
  });

  app.patch("/api/tasks/:id", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = taskStatusInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const updated = await client.query(
        `UPDATE tasks SET status = $1, next_action = $2 WHERE id = $3 AND company_id = $4
         RETURNING id, status, next_action AS "nextAction", updated_at AS "updatedAt"`,
        [input.status, input.nextAction, request.params.id, currentCompanyId()]
      );
      if (updated.rowCount) await audit(client, "human", null, "task.updated", { taskId: request.params.id, status: input.status });
      return updated;
    });
    if (!result.rowCount) return response.status(404).json({ error: "업무를 찾을 수 없습니다." });
    response.json(result.rows[0]);
  });

  app.get("/api/wiki", async (_request, response) => {
    const result = await pool.query("SELECT id, path, title, body_markdown AS \"bodyMarkdown\", category, scope, scope_ref AS \"scopeRef\", tags, authority, expires_at AS \"expiresAt\", source, version, updated_at AS \"updatedAt\" FROM wiki_pages WHERE company_id = $1 AND status = 'approved' ORDER BY path", [currentCompanyId()]);
    response.json(result.rows);
  });

  app.post("/api/wiki", async (request, response) => {
    requireAnyRole("owner", "approver");
    const input = wikiInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const upserted = await client.query(
        `INSERT INTO wiki_pages (company_id, path, title, body_markdown, category, scope, scope_ref, tags, authority, expires_at, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (company_id, path) DO UPDATE SET title = EXCLUDED.title, body_markdown = EXCLUDED.body_markdown, category = EXCLUDED.category, scope = EXCLUDED.scope, scope_ref = EXCLUDED.scope_ref, tags = EXCLUDED.tags, authority = EXCLUDED.authority, expires_at = EXCLUDED.expires_at, source = EXCLUDED.source, version = wiki_pages.version + 1
         RETURNING id, path, title, body_markdown AS "bodyMarkdown", category, scope, scope_ref AS "scopeRef", tags, authority, expires_at AS "expiresAt", source, version, updated_at AS "updatedAt"`,
        [currentCompanyId(), input.path, input.title, input.bodyMarkdown, input.category, input.scope, input.scopeRef, JSON.stringify(input.tags), input.authority, input.expiresAt, input.source]
      );
      const page = upserted.rows[0];
      if (!page) throw new Error("저장한 Wiki 문서를 읽지 못했습니다.");
      await audit(client, "human", null, "wiki.upserted", { path: input.path });
      return page;
    });
    response.status(201).json(result);
  });

  app.get("/api/memory-proposals", async (_request, response) => {
    const result = await pool.query(
      `SELECT m.id, m.title, m.claim, m.evidence, m.reuse_when AS "reuseWhen", m.confidence::float AS confidence, m.visibility, m.status, m.created_at AS "createdAt", a.name AS "agentName", a.slug AS "agentSlug", t.title AS "taskTitle", p.slug AS "projectSlug", p.name AS "projectName"
       FROM memory_proposals m JOIN agents a ON a.id = m.source_agent_id LEFT JOIN tasks t ON t.id = m.task_id LEFT JOIN projects p ON p.id = m.project_id AND p.company_id = m.company_id
       WHERE m.company_id = $1 ORDER BY CASE m.status WHEN 'pending' THEN 0 ELSE 1 END, m.created_at DESC`, [currentCompanyId()]
    );
    response.json(result.rows);
  });

  app.get("/api/skills", async (_request, response) => {
    const result = await pool.query("SELECT id, slug, title, description, content_markdown AS \"contentMarkdown\", scope, scope_ref AS \"scopeRef\", version, status, source, origin_name AS \"originName\", origin_url AS \"originUrl\", origin_revision AS \"originRevision\", license_spdx AS \"licenseSpdx\", selection_reason AS \"selectionReason\", objective, acceptance_criteria AS \"acceptanceCriteria\", verification_plan AS \"verificationPlan\", recommended_roles AS \"recommendedRoles\", updated_at AS \"updatedAt\" FROM skills WHERE company_id = $1 ORDER BY status, slug, version DESC", [currentCompanyId()]);
    response.json(result.rows);
  });

  app.get("/api/checkpoints", async (request, response) => {
    const taskId = z.string().uuid().optional().parse(request.query.taskId);
    const result = await pool.query(
      `SELECT c.id, c.task_id AS "taskId", c.summary, c.artifacts, c.verification, c.blockers, c.next_action AS "nextAction", c.created_at AS "createdAt", a.name AS "agentName", t.title AS "taskTitle"
       FROM task_checkpoints c JOIN agents a ON a.id = c.agent_id JOIN tasks t ON t.id = c.task_id
       WHERE t.company_id = $1 ${taskId ? "AND c.task_id = $2" : ""} ORDER BY c.created_at DESC LIMIT 100`, taskId ? [currentCompanyId(), taskId] : [currentCompanyId()]
    );
    response.json(result.rows);
  });

  app.get("/api/approvals", async (_request, response) => {
    requireAnyRole("owner", "approver");
    const result = await pool.query("SELECT id, task_id AS \"taskId\", kind, payload, status, decision_note AS \"decisionNote\", created_at AS \"createdAt\" FROM approvals WHERE company_id = $1 ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC", [currentCompanyId()]);
    response.json(result.rows);
  });

  app.post("/api/approvals/:id/:decision", async (request, response) => {
    requireAnyRole("owner", "approver");
    const decision = z.enum(["approve", "reject"]).parse(request.params.decision);
    const input = decisionInput.parse(request.body);
    const status = decision === "approve" ? "approved" : "rejected";
    const approval = await withTransaction(pool, async (client) => {
      const updated = await client.query("UPDATE approvals SET status = $1, decision_note = $2, decided_at = now() WHERE id = $3 AND company_id = $4 AND status = 'pending' RETURNING id, kind, task_id AS \"taskId\"", [status, input.decisionNote, request.params.id, currentCompanyId()]);
      const item = updated.rows[0];
      if (!item) return undefined;
      if (item.taskId && item.kind === "task_completion" && decision === "approve") await client.query("UPDATE tasks SET status = 'done' WHERE id = $1 AND company_id = $2", [item.taskId, currentCompanyId()]);
      await audit(client, "human", null, `approval.${status}`, { approvalId: item.id });
      return item;
    });
    if (!approval) return response.status(404).json({ error: "검토 대기 승인을 찾을 수 없습니다." });
    response.json({ ...approval, status });
  });

  app.post("/api/skills", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = skillInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      // 같은 스킬의 새 제안은 이전 승인본을 수정하지 않아, 실행 중인 직원의 재현성을 보존한다.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${currentCompanyId()}:${input.slug}`]);
      const created = await client.query("INSERT INTO skills (company_id, slug, title, description, content_markdown, scope, scope_ref, source, version) VALUES ($1, $2, $3, $4, $5, $6, $7, 'human', (SELECT COALESCE(MAX(version), 0) + 1 FROM skills WHERE company_id = $1 AND slug = $2)) RETURNING id, slug, title, version, status", [currentCompanyId(), input.slug, input.title, input.description, input.contentMarkdown, input.scope, input.scopeRef]);
      const skill = created.rows[0];
      if (!skill) throw new Error("생성한 Skill을 읽지 못했습니다.");
      await audit(client, "human", null, "skill.proposed", { skillId: skill.id });
      return skill;
    });
    response.status(201).json(result);
  });

  app.post("/api/skills/:id/approve", async (request, response) => {
    requireAnyRole("owner", "approver");
    const input = decisionInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const updated = await client.query("UPDATE skills SET status = 'approved' WHERE id = $1 AND company_id = $2 AND status = 'pending' RETURNING id, slug, status", [request.params.id, currentCompanyId()]);
      if (updated.rowCount) await audit(client, "human", null, "skill.approved", { skillId: request.params.id, note: input.decisionNote });
      return updated;
    });
    if (!result.rowCount) return response.status(404).json({ error: "검토 대기 스킬을 찾을 수 없습니다." });
    response.json(result.rows[0]);
  });

  app.post("/api/agents/:agentId/skills/:skillId", async (request, response) => {
    requireAnyRole("owner");
    const agentId = z.string().uuid().parse(request.params.agentId); const skillId = z.string().uuid().parse(request.params.skillId);
    const input = z.object({ required: z.boolean().default(false), enabled: z.boolean().default(true) }).parse(request.body);
    const assigned = await withTransaction(pool, async (client) => {
      await assertAgent(client, agentId);
      const skill = await client.query("SELECT 1 FROM skills WHERE id = $1 AND company_id = $2 AND status = 'approved'", [skillId, currentCompanyId()]);
      if (!skill.rowCount) return false;
      await client.query("INSERT INTO agent_skill_assignments (agent_id, skill_id, required, enabled) VALUES ($1, $2, $3, $4) ON CONFLICT (agent_id, skill_id) DO UPDATE SET required = EXCLUDED.required, enabled = EXCLUDED.enabled", [agentId, skillId, input.required, input.enabled]);
      await audit(client, "human", null, "skill.assigned", { agentId, skillId, required: input.required });
      return true;
    });
    if (!assigned) return response.status(400).json({ error: "승인된 스킬만 배정할 수 있습니다." });
    response.status(204).end();
  });

  app.post("/api/memory-proposals/:id/approve", async (request, response) => {
    requireAnyRole("owner", "approver");
    const input = decisionInput.parse(request.body);
    const approved = await withTransaction(pool, async (client) => {
      const proposal = await client.query("UPDATE memory_proposals SET status = 'approved', decision_note = $1, decided_at = now() WHERE id = $2 AND company_id = $3 AND status = 'pending' RETURNING *", [input.decisionNote, request.params.id, currentCompanyId()]);
      const item = proposal.rows[0];
      if (!item) return undefined;
      const agent = await client.query<{ slug: string }>("SELECT slug FROM agents WHERE id = $1 AND company_id = $2", [item.source_agent_id, currentCompanyId()]);
      const sourceSlug = agent.rows[0]?.slug;
      if (!sourceSlug) throw new Error("기억을 만든 직원을 찾을 수 없습니다.");
      const project = item.project_id ? await client.query<{ slug: string }>("SELECT slug FROM projects WHERE id = $1 AND company_id = $2", [item.project_id, currentCompanyId()]) : undefined;
      const projectSlug = project?.rows[0]?.slug;
      const isPersonal = item.visibility === "personal";
      const path = projectSlug ? `projects/${projectSlug}/knowledge/${slug(item.title)}-${item.id.slice(0, 8)}` : isPersonal ? `agents/${sourceSlug}/memory/${slug(item.title)}-${item.id.slice(0, 8)}` : `company/knowledge/${slug(item.title)}-${item.id.slice(0, 8)}`;
      await client.query(
        `INSERT INTO wiki_pages (company_id, path, title, body_markdown, category, scope, scope_ref, source, source_agent_id, source_project_id)
         VALUES ($1, $2, $3, $4, 'knowledge', $5, $6, 'approved_agent', $7, $8)`,
        [currentCompanyId(), path, item.title, renderKnowledge(item), projectSlug ? "project" : isPersonal ? "agent" : "company", projectSlug ?? (isPersonal ? sourceSlug : null), item.source_agent_id, item.project_id]
      );
      await audit(client, "human", null, "memory.approved", { proposalId: item.id, path });
      return { id: item.id, path };
    });
    if (!approved) return response.status(404).json({ error: "검토 대기 기억 후보를 찾을 수 없습니다." });
    response.json({ ...approved, status: "approved" });
  });

  app.post("/api/memory-proposals/:id/reject", async (request, response) => {
    requireAnyRole("owner", "approver");
    const input = decisionInput.parse(request.body);
    const result = await withTransaction(pool, async (client) => {
      const updated = await client.query("UPDATE memory_proposals SET status = 'rejected', decision_note = $1, decided_at = now() WHERE id = $2 AND company_id = $3 AND status = 'pending' RETURNING id", [input.decisionNote, request.params.id, currentCompanyId()]);
      if (updated.rowCount) await audit(client, "human", null, "memory.rejected", { proposalId: request.params.id });
      return updated;
    });
    if (!result.rowCount) return response.status(404).json({ error: "검토 대기 기억 후보를 찾을 수 없습니다." });
    response.json({ id: request.params.id, status: "rejected" });
  });

  app.get("/api/learning-proposals", async (_request, response) => {
    const result = await pool.query(`SELECT proposal.id, proposal.issue_id AS "issueId", issue.identifier AS "issueIdentifier", proposal.source_agent_id AS "sourceAgentId", agent.name AS "sourceAgentName", proposal.heartbeat_run_id AS "heartbeatRunId", proposal.verification_run_id AS "verificationRunId", proposal.target_kind AS "targetKind", proposal.scope, proposal.title, proposal.rationale, proposal.expected_outcome AS "expectedOutcome", proposal.payload, proposal.status, proposal.decision_note AS "decisionNote", proposal.decided_at AS "decidedAt", proposal.rollback_of_id AS "rollbackOfId", proposal.created_at AS "createdAt" FROM learning_proposals proposal JOIN issues issue ON issue.id = proposal.issue_id AND issue.company_id = proposal.company_id LEFT JOIN agents agent ON agent.id = proposal.source_agent_id AND agent.company_id = proposal.company_id WHERE proposal.company_id = $1 ORDER BY CASE proposal.status WHEN 'pending_review' THEN 0 ELSE 1 END, proposal.created_at DESC`, [currentCompanyId()]);
    response.json(result.rows);
  });
  app.post("/api/learning-proposals", async (request, response) => {
    requireAnyRole("owner", "operator");
    const input = learningProposalInput.parse(request.body);
    const created = await withTransaction(pool, async (client) => {
      const evidence = await client.query<{ issueId: string; outcome: string; executionContractRevision: number; executionContractDigest: string }>("SELECT issue_id AS \"issueId\", outcome, execution_contract_revision AS \"executionContractRevision\", execution_contract_sha256 AS \"executionContractDigest\" FROM issue_verification_runs WHERE id = $1 AND company_id = $2", [input.verificationRunId, currentCompanyId()]);
      if (evidence.rows[0]?.issueId !== input.issueId || evidence.rows[0]?.outcome !== "passed" || evidence.rows[0].executionContractRevision !== input.executionContractRevision || evidence.rows[0].executionContractDigest !== input.executionContractDigest) throw new BadRequestError("학습 제안은 같은 Issue·계약의 PASS verification run에만 결속할 수 있습니다.");
      if (input.sourceAgentId) await assertAgent(client, input.sourceAgentId);
      if (input.heartbeatRunId) {
        const run = await client.query("SELECT 1 FROM heartbeat_runs WHERE id = $1 AND issue_id = $2 AND company_id = $3", [input.heartbeatRunId, input.issueId, currentCompanyId()]);
        if (!run.rowCount) throw new BadRequestError("heartbeat run이 source Issue에 결속되지 않았습니다.");
      }
      const row = await client.query(`INSERT INTO learning_proposals (company_id, issue_id, source_agent_id, heartbeat_run_id, verification_run_id, execution_contract_revision, execution_contract_sha256, target_kind, scope, title, rationale, expected_outcome, payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, status, created_at AS "createdAt"`, [currentCompanyId(), input.issueId, input.sourceAgentId, input.heartbeatRunId, input.verificationRunId, input.executionContractRevision, input.executionContractDigest, input.targetKind, input.scope, input.title, input.rationale, input.expectedOutcome, JSON.stringify(input.payload)]);
      if (!row.rows[0]) throw new Error("학습 제안을 만들지 못했습니다.");
      await activity(client, input.issueId, "human", null, "learning.proposed", { learningProposalId: row.rows[0].id, targetKind: input.targetKind, verificationRunId: input.verificationRunId });
      await audit(client, "human", null, "learning.proposed", { learningProposalId: row.rows[0].id, issueId: input.issueId });
      return row.rows[0];
    });
    response.status(201).json(created);
  });
  app.post("/api/learning-proposals/:id/:decision", async (request, response) => {
    requireAnyRole("owner", "approver");
    const decision = z.enum(["approve", "reject", "rollback"]).parse(request.params.decision);
    const input = decisionInput.parse(request.body);
    const status = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "rolled_back";
    const result = await withTransaction(pool, async (client) => {
      const proposal = await client.query<LearningProposalRow>(`SELECT proposal.*, issue.project_id AS "projectId" FROM learning_proposals proposal JOIN issues issue ON issue.id = proposal.issue_id AND issue.company_id = proposal.company_id WHERE proposal.id = $1 AND proposal.company_id = $2 AND proposal.status = $3 FOR UPDATE`, [request.params.id, currentCompanyId(), decision === "rollback" ? "approved" : "pending_review"]);
      const row = proposal.rows[0];
      if (!row) return undefined;
      const evidence = await client.query<{ outcome: string; executionContractRevision: number; executionContractDigest: string }>("SELECT outcome, execution_contract_revision AS \"executionContractRevision\", execution_contract_sha256 AS \"executionContractDigest\" FROM issue_verification_runs WHERE id = $1 AND company_id = $2", [row.verification_run_id, currentCompanyId()]);
      if (decision === "approve" && (evidence.rows[0]?.outcome !== "passed" || evidence.rows[0].executionContractRevision !== row.execution_contract_revision || evidence.rows[0].executionContractDigest !== row.execution_contract_sha256)) throw new BadRequestError("현재 PASS verifier evidence와 계약 결속이 유지되지 않아 학습 제안을 적용할 수 없습니다.");
      const applied = decision === "approve" ? await applyLearningProposal(client, row, currentCompanyId()) : decision === "rollback" ? await rollbackLearningProposal(client, row, currentCompanyId()) : null;
      const updated = await client.query(`UPDATE learning_proposals SET status = $1, decision_note = $2, decided_at = now(), decided_by_principal_id = $3, applied_target_id = COALESCE($4, applied_target_id), applied_revision = COALESCE($5, applied_revision), rollback_state = COALESCE($6, rollback_state) WHERE id = $7 AND company_id = $8 RETURNING id, issue_id AS "issueId", target_kind AS "targetKind", status, applied_target_id AS "appliedTargetId", applied_revision AS "appliedRevision"`, [status, input.decisionNote, currentAuth().principalId, applied?.targetId ?? null, applied?.revision ?? null, applied?.rollbackState ? JSON.stringify(applied.rollbackState) : null, row.id, currentCompanyId()]);
      const outcome = updated.rows[0];
      if (!outcome) throw new Error("학습 제안 결정을 저장하지 못했습니다.");
      await activity(client, outcome.issueId, "human", null, `learning.${status}`, { learningProposalId: outcome.id, targetKind: outcome.targetKind, appliedTargetId: outcome.appliedTargetId, appliedRevision: outcome.appliedRevision });
      await audit(client, "human", null, `learning.${status}`, { learningProposalId: outcome.id, note: input.decisionNote, appliedTargetId: outcome.appliedTargetId, appliedRevision: outcome.appliedRevision });
      return outcome;
    });
    if (!result) return response.status(404).json({ error: "결정 가능한 학습 제안을 찾을 수 없습니다." });
    response.json(result);
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (isPayloadTooLargeError(error)) return response.status(413).json({ error: "요청 본문은 256 KiB 이하여야 합니다.", code: "REQUEST_BODY_TOO_LARGE" });
    if (error instanceof AuthenticationError || error instanceof AuthorizationError || error instanceof BadRequestError) return response.status(error.statusCode).json({ error: error.message, code: error.code });
    if (error instanceof IssueTransitionError) return response.status(error.statusCode).json({ error: error.message });
    if (error instanceof WorkspacePolicyError) return response.status(400).json({ error: error.message, code: error.code });
    if (error instanceof ResourceNotFoundError) return response.status(404).json({ error: error.message });
    if (error instanceof z.ZodError) return response.status(400).json({ error: "입력 형식이 올바르지 않습니다.", details: error.issues });
    console.error(redactValue({ requestId: response.locals.requestId, error }));
    response.status(500).json({ error: "서버 오류가 발생했습니다." });
  });
  return app;
}

async function applyLearningProposal(client: DatabaseQueryable, proposal: LearningProposalRow, companyId: string): Promise<{ targetId: string; revision: number; rollbackState: Record<string, unknown> }> {
  if (proposal.target_kind === "memory") {
    const payload = learningMemoryPayload.parse(proposal.payload);
    const project = proposal.scope === "project" && proposal.projectId
      ? await client.query<{ slug: string }>("SELECT slug FROM projects WHERE id = $1 AND company_id = $2", [proposal.projectId, companyId])
      : undefined;
    const projectSlug = project?.rows[0]?.slug ?? null;
    if (proposal.scope === "project" && !projectSlug) throw new BadRequestError("Project scope 학습 제안에는 source Project가 필요합니다.");
    const path = projectSlug ? `projects/${projectSlug}/knowledge/${slug(proposal.title)}-${proposal.id.slice(0, 8)}` : `company/knowledge/${slug(proposal.title)}-${proposal.id.slice(0, 8)}`;
    const created = await client.query<{ id: string; version: number }>("INSERT INTO wiki_pages (company_id, path, title, body_markdown, category, scope, scope_ref, authority, source, source_agent_id, source_project_id) VALUES ($1,$2,$3,$4,'knowledge',$5,$6,'learned','approved_agent',$7,$8) RETURNING id, version", [companyId, path, proposal.title, `## 주장\n\n${payload.claim}\n\n## 근거\n\n${payload.evidence}\n\n## 재사용 조건\n\n${payload.reuseWhen}`, projectSlug ? "project" : "company", projectSlug, proposal.source_agent_id, proposal.projectId]);
    const row = created.rows[0]; if (!row) throw new Error("학습 memory Wiki를 만들지 못했습니다.");
    return { targetId: row.id, revision: row.version, rollbackState: { path } };
  }
  if (proposal.target_kind === "prompt_profile") {
    const payload = learningPromptProfilePayload.parse(proposal.payload);
    const agent = await client.query<{ id: string; activeProfileId: string }>("SELECT id, active_prompt_profile_id AS \"activeProfileId\" FROM agents WHERE company_id = $1 AND slug = $2 FOR UPDATE", [companyId, payload.targetAgentSlug]);
    const target = agent.rows[0]; if (!target) throw new BadRequestError("prompt profile 대상 Agent를 찾을 수 없습니다.");
    await client.query("SET CONSTRAINTS agents_active_prompt_profile_fk DEFERRED");
    const version = await client.query<{ version: number }>("SELECT COALESCE(MAX(version), 0)::int + 1 AS version FROM agent_prompt_profiles WHERE company_id = $1 AND agent_id = $2", [companyId, target.id]);
    const next = version.rows[0]?.version; if (!next) throw new Error("prompt profile revision을 계산하지 못했습니다.");
    await client.query("UPDATE agent_prompt_profiles SET status = 'retired' WHERE id = $1 AND company_id = $2 AND status = 'active'", [target.activeProfileId, companyId]);
    const created = await client.query<{ id: string }>("INSERT INTO agent_prompt_profiles (company_id, agent_id, version, status, role_template_name, role_template_markdown, agent_overlay_markdown, content_sha256, approved_at, activated_at) VALUES ($1,$2,$3,'active',$4,$5,$6,$7,now(),now()) RETURNING id", [companyId, target.id, next, payload.roleTemplateName, payload.roleTemplateMarkdown, payload.agentOverlayMarkdown, promptProfileContentSha256(payload)]);
    const row = created.rows[0]; if (!row) throw new Error("승인된 prompt profile revision을 만들지 못했습니다.");
    await client.query("UPDATE agents SET active_prompt_profile_id = $1 WHERE id = $2 AND company_id = $3", [row.id, target.id, companyId]);
    return { targetId: row.id, revision: next, rollbackState: { previousActiveProfileId: target.activeProfileId, agentId: target.id } };
  }
  if (proposal.target_kind === "skill") {
    const payload = learningSkillPayload.parse(proposal.payload);
    const project = proposal.scope === "project" && proposal.projectId ? await client.query<{ slug: string }>("SELECT slug FROM projects WHERE id = $1 AND company_id = $2", [proposal.projectId, companyId]) : undefined;
    const scopeRef = proposal.scope === "project" ? project?.rows[0]?.slug ?? null : payload.scopeRef;
    if (proposal.scope === "project" && !scopeRef) throw new BadRequestError("Project scope Skill에는 source Project가 필요합니다.");
    const version = await client.query<{ version: number }>("SELECT COALESCE(MAX(version), 0)::int + 1 AS version FROM skills WHERE company_id = $1 AND slug = $2", [companyId, payload.slug]);
    const next = version.rows[0]?.version; if (!next) throw new Error("Skill revision을 계산하지 못했습니다.");
    const created = await client.query<{ id: string }>("INSERT INTO skills (company_id, slug, title, description, content_markdown, scope, scope_ref, version, status, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'approved','approved_agent') RETURNING id", [companyId, payload.slug, proposal.title, payload.description, payload.contentMarkdown, proposal.scope === "project" ? "project" : "company", scopeRef, next]);
    const row = created.rows[0]; if (!row) throw new Error("승인된 Skill revision을 만들지 못했습니다.");
    const agents = await client.query<{ id: string }>("SELECT id FROM agents WHERE company_id = $1 AND slug = ANY($2::text[]) AND status = 'active'", [companyId, payload.targetAgentSlugs]);
    if (agents.rowCount !== payload.targetAgentSlugs.length) throw new BadRequestError("Skill 대상 Agent가 없거나 inactive 상태입니다.");
    for (const agent of agents.rows) await client.query("INSERT INTO agent_skill_assignments (agent_id, skill_id, required, enabled) VALUES ($1,$2,false,true)", [agent.id, row.id]);
    return { targetId: row.id, revision: next, rollbackState: { assignedAgentIds: agents.rows.map((agent) => agent.id) } };
  }
  const payload = learningSubagentPayload.parse(proposal.payload);
  const agent = await client.query<{ id: string }>("SELECT id FROM agents WHERE company_id = $1 AND slug = $2 AND status = 'active'", [companyId, payload.targetAgentSlug]);
  const target = agent.rows[0]; if (!target) throw new BadRequestError("subagent spec 대상 Agent를 찾을 수 없습니다.");
  const version = await client.query<{ version: number }>("SELECT COALESCE(MAX(version), 0)::int + 1 AS version FROM agent_subagent_specs WHERE company_id = $1 AND agent_id = $2 AND slug = $3", [companyId, target.id, payload.slug]);
  const next = version.rows[0]?.version; if (!next) throw new Error("subagent spec revision을 계산하지 못했습니다.");
  const previous = await client.query<{ id: string }>("SELECT id FROM agent_subagent_specs WHERE company_id = $1 AND agent_id = $2 AND slug = $3 AND status = 'active' FOR UPDATE", [companyId, target.id, payload.slug]);
  await client.query("UPDATE agent_subagent_specs SET status = 'retired', retired_at = now() WHERE company_id = $1 AND agent_id = $2 AND slug = $3 AND status = 'active'", [companyId, target.id, payload.slug]);
  const digest = createHash("sha256").update(`${payload.slug}\n${payload.instructionsMarkdown}\n${payload.invocationWhen}`, "utf8").digest("hex");
  const created = await client.query<{ id: string }>("INSERT INTO agent_subagent_specs (company_id, agent_id, slug, version, status, title, instructions_markdown, invocation_when, content_sha256, source_learning_proposal_id, activated_at) VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8,$9,now()) RETURNING id", [companyId, target.id, payload.slug, next, proposal.title, payload.instructionsMarkdown, payload.invocationWhen, digest, proposal.id]);
  const row = created.rows[0]; if (!row) throw new Error("승인된 subagent spec revision을 만들지 못했습니다.");
  return { targetId: row.id, revision: next, rollbackState: { previousActiveSpecId: previous.rows[0]?.id ?? null, agentId: target.id, slug: payload.slug } };
}

async function rollbackLearningProposal(client: DatabaseQueryable, proposal: LearningProposalRow, companyId: string): Promise<{ targetId: string; revision: number; rollbackState: Record<string, unknown> }> {
  const state = z.record(z.string(), z.unknown()).parse(proposal.rollback_state ?? {});
  if (proposal.target_kind === "prompt_profile") {
    const previousId = z.string().uuid().parse(state.previousActiveProfileId); const agentId = z.string().uuid().parse(state.agentId);
    await client.query("SET CONSTRAINTS agents_active_prompt_profile_fk DEFERRED");
    await client.query("UPDATE agent_prompt_profiles SET status = 'retired' WHERE id = $1 AND company_id = $2 AND status = 'active'", [proposal.applied_target_id, companyId]);
    const restored = await client.query<{ version: number }>("UPDATE agent_prompt_profiles SET status = 'active', activated_at = now() WHERE id = $1 AND company_id = $2 AND agent_id = $3 AND status = 'retired' RETURNING version", [previousId, companyId, agentId]);
    const row = restored.rows[0]; if (!row) throw new BadRequestError("복원할 이전 prompt profile이 없습니다.");
    await client.query("UPDATE agents SET active_prompt_profile_id = $1 WHERE id = $2 AND company_id = $3", [previousId, agentId, companyId]);
    return { targetId: previousId, revision: row.version, rollbackState: {} };
  }
  if (proposal.target_kind === "skill") {
    const id = z.string().uuid().parse(proposal.applied_target_id); await client.query("UPDATE skills SET status = 'rejected' WHERE id = $1 AND company_id = $2 AND status = 'approved'", [id, companyId]); await client.query("UPDATE agent_skill_assignments SET enabled = false WHERE skill_id = $1", [id]);
    return { targetId: id, revision: z.number().int().parse(proposal.applied_revision), rollbackState: {} };
  }
  if (proposal.target_kind === "subagent_spec") {
    const id = z.string().uuid().parse(proposal.applied_target_id); const previousId = state.previousActiveSpecId === null ? null : z.string().uuid().parse(state.previousActiveSpecId);
    await client.query("UPDATE agent_subagent_specs SET status = 'retired', retired_at = now() WHERE id = $1 AND company_id = $2", [id, companyId]);
    if (previousId) await client.query("UPDATE agent_subagent_specs SET status = 'active', activated_at = now() WHERE id = $1 AND company_id = $2", [previousId, companyId]);
    return { targetId: previousId ?? id, revision: z.number().int().parse(proposal.applied_revision), rollbackState: {} };
  }
  const id = z.string().uuid().parse(proposal.applied_target_id); await client.query("UPDATE wiki_pages SET status = 'rejected' WHERE id = $1 AND company_id = $2", [id, companyId]);
  return { targetId: id, revision: z.number().int().parse(proposal.applied_revision), rollbackState: {} };
}

function isPayloadTooLargeError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && (error as { status?: unknown }).status === 413;
}

function sameSecret(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const entry of header.split(";")) {
    const [key, ...value] = entry.trim().split("=");
    if (key === name && value.length > 0) return value.join("=");
  }
  return undefined;
}

class ResourceNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}

function currentAuth(): AuthenticatedRequest {
  const auth = requestAuthStorage.getStore();
  if (!auth) throw new AuthenticationError();
  return auth;
}

function currentCompanyId(): string {
  return currentAuth().companyId;
}

function configuredWorkspaceReference(input: unknown): WorkspaceReference {
  const workspace = validateWorkspaceReference(input);
  if (!Object.hasOwn(loadWorkspaceRoots(), workspace.rootKey)) {
    throw new WorkspacePolicyError("ROOT_UNKNOWN", `허용되지 않은 workspace rootKey입니다: ${workspace.rootKey}`);
  }
  return workspace;
}

function requireAnyRole(...roles: readonly CompanyMembershipRole[]): void {
  const auth = currentAuth();
  if (auth.role === "owner" || roles.includes(auth.role)) return;
  throw new AuthorizationError("이 작업을 수행할 역할 권한이 없습니다.");
}

async function assertAgent(queryable: Queryable, agentId: string): Promise<void> {
  const result = await queryable.query("SELECT 1 FROM agents WHERE id = $1 AND company_id = $2", [agentId, currentCompanyId()]);
  if (!result.rowCount) throw new ResourceNotFoundError("해당 회사의 직원을 찾을 수 없습니다.");
}

async function assertGoal(queryable: Queryable, goalId: string): Promise<void> {
  const result = await queryable.query("SELECT 1 FROM goals WHERE id = $1 AND company_id = $2", [goalId, currentCompanyId()]);
  if (!result.rowCount) throw new ResourceNotFoundError("해당 회사의 목표를 찾을 수 없습니다.");
}

async function assertProject(queryable: Queryable, projectId: string): Promise<void> {
  const result = await queryable.query("SELECT 1 FROM projects WHERE id = $1 AND company_id = $2", [projectId, currentCompanyId()]);
  if (!result.rowCount) throw new ResourceNotFoundError("해당 회사의 프로젝트를 찾을 수 없습니다.");
}

async function assertIssue(queryable: Queryable, issueId: string): Promise<void> {
  const result = await queryable.query("SELECT 1 FROM issues WHERE id = $1 AND company_id = $2", [issueId, currentCompanyId()]);
  if (!result.rowCount) throw new ResourceNotFoundError("해당 회사의 Issue를 찾을 수 없습니다.");
}

async function audit(client: pg.PoolClient, actorType: "human" | "agent" | "system", actorId: string | null, eventType: string, payload: object): Promise<void> {
  const actorPrincipalId = actorType === "human" ? currentAuth().principalId : null;
  await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, actor_principal_id, event_type, payload) VALUES ($1, $2, $3, $4, $5, $6)", [currentCompanyId(), actorType, actorId, actorPrincipalId, eventType, JSON.stringify(redactValue(payload))]);
}

async function activity(client: pg.PoolClient, issueId: string | null, actorType: "human" | "agent" | "system", actorId: string | null, eventType: string, payload: object): Promise<void> {
  const actorPrincipalId = actorType === "human" ? currentAuth().principalId : null;
  await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, actor_principal_id, event_type, payload) VALUES ($1, $2, $3, $4, $5, $6, $7)", [currentCompanyId(), issueId, actorType, actorId, actorPrincipalId, eventType, JSON.stringify(redactValue(payload))]);
}

async function transitionPromptProfile(pool: DatabasePool, agentId: string, profileId: string, action: "approve" | "activate"): Promise<Record<string, unknown>> {
  return withTransaction(pool, async (client) => {
    await assertAgent(client, agentId);
    const selected = await client.query<{ id: string; version: number; status: PromptProfileStatus; contentSha256: string; roleTemplateName: string; agentRole: string }>(
      `SELECT profile.id, profile.version, profile.status, profile.content_sha256 AS "contentSha256", profile.role_template_name AS "roleTemplateName", agent.role AS "agentRole"
       FROM agent_prompt_profiles AS profile
       JOIN agents AS agent ON agent.id = profile.agent_id AND agent.company_id = profile.company_id
       WHERE profile.id = $1 AND profile.agent_id = $2 AND profile.company_id = $3 FOR UPDATE`,
      [profileId, agentId, currentCompanyId()]
    );
    const profile = selected.rows[0];
    if (!profile) throw new ResourceNotFoundError("프롬프트 프로필을 찾을 수 없습니다.");
    if (action === "approve") {
      if (profile.status !== "draft") throw new BadRequestError("draft 상태의 프로필만 승인할 수 있습니다.");
      const updated = await client.query("UPDATE agent_prompt_profiles SET status = 'approved', approved_at = now() WHERE id = $1 RETURNING id, version, status, content_sha256 AS \"contentSha256\", approved_at AS \"approvedAt\"", [profile.id]);
      await audit(client, "human", null, "agent.prompt_profile.approved", { agentId, profileId: profile.id, version: profile.version, contentSha256: profile.contentSha256 });
      return updated.rows[0] ?? {};
    }
    if (profile.status !== "approved") throw new BadRequestError("approved 상태의 프로필만 활성화할 수 있습니다.");
    await client.query("UPDATE agent_prompt_profiles SET status = 'retired' WHERE agent_id = $1 AND company_id = $2 AND status = 'active'", [agentId, currentCompanyId()]);
    const updated = await client.query("UPDATE agent_prompt_profiles SET status = 'active', activated_at = now() WHERE id = $1 RETURNING id, version, status, content_sha256 AS \"contentSha256\", activated_at AS \"activatedAt\"", [profile.id]);
    await client.query("UPDATE agents SET active_prompt_profile_id = $1 WHERE id = $2 AND company_id = $3", [profile.id, agentId, currentCompanyId()]);
    const curatedSkills = await assignCuratedSkills(client, agentId, profile.roleTemplateName, profile.agentRole);
    await audit(client, "human", null, "agent.prompt_profile.activated", { agentId, profileId: profile.id, version: profile.version, contentSha256: profile.contentSha256, curatedSkillSlugs: curatedSkills.skillSlugs });
    return updated.rows[0] ?? {};
  });
}

/** 이전 Worker가 기록한 event라도 candidate pin 일부를 public activity 응답으로 재노출하지 않는다. */
function publicActivityEventPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const value = payload as Record<string, unknown>;
  if (value.verificationTargetKind !== "candidate") return payload;
  const {
    candidateProvenance: _candidateProvenance,
    candidatePin: _candidatePin,
    executionId: _executionId,
    generationId: _generationId,
    generationContentSha256: _generationContentSha256,
    generationStageFormatVersion: _generationStageFormatVersion,
    generationWorkspaceRootKey: _generationWorkspaceRootKey,
    generationWorkspaceRelativePath: _generationWorkspaceRelativePath,
    workspaceFingerprint: _workspaceFingerprint,
    ...publicPayload
  } = value;
  return publicPayload;
}

function hasActiveExecutionLock(lockId: string | null, expiresAt: Date | null): boolean {
  return lockId !== null && expiresAt !== null && expiresAt.getTime() > Date.now();
}

function slug(value: string): string { return value.toLocaleLowerCase("ko-KR").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/(^-|-$)/g, "").slice(0, 64) || randomUUID(); }
function renderKnowledge(item: Record<string, unknown>): string { return `# ${item.title}\n\n## 주장\n\n${item.claim}\n\n## 근거\n\n${item.evidence}\n\n## 재사용 조건\n\n${item.reuse_when}\n`; }
