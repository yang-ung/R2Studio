import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { issueVerifierKeys, parseIssueCriteria } from "./issue-criteria";

type HeartbeatMode = "task_assigned" | "executive";
type Agent = { id: string; slug: string; name: string; role: string; status: string; heartbeatMode: HeartbeatMode; wakeIntervalSeconds: number; lastHeartbeatAt: string | null };
type AgentPolicy = Agent & { runtimeType: "deterministic" | "openai_responses" | "codex_cli" | "http"; model: string | null; maxRuntimeSeconds: number; maxMonthlyCents: number; monthlySpendCents: number; estimatedRunCents: number; allowedTools: string[]; workspaceRootKey: string | null; workspaceRelativePath: string | null; activePromptProfileId: string | null; activePromptProfileVersion: number | null; activePromptProfileDigest: string | null };
type PromptProfile = { id: string; version: number; status: "draft" | "approved" | "active" | "retired"; roleTemplateName: string; roleTemplateMarkdown: string; agentOverlayMarkdown: string; contentSha256: string; approvedAt: string | null; activatedAt: string | null; createdAt: string; isActive: boolean };
type AgentExecutionProfile = { id: string; name: string; role: string; status: string; allowedTools: string[]; workspaceConfigured: boolean };
type Run = { id: string; agentId: string; status: string; summary: string | null; errorMessage: string | null; startedAt: string; finishedAt: string | null };
type CompanyCommandResult = { goal: { id: string; title: string; status: string }; issue: { id: string; identifier: string; title: string }; assigneeAgentId: string; nextAction: string };
type AgencyAgentTemplate = { slug: string; name: string; description: string; division: string; divisionLabel: string; koreanDescription: string; capabilities: string[]; sourcePath: string };
type CollaborationHandoff = { id: string; issueId: string; issueIdentifier: string; issueTitle: string; fromAgentId: string; fromAgentName: string; toAgentId: string; toAgentName: string; kind: "review" | "reuse" | "consultation"; message: string; status: "pending" | "accepted" | "completed" | "cancelled"; inboxStatus?: "queued" | "delivered" | "acknowledged" | "acted" | "expired" | "cancelled"; inboxStatusVersion?: number; createdAt: string; completedAt: string | null; workProductTitles: string[] };
type LearningProposal = { id: string; issueId: string; issueIdentifier: string; sourceAgentName: string | null; targetKind: "memory" | "prompt_profile" | "skill" | "subagent_spec"; scope: "issue" | "project" | "company"; title: string; rationale: string; expectedOutcome: string; status: "pending_review" | "approved" | "rejected" | "rolled_back"; createdAt: string };
type Dashboard = { company: { name: string; mission: string }; agents: Agent[]; taskCounts: { status: string; count: number }[]; pendingMemoryProposals: number; recentRuns: Run[] };
type Task = { id: string; title: string; objective: string; nextAction: string; status: string; priority: number; ownerAgentId: string | null; ownerName: string | null; ownerRole: string | null };
type Proposal = { id: string; title: string; claim: string; evidence: string; reuseWhen: string; confidence: number; visibility: "personal" | "shared"; status: string; agentName: string; agentSlug: string; taskTitle: string | null; projectSlug: string | null; projectName: string | null };
type WikiPage = { id: string; path: string; title: string; bodyMarkdown: string; category: string; scope: string; scopeRef: string | null; tags: string[]; authority: string; expiresAt: string | null; source: string; version: number };
type Checkpoint = { id: string; summary: string; nextAction: string; createdAt: string; agentName: string; taskTitle: string; blockers: string[] };
type Approval = { id: string; kind: string; status: string; payload: Record<string, unknown>; createdAt: string };
type Skill = { id: string; slug: string; title: string; description: string; contentMarkdown: string; scope: string; scopeRef: string | null; version: number; status: string; source?: string; originName?: string | null; originUrl?: string | null; originRevision?: string | null; licenseSpdx?: string | null; selectionReason?: string | null; objective?: string | null; acceptanceCriteria?: string[]; verificationPlan?: string[]; recommendedRoles?: string[] };
type Goal = { id: string; title: string; description: string; acceptanceCriteria: string[]; status: string; ownerName: string | null; targetAt: string | null; issueCount: number; doneIssueCount: number; workProductCount: number };
type GoalTimeline = { issues: { id: string; identifier: string; title: string; status: string; assigneeName: string | null; leaseExpiresAt: string | null; nextEligibleWakeAt: string | null; reviewSourceVerificationRunId: string | null }[]; runs: { id: string; issueId: string; status: string; startedAt: string; errorClass: string | null }[]; budgets: { issueId: string; reservedCents: number; maxCostCents: number | null; runCount: number }[] };
type Project = { id: string; goalId: string | null; slug: string; name: string; description: string; deliveryProfile: "standard" | "web_game" | "web_app"; engineProfile: "auto" | "vanilla_canvas" | "phaser_2d" | "godot_2d" | "unity_3d"; status: string; goalTitle: string | null; workspaceRootKey: string | null; workspaceRelativePath: string | null };
type PipelineIssue = { id: string; identifier: string; parentIssueId: string | null; title: string; status: string; assigneeName: string | null; assigneeRole: string | null; createdAt: string; runCount: number; verificationRunCount: number; passedVerificationRunCount: number; workProductCount: number; meetingCount: number; handoffCount: number; latestVerificationOutcome: string | null };
type ProjectPipelineStage = { key: "planning" | "implementation" | "verification" | "release" | "work" | "gameplay_qa" | "web_ui_qa"; label: string; status: "completed" | "active" | "blocked" | "waiting"; issues: PipelineIssue[]; evidence: { runs: number; verificationRuns: number; passedVerificationRuns: number; workProducts: number; meetings: number; handoffs: number } };
type GameplayQaGateStatus = "not_applicable" | "missing" | "pending" | "running" | "needs_approval" | "passed" | "blocked" | "completed" | "active" | "waiting";
type ProjectPipeline = { project: { id: string; slug: string; name: string; description: string; deliveryProfile: "standard" | "web_game" | "web_app"; engineProfile: "auto" | "vanilla_canvas" | "phaser_2d" | "godot_2d" | "unity_3d"; status: string; goalTitle: string | null }; stages: ProjectPipelineStage[]; summary: { issues: number; runs: number; verificationRuns: number; workProducts: number; meetings: number; handoffs: number }; gameplayQa: { applicable: boolean; status: GameplayQaGateStatus; message: string; issues: PipelineIssue[]; decisionNote?: string | null; decidedAt?: string | null }; webUiQa: { applicable: boolean; status: GameplayQaGateStatus; message: string; issues: PipelineIssue[] } };
type IssueCriterion = { id: string; description: string; verifierKey: string | null; verifierConfig: Record<string, unknown>; legacy: boolean };
type ExecutionTool = "filesystem" | "git" | "test" | "web";
type DeliveryMode = "evidence_only" | "candidate_required";
type IssueExecutionContract = { scope: { includePaths: string[]; excludePaths: string[]; summary: string }; allowedTools: ExecutionTool[]; riskClass: "low" | "medium" | "high"; deliveryMode: DeliveryMode | null; formatVersion: 1 | 2; budget: { maxIterations: number; maxRuntimeSeconds: number; maxCostCents: number; maxFailures: number; maxExternalActions: number }; stopConditions: { stopOnScopeViolation: true; stopOnSensitiveInput: true; stopOnApprovalRequired: true; stopOnVerifierConflict: true }; rollbackPlan: { strategy: "git_revert" | "manual" | "not_applicable"; instructions: string }; escalationOwner: string };
type Issue = { id: string; identifier: string; projectId: string | null; goalId: string | null; title: string; description: string; status: string; statusVersion: number; criteriaRevision: number; executionContractRevision: number | null; executionContractDigest: string | null; executionReady: boolean; executionContract: IssueExecutionContract | null; criteria: IssueCriterion[]; priority: number; assigneeName: string | null; projectName: string | null; goalTitle: string | null; openBlockerCount: number };
type Meeting = { id: string; agenda: string; status: "open" | "decided" | "needs_approval" | "cancelled"; decisionMarkdown: string | null; decisionReason: string | null; createdAt: string; contributions: { id: string; agentName: string; kind: "proposal" | "review" | "objection" | "recommendation"; bodyMarkdown: string; confidence: number; createdAt: string }[] };
type IssueActivity = { comments: { id: string; actorType: string; bodyMarkdown: string; createdAt: string }[]; events: { id: string; actorType: string; eventType: string; payload: Record<string, unknown>; createdAt: string }[]; workProducts: { id: string; kind: string; title: string; reference: string; verification: string; createdAt: string }[]; checkpoints: { id: string; summary: string; artifacts: string[]; verification: string[]; blockers: string[]; nextAction: string; createdAt: string }[]; runs: { id: string; status: string; summary: string | null; errorMessage: string | null; executionContractRevision: number | null; promptProfileVersion: number | null; promptProfileDigest: string | null; effectivePromptDigest: string | null; startedAt: string; finishedAt: string | null }[]; verificationRuns: { id: string; source: "worker" | "reviewer"; outcome: string; criteriaRevision: number; executionContractRevision: number | null; verificationTargetKind: "stage_pin" | "candidate" | null; verifierImageDigest: string | null; startedAt: string; finishedAt: string }[]; verificationResults: { verificationRunId: string; criterionId: string; verifierKey: string; outcome: string; exitCode: number | null; durationMs: number; outputExcerpt: string; artifactRelativePath: string | null; artifactSha256: string | null }[]; executionContracts: { executionContractRevision: number; riskClass: string; deliveryMode: DeliveryMode | null; formatVersion: 1 | 2; executionContractDigest: string; createdAt: string }[]; meetings: Meeting[] };

type ApiAccess = { token: string; companyId: string };
type CompanyMembershipRole = "owner" | "operator" | "reviewer" | "approver" | "viewer";
type CurrentSession = { principalId: string; companyId: string; role: CompanyMembershipRole; displayName: string };
type RoleCapabilities = { canOperate: boolean; canApprove: boolean; canReview: boolean; canManageAgents: boolean; canProposeSkill: boolean; canAssignSkill: boolean };
type WorkspaceView = "work" | "projects" | "organization" | "knowledge" | "operations";
const apiAccessTokenKey = "r2studio.apiAccessToken";
const apiAccessCompanyKey = "r2studio.apiCompanyId";
const dashboardSnapshotKey = "r2studio.dashboardSnapshot.v1";

function readDashboardSnapshot(): Dashboard | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(dashboardSnapshotKey) ?? "null") as unknown;
    if (!stored || typeof stored !== "object") return null;
    const snapshot = stored as { company?: Dashboard["company"]; agents?: Dashboard["agents"]; taskCounts?: Dashboard["taskCounts"]; pendingMemoryProposals?: number; recentRuns?: Dashboard["recentRuns"] };
    if (!snapshot.company || typeof snapshot.company.name !== "string" || !Array.isArray(snapshot.agents) || !Array.isArray(snapshot.taskCounts) || !Array.isArray(snapshot.recentRuns) || typeof snapshot.pendingMemoryProposals !== "number") return null;
    return snapshot as Dashboard;
  } catch {
    return null;
  }
}

function persistDashboardSnapshot(dashboard: Dashboard): void {
  if (typeof window !== "undefined") window.sessionStorage.setItem(dashboardSnapshotKey, JSON.stringify(dashboard));
}

function deliveryModeLabel(mode: DeliveryMode | null): string {
  if (mode === "candidate_required") return "후보 변경 필수";
  if (mode === "evidence_only") return "변경 증거 비필수";
  return "레거시 계약 · 후보 요구 미기록";
}

function issueStatusLabel(status: string): string {
  return ({ todo: "대기", in_progress: "진행 중", in_review: "검토 중", blocked: "차단됨", failed: "실패", paused: "보류", done: "완료", cancelled: "취소" } as Record<string, string>)[status] ?? status;
}

function verificationTargetLabel(kind: IssueActivity["verificationRuns"][number]["verificationTargetKind"]): string {
  if (kind === "candidate") return "검증 대상: 후보 workspace";
  if (kind === "stage_pin") return "검증 대상: stage snapshot";
  return "검증 대상 미기록";
}

function capabilitiesFor(role: CompanyMembershipRole | null): RoleCapabilities {
  const isOwner = role === "owner";
  return {
    canOperate: isOwner || role === "operator",
    canApprove: isOwner || role === "approver",
    canReview: isOwner || role === "reviewer",
    canManageAgents: isOwner,
    canProposeSkill: isOwner || role === "operator",
    canAssignSkill: isOwner
  };
}

function readApiAccess(): ApiAccess {
  if (typeof window === "undefined") return { token: "", companyId: "" };
  return { token: window.sessionStorage.getItem(apiAccessTokenKey) ?? "", companyId: window.sessionStorage.getItem(apiAccessCompanyKey) ?? "" };
}

function persistApiAccess(access: ApiAccess): void {
  if (!access.token) window.sessionStorage.removeItem(apiAccessTokenKey);
  else window.sessionStorage.setItem(apiAccessTokenKey, access.token);
  if (!access.companyId) window.sessionStorage.removeItem(apiAccessCompanyKey);
  else window.sessionStorage.setItem(apiAccessCompanyKey, access.companyId);
}

