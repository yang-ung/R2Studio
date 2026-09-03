import type pg from "pg";
import { randomUUID } from "node:crypto";
import { COMPANY_ID, contextualDatabasePool, runWithDatabaseContext, withTransaction, type DatabasePool } from "../server/db.js";
import { insertIssueExecutionContract, loadIssueExecutionContract, type ExecutionContract, type StoredExecutionContract } from "../server/issue-execution-contract.js";
import { clearIssueReviewSource, loadIssueCriteria, loadPinnedReviewSource, persistVerificationBatch, pinIssueReviewSource, type PinnedReviewSource } from "../server/issue-verification.js";
import { transitionIssue, type IssueStatus } from "../server/issue-state.js";
import { compilePrompt, selectWiki, type CheckpointContext, type CollaboratorContext, type SkillContext, type WikiContext } from "./prompt.js";
import { createRunnerClientFromEnvironment, type IsolatedRunnerOperation, type RunnerClient } from "./runner-client.js";
import { codexExecutionBridgeConfigured, collectHostGameplayQaEvidence, collectHostWebUiQaEvidence, localCodexOauthExperimentalEnabled, localCodexOauthReadOnlyPolicyError, preflightCodexExecutionBridge, runtimeResultSchema, selectRuntime, workspaceReferenceForAgent, type LlmRuntime, type RuntimeAgent, type RuntimeResult } from "./runtime.js";
import { VERIFIER_REGISTRY_DIGEST, criteriaFromInput, evaluateVerificationBatch, getVerifierDefinition, hasResolvedVerificationTarget, hasVerificationGeneration, isCompletePassingBatch, sameResolvedVerificationTarget, type IssueCriterionContract, type VerificationBatch } from "./verifiers.js";
import { insertIssueCriteria } from "../server/issue-verification.js";
import { validateWorkspaceReference, WorkspacePolicyError } from "./workspace-policy.js";
import { classifyWorkerFailure } from "./failure-classification.js";
import { redactText, redactValue } from "../shared/redaction.js";
import { candidateWorkspaceScopeSha256, sameCandidateGenerationPin } from "../shared/candidate-generation.js";
import { sameRunnerWorkspaceReference } from "../shared/runner-generation.js";
import { runnerCandidateReceiptSchema, type RunnerCandidateReceipt, type RunnerWorkspaceReference } from "../shared/runner-contract.js";
import { effectivePromptSha256 } from "../shared/prompt-profile.js";

const VERIFIER_MAX_SECONDS = 120;
const LEASE_GRACE_SECONDS = 90;
const ISSUE_CANCELLATION_POLL_MS = 250;
const WORKER_TICK_FENCE_SCOPE = "r2studio:worker-tick:v1";
const MAX_PARALLEL_HEARTBEATS = 4;
const ISSUE_AUTO_RETRY_DELAY_SECONDS = 15;

export function knowledgePathSegment(value: string): string {
  return value.toLocaleLowerCase("ko-KR").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/(^-|-$)/g, "").slice(0, 64) || "knowledge";
}

const KNOWLEDGE_TAG_LIMIT = 12;
const KNOWLEDGE_TAG_STOP_WORDS = new Set(["그리고", "그러나", "때문에", "대한", "에서", "으로", "하는", "한다", "했다", "하면", "위해", "통해", "있는", "없는", "현재", "작업", "검증", "지식", "게임"]);

/** Wiki 선택기는 tags를 관련성 신호로 사용하므로, 자동 저장 지식도 본문에서 이를 함께 만든다. */
export function knowledgeTags(...values: readonly string[]): string[] {
  const tags = new Set<string>();
  for (const value of values) {
    for (const term of value.toLocaleLowerCase("ko-KR").match(/[\p{L}\p{N}_-]{2,}/gu) ?? []) {
      if (!KNOWLEDGE_TAG_STOP_WORDS.has(term)) tags.add(term);
      if (tags.size === KNOWLEDGE_TAG_LIMIT) return [...tags];
    }
  }
  return [...tags];
}

export function memoryRequiresApproval(projectId: string | null, value: string): boolean {
  return !projectId || /(배포|외부|권한|예산|보안|결제|삭제|비밀|credential|api[ _-]?key|토큰|password)/i.test(value);
}

/** public activity는 candidate pin의 execution ID와 동일한 generation ID를 보존하지 않는다. */
function publicActivityGeneration(batch: VerificationBatch | undefined): { generationId: string | null; generationContentSha256: string | null } {
  if (!batch?.generation || batch.resolvedVerificationTarget?.kind === "candidate") {
    return { generationId: null, generationContentSha256: null };
  }
  return {
    generationId: batch.generation.generationId,
    generationContentSha256: batch.generation.contentSha256
  };
}

const issueSelectColumns = `i.id, i.project_id AS "projectId", i.title, i.description, i.status::text AS status, i.status_version AS "statusVersion",
  i.criteria_revision AS "criteriaRevision", i.execution_contract_revision AS "executionContractRevision", i.priority,
  i.execution_lock_id AS "executionLockId", i.execution_lock_expires_at AS "executionLockExpiresAt",
  i.review_source_verification_run_id AS "reviewSourceVerificationRunId", i.goal_id AS "goalId",
  COALESCE(p.slug, 'core') AS project_slug,
  p.workspace_path AS "projectWorkspacePath", p.workspace_root_key AS "projectWorkspaceRootKey", p.workspace_relative_path AS "projectWorkspaceRelativePath",
  owner.slug AS "assigneeSlug", owner.workspace_path AS "assigneeWorkspacePath", owner.workspace_root_key AS "assigneeWorkspaceRootKey", owner.workspace_relative_path AS "assigneeWorkspaceRelativePath"`;

interface AgentRow extends RuntimeAgent {
  heartbeatMode: "task_assigned" | "executive";
  promptProfileId: string;
  promptProfileVersion: number;
  promptProfileSha256: string;
  roleTemplateName: string;
  roleTemplateMarkdown: string;
  agentOverlayMarkdown: string;
  allowed_actions: string[];
  department_policy: string | null;
  department_slug: string | null;
}

interface AgentPolicyRow {
  allowedTools: string[];
  maxRuntimeSeconds: number;
  maxMonthlyCents: number;
  monthlySpendCents: number;
  estimatedRunCents: number;
}

interface TaskRow {
  id: string;
  title: string;
  objective: string;
  next_action: string;
  status: string;
  priority: number;
  project_slug: string;
  requires_review: boolean;
  requires_approval: boolean;
}

interface IssueRow {
  id: string;
  projectId: string | null;
  goalId: string | null;
  title: string;
  description: string;
  status: IssueStatus;
  statusVersion: number;
  criteriaRevision: number;
  executionContractRevision: number | null;
  priority: number;
  executionLockId: string | null;
  executionLockExpiresAt: Date | null;
  reviewSourceVerificationRunId: string | null;
  project_slug: string;
  projectWorkspacePath: string | null;
  projectWorkspaceRootKey: string | null;
  projectWorkspaceRelativePath: string | null;
  assigneeSlug: string | null;
  assigneeWorkspacePath: string | null;
  assigneeWorkspaceRootKey: string | null;
  assigneeWorkspaceRelativePath: string | null;
}

interface CheckoutBlocker {
  code: string;
  message: string;
  nextAction: string;
}

interface CheckoutBlocked {
  kind: "blocked";
  issueId: string;
}

interface IssueExecutionClaim {
  kind: "claimed";
  agentId: string;
  issue: IssueRow;
  criteria: IssueCriterionContract[];
  contract: StoredExecutionContract;
  runId: string;
  leaseSeconds: number;
  executionAgent: AgentRow;
}

interface ReviewExecutionClaim {
  kind: "claimed";
  agentId: string;
  issue: IssueRow;
  criteria: IssueCriterionContract[];
  contract: StoredExecutionContract;
  runId: string;
  leaseSeconds: number;
  reviewSource: PinnedReviewSource;
}

/**
 * 이 provider는 Worker process에 직접 주입하는 trusted 내부 adapter다. Runtime 결과,
 * checkpoint, HTTP/API 입력은 candidate execution ID나 pin을 전달할 수 없다.
 */
export interface TrustedCandidateReceiptProvider {
  resolveBuilderCandidateReceipt(input: TrustedCandidateReceiptRequest): Promise<RunnerCandidateReceipt | null>;
  preflight?(): Promise<void>;
}

export interface TrustedCandidateReceiptRequest {
  issueId: string;
  heartbeatRunId: string;
  executionContractRevision: number;
  executionContractDigest: string;
  scope: {
    includePaths: string[];
    excludePaths: string[];
  };
  workspace: RunnerWorkspaceReference;
  instruction: string;
}

class IssueLeaseLostError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "IssueLeaseLostError";
  }
}

export class CompanyWorker {
  private readonly pool: DatabasePool;

  public constructor(
    pool: DatabasePool,
    private readonly fallbackRuntime?: LlmRuntime,
    private readonly runnerClient: RunnerClient = createRunnerClientFromEnvironment(),
    private readonly trustedCandidateReceiptProvider?: TrustedCandidateReceiptProvider
  ) {
    this.pool = contextualDatabasePool(pool);
  }

