import type pg from "pg";
import { COMPANY_ID, withTransaction } from "../server/db.js";
import { loadIssueCriteria, persistVerificationBatch } from "../server/issue-verification.js";
import { transitionIssue, type IssueStatus } from "../server/issue-state.js";
import { compilePrompt, selectWiki, type CheckpointContext, type WikiContext } from "./prompt.js";
import { resolveWorkspacePath, selectRuntime, type LlmRuntime, type RuntimeAgent } from "./runtime.js";
import { VERIFIER_REGISTRY_DIGEST, evaluateVerificationBatch, isCompletePassingBatch, type IssueCriterionContract } from "./verifiers.js";

interface AgentRow extends RuntimeAgent { system_prompt: string; allowed_actions: string[]; department_policy: string | null; department_slug: string | null; }
interface TaskRow { id: string; title: string; objective: string; next_action: string; status: string; priority: number; project_slug: string; requires_review: boolean; requires_approval: boolean; }
interface IssueRow { id: string; title: string; description: string; status: IssueStatus; statusVersion: number; criteriaRevision: number; priority: number; project_slug: string; project_workspace_path: string | null; assigneeSlug: string | null; assigneeWorkspacePath: string | null; }

export class CompanyWorker {
  public constructor(private readonly pool: pg.Pool, private readonly fallbackRuntime?: LlmRuntime) {}

  public async tick(): Promise<number> {
    const due = await this.pool.query<AgentRow>(
      `SELECT a.id, a.slug, a.name, a.role, a.system_prompt, a.allowed_actions, a.runtime_type AS "runtimeType", a.model, a.workspace_path AS "workspacePath", a.codex_home_path AS "codexHomePath", a.max_runtime_seconds AS "maxRuntimeSeconds", a.max_monthly_cents AS "maxMonthlyCents", a.monthly_spend_cents AS "monthlySpendCents", a.estimated_run_cents AS "estimatedRunCents", a.allowed_tools AS "allowedTools", d.policy_markdown AS department_policy, d.slug AS department_slug
       FROM agents a LEFT JOIN departments d ON d.id = a.department_id WHERE a.company_id = $1 AND a.status = 'active'
       AND (last_heartbeat_at IS NULL OR last_heartbeat_at + wake_interval_seconds * interval '1 second' <= now())
       ORDER BY last_heartbeat_at NULLS FIRST`, [COMPANY_ID]
    );
    for (const agent of due.rows) await this.heartbeat(agent);
    return due.rowCount ?? 0;
  }

