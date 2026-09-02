export interface WikiContext { path: string; title: string; bodyMarkdown: string; scope: "company" | "department" | "agent" | "project"; scopeRef: string | null; tags: string[]; authority: "policy" | "decision" | "learned" | "reference"; expiresAt: string | Date | null; updatedAt: string | Date; }
export interface SkillContext {
  slug: string;
  title: string;
  description: string;
  contentMarkdown: string;
  objective?: string | null;
  acceptanceCriteria?: string[];
  verificationPlan?: string[];
  originName?: string | null;
  originRevision?: string | null;
}
export interface CheckpointContext { summary: string; artifacts: string[]; verification: string[]; blockers: string[]; nextAction: string; createdAt: string; }
export interface CollaboratorContext { slug: string; name: string; role: string; }
export interface SubagentSpecContext { slug: string; title: string; instructionsMarkdown: string; invocationWhen: string; version: number; }

const authorityWeight: Record<WikiContext["authority"], number> = { policy: 0, decision: 1, learned: 2, reference: 3 };

export function selectWiki(pages: readonly WikiContext[], input: { departmentSlug: string | null; agentSlug: string; projectSlug: string; taskText: string; now?: Date }, limit = 10): WikiContext[] {
  const now = input.now ?? new Date();
  const terms = new Set(input.taskText.toLocaleLowerCase("ko-KR").split(/[^\p{L}\p{N}_-]+/u).filter((term) => term.length > 1));
  return pages
    .filter((page) => !page.expiresAt || new Date(page.expiresAt) > now)
    .filter((page) => page.scope === "company" || (page.scope === "department" && page.scopeRef === input.departmentSlug) || (page.scope === "agent" && page.scopeRef === input.agentSlug) || (page.scope === "project" && page.scopeRef === input.projectSlug))
    .map((page) => ({ page, score: page.tags.reduce((score, tag) => score + (terms.has(tag.toLocaleLowerCase("ko-KR")) ? 3 : 0), 0) + (page.authority === "policy" ? 100 : 0) }))
    .sort((a, b) => authorityWeight[a.page.authority] - authorityWeight[b.page.authority] || b.score - a.score || new Date(b.page.updatedAt).getTime() - new Date(a.page.updatedAt).getTime())
    .slice(0, limit).map(({ page }) => page);
}