  public async tick(): Promise<number> {
    return runWithDatabaseContext({ companyId: COMPANY_ID, source: "worker" }, async () => {
      const client = await this.pool.connect();
      let fenceHeld = false;
      try {
        const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [`${WORKER_TICK_FENCE_SCOPE}:${COMPANY_ID}`]);
        if (!result.rows[0]?.locked) return 0;
        fenceHeld = true;
        return await this.tickForCompany();
      } finally {
        if (fenceHeld) {
          try {
            await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`${WORKER_TICK_FENCE_SCOPE}:${COMPANY_ID}`]);
          } catch (error: unknown) {
            // 연결 손실이면 PostgreSQL이 session lock을 해제한다. 원래 tick 실패 원인을 가리지 않고 다음 scheduler tick이 재시도하게 한다.
            console.error("worker tick fence release failed", redactValue(error));
          }
        }
        client.release();
      }
    });
  }

  private async tickForCompany(): Promise<number> {
    await this.recoverStaleHeartbeatRuns();
    await this.requeueRetryableIssues();
    const due = await this.pool.query<AgentRow>(
      `SELECT a.id, a.slug, a.name, a.role, a.heartbeat_mode AS "heartbeatMode", profile.id AS "promptProfileId", profile.version AS "promptProfileVersion", profile.content_sha256 AS "promptProfileSha256", profile.role_template_name AS "roleTemplateName", profile.role_template_markdown AS "roleTemplateMarkdown", profile.agent_overlay_markdown AS "agentOverlayMarkdown", a.allowed_actions, a.runtime_type AS "runtimeType", a.model,
              a.workspace_path AS "workspacePath", a.workspace_root_key AS "workspaceRootKey", a.workspace_relative_path AS "workspaceRelativePath", a.codex_home_path AS "codexHomePath", a.max_runtime_seconds AS "maxRuntimeSeconds",
              a.max_monthly_cents AS "maxMonthlyCents", a.monthly_spend_cents AS "monthlySpendCents",
              a.estimated_run_cents AS "estimatedRunCents", a.allowed_tools AS "allowedTools",
              d.policy_markdown AS department_policy, d.slug AS department_slug
       FROM agents a
       LEFT JOIN departments d ON d.id = a.department_id
       JOIN agent_prompt_profiles profile ON profile.id = a.active_prompt_profile_id AND profile.status = 'active'
       WHERE a.company_id = $1 AND a.status = 'active'
         AND (
           (a.heartbeat_mode = 'executive'
             AND (a.last_heartbeat_at IS NULL OR a.last_heartbeat_at + a.wake_interval_seconds * interval '1 second' <= now()))
           OR
           (a.heartbeat_mode = 'task_assigned' AND (
             EXISTS (
               SELECT 1 FROM issues i
               WHERE i.company_id = a.company_id AND i.assignee_agent_id = a.id
                 AND i.status IN ('todo', 'in_progress')
                 AND (i.execution_lock_id IS NULL OR i.execution_lock_expires_at <= now())
                 AND NOT EXISTS (
                   SELECT 1 FROM issue_dependencies dependency
                   JOIN issues blocker ON blocker.id = dependency.blocker_issue_id
                   WHERE dependency.issue_id = i.id AND blocker.status <> 'done'
                 )
             )
             OR EXISTS (
               SELECT 1 FROM tasks t
               WHERE t.company_id = a.company_id AND t.owner_agent_id = a.id
                 AND t.status IN ('todo', 'in_progress')
             )
             OR (a.role = 'Reviewer' AND EXISTS (
               SELECT 1 FROM issues i
               WHERE i.company_id = a.company_id AND i.status = 'in_review'
                 AND (i.execution_lock_id IS NULL OR i.execution_lock_expires_at <= now())
                 AND NOT EXISTS (
                   SELECT 1 FROM issue_verification_runs verification
                   WHERE verification.issue_id = i.id AND verification.source = 'reviewer'
                     AND verification.criteria_revision = i.criteria_revision
                     AND verification.issue_status_version = i.status_version
                 )
             ))
           ))
         )
       ORDER BY CASE WHEN a.heartbeat_mode = 'task_assigned' THEN 0 ELSE 1 END, a.last_heartbeat_at NULLS FIRST`,
      [COMPANY_ID]
    );
    await this.runDueHeartbeats(due.rows);
    return due.rowCount ?? 0;
  }

  /**
   * `blocked`는 승인 대기가 아니라 현재 실행이 끝났다는 상태일 뿐이다. 승인 요구가
   * 아닌 transient 실패는 계약의 실패 예산 안에서 todo로 되돌려 다음 heartbeat가
   * 환경 복구 후 스스로 다시 시도하게 한다. 짧은 지연은 같은 고장에 대한 hot loop를 막는다.
   */
  private async requeueRetryableIssues(): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const retryable = await client.query<{ id: string; statusVersion: number; attemptCount: number }>(
        `SELECT i.id, i.status_version AS "statusVersion", (
            SELECT count(*)::int
              FROM heartbeat_runs run
             WHERE run.issue_id = i.id
               AND run.execution_contract_revision = i.execution_contract_revision
               AND run.status = 'failed'
          ) AS "attemptCount"
           FROM issues i
           JOIN issue_execution_contracts contract
             ON contract.issue_id = i.id
            AND contract.execution_contract_revision = i.execution_contract_revision
          WHERE i.company_id = $1
            AND i.status = 'blocked'
            AND COALESCE((
              SELECT checkpoint.created_at
                FROM issue_checkpoints checkpoint
               WHERE checkpoint.issue_id = i.id
               ORDER BY checkpoint.created_at DESC
               LIMIT 1
            ), i.updated_at) <= now() - $2 * interval '1 second'
            AND NOT EXISTS (
              SELECT 1
                FROM issue_dependencies dependency
                JOIN issues blocker ON blocker.id = dependency.blocker_issue_id
               WHERE dependency.issue_id = i.id
                 AND blocker.status <> 'done'
            )
            AND (
              SELECT count(*)
                FROM heartbeat_runs run
               WHERE run.issue_id = i.id
                 AND run.execution_contract_revision = i.execution_contract_revision
                 AND run.status = 'failed'
            ) < GREATEST(contract.max_failures, 3)
            AND (
              SELECT count(*)
                FROM heartbeat_runs run
               WHERE run.issue_id = i.id
                 AND run.execution_contract_revision = i.execution_contract_revision
            ) < GREATEST(contract.max_iterations, 3)
          ORDER BY i.updated_at ASC
          FOR UPDATE OF i SKIP LOCKED
          LIMIT 100`,
        [COMPANY_ID, ISSUE_AUTO_RETRY_DELAY_SECONDS]
      );
      for (const issue of retryable.rows) {
        const resumed = await client.query<{ statusVersion: number }>(
          `UPDATE issues
              SET status = 'todo', status_version = status_version + 1, closed_at = NULL,
                  execution_lock_id = NULL, execution_lock_expires_at = NULL,
                  review_source_verification_run_id = NULL
            WHERE id = $1 AND company_id = $2 AND status = 'blocked' AND status_version = $3
            RETURNING status_version AS "statusVersion"`,
          [issue.id, COMPANY_ID, issue.statusVersion]
        );
        const next = resumed.rows[0];
        if (!next) continue;
        await client.query(
          "INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'system', NULL, 'issue.execution.retry_scheduled', $3)",
          [COMPANY_ID, issue.id, JSON.stringify({ attemptCount: issue.attemptCount + 1, retryDelaySeconds: ISSUE_AUTO_RETRY_DELAY_SECONDS, statusVersion: next.statusVersion })]
        );
      }
    });
  }

  /**
   * 직원별 Issue·agent lease가 독립적이므로, 한 Codex 실행이 대표나 다른 직원의
   * heartbeat를 막지 않도록 제한된 수만 병렬 처리한다. 전역 scheduler fence는 tick
   * 중첩만 막고 이 내부 병렬성은 제한하지 않는다.
   */
  private async runDueHeartbeats(agents: readonly AgentRow[]): Promise<void> {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(MAX_PARALLEL_HEARTBEATS, agents.length) }, async () => {
      while (true) {
        const agent = agents[cursor++];
        if (!agent) return;
        try {
          await this.heartbeat(agent);
        } catch (error: unknown) {
          // 한 직원의 transient failure가 뒤에 대기 중인 독립 직원의 heartbeat까지 멈추게 하지 않는다.
          console.error("worker heartbeat failed", redactValue({ agentId: agent.id, agentSlug: agent.slug, error }));
        }
      }
    });
    await Promise.all(workers);
  }

  /**
   * process crash 뒤 expired lease를 새 claim이 덮어써도 이전 run을 started로 남기면
   * iteration/cost 관측이 모순된다. 현재 Issue lock이나 active agent lock과 같은 run은
   * 절대 건드리지 않고, 만료 또는 대체가 DB에서 확인된 run만 terminal로 만든다.
   */
  private async recoverStaleHeartbeatRuns(): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const stale = await client.query<{ id: string; agentId: string; issueId: string | null }>(
        `SELECT h.id, h.agent_id AS "agentId", h.issue_id AS "issueId"
           FROM heartbeat_runs h
           LEFT JOIN issues i ON i.id = h.issue_id
           LEFT JOIN agent_execution_locks lock ON lock.agent_id = h.agent_id
          WHERE h.status = 'started'
            AND (
              (h.issue_id IS NOT NULL AND (
                i.id IS NULL
                OR i.execution_lock_id IS DISTINCT FROM h.id
                OR i.execution_lock_expires_at IS NULL
                OR i.execution_lock_expires_at <= now()
              ))
              OR lock.run_id IS DISTINCT FROM h.id
              OR lock.expires_at <= now()
            )
          ORDER BY h.started_at ASC
          LIMIT 100
          FOR UPDATE OF h SKIP LOCKED`
      );
      for (const run of stale.rows) {
        const failure = classifyWorkerFailure("worker", new Error("Worker process가 lease 만료 또는 대체 전에 종료되어 started heartbeat를 회수했습니다."), "lease_expired_recovered");
        const updated = await client.query(
          "UPDATE heartbeat_runs SET status = 'superseded', error_message = $1, error_class = $2, error_fingerprint = $3, finished_at = now() WHERE id = $4 AND status = 'started'",
          [failure.message, failure.errorClass, failure.errorFingerprint, run.id]
        );
        if (!updated.rowCount) continue;
        await client.query("DELETE FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2 AND expires_at <= now()", [run.agentId, run.id]);
        if (run.issueId) {
          await client.query("UPDATE issues SET execution_lock_id = NULL, execution_lock_expires_at = NULL WHERE id = $1 AND execution_lock_id = $2 AND execution_lock_expires_at <= now()", [run.issueId, run.id]);
          await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'system', $3, 'heartbeat.stale_recovered', $4)", [COMPANY_ID, run.issueId, run.agentId, JSON.stringify({ runId: run.id, errorClass: failure.errorClass, errorFingerprint: failure.errorFingerprint })]);
        }
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.stale_recovered', $3)", [COMPANY_ID, run.agentId, JSON.stringify({ runId: run.id, issueId: run.issueId, errorClass: failure.errorClass, errorFingerprint: failure.errorFingerprint })]);
      }
    });
  }

  private async heartbeat(agent: AgentRow): Promise<void> {
    if (agent.role === "Reviewer") {
      const review = await this.claimReviewIssue(agent);
      if (review?.kind === "claimed") {
        await this.verifyIssueForReview(agent, review);
        return;
      }
      if (review?.kind === "blocked") return;
    }

    const issue = await this.claimIssueForExecution(agent);
    if (issue?.kind === "claimed") {
      await this.executeIssue(agent, issue);
      return;
    }
    if (issue?.kind === "blocked") return;

    const task = await this.nextTask(agent.id);
    if (task) {
      await this.executeTask(agent, task);
      return;
    }
    if (agent.heartbeatMode === "executive") {
      await this.runExecutiveProductionLoop(agent);
      await this.runExecutiveWebUiQualityLoop(agent);
      await this.runExecutiveMeeting(agent);
      await this.reconcileCompletedProjectsAndGoals(agent);
    }
  }

  /**
   * 대표는 게임 Project의 체험 품질을 일반 구현 Issue 뒤에 묻어두지 않는다.
   * QA 담당자가 만든 보고서와 Reviewer 검증을 먼저 모으고, 재미·조작감의 수용은
   * 제품 방향에 영향을 주는 결정이므로 사용자 gate에서 멈춘다.
   */
  private async runExecutiveProductionLoop(agent: AgentRow): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const blockedGate = await client.query<{ projectId: string; qaIssueId: string; issueStatus: IssueStatus }>(
        `SELECT gate.project_id AS "projectId", gate.qa_issue_id AS "qaIssueId", issue.status::text AS "issueStatus"
           FROM project_delivery_gates gate
           JOIN issues issue ON issue.id = gate.qa_issue_id AND issue.company_id = gate.company_id
          WHERE gate.company_id = $1 AND gate.kind = 'gameplay_qa' AND gate.status IN ('running', 'blocked')
            AND issue.status IN ('blocked', 'failed', 'paused', 'cancelled')
          ORDER BY gate.updated_at ASC
          FOR UPDATE OF gate SKIP LOCKED
          LIMIT 1`,
        [COMPANY_ID]
      );
      const stopped = blockedGate.rows[0];
      if (stopped) {
        await client.query("UPDATE project_delivery_gates SET status = 'blocked' WHERE project_id = $1 AND kind = 'gameplay_qa' AND company_id = $2", [stopped.projectId, COMPANY_ID]);
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'project.gameplay_qa.blocked', $4)", [COMPANY_ID, stopped.qaIssueId, agent.id, JSON.stringify({ projectId: stopped.projectId, issueId: stopped.qaIssueId, issueStatus: stopped.issueStatus })]);
      }

      const resumedGate = await client.query<{ projectId: string }>(
        `SELECT gate.project_id AS "projectId"
           FROM project_delivery_gates gate
           JOIN issues issue ON issue.id = gate.qa_issue_id AND issue.company_id = gate.company_id
          WHERE gate.company_id = $1 AND gate.kind = 'gameplay_qa' AND gate.status = 'blocked'
            AND issue.status IN ('todo', 'in_progress', 'in_review')
          ORDER BY gate.updated_at ASC
          FOR UPDATE OF gate SKIP LOCKED
          LIMIT 1`,
        [COMPANY_ID]
      );
      if (resumedGate.rows[0]) await client.query("UPDATE project_delivery_gates SET status = 'running' WHERE project_id = $1 AND kind = 'gameplay_qa' AND company_id = $2 AND status = 'blocked'", [resumedGate.rows[0].projectId, COMPANY_ID]);

      const awaitingApproval = await client.query<{ projectId: string; qaIssueId: string }>(
        `SELECT gate.project_id AS "projectId", gate.qa_issue_id AS "qaIssueId"
           FROM project_delivery_gates gate
           JOIN issues issue ON issue.id = gate.qa_issue_id AND issue.company_id = gate.company_id
          WHERE gate.company_id = $1 AND gate.kind = 'gameplay_qa' AND gate.status = 'running'
            AND issue.status = 'done'
          ORDER BY gate.updated_at ASC
          FOR UPDATE OF gate SKIP LOCKED
          LIMIT 1`,
        [COMPANY_ID]
      );
      const ready = awaitingApproval.rows[0];
      if (ready) {
        await client.query("UPDATE project_delivery_gates SET status = 'needs_approval' WHERE project_id = $1 AND kind = 'gameplay_qa' AND company_id = $2 AND status = 'running'", [ready.projectId, COMPANY_ID]);
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'project.gameplay_qa.awaiting_human_approval', $4)", [COMPANY_ID, ready.qaIssueId, agent.id, JSON.stringify({ projectId: ready.projectId, issueId: ready.qaIssueId, reason: "qa_issue_independently_verified" })]);
      }

      const pending = await client.query<{ projectId: string; projectSlug: string; projectName: string; goalId: string | null; assigneeId: string; assigneeName: string; assigneeRole: string }>(
        `SELECT gate.project_id AS "projectId", project.slug AS "projectSlug", project.name AS "projectName", project.goal_id AS "goalId",
                qa.id AS "assigneeId", qa.name AS "assigneeName", qa.role AS "assigneeRole"
           FROM project_delivery_gates gate
           JOIN projects project ON project.id = gate.project_id AND project.company_id = gate.company_id
           JOIN LATERAL (
             SELECT candidate.id, candidate.name, candidate.role
               FROM agents candidate
              WHERE candidate.company_id = gate.company_id AND candidate.status = 'active' AND candidate.heartbeat_mode = 'task_assigned'
              ORDER BY CASE
                WHEN candidate.role ILIKE '%game designer%' OR candidate.role ILIKE '%게임 기획%' THEN 0
                WHEN candidate.role ILIKE '%qa%' OR candidate.role ILIKE '%test%' THEN 1
                WHEN candidate.role = 'Reviewer' THEN 2
                ELSE 3
              END, candidate.created_at ASC
              LIMIT 1
           ) qa ON true
          WHERE gate.company_id = $1 AND gate.kind = 'gameplay_qa' AND gate.status = 'pending'
            AND project.status = 'active' AND project.delivery_profile = 'web_game'
          ORDER BY gate.updated_at ASC
          FOR UPDATE OF gate SKIP LOCKED
          LIMIT 1`,
        [COMPANY_ID]
      );
      const nextGate = pending.rows[0];
      if (!nextGate) return;
      const sequence = await client.query<{ next: string }>("SELECT nextval('issue_identifier_sequence')::text AS next");
      const next = sequence.rows[0]?.next;
      if (!next) throw new Error("게임 플레이 QA Issue 식별자를 생성하지 못했습니다.");
      const criteria = criteriaFromInput([
        { id: "gameplay-qa-scenario", description: "실제 browser QA에 사용할 entrypoint와 제한된 입력 choreography를 명시한 gameplay-qa-scenario.json이 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "gameplay-qa-scenario.json" } },
        { id: "gameplay-qa-evidence", description: "host browser가 실제 scenario를 실행한 상태·console 오류·screenshot hash를 기록한 gameplay-qa-evidence.json이 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "gameplay-qa-evidence.json" } },
        { id: "gameplay-qa-screenshot", description: "실제 browser QA 실행에서 캡처한 gameplay-qa-screenshot.png가 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "gameplay-qa-screenshot.png" } },
        { id: "gameplay-qa-report", description: "실행 환경, 조작 시나리오, 난이도·재미 관찰, 재현 가능한 결함, 다음 권고를 정해진 제목으로 기록한 gameplay-qa-report.md가 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "gameplay-qa-report.md" } }
      ]);
      const created = await client.query<{ id: string; identifier: string; criteriaRevision: number; executionContractRevision: number }>(
        `INSERT INTO issues (company_id, project_id, goal_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority, execution_contract_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 1)
         RETURNING id, identifier, criteria_revision AS "criteriaRevision", execution_contract_revision AS "executionContractRevision"`,
        [COMPANY_ID, nextGate.projectId, nextGate.goalId, nextGate.assigneeId, `R2-${next}`, `[게임 플레이 QA] ${nextGate.projectName}`, `대표 생산 루프 지시: ${nextGate.projectName}의 실제 플레이 품질을 독립적으로 점검한다. 프로젝트 workspace에 gameplay-qa-scenario.json을 먼저 준비한다. 이 파일은 entrypoint와 실제 입력 choreography만 가지며, host browser가 별도로 실행해 gameplay-qa-evidence.json과 gameplay-qa-screenshot.png를 만든다. 직원은 이 evidence를 gameplay-qa-report.md의 아래 Markdown 제목에 반영한다.\n\n## 실행 환경\n## 조작 시나리오\n## 재미·난이도 관찰\n## 재현 가능한 결함\n## 출시 권고\n\n각 관찰은 시나리오·관측값·근거 파일을 연결한다. browser evidence가 없으면 추정으로 통과시키지 말고 blocker를 명시한다. 소스 변경, 배포, 외부 발송, 결제, 삭제, 권한 변경은 하지 않는다.`, JSON.stringify(criteria.map((criterion) => criterion.description))]
      );
      const issue = created.rows[0];
      if (!issue) throw new Error("게임 플레이 QA Issue를 생성하지 못했습니다.");
      await insertIssueCriteria(client, issue.id, issue.criteriaRevision, criteria);
      const contract = await insertIssueExecutionContract(client, {
        issueId: issue.id,
        revision: issue.executionContractRevision,
        contract: {
          scope: { includePaths: ["."], excludePaths: [], summary: "게임 플레이 품질을 관찰하고 정형 QA 보고서를 남기는 저위험 evidence-only 업무다." },
          allowedTools: ["filesystem"], riskClass: "low", deliveryMode: "evidence_only", collaborationPlan: [],
          budget: { maxIterations: 2, maxRuntimeSeconds: 600, maxCostCents: 100, maxFailures: 1, maxExternalActions: 0 },
          stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
          rollbackPlan: { strategy: "not_applicable", instructions: "QA 보고서만 workspace에 작성한다. 결함 수정과 릴리스 판단은 별도 Issue로 분리한다." },
          escalationOwner: "회사 대표 및 사용자"
        }
      });
      await client.query("UPDATE project_delivery_gates SET status = 'running', qa_issue_id = $1 WHERE project_id = $2 AND kind = 'gameplay_qa' AND company_id = $3 AND status = 'pending'", [issue.id, nextGate.projectId, COMPANY_ID]);
      await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_id, body_markdown) VALUES ($1, 'agent', $2, $3)", [issue.id, agent.id, `## 대표 배정\n\n${nextGate.assigneeName}(${nextGate.assigneeRole})에게 플레이 QA를 배정했습니다. QA 보고서와 독립 verifier PASS 뒤에도 실제 경험의 최종 수용은 사용자 결정으로 남습니다.`]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'executive.gameplay_qa.assigned', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ projectId: nextGate.projectId, qaIssueId: issue.id, qaIssueIdentifier: issue.identifier, assigneeAgentId: nextGate.assigneeId, executionContractDigest: contract.digest })]);
      await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'executive.gameplay_qa.assigned', $3)", [COMPANY_ID, agent.id, JSON.stringify({ projectId: nextGate.projectId, qaIssueId: issue.id, qaIssueIdentifier: issue.identifier, assigneeAgentId: nextGate.assigneeId })]);
    });
  }

  /** 구현 담당자와 분리된 UI Finish-Gate가 정해진 viewport 증거를 남긴 뒤에만 시각 품질을 닫는다. */
  private async runExecutiveWebUiQualityLoop(agent: AgentRow): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const stopped = await client.query<{ projectId: string; qaIssueId: string; issueStatus: IssueStatus }>(
        `SELECT gate.project_id AS "projectId", gate.qa_issue_id AS "qaIssueId", issue.status::text AS "issueStatus"
           FROM project_delivery_gates gate JOIN issues issue ON issue.id = gate.qa_issue_id AND issue.company_id = gate.company_id
          WHERE gate.company_id = $1 AND gate.kind = 'web_ui_qa' AND gate.status = 'running'
            AND issue.status IN ('blocked', 'failed', 'paused', 'cancelled')
          ORDER BY gate.updated_at ASC FOR UPDATE OF gate SKIP LOCKED LIMIT 1`,
        [COMPANY_ID]
      );
      if (stopped.rows[0]) {
        const gate = stopped.rows[0];
        await client.query("UPDATE project_delivery_gates SET status = 'blocked' WHERE project_id = $1 AND kind = 'web_ui_qa' AND company_id = $2", [gate.projectId, COMPANY_ID]);
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'project.web_ui_qa.blocked', $4)", [COMPANY_ID, gate.qaIssueId, agent.id, JSON.stringify({ projectId: gate.projectId, issueId: gate.qaIssueId, issueStatus: gate.issueStatus })]);
      }

      const passed = await client.query<{ projectId: string; qaIssueId: string }>(
        `SELECT gate.project_id AS "projectId", gate.qa_issue_id AS "qaIssueId"
           FROM project_delivery_gates gate JOIN issues issue ON issue.id = gate.qa_issue_id AND issue.company_id = gate.company_id
          WHERE gate.company_id = $1 AND gate.kind = 'web_ui_qa' AND gate.status = 'running' AND issue.status = 'done'
          ORDER BY gate.updated_at ASC FOR UPDATE OF gate SKIP LOCKED LIMIT 1`,
        [COMPANY_ID]
      );
      if (passed.rows[0]) {
        const gate = passed.rows[0];
        await client.query("UPDATE project_delivery_gates SET status = 'passed', decision_note = '독립 Web UI QA verifier 통과', decided_at = now(), decided_by_actor_id = $1 WHERE project_id = $2 AND kind = 'web_ui_qa' AND company_id = $3 AND status = 'running'", [agent.id, gate.projectId, COMPANY_ID]);
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'project.web_ui_qa.passed', $4)", [COMPANY_ID, gate.qaIssueId, agent.id, JSON.stringify({ projectId: gate.projectId, issueId: gate.qaIssueId, reason: "independent_visual_evidence_verified" })]);
      }

      const pending = await client.query<{ projectId: string; projectName: string; goalId: string | null; assigneeId: string; assigneeName: string; assigneeRole: string }>(
        `SELECT gate.project_id AS "projectId", project.name AS "projectName", project.goal_id AS "goalId", qa.id AS "assigneeId", qa.name AS "assigneeName", qa.role AS "assigneeRole"
           FROM project_delivery_gates gate
           JOIN projects project ON project.id = gate.project_id AND project.company_id = gate.company_id
           JOIN LATERAL (
             SELECT candidate.id, candidate.name, candidate.role FROM agents candidate
              WHERE candidate.company_id = gate.company_id AND candidate.status = 'active' AND candidate.heartbeat_mode = 'task_assigned'
              ORDER BY CASE
                WHEN candidate.role ILIKE '%finish-gate%' OR candidate.role ILIKE '%visual qa%' OR candidate.role ILIKE '%design reviewer%' THEN 0
                WHEN candidate.role ILIKE '%ui designer%' OR candidate.role ILIKE '%ux%' THEN 1
                WHEN candidate.role ILIKE '%qa%' OR candidate.role ILIKE '%test%' THEN 2
                WHEN candidate.role = 'Reviewer' THEN 3 ELSE 4 END, candidate.created_at ASC LIMIT 1
           ) qa ON true
          WHERE gate.company_id = $1 AND gate.kind = 'web_ui_qa' AND gate.status = 'pending'
            AND project.status = 'active' AND project.delivery_profile IN ('web_game', 'web_app')
            AND EXISTS (SELECT 1 FROM issues source WHERE source.project_id = project.id AND source.status = 'done' AND source.title NOT LIKE '[웹 UI 디자인 QA]%')
            AND NOT EXISTS (SELECT 1 FROM issues source WHERE source.project_id = project.id AND source.status NOT IN ('done', 'cancelled') AND source.title NOT LIKE '[웹 UI 디자인 QA]%')
          ORDER BY gate.updated_at ASC FOR UPDATE OF gate SKIP LOCKED LIMIT 1`,
        [COMPANY_ID]
      );
      const nextGate = pending.rows[0];
      if (!nextGate) return;
      const sequence = await client.query<{ next: string }>("SELECT nextval('issue_identifier_sequence')::text AS next");
      const next = sequence.rows[0]?.next;
      if (!next) throw new Error("웹 UI QA Issue 식별자를 생성하지 못했습니다.");
      const criteria = criteriaFromInput([
        { id: "web-ui-qa-scenario", description: "1440·768·390 viewport에서 열 entrypoint와 대기 시간을 명시한 web-ui-qa-scenario.json이 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "web-ui-qa-scenario.json" } },
        { id: "web-ui-qa-evidence", description: "실제 host browser의 viewport·console 오류·horizontal overflow·focusable count를 기록한 web-ui-qa-evidence.json이 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "web-ui-qa-evidence.json" } },
        { id: "web-ui-qa-desktop", description: "실제 1440px desktop 캡처 ui-qa-desktop.png가 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "ui-qa-desktop.png" } },
        { id: "web-ui-qa-tablet", description: "실제 768px tablet 캡처 ui-qa-tablet.png가 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "ui-qa-tablet.png" } },
        { id: "web-ui-qa-mobile", description: "실제 390px mobile 캡처 ui-qa-mobile.png가 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "ui-qa-mobile.png" } },
        { id: "web-ui-qa-report", description: "행·열 정렬, 4·8·12·16·24·32px 여백, 읽기 순서, 상태 대비의 Before → After → Why를 기록한 web-ui-qa-report.md가 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "web-ui-qa-report.md" } }
      ]);
      const created = await client.query<{ id: string; identifier: string; criteriaRevision: number; executionContractRevision: number }>(
        `INSERT INTO issues (company_id, project_id, goal_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority, execution_contract_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 1)
         RETURNING id, identifier, criteria_revision AS "criteriaRevision", execution_contract_revision AS "executionContractRevision"`,
        [COMPANY_ID, nextGate.projectId, nextGate.goalId, nextGate.assigneeId, `R2-${next}`, `[웹 UI 디자인 QA] ${nextGate.projectName}`, `대표 생산 루프 지시: ${nextGate.projectName}의 구현 완료 뒤 독립적으로 시각 품질을 점검한다. web-ui-qa-scenario.json으로 entrypoint를 정하고 host browser가 1440·768·390 증거를 생성한다. console 오류 또는 horizontal overflow가 하나라도 있으면 통과시키지 않는다. web-ui-qa-report.md에는 반드시 다음 Markdown 제목을 쓴다.\n\n## 검증 범위\n## 관찰한 사실\n## Before → After → Why\n## 접근성·반응형 판정\n## 후속 권고\n\n보고서의 결론은 screenshot·evidence hash와 연결한다. 구현 변경, 배포, 외부 발송, 결제, 삭제, 권한 변경은 하지 않는다.`, JSON.stringify(criteria.map((criterion) => criterion.description))]
      );
      const issue = created.rows[0];
      if (!issue) throw new Error("웹 UI QA Issue를 생성하지 못했습니다.");
      await insertIssueCriteria(client, issue.id, issue.criteriaRevision, criteria);
      const contract = await insertIssueExecutionContract(client, { issueId: issue.id, revision: issue.executionContractRevision, contract: { scope: { includePaths: ["."], excludePaths: [], summary: "웹 UI 시각 품질을 관찰하고 정형 evidence를 남기는 저위험 독립 QA 업무다." }, allowedTools: ["filesystem"], riskClass: "low", deliveryMode: "evidence_only", collaborationPlan: [], budget: { maxIterations: 2, maxRuntimeSeconds: 600, maxCostCents: 100, maxFailures: 1, maxExternalActions: 0 }, stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true }, rollbackPlan: { strategy: "not_applicable", instructions: "QA evidence·보고서만 작성한다. 수정·배포는 별도 Issue로 이관한다." }, escalationOwner: "회사 대표" } });
      await client.query("UPDATE project_delivery_gates SET status = 'running', qa_issue_id = $1 WHERE project_id = $2 AND kind = 'web_ui_qa' AND company_id = $3 AND status = 'pending'", [issue.id, nextGate.projectId, COMPANY_ID]);
      await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_id, body_markdown) VALUES ($1, 'agent', $2, $3)", [issue.id, agent.id, `## 대표 배정\n\n${nextGate.assigneeName}(${nextGate.assigneeRole})에게 구현 담당자와 분리된 Web UI 품질 검증을 배정했습니다. screenshot·overflow·console evidence가 없으면 통과할 수 없습니다.`]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'executive.web_ui_qa.assigned', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ projectId: nextGate.projectId, qaIssueId: issue.id, qaIssueIdentifier: issue.identifier, assigneeAgentId: nextGate.assigneeId, executionContractDigest: contract.digest })]);
    });
  }

  /**
   * 대표만 완료 상태를 통합한다. 모든 Issue와 독립 검증 산출물이 이미 존재할 때만
   * Project/Goal을 닫으므로, 모델의 완료 선언이나 진행 중 Issue를 근거로 승격하지 않는다.
   */
  private async reconcileCompletedProjectsAndGoals(agent: AgentRow): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const projects = await client.query<{ id: string; name: string; goalId: string | null }>(
        `SELECT project.id, project.name, project.goal_id AS "goalId"
           FROM projects project
          WHERE project.company_id = $1 AND project.status = 'active'
            AND EXISTS (SELECT 1 FROM issues issue WHERE issue.project_id = project.id)
            AND NOT EXISTS (SELECT 1 FROM issues issue WHERE issue.project_id = project.id AND issue.status <> 'done')
            AND EXISTS (SELECT 1 FROM work_products product JOIN issues issue ON issue.id = product.issue_id WHERE issue.project_id = project.id)
            AND NOT EXISTS (SELECT 1 FROM project_delivery_gates gate WHERE gate.project_id = project.id AND gate.company_id = project.company_id AND gate.status <> 'passed')
          ORDER BY project.updated_at ASC
          FOR UPDATE OF project SKIP LOCKED`,
        [COMPANY_ID]
      );
      for (const project of projects.rows) {
        const updated = await client.query("UPDATE projects SET status = 'completed' WHERE id = $1 AND company_id = $2 AND status = 'active'", [project.id, COMPANY_ID]);
        if (!updated.rowCount) continue;
        await client.query("INSERT INTO activity_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'project.completed', $3)", [COMPANY_ID, agent.id, JSON.stringify({ projectId: project.id, projectName: project.name, goalId: project.goalId })]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'project.completed', $3)", [COMPANY_ID, agent.id, JSON.stringify({ projectId: project.id, projectName: project.name, goalId: project.goalId })]);
      }

      const goals = await client.query<{ id: string; title: string }>(
        `SELECT goal.id, goal.title
           FROM goals goal
          WHERE goal.company_id = $1 AND goal.status = 'active'
            AND EXISTS (SELECT 1 FROM issues issue WHERE issue.goal_id = goal.id)
            AND NOT EXISTS (SELECT 1 FROM issues issue WHERE issue.goal_id = goal.id AND issue.status <> 'done')
            AND EXISTS (SELECT 1 FROM work_products product JOIN issues issue ON issue.id = product.issue_id WHERE issue.goal_id = goal.id)
            AND NOT EXISTS (
              SELECT 1
                FROM projects project
                JOIN project_delivery_gates gate ON gate.project_id = project.id AND gate.company_id = project.company_id
               WHERE project.goal_id = goal.id AND project.company_id = goal.company_id AND gate.status <> 'passed'
            )
          ORDER BY goal.updated_at ASC
          FOR UPDATE OF goal SKIP LOCKED`,
        [COMPANY_ID]
      );
      for (const goal of goals.rows) {
        const updated = await client.query("UPDATE goals SET status = 'achieved' WHERE id = $1 AND company_id = $2 AND status = 'active'", [goal.id, COMPANY_ID]);
        if (!updated.rowCount) continue;
        await client.query("INSERT INTO activity_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'goal.achieved', $3)", [COMPANY_ID, agent.id, JSON.stringify({ goalId: goal.id, goalTitle: goal.title, decision: 'all_issues_done_with_work_products' })]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'goal.achieved', $3)", [COMPANY_ID, agent.id, JSON.stringify({ goalId: goal.id, goalTitle: goal.title, decision: 'all_issues_done_with_work_products' })]);
      }
    });
  }

  /**
   * 대표는 일반 업무를 직접 구현하지 않는다. 직원이 남긴 협업 요청을 독립 Issue로
   * 분해해 담당자·수락 조건·안전한 실행 계약을 확정하고, 그 결정 자체를 activity로 남긴다.
   * 외부 행동이나 예산·권한 확대는 이 경로에서 만들 수 없어 사람 승인 없이 확장되지 않는다.
   */
  private async runExecutiveMeeting(agent: AgentRow): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const pending = await client.query<{ handoffId: string; meetingId: string | null; issueId: string; issueIdentifier: string; issueTitle: string; projectId: string | null; goalId: string | null; toAgentId: string; toAgentName: string; kind: "review" | "reuse" | "consultation"; message: string }>(
        `SELECT handoff.id AS "handoffId", issue.id AS "issueId", issue.identifier AS "issueIdentifier", issue.title AS "issueTitle",
                issue.project_id AS "projectId", issue.goal_id AS "goalId", handoff.meeting_id AS "meetingId", handoff.to_agent_id AS "toAgentId", recipient.name AS "toAgentName", handoff.kind, handoff.message
           FROM agent_collaboration_handoffs handoff
           JOIN issues issue ON issue.id = handoff.issue_id AND issue.company_id = handoff.company_id
           JOIN agents recipient ON recipient.id = handoff.to_agent_id AND recipient.company_id = handoff.company_id
          WHERE handoff.company_id = $1 AND handoff.status = 'pending'
            AND NOT EXISTS (
              SELECT 1 FROM issues follow_up
              WHERE follow_up.company_id = handoff.company_id AND follow_up.parent_issue_id = issue.id
                AND follow_up.description LIKE ('%CEO_HANDOFF:' || handoff.id::text || '%')
                AND follow_up.status <> 'cancelled'
            )
          ORDER BY handoff.created_at ASC
          FOR UPDATE OF handoff SKIP LOCKED
          LIMIT 1`,
        [COMPANY_ID]
      );
      const handoff = pending.rows[0];
      if (handoff) {
        // 브라우저 증거는 Worker의 전용 host QA bridge가 수집한다. 이를 일반 회의 Issue로
        // 재분해하면 filesystem 계약에 같은 브라우저 요구를 되돌려 무한 fan-out을 만든다.
        if (this.requiresHostQaBridge(handoff.issueTitle, handoff.message)) {
          await client.query(
            "UPDATE agent_collaboration_handoffs SET status = 'cancelled', completed_at = NULL WHERE id = $1 AND status = 'pending'",
            [handoff.handoffId]
          );
          await client.query(
            "INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'executive.meeting.host_qa_routed', $4)",
            [COMPANY_ID, handoff.issueId, agent.id, JSON.stringify({ handoffId: handoff.handoffId, route: "host_qa_bridge", reason: "browser_evidence_must_not_create_filesystem_follow_up" })]
          );
          await client.query(
            "INSERT INTO issue_comments (issue_id, actor_type, actor_id, body_markdown) VALUES ($1, 'agent', $2, $3)",
            [handoff.issueId, agent.id, "## 대표 라우팅 결정\n\n브라우저·로컬 서버 증거 요청은 일반 협업 Issue로 재등록하지 않습니다. 전용 host QA bridge가 해당 evidence를 수집하는 경로로 유지해 filesystem 전용 검토 업무의 재귀 생성을 막았습니다."]
          );
          await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
          await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'executive.meeting.completed', $3)", [COMPANY_ID, agent.id, JSON.stringify({ outcome: "host_qa_handoff_routed", handoffId: handoff.handoffId })]);
          return;
        }
        const isCritique = handoff.message.startsWith("[MEETING_CRITIQUE]");
        const meeting = handoff.meetingId ? undefined : await client.query<{ id: string }>(
          `INSERT INTO agent_meetings (company_id, issue_id, executive_agent_id, agenda)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [COMPANY_ID, handoff.issueId, agent.id, `${handoff.issueIdentifier} ${handoff.issueTitle}: ${handoff.message}`]
        );
        const meetingId = handoff.meetingId ?? meeting?.rows[0]?.id;
        if (!meetingId) throw new Error("대표 회의 세션을 생성하지 못했습니다.");
        if (!handoff.meetingId) await client.query(
          "INSERT INTO agent_meeting_contributions (meeting_id, company_id, agent_id, kind, body_markdown, confidence) VALUES ($1, $2, (SELECT from_agent_id FROM agent_collaboration_handoffs WHERE id = $3), 'proposal', $4, 60)",
          [meetingId, COMPANY_ID, handoff.handoffId, `## 최초 제안\n\n${handoff.message}\n\n## 요청 관점\n\n${handoff.kind}`]
        );
        const sequence = await client.query<{ next: string }>("SELECT nextval('issue_identifier_sequence')::text AS next");
        const next = sequence.rows[0]?.next;
        if (!next) throw new Error("대표 회의에서 Issue 식별자를 생성하지 못했습니다.");
        // consultation은 전문 판단을 받는 회의 단계이고, 실제 구현 권한 위임은 reuse일 때만 한다.
        // 둘을 같게 취급하면 기획자에게 의도치 않은 구현 업무를 배정할 수 있다.
        const implementationFollowUp = !isCritique && handoff.kind === "reuse";
        const priorDiscussion = isCritique
          ? await client.query<{ agentName: string; kind: string; bodyMarkdown: string }>(
            `SELECT agent.name AS "agentName", contribution.kind, contribution.body_markdown AS "bodyMarkdown"
               FROM agent_meeting_contributions contribution
               JOIN agents agent ON agent.id = contribution.agent_id
              WHERE contribution.meeting_id = $1
              ORDER BY contribution.created_at ASC`,
            [meetingId]
          )
          : undefined;
        const discussionMarkdown = priorDiscussion?.rows.map((entry) => `### ${entry.agentName} · ${entry.kind}\n${entry.bodyMarkdown}`).join("\n\n") ?? "";
        const criteria = criteriaFromInput(isCritique
          ? [{ id: "critique-report", description: "독립 검토 의견에 대한 반론·수용·대안을 적은 critique.md가 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "critique.md" } }]
          : implementationFollowUp
          ? [
              { id: "implementation-report", description: "기획 검토를 반영한 구현 보고서 implementation.md가 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "implementation.md" } },
              { id: "game-entry", description: "브라우저에서 열 수 있는 게임 진입점 index.html이 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "index.html" } },
              { id: "game-source", description: "게임 구현 소스 game.js가 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "game.js" } }
            ]
          : [{ id: "review-report", description: "협업 요청에 대한 검토 보고서 review.md가 프로젝트 workspace에 존재한다.", verifierKey: "workspace.file.v1", verifierConfig: { artifactPath: "review.md" } }]);
        const followUpKind = isCritique ? "반론 검토" : implementationFollowUp ? "구현" : "독립 검토";
        const followUpDescription = isCritique
          ? `[CEO_HANDOFF:${handoff.handoffId}]\n[CEO_MEETING:${meetingId}]\n[MEETING_PHASE:critique]\n대표 요청: 아래 회의록의 독립 검토를 비판적으로 검토한다. 수용할 점, 반대 근거, 대안, 최종 권고를 critique.md에 Markdown으로 작성한다. 기존 제안을 반복하지 말고 검토 결과의 구체적 주장에 답한다.\n\n## 현재 회의록\n\n${discussionMarkdown}\n\n소스 변경, 배포, 외부 발송, 결제, 삭제, 권한 변경은 하지 않는다.`
          : implementationFollowUp
          ? `[CEO_HANDOFF:${handoff.handoffId}]\n대표 결정: ${handoff.toAgentName}이 ${handoff.issueIdentifier} ${handoff.issueTitle}의 기획 권고를 실제 게임 구현으로 반영한다.\n요청 내용: ${handoff.message}\n프로젝트 workspace의 기획 문서와 review.md가 존재하면 그 검토 권고를 읽은 뒤, 브라우저에서 직접 열 수 있는 index.html과 연결된 game.js를 구현한다. 변경한 사용자 경험·검증 방법·남은 제한은 implementation.md에 Markdown으로 작성한다. 배포, 외부 발송, 결제, 삭제, 권한 변경은 하지 않는다.`
          : `[CEO_HANDOFF:${handoff.handoffId}]\n[CEO_MEETING:${meetingId}]\n[MEETING_PHASE:review]\n대표 결정: ${handoff.toAgentName}이 ${handoff.issueIdentifier} ${handoff.issueTitle}의 ${handoff.kind} 요청을 독립 검토 업무로 수행한다.\n요청 내용: ${handoff.message}\n결과는 review.md에 근거·판단·후속 권고를 Markdown으로 작성한다. 소스 변경, 배포, 외부 발송, 결제, 삭제, 권한 변경은 하지 않는다.`;
        const created = await client.query<{ id: string; identifier: string; criteriaRevision: number; executionContractRevision: number }>(
          `INSERT INTO issues (company_id, project_id, goal_id, parent_issue_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority, execution_contract_revision)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 2, 1)
           RETURNING id, identifier, criteria_revision AS "criteriaRevision", execution_contract_revision AS "executionContractRevision"`,
          [COMPANY_ID, handoff.projectId, handoff.goalId, handoff.issueId, handoff.toAgentId, `R2-${next}`, `${handoff.issueIdentifier} ${followUpKind}`, followUpDescription, JSON.stringify(criteria.map((criterion) => criterion.description))]
        );
        const issue = created.rows[0];
        if (!issue) throw new Error("대표 회의에서 생성한 협업 Issue를 읽지 못했습니다.");
        await insertIssueCriteria(client, issue.id, issue.criteriaRevision, criteria);
        const contract = await insertIssueExecutionContract(client, {
          issueId: issue.id,
          revision: issue.executionContractRevision,
          contract: {
            scope: { includePaths: ["."], excludePaths: [], summary: isCritique ? "직원 간 검토 결과에 반론과 대안을 작성하는 저위험 내부 회의 업무다." : implementationFollowUp ? "기획 검토를 게임 구현과 implementation.md 근거 보고서로 반영하는 저위험 내부 업무다." : "직원 간 협업 요청을 검토하고 review.md 근거 보고서를 남기는 읽기 중심 업무다." },
            allowedTools: ["filesystem"], riskClass: "low", deliveryMode: "evidence_only",
            collaborationPlan: [],
            budget: { maxIterations: 2, maxRuntimeSeconds: 600, maxCostCents: 100, maxFailures: 1, maxExternalActions: 0 },
            stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
            rollbackPlan: { strategy: "not_applicable", instructions: implementationFollowUp ? "게임 파일과 구현 보고서는 workspace 안에서만 변경한다. 잘못된 구현은 다음 실행에서 교체한다." : "회의 보고서 외 변경을 만들지 않는다. 잘못된 보고서는 다음 실행에서 교체한다." },
            escalationOwner: "회사 대표 및 사용자"
          }
        });
        await client.query("UPDATE agent_collaboration_handoffs SET status = 'accepted', meeting_id = $2 WHERE id = $1 AND status = 'pending'", [handoff.handoffId, meetingId]);
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'executive.meeting.decision', $4)", [COMPANY_ID, handoff.issueId, agent.id, JSON.stringify({ decision: "collaboration_follow_up_created", handoffId: handoff.handoffId, followUpIssueId: issue.id, followUpIdentifier: issue.identifier, assigneeAgentId: handoff.toAgentId, executionContractDigest: contract.digest })]);
        await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_id, body_markdown) VALUES ($1, 'agent', $2, $3)", [handoff.issueId, agent.id, `## 대표 회의 개시\n\n안건: ${handoff.message}\n\n${handoff.toAgentName}에게 ${issue.identifier} ${followUpKind} 업무를 배정했습니다. 제안·검토 근거가 모일 때까지 자동 결론을 내리지 않습니다.`]);
      }
      await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
      if (handoff) {
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'executive.meeting.completed', $3)", [COMPANY_ID, agent.id, JSON.stringify({ outcome: "collaboration_follow_up_created", handoffId: handoff.handoffId })]);
      }
    });
  }

  private requiresHostQaBridge(issueTitle: string, message: string): boolean {
    if (issueTitle.startsWith("[게임 플레이 QA]") || issueTitle.startsWith("[웹 UI 디자인 QA]")) return true;
    return /(host\s*browser|browser|브라우저|local[ -]?server|로컬\s*서버|viewport|viewports|console|horizontal\s*overflow|png\s*(?:캡처|capture)|qa\s*evidence)/iu.test(message);
  }

  private withHostQaBridgeInstruction(prompt: string, issueTitle: string): string {
    if (!issueTitle.startsWith("[게임 플레이 QA]") && !issueTitle.startsWith("[웹 UI 디자인 QA]")) return prompt;
    return `${prompt}\n\n# 전용 host QA 실행 규칙\n이 업무의 실제 브라우저·로컬 서버·console·DOM·screenshot 수집은 Worker가 완료 후보 뒤 전용 host QA bridge로 수행한다. 당신은 filesystem 범위에서 scenario JSON과 QA report만 작성하고, bridge가 생성할 evidence JSON/PNG가 아직 없다는 이유로 blocked 또는 협업 요청을 만들지 않는다. scenario와 report를 작성한 뒤 blocker 없는 checkpoint 및 done 요청을 반환한다. Worker가 host evidence와 등록 verifier를 연결해 최종 판정한다.`;
  }

  private withCurrentIssueRevisionInstruction(prompt: string, revision: number): string {
    return `${prompt}\n\n# 현재 실행 계약 우선 규칙\n현재 Issue는 실행 계약 revision ${revision}으로 checkout되었습니다. prompt 안의 과거 checkpoint·이전 실패·이전 반복 예산 기록은 관찰 이력일 뿐 현재 계약을 제한하지 않습니다. 현재 계약의 scope와 allowed tools가 허용하면 workspace를 직접 관찰하고 수락 조건의 artifact를 작성·보완·검증해야 합니다. 새 계약 revision이 존재하는데도 과거 iteration_budget_exhausted만 반복해 blocked 또는 완료 후보를 반환하지 마십시오. 현재 workspace 상태를 확인한 뒤 현재 verifier가 요구하는 최소 산출물을 만들고, 실제 blocker가 남을 때만 checkpoint에 기록하십시오.`;
  }

  private withArtifactOnlyCompletionInstruction(prompt: string, criteria: readonly IssueCriterionContract[]): string {
    if (!criteria.length || criteria.some((criterion) => criterion.verifierKey !== "workspace.file.v1")) return prompt;
    const artifactPaths = [...new Set(criteria.map((criterion) => criterion.verifierConfig?.artifactPath).filter((path): path is string => typeof path === "string"))];
    if (!artifactPaths.length) return prompt;
    return `${prompt}\n\n# artifact 전용 완료 규칙\n현재 등록 기준은 workspace.file.v1 artifact 검사뿐입니다: ${artifactPaths.join(", ")}. 현재 workspace 안에서 이 파일만 읽고 작성·보완하십시오. 상위 경로 탐색(\`..\`)이나 다른 workspace의 선행 산출물을 찾지 마십시오. 미래 릴리스, 별도 브라우저 QA, 다른 Issue의 미완료 상태는 이 artifact 기준의 blocker가 아닙니다. 현재 파일이 기준을 충족하면 blocker 없는 checkpoint와 done 요청을 반환하고, Worker가 등록 verifier를 실행하게 하십시오.`;
  }

  private async executeTask(agent: AgentRow, task: TaskRow): Promise<void> {
    const localOauthPolicyError = this.localCodexOauthPolicyError(agent, agent.allowedTools);
    if (localOauthPolicyError) {
      await this.blockTaskForPreflight(agent, task, localOauthPolicyError, "heartbeat.task.local_codex_oauth_blocked");
      return;
    }
    const runnerBlocker = await this.runnerPreflightBlocker(agent, [], this.fallbackRuntime === undefined);
    if (runnerBlocker) {
      await this.blockTaskForPreflight(agent, task, runnerBlocker, "heartbeat.task.runner_blocked");
      return;
    }
    let executionAgent: AgentRow;
    try {
      executionAgent = this.logicalExecutionAgent(agent);
    } catch (error: unknown) {
      await this.blockTaskForWorkspacePolicy(agent, task, error);
      return;
    }
    const runId = await this.startTaskRun(agent, task.id);
    if (!runId) return;
    try {
      const budget = await this.pool.query<{ reservedCents: number }>(
        "UPDATE agents SET monthly_spend_cents = monthly_spend_cents + estimated_run_cents WHERE id = $1 AND monthly_spend_cents + estimated_run_cents <= max_monthly_cents RETURNING estimated_run_cents AS \"reservedCents\"",
        [agent.id]
      );
      if (!budget.rowCount) throw new Error("월 실행 예산이 소진되었습니다. 정책을 조정한 뒤 재개해야 합니다.");
      await this.pool.query("UPDATE heartbeat_runs SET reserved_cents = $1 WHERE id = $2", [budget.rows[0]?.reservedCents ?? 0, runId]);
      const context = await this.loadRuntimeContext(agent, executionAgent, task, "task", task.id);
      await this.pool.query("UPDATE heartbeat_runs SET effective_prompt_sha256 = $1 WHERE id = $2 AND status = 'started'", [effectivePromptSha256(context.prompt), runId]);
      const result = redactRuntimeResult(await context.runtime.run({ prompt: context.prompt, agent: executionAgent, task, wiki: context.wiki, skills: context.skills }));
      await withTransaction(this.pool, async (client) => {
        if (result.taskPatch) {
          const requested = result.taskPatch.status;
          const nextStatus = requested === "done" && task.requires_review ? "in_review" : requested === "done" && task.requires_approval ? "needs_approval" : requested;
          await client.query("UPDATE tasks SET status = COALESCE($1, status), next_action = COALESCE($2, next_action) WHERE id = $3", [nextStatus ?? null, result.taskPatch.nextAction ?? null, task.id]);
          if (nextStatus === "needs_approval" || (nextStatus === "in_review" && task.requires_approval)) {
            await client.query("INSERT INTO approvals (company_id, task_id, requested_by_agent_id, kind, payload) VALUES ($1, $2, $3, 'task_completion', $4)", [COMPANY_ID, task.id, agent.id, JSON.stringify({ requestedStatus: requested, summary: result.summary })]);
          }
        }
        if (result.checkpoint) {
          await client.query("INSERT INTO task_checkpoints (task_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [task.id, agent.id, runId, result.summary, JSON.stringify(result.checkpoint.artifacts), JSON.stringify(result.checkpoint.verification), JSON.stringify(result.checkpoint.blockers), result.checkpoint.nextAction]);
        }
        await this.persistMemoryCandidates(client, agent.id, task.id, await this.projectIdForSlug(client, task.project_slug), task.project_slug, result.memoryCandidates);
        await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
        await client.query("UPDATE heartbeat_runs SET status = 'succeeded', summary = $1, finished_at = now() WHERE id = $2", [result.summary, runId]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'heartbeat.succeeded', $3)", [COMPANY_ID, agent.id, JSON.stringify({ runId, taskId: task.id })]);
      });
    } catch (error: unknown) {
      await this.failTaskRun(agent.id, runId, task.id, error);
    } finally {
      await this.pool.query("DELETE FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2", [agent.id, runId]);
    }
  }

  private async executeIssue(agent: AgentRow, claim: IssueExecutionClaim): Promise<void> {
    const { issue, criteria, contract, runId, executionAgent } = claim;
    try {
      const work = this.issueWork(issue, criteria, contract.contract);
      const context = await this.loadRuntimeContext(agent, executionAgent, work, "issue", issue.id);
      const executionPrompt = this.withArtifactOnlyCompletionInstruction(
        this.withCurrentIssueRevisionInstruction(
          this.withHostQaBridgeInstruction(context.prompt, issue.title),
          contract.revision
        ),
        criteria
      );
      await this.pool.query("UPDATE heartbeat_runs SET effective_prompt_sha256 = $1 WHERE id = $2 AND status = 'started'", [effectivePromptSha256(executionPrompt), runId]);
      // 직원 정책보다 Issue 계약의 실행 시간이 짧으면 계약을 우선해 무한 대기를 막는다.
      const boundedExecutionAgent = { ...executionAgent, maxRuntimeSeconds: Math.min(executionAgent.maxRuntimeSeconds, contract.contract.budget.maxRuntimeSeconds) };
      let result = redactRuntimeResult(await this.runIssueRuntimeWithCancellationWatch(agent.id, claim, context.runtime, { prompt: executionPrompt, agent: boundedExecutionAgent, task: work, wiki: context.wiki, skills: context.skills }));
      const requestedStatus = result.taskPatch?.status;
      const completionRequested = requestedStatus === "done" || requestedStatus === "in_review";
      // legacy criterion은 독립 verifier가 아닌 사람 검토 문장이다. 읽기 전용 조사 결과까지
      // verifier 실패로 기록하지 않도록, 결과가 있으면 오류 대신 검토 대기로 구분한다.
      const requiresHumanReview = completionRequested
        && contract.contract.deliveryMode === "evidence_only"
        && criteria.some((criterion) => criterion.legacy || criterion.verifierKey === null)
        && Boolean(result.checkpoint)
        && (result.checkpoint?.blockers.length ?? 1) === 0;
      const canEvaluate = completionRequested && Boolean(result.checkpoint) && (result.checkpoint?.blockers.length ?? 1) === 0;
      const requiresRunnerVerification = criteria.some((criterion) => criterion.verifierKey !== null && getVerifierDefinition(criterion.verifierKey) !== undefined);
      const workspace = canEvaluate && requiresRunnerVerification ? this.logicalWorkspaceReference(executionAgent) : null;
      const requiresGameplayEvidence = issue.title.startsWith("[게임 플레이 QA]") && criteria.some((criterion) => criterion.id === "gameplay-qa-evidence");
      if (canEvaluate && requiresGameplayEvidence) {
        if (!codexExecutionBridgeConfigured()) throw new Error("게임 플레이 QA는 host browser evidence bridge가 구성되어야 완료할 수 있습니다.");
        const evidence = await collectHostGameplayQaEvidence(boundedExecutionAgent);
        if (evidence.consoleErrors.length > 0) throw new Error("게임 플레이 QA browser에서 console 오류가 관찰되었습니다.");
        if (!result.checkpoint) throw new Error("게임 플레이 QA 완료 후보에는 checkpoint가 필요합니다.");
        result = {
          ...result,
          checkpoint: {
            ...result.checkpoint,
            artifacts: [...new Set([...result.checkpoint.artifacts, "gameplay-qa-evidence.json", "gameplay-qa-screenshot.png"])],
            verification: [...new Set([...result.checkpoint.verification, `host browser QA evidence: ${evidence.scenarioSha256}`, `screenshot sha256: ${evidence.screenshot.sha256}`])]
          }
        };
      }
      const requiresWebUiEvidence = issue.title.startsWith("[웹 UI 디자인 QA]") && criteria.some((criterion) => criterion.id === "web-ui-qa-evidence");
      if (canEvaluate && requiresWebUiEvidence) {
        if (!codexExecutionBridgeConfigured()) throw new Error("웹 UI 디자인 QA는 host browser evidence bridge가 구성되어야 완료할 수 있습니다.");
        const evidence = await collectHostWebUiQaEvidence(boundedExecutionAgent);
        if (evidence.viewports.some((viewport) => viewport.consoleErrors.length > 0)) throw new Error("웹 UI QA browser에서 console 오류가 관찰되었습니다.");
        if (evidence.viewports.some((viewport) => viewport.horizontalOverflow)) throw new Error("웹 UI QA browser에서 horizontal overflow가 관찰되었습니다.");
        if (!result.checkpoint) throw new Error("웹 UI QA 완료 후보에는 checkpoint가 필요합니다.");
        result = {
          ...result,
          checkpoint: {
            ...result.checkpoint,
            artifacts: [...new Set([...result.checkpoint.artifacts, "web-ui-qa-evidence.json", ...evidence.viewports.map((viewport) => viewport.screenshot)])],
            verification: [...new Set([...result.checkpoint.verification, `host web UI QA evidence: ${evidence.scenarioSha256}`, ...evidence.viewports.map((viewport) => `${viewport.name} screenshot sha256: ${viewport.screenshotSha256}`)])]
          }
        };
      }
      // 로컬 Codex가 raw workspace에 만든 산출물은 기존 immutable stage에 없으므로,
      // verifier 직전에 raw source mount를 가진 trusted stager에게 새 generation을 요청한다.
      // Worker는 source 경로나 bytes를 읽지 않으며 Runner가 인증된 control endpoint만 연다.
      if (canEvaluate && requiresRunnerVerification && workspace && agent.runtimeType === "codex_cli" && (localCodexOauthExperimentalEnabled() || codexExecutionBridgeConfigured())) {
        if (!this.runnerClient.republishStage) throw new Error("현재 Runner client는 stage 재발행 capability를 제공하지 않습니다.");
        await this.runnerClient.republishStage();
      }
      const candidateRequired = contract.contract.deliveryMode === "candidate_required";
      // evidence_only 업무는 current-stage verifier만 사용한다. candidate writer를 호출하면
      // 문서 검증에도 파일 변경을 강제해 "변경 없음" 400으로 정상 완료를 막기 때문이다.
      const candidateReceipt = candidateRequired && canEvaluate && requiresRunnerVerification && workspace
        ? await this.resolveTrustedCandidateReceipt({ issue, runId, contract, workspace })
        : null;
      const candidateReceiptMissing = candidateRequired && canEvaluate && candidateReceipt === null;
      const verificationBatch = canEvaluate && requiresRunnerVerification && !candidateReceiptMissing
        ? candidateReceipt
          ? await evaluateVerificationBatch({
            criteria,
            workspace,
            verificationTarget: { kind: "candidate", pin: candidateReceipt.pin },
            runnerClient: this.runnerClient
          })
          : await evaluateVerificationBatch({ criteria, workspace, runnerClient: this.runnerClient })
        : undefined;
      const evidenceComplete = Boolean(
        !candidateReceiptMissing
        && verificationBatch
        && hasVerificationGeneration(verificationBatch)
        && hasResolvedVerificationTarget(verificationBatch)
        && (!candidateReceipt
          || (verificationBatch.resolvedVerificationTarget.kind === "candidate"
            && sameCandidateGenerationPin(verificationBatch.resolvedVerificationTarget.pin, candidateReceipt.pin)))
        && isCompletePassingBatch(criteria, verificationBatch, verificationBatch.results)
      );

      await withTransaction(this.pool, async (client) => {
        await this.assertIssueLease(client, claim);
        const verificationRunId = verificationBatch ? await persistVerificationBatch(client, {
          companyId: COMPANY_ID,
          issueId: issue.id,
          criteriaRevision: issue.criteriaRevision,
          issueStatusVersion: issue.statusVersion,
          executionContractRevision: contract.revision,
          executionContractDigest: contract.digest,
          source: "worker",
          heartbeatRunId: runId,
          actorAgentId: agent.id,
          batch: verificationBatch
        }) : null;
        let persistedStatus = issue.status;
        let persistedStatusVersion = issue.statusVersion;
        let nextAction = result.taskPatch?.nextAction ?? "다음 checkpoint에서 수락 조건과 실행 계약을 다시 확인합니다.";
        const completionBlockerCode = candidateReceiptMissing
          ? "candidate_receipt_missing"
          : requiresHumanReview
            ? "human_review_required"
          : completionRequested && !evidenceComplete
            ? "verification_evidence_incomplete"
            : null;
        if (result.taskPatch) {
          const approvalRequested = requestedStatus === "needs_approval";
          let targetStatus: IssueStatus | undefined = requestedStatus;
          if (completionRequested) {
            targetStatus = requiresHumanReview ? "blocked" : evidenceComplete ? "in_review" : "blocked";
            if (requiresHumanReview) {
              nextAction = "이 조사 결과는 등록 verifier가 없는 사람 검토 기준으로 제출되었습니다. checkpoint를 검토한 뒤 수락 기준을 verifier로 보강하거나 새 Issue로 후속 실행을 배정하십시오.";
            } else if (!evidenceComplete) {
              nextAction = candidateReceiptMissing
                ? "이 Issue는 후보 변경본이 필수입니다. 신뢰된 candidate producer가 현재 Issue/run/계약/workspace/scope에 결속된 sealed receipt를 제공한 뒤 todo로 재개하십시오."
                : "완료 후보에는 blocker 없는 checkpoint와 현재 criterion revision의 등록 verifier PASS 결과가 모두 필요합니다.";
            }
          } else if (approvalRequested) {
            targetStatus = "blocked";
            nextAction = "Issue 승인 흐름이 아직 구현되지 않았습니다. 필요한 승인 대상과 해제 조건을 기록한 뒤 재개하십시오.";
          }
          if (targetStatus && targetStatus !== issue.status) {
            const transition = await transitionIssue(client, { issueId: issue.id, companyId: COMPANY_ID, actor: "worker", expectedStatusVersion: issue.statusVersion, targetStatus, executionLockId: runId });
            persistedStatus = transition.status;
            persistedStatusVersion = transition.statusVersion;
            if (transition.status === "in_review") {
              if (!verificationRunId || !verificationBatch || !hasVerificationGeneration(verificationBatch) || !hasResolvedVerificationTarget(verificationBatch)) {
                throw new Error("in_review 전환에는 exact resolved target과 generation이 저장된 Builder verification run이 필요합니다.");
              }
              await pinIssueReviewSource(client, {
                companyId: COMPANY_ID,
                issueId: issue.id,
                openingStatusVersion: transition.statusVersion,
                verificationRunId
              });
            }
          }
        }
        const verifierRejectedCompletion = completionRequested && !evidenceComplete && !requiresHumanReview;
        const failure = verifierRejectedCompletion
          ? classifyWorkerFailure("worker", new Error(candidateReceiptMissing ? "candidate_required Issue에 sealed candidate receipt가 없습니다." : "완료 요청이 현재 verifier evidence를 통과하지 못했습니다."), completionBlockerCode ?? "verification_evidence_incomplete")
          : undefined;
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'issue.heartbeat.updated', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ runId, requestedStatus, status: persistedStatus, statusVersion: persistedStatusVersion, evidenceComplete, completionBlockerCode, errorClass: failure?.errorClass ?? null, errorFingerprint: failure?.errorFingerprint ?? null, deliveryMode: contract.contract.deliveryMode, criteriaRevision: issue.criteriaRevision, executionContractRevision: contract.revision, executionContractDigest: contract.digest, verificationRunId, verificationOutcome: verificationBatch?.outcome ?? null, verificationTargetKind: verificationBatch?.resolvedVerificationTarget?.kind ?? null, ...publicActivityGeneration(verificationBatch), nextAction })]);
        if (result.checkpoint) {
          const checkpointBlockers = candidateReceiptMissing
            ? [...new Set([...result.checkpoint.blockers, "candidate_receipt_missing"])]
            : result.checkpoint.blockers;
          await client.query("INSERT INTO issue_checkpoints (issue_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action, error_class, error_fingerprint) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [issue.id, agent.id, runId, result.summary, JSON.stringify(result.checkpoint.artifacts), JSON.stringify(result.checkpoint.verification), JSON.stringify(checkpointBlockers), nextAction, failure?.errorClass ?? null, failure?.errorFingerprint ?? null]);
          for (const reference of result.checkpoint.artifacts) {
            const kind = reference.startsWith("http://") || reference.startsWith("https://") ? "url" : reference.endsWith(".md") ? "document" : "file";
            await client.query(
              `INSERT INTO work_products (company_id, issue_id, produced_by_agent_id, kind, title, reference, verification)
               SELECT $1, $2, $3, $4, $5, $6, $7
               WHERE NOT EXISTS (SELECT 1 FROM work_products WHERE issue_id = $2 AND reference = $6)`,
              [COMPANY_ID, issue.id, agent.id, kind, reference.split("/").filter(Boolean).at(-1) ?? reference, reference, result.checkpoint.verification.length ? `Runtime annotation only: ${result.checkpoint.verification.join("\n")}` : null]
            );
          }
          // 재시도된 같은 실행이 회의 발언 수를 부풀리지 않게 첫 근거만 남긴다.
          await client.query(
            `INSERT INTO agent_meeting_contributions (meeting_id, company_id, agent_id, kind, body_markdown, confidence)
             SELECT handoff.meeting_id, $1, $2,
                    CASE WHEN $5::text LIKE '%MEETING_PHASE:critique%' THEN 'objection' WHEN handoff.kind = 'review' THEN 'review' ELSE 'recommendation' END,
                    $3, 70
               FROM agent_collaboration_handoffs handoff
              WHERE handoff.meeting_id IS NOT NULL
                AND handoff.id::text = substring($4 from 'CEO_HANDOFF:([0-9a-f-]{36})')
                AND NOT EXISTS (
                  SELECT 1 FROM agent_meeting_contributions existing
                   WHERE existing.meeting_id = handoff.meeting_id AND existing.agent_id = $2
                     AND existing.kind = CASE WHEN $5::text LIKE '%MEETING_PHASE:critique%' THEN 'objection' WHEN handoff.kind = 'review' THEN 'review' ELSE 'recommendation' END
                )`,
            [COMPANY_ID, agent.id, result.summary, issue.description, issue.description]
          );
        }
        await this.persistIssueCollaborationRequests(client, agent, issue.id, [...(result.collaborationRequests ?? []), ...contract.contract.collaborationPlan]);
        await this.persistExecutiveIssueProposals(client, agent, issue, result.issueProposals);
        await this.persistMemoryCandidates(client, agent.id, null, issue.projectId, issue.project_slug, result.memoryCandidates);
        if (evidenceComplete && verificationRunId) {
          await this.persistLearningCandidates(client, {
            agentId: agent.id,
            issueId: issue.id,
            projectId: issue.projectId,
            heartbeatRunId: runId,
            verificationRunId,
            executionContractRevision: contract.revision,
            executionContractDigest: contract.digest,
            candidates: result.learningCandidates
          });
        }
        await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
        await client.query("UPDATE heartbeat_runs SET status = $1, summary = $2, error_message = $3, error_class = $4, error_fingerprint = $5, finished_at = now() WHERE id = $6", [verifierRejectedCompletion ? "failed" : "succeeded", result.summary, failure?.message ?? null, failure?.errorClass ?? null, failure?.errorFingerprint ?? null, runId]);
        await this.releaseIssueLease(client, issue.id, runId);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, $3, $4)", [COMPANY_ID, agent.id, verifierRejectedCompletion ? "heartbeat.issue.verification_failed" : "heartbeat.succeeded", JSON.stringify({ runId, issueId: issue.id, executionContractRevision: contract.revision })]);
      });
    } catch (error: unknown) {
      if (error instanceof IssueLeaseLostError) await this.supersedeRun(agent.id, runId, error.message);
      else await this.failClaimedIssueRun(agent.id, claim, "worker", error);
    } finally {
      await this.pool.query("DELETE FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2", [agent.id, runId]);
    }
  }

  private async runIssueRuntimeWithCancellationWatch(agentId: string, claim: IssueExecutionClaim, runtime: LlmRuntime, input: Omit<Parameters<LlmRuntime["run"]>[0], "signal">): Promise<RuntimeResult> {
    const controller = new AbortController();
    const watch = this.watchIssueExecution(agentId, claim, controller);
    try {
      const result = await runtime.run({ ...input, signal: controller.signal });
      watch.assertHeld();
      return result;
    } finally {
      watch.stop();
      await watch.done;
    }
  }

  private watchIssueExecution(agentId: string, claim: IssueExecutionClaim | ReviewExecutionClaim, controller?: AbortController): { stop: () => void; done: Promise<void>; assertHeld: () => void } {
    let stopped = false;
    let leaseLostMessage: string | undefined;
    const stopController = new AbortController();
    const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => {
      const onStop = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        stopController.signal.removeEventListener("abort", onStop);
        resolve();
      }, milliseconds);
      stopController.signal.addEventListener("abort", onStop, { once: true });
    });
    const done = (async (): Promise<void> => {
      while (!stopped && !controller?.signal.aborted && !leaseLostMessage) {
        await wait(ISSUE_CANCELLATION_POLL_MS);
        if (stopped || controller?.signal.aborted || leaseLostMessage) break;
        try {
          const observed = await this.pool.query<{ heartbeatStatus: string; issueStatus: IssueStatus; executionLockId: string | null; executionLockExpiresAt: Date | null; agentLockRunId: string | null; agentLockExpiresAt: Date | null }>(
            `SELECT h.status AS "heartbeatStatus", i.status::text AS "issueStatus", i.execution_lock_id AS "executionLockId",
                    i.execution_lock_expires_at AS "executionLockExpiresAt", lock.run_id AS "agentLockRunId", lock.expires_at AS "agentLockExpiresAt"
               FROM heartbeat_runs h
               JOIN issues i ON i.id = h.issue_id
               LEFT JOIN agent_execution_locks lock ON lock.agent_id = $3
              WHERE h.id = $1 AND i.company_id = $2`,
            [claim.runId, COMPANY_ID, agentId]
          );
          const state = observed.rows[0];
          if (!state || state.heartbeatStatus !== "started" || state.issueStatus === "paused" || state.issueStatus === "cancelled" || state.executionLockId !== claim.runId || state.agentLockRunId !== claim.runId || !state.executionLockExpiresAt || !state.agentLockExpiresAt || state.executionLockExpiresAt.getTime() <= Date.now() || state.agentLockExpiresAt.getTime() <= Date.now()) {
            leaseLostMessage = "Issue 실행이 운영자 pause/cancel 또는 lease 대체로 중단되었습니다.";
            controller?.abort(new Error(leaseLostMessage));
          } else if (this.shouldRenewIssueLease(state.executionLockExpiresAt, state.agentLockExpiresAt, claim.leaseSeconds) && !(await this.renewIssueLease(agentId, claim))) {
            leaseLostMessage = "Issue 실행 lease를 안전하게 갱신하지 못했습니다.";
            controller?.abort(new Error(leaseLostMessage));
          }
        } catch (error: unknown) {
          // 관측 인프라의 일시 오류는 실행 취소 근거가 아니다. 결과 저장 직전 lease 재검증이 최종 fail-closed gate다.
          console.error("worker issue cancellation watch failed", redactValue({ issueId: claim.issue.id, runId: claim.runId, error }));
        }
      }
    })();
    return {
      stop: () => { stopped = true; stopController.abort(); },
      done,
      assertHeld: () => {
        if (leaseLostMessage) throw new IssueLeaseLostError(leaseLostMessage);
      }
    };
  }

  private async verifyIssueForReview(agent: AgentRow, claim: ReviewExecutionClaim): Promise<void> {
    const { issue, criteria, contract, runId } = claim;
    const watch = this.watchIssueExecution(agent.id, claim);
    let reviewStep = "verification batch";
    try {
      const batch = await evaluateVerificationBatch({
        criteria,
        workspace: claim.reviewSource.target.pin.workspace,
        verificationTarget: claim.reviewSource.target,
        pinnedControlProfile: claim.reviewSource.controlProfile ?? undefined,
        expectedVerifierImageDigest: claim.reviewSource.verifierImageDigest,
        runnerClient: this.runnerClient
      });
      watch.assertHeld();
      const evidenceComplete = hasVerificationGeneration(batch)
        && hasResolvedVerificationTarget(batch)
        && sameResolvedVerificationTarget(batch.resolvedVerificationTarget, claim.reviewSource.target)
        && batch.environmentFingerprint.verifierImageDigest === claim.reviewSource.verifierImageDigest
        && this.sameOptionalControlProfile(batch.controlProfile, claim.reviewSource.controlProfile)
        && isCompletePassingBatch(criteria, batch, batch.results);
      await withTransaction(this.pool, async (client) => {
        await this.assertIssueLease(client, claim);
        const verificationRunId = await persistVerificationBatch(client, {
          companyId: COMPANY_ID,
          issueId: issue.id,
          criteriaRevision: issue.criteriaRevision,
          issueStatusVersion: issue.statusVersion,
          executionContractRevision: contract.revision,
          executionContractDigest: contract.digest,
          source: "reviewer",
          heartbeatRunId: runId,
          actorAgentId: agent.id,
          batch
        });
        let persistedStatus = issue.status;
        let persistedStatusVersion = issue.statusVersion;
        if (evidenceComplete && contract.contract.riskClass === "low" && contract.contract.deliveryMode === "evidence_only") {
          const transition = await transitionIssue(client, { issueId: issue.id, companyId: COMPANY_ID, actor: "reviewer", expectedStatusVersion: issue.statusVersion, targetStatus: "done", executionLockId: runId });
          persistedStatus = transition.status;
          persistedStatusVersion = transition.statusVersion;
          reviewStep = "협업 요청 완료";
          await client.query(
            `UPDATE agent_collaboration_handoffs
                SET status = 'completed', completed_at = now()
              WHERE id::text = substring($1 from 'CEO_HANDOFF:([0-9a-f-]{36})')
                AND status = 'accepted'`,
            [issue.description]
          );
          reviewStep = "대표 결정 기록";
          if (issue.description.includes("MEETING_PHASE:critique")) await client.query(
            `UPDATE agent_meetings meeting
                SET status = CASE WHEN $4::text = 'low' AND $5::text = 'evidence_only' THEN 'decided' ELSE 'needs_approval' END,
                    decision_markdown = $1,
                    decision_reason = $2,
                    decided_at = CASE WHEN $4::text = 'low' AND $5::text = 'evidence_only' THEN now() ELSE NULL END
              WHERE meeting.id = (
                SELECT handoff.meeting_id FROM agent_collaboration_handoffs handoff
                 WHERE handoff.id::text = substring($3 from 'CEO_HANDOFF:([0-9a-f-]{36})')
              ) AND meeting.status = 'open' AND $3 LIKE '%MEETING_PHASE:critique%'`,
            ["## 대표 결정\n\n독립 Reviewer의 verifier PASS를 근거로 저위험 내부 후속 업무를 진행합니다.\n\n## 후속 조치\n\n검토 권고는 구현 담당자에게 연결되며, 외부 행동·권한 확대·고위험 변경은 사용자 승인을 요청합니다.", "Reviewer verifier PASS와 고정된 실행 계약을 확인했습니다.", issue.description, contract.contract.riskClass, contract.contract.deliveryMode]
          );
          reviewStep = "반론 요청 생성";
          if (issue.description.includes("MEETING_PHASE:review")) await client.query(
            `INSERT INTO agent_collaboration_handoffs (company_id, issue_id, from_agent_id, to_agent_id, meeting_id, kind, message)
             SELECT h.company_id, h.issue_id, h.to_agent_id, h.from_agent_id, h.meeting_id, 'review',
                    '[MEETING_CRITIQUE] 독립 검토의 주장·근거·대안을 비판적으로 검토하고, 수용/반대/수정 권고를 critique.md에 남겨 달라.'
               FROM agent_collaboration_handoffs h
              WHERE h.id::text = substring($1 from 'CEO_HANDOFF:([0-9a-f-]{36})')
                AND h.kind = 'review'
                AND $1 LIKE '%MEETING_PHASE:review%'
                AND NOT EXISTS (
                  SELECT 1 FROM agent_collaboration_handoffs next
                   WHERE next.meeting_id = h.meeting_id AND next.message LIKE '[MEETING_CRITIQUE]%'
                )`,
            [issue.description]
          );
          await client.query("INSERT INTO issue_comments (issue_id, actor_type, actor_id, body_markdown) VALUES ($1, 'agent', $2, $3)", [issue.id, agent.id, "## 검토 완료\n\n저위험 evidence-only 업무의 모든 수락 조건을 독립 verifier로 재확인했습니다. 대표가 다음 협업 결정을 진행할 수 있도록 완료 처리합니다."]);
        } else if (!evidenceComplete) {
          const transition = await transitionIssue(client, { issueId: issue.id, companyId: COMPANY_ID, actor: "reviewer", expectedStatusVersion: issue.statusVersion, targetStatus: "blocked", executionLockId: runId });
          persistedStatus = transition.status;
          persistedStatusVersion = transition.statusVersion;
          await clearIssueReviewSource(client, { companyId: COMPANY_ID, issueId: issue.id });
        }
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'issue.review.verification.completed', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ runId, verificationRunId, criteriaRevision: issue.criteriaRevision, executionContractRevision: contract.revision, executionContractDigest: contract.digest, verificationOutcome: batch.outcome, evidenceComplete, verificationTargetKind: batch.resolvedVerificationTarget?.kind ?? null, ...publicActivityGeneration(batch), reviewSourceVerificationRunId: claim.reviewSource.verificationRunId, status: persistedStatus, statusVersion: persistedStatusVersion })]);
        await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
        await client.query("UPDATE heartbeat_runs SET status = 'succeeded', summary = $1, finished_at = now() WHERE id = $2", [evidenceComplete ? (persistedStatus === "done" ? "Reviewer verifier batch가 모든 criterion을 통과해 저위험 업무를 자동 완료했습니다." : "Reviewer verifier batch가 모든 criterion을 통과했습니다. 신뢰된 내부 운영자의 최종 결정을 기다립니다.") : "Reviewer verifier batch가 실패하여 Issue를 blocked로 전환했습니다.", runId]);
        await this.releaseIssueLease(client, issue.id, runId);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'heartbeat.review.verification.succeeded', $3)", [COMPANY_ID, agent.id, JSON.stringify({ runId, issueId: issue.id, verificationRunId, evidenceComplete, executionContractRevision: contract.revision })]);
      });
    } catch (error: unknown) {
      if (!(error instanceof IssueLeaseLostError)) error = new Error(`Reviewer ${reviewStep} 단계 실패: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof IssueLeaseLostError) await this.supersedeRun(agent.id, runId, error.message);
      else await this.failClaimedIssueRun(agent.id, claim, "reviewer", error);
    } finally {
      watch.stop();
      await watch.done;
      await this.pool.query("DELETE FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2", [agent.id, runId]);
    }
  }

  private sameOptionalControlProfile(left: import("../shared/runner-contract.js").RunnerControlProfile | null, right: import("../shared/runner-contract.js").RunnerControlProfile | null): boolean {
    if (left === null || right === null) return left === right;
    return left.id === right.id && left.digest === right.digest && left.suiteDigest === right.suiteDigest && left.trustLevel === right.trustLevel;
  }

  private async claimIssueForExecution(agent: AgentRow): Promise<IssueExecutionClaim | CheckoutBlocked | undefined> {
    try {
      return await withTransaction(this.pool, async (client) => {
        const selected = await client.query<IssueRow>(
          `SELECT ${issueSelectColumns}
           FROM issues i
           LEFT JOIN projects p ON p.id = i.project_id
           LEFT JOIN agents owner ON owner.id = i.assignee_agent_id
           WHERE i.company_id = $1 AND i.assignee_agent_id = $2 AND i.status IN ('todo', 'in_progress')
             AND (i.execution_lock_id IS NULL OR i.execution_lock_expires_at <= now())
             AND NOT EXISTS (SELECT 1 FROM issue_dependencies d JOIN issues b ON b.id = d.blocker_issue_id WHERE d.issue_id = i.id AND b.status <> 'done')
           ORDER BY i.priority ASC, i.updated_at ASC
           FOR UPDATE OF i SKIP LOCKED
           LIMIT 1`,
          [COMPANY_ID, agent.id]
        );
        const issue = selected.rows[0];
        if (!issue) return undefined;
        const contractResult = await this.loadContractForCheckout(client, issue);
        if (contractResult.blocker) {
          await this.recordPreflightBlock(client, agent, issue, undefined, contractResult.blocker);
          return { kind: "blocked", issueId: issue.id };
        }
        const contract = contractResult.contract!;
        const policy = await this.loadAgentPolicyForUpdate(client, agent.id);
        const criteria = await loadIssueCriteria(client, issue.id, issue.criteriaRevision);
        const blocker = await this.findWorkerPreflightBlocker(client, issue, agent, policy, contract, criteria);
        if (blocker) {
          await this.recordPreflightBlock(client, agent, issue, contract, blocker);
          return { kind: "blocked", issueId: issue.id };
        }
        const effectiveAgent: AgentRow = { ...agent, allowedTools: policy.allowedTools, maxRuntimeSeconds: policy.maxRuntimeSeconds, maxMonthlyCents: policy.maxMonthlyCents, monthlySpendCents: policy.monthlySpendCents, estimatedRunCents: policy.estimatedRunCents };
        let executionAgent: AgentRow;
        try {
          const workspaceAgent = this.issueWorkspaceAgent(issue, effectiveAgent);
          executionAgent = this.logicalExecutionAgent({
            ...workspaceAgent,
            allowedTools: [...contract.contract.allowedTools],
            maxRuntimeSeconds: Math.min(policy.maxRuntimeSeconds, contract.contract.budget.maxRuntimeSeconds)
          });
        } catch (error: unknown) {
          await this.recordPreflightBlock(client, agent, issue, contract, this.workspacePolicyBlocker(error));
          return { kind: "blocked", issueId: issue.id };
        }
        const leaseSeconds = this.issueLeaseSeconds(executionAgent.maxRuntimeSeconds, criteria.length);
        const started = await client.query<{ id: string }>("INSERT INTO heartbeat_runs (company_id, agent_id, issue_id, status, execution_contract_revision, execution_contract_sha256, prompt_profile_id, prompt_profile_version, prompt_profile_sha256) VALUES ($1, $2, $3, 'started', $4, $5, $6, $7, $8) RETURNING id", [COMPANY_ID, agent.id, issue.id, contract.revision, contract.digest, agent.promptProfileId, agent.promptProfileVersion, agent.promptProfileSha256]);
        const runId = started.rows[0]?.id;
        if (!runId) throw new Error("Issue heartbeat run을 생성하지 못했습니다.");
        if (!(await this.acquireAgentLock(client, agent.id, runId, leaseSeconds))) {
          await client.query("DELETE FROM heartbeat_runs WHERE id = $1 AND status = 'started'", [runId]);
          return undefined;
        }
        const claimed = await client.query<{ status: IssueStatus; statusVersion: number }>(
          `UPDATE issues
           SET status = CASE WHEN status = 'todo' THEN 'in_progress'::task_status ELSE status END,
               status_version = status_version + CASE WHEN status = 'todo' THEN 1 ELSE 0 END,
               execution_lock_id = $1, execution_lock_expires_at = now() + $2 * interval '1 second'
           WHERE id = $3 AND company_id = $4 AND status_version = $5 AND execution_contract_revision = $6
             AND (execution_lock_id IS NULL OR execution_lock_expires_at <= now())
           RETURNING status::text AS status, status_version AS "statusVersion"`,
          [runId, leaseSeconds, issue.id, COMPANY_ID, issue.statusVersion, contract.revision]
        );
        const claim = claimed.rows[0];
        if (!claim) throw new IssueLeaseLostError("Issue checkout claim이 다른 실행과 충돌했습니다.");
        const reserved = await client.query<{ reservedCents: number }>("UPDATE agents SET monthly_spend_cents = monthly_spend_cents + estimated_run_cents WHERE id = $1 AND monthly_spend_cents + estimated_run_cents <= max_monthly_cents RETURNING estimated_run_cents AS \"reservedCents\"", [agent.id]);
        const reservedCents = reserved.rows[0]?.reservedCents;
        if (reservedCents === undefined) throw new Error("월 실행 예산이 checkout 사이에 소진되었습니다.");
        await client.query("UPDATE heartbeat_runs SET reserved_cents = $1 WHERE id = $2", [reservedCents, runId]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'heartbeat.issue.claimed', $3)", [COMPANY_ID, agent.id, JSON.stringify({ runId, issueId: issue.id, executionContractRevision: contract.revision, executionContractDigest: contract.digest, leaseSeconds })]);
        return { kind: "claimed", agentId: agent.id, issue: { ...issue, status: claim.status, statusVersion: claim.statusVersion, executionLockId: runId }, criteria, contract, runId, leaseSeconds, executionAgent };
      });
    } catch (error: unknown) {
      if (error instanceof IssueLeaseLostError) return undefined;
      throw error;
    }
  }

  private async claimReviewIssue(agent: AgentRow): Promise<ReviewExecutionClaim | CheckoutBlocked | undefined> {
    try {
      return await withTransaction(this.pool, async (client) => {
        const selected = await client.query<IssueRow>(
          `SELECT ${issueSelectColumns}
           FROM issues i
           LEFT JOIN projects p ON p.id = i.project_id
           LEFT JOIN agents owner ON owner.id = i.assignee_agent_id
           LEFT JOIN issue_execution_contracts contract ON contract.issue_id = i.id AND contract.execution_contract_revision = i.execution_contract_revision
           WHERE i.company_id = $1 AND i.status = 'in_review'
             AND (i.execution_lock_id IS NULL OR i.execution_lock_expires_at <= now())
             AND NOT EXISTS (
               SELECT 1 FROM issue_verification_runs vr
               WHERE vr.issue_id = i.id AND vr.criteria_revision = i.criteria_revision AND vr.issue_status_version = i.status_version
                 AND vr.execution_contract_revision = i.execution_contract_revision AND vr.execution_contract_sha256 = contract.contract_sha256
                 AND vr.source = 'reviewer' AND vr.registry_fingerprint_sha256 = $2
             )
           ORDER BY i.priority ASC, i.updated_at ASC
           FOR UPDATE OF i SKIP LOCKED
           LIMIT 1`,
          [COMPANY_ID, VERIFIER_REGISTRY_DIGEST]
        );
        const issue = selected.rows[0];
        if (!issue) return undefined;
        const contractResult = await this.loadContractForCheckout(client, issue);
        if (contractResult.blocker) {
          await this.recordPreflightBlock(client, agent, issue, undefined, contractResult.blocker);
          return { kind: "blocked", issueId: issue.id };
        }
        const contract = contractResult.contract!;
        const contractBlocker = this.findExecutionContractPreflightBlocker(contract);
        if (contractBlocker) {
          await this.recordPreflightBlock(client, agent, issue, contract, contractBlocker);
          return { kind: "blocked", issueId: issue.id };
        }
        const criteria = await loadIssueCriteria(client, issue.id, issue.criteriaRevision);
        const reviewSource = issue.reviewSourceVerificationRunId
          ? await loadPinnedReviewSource(client, {
            issueId: issue.id,
            verificationRunId: issue.reviewSourceVerificationRunId,
            criteriaRevision: issue.criteriaRevision,
            executionContractRevision: contract.revision,
            executionContractDigest: contract.digest
          })
          : undefined;
        if (!reviewSource) {
          await this.recordPreflightBlock(client, agent, issue, contract, {
            code: "review_generation_pin_missing",
            message: "in_review Issue가 현재 criteria·실행 계약을 통과한 Builder generation evidence를 가리키지 않습니다.",
            nextAction: "Issue를 todo로 재개한 뒤 Builder가 immutable generation evidence를 새로 만들도록 실행하십시오."
          });
          return { kind: "blocked", issueId: issue.id };
        }
        const runnerBlocker = await this.runnerPreflightBlocker(agent, criteria, false);
        if (runnerBlocker) {
          await this.recordPreflightBlock(client, agent, issue, contract, runnerBlocker);
          return { kind: "blocked", issueId: issue.id };
        }
        const leaseSeconds = this.issueLeaseSeconds(0, criteria.length);
        const started = await client.query<{ id: string }>("INSERT INTO heartbeat_runs (company_id, agent_id, issue_id, status, execution_contract_revision, execution_contract_sha256, prompt_profile_id, prompt_profile_version, prompt_profile_sha256) VALUES ($1, $2, $3, 'started', $4, $5, $6, $7, $8) RETURNING id", [COMPANY_ID, agent.id, issue.id, contract.revision, contract.digest, agent.promptProfileId, agent.promptProfileVersion, agent.promptProfileSha256]);
        const runId = started.rows[0]?.id;
        if (!runId) throw new Error("Reviewer heartbeat run을 생성하지 못했습니다.");
        if (!(await this.acquireAgentLock(client, agent.id, runId, leaseSeconds))) {
          await client.query("DELETE FROM heartbeat_runs WHERE id = $1 AND status = 'started'", [runId]);
          return undefined;
        }
        const claimed = await client.query(
          `UPDATE issues
           SET execution_lock_id = $1, execution_lock_expires_at = now() + $2 * interval '1 second'
           WHERE id = $3 AND company_id = $4 AND status = 'in_review' AND status_version = $5 AND execution_contract_revision = $6
             AND (execution_lock_id IS NULL OR execution_lock_expires_at <= now())
           RETURNING id`,
          [runId, leaseSeconds, issue.id, COMPANY_ID, issue.statusVersion, contract.revision]
        );
        if (!claimed.rowCount) throw new IssueLeaseLostError("Reviewer Issue checkout claim이 다른 실행과 충돌했습니다.");
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'heartbeat.review.claimed', $3)", [COMPANY_ID, agent.id, JSON.stringify({ runId, issueId: issue.id, executionContractRevision: contract.revision, executionContractDigest: contract.digest, leaseSeconds })]);
        return { kind: "claimed", agentId: agent.id, issue: { ...issue, executionLockId: runId }, criteria, contract, runId, leaseSeconds, reviewSource };
      });
    } catch (error: unknown) {
      if (error instanceof IssueLeaseLostError) return undefined;
      throw error;
    }
  }

  private async loadContractForCheckout(client: pg.PoolClient, issue: IssueRow): Promise<{ contract?: StoredExecutionContract; blocker?: CheckoutBlocker }> {
    if (!issue.executionContractRevision) return { blocker: { code: "execution_contract_missing", message: "실행 계약 revision이 없는 기존 Issue는 checkout할 수 없습니다.", nextAction: "scope, allowedTools, riskClass, budget, stopConditions, rollbackPlan, escalationOwner를 포함한 실행 계약을 등록하십시오." } };
    try {
      const contract = await loadIssueExecutionContract(client, issue.id, issue.executionContractRevision);
      if (!contract) return { blocker: { code: "execution_contract_missing", message: "Issue가 가리키는 실행 계약 snapshot을 찾을 수 없습니다.", nextAction: "Issue 실행 계약을 새 revision으로 다시 등록하고 상태를 todo로 전환하십시오." } };
      return { contract };
    } catch (error: unknown) {
      return { blocker: { code: "execution_contract_integrity_failed", message: redactText(error instanceof Error ? error.message : String(error)), nextAction: "계약 snapshot의 무결성과 입력 형식을 확인한 뒤 새 실행 계약 revision을 등록하십시오." } };
    }
  }

  private async loadAgentPolicyForUpdate(client: pg.PoolClient, agentId: string): Promise<AgentPolicyRow> {
    const result = await client.query<AgentPolicyRow>(
      `SELECT allowed_tools AS "allowedTools", max_runtime_seconds AS "maxRuntimeSeconds", max_monthly_cents AS "maxMonthlyCents",
              monthly_spend_cents AS "monthlySpendCents", estimated_run_cents AS "estimatedRunCents"
       FROM agents WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [agentId, COMPANY_ID]
    );
    const policy = result.rows[0];
    if (!policy) throw new Error("checkout할 직원을 찾을 수 없습니다.");
    return policy;
  }

  private async findWorkerPreflightBlocker(
    client: pg.PoolClient,
    issue: IssueRow,
    agent: AgentRow,
    policy: AgentPolicyRow,
    contract: StoredExecutionContract,
    criteria: readonly IssueCriterionContract[]
  ): Promise<CheckoutBlocker | undefined> {
    const contractBlocker = this.findExecutionContractPreflightBlocker(contract);
    if (contractBlocker) return contractBlocker;
    if (contract.contract.deliveryMode === "candidate_required" && !this.trustedCandidateReceiptProvider) {
      return {
        code: "candidate_receipt_provider_unavailable",
        message: "이 실행 계약은 sealed candidate receipt를 요구하지만 Worker에 신뢰된 candidate producer/provider가 연결되지 않았습니다.",
        nextAction: "candidate workspace만 쓰는 trusted producer/provider를 Worker에 연결하고, Issue/run/계약/workspace/scope binding을 검증한 sealed receipt를 제공한 뒤 todo로 재개하십시오."
      };
    }
    if (contract.contract.deliveryMode === "candidate_required" && this.trustedCandidateReceiptProvider?.preflight) {
      try {
        await this.trustedCandidateReceiptProvider.preflight();
      } catch (error: unknown) {
        return {
          code: "candidate_writer_unavailable",
          message: `candidate writer가 준비되지 않았습니다: ${redactText(error instanceof Error ? error.message : String(error))}`,
          nextAction: "승인된 writer manifest와 격리 runner의 candidate_writer capability를 확인한 뒤 Issue를 todo로 재개하십시오."
        };
      }
    }
    const unavailableTools = contract.contract.allowedTools.filter((tool) => !policy.allowedTools.includes(tool));
    if (unavailableTools.length > 0) return { code: "tool_policy_mismatch", message: `실행 계약이 요구한 도구(${unavailableTools.join(", ")})가 담당 Agent 정책에 없습니다.`, nextAction: "Agent 정책을 확장하거나 실행 계약의 allowedTools를 담당 Agent 권한의 부분집합으로 수정하십시오." };
    if (localCodexOauthExperimentalEnabled() && agent.runtimeType === "codex_cli" && contract.contract.deliveryMode !== "evidence_only") {
      return {
        code: "local_codex_oauth_evidence_only_required",
        message: "로컬 Codex OAuth 실험 모드는 source 변경과 candidate receipt를 만들지 않으므로 evidence_only 실행 계약만 수행할 수 있습니다.",
        nextAction: "조사·분석·검증 Issue로 execution contract의 deliveryMode를 evidence_only로 설정하거나, 코드 변경 업무는 승인된 candidate writer/provider 경로를 사용하십시오."
      };
    }
    const localOauthPolicyError = this.localCodexOauthPolicyError(agent, contract.contract.allowedTools);
    if (localOauthPolicyError) return localOauthPolicyError;
    if (agent.runtimeType === "codex_cli" && codexExecutionBridgeConfigured()) {
      try {
        await preflightCodexExecutionBridge();
      } catch (error: unknown) {
        const detail = redactText(error instanceof Error ? error.message : String(error));
        return {
          code: "local_codex_execution_bridge_unavailable",
          message: `호스트 Codex OAuth 실행 bridge가 준비되지 않았습니다: ${detail}`,
          nextAction: "host의 localhost-only Codex bridge를 기동하고 URL·token·workspace root 설정을 확인한 뒤 Issue를 todo로 재개하십시오."
        };
      }
    }
    const runnerBlocker = await this.runnerPreflightBlocker(agent, criteria, this.fallbackRuntime === undefined);
    if (runnerBlocker) return runnerBlocker;
    if (policy.monthlySpendCents + policy.estimatedRunCents > policy.maxMonthlyCents) return { code: "agent_monthly_budget_exhausted", message: "담당 Agent의 월 실행 예산이 다음 실행 예약 비용을 감당하지 못합니다.", nextAction: "Agent 월 예산 또는 예약 비용을 조정한 뒤 Issue를 todo로 재개하십시오." };
    const usage = await client.query<{ runCount: number; failureCount: number; reservedCents: number }>(
      `SELECT count(*)::int AS "runCount", count(*) FILTER (WHERE h.status = 'failed')::int AS "failureCount", COALESCE(sum(h.reserved_cents), 0)::int AS "reservedCents"
       FROM heartbeat_runs h
       JOIN agents a ON a.id = h.agent_id
       WHERE h.issue_id = $1 AND h.execution_contract_revision = $2 AND a.role <> 'Reviewer'`,
      [issue.id, contract.revision]
    );
    const totals = usage.rows[0] ?? { runCount: 0, failureCount: 0, reservedCents: 0 };
    const retryIterationLimit = Math.max(contract.contract.budget.maxIterations, 3);
    if (totals.runCount >= retryIterationLimit) return { code: "iteration_budget_exhausted", message: `현재 계약 revision의 checkout 횟수 ${totals.runCount}회가 최대 ${retryIterationLimit}회에 도달했습니다.`, nextAction: "기존 checkpoint를 검토해 접근을 변경하거나, 근거와 함께 새 실행 계약 revision의 반복 상한을 승인하십시오." };
    const retryFailureLimit = Math.max(contract.contract.budget.maxFailures, 3);
    if (totals.failureCount >= retryFailureLimit) return { code: "failure_budget_exhausted", message: `현재 계약 revision의 실패 run ${totals.failureCount}회가 최대 ${retryFailureLimit}회에 도달했습니다.`, nextAction: "실패 원인을 수정하고 rollback 또는 escalation 계획을 갱신한 뒤 새 계약 revision으로 재개하십시오." };
    if (totals.reservedCents + policy.estimatedRunCents > contract.contract.budget.maxCostCents) return { code: "issue_cost_budget_exhausted", message: `Issue 비용 상한 ${contract.contract.budget.maxCostCents} cent가 다음 예약 비용을 감당하지 못합니다.`, nextAction: "Issue 비용 예산을 근거와 함께 갱신하거나 더 낮은 비용의 Agent 정책을 선택하십시오." };
    return undefined;
  }

  private findExecutionContractPreflightBlocker(contract: StoredExecutionContract): CheckoutBlocker | undefined {
    if (contract.contract.riskClass === "high") return { code: "approval_required", message: "고위험 실행 계약은 Issue Approval 모델이 구현되기 전에는 자동 checkout할 수 없습니다.", nextAction: "승인자, 실행 범위, rollback 검증을 기록한 Issue Approval을 만든 뒤 재개하십시오." };
    if (contract.contract.allowedTools.includes("web") && contract.contract.budget.maxExternalActions === 0) return { code: "web_requires_external_action_budget", message: "web 도구는 네트워크 접근을 열 수 있으므로 maxExternalActions가 0인 계약에서는 실행할 수 없습니다.", nextAction: "web 도구를 제거하거나, 외부 action 승인·accounting이 구현된 뒤 명시적 외부 action 예산으로 새 계약 revision을 등록하십시오." };
    if (contract.contract.budget.maxExternalActions > 0) return { code: "external_action_budget_unsupported", message: "외부 action 계수와 승인 기록이 아직 구현되지 않아 maxExternalActions가 1 이상인 계약은 실행할 수 없습니다.", nextAction: "외부 action 수를 0으로 제한하거나 Issue Approval과 action accounting 구현 뒤 재개하십시오." };
    return undefined;
  }

  private async runnerPreflightBlocker(
    agent: Pick<AgentRow, "runtimeType">,
    criteria: readonly IssueCriterionContract[],
    requireCodexRunner: boolean
  ): Promise<CheckoutBlocker | undefined> {
    const operations = new Set<IsolatedRunnerOperation>();
    if (requireCodexRunner && agent.runtimeType === "codex_cli" && !localCodexOauthExperimentalEnabled() && !codexExecutionBridgeConfigured()) operations.add("codex");
    if (criteria.some((criterion) => criterion.verifierKey !== null && getVerifierDefinition(criterion.verifierKey) !== undefined)) operations.add("verification_batch");
    for (const operation of operations) {
      try {
        await this.runnerClient.preflight(operation);
      } catch (error: unknown) {
        const detail = redactText(error instanceof Error ? error.message : String(error));
        const operationLabel = operation === "codex" ? "Codex 실행" : operation === "verification_batch" ? "verification batch 실행" : operation === "command_verifier" ? "command verifier 실행" : "workspace file verifier 실행";
        return {
          code: "isolated_runner_unavailable",
          message: `${operationLabel}은 Worker 내부에서 직접 실행할 수 없고, 격리 runner가 준비되지 않았습니다: ${detail}`,
          nextAction: `${operation === "codex" ? "Codex" : operation === "verification_batch" ? "verification batch" : operation === "command_verifier" ? "command verifier" : "workspace file verifier"} capability를 허용한 trusted runner의 R2STUDIO_RUNNER_URL과 R2STUDIO_RUNNER_TOKEN을 설정한 뒤 Issue를 todo로 재개하십시오.`
        };
      }
    }
    return undefined;
  }

  private localCodexOauthPolicyError(agent: Pick<AgentRow, "runtimeType">, allowedTools: readonly string[]): CheckoutBlocker | undefined {
    if (!localCodexOauthExperimentalEnabled() || agent.runtimeType !== "codex_cli") return undefined;
    const detail = localCodexOauthReadOnlyPolicyError(allowedTools);
    if (!detail) return undefined;
    return {
      code: "local_codex_oauth_read_only_policy",
      message: detail,
      nextAction: "이 실험 경로의 Agent 정책과 evidence_only 실행 계약에서 allowedTools를 filesystem만 포함하도록 수정하거나, 쓰기 업무는 승인된 candidate writer/provider 경로를 사용하십시오."
    };
  }

  private async recordPreflightBlock(client: pg.PoolClient, agent: AgentRow, issue: IssueRow, contract: StoredExecutionContract | undefined, blocker: CheckoutBlocker): Promise<void> {
    const updated = await client.query<{ statusVersion: number }>(
      `UPDATE issues
       SET status = 'blocked', status_version = status_version + 1, closed_at = NULL,
           execution_lock_id = NULL, execution_lock_expires_at = NULL,
           review_source_verification_run_id = NULL
       WHERE id = $1 AND company_id = $2 AND status_version = $3
       RETURNING status_version AS "statusVersion"`,
      [issue.id, COMPANY_ID, issue.statusVersion]
    );
    const next = updated.rows[0];
    if (!next) throw new IssueLeaseLostError("Issue checkout blocker 기록이 다른 상태 변경과 충돌했습니다.");
    await client.query("INSERT INTO issue_checkpoints (issue_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action) VALUES ($1, $2, NULL, $3, '[]'::jsonb, '[]'::jsonb, $4, $5)", [issue.id, agent.id, redactText(`시스템 checkout preflight가 실행 계약 때문에 중단되었습니다: ${blocker.message}`), JSON.stringify([blocker.code]), redactText(blocker.nextAction)]);
    await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'system', $3, 'issue.checkout.blocked', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify(redactValue({ reasonCode: blocker.code, message: blocker.message, nextAction: blocker.nextAction, statusVersion: next.statusVersion, executionContractRevision: contract?.revision ?? issue.executionContractRevision, executionContractDigest: contract?.digest ?? null }))]);
    await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
    await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.issue.checkout_blocked', $3)", [COMPANY_ID, agent.id, JSON.stringify({ issueId: issue.id, reasonCode: blocker.code, executionContractRevision: contract?.revision ?? issue.executionContractRevision })]);
  }

  private async assertIssueLease(client: pg.PoolClient, claim: IssueExecutionClaim | ReviewExecutionClaim): Promise<void> {
    const current = await client.query<{ status: IssueStatus; statusVersion: number; executionContractRevision: number | null; executionLockId: string | null; executionLockExpiresAt: Date | null; heartbeatStatus: string | null; agentLockRunId: string | null; agentLockExpiresAt: Date | null }>(
      `SELECT issues.status::text AS status, issues.status_version AS "statusVersion", issues.execution_contract_revision AS "executionContractRevision",
              issues.execution_lock_id AS "executionLockId", issues.execution_lock_expires_at AS "executionLockExpiresAt",
              h.status AS "heartbeatStatus", lock.run_id AS "agentLockRunId", lock.expires_at AS "agentLockExpiresAt"
       FROM issues
       JOIN heartbeat_runs h ON h.id = issues.execution_lock_id
       JOIN agent_execution_locks lock ON lock.agent_id = $3
       WHERE issues.id = $1 AND issues.company_id = $2
       FOR UPDATE OF issues, h, lock`,
      [claim.issue.id, COMPANY_ID, claim.agentId]
    );
    const issue = current.rows[0];
    if (!issue || issue.status !== claim.issue.status || issue.statusVersion !== claim.issue.statusVersion || issue.executionContractRevision !== claim.contract.revision || issue.executionLockId !== claim.runId || issue.heartbeatStatus !== "started" || issue.agentLockRunId !== claim.runId || !issue.executionLockExpiresAt || !issue.agentLockExpiresAt || issue.executionLockExpiresAt.getTime() <= Date.now() || issue.agentLockExpiresAt.getTime() <= Date.now()) throw new IssueLeaseLostError("Issue checkout lease가 만료되었거나 상태·계약 revision·Agent lock이 변경되었습니다.");
  }

  /**
   * 실행 시간이 계약 상한보다 길어지는 순간에도, 살아 있는 같은 claim만 lock을 연장한다.
   * Issue·run·agent lock을 한 transaction에서 잠가 pause/cancel 또는 다른 worker claim과
   * 경쟁하면 연장 대신 false를 돌려 실행 결과가 저장되지 않게 한다.
   */
  private async renewIssueLease(agentId: string, claim: IssueExecutionClaim | ReviewExecutionClaim): Promise<boolean> {
    return withTransaction(this.pool, async (client) => {
      const current = await client.query<{
        heartbeatStatus: string;
        issueStatus: IssueStatus;
        statusVersion: number;
        executionContractRevision: number | null;
        executionLockId: string | null;
        executionLockExpiresAt: Date | null;
        agentLockRunId: string | null;
        agentLockExpiresAt: Date | null;
      }>(
        `SELECT h.status AS "heartbeatStatus", i.status::text AS "issueStatus", i.status_version AS "statusVersion",
                i.execution_contract_revision AS "executionContractRevision", i.execution_lock_id AS "executionLockId",
                i.execution_lock_expires_at AS "executionLockExpiresAt", lock.run_id AS "agentLockRunId",
                lock.expires_at AS "agentLockExpiresAt"
           FROM issues i
           JOIN heartbeat_runs h ON h.id = i.execution_lock_id
           JOIN agent_execution_locks lock ON lock.agent_id = $1
          WHERE i.id = $2 AND i.company_id = $3
          FOR UPDATE OF i, h, lock`,
        [agentId, claim.issue.id, COMPANY_ID]
      );
      const state = current.rows[0];
      if (!state
        || state.heartbeatStatus !== "started"
        || state.issueStatus !== claim.issue.status
        || state.statusVersion !== claim.issue.statusVersion
        || state.executionContractRevision !== claim.contract.revision
        || state.executionLockId !== claim.runId
        || state.agentLockRunId !== claim.runId
        || !state.executionLockExpiresAt
        || !state.agentLockExpiresAt
        || state.executionLockExpiresAt.getTime() <= Date.now()
        || state.agentLockExpiresAt.getTime() <= Date.now()
      ) return false;

      await client.query("UPDATE issues SET execution_lock_expires_at = now() + $1 * interval '1 second' WHERE id = $2 AND execution_lock_id = $3", [claim.leaseSeconds, claim.issue.id, claim.runId]);
      await client.query("UPDATE agent_execution_locks SET expires_at = now() + $1 * interval '1 second' WHERE agent_id = $2 AND run_id = $3", [claim.leaseSeconds, agentId, claim.runId]);
      return true;
    });
  }

  private shouldRenewIssueLease(issueExpiresAt: Date, agentExpiresAt: Date, leaseSeconds: number): boolean {
    const thresholdMs = Math.max(1_000, Math.floor(leaseSeconds * 1_000 / 3));
    const remainingMs = Math.min(issueExpiresAt.getTime(), agentExpiresAt.getTime()) - Date.now();
    return remainingMs <= thresholdMs;
  }

  private async releaseIssueLease(client: pg.PoolClient, issueId: string, runId: string): Promise<void> {
    await client.query("UPDATE issues SET execution_lock_id = NULL, execution_lock_expires_at = NULL WHERE id = $1 AND execution_lock_id = $2", [issueId, runId]);
  }

  private async failClaimedIssueRun(agentId: string, claim: IssueExecutionClaim | ReviewExecutionClaim, source: "worker" | "reviewer", error: unknown): Promise<void> {
    const failure = classifyWorkerFailure(source, error);
    const settled = await withTransaction(this.pool, async (client) => {
      const updated = await client.query<{ statusVersion: number }>(
        `UPDATE issues
         SET status = 'blocked', status_version = status_version + 1, closed_at = NULL,
             execution_lock_id = NULL, execution_lock_expires_at = NULL,
             review_source_verification_run_id = NULL
         WHERE id = $1 AND company_id = $2 AND status = $3::task_status AND status_version = $4
           AND execution_lock_id = $5 AND execution_lock_expires_at > now() AND execution_contract_revision = $6
         RETURNING status_version AS "statusVersion"`,
        [claim.issue.id, COMPANY_ID, claim.issue.status, claim.issue.statusVersion, claim.runId, claim.contract.revision]
      );
      const transition = updated.rows[0];
      if (!transition) return false;
      const blockerCode = `${source}_run_failed`;
      await client.query("INSERT INTO issue_checkpoints (issue_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action, error_class, error_fingerprint) VALUES ($1, $2, $3, $4, '[]'::jsonb, '[]'::jsonb, $5, $6, $7, $8)", [claim.issue.id, agentId, claim.runId, `${source} 실행이 실패해 자동 재시도를 중단했습니다: ${failure.message.slice(0, 2_000)}`, JSON.stringify([blockerCode]), "오류를 재현하고 계약·환경·rollback 계획을 갱신한 뒤 운영자가 todo로 재개하십시오.", failure.errorClass, failure.errorFingerprint]);
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'system', $3, 'issue.execution.failed', $4)", [COMPANY_ID, claim.issue.id, agentId, JSON.stringify(redactValue({ runId: claim.runId, source, error: failure.message.slice(0, 1_000), errorClass: failure.errorClass, errorFingerprint: failure.errorFingerprint, reasonCode: blockerCode, statusVersion: transition.statusVersion, executionContractRevision: claim.contract.revision, executionContractDigest: claim.contract.digest }))]);
      await client.query("UPDATE heartbeat_runs SET status = 'failed', error_message = $1, error_class = $2, error_fingerprint = $3, finished_at = now() WHERE id = $4", [failure.message, failure.errorClass, failure.errorFingerprint, claim.runId]);
      await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agentId]);
      await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.issue.failed', $3)", [COMPANY_ID, agentId, JSON.stringify(redactValue({ runId: claim.runId, issueId: claim.issue.id, source, error: failure.message.slice(0, 1_000), errorClass: failure.errorClass, errorFingerprint: failure.errorFingerprint }))]);
      return true;
    });
    if (!settled) await this.supersedeRun(agentId, claim.runId, "Issue checkout lease가 다른 실행으로 대체되어 결과를 저장하지 않았습니다.");
  }

  private async supersedeRun(agentId: string, runId: string, message: string): Promise<void> {
    const redactedMessage = redactText(message);
    await withTransaction(this.pool, async (client) => {
      await client.query("UPDATE heartbeat_runs SET status = 'superseded', error_message = $1, finished_at = now() WHERE id = $2 AND status = 'started'", [redactedMessage.slice(0, 5_000), runId]);
      await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agentId]);
      await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.superseded', $3)", [COMPANY_ID, agentId, JSON.stringify(redactValue({ runId, reason: redactedMessage.slice(0, 1_000) }))]);
    });
  }

  private async startTaskRun(agent: AgentRow, taskId: string): Promise<string | undefined> {
    const started = await this.pool.query<{ id: string }>("INSERT INTO heartbeat_runs (company_id, agent_id, task_id, status, prompt_profile_id, prompt_profile_version, prompt_profile_sha256) VALUES ($1, $2, $3, 'started', $4, $5, $6) RETURNING id", [COMPANY_ID, agent.id, taskId, agent.promptProfileId, agent.promptProfileVersion, agent.promptProfileSha256]);
    const runId = started.rows[0]?.id;
    if (!runId) throw new Error("heartbeat run을 생성하지 못했습니다.");
    const lock = await this.pool.query(
      `INSERT INTO agent_execution_locks (agent_id, run_id, expires_at) VALUES ($1, $2, now() + $3 * interval '1 second')
       ON CONFLICT (agent_id) DO UPDATE SET run_id = EXCLUDED.run_id, locked_at = now(), expires_at = EXCLUDED.expires_at
       WHERE agent_execution_locks.expires_at < now() RETURNING agent_id`,
      [agent.id, runId, agent.maxRuntimeSeconds + LEASE_GRACE_SECONDS]
    );
    if (lock.rowCount) return runId;
    await this.pool.query("DELETE FROM heartbeat_runs WHERE id = $1 AND status = 'started'", [runId]);
    return undefined;
  }

  private async acquireAgentLock(client: pg.PoolClient, agentId: string, runId: string, leaseSeconds: number): Promise<boolean> {
    const lock = await client.query(
      `INSERT INTO agent_execution_locks (agent_id, run_id, expires_at) VALUES ($1, $2, now() + $3 * interval '1 second')
       ON CONFLICT (agent_id) DO UPDATE SET run_id = EXCLUDED.run_id, locked_at = now(), expires_at = EXCLUDED.expires_at
       WHERE agent_execution_locks.expires_at < now() RETURNING agent_id`,
      [agentId, runId, leaseSeconds]
    );
    return Boolean(lock.rowCount);
  }

  private async failTaskRun(agentId: string, runId: string, taskId: string, error: unknown): Promise<void> {
    const failure = classifyWorkerFailure("task", error);
    await withTransaction(this.pool, async (client) => {
      await client.query("UPDATE agents SET status = 'error' WHERE id = $1", [agentId]);
      await client.query("UPDATE heartbeat_runs SET status = 'failed', error_message = $1, error_class = $2, error_fingerprint = $3, finished_at = now() WHERE id = $4", [failure.message, failure.errorClass, failure.errorFingerprint, runId]);
      await client.query("UPDATE tasks SET run_attempts = run_attempts + 1, last_error = $1 WHERE id = $2", [failure.message, taskId]);
      await client.query("INSERT INTO task_checkpoints (task_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action, error_class, error_fingerprint) VALUES ($1, $2, $3, $4, '[]'::jsonb, '[]'::jsonb, $5, $6, $7, $8)", [taskId, agentId, runId, `Task 실행이 실패해 자동 재시도를 중단했습니다: ${failure.message.slice(0, 2_000)}`, JSON.stringify(["task_run_failed"]), "오류를 재현하고 업무·환경·rollback 계획을 갱신한 뒤 운영자가 재개하십시오.", failure.errorClass, failure.errorFingerprint]);
      await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.failed', $3)", [COMPANY_ID, agentId, JSON.stringify(redactValue({ runId, error: failure.message.slice(0, 1_000), errorClass: failure.errorClass, errorFingerprint: failure.errorFingerprint }))]);
    });
  }

  private async loadRuntimeContext(agent: AgentRow, executionAgent: AgentRow, work: TaskRow, checkpointKind: "task" | "issue", checkpointId: string): Promise<{ runtime: LlmRuntime; prompt: string; wiki: WikiContext[]; skills: unknown[] }> {
    const [company, wiki, checkpoint, skills, subagentSpecs, collaborators, handoffs, project] = await Promise.all([
      this.pool.query<{ mission: string }>("SELECT mission FROM companies WHERE id = $1", [COMPANY_ID]),
      this.pool.query<WikiContext>("SELECT path, title, body_markdown AS \"bodyMarkdown\", scope, scope_ref AS \"scopeRef\", tags, authority, expires_at AS \"expiresAt\", updated_at AS \"updatedAt\" FROM wiki_pages WHERE company_id = $1 AND status = 'approved'", [COMPANY_ID]),
      this.pool.query<CheckpointContext>(checkpointKind === "issue" ? "SELECT summary, artifacts, verification, blockers, next_action AS \"nextAction\", created_at AS \"createdAt\" FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1" : "SELECT summary, artifacts, verification, blockers, next_action AS \"nextAction\", created_at AS \"createdAt\" FROM task_checkpoints WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1", [checkpointId]),
      this.pool.query<SkillContext>("SELECT s.slug, s.title, s.description, s.content_markdown AS \"contentMarkdown\", s.objective, s.acceptance_criteria AS \"acceptanceCriteria\", s.verification_plan AS \"verificationPlan\", s.origin_name AS \"originName\", s.origin_revision AS \"originRevision\" FROM skills s JOIN agent_skill_assignments asa ON asa.skill_id = s.id WHERE asa.agent_id = $1 AND asa.enabled = true AND s.status = 'approved' ORDER BY asa.required DESC, s.updated_at DESC", [agent.id]),
      this.pool.query<{ slug: string; title: string; instructionsMarkdown: string; invocationWhen: string; version: number }>("SELECT slug, title, instructions_markdown AS \"instructionsMarkdown\", invocation_when AS \"invocationWhen\", version FROM agent_subagent_specs WHERE company_id = $1 AND agent_id = $2 AND status = 'active' ORDER BY slug", [COMPANY_ID, agent.id]),
      this.pool.query<CollaboratorContext>("SELECT slug, name, role FROM agents WHERE company_id = $1 AND id <> $2 AND status = 'active' ORDER BY role, name LIMIT 20", [COMPANY_ID, agent.id]),
      this.pool.query<{ fromAgentName: string; issueIdentifier: string; issueTitle: string; kind: string; message: string; workProductTitles: string[] }>("SELECT source.name AS \"fromAgentName\", issue.identifier AS \"issueIdentifier\", issue.title AS \"issueTitle\", handoff.kind, handoff.message, COALESCE(array_agg(DISTINCT product.title) FILTER (WHERE product.id IS NOT NULL), '{}') AS \"workProductTitles\" FROM agent_collaboration_handoffs handoff JOIN agent_inbox_receipts receipt ON receipt.handoff_id = handoff.id AND receipt.company_id = handoff.company_id JOIN agents source ON source.id = handoff.from_agent_id JOIN issues issue ON issue.id = handoff.issue_id LEFT JOIN work_products product ON product.issue_id = issue.id WHERE handoff.company_id = $1 AND handoff.to_agent_id = $2 AND handoff.status IN ('pending', 'accepted') AND receipt.status IN ('queued', 'delivered', 'acknowledged') GROUP BY handoff.id, source.name, issue.identifier, issue.title ORDER BY handoff.created_at ASC LIMIT 12", [COMPANY_ID, agent.id]),
      this.pool.query<{ engineProfile: string }>("SELECT game_engine_profile AS \"engineProfile\" FROM projects WHERE company_id = $1 AND slug = $2", [COMPANY_ID, work.project_slug])
    ]);
    // 메시지를 prompt에 넣은 시점만 delivered로 기록한다. Runtime 성공이나 Issue 완료는
    // 별도 acted evidence가 있어야 하므로 여기서 receipt를 완료 처리하지 않는다.
    await this.pool.query("UPDATE agent_inbox_receipts SET status = 'delivered', status_version = status_version + 1, delivered_at = now() WHERE company_id = $1 AND recipient_agent_id = $2 AND status = 'queued'", [COMPANY_ID, agent.id]);
    const selectedWiki = selectWiki(wiki.rows, { departmentSlug: agent.department_slug, agentSlug: agent.slug, projectSlug: work.project_slug, taskText: [work.title, work.objective, work.next_action].join(" ") });
    const prompt = redactText(compilePrompt({ companyMission: company.rows[0]?.mission ?? "", agent: { name: agent.name, role: agent.role, roleTemplateName: agent.roleTemplateName, roleTemplateMarkdown: agent.roleTemplateMarkdown, agentOverlayMarkdown: agent.agentOverlayMarkdown, departmentPolicy: agent.department_policy, allowedActions: agent.allowed_actions, allowedTools: executionAgent.allowedTools }, task: { title: work.title, objective: work.objective, nextAction: work.next_action, status: work.status, engineProfile: project.rows[0]?.engineProfile ?? "해당 없음" }, checkpoint: checkpoint.rows[0], wiki: selectedWiki, skills: skills.rows, subagentSpecs: subagentSpecs.rows, collaborators: collaborators.rows, handoffs: handoffs.rows }));
    return { runtime: this.fallbackRuntime ?? selectRuntime(executionAgent, this.runnerClient), prompt, wiki: selectedWiki, skills: skills.rows };
  }

  private async persistIssueCollaborationRequests(
    client: pg.PoolClient,
    agent: AgentRow,
    issueId: string,
    requests: NonNullable<RuntimeResult["collaborationRequests"]>
  ): Promise<void> {
    for (const request of requests ?? []) {
      const recipient = await client.query<{ id: string }>(
        "SELECT id FROM agents WHERE company_id = $1 AND slug = $2 AND status = 'active' AND id <> $3",
        [COMPANY_ID, request.toAgentSlug, agent.id]
      );
      const recipientId = recipient.rows[0]?.id;
      if (!recipientId) continue;
      const created = await client.query<{ id: string }>(
        `INSERT INTO agent_collaboration_handoffs (company_id, issue_id, from_agent_id, to_agent_id, kind, message)
         SELECT $1, $2, $3, $4, $5, $6
          WHERE NOT EXISTS (
            SELECT 1 FROM agent_collaboration_handoffs
             WHERE company_id = $1 AND issue_id = $2 AND from_agent_id = $3 AND to_agent_id = $4
               AND kind = $5 AND message = $6 AND status IN ('pending', 'accepted')
          )
         RETURNING id`,
        [COMPANY_ID, issueId, agent.id, recipientId, request.kind, request.message]
      );
      if (created.rows[0]) {
        await client.query("INSERT INTO agent_inbox_receipts (company_id, handoff_id, recipient_agent_id) VALUES ($1, $2, $3)", [COMPANY_ID, created.rows[0].id, recipientId]);
        await client.query(
          "INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'agent.collaboration.requested', $4)",
          [COMPANY_ID, issueId, agent.id, JSON.stringify({ handoffId: created.rows[0].id, toAgentSlug: request.toAgentSlug, kind: request.kind })]
        );
      }
    }
  }

  /** 대표의 구조화된 백로그만 DB Issue로 승격한다. 자유 서술 checkpoint는 실행 권한이 없다. */
  private async persistExecutiveIssueProposals(
    client: pg.PoolClient,
    agent: AgentRow,
    sourceIssue: Pick<IssueRow, "id" | "projectId" | "goalId">,
    proposals: RuntimeResult["issueProposals"]
  ): Promise<void> {
    if (agent.heartbeatMode !== "executive" || !proposals?.length) return;
    for (const proposal of proposals) {
      const assignee = await client.query<{ id: string }>("SELECT id FROM agents WHERE company_id = $1 AND slug = $2 AND status = 'active'", [COMPANY_ID, proposal.assigneeSlug]);
      const assigneeId = assignee.rows[0]?.id;
      if (!assigneeId) continue;
      const marker = `[EXECUTIVE_BACKLOG:${sourceIssue.id}:${proposal.localId}]`;
      const exists = await client.query("SELECT 1 FROM issues WHERE company_id = $1 AND description LIKE $2", [COMPANY_ID, `%${marker}%`]);
      if (exists.rowCount) continue;
      const sequence = await client.query<{ next: string }>("SELECT nextval('issue_identifier_sequence')::text AS next");
      const next = sequence.rows[0]?.next;
      if (!next) throw new Error("대표 backlog Issue 식별자를 생성하지 못했습니다.");
      const criteria = criteriaFromInput(proposal.acceptanceCriteria.map((description, index) => ({ id: `ac-${String(index + 1).padStart(3, "0")}`, description, verifierKey: "workspace.file.v1" as const, verifierConfig: { artifactPath: `${proposal.localId}-evidence.md` } })));
      const created = await client.query<{ id: string; criteriaRevision: number; executionContractRevision: number }>(
        `INSERT INTO issues (company_id, project_id, goal_id, parent_issue_id, assignee_agent_id, identifier, title, description, acceptance_criteria, priority, execution_contract_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1)
         RETURNING id, criteria_revision AS "criteriaRevision", execution_contract_revision AS "executionContractRevision"`,
        [COMPANY_ID, sourceIssue.projectId, sourceIssue.goalId, sourceIssue.id, assigneeId, `R2-${next}`, `[${proposal.localId}] ${proposal.title}`, `${marker}\n선행 업무: ${proposal.dependsOn.join(", ") || "없음"}\n\n${proposal.description}`, JSON.stringify(criteria.map((criterion) => criterion.description)), proposal.priority]
      );
      const issue = created.rows[0];
      if (!issue) throw new Error("대표 backlog Issue를 읽지 못했습니다.");
      await insertIssueCriteria(client, issue.id, issue.criteriaRevision, criteria);
      await insertIssueExecutionContract(client, { issueId: issue.id, revision: issue.executionContractRevision, contract: {
        scope: { includePaths: ["."], excludePaths: [], summary: `대표가 ${proposal.localId}로 등록한 저위험 내부 업무다.` }, allowedTools: ["filesystem"], riskClass: "low", deliveryMode: "evidence_only", collaborationPlan: [],
        budget: { maxIterations: 3, maxRuntimeSeconds: 600, maxCostCents: 150, maxFailures: 3, maxExternalActions: 0 }, stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
        rollbackPlan: { strategy: "not_applicable", instructions: "보고서·기획 산출물만 작성한다. 구현·배포·외부 행동은 별도 승인된 Issue로 분리한다." }, escalationOwner: "회사 대표 및 사용자"
      } });
      await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'executive.backlog.issue_created', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ sourceIssueId: sourceIssue.id, localId: proposal.localId, dependsOn: proposal.dependsOn })]);
    }
  }

  private async projectIdForSlug(client: pg.PoolClient, projectSlug: string): Promise<string | null> {
    const project = await client.query<{ id: string }>("SELECT id FROM projects WHERE company_id = $1 AND slug = $2", [COMPANY_ID, projectSlug]);
    return project.rows[0]?.id ?? null;
  }

  private async persistLearningCandidates(client: pg.PoolClient, input: {
    agentId: string;
    issueId: string;
    projectId: string | null;
    heartbeatRunId: string;
    verificationRunId: string;
    executionContractRevision: number;
    executionContractDigest: string;
    candidates: RuntimeResult["learningCandidates"];
  }): Promise<void> {
    for (const candidate of input.candidates ?? []) {
      // issue scope는 단일 실행의 사실만 다루므로 재사용 가능한 memory 이외의 실행 규칙은 금지한다.
      if (candidate.scope === "issue" && candidate.targetKind !== "memory") continue;
      if (candidate.scope === "project" && !input.projectId) continue;
      const result = await client.query<{ id: string }>(
        `INSERT INTO learning_proposals (company_id, issue_id, source_agent_id, heartbeat_run_id, verification_run_id, execution_contract_revision, execution_contract_sha256, target_kind, scope, title, rationale, expected_outcome, payload)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13
          WHERE NOT EXISTS (
            SELECT 1 FROM learning_proposals
             WHERE company_id = $1 AND verification_run_id = $5 AND target_kind = $8 AND title = $10
          )
         RETURNING id`,
        [COMPANY_ID, input.issueId, input.agentId, input.heartbeatRunId, input.verificationRunId, input.executionContractRevision, input.executionContractDigest, candidate.targetKind, candidate.scope, redactText(candidate.title), redactText(candidate.rationale), redactText(candidate.expectedOutcome), JSON.stringify(redactValue(candidate.payload))]
      );
      const proposal = result.rows[0];
      if (!proposal) continue;
      await client.query(
        "INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'learning.proposed', $4)",
        [COMPANY_ID, input.issueId, input.agentId, JSON.stringify({ learningProposalId: proposal.id, targetKind: candidate.targetKind, verificationRunId: input.verificationRunId, executionContractRevision: input.executionContractRevision, executionContractDigest: input.executionContractDigest })]
      );
    }
  }

  private async persistMemoryCandidates(client: pg.PoolClient, agentId: string, taskId: string | null, projectId: string | null, projectSlug: string, candidates: readonly { title: string; claim: string; evidence: string; reuseWhen: string; confidence: number; visibility: "personal" | "shared" }[] | undefined): Promise<void> {
    for (const memory of candidates ?? []) {
      if (memory.confidence < 0.8) continue;
      const title = redactText(memory.title); const claim = redactText(memory.claim); const evidence = redactText(memory.evidence); const reuseWhen = redactText(memory.reuseWhen);
      const requiresApproval = memoryRequiresApproval(projectId, `${title}\n${claim}\n${evidence}\n${reuseWhen}`);
      if (requiresApproval) {
        await client.query("INSERT INTO memory_proposals (company_id, source_agent_id, task_id, project_id, title, claim, evidence, reuse_when, confidence, visibility) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'shared')", [COMPANY_ID, agentId, taskId, projectId, title, claim, evidence, reuseWhen, memory.confidence]);
        continue;
      }
      const path = `projects/${projectSlug}/knowledge/${knowledgePathSegment(title)}-${randomUUID().slice(0, 8)}`;
      await client.query(
        "INSERT INTO wiki_pages (company_id, path, title, body_markdown, category, scope, scope_ref, tags, authority, source, source_agent_id, source_project_id) VALUES ($1, $2, $3, $4, 'knowledge', 'project', $5, $6, 'learned', 'agent_autonomous', $7, $8)",
        [COMPANY_ID, path, title, `## 주장\n\n${claim}\n\n## 근거\n\n${evidence}\n\n## 재사용 조건\n\n${reuseWhen}`, projectSlug, JSON.stringify(knowledgeTags(title, claim, evidence, reuseWhen)), agentId, projectId]
      );
    }
  }

  private issueWork(issue: IssueRow, criteria: readonly IssueCriterionContract[], contract: ExecutionContract): TaskRow {
    const acceptanceCriteria = criteria.map((criterion) => criterion.legacy ? `- [${criterion.id}] ${criterion.description} (legacy: verifier 미구성)` : `- [${criterion.id}] ${criterion.description}\n  verifierKey: ${criterion.verifierKey}\n  verifierConfig: ${JSON.stringify(criterion.verifierConfig)}`).join("\n") || "- 구성된 수락 조건이 없습니다.";
    const executionContract = [
      `scope include: ${contract.scope.includePaths.join(", ")}`,
      `scope exclude: ${contract.scope.excludePaths.join(", ") || "없음"}`,
      `scope summary: ${contract.scope.summary}`,
      `allowed tools: ${contract.allowedTools.join(", ")}`,
      `delivery mode: ${contract.deliveryMode}`,
      `required collaboration: ${contract.collaborationPlan.length ? contract.collaborationPlan.map((plan) => `${plan.toAgentSlug}/${plan.kind}`).join(", ") : "none"}`,
      `risk class: ${contract.riskClass}`,
      `budget: iterations=${contract.budget.maxIterations}, runtimeSeconds=${contract.budget.maxRuntimeSeconds}, costCents=${contract.budget.maxCostCents}, failures=${contract.budget.maxFailures}, externalActions=${contract.budget.maxExternalActions}`,
      `stop conditions: ${JSON.stringify(contract.stopConditions)}`,
      `rollback: ${contract.rollbackPlan.strategy} — ${contract.rollbackPlan.instructions}`,
      `escalation owner: ${contract.escalationOwner}`
    ].join("\n");
    return { id: issue.id, title: issue.title, objective: `${issue.description}\n\n실행 계약(변경 불가):\n${executionContract}\n\n수락 조건:\n${acceptanceCriteria}`, next_action: "실행 계약 범위 안에서 수락 조건을 만족하는 다음 검증 가능한 행동을 수행한다. 범위·민감정보·승인·verifier 충돌이 발생하면 즉시 checkpoint blocker와 escalation을 기록한다.", status: issue.status, priority: issue.priority, project_slug: issue.project_slug, requires_review: true, requires_approval: false };
  }

  private issueWorkspaceAgent(issue: IssueRow, fallbackAgent: AgentRow): AgentRow {
    const slug = issue.assigneeSlug ?? fallbackAgent.slug;
    const projectWorkspaceConfigured = issue.projectWorkspacePath !== null || issue.projectWorkspaceRootKey !== null || issue.projectWorkspaceRelativePath !== null;
    if (projectWorkspaceConfigured) {
      return {
        ...fallbackAgent,
        slug,
        workspacePath: issue.projectWorkspacePath,
        workspaceRootKey: issue.projectWorkspaceRootKey,
        workspaceRelativePath: issue.projectWorkspaceRelativePath
      };
    }
    return {
      ...fallbackAgent,
      slug,
      workspacePath: issue.assigneeWorkspacePath ?? fallbackAgent.workspacePath,
      workspaceRootKey: issue.assigneeWorkspaceRootKey ?? fallbackAgent.workspaceRootKey ?? null,
      workspaceRelativePath: issue.assigneeWorkspaceRelativePath ?? fallbackAgent.workspaceRelativePath ?? null
    };
  }

  /**
   * Worker는 logical reference 형식만 확인하고 raw filesystem을 resolve하지 않는다.
   * 실제 root 존재·realpath containment는 trusted runner가 stage에서 판정한다.
   */
  private logicalExecutionAgent(agent: AgentRow): AgentRow {
    const workspace = this.logicalWorkspaceReference(agent);
    return { ...agent, workspacePath: null, workspaceRootKey: workspace.rootKey, workspaceRelativePath: workspace.relativePath };
  }

  private logicalWorkspaceReference(agent: Pick<RuntimeAgent, "slug" | "workspacePath" | "workspaceRootKey" | "workspaceRelativePath">): { rootKey: string; relativePath: string } {
    return validateWorkspaceReference(workspaceReferenceForAgent(agent));
  }

  /**
   * Runtime이 주장한 값이 아니라 Worker가 방금 claim한 Issue/run/계약으로만 receipt를
   * 조회하고, sealed pin의 모든 Worker-visible binding을 다시 확인한다. provider가
   * 없거나 receipt를 제공하지 않을 때 current-stage fallback은 evidence_only 계약에만 허용한다.
   */
  private async resolveTrustedCandidateReceipt(input: {
    issue: IssueRow;
    runId: string;
    contract: StoredExecutionContract;
    workspace: RunnerWorkspaceReference;
  }): Promise<RunnerCandidateReceipt | null> {
    const provider = this.trustedCandidateReceiptProvider;
    if (!provider) return null;
    const request: TrustedCandidateReceiptRequest = {
      issueId: input.issue.id,
      heartbeatRunId: input.runId,
      executionContractRevision: input.contract.revision,
      executionContractDigest: input.contract.digest,
      scope: {
        includePaths: [...input.contract.contract.scope.includePaths],
        excludePaths: [...input.contract.contract.scope.excludePaths]
      },
      workspace: { ...input.workspace },
      instruction: this.candidateWriterInstruction(input.issue, input.contract)
    };
    const rawReceipt = await provider.resolveBuilderCandidateReceipt(request);
    if (rawReceipt === null) return null;
    const receipt = runnerCandidateReceiptSchema.parse(rawReceipt);
    const pin = receipt.pin;
    if (
      pin.binding.issueId !== request.issueId
      || pin.binding.heartbeatRunId !== request.heartbeatRunId
      || pin.binding.executionContractRevision !== request.executionContractRevision
      || pin.binding.executionContractDigest !== request.executionContractDigest
    ) {
      throw new Error("trusted candidate receipt의 Issue·heartbeat·execution contract binding이 현재 Builder claim과 일치하지 않습니다.");
    }
    if (
      !sameRunnerWorkspaceReference(pin.workspace, request.workspace)
      || !sameRunnerWorkspaceReference(pin.inputGeneration.workspace, request.workspace)
    ) {
      throw new Error("trusted candidate receipt의 logical workspace 또는 parent generation workspace가 현재 Builder claim과 일치하지 않습니다.");
    }
    const expectedScopeSha256 = candidateWorkspaceScopeSha256(request.scope);
    if (pin.scopeSha256 !== expectedScopeSha256) {
      throw new Error("trusted candidate receipt의 canonical scope hash가 현재 execution contract와 일치하지 않습니다.");
    }
    return receipt;
  }

  private candidateWriterInstruction(issue: IssueRow, contract: StoredExecutionContract): string {
    return [
      `Issue: ${issue.title}`,
      `목표: ${issue.description}`,
      `수정 허용 범위: ${contract.contract.scope.includePaths.join(", ")}`,
      `제외 범위: ${contract.contract.scope.excludePaths.join(", ") || "없음"}`,
      "현재 candidate workspace 안에서만 최소 변경을 수행하고, source apply·Git push·배포·외부 발송은 하지 마십시오."
    ].join("\n");
  }

  private workspacePolicyBlocker(error: unknown): CheckoutBlocker {
    const detail = redactText(error instanceof Error ? error.message : String(error));
    const reason = error instanceof WorkspacePolicyError ? error.code : "UNEXPECTED";
    return {
      code: "workspace_policy_violation",
      message: `실행 workspace가 정책 검증을 통과하지 못했습니다 (${reason}): ${detail}`,
      nextAction: "논리 workspace rootKey와 relativePath를 허용 root 아래의 실제 디렉터리로 수정하고, legacy raw workspace_path를 제거한 뒤 todo로 재개하십시오."
    };
  }

  private async blockTaskForWorkspacePolicy(agent: AgentRow, task: TaskRow, error: unknown): Promise<void> {
    const blocker = this.workspacePolicyBlocker(error);
    await this.blockTaskForPreflight(agent, task, blocker, "heartbeat.task.workspace_blocked");
  }

  private async blockTaskForPreflight(agent: AgentRow, task: TaskRow, blocker: CheckoutBlocker, eventType: string): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await client.query("UPDATE tasks SET status = 'blocked', next_action = $1, last_error = $2 WHERE id = $3 AND company_id = $4", [blocker.nextAction, blocker.message.slice(0, 5_000), task.id, COMPANY_ID]);
      await client.query("INSERT INTO task_checkpoints (task_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action) VALUES ($1, $2, NULL, $3, '[]'::jsonb, '[]'::jsonb, $4, $5)", [task.id, agent.id, `시스템 preflight가 Legacy Task 실행을 중단했습니다: ${blocker.message}`, JSON.stringify([blocker.code]), blocker.nextAction]);
      await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
      await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, $3, $4)", [COMPANY_ID, agent.id, eventType, JSON.stringify(redactValue({ taskId: task.id, reasonCode: blocker.code, message: blocker.message }))]);
    });
  }

  private issueLeaseSeconds(runtimeSeconds: number, criterionCount: number): number {
    return Math.max(runtimeSeconds, 0) + Math.max(criterionCount, 1) * VERIFIER_MAX_SECONDS + LEASE_GRACE_SECONDS;
  }

  private async nextTask(agentId: string): Promise<TaskRow | undefined> {
    const result = await this.pool.query<TaskRow>("SELECT id, title, objective, next_action, status, priority, project_slug, requires_review, requires_approval FROM tasks WHERE company_id = $1 AND owner_agent_id = $2 AND status IN ('todo', 'in_progress', 'blocked') ORDER BY priority ASC, updated_at ASC LIMIT 1", [COMPANY_ID, agentId]);
    return result.rows[0];
  }
}

function redactRuntimeResult(result: RuntimeResult): RuntimeResult {
  return runtimeResultSchema.parse(redactValue(result));
}