  private async heartbeat(agent: AgentRow): Promise<void> {
    const reviewIssue = agent.role === "Reviewer" ? await this.nextReviewIssue() : undefined;
    if (reviewIssue) {
      await this.verifyIssueForReview(agent, reviewIssue);
      return;
    }
    const issue = await this.nextIssue(agent.id);
    const criteria = issue ? await loadIssueCriteria(this.pool, issue.id, issue.criteriaRevision) : [];
    const task = issue ? undefined : await this.nextTask(agent.id);
    const work: TaskRow | undefined = issue ? this.issueWork(issue, criteria) : task;
    if (!work) {
      // 빈 heartbeat에는 LLM 비용을 쓰지 않고 audit만 남겨 다음 wake가 원인을 구분할 수 있게 한다.
      await withTransaction(this.pool, async (client) => {
        await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.idle', $3)", [COMPANY_ID, agent.id, JSON.stringify({ reason: "할당된 실행 가능 업무 없음" })]);
      });
      return;
    }
    const runId = await this.startRun(agent, task?.id ?? null, issue?.id ?? null);
    if (!runId) return;
    try {
      const budget = await this.pool.query(
        "UPDATE agents SET monthly_spend_cents = monthly_spend_cents + estimated_run_cents WHERE id = $1 AND monthly_spend_cents + estimated_run_cents <= max_monthly_cents RETURNING estimated_run_cents AS \"reservedCents\"",
        [agent.id]
      );
      if (!budget.rowCount) throw new Error("월 실행 예산이 소진되었습니다. 정책을 조정한 뒤 재개해야 합니다.");
      await this.pool.query("UPDATE heartbeat_runs SET reserved_cents = $1 WHERE id = $2", [budget.rows[0]?.reservedCents ?? 0, runId]);
      const company = await this.pool.query<{ mission: string }>("SELECT mission FROM companies WHERE id = $1", [COMPANY_ID]);
      const wiki = await this.pool.query<WikiContext>("SELECT path, title, body_markdown AS \"bodyMarkdown\", scope, scope_ref AS \"scopeRef\", tags, authority, expires_at AS \"expiresAt\", updated_at AS \"updatedAt\" FROM wiki_pages WHERE company_id = $1 AND status = 'approved'", [COMPANY_ID]);
      const selectedWiki = selectWiki(wiki.rows, { departmentSlug: agent.department_slug, agentSlug: agent.slug, projectSlug: work.project_slug, taskText: [work.title, work.objective, work.next_action].join(" ") });
      const checkpoint = issue ? await this.pool.query<CheckpointContext>("SELECT summary, artifacts, verification, blockers, next_action AS \"nextAction\", created_at AS \"createdAt\" FROM issue_checkpoints WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [issue.id]) : await this.pool.query<CheckpointContext>("SELECT summary, artifacts, verification, blockers, next_action AS \"nextAction\", created_at AS \"createdAt\" FROM task_checkpoints WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1", [task?.id]);
      const executionAgent: AgentRow = { ...agent, workspacePath: issue ? this.issueWorkspacePath(issue, agent) : resolveWorkspacePath(agent) };
      const runtime = this.fallbackRuntime ?? selectRuntime(executionAgent);
      const skills = await this.pool.query("SELECT s.slug, s.title, s.description, s.content_markdown AS \"contentMarkdown\" FROM skills s JOIN agent_skill_assignments asa ON asa.skill_id = s.id WHERE asa.agent_id = $1 AND asa.enabled = true AND s.status = 'approved' ORDER BY asa.required DESC, s.updated_at DESC", [agent.id]);
      const prompt = compilePrompt({ companyMission: company.rows[0]?.mission ?? "", agent: { name: agent.name, role: agent.role, systemPrompt: agent.system_prompt, departmentPolicy: agent.department_policy, allowedActions: agent.allowed_actions, allowedTools: agent.allowedTools }, task: { title: work.title, objective: work.objective, nextAction: work.next_action, status: work.status }, checkpoint: checkpoint.rows[0], wiki: selectedWiki, skills: skills.rows });
      const result = await runtime.run({ prompt, agent: executionAgent, task: work, wiki: selectedWiki, skills: skills.rows });
      const requestedStatus = issue ? result.taskPatch?.status : undefined;
      const completionRequested = requestedStatus === "done" || requestedStatus === "in_review";
      const canEvaluate = Boolean(issue && completionRequested && result.checkpoint && result.checkpoint.blockers.length === 0);
      const verificationBatch = canEvaluate && issue ? await evaluateVerificationBatch({ criteria, workspacePath: executionAgent.workspacePath }) : undefined;
      const evidenceComplete = Boolean(verificationBatch && isCompletePassingBatch(criteria, verificationBatch, verificationBatch.results));
      await withTransaction(this.pool, async (client) => {
        const verificationRunId = issue && verificationBatch ? await persistVerificationBatch(client, { companyId: COMPANY_ID, issueId: issue.id, criteriaRevision: issue.criteriaRevision, issueStatusVersion: issue.statusVersion, source: "worker", heartbeatRunId: runId, actorAgentId: agent.id, batch: verificationBatch }) : null;
        if (issue && result.taskPatch) {
          const approvalRequested = requestedStatus === "needs_approval";
          let targetStatus: IssueStatus | undefined = requestedStatus;
          let nextAction = result.taskPatch.nextAction;
          if (completionRequested) {
            targetStatus = evidenceComplete ? "in_review" : "blocked";
            if (!evidenceComplete) nextAction = "완료 후보에는 blocker 없는 checkpoint와 현재 criterion revision의 등록 verifier PASS 결과가 모두 필요합니다.";
          } else if (approvalRequested) {
            targetStatus = "blocked";
            nextAction = "Issue 승인 흐름이 아직 구현되지 않았습니다. 필요한 승인 대상과 해제 조건을 기록한 뒤 재개하십시오.";
          }
          let persistedStatus = issue.status;
          if (targetStatus && targetStatus !== issue.status) {
            persistedStatus = (await transitionIssue(client, { issueId: issue.id, companyId: COMPANY_ID, actor: "worker", expectedStatusVersion: issue.statusVersion, targetStatus })).status;
          }
          await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'issue.heartbeat.updated', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ runId, requestedStatus, status: persistedStatus, evidenceComplete, criteriaRevision: issue.criteriaRevision, verificationRunId, verificationOutcome: verificationBatch?.outcome ?? null, nextAction })]);
        }
        if (task && result.taskPatch) {
          const requested = result.taskPatch.status;
          const nextStatus = requested === "done" && task.requires_review ? "in_review" : requested === "done" && task.requires_approval ? "needs_approval" : requested;
          await client.query("UPDATE tasks SET status = COALESCE($1, status), next_action = COALESCE($2, next_action) WHERE id = $3", [nextStatus ?? null, result.taskPatch.nextAction ?? null, task.id]);
          if (nextStatus === "needs_approval" || (nextStatus === "in_review" && task.requires_approval)) {
            await client.query("INSERT INTO approvals (company_id, task_id, requested_by_agent_id, kind, payload) VALUES ($1, $2, $3, 'task_completion', $4)", [COMPANY_ID, task.id, agent.id, JSON.stringify({ requestedStatus: requested, summary: result.summary })]);
          }
        }
        if (task && result.checkpoint) {
          await client.query("INSERT INTO task_checkpoints (task_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [task.id, agent.id, runId, result.summary, JSON.stringify(result.checkpoint.artifacts), JSON.stringify(result.checkpoint.verification), JSON.stringify(result.checkpoint.blockers), result.checkpoint.nextAction]);
        }
        if (issue && result.checkpoint) {
          await client.query("INSERT INTO issue_checkpoints (issue_id, agent_id, run_id, summary, artifacts, verification, blockers, next_action) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [issue.id, agent.id, runId, result.summary, JSON.stringify(result.checkpoint.artifacts), JSON.stringify(result.checkpoint.verification), JSON.stringify(result.checkpoint.blockers), result.checkpoint.nextAction]);
          for (const reference of result.checkpoint.artifacts) {
            const kind = reference.startsWith("http://") || reference.startsWith("https://") ? "url" : reference.endsWith(".md") ? "document" : "file";
            await client.query(
              `INSERT INTO work_products (company_id, issue_id, produced_by_agent_id, kind, title, reference, verification)
               SELECT $1, $2, $3, $4, $5, $6, $7
               WHERE NOT EXISTS (SELECT 1 FROM work_products WHERE issue_id = $2 AND reference = $6)`,
              [COMPANY_ID, issue.id, agent.id, kind, reference.split("/").filter(Boolean).at(-1) ?? reference, reference, result.checkpoint.verification.length ? `Runtime annotation only: ${result.checkpoint.verification.join("\n")}` : null]
            );
          }
        }
        for (const memory of result.memoryCandidates ?? []) {
          if (memory.confidence < 0.8) continue;
          await client.query(
            `INSERT INTO memory_proposals (company_id, source_agent_id, task_id, title, claim, evidence, reuse_when, confidence)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [COMPANY_ID, agent.id, task?.id ?? null, memory.title, memory.claim, memory.evidence, memory.reuseWhen, memory.confidence]
          );
        }
        await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
        await client.query("UPDATE heartbeat_runs SET status = 'succeeded', summary = $1, finished_at = now() WHERE id = $2", [result.summary, runId]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'heartbeat.succeeded', $3)", [COMPANY_ID, agent.id, JSON.stringify({ runId, taskId: task?.id, issueId: issue?.id })]);
      });
    } catch (error: unknown) {
      await this.failRun(agent.id, runId, task?.id, error);
    } finally {
      await this.pool.query("DELETE FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2", [agent.id, runId]);
    }
  }

  private async verifyIssueForReview(agent: AgentRow, issue: IssueRow): Promise<void> {
    const runId = await this.startRun(agent, null, issue.id);
    if (!runId) return;
    try {
      const criteria = await loadIssueCriteria(this.pool, issue.id, issue.criteriaRevision);
      const executionAgent: AgentRow = { ...agent, workspacePath: this.issueWorkspacePath(issue, agent) };
      const batch = await evaluateVerificationBatch({ criteria, workspacePath: executionAgent.workspacePath });
      const evidenceComplete = isCompletePassingBatch(criteria, batch, batch.results);
      await withTransaction(this.pool, async (client) => {
        const verificationRunId = await persistVerificationBatch(client, { companyId: COMPANY_ID, issueId: issue.id, criteriaRevision: issue.criteriaRevision, issueStatusVersion: issue.statusVersion, source: "reviewer", heartbeatRunId: runId, actorAgentId: agent.id, batch });
        let persistedStatus = issue.status;
        if (!evidenceComplete) persistedStatus = (await transitionIssue(client, { issueId: issue.id, companyId: COMPANY_ID, actor: "reviewer", expectedStatusVersion: issue.statusVersion, targetStatus: "blocked" })).status;
        await client.query("INSERT INTO activity_events (company_id, issue_id, actor_type, actor_id, event_type, payload) VALUES ($1, $2, 'agent', $3, 'issue.review.verification.completed', $4)", [COMPANY_ID, issue.id, agent.id, JSON.stringify({ runId, verificationRunId, criteriaRevision: issue.criteriaRevision, verificationOutcome: batch.outcome, evidenceComplete, status: persistedStatus })]);
        await client.query("UPDATE agents SET last_heartbeat_at = now(), status = 'active' WHERE id = $1", [agent.id]);
        await client.query("UPDATE heartbeat_runs SET status = 'succeeded', summary = $1, finished_at = now() WHERE id = $2", [evidenceComplete ? "Reviewer verifier batch가 모든 criterion을 통과했습니다. 신뢰된 내부 운영자의 최종 결정을 기다립니다." : "Reviewer verifier batch가 실패하여 Issue를 blocked로 전환했습니다.", runId]);
        await client.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'agent', $2, 'heartbeat.review.verification.succeeded', $3)", [COMPANY_ID, agent.id, JSON.stringify({ runId, issueId: issue.id, verificationRunId, evidenceComplete })]);
      });
    } catch (error: unknown) {
      await this.failRun(agent.id, runId, undefined, error);
    } finally {
      await this.pool.query("DELETE FROM agent_execution_locks WHERE agent_id = $1 AND run_id = $2", [agent.id, runId]);
    }
  }

  private async startRun(agent: AgentRow, taskId: string | null, issueId: string | null): Promise<string | undefined> {
    const started = await this.pool.query<{ id: string }>("INSERT INTO heartbeat_runs (company_id, agent_id, task_id, issue_id, status) VALUES ($1, $2, $3, $4, 'started') RETURNING id", [COMPANY_ID, agent.id, taskId, issueId]);
    const runId = started.rows[0]?.id;
    if (!runId) throw new Error("heartbeat run을 생성하지 못했습니다.");
    const lock = await this.pool.query(
      `INSERT INTO agent_execution_locks (agent_id, run_id, expires_at) VALUES ($1, $2, now() + $3 * interval '1 second')
       ON CONFLICT (agent_id) DO UPDATE SET run_id = EXCLUDED.run_id, locked_at = now(), expires_at = EXCLUDED.expires_at
       WHERE agent_execution_locks.expires_at < now() RETURNING agent_id`,
      [agent.id, runId, agent.maxRuntimeSeconds + 60]
    );
    if (lock.rowCount) return runId;
    // 실행 잠금 충돌은 작업 실패가 아니므로 started run을 남기지 않는다.
    await this.pool.query("DELETE FROM heartbeat_runs WHERE id = $1 AND status = 'started'", [runId]);
    return undefined;
  }

  private async failRun(agentId: string, runId: string, taskId: string | undefined, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.pool.query("UPDATE agents SET status = 'error' WHERE id = $1", [agentId]);
    await this.pool.query("UPDATE heartbeat_runs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2", [message.slice(0, 5_000), runId]);
    if (taskId) await this.pool.query("UPDATE tasks SET run_attempts = run_attempts + 1, last_error = $1 WHERE id = $2", [message.slice(0, 5_000), taskId]);
    await this.pool.query("INSERT INTO audit_events (company_id, actor_type, actor_id, event_type, payload) VALUES ($1, 'system', $2, 'heartbeat.failed', $3)", [COMPANY_ID, agentId, JSON.stringify({ runId, error: message.slice(0, 1000) })]);
  }

  private issueWork(issue: IssueRow, criteria: readonly IssueCriterionContract[]): TaskRow {
    const acceptanceCriteria = criteria.map((criterion) => {
      if (criterion.legacy) return `- [${criterion.id}] ${criterion.description} (legacy: verifier 미구성)`;
      return `- [${criterion.id}] ${criterion.description}\n  verifierKey: ${criterion.verifierKey}\n  verifierConfig: ${JSON.stringify(criterion.verifierConfig)}`;
    }).join("\n") || "- 구성된 수락 조건이 없습니다.";
    return { id: issue.id, title: issue.title, objective: `${issue.description}\n\n수락 조건:\n${acceptanceCriteria}`, next_action: "수락 조건을 만족하는 다음 검증 가능한 행동을 수행한다.", status: issue.status, priority: issue.priority, project_slug: issue.project_slug, requires_review: true, requires_approval: false };
  }

  private issueWorkspacePath(issue: IssueRow, fallbackAgent: AgentRow): string {
    return resolveWorkspacePath({
      slug: issue.assigneeSlug ?? fallbackAgent.slug,
      workspacePath: issue.project_workspace_path ?? issue.assigneeWorkspacePath ?? fallbackAgent.workspacePath
    });
  }

  private async nextTask(agentId: string): Promise<TaskRow | undefined> {
    const result = await this.pool.query<TaskRow>(
      `SELECT id, title, objective, next_action, status, priority, project_slug, requires_review, requires_approval FROM tasks
       WHERE company_id = $1 AND owner_agent_id = $2 AND status IN ('todo', 'in_progress', 'blocked')
       ORDER BY priority ASC, updated_at ASC LIMIT 1`, [COMPANY_ID, agentId]
    );
    return result.rows[0];
  }

  private async nextIssue(agentId: string): Promise<IssueRow | undefined> {
    const result = await this.pool.query<IssueRow>(
      `SELECT i.id, i.title, i.description, i.status::text AS status, i.status_version AS "statusVersion", i.criteria_revision AS "criteriaRevision", i.priority, COALESCE(p.slug, 'core') AS project_slug, p.workspace_path AS project_workspace_path,
              owner.slug AS "assigneeSlug", owner.workspace_path AS "assigneeWorkspacePath"
       FROM issues i LEFT JOIN projects p ON p.id = i.project_id LEFT JOIN agents owner ON owner.id = i.assignee_agent_id
       WHERE i.company_id = $1 AND i.assignee_agent_id = $2 AND i.status IN ('todo', 'in_progress')
       AND NOT EXISTS (SELECT 1 FROM issue_dependencies d JOIN issues b ON b.id = d.blocker_issue_id WHERE d.issue_id = i.id AND b.status <> 'done')
       ORDER BY i.priority ASC, i.updated_at ASC LIMIT 1`, [COMPANY_ID, agentId]
    );
    return result.rows[0];
  }

  private async nextReviewIssue(): Promise<IssueRow | undefined> {
    const result = await this.pool.query<IssueRow>(
      `SELECT i.id, i.title, i.description, i.status::text AS status, i.status_version AS "statusVersion", i.criteria_revision AS "criteriaRevision", i.priority, COALESCE(p.slug, 'core') AS project_slug, p.workspace_path AS project_workspace_path,
              owner.slug AS "assigneeSlug", owner.workspace_path AS "assigneeWorkspacePath"
       FROM issues i LEFT JOIN projects p ON p.id = i.project_id LEFT JOIN agents owner ON owner.id = i.assignee_agent_id
       WHERE i.company_id = $1 AND i.status = 'in_review'
       AND NOT EXISTS (
         SELECT 1 FROM issue_verification_runs vr
         WHERE vr.issue_id = i.id AND vr.criteria_revision = i.criteria_revision AND vr.issue_status_version = i.status_version
           AND vr.source = 'reviewer' AND vr.registry_fingerprint_sha256 = $2
       )
       ORDER BY i.priority ASC, i.updated_at ASC LIMIT 1`, [COMPANY_ID, VERIFIER_REGISTRY_DIGEST]
    );
    return result.rows[0];
  }
}
