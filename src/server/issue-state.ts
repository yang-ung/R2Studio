import type pg from "pg";

export const issueStatuses = ["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed", "paused", "cancelled"] as const;
export type IssueStatus = (typeof issueStatuses)[number];
export type IssueTransitionActor = "operator" | "worker" | "reviewer";

interface IssueStateRow {
  status: IssueStatus;
  statusVersion: number;
  executionLockId: string | null;
  executionLockExpiresAt: Date | null;
}

export interface IssueTransitionResult {
  id: string;
  identifier: string;
  status: IssueStatus;
  statusVersion: number;
}

export interface IssueTransitionRequest {
  issueId: string;
  companyId: string;
  actor: IssueTransitionActor;
  expectedStatusVersion: number;
  targetStatus: IssueStatus;
  executionLockId?: string;
}

export class IssueTransitionError extends Error {
  public constructor(public readonly statusCode: 404 | 409, message: string) {
    super(message);
    this.name = "IssueTransitionError";
  }
}

const transitions: Record<IssueTransitionActor, Partial<Record<IssueStatus, readonly IssueStatus[]>>> = {
  operator: {
    todo: ["in_progress", "blocked", "failed", "paused", "cancelled"],
    in_progress: ["blocked", "failed", "paused", "cancelled"],
    blocked: ["todo", "in_progress", "failed", "paused", "cancelled"],
    in_review: ["paused", "cancelled"],
    needs_approval: ["paused", "cancelled"],
    failed: ["todo", "paused", "cancelled"],
    paused: ["todo", "cancelled"]
  },
  worker: {
    todo: ["in_progress", "blocked", "in_review", "failed"],
    in_progress: ["blocked", "in_review", "failed"]
  },
  reviewer: {
    in_review: ["done", "blocked"]
  }
};

export function canTransitionIssue(actor: IssueTransitionActor, from: IssueStatus, to: IssueStatus): boolean {
  return transitions[actor][from]?.includes(to) ?? false;
}

export async function transitionIssue(client: pg.PoolClient, request: IssueTransitionRequest): Promise<IssueTransitionResult> {
  // 의존성 추가도 같은 Issue row를 잠근다. blocker 확인과 상태 승격 사이에
  // 새 dependency가 끼어들어 완료 조건을 우회하지 않도록 상태 판정부터 직렬화한다.
  const current = await client.query<IssueStateRow>("SELECT status::text AS status, status_version AS \"statusVersion\", execution_lock_id AS \"executionLockId\", execution_lock_expires_at AS \"executionLockExpiresAt\" FROM issues WHERE id = $1 AND company_id = $2 FOR UPDATE", [request.issueId, request.companyId]);
  const row = current.rows[0];
  if (!row) throw new IssueTransitionError(404, "Issue를 찾을 수 없습니다.");
  if (row.statusVersion !== request.expectedStatusVersion) throw new IssueTransitionError(409, "다른 실행이 Issue 상태를 변경했습니다. 최신 상태를 다시 읽으십시오.");
  const operatorInterruption = request.actor === "operator" && (request.targetStatus === "paused" || request.targetStatus === "cancelled");
  if (request.executionLockId && (row.executionLockId !== request.executionLockId || !row.executionLockExpiresAt || row.executionLockExpiresAt.getTime() <= Date.now())) throw new IssueTransitionError(409, "Issue checkout lease가 만료되었거나 다른 실행으로 대체되었습니다.");
  if (!operatorInterruption && !request.executionLockId && row.executionLockId && row.executionLockExpiresAt && row.executionLockExpiresAt.getTime() > Date.now()) throw new IssueTransitionError(409, "실행 중인 Issue 상태는 checkout 종료 뒤에 변경할 수 있습니다.");
  if (!canTransitionIssue(request.actor, row.status, request.targetStatus)) {
    throw new IssueTransitionError(409, `${row.status}에서 ${request.targetStatus}(으)로 전환할 권한 또는 경로가 없습니다.`);
  }

  if (requiresResolvedDependencies(request.targetStatus)) {
    const blockers = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_dependencies d JOIN issues b ON b.id = d.blocker_issue_id WHERE d.issue_id = $1 AND b.status <> 'done'", [request.issueId]);
    if ((blockers.rows[0]?.count ?? 0) > 0) throw new IssueTransitionError(409, "완료되지 않은 차단 이슈가 있어 상태를 전환할 수 없습니다.");
  }

  const lockCondition = operatorInterruption
    ? ""
    : request.executionLockId
    ? "AND execution_lock_id = $6::uuid AND execution_lock_expires_at > now()"
    : "AND (execution_lock_id IS NULL OR execution_lock_expires_at <= now())";
  const updated = await client.query<IssueTransitionResult>(
    `UPDATE issues
     SET status = $1::task_status,
         status_version = status_version + 1,
         closed_at = CASE WHEN $1::task_status IN ('done', 'cancelled') THEN now() ELSE NULL END,
         execution_lock_id = CASE WHEN $1::task_status IN ('paused', 'cancelled') THEN NULL ELSE execution_lock_id END,
         execution_lock_expires_at = CASE WHEN $1::task_status IN ('paused', 'cancelled') THEN NULL ELSE execution_lock_expires_at END,
         review_source_verification_run_id = CASE WHEN $1::task_status IN ('paused', 'cancelled') THEN NULL ELSE review_source_verification_run_id END
     WHERE id = $2 AND company_id = $3 AND status = $4::task_status AND status_version = $5 ${lockCondition}
     RETURNING id, identifier, status::text AS status, status_version AS "statusVersion"`,
    request.executionLockId
      ? [request.targetStatus, request.issueId, request.companyId, row.status, request.expectedStatusVersion, request.executionLockId]
      : [request.targetStatus, request.issueId, request.companyId, row.status, request.expectedStatusVersion]
  );
  const result = updated.rows[0];
  if (!result) throw new IssueTransitionError(409, "다른 실행이 Issue 상태를 변경했습니다. 최신 상태를 다시 읽으십시오.");
  if (operatorInterruption && row.executionLockId) {
    // Agent lock은 Runtime finally 또는 lease 만료까지 유지한다. 여기서 풀면 아직 끝나지 않은
    // process와 같은 Agent의 다음 checkout이 겹칠 수 있으므로, Issue 결과만 즉시 무효화한다.
    await client.query("UPDATE heartbeat_runs SET status = 'superseded', error_message = $1, finished_at = now() WHERE id = $2 AND status = 'started'", [request.targetStatus === "paused" ? "operator_paused" : "operator_cancelled", row.executionLockId]);
  }
  return result;
}

function requiresResolvedDependencies(status: IssueStatus): boolean {
  return status === "in_progress" || status === "in_review" || status === "done" || status === "needs_approval";
}