export function compilePrompt(input: { companyMission: string; agent: { name: string; role: string; roleTemplateName: string; roleTemplateMarkdown: string; agentOverlayMarkdown: string; departmentPolicy: string | null; allowedActions: string[]; allowedTools: string[] }; task: { title: string; objective: string; nextAction: string; status: string; engineProfile?: string } | undefined; checkpoint: CheckpointContext | undefined; wiki: readonly WikiContext[]; skills: readonly SkillContext[]; subagentSpecs?: readonly SubagentSpecContext[]; collaborators?: readonly CollaboratorContext[]; handoffs?: readonly { fromAgentName: string; issueIdentifier: string; issueTitle: string; kind: string; message: string; workProductTitles: string[] }[] }): string {
  const task = input.task ? `제목: ${input.task.title}\n목표: ${input.task.objective}\n상태: ${input.task.status}\n다음 행동: ${input.task.nextAction}\n게임 엔진 프로필: ${input.task.engineProfile ?? "해당 없음"}` : "할당 업무 없음. 새 외부 행동을 만들지 말고 상태를 점검한다.";
  const checkpoint = input.checkpoint ? `요약: ${input.checkpoint.summary}\n산출물: ${input.checkpoint.artifacts.join(", ") || "없음"}\n검증: ${input.checkpoint.verification.join(", ") || "없음"}\n차단: ${input.checkpoint.blockers.join(", ") || "없음"}\n다음 행동: ${input.checkpoint.nextAction}` : "이전 체크포인트 없음";
  const wiki = input.wiki.map((page) => `### ${page.title} (${page.path})\n${page.bodyMarkdown}`).join("\n\n");
  const skills = input.skills.map((skill) => [
    `### ${skill.title} (${skill.slug})`,
    skill.objective ? `목표: ${skill.objective}` : null,
    skill.acceptanceCriteria?.length ? `수락 기준:\n${skill.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n")}` : null,
    skill.verificationPlan?.length ? `검증 방법:\n${skill.verificationPlan.map((plan) => `- ${plan}`).join("\n")}` : null,
    skill.originName ? `큐레이션 출처: ${skill.originName}${skill.originRevision ? ` @ ${skill.originRevision.slice(0, 12)}` : ""}` : null,
    skill.contentMarkdown
  ].filter((part): part is string => Boolean(part)).join("\n")).join("\n\n");
  const subagentSpecs = (input.subagentSpecs ?? []).map((spec) => `### ${spec.title} (${spec.slug} v${spec.version})\n적용 조건: ${spec.invocationWhen}\n\n${spec.instructionsMarkdown}`).join("\n\n");
  const collaborators = (input.collaborators ?? []).map((collaborator) => `- ${collaborator.slug}: ${collaborator.name} / ${collaborator.role}`).join("\n");
  const handoffs = (input.handoffs ?? []).map((handoff) => `- ${handoff.fromAgentName} → 당신 · ${handoff.issueIdentifier} ${handoff.issueTitle} · ${handoff.kind}: ${handoff.message}${handoff.workProductTitles.length ? ` · 전달 산출물: ${handoff.workProductTitles.join(", ")}` : ""}`).join("\n");
  return [
    "# 회사 미션", input.companyMission,
    "# 직원", `${input.agent.name} / ${input.agent.role}\n적용 역할 템플릿: ${input.agent.roleTemplateName}\n\n${input.agent.roleTemplateMarkdown}`,
    "# 직원별 추가 지침", input.agent.agentOverlayMarkdown || "없음",
    "# 부서 정책", input.agent.departmentPolicy || "없음",
    "# 권한", `허용 행동: ${input.agent.allowedActions.join(", ") || "없음"}\n허용 도구: ${input.agent.allowedTools.join(", ") || "없음"}\n금지: 승인 없는 외부 발송, 배포, 결제, 데이터 삭제, 권한 확대.`,
    "# 현재 업무", task,
    "# 이전 체크포인트", checkpoint,
    "# 승인된 Wiki", wiki || "관련 Wiki 없음",
    "# 적용 스킬", skills || "적용 스킬 없음",
    "# 승인된 subagent 실행 지침", subagentSpecs || "적용 subagent 실행 지침 없음",
    "# 협업 가능한 직원", collaborators || "현재 협업 가능한 다른 직원 없음",
    "# 수신 협업 요청", handoffs || "대기 중인 협업 요청 없음",
    "# 실행 규칙", "현재 업무가 파일 변경, 테스트, 웹 조사처럼 도구 사용을 명시하지 않으면 도구를 호출하지 말고 즉시 결과를 작성한다. 도구를 사용했다면 산출물과 관찰 메모를 checkpoint에 남긴다. 수락 조건의 PASS 여부는 Runtime이 선언하지 않으며, Worker가 등록된 verifier를 별도로 실행해 결정한다.",
    "# 결과 형식", "JSON 객체만 반환한다. summary와 checkpoint.summary는 적용 스킬의 운영 보고 Markdown 형식을 정확히 따른다: `## 결론`, `## 확인한 사실`, `## 다음 판단`, `## 제한 사항` 순서로 쓰고, 각 섹션을 생략하지 않는다. taskPatch에는 status와 nextAction을 쓴다. checkpoint에는 artifacts(허용 workspace 기준 상대 경로 또는 query·credential 없는 HTTPS URL만; 절대 경로·상위 경로·비밀 포함 URL 금지), verification(사람이 읽는 관찰 메모이며 완료 근거가 아님), blockers, nextAction을 반드시 배열/문자열로 채운다. `blockers`에는 지금 업무의 수락 조건을 진행하거나 다음 직원에게 넘기는 일을 실제로 막는 조건만 넣는다. 이번 업무 범위 밖의 추가 테스트 제안, 후속 개선 항목, 관찰 범위의 한계는 `## 제한 사항`에 쓰고 blockers는 비워 둔다. 다음 역할의 전문 판단이 실제로 필요하면 collaborationRequests에 협업 가능한 직원의 toAgentSlug, kind(review/reuse/consultation), 근거와 요청 범위를 담은 message를 넣는다. 단순 상태 공유, 본인이 해결 가능한 일, 사용자 승인이 필요한 중대 결정에는 협업 요청을 만들지 않는다. memoryCandidates에는 title, claim, evidence, reuseWhen, confidence, visibility를 넣는다. learningCandidates는 검증 PASS 뒤에만 저장되는 개선 후보다. targetKind는 memory, prompt_profile, skill, subagent_spec 중 하나이며, payload는 해당 target의 strict schema를 따라야 한다. 승인 전에는 실행 규칙에 적용되지 않고, 검증 근거 없는 가설·권한 확대·외부 행동은 learningCandidates로 제안하지 않는다."
  ].join("\n\n");
}