export function App(): ReactElement {
  const isLoginRoute = typeof window !== "undefined" && window.location.pathname === "/login";
  const [dashboard, setDashboard] = useState<Dashboard | null>(() => readDashboardSnapshot());
  const [session, setSession] = useState<CurrentSession | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [learningProposals, setLearningProposals] = useState<LearningProposal[]>([]);
  const [wiki, setWiki] = useState<WikiPage[]>([]);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [agentPolicies, setAgentPolicies] = useState<AgentPolicy[]>([]);
  const [executionProfiles, setExecutionProfiles] = useState<AgentExecutionProfile[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [selectedIssue, setSelectedIssue] = useState<Issue | null>(null);
  const [criteriaIssue, setCriteriaIssue] = useState<Issue | null>(null);
  const [contractIssue, setContractIssue] = useState<Issue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [access, setAccess] = useState<ApiAccess>(() => readApiAccess());
  const [modal, setModal] = useState<"access" | "wiki" | "skill" | "goal" | "project" | "issue" | "hire" | "handoff" | null>(null);
  const [policyAgent, setPolicyAgent] = useState<AgentPolicy | null>(null);
  const [promptAgent, setPromptAgent] = useState<AgentPolicy | null>(null);
  const [assignmentSkill, setAssignmentSkill] = useState<Skill | null>(null);
  const [agencyTemplates, setAgencyTemplates] = useState<AgencyAgentTemplate[]>([]);
  const [handoffs, setHandoffs] = useState<CollaborationHandoff[]>([]);
  const [activeView, setActiveView] = useState<WorkspaceView>("work");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  const saveAccess = (nextAccess: ApiAccess): void => {
    persistApiAccess(nextAccess);
    if (typeof window !== "undefined") window.sessionStorage.removeItem(dashboardSnapshotKey);
    setAccess(nextAccess);
    setDashboard(null);
    setSession(null);
    setExecutionProfiles([]);
    setError(null);
    setModal(null);
  };

  const refresh = async (): Promise<void> => {
    try {
      const sessionData = await get<CurrentSession>("/api/session");
      const capabilities = capabilitiesFor(sessionData.role);
      const [dashboardData, taskData, proposalData, learningProposalData, wikiData, checkpointData, approvalData, skillData, agentData, goalData, projectData, issueData, executionProfileData, templateData, handoffData] = await Promise.all([
        get<Dashboard>("/api/dashboard"),
        get<Task[]>("/api/tasks"),
        get<Proposal[]>("/api/memory-proposals"),
        get<LearningProposal[]>("/api/learning-proposals"),
        get<WikiPage[]>("/api/wiki"),
        get<Checkpoint[]>("/api/checkpoints"),
        capabilities.canApprove ? get<Approval[]>("/api/approvals") : Promise.resolve<Approval[]>([]),
        get<Skill[]>("/api/skills"),
        capabilities.canManageAgents ? get<AgentPolicy[]>("/api/agents") : Promise.resolve<AgentPolicy[]>([]),
        get<Goal[]>("/api/goals"),
        get<Project[]>("/api/projects"),
        get<Issue[]>("/api/issues"),
        capabilities.canOperate ? get<AgentExecutionProfile[]>("/api/agents/execution-profiles") : Promise.resolve<AgentExecutionProfile[]>([]),
        capabilities.canManageAgents ? get<AgencyAgentTemplate[]>("/api/agency-agent-templates") : Promise.resolve<AgencyAgentTemplate[]>([]),
        get<CollaborationHandoff[]>("/api/collaboration-handoffs")
      ]);
      setSession(sessionData);
      setDashboard(dashboardData);
      persistDashboardSnapshot(dashboardData);
      setTasks(taskData);
      setProposals(proposalData);
      setLearningProposals(learningProposalData);
      setWiki(wikiData);
      setCheckpoints(checkpointData);
      setApprovals(approvalData);
      setSkills(skillData);
      setAgentPolicies(agentData);
      setExecutionProfiles(executionProfileData);
      setGoals(goalData);
      setProjects(projectData);
      setIssues(issueData);
      setAgencyTemplates(templateData);
      setHandoffs(handoffData);
      setError(null);
    } catch (reason) {
      if (reason instanceof Error && /Bearer|인증|401/u.test(reason.message)) {
        window.location.replace("/login");
        return;
      }
      setSession(null);
      setApprovals([]);
      setAgentPolicies([]);
      setExecutionProfiles([]);
      setHandoffs([]);
      setError(reason instanceof Error ? reason.message : "데이터를 불러오지 못했습니다.");
    }
  };
  useEffect(() => {
    if (isLoginRoute) return;
    void refresh();
    const id = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(id);
  }, [access.token, access.companyId, isLoginRoute]);
  const activeIssueTotal = useMemo(() => issues.filter((issue) => issue.status !== "done" && issue.status !== "paused" && issue.status !== "cancelled").length, [issues]);
  const capabilities = useMemo(() => capabilitiesFor(session?.role ?? null), [session]);
  const runIssueAction = async (action: () => Promise<void>): Promise<void> => {
    setError(null);
    try {
      await action();
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Issue 상태를 변경하지 못했습니다.");
    }
  };

  if (isLoginRoute) return <PasswordLogin onLoggedIn={async () => { window.location.replace("/"); }} error={null} />;
  if (!dashboard) return <main className="loading" aria-label="운영 데이터 연결 중"><span className="loading-mark" aria-hidden="true"><i /><i /><i /></span></main>;
  return <main className="workspace-shell">
    <header className="workspace-header"><div><span className="eyebrow">운영 워크스페이스</span><h1>{dashboard.company.name}</h1></div><div className="actions">{session && <span className="badge">권한: {session.role}</span>}<button className="secondary" onClick={() => setModal("access")}>접속 설정</button><button className="secondary" onClick={() => void refresh()}>새로고침</button></div></header>
    {error && <div className="error">{error}</div>}
    <nav className="workspace-tabs" aria-label="운영 화면"><TabButton view="work" label="업무" activeView={activeView} onChange={setActiveView} count={activeIssueTotal} /><TabButton view="projects" label="프로젝트" activeView={activeView} onChange={setActiveView} count={projects.length} /><TabButton view="organization" label="조직" activeView={activeView} onChange={setActiveView} count={dashboard.agents.length} /><TabButton view="knowledge" label="지식" activeView={activeView} onChange={setActiveView} count={dashboard.pendingMemoryProposals} /><TabButton view="operations" label="운영 기록" activeView={activeView} onChange={setActiveView} /></nav>
    {activeView === "work" && <><section className="workspace-summary"><Metric label="활성 업무" value={String(activeIssueTotal)} /><Metric label="진행 중" value={String(issues.filter((issue) => issue.status === "in_progress").length)} /><Metric label="검토 대기" value={String(issues.filter((issue) => issue.status === "in_review").length)} /><Metric label="차단·보류" value={String(issues.filter((issue) => ["blocked", "failed", "paused"].includes(issue.status)).length)} /></section>{capabilities.canOperate && <CommandPanel agents={dashboard.agents} onCreated={refresh} />}<section><Panel title="업무 보드" action={capabilities.canOperate ? <button onClick={() => setModal("issue")}>업무 추가</button> : null}><IssueBoard issues={issues} capabilities={capabilities} onActivity={setSelectedIssue} onCriteria={setCriteriaIssue} onContract={setContractIssue} onAction={runIssueAction} /></Panel></section></>}
    {activeView === "projects" && <ProjectPipelineWorkspace projects={projects} selectedProjectId={selectedProjectId} onSelectProject={setSelectedProjectId} onIssueOpen={(issueId) => { const issue = issues.find((item) => item.id === issueId); if (issue) setSelectedIssue(issue); }} canOperate={capabilities.canOperate} canApprove={capabilities.canApprove} onCreateProject={() => setModal("project")} />}
    {activeView === "organization" && <><section><Panel title="회사 목표" action={capabilities.canOperate ? <button onClick={() => setModal("goal")}>목표 추가</button> : null}><div className="proposal-list">{goals.map((goal) => <GoalTimelineCard key={goal.id} goal={goal} />)}</div></Panel></section><section className="grid two"><Panel title="직원별 현재 업무" action={capabilities.canManageAgents ? <button onClick={() => setModal("hire")}>직원 고용</button> : null}><EmployeeStatusPanel agents={dashboard.agents} issues={issues} runs={dashboard.recentRuns} policies={agentPolicies} handoffs={handoffs} canManageAgents={capabilities.canManageAgents} onPrompt={setPromptAgent} onPolicy={setPolicyAgent} /></Panel><Panel title="직원 간 협업" action={capabilities.canOperate ? <button onClick={() => setModal("handoff")}>협업 요청</button> : null}><CollaborationPanel handoffs={handoffs} canOperate={capabilities.canOperate} onChanged={refresh} /></Panel></section></>}
    {activeView === "organization" && <><section><Panel title="회사 목표" action={capabilities.canOperate ? <button onClick={() => setModal("goal")}>목표 추가</button> : null}><div className="proposal-list">{goals.map((goal) => <GoalTimelineCard key={goal.id} goal={goal} />)}</div></Panel></section><section className="grid two"><Panel title="직원별 현재 업무" action={capabilities.canManageAgents ? <button onClick={() => setModal("hire")}>직원 고용</button> : null}><EmployeeStatusPanel agents={dashboard.agents} issues={issues} runs={dashboard.recentRuns} policies={agentPolicies} handoffs={handoffs} canManageAgents={capabilities.canManageAgents} onPrompt={setPromptAgent} onPolicy={setPolicyAgent} /></Panel><Panel title="직원 간 협업" action={capabilities.canOperate ? <button onClick={() => setModal("handoff")}>협업 요청</button> : null}><CollaborationPanel handoffs={handoffs} canOperate={capabilities.canOperate} onChanged={refresh} /></Panel></section></>}
    {activeView === "knowledge" && <><KnowledgeWorkspace wiki={wiki} proposals={proposals} capabilities={capabilities} onAdd={() => setModal("wiki")} onDecide={(id, decision) => void decide(id, decision, refresh)} /><section className="grid two"><Panel title="검증 기반 개선 제안" action="PASS verifier에 결속되며, 승인 전에는 실행 규칙에 적용되지 않습니다."><div className="proposal-list">{learningProposals.map((proposal) => <article key={proposal.id}><span className={`badge ${proposal.status}`}>{proposal.targetKind} · {proposal.scope}</span><strong>{proposal.title}</strong><p>{proposal.rationale}</p><small>기대 효과: {proposal.expectedOutcome} · {proposal.issueIdentifier}</small>{capabilities.canApprove && proposal.status === "pending_review" && <div className="actions"><button onClick={() => void decideLearning(proposal.id, "approve", refresh)}>승인</button><button className="secondary" onClick={() => void decideLearning(proposal.id, "reject", refresh)}>반려</button></div>}{capabilities.canApprove && proposal.status === "approved" && <div className="actions"><button className="secondary" onClick={() => void decideLearning(proposal.id, "rollback", refresh)}>Rollback</button></div>}</article>)}{learningProposals.length === 0 && <p className="empty">검증된 개선 제안이 없습니다.</p>}</div></Panel></section><section><SkillCatalogPanel skills={skills} capabilities={capabilities} onAssign={setAssignmentSkill} onApprove={(id) => void decideSkill(id, refresh)} onPropose={() => setModal("skill")} /></section></>}
    {activeView === "operations" && <section className="grid two"><Panel title="최근 실행" action="실행 기록은 자동으로 갱신됩니다."><div className="run-list">{dashboard.recentRuns.map((run) => <article key={run.id}><span className={`dot ${run.status}`} /><div><strong>{run.summary ?? run.errorMessage ?? "실행 중"}</strong><small>{new Date(run.startedAt).toLocaleString("ko-KR")}</small></div></article>)}{dashboard.recentRuns.length === 0 && <p className="empty">최근 실행이 없습니다.</p>}</div></Panel><Panel title="최근 체크포인트" action="다음 실행에 전달할 요약입니다."><div className="run-list">{checkpoints.slice(0, 6).map((checkpoint) => <article key={checkpoint.id}><div><strong>{checkpoint.taskTitle} · {checkpoint.agentName}</strong><p>{checkpoint.summary}</p><small>다음: {checkpoint.nextAction}</small></div></article>)}{checkpoints.length === 0 && <p className="empty">체크포인트가 없습니다.</p>}</div></Panel>{capabilities.canApprove && <Panel title="승인 큐" action="위험 행동과 완료 승인은 사람의 결정이 필요합니다."><div className="proposal-list">{approvals.filter((approval) => approval.status === "pending").map((approval) => <article key={approval.id}><strong>{approval.kind}</strong><small>{new Date(approval.createdAt).toLocaleString("ko-KR")}</small><div className="actions"><button onClick={() => void decideApproval(approval.id, "approve", refresh)}>승인</button><button className="secondary" onClick={() => void decideApproval(approval.id, "reject", refresh)}>반려</button></div></article>)}{!approvals.some((approval) => approval.status === "pending") && <p className="empty">승인 대기 항목이 없습니다.</p>}</div></Panel>}<Panel title="레거시 Task" action="새 업무는 업무 보드에서 등록합니다."><div className="tasks">{tasks.map((task) => <article key={task.id}><div><span className="priority">P{task.priority}</span><strong>{task.title}</strong><p>{task.nextAction}</p></div><div><span className={`badge ${task.status}`}>{task.status}</span><small>{task.ownerName ?? "미배정"}</small></div></article>)}{tasks.length === 0 && <p className="empty">표시할 레거시 Task가 없습니다.</p>}</div></Panel></section>}
    {modal === "access" && <Dialog title="API 접속 설정" onClose={() => setModal(null)}><ApiAccessForm access={access} onSave={saveAccess} submitLabel="저장" /></Dialog>}
    {capabilities.canApprove && modal === "wiki" && <WikiModal agents={dashboard.agents} onClose={() => setModal(null)} onCreated={refresh} />}
    {capabilities.canProposeSkill && modal === "skill" && <SkillModal onClose={() => setModal(null)} onCreated={refresh} />}
    {capabilities.canOperate && modal === "goal" && <GoalModal agents={dashboard.agents} onClose={() => setModal(null)} onCreated={refresh} />}
    {capabilities.canOperate && modal === "project" && <ProjectModal goals={goals} onClose={() => setModal(null)} onCreated={refresh} />}
    {capabilities.canOperate && modal === "issue" && <IssueModal goals={goals} projects={projects} agents={executionProfiles} onClose={() => setModal(null)} onCreated={refresh} />}
    {capabilities.canManageAgents && modal === "hire" && <HireAgentModal templates={agencyTemplates} onClose={() => setModal(null)} onCreated={refresh} />}
    {capabilities.canOperate && modal === "handoff" && <CollaborationHandoffModal agents={dashboard.agents} issues={issues} onClose={() => setModal(null)} onCreated={refresh} />}
    {selectedIssue && <IssueActivityDialog issue={selectedIssue} onClose={() => setSelectedIssue(null)} />}
    {capabilities.canOperate && criteriaIssue && <IssueCriteriaModal issue={criteriaIssue} onClose={() => setCriteriaIssue(null)} onSaved={refresh} />}
    {capabilities.canOperate && contractIssue && <IssueContractModal issue={contractIssue} onClose={() => setContractIssue(null)} onSaved={refresh} />}
    {capabilities.canManageAgents && policyAgent && <AgentPolicyModal agent={policyAgent} onClose={() => setPolicyAgent(null)} onSaved={refresh} />}
    {capabilities.canManageAgents && promptAgent && <PromptProfileModal agent={promptAgent} onClose={() => setPromptAgent(null)} onSaved={refresh} />}
    {capabilities.canAssignSkill && assignmentSkill && <SkillAssignmentModal skill={assignmentSkill} agents={dashboard.agents} onClose={() => setAssignmentSkill(null)} onSaved={refresh} />}
  </main>;
}

function ApiAccessForm({ access, onSave, submitLabel }: { access: ApiAccess; onSave: (nextAccess: ApiAccess) => void; submitLabel: string }): ReactElement {
  const [token, setToken] = useState(access.token);
  const [companyId, setCompanyId] = useState(access.companyId);
  return <form onSubmit={(event) => { event.preventDefault(); onSave({ token: token.trim(), companyId: companyId.trim() }); }}><input required type="password" autoComplete="off" placeholder="Bearer 토큰" value={token} onChange={(event) => setToken(event.target.value)} /><input placeholder="회사 ID (멤버십이 하나면 생략 가능)" value={companyId} onChange={(event) => setCompanyId(event.target.value)} /><small>토큰은 서버로 요청할 때만 사용하며, 이 브라우저의 sessionStorage에만 보관됩니다.</small><div className="actions"><button>{submitLabel}</button>{access.token && <button className="secondary" type="button" onClick={() => onSave({ token: "", companyId: "" })}>세션 토큰 삭제</button>}</div></form>;
}

function IssueActivityDialog({ issue, onClose }: { issue: Issue; onClose: () => void }): ReactElement {
  const [activity, setActivity] = useState<IssueActivity | null>(null); const [error, setError] = useState<string | null>(null);
  useEffect(() => { void get<IssueActivity>(`/api/issues/${issue.id}/activity`).then(setActivity).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "실행 기록을 불러오지 못했습니다.")); }, [issue.id]);
  return (
    <Dialog title="업무 상세" onClose={onClose}>
      {error && <p className="error">{error}</p>}
      {!activity && !error && <p className="empty">업무 활동을 불러오는 중…</p>}
      {activity && <JiraIssueDetail issue={issue} activity={activity} onActivityChange={setActivity} />}
    </Dialog>
  );
}

