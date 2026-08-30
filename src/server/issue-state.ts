import type pg from "pg";

export const issueStatuses = ["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed"] as const;
export type IssueStatus = (typeof issueStatuses)[number];
export type IssueTransitionActor = "operator" | "worker" | "reviewer";

interface IssueStateRow {
  status: IssueStatus;
  statusVersion: number;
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
}

export class IssueTransitionError extends Error {
  public constructor(public readonly statusCode: 404 | 409, message: string) {
    super(message);
    this.name = "IssueTransitionError";
  }
}

const transitions: Record<IssueTransitionActor, Partial<Record<IssueStatus, readonly IssueStatus[]>>> = {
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

export function canTransitionIssue(actor: IssueTransitionActor, from: IssueStatus, to: IssueStatus): boolean {
  return transitions[actor][from]?.includes(to) ?? false;
}

export async function transitionIssue(client: pg.PoolClient, request: IssueTransitionRequest): Promise<IssueTransitionResult> {
  const current = await client.query<IssueStateRow>("SELECT status::text AS status, status_version AS \"statusVersion\" FROM issues WHERE id = $1 AND company_id = $2", [request.issueId, request.companyId]);
  const row = current.rows[0];
  if (!row) throw new IssueTransitionError(404, "Issue를 찾을 수 없습니다.");
  if (row.statusVersion !== request.expectedStatusVersion) throw new IssueTransitionError(409, "다른 실행이 Issue 상태를 변경했습니다. 최신 상태를 다시 읽으십시오.");
  if (!canTransitionIssue(request.actor, row.status, request.targetStatus)) {
    throw new IssueTransitionError(409, `${row.status}에서 ${request.targetStatus}(으)로 전환할 권한 또는 경로가 없습니다.`);
  }

  if (requiresResolvedDependencies(request.targetStatus)) {
    const blockers = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM issue_dependencies d JOIN issues b ON b.id = d.blocker_issue_id WHERE d.issue_id = $1 AND b.status <> 'done'", [request.issueId]);
    if ((blockers.rows[0]?.count ?? 0) > 0) throw new IssueTransitionError(409, "완료되지 않은 차단 이슈가 있어 상태를 전환할 수 없습니다.");
  }

  const updated = await client.query<IssueTransitionResult>(
    `UPDATE issues
     SET status = $1::task_status,
         status_version = status_version + 1,
         closed_at = CASE WHEN $1::task_status = 'done' THEN now() ELSE NULL END
     WHERE id = $2 AND company_id = $3 AND status = $4::task_status AND status_version = $5
     RETURNING id, identifier, status::text AS status, status_version AS "statusVersion"`,
    [request.targetStatus, request.issueId, request.companyId, row.status, request.expectedStatusVersion]
  );
  const result = updated.rows[0];
  if (!result) throw new IssueTransitionError(409, "다른 실행이 Issue 상태를 변경했습니다. 최신 상태를 다시 읽으십시오.");
  return result;
}

function requiresResolvedDependencies(status: IssueStatus): boolean {
  return status === "in_progress" || status === "in_review" || status === "done" || status === "needs_approval";
}