function JiraIssueDetail({ issue, activity, onActivityChange }: { issue: Issue; activity: IssueActivity; onActivityChange: (activity: IssueActivity) => void }): ReactElement {
  const [comment, setComment] = useState(""); const [submitting, setSubmitting] = useState(false); const [error, setError] = useState<string | null>(null); const [tab, setTab] = useState<"overview" | "meeting" | "activity" | "technical">("overview");
  const latestCheckpoint = activity.checkpoints[0] ?? null;
  const latestRun = activity.runs[0] ?? null;
  const submitComment = async (): Promise<void> => {
    if (!comment.trim()) return;
    setSubmitting(true); setError(null);
    try {
      await post(`/api/issues/${issue.id}/comments`, { bodyMarkdown: comment.trim() });
      onActivityChange(await get<IssueActivity>(`/api/issues/${issue.id}/activity`));
      setComment("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "댓글을 등록하지 못했습니다."); } finally { setSubmitting(false); }
  };
  return <div className="jira-issue-detail">
    <header className="jira-issue-header"><div><span className="issue-key">{issue.identifier}{issue.projectName ? ` · ${issue.projectName}` : ""}</span><h2>{issue.title}</h2></div><span className={`status-badge status-${issue.status}`}>{issueStatusLabel(issue.status)}</span></header>
    <div className="issue-identity-row"><span className="assignee-avatar">{(issue.assigneeName ?? "미").slice(0, 1)}</span><div><small>담당자</small><strong>{issue.assigneeName ?? "미배정"}</strong></div><span className="identity-separator" /><div><small>우선순위</small><strong>P{issue.priority}</strong></div><span className="identity-separator" /><div><small>차단</small><strong>{issue.openBlockerCount}개</strong></div></div>
    <div className="detail-tabs" role="tablist"><button type="button" className={tab === "overview" ? "active" : ""} onClick={() => setTab("overview")}>개요</button><button type="button" className={tab === "meeting" ? "active" : ""} onClick={() => setTab("meeting")}>회의 <span>{activity.meetings.length}</span></button><button type="button" className={tab === "activity" ? "active" : ""} onClick={() => setTab("activity")}>활동 <span>{activity.comments.length + activity.checkpoints.length}</span></button><button type="button" className={tab === "technical" ? "active" : ""} onClick={() => setTab("technical")}>실행 기록</button></div>
    <main className="issue-tab-content">{tab === "overview" && <div className="overview-stack"><section className="shadcn-card"><div className="card-title"><h3>업무 내용</h3></div><p className="issue-description">{issue.description}</p><div className="property-grid"><div><small>목표</small><strong>{issue.goalTitle ?? "연결 없음"}</strong></div><div><small>마지막 실행</small><strong>{latestRun ? new Date(latestRun.startedAt).toLocaleString("ko-KR") : "없음"}</strong></div></div></section><section className="shadcn-card latest-report"><div className="card-title"><div><h3>최근 직원 보고</h3>{latestCheckpoint && <small>{new Date(latestCheckpoint.createdAt).toLocaleString("ko-KR")}</small>}</div><span className="report-pill">{latestCheckpoint ? "최신" : "대기"}</span></div>{latestCheckpoint ? <><OperationalReport content={latestCheckpoint.summary} /><div className="next-action"><strong>다음 할 일</strong><span>{latestCheckpoint.nextAction}</span>{latestCheckpoint.blockers.length > 0 && <span className="blocker-note">차단: {latestCheckpoint.blockers.join(" · ")}</span>}</div></> : <p className="empty">직원이 실행을 마치면 이곳에 판단과 다음 할 일이 표시됩니다.</p>}</section></div>}{tab === "meeting" && <MeetingTimeline meetings={activity.meetings} />}{tab === "activity" && <section className="shadcn-card activity-card"><div className="card-title"><h3>활동</h3><small>운영자 댓글과 직원 보고</small></div><form className="comment-form" onSubmit={(event) => { event.preventDefault(); void submitComment(); }}><textarea maxLength={5_000} placeholder="업무에 남길 지시, 질문, 판단을 작성하세요" value={comment} onChange={(event) => setComment(event.target.value)} /><button disabled={submitting || !comment.trim()}>{submitting ? "등록 중…" : "댓글 등록"}</button>{error && <p className="error">{error}</p>}</form><div className="activity-timeline">{[...activity.comments.map((item) => ({ ...item, kind: "comment" as const })), ...activity.checkpoints.map((item) => ({ ...item, kind: "report" as const }))].sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()).map((item) => <article key={`${item.kind}-${item.id}`} className={`timeline-item ${item.kind}`}><div className="timeline-meta"><strong>{item.kind === "comment" ? "운영자 댓글" : "직원 보고"}</strong><small>{new Date(item.createdAt).toLocaleString("ko-KR")}</small></div>{item.kind === "comment" ? <p>{item.bodyMarkdown}</p> : <><OperationalReport content={item.summary} /><small>다음: {item.nextAction}</small></>}</article>)}{activity.comments.length + activity.checkpoints.length === 0 && <p className="empty">아직 남겨진 활동이 없습니다.</p>}</div></section>}{tab === "technical" && <section className="shadcn-card technical-card"><div className="card-title"><h3>실행 및 검증 기록</h3><small>운영 판단과 분리된 기술 정보</small></div><div className="technical-record-grid"><section><h3>실행 계약</h3>{activity.executionContracts.map((contract) => <p key={contract.executionContractRevision}>r{contract.executionContractRevision} · {deliveryModeLabel(contract.deliveryMode)} · {contract.riskClass}</p>)}</section><section><h3>검증</h3>{activity.verificationRuns.map((run) => <p key={run.id}>{run.source} · {run.outcome} · {verificationTargetLabel(run.verificationTargetKind)}</p>)}{activity.verificationRuns.length === 0 && <p>등록 verifier 실행 기록이 없습니다.</p>}</section></div></section>}</main>
  </div>;
}

function GoalTimelineCard({ goal }: { goal: Goal }): ReactElement {
  const [timeline, setTimeline] = useState<GoalTimeline | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!open || timeline) return; void get<GoalTimeline>(`/api/goals/${goal.id}/timeline`).then(setTimeline).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "실행 현황을 읽지 못했습니다.")); }, [goal.id, open, timeline]);
  return <article><span className={`badge ${goal.status}`}>{goal.status}</span><strong>{goal.title}</strong><p>{goal.description}</p><small>책임: {goal.ownerName ?? "미지정"} · Issue {goal.doneIssueCount}/{goal.issueCount} · 증거 {goal.workProductCount}건</small><small>달성 기준: {goal.acceptanceCriteria.join(" · ")}</small><button className="secondary" onClick={() => setOpen((value) => !value)}>{open ? "실행 현황 닫기" : "실행 현황"}</button>{open && <div className="goal-timeline">{error && <p className="error">{error}</p>}{!timeline && !error && <p className="empty">실행 현황을 불러오는 중…</p>}{timeline?.issues.map((issue) => { const budget = timeline.budgets.find((item) => item.issueId === issue.id); const run = timeline.runs.find((item) => item.issueId === issue.id); return <p key={issue.id}><strong>{issue.identifier} · {issue.status}</strong> · {issue.assigneeName ?? "미배정"} · 다음 wake {issue.nextEligibleWakeAt ? new Date(issue.nextEligibleWakeAt).toLocaleString("ko-KR") : "없음"} · lease {issue.leaseExpiresAt ? new Date(issue.leaseExpiresAt).toLocaleString("ko-KR") : "없음"} · 검토 근거 {issue.reviewSourceVerificationRunId ? "있음" : "없음"} · 비용 {budget ? `${budget.reservedCents}/${budget.maxCostCents ?? 0}` : "없음"} · 최근 run {run ? `${run.status}${run.errorClass ? ` (${run.errorClass})` : ""}` : "없음"}</p>; })}{timeline?.issues.length === 0 && <p className="empty">연결된 Issue가 없습니다.</p>}</div>}</article>;
}
function Metric({ label, value }: { label: string; value: string }): ReactElement { return <article className="metric"><span>{label}</span><strong>{value}</strong></article>; }
function ProjectPipelineWorkspace({ projects, selectedProjectId, onSelectProject, onIssueOpen, canOperate, canApprove, onCreateProject }: { projects: Project[]; selectedProjectId: string | null; onSelectProject: (projectId: string) => void; onIssueOpen: (issueId: string) => void; canOperate: boolean; canApprove: boolean; onCreateProject: () => void }): ReactElement {
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? projects[0] ?? null;
  const [pipeline, setPipeline] = useState<ProjectPipeline | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qaDecision, setQaDecision] = useState("");
  const [savingQaDecision, setSavingQaDecision] = useState(false);
  useEffect(() => {
    if (!selectedProject) { setPipeline(null); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void get<ProjectPipeline>(`/api/projects/${selectedProject.id}/pipeline`)
      .then((result) => { if (!cancelled) setPipeline(result); })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : "프로젝트 실행 흐름을 읽지 못했습니다."); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [selectedProject?.id]);
  if (!selectedProject) return <section className="pipeline-empty"><strong>아직 프로젝트가 없습니다.</strong><p>프로젝트를 만들면 업무, 회의, 검증, 산출물의 흐름을 이 탭에서 연결해 봅니다.</p>{canOperate && <button onClick={onCreateProject}>프로젝트 추가</button>}</section>;
  return <section className="project-pipeline-layout">
    <aside className="project-rail" aria-label="프로젝트 선택"><div className="project-rail-head"><div><small>REPOSITORIES</small><h2>프로젝트</h2></div>{canOperate && <button className="secondary" onClick={onCreateProject}>추가</button>}</div><div className="project-rail-list">{projects.map((project) => <button key={project.id} type="button" className={`project-rail-item ${selectedProject.id === project.id ? "active" : ""}`} onClick={() => onSelectProject(project.id)}><span className={`pipeline-status ${project.status}`}>{project.status === "completed" ? "완료" : project.status === "active" ? "진행" : project.status}</span><strong>{project.name}</strong><small>{project.goalTitle ?? "목표 미연결"}</small></button>)}</div></aside>
    <div className="project-pipeline-main">
      <header className="pipeline-header"><div><span className="eyebrow">PROJECT PIPELINE · {selectedProject.engineProfile}</span><h2>{selectedProject.name}</h2><p>{selectedProject.description || "프로젝트 설명이 없습니다."}</p></div><span className={`pipeline-status ${selectedProject.status}`}>{selectedProject.status === "completed" ? "완료" : selectedProject.status === "active" ? "진행 중" : selectedProject.status}</span></header>
      {loading && !pipeline && <div className="pipeline-loading">실제 실행 이력을 읽는 중…</div>}
      {error && <div className="error">{error}</div>}
      {pipeline && <><section className="pipeline-summary" aria-label="프로젝트 실행 요약"><Metric label="Issue" value={String(pipeline.summary.issues)} /><Metric label="실행" value={String(pipeline.summary.runs)} /><Metric label="검증" value={String(pipeline.summary.verificationRuns)} /><Metric label="산출물" value={String(pipeline.summary.workProducts)} /><Metric label="회의" value={String(pipeline.summary.meetings)} /><Metric label="협업 전달" value={String(pipeline.summary.handoffs)} /></section><section className="pipeline-flow" aria-label="실제 실행 단계">{pipeline.stages.map((stage, index) => <article className={`pipeline-stage ${stage.status}`} key={stage.key}><div className="pipeline-stage-marker"><span>{String(index + 1).padStart(2, "0")}</span></div><div className="pipeline-stage-body"><header><div><small>{stage.status === "completed" ? "완료됨" : stage.status === "active" ? "진행 중" : stage.status === "blocked" ? "차단됨" : "대기"}</small><h3>{stage.label}</h3></div><span>{stage.issues.length}건</span></header><div className="pipeline-evidence"><span>실행 {stage.evidence.runs}</span><span>검증 {stage.evidence.passedVerificationRuns}/{stage.evidence.verificationRuns}</span><span>산출물 {stage.evidence.workProducts}</span>{stage.evidence.meetings > 0 && <span>회의 {stage.evidence.meetings}</span>}{stage.evidence.handoffs > 0 && <span>협업 {stage.evidence.handoffs}</span>}</div><div className="pipeline-issues">{stage.issues.map((issue) => <button type="button" key={issue.id} onClick={() => onIssueOpen(issue.id)}><span className={`issue-dot ${issue.status}`} /><div><strong>{issue.identifier} · {issue.title}</strong><small>{issue.assigneeName ?? "미배정"}{issue.assigneeRole ? ` · ${issue.assigneeRole}` : ""}</small></div><span className={`mini-status ${issue.latestVerificationOutcome ?? "none"}`}>{issue.latestVerificationOutcome === "passed" ? "검증 통과" : issue.latestVerificationOutcome ? `검증 ${issue.latestVerificationOutcome}` : "검증 없음"}</span></button>)}</div></div></article>)}</section>{pipeline.gameplayQa.applicable && <section className={`gameplay-gate ${pipeline.gameplayQa.status}`}><div><span className="gameplay-gate-kicker">QUALITY GATE · PLAYTEST</span><h3>게임 플레이 QA</h3><p>{pipeline.gameplayQa.message}</p></div><div className="gameplay-gate-status"><strong>{pipeline.gameplayQa.status === "missing" ? "미구성" : pipeline.gameplayQa.status === "completed" ? "완료" : pipeline.gameplayQa.status === "active" ? "진행 중" : pipeline.gameplayQa.status === "blocked" ? "차단됨" : "대기"}</strong><small>실제 조작 · 재미 관찰 · 재현 증거</small></div></section>}{pipeline.webUiQa.applicable && <section className={`gameplay-gate visual-qa-gate ${pipeline.webUiQa.status}`}><div><span className="gameplay-gate-kicker">QUALITY GATE · VISUAL</span><h3>웹 UI 품질 QA</h3><p>{pipeline.webUiQa.message}</p></div><div className="gameplay-gate-status"><strong>{pipeline.webUiQa.status === "passed" ? "통과" : pipeline.webUiQa.status === "blocked" ? "차단" : pipeline.webUiQa.status === "running" ? "진행 중" : "대기"}</strong><small>1440 · 768 · 390 · overflow · console</small></div></section>}</>}
      {pipeline?.gameplayQa.status === "needs_approval" && canApprove && <section className="gameplay-approval-card"><strong>사용자 수용 대기</strong><p>QA Issue의 독립 검증은 끝났습니다. 직접 플레이한 뒤 수용 근거를 남겨야 대표가 이 게임 Project를 완료 처리할 수 있습니다.</p><form onSubmit={(event) => { event.preventDefault(); if (qaDecision.trim().length < 10) { setError("플레이 QA 승인 근거를 10자 이상 입력하세요."); return; } setSavingQaDecision(true); setError(null); void post(`/api/projects/${selectedProject.id}/gameplay-qa/approve`, { decisionNote: qaDecision.trim() }).then(() => get<ProjectPipeline>(`/api/projects/${selectedProject.id}/pipeline`)).then((result) => { setPipeline(result); setQaDecision(""); }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "플레이 QA를 승인하지 못했습니다.")).finally(() => setSavingQaDecision(false)); }}><textarea required minLength={10} maxLength={2_000} placeholder="직접 플레이 후 수용한 이유와 남은 위험" value={qaDecision} onChange={(event) => setQaDecision(event.target.value)} /><button disabled={savingQaDecision}>{savingQaDecision ? "승인 중…" : "플레이 QA 수용"}</button></form></section>}
    </div>
  </section>;
}
function OperationalReport({ content }: { content: string }): ReactElement {
  const sections = ["결론", "확인한 사실", "다음 판단", "제한 사항"].map((title) => {
    const match = new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |$)`, "m").exec(content);
    return { title, body: match?.[1]?.trim() ?? "" };
  }).filter((section) => section.body.length > 0);
  if (sections.length === 0) return <p>{content}</p>;
  return <div className="operational-report">{sections.map((section) => <section key={section.title}><span>{section.title}</span><p>{section.body}</p></section>)}</div>;
}
function MeetingTimeline({ meetings }: { meetings: Meeting[] }): ReactElement {
  const labels = { proposal: "제안", review: "독립 검토", objection: "이견", recommendation: "권고" } as const;
  if (!meetings.length) return <section className="shadcn-card"><p className="empty">직원 협업 요청이 대표에게 전달되면 안건과 의견이 이곳에 기록됩니다.</p></section>;
  return <div className="meeting-stack">{meetings.map((meeting) => <section className="shadcn-card meeting-card" key={meeting.id}><div className="card-title"><div><h3>안건</h3><small>{new Date(meeting.createdAt).toLocaleString("ko-KR")}</small></div><span className={`meeting-status ${meeting.status}`}>{meeting.status === "decided" ? "대표 결정" : meeting.status === "needs_approval" ? "사용자 승인 필요" : "의견 수집 중"}</span></div><p className="meeting-agenda">{meeting.agenda}</p><div className="meeting-contributions">{meeting.contributions.map((entry) => <article key={entry.id}><div><strong>{entry.agentName}</strong><span>{labels[entry.kind]}</span><small>신뢰도 {entry.confidence}%</small></div><OperationalReport content={entry.bodyMarkdown} /></article>)}</div>{meeting.decisionMarkdown && <div className="meeting-decision"><strong>대표 결정</strong><OperationalReport content={meeting.decisionMarkdown} /><small>근거: {meeting.decisionReason}</small></div>}</section>)}</div>;
}
function TabButton({ view, label, activeView, onChange, count }: { view: WorkspaceView; label: string; activeView: WorkspaceView; onChange: (view: WorkspaceView) => void; count?: number }): ReactElement { return <button type="button" className={`workspace-tab ${activeView === view ? "active" : ""}`} aria-current={activeView === view ? "page" : undefined} onClick={() => onChange(view)}>{label}{count !== undefined && <span>{count}</span>}</button>; }
function Panel({ title, action, children }: { title: string; action: ReactNode; children: ReactNode }): ReactElement { return <article className="panel"><div className="panel-head"><h2>{title}</h2><div>{action}</div></div>{children}</article>; }

function CommandPanel({ agents, onCreated }: { agents: Agent[]; onCreated: () => Promise<void> }): ReactElement {
  const [instruction, setInstruction] = useState(""); const [isPlanning, setIsPlanning] = useState(false); const [result, setResult] = useState<CompanyCommandResult | null>(null); const [error, setError] = useState<string | null>(null);
  const submit = async (): Promise<void> => { setIsPlanning(true); setError(null); setResult(null); try { const response = await apiFetch("/api/commands", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ instruction }) }); if (!response.ok) throw await responseError(response); const created = await response.json() as CompanyCommandResult; setResult(created); setInstruction(""); await onCreated(); } catch (reason) { setError(reason instanceof Error ? reason.message : "지시를 계획으로 만들지 못했습니다."); } finally { setIsPlanning(false); } };
  return <section className="command-panel"><div className="panel-head"><h2>빠른 지시</h2><small>활성 직원 {agents.length}명</small></div><form onSubmit={(event) => { event.preventDefault(); void submit(); }}><textarea required minLength={10} maxLength={5_000} placeholder="목표와 첫 업무를 지시하세요. 예: 신규 고객 확보 계획을 세우고 첫 조사 업무를 맡겨." value={instruction} onChange={(event) => setInstruction(event.target.value)} /><div className="command-footer"><small>계획은 저위험 조사·계약으로만 생성됩니다.</small><button disabled={isPlanning}>{isPlanning ? "계획 중…" : "지시 실행"}</button></div>{error && <p className="error">{error}</p>}{result && <p className="command-result"><strong>{result.goal.title}</strong> · {result.issue.identifier} {result.issue.title}</p>}</form></section>;
}

function IssueBoard({ issues, capabilities, onActivity, onCriteria, onContract, onAction }: { issues: Issue[]; capabilities: RoleCapabilities; onActivity: (issue: Issue) => void; onCriteria: (issue: Issue) => void; onContract: (issue: Issue) => void; onAction: IssueActionRunner }): ReactElement {
  const columns: readonly { key: string; title: string; hint: string; statuses: readonly string[] }[] = [
    { key: "todo", title: "대기", hint: "시작 준비", statuses: ["todo"] },
    { key: "in_progress", title: "진행", hint: "직원이 처리 중", statuses: ["in_progress"] },
    { key: "in_review", title: "검토", hint: "완료 판단 대기", statuses: ["in_review"] },
    { key: "blocked", title: "주의", hint: "차단 또는 보류", statuses: ["blocked", "failed", "paused"] },
    { key: "done", title: "완료", hint: "보관된 결과", statuses: ["done", "cancelled"] }
  ];
  if (issues.length === 0) return <section className="board-empty"><span className="board-empty-mark">01</span><div><strong>아직 배정된 업무가 없습니다</strong><p>위의 빠른 지시로 목표를 말하거나, 업무 추가에서 담당자와 완료 기준을 지정하세요.</p></div></section>;
  const visibleColumns = columns.filter((column) => column.key !== "done" || issues.some((issue) => column.statuses.includes(issue.status)));
  return <div className={`issue-board columns-${visibleColumns.length}`}>{visibleColumns.map((column) => { const items = issues.filter((issue) => column.statuses.includes(issue.status)); return <section className={`issue-column issue-column-${column.key}`} key={column.key}><div className="issue-column-head"><div><strong>{column.title}</strong><small>{column.hint}</small></div><span>{items.length}</span></div><div className="issue-cards">{items.map((issue) => <IssueBoardCard key={issue.id} issue={issue} capabilities={capabilities} onActivity={onActivity} onCriteria={onCriteria} onContract={onContract} onAction={onAction} />)}{items.length === 0 && <p className="board-column-empty">업무 없음</p>}</div></section>; })}</div>;
}

function IssueBoardCard({ issue, capabilities, onActivity, onCriteria, onContract, onAction }: { issue: Issue; capabilities: RoleCapabilities; onActivity: (issue: Issue) => void; onCriteria: (issue: Issue) => void; onContract: (issue: Issue) => void; onAction: IssueActionRunner }): ReactElement {
  const assignee = issue.assigneeName ?? "미배정";
  const initials = assignee.slice(0, 2).toLocaleUpperCase("ko");
  const context = issue.projectName ?? issue.goalTitle ?? "연결된 프로젝트 없음";
  return <article className={`issue-card issue-status-${issue.status}`}><button type="button" className="issue-card-summary" onClick={() => onActivity(issue)}><div className="issue-card-kicker"><span>{issue.identifier}</span><span className="priority">P{issue.priority}</span></div><strong>{issue.title}</strong><p>{context}</p></button><div className="issue-card-meta"><span className="assignee"><b aria-hidden="true">{initials}</b>{assignee}</span>{issue.openBlockerCount > 0 ? <span className="issue-alert">차단 {issue.openBlockerCount}</span> : <span className={issue.executionReady ? "issue-ready" : "issue-muted"}>{issue.executionReady ? "실행 준비" : "계약 확인"}</span>}</div><div className="issue-card-controls"><button className="secondary" onClick={() => onActivity(issue)}>상세</button>{capabilities.canOperate && isIssueConfigurationEditable(issue) && <><button className="secondary" onClick={() => onCriteria(issue)}>기준</button><button className="secondary" onClick={() => onContract(issue)}>계약</button></>}{capabilities.canOperate && (issue.status === "blocked" || issue.status === "failed" || issue.status === "paused") && <button className="secondary" onClick={() => void resumeIssue(issue, onAction)}>재개</button>}{capabilities.canOperate && issue.status !== "done" && issue.status !== "paused" && issue.status !== "cancelled" && <button className="secondary" onClick={() => void pauseIssue(issue, onAction)}>보류</button>}{capabilities.canReview && issue.status === "in_review" && <button onClick={() => void reviewIssue(issue, "approve", onAction)}>승인</button>}</div></article>;
}

function EmployeeStatusPanel({ agents, issues, runs, policies, canManageAgents, onPrompt, onPolicy }: { agents: Agent[]; issues: Issue[]; runs: Run[]; policies: AgentPolicy[]; handoffs: CollaborationHandoff[]; canManageAgents: boolean; onPrompt: (agent: AgentPolicy | null) => void; onPolicy: (agent: AgentPolicy | null) => void }): ReactElement {
  return <div className="agent-list">{agents.map((agent) => { const policy = policies.find((item) => item.id === agent.id) ?? null; const issue = issues.find((item) => item.assigneeName === agent.name && !["done", "paused", "cancelled"].includes(item.status)); const run = runs.find((item) => item.agentId === agent.id); const state = issue?.status === "blocked" || run?.status === "failed" ? "blocked" : issue?.status === "in_progress" || run?.status === "started" ? "in_progress" : agent.status; const detail = issue ? `${issue.identifier} · ${issue.title}` : "배정된 업무 없음"; return <article className="agent employee-status" key={agent.id}><div><div className="employee-heading"><strong>{agent.name}</strong><span className={`badge ${state}`}>{state === "in_progress" ? "진행 중" : state === "blocked" ? "차단됨" : "대기"}</span></div><span>{agent.role}</span><p>{detail}</p></div>{canManageAgents && <div className="employee-actions"><button className="secondary" onClick={() => onPrompt(policy)}>프롬프트</button><button className="secondary" onClick={() => onPolicy(policy)}>정책</button></div>}</article>; })}</div>;
}

function CollaborationPanel({ handoffs, canOperate, onChanged }: { handoffs: CollaborationHandoff[]; canOperate: boolean; onChanged: () => Promise<void> }): ReactElement {
  const labels: Record<CollaborationHandoff["kind"], string> = { review: "검토", reuse: "재사용", consultation: "자문" };
  const update = async (id: string, status: "accepted" | "completed" | "cancelled"): Promise<void> => { await patch(`/api/collaboration-handoffs/${id}`, { status }); await onChanged(); };
  return <div className="proposal-list">{handoffs.map((handoff) => <article key={handoff.id}><span className={`badge ${handoff.status}`}>{handoff.status}</span>{handoff.inboxStatus && <span className={`badge ${handoff.inboxStatus}`}>Inbox: {handoff.inboxStatus}</span>}<strong>{handoff.fromAgentName} → {handoff.toAgentName} · {labels[handoff.kind]}</strong><p>{handoff.issueIdentifier} · {handoff.issueTitle}<br />{handoff.message}</p><small>전달 산출물: {handoff.workProductTitles.join(" · ") || "아직 기록된 산출물 없음"}</small>{canOperate && ["pending", "accepted"].includes(handoff.status) && <div className="actions">{handoff.status === "pending" && <button className="secondary" onClick={() => void update(handoff.id, "accepted")}>수락 처리</button>}<button onClick={() => void update(handoff.id, "completed")}>완료 처리</button><button className="secondary" onClick={() => void update(handoff.id, "cancelled")}>취소</button></div>}</article>)}{handoffs.length === 0 && <p className="empty">협업 요청이 없습니다. 산출물 검토, Skill 재사용, 전문 자문을 직원에게 요청하세요.</p>}</div>;
}

function SkillCatalogPanel({ skills, capabilities, onAssign, onApprove, onPropose }: { skills: Skill[]; capabilities: RoleCapabilities; onAssign: (skill: Skill) => void; onApprove: (id: string) => void; onPropose: () => void }): ReactElement {
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<"all" | "curated" | "local">("all");
  const visible = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase("ko");
    return skills.filter((skill) => {
      const curated = skill.source === "import";
      if (source === "curated" && !curated) return false;
      if (source === "local" && curated) return false;
      return !keyword || [skill.title, skill.description, skill.objective ?? "", ...(skill.recommendedRoles ?? [])].join(" ").toLocaleLowerCase("ko").includes(keyword);
    });
  }, [query, skills, source]);
  return <Panel title="스킬 카탈로그" action={capabilities.canProposeSkill ? <button onClick={onPropose}>스킬 제안</button> : null}>
    <div className="template-filters"><input placeholder="스킬·목표·추천 역할 검색" value={query} onChange={(event) => setQuery(event.target.value)} /><select value={source} onChange={(event) => setSource(event.target.value as "all" | "curated" | "local")}><option value="all">전체 스킬</option><option value="curated">검증 큐레이션</option><option value="local">회사 작성</option></select></div>
    <small>외부 스킬은 출처·라이선스·고정 revision·수락 기준을 확인한 뒤에만 직원 prompt에 배정됩니다.</small>
    <div className="wiki-grid">{visible.map((skill) => <article key={skill.id}><span className={`badge ${skill.status}`}>{skill.source === "import" ? "검증 큐레이션" : skill.status}</span><strong>{skill.title}</strong><p>{skill.objective ?? skill.description}</p>{skill.recommendedRoles?.length ? <small>추천 역할: {skill.recommendedRoles.join(" · ")}</small> : null}{skill.acceptanceCriteria?.length ? <small>수락 기준: {skill.acceptanceCriteria.length}개 · 검증: {skill.verificationPlan?.length ?? 0}개</small> : null}{skill.originName ? <small>{skill.originName} · {skill.licenseSpdx ?? "라이선스 확인 필요"} · {skill.originRevision?.slice(0, 12)}</small> : null}{skill.selectionReason ? <small>선정 이유: {skill.selectionReason}</small> : null}{skill.status === "pending" && capabilities.canApprove && <div className="actions"><button onClick={() => onApprove(skill.id)}>승인</button></div>}{skill.status === "approved" && capabilities.canAssignSkill && <div className="actions"><button className="secondary" onClick={() => onAssign(skill)}>직원 배정</button></div>}</article>)}{visible.length === 0 && <p className="empty">조건에 맞는 스킬이 없습니다.</p>}</div>
  </Panel>;
}

function CollaborationHandoffModal({ agents, issues, onClose, onCreated }: { agents: Agent[]; issues: Issue[]; onClose: () => void; onCreated: () => Promise<void> }): ReactElement {
  const [form, setForm] = useState({ issueId: issues[0]?.id ?? "", fromAgentId: agents[0]?.id ?? "", toAgentId: agents[1]?.id ?? "", kind: "review" as CollaborationHandoff["kind"], message: "" }); const [error, setError] = useState<string | null>(null);
  const submit = async (): Promise<void> => { try { if (form.fromAgentId === form.toAgentId) throw new Error("요청 직원과 수신 직원은 달라야 합니다."); await post("/api/collaboration-handoffs", form); await onCreated(); onClose(); } catch (reason) { setError(reason instanceof Error ? reason.message : "협업 요청을 만들지 못했습니다."); } };
  return <Dialog title="직원 간 협업 요청" onClose={onClose}><p>직원 역할은 유지한 채, 관련 Issue의 산출물을 다른 전문 역할이 검토·재사용·자문하도록 연결합니다.</p><form onSubmit={(event) => { event.preventDefault(); void submit(); }}><select required value={form.issueId} onChange={(event) => setForm({ ...form, issueId: event.target.value })}>{issues.map((issue) => <option key={issue.id} value={issue.id}>{issue.identifier} · {issue.title}</option>)}</select><select required value={form.fromAgentId} onChange={(event) => setForm({ ...form, fromAgentId: event.target.value })}>{agents.map((agent) => <option key={agent.id} value={agent.id}>요청: {agent.name} · {agent.role}</option>)}</select><select required value={form.toAgentId} onChange={(event) => setForm({ ...form, toAgentId: event.target.value })}>{agents.map((agent) => <option key={agent.id} value={agent.id}>수신: {agent.name} · {agent.role}</option>)}</select><select value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value as CollaborationHandoff["kind"] })}><option value="review">산출물 검토</option><option value="reuse">지식·Skill 재사용</option><option value="consultation">전문 자문</option></select><textarea required minLength={3} maxLength={2_000} placeholder="무엇을 어떤 역할 관점에서 검토·재사용·자문할지 작성" value={form.message} onChange={(event) => setForm({ ...form, message: event.target.value })} />{error && <p className="error">{error}</p>}<button disabled={!form.issueId || !form.fromAgentId || !form.toAgentId}>협업 요청 생성</button></form></Dialog>;
}

function HireAgentModal({ templates, onClose, onCreated }: { templates: AgencyAgentTemplate[]; onClose: () => void; onCreated: () => Promise<void> }): ReactElement {
  const [templateSlug, setTemplateSlug] = useState(templates[0]?.slug ?? ""); const [name, setName] = useState(""); const [slugValue, setSlugValue] = useState(""); const [query, setQuery] = useState(""); const [division, setDivision] = useState("all"); const [error, setError] = useState<string | null>(null);
  const divisions = useMemo(() => [...new Map(templates.map((template) => [template.division, template.divisionLabel])).entries()].sort((left, right) => left[1].localeCompare(right[1], "ko")), [templates]);
  const visibleTemplates = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase("ko");
    return templates.filter((template) => (division === "all" || template.division === division) && (!keyword || [template.name, template.description, template.koreanDescription, template.divisionLabel, ...template.capabilities].join(" ").toLocaleLowerCase("ko").includes(keyword)));
  }, [division, query, templates]);
  const selected = templates.find((template) => template.slug === templateSlug);
  const selectTemplate = (next: string): void => { const template = templates.find((item) => item.slug === next); setTemplateSlug(next); if (template) { setName(template.name); setSlugValue(template.slug.split("/").at(-1)?.replace(/^(engineering|marketing|product|sales|research|design|testing|security)-/, "") ?? ""); } };
  const hire = async (): Promise<void> => { try { setError(null); await post("/api/agents", { slug: slugValue.trim(), name: name.trim(), templateSlug, runtimeType: "codex_cli", model: "gpt-5.3-codex-spark" }); await onCreated(); onClose(); } catch (reason) { setError(reason instanceof Error ? reason.message : "직원을 고용하지 못했습니다."); } };
  return <Dialog title="Agency Agents 직원 고용" onClose={onClose}><p>역할을 검색하고 핵심 역량을 비교해 고르세요. 선택한 원본 프롬프트는 이 직원의 활성 v1 프로필로 고정됩니다.</p><form onSubmit={(event) => { event.preventDefault(); void hire(); }}><div className="template-filters"><input placeholder="역할·역량 검색 (예: React, 보안, 캠페인)" value={query} onChange={(event) => setQuery(event.target.value)} /><select value={division} onChange={(event) => setDivision(event.target.value)}><option value="all">전체 부서 · {templates.length}개</option>{divisions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div><small>{visibleTemplates.length}개 역할 표시</small><div className="template-catalog">{visibleTemplates.map((template) => <button type="button" key={template.slug} className={`template-card ${template.slug === templateSlug ? "selected" : ""}`} onClick={() => selectTemplate(template.slug)}><span className="badge">{template.divisionLabel}</span><strong>{template.name}</strong><p>{template.koreanDescription}</p><div className="capability-tags">{template.capabilities.map((capability) => <span key={capability}>{capability}</span>)}</div></button>)}{visibleTemplates.length === 0 && <p className="empty">일치하는 역할이 없습니다. 다른 검색어나 부서를 선택하세요.</p>}</div>{selected && <section className="selected-template"><strong>선택: {selected.name}</strong><p>{selected.koreanDescription}</p><small>프롬프트 기반 핵심 역량: {selected.capabilities.join(" · ")}</small><small>실제 자동 실행 도구: filesystem만 기본 허용됩니다. Git·테스트 등은 고용 후 정책과 Issue 계약에서 별도로 허용해야 합니다.</small></section>}<input required placeholder="직원 표시 이름" value={name} onChange={(event) => setName(event.target.value)} /><input required pattern="[a-z0-9][a-z0-9-]{1,80}" placeholder="직원 slug" value={slugValue} onChange={(event) => setSlugValue(event.target.value)} /><small>기본 Runtime: Codex CLI · gpt-5.3-codex-spark. 고용 뒤 정책에서 변경할 수 있습니다.</small>{error && <p className="error">{error}</p>}<button disabled={!selected}>선택한 직원 고용</button></form></Dialog>;
}

function GoalModal({ agents, onClose, onCreated }: { agents: Agent[]; onClose: () => void; onCreated: () => Promise<void> }): ReactElement { const [form, setForm] = useState({ title: "", description: "", criteria: "", ownerAgentId: agents[0]?.id ?? "" }); return <Dialog title="회사 목표" onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); void post("/api/goals", { title: form.title, description: form.description, acceptanceCriteria: form.criteria.split("\n").map((item) => item.trim()).filter(Boolean), ownerAgentId: form.ownerAgentId || null, parentGoalId: null, targetAt: null }).then(onCreated).then(onClose); }}><input required placeholder="달성할 결과" value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /><textarea required placeholder="왜, 무엇을 검증해야 하는지" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /><textarea required placeholder="달성 기준 (줄마다 하나)" value={form.criteria} onChange={(event) => setForm({ ...form, criteria: event.target.value })} /><select value={form.ownerAgentId} onChange={(event) => setForm({ ...form, ownerAgentId: event.target.value })}>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select><button>목표 생성</button></form></Dialog>; }
function ProjectModal({ goals, onClose, onCreated }: { goals: Goal[]; onClose: () => void; onCreated: () => Promise<void> }): ReactElement {
  const [form, setForm] = useState({ name: "", slug: "", description: "", goalId: goals[0]?.id ?? "", deliveryProfile: "web_app" as Project["deliveryProfile"], engineProfile: "auto" as Project["engineProfile"], workspaceRootKey: "", workspaceRelativePath: "" });
  const submit = (): void => {
    const rootKey = form.workspaceRootKey.trim();
    const relativePath = form.workspaceRelativePath.trim();
    const { workspaceRootKey: _workspaceRootKey, workspaceRelativePath: _workspaceRelativePath, ...project } = form;
    void post("/api/projects", {
      ...project,
      goalId: form.goalId || null,
      workspace: rootKey || relativePath ? { rootKey, relativePath } : null
    }).then(onCreated).then(onClose);
  };
  return <Dialog title="프로젝트" onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); submit(); }}><input required placeholder="프로젝트 이름" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /><input required placeholder="slug" value={form.slug} onChange={(event) => setForm({ ...form, slug: event.target.value })} /><textarea placeholder="프로젝트 설명" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /><select value={form.goalId} onChange={(event) => setForm({ ...form, goalId: event.target.value })}>{goals.map((goal) => <option key={goal.id} value={goal.id}>{goal.title}</option>)}</select><fieldset><legend>납품 품질 프로필</legend><select value={form.deliveryProfile} onChange={(event) => setForm({ ...form, deliveryProfile: event.target.value as Project["deliveryProfile"] })}><option value="web_app">웹 앱 · 독립 UI 시각 QA</option><option value="web_game">웹 게임 · 플레이·UI QA</option><option value="standard">일반 · 추가 QA 게이트 없음</option></select><small>웹 앱은 1440·768·390 실제 캡처, console 오류, 가로 overflow를 독립 Reviewer가 검증합니다.</small></fieldset><fieldset><legend>게임 엔진 프로필</legend><select value={form.engineProfile} onChange={(event) => setForm({ ...form, engineProfile: event.target.value as Project["engineProfile"] })}><option value="auto">대표·Game Designer가 기술 계획으로 결정</option><option value="vanilla_canvas">Vanilla Canvas · 작은 2D 게임</option><option value="phaser_2d">Phaser 2D · 기본 웹게임</option><option value="godot_2d">Godot 2D · 다중 플랫폼</option><option value="unity_3d">Unity 3D · 별도 빌드 파이프라인</option></select><small>선택값은 프로젝트 담당 직원의 prompt에 고정됩니다. auto면 Game Designer가 `docs/game-technical-plan.md`에 결정을 기록해야 합니다.</small></fieldset><fieldset><legend>논리 workspace (선택)</legend><input placeholder="rootKey (예: agents)" value={form.workspaceRootKey} onChange={(event) => setForm({ ...form, workspaceRootKey: event.target.value })} /><input placeholder="relativePath (예: lin/workspace)" value={form.workspaceRelativePath} onChange={(event) => setForm({ ...form, workspaceRelativePath: event.target.value })} /><small>두 값이 모두 비어 있으면 담당 Agent의 workspace를 사용합니다.</small></fieldset><button>프로젝트 생성</button></form></Dialog>;
}
function IssueModal({ goals, projects, agents, onClose, onCreated }: { goals: Goal[]; projects: Project[]; agents: AgentExecutionProfile[]; onClose: () => void; onCreated: () => Promise<void> }): ReactElement {
  const initialAgent = agents[0];
  const [form, setForm] = useState({ title: "", description: "", criteria: "", goalId: goals[0]?.id ?? "", projectId: projects[0]?.id ?? "", assigneeAgentId: initialAgent?.id ?? "", priority: 3, includePaths: ".", excludePaths: "", scopeSummary: "읽기 전용으로 현재 workspace를 조사하고, 범위 밖 변경이나 외부 행동은 수행하지 않는다.", allowedTools: automaticExecutionTools(initialAgent?.allowedTools ?? []), deliveryMode: "evidence_only" as DeliveryMode, riskClass: "low" as IssueExecutionContract["riskClass"], maxIterations: 2, maxRuntimeSeconds: 300, maxCostCents: 100, maxFailures: 1, maxExternalActions: 0, rollbackStrategy: "not_applicable" as IssueExecutionContract["rollbackPlan"]["strategy"], rollbackInstructions: "읽기 전용 조사이므로 변경 사항이 없다.", escalationOwner: "R2Studio 운영자" });
  const [error, setError] = useState<string | null>(null);
  const selectedAgent = agents.find((agent) => agent.id === form.assigneeAgentId);
  const selectedProject = projects.find((project) => project.id === form.projectId);
  const availableTools = executionTools(selectedAgent?.allowedTools ?? []);
  const workspaceReady = Boolean(selectedAgent?.workspaceConfigured || (selectedProject?.workspaceRootKey && selectedProject.workspaceRelativePath));
  const toggleTool = (tool: ExecutionTool): void => setForm({ ...form, allowedTools: form.allowedTools.includes(tool) ? form.allowedTools.filter((item) => item !== tool) : [...form.allowedTools, tool] });
  const submit = async (): Promise<void> => {
    if (!selectedAgent) {
      setError("실행할 담당 Agent를 선택하세요.");
      return;
    }
    if (!workspaceReady) {
      setError("Project 또는 담당 Agent의 logical workspace를 먼저 설정하세요.");
      return;
    }
    if (form.allowedTools.length === 0) {
      setError("담당 Agent에 자동 실행 가능한 허용 도구가 없습니다.");
      return;
    }
    try {
      await post("/api/issues", {
        title: form.title,
        description: form.description,
        goalId: form.goalId || null,
        projectId: form.projectId || null,
        assigneeAgentId: form.assigneeAgentId || null,
        parentIssueId: null,
        priority: form.priority,
        acceptanceCriteria: parseIssueCriteria(form.criteria),
        executionContract: {
          scope: { includePaths: parseContractPaths(form.includePaths), excludePaths: parseContractPaths(form.excludePaths), summary: form.scopeSummary },
          allowedTools: form.allowedTools,
          deliveryMode: form.deliveryMode,
          riskClass: form.riskClass,
          budget: { maxIterations: form.maxIterations, maxRuntimeSeconds: form.maxRuntimeSeconds, maxCostCents: form.maxCostCents, maxFailures: form.maxFailures, maxExternalActions: form.maxExternalActions },
          stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
          rollbackPlan: { strategy: form.rollbackStrategy, instructions: form.rollbackInstructions },
          escalationOwner: form.escalationOwner
        }
      });
      await onCreated();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Issue를 생성하지 못했습니다.");
    }
  };
  return <Dialog title="Issue" onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); void submit(); }}><input required placeholder="무엇을 할까요?" value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /><textarea required placeholder="직원에게 전달할 지시를 자연어로 적으세요." value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /><textarea required placeholder="기대 결과를 한 줄로 적으세요. (예: 현재 구조와 위험을 정리한다)" value={form.criteria} onChange={(event) => setForm({ ...form, criteria: event.target.value })} /><small>일반 문장은 사람 검토 기준으로 처리합니다. `id | 설명 | verifierKey` 형식은 독립 verifier가 필요한 고급 업무에만 사용하세요. 허용 key: {issueVerifierKeys.join(", ")}</small><select value={form.goalId} onChange={(event) => setForm({ ...form, goalId: event.target.value })}>{goals.map((goal) => <option key={goal.id} value={goal.id}>{goal.title}</option>)}</select><select value={form.projectId} onChange={(event) => setForm({ ...form, projectId: event.target.value })}>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select><select value={form.assigneeAgentId} onChange={(event) => { const assigneeAgentId = event.target.value; const nextAgent = agents.find((agent) => agent.id === assigneeAgentId); setForm({ ...form, assigneeAgentId, allowedTools: automaticExecutionTools(nextAgent?.allowedTools ?? []) }); }}><option value="">담당 Agent 선택</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.role} · {agent.workspaceConfigured ? "workspace 준비" : "workspace 미설정"}</option>)}</select><details><summary>고급 실행 설정</summary><fieldset><legend>완료 산출 방식</legend><label><input type="radio" name="deliveryMode" checked={form.deliveryMode === "candidate_required"} onChange={() => setForm({ ...form, deliveryMode: "candidate_required" })} />후보 변경 필수</label><label><input type="radio" name="deliveryMode" checked={form.deliveryMode === "evidence_only"} onChange={() => setForm({ ...form, deliveryMode: "evidence_only" })} />변경 증거 비필수</label></fieldset><fieldset><legend>실행 범위와 도구</legend><textarea required placeholder="포함 경로" value={form.includePaths} onChange={(event) => setForm({ ...form, includePaths: event.target.value })} /><textarea placeholder="제외 경로" value={form.excludePaths} onChange={(event) => setForm({ ...form, excludePaths: event.target.value })} /><textarea required value={form.scopeSummary} onChange={(event) => setForm({ ...form, scopeSummary: event.target.value })} />{(["filesystem", "git", "test", "web"] as const).map((tool) => <label key={tool}><input type="checkbox" checked={form.allowedTools.includes(tool)} disabled={tool === "web" || !availableTools.includes(tool)} onChange={() => toggleTool(tool)} />{tool}</label>)}</fieldset></details>{error && <p className="error">{error}</p>}<button>Issue 생성</button></form></Dialog>;
}

function IssueCriteriaModal({ issue, onClose, onSaved }: { issue: Issue; onClose: () => void; onSaved: () => Promise<void> }): ReactElement {
  const [criteria, setCriteria] = useState(() => formatIssueCriteria(issue.criteria));
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = async (): Promise<void> => {
    try {
      const acceptanceCriteria = parseIssueCriteria(criteria);
      if (comment.trim().length < 3) {
        setError("변경 사유와 다음 검증 방법을 3자 이상 입력하세요.");
        return;
      }
      await put(`/api/issues/${issue.id}/acceptance-criteria`, { acceptanceCriteria, expectedStatusVersion: issue.statusVersion, comment });
      await onSaved();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "수락 기준 revision을 저장하지 못했습니다.");
    }
  };
  return <Dialog title={`${issue.identifier} 수락 기준 r${issue.criteriaRevision}`} onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); void submit(); }}><textarea required placeholder="criterion-id | 설명 | verifierKey | artifactPath(파일 verifier만)" value={criteria} onChange={(event) => setCriteria(event.target.value)} /><small>저장하면 기존 기준을 덮어쓰지 않고 새 criteria revision을 추가합니다. 명령 verifier는 3열, `workspace.file.v1`은 artifactPath를 포함한 4열입니다. legacy 기준에는 verifierKey를 새로 지정해야 자동 실행 대상이 됩니다. 허용 key: {issueVerifierKeys.join(", ")}</small><textarea required minLength={3} placeholder="변경 사유와 다음 검증 방법" value={comment} onChange={(event) => setComment(event.target.value)} />{error && <p className="error">{error}</p>}<button>수락 기준 revision 저장</button></form></Dialog>;
}

type IssueContractForm = {
  includePaths: string;
  excludePaths: string;
  scopeSummary: string;
  allowedTools: ExecutionTool[];
  deliveryMode: DeliveryMode | "";
  riskClass: IssueExecutionContract["riskClass"];
  maxIterations: number;
  maxRuntimeSeconds: number;
  maxCostCents: number;
  maxFailures: number;
  maxExternalActions: number;
  rollbackStrategy: IssueExecutionContract["rollbackPlan"]["strategy"];
  rollbackInstructions: string;
  escalationOwner: string;
};

function IssueContractModal({ issue, onClose, onSaved }: { issue: Issue; onClose: () => void; onSaved: () => Promise<void> }): ReactElement {
  const [form, setForm] = useState<IssueContractForm>(() => contractFormForIssue(issue));
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const toggleTool = (tool: ExecutionTool): void => setForm({ ...form, allowedTools: form.allowedTools.includes(tool) ? form.allowedTools.filter((item) => item !== tool) : [...form.allowedTools, tool] });
  const submit = async (): Promise<void> => {
    const includePaths = parseContractPaths(form.includePaths);
    const deliveryMode = form.deliveryMode;
    if (includePaths.length === 0 || form.allowedTools.length === 0) {
      setError("포함 경로와 허용 도구를 각각 한 개 이상 지정하세요.");
      return;
    }
    if (!deliveryMode) {
      setError("새 계약 revision에는 완료 산출 방식을 명시하세요.");
      return;
    }
    if (form.maxFailures > form.maxIterations) {
      setError("최대 실패는 최대 반복 이하로 지정하세요.");
      return;
    }
    if (comment.trim().length < 3) {
      setError("변경 사유와 다음 검증 방법을 3자 이상 입력하세요.");
      return;
    }
    try {
      await put(`/api/issues/${issue.id}/execution-contract`, {
        expectedStatusVersion: issue.statusVersion,
        comment,
        executionContract: {
          scope: { includePaths, excludePaths: parseContractPaths(form.excludePaths), summary: form.scopeSummary },
          allowedTools: form.allowedTools,
          deliveryMode,
          riskClass: form.riskClass,
          budget: { maxIterations: form.maxIterations, maxRuntimeSeconds: form.maxRuntimeSeconds, maxCostCents: form.maxCostCents, maxFailures: form.maxFailures, maxExternalActions: form.maxExternalActions },
          stopConditions: { stopOnScopeViolation: true, stopOnSensitiveInput: true, stopOnApprovalRequired: true, stopOnVerifierConflict: true },
          rollbackPlan: { strategy: form.rollbackStrategy, instructions: form.rollbackInstructions },
          escalationOwner: form.escalationOwner
        }
      });
      await onSaved();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "실행 계약 revision을 저장하지 못했습니다.");
    }
  };
  return (
    <Dialog title={`${issue.identifier} 실행 계약 r${issue.executionContractRevision ?? 0}`} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <fieldset>
          <legend>완료 산출 방식</legend>
          <label><input type="radio" name="deliveryMode" checked={form.deliveryMode === "candidate_required"} onChange={() => setForm({ ...form, deliveryMode: "candidate_required" })} />후보 변경 필수</label>
          <small>후보 workspace의 sealed receipt와 verifier PASS가 없으면 검토로 진행하지 않습니다.</small>
          <label><input type="radio" name="deliveryMode" checked={form.deliveryMode === "evidence_only"} onChange={() => setForm({ ...form, deliveryMode: "evidence_only" })} />변경 증거 비필수</label>
          {!form.deliveryMode && <small>레거시 계약입니다. 새 revision을 저장하려면 완료 산출 방식을 명시하세요.</small>}
        </fieldset>
        <fieldset>
          <legend>실행 범위와 도구</legend>
          <textarea required placeholder="포함 경로 (한 줄에 하나)" value={form.includePaths} onChange={(event) => setForm({ ...form, includePaths: event.target.value })} />
          <textarea placeholder="제외 경로 (한 줄에 하나)" value={form.excludePaths} onChange={(event) => setForm({ ...form, excludePaths: event.target.value })} />
          <textarea required minLength={10} placeholder="범위와 금지 변경의 이유" value={form.scopeSummary} onChange={(event) => setForm({ ...form, scopeSummary: event.target.value })} />
          {(["filesystem", "git", "test", "web"] as const).map((tool) => <label key={tool}><input type="checkbox" checked={form.allowedTools.includes(tool)} onChange={() => toggleTool(tool)} />{tool}{tool === "web" ? " (현재 자동 실행 차단)" : ""}</label>)}
          <small>high, web, 0보다 큰 external action 예산은 현재 Worker가 fail-closed합니다.</small>
        </fieldset>
        <fieldset>
          <legend>위험도와 예산</legend>
          <select value={form.riskClass} onChange={(event) => setForm({ ...form, riskClass: event.target.value as IssueExecutionContract["riskClass"] })}><option value="low">low</option><option value="medium">medium</option><option value="high">high</option></select>
          <label>최대 반복<input type="number" min="1" max="100" value={form.maxIterations} onChange={(event) => setForm({ ...form, maxIterations: Number(event.target.value) })} /></label>
          <label>실행당 최대 초<input type="number" min="30" max="7200" value={form.maxRuntimeSeconds} onChange={(event) => setForm({ ...form, maxRuntimeSeconds: Number(event.target.value) })} /></label>
          <label>최대 추정 비용(cent)<input type="number" min="0" value={form.maxCostCents} onChange={(event) => setForm({ ...form, maxCostCents: Number(event.target.value) })} /></label>
          <label>최대 실패<input type="number" min="1" max={form.maxIterations} value={form.maxFailures} onChange={(event) => setForm({ ...form, maxFailures: Number(event.target.value) })} /></label>
          <label>외부 action 최대 수<input type="number" min="0" value={form.maxExternalActions} onChange={(event) => setForm({ ...form, maxExternalActions: Number(event.target.value) })} /></label>
        </fieldset>
        <fieldset>
          <legend>Rollback과 escalation</legend>
          <select value={form.rollbackStrategy} onChange={(event) => setForm({ ...form, rollbackStrategy: event.target.value as IssueExecutionContract["rollbackPlan"]["strategy"] })}><option value="git_revert">git_revert</option><option value="manual">manual</option><option value="not_applicable">not_applicable</option></select>
          <textarea required minLength={3} placeholder="실패 시 되돌리는 구체적 절차" value={form.rollbackInstructions} onChange={(event) => setForm({ ...form, rollbackInstructions: event.target.value })} />
          <input required minLength={3} placeholder="Escalation 책임자 또는 팀" value={form.escalationOwner} onChange={(event) => setForm({ ...form, escalationOwner: event.target.value })} />
        </fieldset>
        <textarea required minLength={3} placeholder="변경 사유와 다음 검증 방법" value={comment} onChange={(event) => setComment(event.target.value)} />
        {error && <p className="error">{error}</p>}
        <button>실행 계약 revision 저장</button>
      </form>
    </Dialog>
  );
}

function isExecutionTool(value: string): value is ExecutionTool { return ["filesystem", "git", "test", "web"].includes(value); }
function executionTools(values: readonly string[]): ExecutionTool[] { return values.filter(isExecutionTool); }
function automaticExecutionTools(values: readonly string[]): ExecutionTool[] { return executionTools(values).includes("filesystem") ? ["filesystem"] : []; }
function parseContractPaths(value: string): string[] { return value.split("\n").map((path) => path.trim()).filter(Boolean); }
function isIssueConfigurationEditable(issue: Issue): boolean { return issue.status === "todo" || issue.status === "blocked" || issue.status === "failed"; }
function formatIssueCriteria(criteria: readonly IssueCriterion[]): string { return criteria.map((criterion) => { const base = `${criterion.id} | ${criterion.description} | ${criterion.verifierKey ?? ""}`; return criterion.verifierKey === "workspace.file.v1" ? `${base} | ${String(criterion.verifierConfig.artifactPath ?? "")}` : base; }).join("\n"); }
function contractFormForIssue(issue: Issue): IssueContractForm {
  const contract = issue.executionContract;
  return {
    includePaths: contract?.scope.includePaths.join("\n") ?? ".",
    excludePaths: contract?.scope.excludePaths.join("\n") ?? "",
    scopeSummary: contract?.scope.summary ?? "실행 범위와 변경 금지 항목을 명시해야 합니다.",
    allowedTools: contract?.allowedTools ?? ["filesystem"],
    deliveryMode: contract?.deliveryMode ?? "",
    riskClass: contract?.riskClass ?? "low",
    maxIterations: contract?.budget.maxIterations ?? 8,
    maxRuntimeSeconds: contract?.budget.maxRuntimeSeconds ?? 300,
    maxCostCents: contract?.budget.maxCostCents ?? 500,
    maxFailures: contract?.budget.maxFailures ?? 3,
    maxExternalActions: contract?.budget.maxExternalActions ?? 0,
    rollbackStrategy: contract?.rollbackPlan.strategy ?? "git_revert",
    rollbackInstructions: contract?.rollbackPlan.instructions ?? "이 Issue가 만든 변경만 되돌리고 검증 결과를 기록합니다.",
    escalationOwner: contract?.escalationOwner ?? "담당 운영자"
  };
}

function knowledgeScopeLabel(page: WikiPage): string {
  if (page.scope === "project") return `${page.scopeRef ?? "프로젝트"} · 프로젝트 Wiki`;
  if (page.scope === "agent") return `${page.scopeRef ?? "직원"} · 개인 Wiki`;
  if (page.scope === "department") return `${page.scopeRef ?? "부서"} · 부서 Wiki`;
  return "회사 공용 Wiki";
}

function knowledgeSourceLabel(source: string): string {
  return ({ agent_autonomous: "자동 축적", approved_agent: "승인된 Agent", human: "사람 작성", import: "가져옴" } as Record<string, string>)[source] ?? source;
}

function knowledgeAuthorityLabel(authority: string): string {
  return ({ policy: "정책", decision: "결정", learned: "학습", reference: "참조" } as Record<string, string>)[authority] ?? authority;
}

function KnowledgeWorkspace({ wiki, proposals, capabilities, onAdd, onDecide }: { wiki: WikiPage[]; proposals: Proposal[]; capabilities: RoleCapabilities; onAdd: () => void; onDecide: (id: string, decision: "approve" | "reject") => void }): ReactElement {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("all");
  const [authority, setAuthority] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const scopes = useMemo(() => [...new Set(wiki.map((page) => page.scope === "project" ? page.scopeRef ?? "프로젝트" : page.scope === "agent" ? `${page.scopeRef ?? "직원"} 개인` : page.scope === "department" ? `${page.scopeRef ?? "부서"} 부서` : "회사 공용"))], [wiki]);
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("ko-KR");
    return wiki.filter((page) => {
      const pageScope = page.scope === "project" ? page.scopeRef ?? "프로젝트" : page.scope === "agent" ? `${page.scopeRef ?? "직원"} 개인` : page.scope === "department" ? `${page.scopeRef ?? "부서"} 부서` : "회사 공용";
      const haystack = [page.title, page.bodyMarkdown, page.path, ...page.tags].join(" ").toLocaleLowerCase("ko-KR");
      return (scope === "all" || pageScope === scope)
        && (authority === "all" || page.authority === authority)
        && (!normalized || haystack.includes(normalized));
    });
  }, [authority, query, scope, wiki]);
  const selected = filtered.find((page) => page.id === selectedId) ?? filtered[0] ?? null;
  const pending = proposals.filter((proposal) => proposal.status === "pending");
  const autonomousCount = wiki.filter((page) => page.source === "agent_autonomous").length;
  const reviewedCount = wiki.filter((page) => page.source === "human" || page.source === "approved_agent").length;
  const authoritativeCount = wiki.filter((page) => page.authority === "policy" || page.authority === "decision").length;

  return <section className="knowledge-workspace" aria-label="프로젝트 Wiki 탐색기">
    <header className="knowledge-masthead"><div><span className="knowledge-kicker">지식 베이스</span><h2>프로젝트 지식</h2><p>실행에서 확인한 사실과 다음 실행에 재사용할 근거를 관리합니다.</p></div><div className="knowledge-actions"><span><strong>{wiki.length}</strong> 기록</span>{capabilities.canApprove && <button onClick={onAdd}>지식 추가</button>}</div></header>
    <div className="knowledge-trust-strip" aria-label="지식 신뢰 현황"><span><b>{authoritativeCount}</b> 운영 기준</span><span><b>{autonomousCount}</b> 자동 축적</span><span><b>{reviewedCount}</b> 검토 완료</span><span><b>{pending.length}</b> 판단 대기</span><p>정책·결정은 실행 기준, 학습·참조는 상황 근거로 구분합니다.</p></div>
    <div className="knowledge-toolbar"><label><span className="sr-only">지식 검색</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="어떤 사실을 다시 찾고 있나요?" /></label><select aria-label="Wiki 범위 필터" value={scope} onChange={(event) => setScope(event.target.value)}><option value="all">전체 범위</option>{scopes.map((item) => <option key={item} value={item}>{item}</option>)}</select><select aria-label="지식 권위 필터" value={authority} onChange={(event) => setAuthority(event.target.value)}><option value="all">모든 신뢰도</option>{["policy", "decision", "learned", "reference"].map((item) => <option key={item} value={item}>{knowledgeAuthorityLabel(item)}</option>)}</select><span>결과 <b>{filtered.length}</b> · {selected ? "읽는 중" : "선택 없음"}</span></div>
    <div className="knowledge-reader">
      <label className="knowledge-mobile-document"><span>읽는 기록</span><select aria-label="읽는 Wiki 문서" value={selected?.id ?? ""} onChange={(event) => setSelectedId(event.target.value)}>{filtered.map((page) => <option key={page.id} value={page.id}>{page.title}</option>)}</select></label>
      <aside className="knowledge-index" aria-label="Wiki 문서 목록"><div className="knowledge-index-head"><span>문서 탐색</span><small>{filtered.length}개 · 범위 · 권위</small></div>{filtered.map((page) => <button key={page.id} className={selected?.id === page.id ? "active" : ""} onClick={() => setSelectedId(page.id)}><span>{knowledgeScopeLabel(page)}</span><strong>{page.title}</strong><small><i className={`knowledge-origin ${page.source}`} />{knowledgeAuthorityLabel(page.authority)} · {knowledgeSourceLabel(page.source)}</small></button>)}{!filtered.length && <p className="knowledge-empty">일치하는 Wiki가 없습니다. 검색어 또는 필터를 바꿔보세요.</p>}</aside>
      <article className="knowledge-article" aria-live="polite">{selected ? <><header><div><span>{knowledgeScopeLabel(selected)}</span><h3>{selected.title}</h3></div><span className={`knowledge-authority ${selected.authority}`}>{knowledgeAuthorityLabel(selected.authority)}</span></header><div className="knowledge-proof"><span>재사용 기준</span><strong>{knowledgeAuthorityLabel(selected.authority)} · {knowledgeSourceLabel(selected.source)}</strong><small>이 기록은 {knowledgeScopeLabel(selected)} 안에서 다음 실행에 선택될 수 있습니다.</small></div><div className="knowledge-tags">{selected.tags.length ? selected.tags.map((tag) => <button key={tag} onClick={() => setQuery(tag)}>#{tag}</button>) : <span>태그 없음 · 다음 자동 축적 지식부터 태그가 기록됩니다.</span>}</div><div className="knowledge-body">{selected.bodyMarkdown}</div><footer><span>출처: {knowledgeSourceLabel(selected.source)}</span><span>경로: {selected.path}</span><span>버전 {selected.version}</span>{selected.expiresAt && <span>만료: {new Date(selected.expiresAt).toLocaleDateString("ko-KR")}</span>}</footer></> : <div className="knowledge-blank"><strong>읽을 문서를 선택하세요</strong><p>프로젝트·직원·공용 범위의 Wiki를 검색할 수 있습니다.</p></div>}</article>
      <aside className="knowledge-notes"><header><span>판단 대기열</span><strong>{pending.length}</strong></header><p className="knowledge-notes-intro">승인하면 해당 범위의 Wiki로 승격되어 후속 실행에 다시 사용됩니다.</p>{pending.map((proposal) => <article key={proposal.id}><span>{proposal.projectName ?? "프로젝트 미지정"}</span><strong>{proposal.title}</strong><p>{proposal.claim}</p><small>근거 · {proposal.evidence}</small>{capabilities.canApprove && <div><button onClick={() => onDecide(proposal.id, "approve")}>근거 승인</button><button className="secondary" onClick={() => onDecide(proposal.id, "reject")}>보류</button></div>}</article>)}{!pending.length && <p>사람 판단이 필요한 지식이 없습니다.</p>}</aside>
    </div>
  </section>;
}

function WikiModal({ agents, onClose, onCreated }: { agents: Agent[]; onClose: () => void; onCreated: () => Promise<void> }): ReactElement { const [form, setForm] = useState({ path: "company/knowledge/", title: "", bodyMarkdown: "# 제목\n\n", category: "knowledge", scope: "company", scopeRef: "", tags: "", authority: "reference", expiresAt: "" }); const setScope = (scope: "company" | "agent"): void => { const agent = agents[0]; setForm({ ...form, scope, scopeRef: scope === "agent" ? agent?.slug ?? "" : "", path: scope === "agent" && agent ? `agents/${agent.slug}/knowledge/` : "company/knowledge/" }); }; return <Dialog title="지식 추가" onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); const { tags, scopeRef, expiresAt, ...base } = form; void post("/api/wiki", { ...base, scopeRef: scopeRef || null, tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null }).then(onCreated).then(onClose); }}><fieldset><legend>지식 사용 범위</legend><label><input type="radio" checked={form.scope === "company"} onChange={() => setScope("company")} />공용 지식 · 모든 직원</label><label><input type="radio" checked={form.scope === "agent"} onChange={() => setScope("agent")} />개인 지식 · 한 직원만</label>{form.scope === "agent" && <select value={form.scopeRef} onChange={(event) => { const agent = agents.find((item) => item.slug === event.target.value); setForm({ ...form, scopeRef: event.target.value, path: agent ? `agents/${agent.slug}/knowledge/` : form.path }); }}>{agents.map((agent) => <option key={agent.id} value={agent.slug}>{agent.name} · {agent.role}</option>)}</select>}<small>개인 지식은 해당 직원의 다음 실행 프롬프트에만 포함됩니다.</small></fieldset><input required placeholder="경로" value={form.path} onChange={(event) => setForm({ ...form, path: event.target.value })} /><input required placeholder="제목" value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /><textarea required rows={8} value={form.bodyMarkdown} onChange={(event) => setForm({ ...form, bodyMarkdown: event.target.value })} /><select value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })}>{["knowledge", "policy", "agent", "decision"].map((category) => <option key={category}>{category}</option>)}</select><select value={form.authority} onChange={(event) => setForm({ ...form, authority: event.target.value })}>{["policy", "decision", "learned", "reference"].map((authority) => <option key={authority}>{authority}</option>)}</select><input placeholder="태그 (쉼표 구분)" value={form.tags} onChange={(event) => setForm({ ...form, tags: event.target.value })} /><input type="datetime-local" value={form.expiresAt} onChange={(event) => setForm({ ...form, expiresAt: event.target.value })} /><button>저장</button></form></Dialog>; }
function SkillModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }): ReactElement { const [form, setForm] = useState({ slug: "", title: "", description: "", contentMarkdown: "# Skill\n\n", scope: "company", scopeRef: null as string | null }); return <Dialog title="스킬 제안" onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); void post("/api/skills", form).then(onCreated).then(onClose); }}><input required placeholder="slug (예: review-pr)" value={form.slug} onChange={(event) => setForm({ ...form, slug: event.target.value })} /><input required placeholder="제목" value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /><textarea required placeholder="언제 사용하는지" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /><textarea required rows={8} value={form.contentMarkdown} onChange={(event) => setForm({ ...form, contentMarkdown: event.target.value })} /><button>승인 대기열에 추가</button></form></Dialog>; }
function AgentPolicyModal({ agent, onClose, onSaved }: { agent: AgentPolicy; onClose: () => void; onSaved: () => Promise<void> }): ReactElement {
  const initialWorkspaceMode: "default" | "explicit" = agent.workspaceRootKey && agent.workspaceRelativePath ? "explicit" : "default";
  const [form, setForm] = useState({ runtimeType: agent.runtimeType, model: agent.model ?? "", heartbeatMode: agent.heartbeatMode, wakeIntervalSeconds: agent.wakeIntervalSeconds, maxRuntimeSeconds: agent.maxRuntimeSeconds, maxMonthlyCents: agent.maxMonthlyCents, estimatedRunCents: agent.estimatedRunCents, allowedTools: agent.allowedTools, status: agent.status === "paused" ? "paused" as const : "active" as const, workspaceMode: initialWorkspaceMode, workspaceRootKey: agent.workspaceRootKey ?? "", workspaceRelativePath: agent.workspaceRelativePath ?? "" });
  const toggle = (tool: string): void => setForm({ ...form, allowedTools: form.allowedTools.includes(tool) ? form.allowedTools.filter((item) => item !== tool) : [...form.allowedTools, tool] });
  const submit = (): void => {
    const { workspaceMode, workspaceRootKey, workspaceRelativePath, ...policy } = form;
    void patch(`/api/agents/${agent.id}/policy`, {
      ...policy,
      model: policy.model || null,
      workspace: workspaceMode === "default" ? null : { rootKey: workspaceRootKey.trim(), relativePath: workspaceRelativePath.trim() }
    }).then(onSaved).then(onClose);
  };
  return <Dialog title={`${agent.name} 실행 정책`} onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); submit(); }}><fieldset><legend>실행 방식</legend><select value={form.heartbeatMode} onChange={(event) => setForm({ ...form, heartbeatMode: event.target.value as HeartbeatMode, status: event.target.value === "executive" ? "active" : form.status })}><option value="task_assigned">업무 배정 시 실행</option><option value="executive">대표 · 전체총괄 주기 점검</option></select><small>일반 직원은 배정된 Issue 또는 검토 대기 업무가 있을 때만 실행합니다. 회사 전체총괄은 한 명만 지정할 수 있습니다.</small></fieldset><select value={form.runtimeType} onChange={(event) => setForm({ ...form, runtimeType: event.target.value as AgentPolicy["runtimeType"] })}>{["deterministic", "openai_responses", "codex_cli", "http"].map((runtime) => <option key={runtime}>{runtime}</option>)}</select><input placeholder="모델 (선택)" value={form.model} onChange={(event) => setForm({ ...form, model: event.target.value })} />{form.heartbeatMode === "executive" && <label>전체 점검 주기(초)<input type="number" min="60" value={form.wakeIntervalSeconds} onChange={(event) => setForm({ ...form, wakeIntervalSeconds: Number(event.target.value) })} /></label>}<label>실행 제한 초<input type="number" min="30" value={form.maxRuntimeSeconds} onChange={(event) => setForm({ ...form, maxRuntimeSeconds: Number(event.target.value) })} /></label><label>월 예산(cent)<input type="number" min="0" value={form.maxMonthlyCents} onChange={(event) => setForm({ ...form, maxMonthlyCents: Number(event.target.value) })} /></label><label>실행당 예약(cent)<input type="number" min="0" value={form.estimatedRunCents} onChange={(event) => setForm({ ...form, estimatedRunCents: Number(event.target.value) })} /></label><fieldset><legend>실행 workspace</legend><select value={form.workspaceMode} onChange={(event) => setForm({ ...form, workspaceMode: event.target.value as "default" | "explicit" })}><option value="default">기본 workspace 사용</option><option value="explicit">명시적 logical workspace 사용</option></select>{form.workspaceMode === "explicit" && <><input required placeholder="rootKey (예: agents)" value={form.workspaceRootKey} onChange={(event) => setForm({ ...form, workspaceRootKey: event.target.value })} /><input required placeholder="relativePath (예: lin/workspace)" value={form.workspaceRelativePath} onChange={(event) => setForm({ ...form, workspaceRelativePath: event.target.value })} /></>}<small>기본 workspace는 Agent slug 기반 경로를 사용합니다.</small></fieldset><fieldset><legend>허용 도구</legend>{["filesystem", "git", "test", "web"].map((tool) => <label key={tool}><input type="checkbox" checked={form.allowedTools.includes(tool)} onChange={() => toggle(tool)} />{tool}</label>)}</fieldset><select disabled={form.heartbeatMode === "executive"} value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value as "active" | "paused" })}><option value="active">active</option><option value="paused">paused</option></select><button>정책 저장</button></form></Dialog>;
}

function PromptProfileModal({ agent, onClose, onSaved }: { agent: AgentPolicy; onClose: () => void; onSaved: () => Promise<void> }): ReactElement {
  const [profiles, setProfiles] = useState<PromptProfile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ roleTemplateName: `${agent.role.toLowerCase()}-v2`, roleTemplateMarkdown: "", agentOverlayMarkdown: "" });
  const refreshProfiles = async (): Promise<void> => {
    try {
      const next = await get<PromptProfile[]>(`/api/agents/${agent.id}/prompt-profiles`);
      setProfiles(next);
      const active = next.find((profile) => profile.isActive);
      if (active && !form.roleTemplateMarkdown) setForm({ roleTemplateName: active.roleTemplateName, roleTemplateMarkdown: active.roleTemplateMarkdown, agentOverlayMarkdown: active.agentOverlayMarkdown });
    } catch (reason) { setError(reason instanceof Error ? reason.message : "프롬프트 프로필을 불러오지 못했습니다."); }
  };
  useEffect(() => { void refreshProfiles(); }, [agent.id]);
  const createDraft = async (): Promise<void> => {
    try {
      await post(`/api/agents/${agent.id}/prompt-profiles`, form);
      await refreshProfiles();
      await onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "draft를 만들지 못했습니다."); }
  };
  const transition = async (profile: PromptProfile, action: "approve" | "activate"): Promise<void> => {
    try {
      await post(`/api/agents/${agent.id}/prompt-profiles/${profile.id}/${action}`, {});
      await refreshProfiles();
      await onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "프로필 상태를 바꾸지 못했습니다."); }
  };
  return <Dialog title={`${agent.name} 프롬프트 프로필`} onClose={onClose}>
    <p>실행 시작 시 활성 버전이 고정됩니다. 실행 중인 heartbeat에는 영향을 주지 않습니다.</p>
    {error && <p className="error">{error}</p>}
    <div className="run-list">{profiles.map((profile) => <article key={profile.id}><div><strong>v{profile.version} · {profile.roleTemplateName}</strong><small>{profile.status} · sha256 {profile.contentSha256.slice(0, 12)}…</small><small>{profile.isActive ? "현재 실행 기본값" : new Date(profile.createdAt).toLocaleString("ko-KR")}</small></div><div className="actions">{profile.status === "draft" && <button onClick={() => void transition(profile, "approve")}>승인</button>}{profile.status === "approved" && <button onClick={() => void transition(profile, "activate")}>활성화</button>}</div></article>)}</div>
    <form onSubmit={(event) => { event.preventDefault(); void createDraft(); }}>
      <h3>새 불변 revision</h3>
      <input required placeholder="역할 템플릿 이름" value={form.roleTemplateName} onChange={(event) => setForm({ ...form, roleTemplateName: event.target.value })} />
      <textarea required rows={8} placeholder="역할 공통 지침" value={form.roleTemplateMarkdown} onChange={(event) => setForm({ ...form, roleTemplateMarkdown: event.target.value })} />
      <textarea rows={5} placeholder="이 직원만의 추가 지침 (선택)" value={form.agentOverlayMarkdown} onChange={(event) => setForm({ ...form, agentOverlayMarkdown: event.target.value })} />
      <small>기존 revision은 수정되지 않습니다. 변경은 draft를 만들고 승인·활성화합니다.</small>
      <button>draft 생성</button>
    </form>
  </Dialog>;
}
function SkillAssignmentModal({ skill, agents, onClose, onSaved }: { skill: Skill; agents: Agent[]; onClose: () => void; onSaved: () => Promise<void> }): ReactElement { const [agentId, setAgentId] = useState(agents[0]?.id ?? ""); const [required, setRequired] = useState(false); return <Dialog title={`${skill.title} 직원 배정`} onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); void post(`/api/agents/${agentId}/skills/${skill.id}`, { required, enabled: true }).then(onSaved).then(onClose); }}><select required value={agentId} onChange={(event) => setAgentId(event.target.value)}>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.role}</option>)}</select><label><input type="checkbox" checked={required} onChange={(event) => setRequired(event.target.checked)} />업무 수행에 필수 스킬</label><button disabled={!agentId}>배정</button></form></Dialog>; }
function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }): ReactElement { return <div className="modal"><article><div className="panel-head"><h2>{title}</h2><button className="secondary" onClick={onClose}>닫기</button></div>{children}</article></div>; }

function apiRequestHeaders(headers?: HeadersInit): Headers {
  const requestHeaders = new Headers(headers);
  const access = readApiAccess();
  if (access.token) requestHeaders.set("authorization", `Bearer ${access.token}`);
  if (access.companyId) requestHeaders.set("x-r2-company-id", access.companyId);
  return requestHeaders;
}

function PasswordLogin({ onLoggedIn, error }: { onLoggedIn: () => Promise<void>; error: string | null }): ReactElement {
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setMessage(null);
    try {
      const response = await fetch("/api/access/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
      if (!response.ok) throw await responseError(response);
      setPassword("");
      await onLoggedIn();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "로그인하지 못했습니다.");
    } finally {
      setSubmitting(false);
    }
  };
  return <main className="loading"><h1>R2Studio</h1><p>비밀번호를 입력해 접속하세요.</p><form onSubmit={(event) => { event.preventDefault(); void submit(); }}><input autoFocus required type="password" autoComplete="current-password" placeholder="비밀번호" value={password} onChange={(event) => setPassword(event.target.value)} /><button disabled={submitting}>{submitting ? "확인 중…" : "접속"}</button></form>{message && <div className="error">{message}</div>}{error && error !== "유효한 Bearer 인증 토큰이 필요합니다." && <div className="error">{error}</div>}</main>;
}

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(path, { ...init, headers: apiRequestHeaders(init.headers) });
}

async function responseError(response: Response): Promise<Error> {
  const payload = await response.json().catch(() => null) as { error?: unknown } | null;
  return new Error(typeof payload?.error === "string" ? payload.error : `요청 실패: ${response.status}`);
}

async function get<T>(path: string): Promise<T> { const response = await apiFetch(path); if (!response.ok) throw await responseError(response); return response.json() as Promise<T>; }
async function post(path: string, body: unknown): Promise<void> { const response = await apiFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); if (!response.ok) throw await responseError(response); }
async function put(path: string, body: unknown): Promise<void> { const response = await apiFetch(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); if (!response.ok) throw await responseError(response); }
async function patch(path: string, body: unknown): Promise<void> { const response = await apiFetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); if (!response.ok) throw await responseError(response); }
type IssueActionRunner = (action: () => Promise<void>) => Promise<void>;

async function resumeIssue(issue: Issue, runAction: IssueActionRunner): Promise<void> {
  const comment = window.prompt("재개 사유와 다음 조치", "차단 사유를 확인했고 실행 가능한 상태로 되돌립니다.")?.trim();
  if (!comment) return;
  if (comment.length < 3) {
    window.alert("재개 사유는 3자 이상 입력하세요.");
    return;
  }
  await runAction(() => patch(`/api/issues/${issue.id}/status`, { status: "todo", expectedStatusVersion: issue.statusVersion, comment }));
}

async function cancelIssue(issue: Issue, runAction: IssueActionRunner): Promise<void> {
  const comment = window.prompt("취소 사유와 후속 조치", "현재 실행 결과를 무효화하고 Issue를 취소합니다.")?.trim();
  if (!comment) return;
  if (comment.length < 3) {
    window.alert("취소 사유는 3자 이상 입력하세요.");
    return;
  }
  await runAction(() => patch(`/api/issues/${issue.id}/status`, { status: "cancelled", expectedStatusVersion: issue.statusVersion, comment }));
}

async function pauseIssue(issue: Issue, runAction: IssueActionRunner): Promise<void> {
  const comment = window.prompt("일시정지 사유와 재개 조건", "현재 실행을 중단하고 확인 뒤 todo로 재개합니다.")?.trim();
  if (!comment) return;
  if (comment.length < 3) {
    window.alert("일시정지 사유는 3자 이상 입력하세요.");
    return;
  }
  await runAction(() => patch(`/api/issues/${issue.id}/status`, { status: "paused", expectedStatusVersion: issue.statusVersion, comment }));
}

async function reviewIssue(issue: Issue, decision: "approve" | "reject", runAction: IssueActionRunner): Promise<void> {
  const label = decision === "approve" ? "완료 승인" : "반려";
  const comment = window.prompt(`${label} 사유`, decision === "approve" ? "현재 Reviewer verifier 결과와 산출물을 확인했습니다." : "보완이 필요한 사항을 확인했습니다.")?.trim();
  if (!comment) return;
  if (comment.length < 3) {
    window.alert(`${label} 사유는 3자 이상 입력하세요.`);
    return;
  }
  await runAction(() => post(`/api/issues/${issue.id}/review`, { decision, expectedStatusVersion: issue.statusVersion, comment }));
}
async function decide(id: string, decision: "approve" | "reject", refresh: () => Promise<void>): Promise<void> { const note = window.prompt(decision === "approve" ? "승인 메모" : "반려 사유", "검토 완료"); if (!note) return; await post(`/api/memory-proposals/${id}/${decision}`, { decisionNote: note }); await refresh(); }
async function decideLearning(id: string, decision: "approve" | "reject" | "rollback", refresh: () => Promise<void>): Promise<void> { const note = window.prompt(decision === "approve" ? "승인 메모" : decision === "rollback" ? "Rollback 사유" : "반려 사유", "검토 완료"); if (!note) return; await post(`/api/learning-proposals/${id}/${decision}`, { decisionNote: note }); await refresh(); }
async function decideApproval(id: string, decision: "approve" | "reject", refresh: () => Promise<void>): Promise<void> { const note = window.prompt(decision === "approve" ? "승인 메모" : "반려 사유", "검토 완료"); if (!note) return; await post(`/api/approvals/${id}/${decision}`, { decisionNote: note }); await refresh(); }
async function decideSkill(id: string, refresh: () => Promise<void>): Promise<void> { const note = window.prompt("승인 메모", "검토 완료"); if (!note) return; await post(`/api/skills/${id}/approve`, { decisionNote: note }); await refresh(); }
