import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const appPath = new URL("../web/src/app.tsx", import.meta.url);
const viteConfigPath = new URL("../web/vite.config.ts", import.meta.url);

test("Web same-origin API proxy는 browser Origin을 API CORS 계층으로 전달하지 않는다", async () => {
  const viteConfig = await readFile(viteConfigPath, "utf8");

  assert.match(viteConfig, /proxy:\s*\{\s*"\/api":\s*\{/s);
  assert.match(viteConfig, /target:\s*process\.env\.API_PROXY_TARGET/);
  assert.match(viteConfig, /headers:\s*\{\s*origin:\s*""\s*\}/);
});

test("웹의 신규 업무 경로는 Issue만 생성하고 legacy Task 생성 호출을 두지 않는다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /title="업무 보드"/);
  assert.match(app, /function IssueBoard/);
  assert.match(app, /setModal\("issue"\)}>업무 추가<\/button>/);
  assert.doesNotMatch(app, /setModal\("task"\)/);
  assert.doesNotMatch(app, /post\("\/api\/tasks"/);
  assert.doesNotMatch(app, /function TaskModal/);
});

test("운영 화면은 업무 맥락을 탭으로 분리하고 기본 화면을 업무 보드로 고정한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /type WorkspaceView = "work" \| "projects" \| "organization" \| "knowledge" \| "operations"/);
  assert.match(app, /useState<WorkspaceView>\("work"\)/);
  assert.match(app, /label="업무"/);
  assert.match(app, /label="프로젝트"/);
  assert.match(app, /label="조직"/);
  assert.match(app, /label="지식"/);
  assert.match(app, /label="운영 기록"/);
  assert.match(app, /activeView === "work"/);
  assert.match(app, /activeView === "projects"/);
  assert.match(app, /activeView === "organization"/);
  assert.match(app, /activeView === "knowledge"/);
  assert.match(app, /activeView === "operations"/);
});

test("검증 기반 개선 제안은 지식 화면에서 승인 전 비활성 상태로 표시한다", async () => {
  const app = await readFile(appPath, "utf8");
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");

  assert.match(app, /get<LearningProposal\[]>\("\/api\/learning-proposals"/);
  assert.match(app, /검증 기반 개선 제안/);
  assert.match(app, /승인 전에는 실행 규칙에 적용되지 않습니다/);
  assert.match(app, /decideLearning\(proposal\.id, "approve", refresh\)/);
  assert.match(server, /학습 제안은 같은 Issue·계약의 PASS verification run에만 결속할 수 있습니다/);
  assert.match(server, /app\.post\("\/api\/learning-proposals\/:id\/:decision"/);
  assert.match(server, /applyLearningProposal/);
  assert.match(server, /rollbackLearningProposal/);
  assert.match(server, /현재 PASS verifier evidence와 계약 결속이 유지되지 않아/);
  assert.match(server, /outcome !== "passed"/);
});

test("Prime식 지속 개선은 Runtime 후보·Worker 증거 결속·승인 적용을 모두 거친다", async () => {
  const worker = await readFile(new URL("../src/worker/worker.ts", import.meta.url), "utf8");
  const runtime = await readFile(new URL("../src/worker/runtime.ts", import.meta.url), "utf8");
  const migration = await readFile(new URL("../db/migrations/043_prime_continuity_adoption.sql", import.meta.url), "utf8");

  assert.match(runtime, /learningCandidates/);
  assert.match(runtime, /targetKind: z\.literal\("subagent_spec"\)/);
  assert.match(worker, /persistLearningCandidates/);
  assert.match(worker, /verificationRunId/);
  assert.match(worker, /agent_subagent_specs/);
  assert.match(migration, /CREATE TABLE learning_proposals/);
  assert.match(migration, /CREATE TABLE agent_subagent_specs/);
  assert.match(migration, /execution_contract_sha256/);
  assert.match(migration, /GRANT SELECT, INSERT ON public\.learning_proposals TO r2studio_worker/);
  assert.match(migration, /r2studio_worker_insert_learning_proposals/);
});

test("Inbox receipt는 순방향 CAS 상태 전이만 허용하고 acted 메시지를 Worker prompt에서 제외한다", async () => {
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");
  const worker = await readFile(new URL("../src/worker/worker.ts", import.meta.url), "utf8");

  assert.match(server, /\$1 = 'delivered' AND status = 'queued'/);
  assert.match(server, /\$1 = 'acknowledged' AND status = 'delivered'/);
  assert.match(server, /\$1 = 'acted' AND status = 'acknowledged'/);
  assert.match(worker, /receipt\.status IN \('queued', 'delivered', 'acknowledged'\)/);
});

test("Goal timeline은 lease·다음 wake·review evidence·run 분류를 읽기 전용으로 투영한다", async () => {
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");
  assert.match(server, /\/api\/goals\/:id\/timeline/);
  assert.match(server, /leaseExpiresAt/);
  assert.match(server, /nextEligibleWakeAt/);
  assert.match(server, /reviewSourceVerificationRunId/);
  assert.match(server, /errorClass/);
  assert.match(server, /executionContractRevision/);
});

test("지식 탭은 근거 신뢰도와 재사용 조건을 판별하는 Wiki 탐색기를 제공한다", async () => {
  const app = await readFile(appPath, "utf8");
  const styles = await readFile(new URL("../web/src/styles.css", import.meta.url), "utf8");
  const entry = await readFile(new URL("../web/src/main.tsx", import.meta.url), "utf8");

  assert.match(app, /function KnowledgeWorkspace/);
  assert.match(app, /프로젝트 Wiki/);
  assert.match(app, /지식 베이스/);
  assert.match(app, /어떤 사실을 다시 찾고 있나요/);
  assert.match(app, /Wiki 범위 필터/);
  assert.match(app, /knowledgeScopeLabel/);
  assert.match(app, /knowledgeSourceLabel/);
  assert.match(app, /재사용 기준/);
  assert.match(app, /knowledge-mobile-document/);
  assert.match(app, /읽는 Wiki 문서/);
  assert.match(app, /출처:/);
  assert.match(styles, /\(hover: none\) and \(pointer: coarse\)/);
  assert.match(styles, /\.knowledge-reader \{ display: grid; grid-template-columns: minmax\(0, 1fr\); min-height: 0; overflow: visible; \}/);
  assert.match(styles, /\.knowledge-notes \{ display: block; grid-column: 1; width: 100%;/);
  assert.match(entry, /knowledge-mobile-stack-20260903/);
});

test("웹 UI QA bridge는 이전 생산 루프 시나리오도 안전한 entrypoint와 대기 시간으로 정규화한다", async () => {
  const bridge = await readFile(new URL("../src/planner-bridge.ts", import.meta.url), "utf8");

  assert.match(bridge, /schemaVersion: z\.literal\("1\.0"\)/);
  assert.match(bridge, /entrypoint: scenario\.entrypoint\.path/);
  assert.match(bridge, /Math\.max\(\.\.\.scenario\.runs\.map\(\(run\) => run\.waitMs\)\)/);
  assert.match(bridge, /webUiEntrypointSchema/);
});

test("새 실행 계약 revision은 과거 반복 예산 checkpoint보다 우선한다", async () => {
  const worker = await readFile(new URL("../src/worker/worker.ts", import.meta.url), "utf8");

  assert.match(worker, /withCurrentIssueRevisionInstruction/);
  assert.match(worker, /현재 Issue는 실행 계약 revision \$\{revision\}으로 checkout되었습니다/);
  assert.match(worker, /과거 iteration_budget_exhausted만 반복해 blocked 또는 완료 후보를 반환하지 마십시오/);
});

test("artifact 전용 Issue는 현재 workspace verifier 범위 밖 blocker를 만들지 않는다", async () => {
  const worker = await readFile(new URL("../src/worker/worker.ts", import.meta.url), "utf8");

  assert.match(worker, /withArtifactOnlyCompletionInstruction/);
  assert.match(worker, /criterion\.verifierKey !== "workspace\.file\.v1"/);
  assert.match(worker, /상위 경로 탐색\(\\`\.\.\\`\)이나 다른 workspace의 선행 산출물을 찾지 마십시오/);
  assert.match(worker, /미래 릴리스, 별도 브라우저 QA, 다른 Issue의 미완료 상태는 이 artifact 기준의 blocker가 아닙니다/);
});

test("프로젝트 화면은 실제 Issue 실행 근거와 게임 플레이 QA 게이트를 분리해 표시한다", async () => {
  const app = await readFile(appPath, "utf8");
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");

  assert.match(app, /function ProjectPipelineWorkspace/);
  assert.match(app, /\/api\/projects\/\$\{selectedProject\.id\}\/pipeline/);
  assert.match(app, /게임 플레이 QA/);
  assert.match(app, /실제 조작 · 재미 관찰 · 재현 증거/);
  assert.match(server, /app\.get\("\/api\/projects\/:id\/pipeline"/);
  assert.match(server, /실제 플레이 경험의 최종 수용 여부는 사용자 승인 대상입니다/);
  assert.match(server, /gameplay-qa\/approve/);
  assert.match(server, /pipelineStageForIssue/);
  assert.match(app, /웹 UI 품질 QA/);
  assert.match(app, /1440 · 768 · 390 · overflow · console/);
  assert.match(server, /web_ui_qa/);
  assert.match(server, /web_app/);
});

test("업무 보드는 빈 상태와 담당자 중심 카드 정보를 분리해 표시한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /아직 배정된 업무가 없습니다/);
  assert.match(app, /function IssueBoardCard/);
  assert.match(app, /const assignee = issue\.assigneeName \?\? "미배정"/);
  assert.match(app, /issue\.openBlockerCount > 0/);
  assert.match(app, /issue\.executionReady \? "실행 준비" : "계약 확인"/);
  assert.match(app, /const visibleColumns = columns\.filter/);
});

test("대시보드는 세션 스냅샷을 먼저 복원해 갱신 중 기존 업무 화면을 유지한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /const dashboardSnapshotKey = "r2studio\.dashboardSnapshot\.v1"/);
  assert.match(app, /function readDashboardSnapshot\(\): Dashboard \| null/);
  assert.match(app, /useState<Dashboard \| null>\(\(\) => readDashboardSnapshot\(\)\)/);
  assert.match(app, /persistDashboardSnapshot\(dashboardData\)/);
  assert.match(app, /sessionStorage\.removeItem\(dashboardSnapshotKey\)/);
  assert.doesNotMatch(app, /운영 데이터 불러오는 중/);
});

test("웹은 Issue 재개와 Reviewer 전용 완료 결정을 상태별로 노출한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /canReview: isOwner \|\| role === "reviewer"/);
  assert.match(app, /issue\.status === "blocked" \|\| issue\.status === "failed"/);
  assert.match(app, /issue\.status === "in_review"/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/review/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/status/);
  assert.match(app, /function cancelIssue\(issue: Issue, runAction: IssueActionRunner\)/);
  assert.match(app, /status: "cancelled", expectedStatusVersion: issue\.statusVersion/);
  assert.match(app, /function pauseIssue\(issue: Issue, runAction: IssueActionRunner\)/);
  assert.match(app, /status: "paused", expectedStatusVersion: issue\.statusVersion/);
  assert.match(app, /issue\.status === "blocked" \|\| issue\.status === "failed" \|\| issue\.status === "paused"/);
});

test("웹은 재실행 가능한 Issue의 기준과 계약만 새 revision으로 수정한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /function isIssueConfigurationEditable\(issue: Issue\): boolean \{ return issue\.status === "todo" \|\| issue\.status === "blocked" \|\| issue\.status === "failed";/);
  assert.match(app, /function IssueCriteriaModal/);
  assert.match(app, /function IssueContractModal/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/acceptance-criteria/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/execution-contract/);
  assert.match(app, /async function put\(path: string, body: unknown\)/);
  assert.match(app, /expectedStatusVersion: issue\.statusVersion/);
  assert.match(app, /criteria revision을 추가합니다/);
});

test("웹은 검토 진입 증거 정책을 계약으로 표시하고 새 조사 Issue에는 변경 증거 비필수를 기본 적용한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /deliveryMode: "evidence_only" as DeliveryMode/);
  assert.match(app, /deliveryMode: form\.deliveryMode/);
  assert.match(app, /deliveryMode: contract\?\.deliveryMode \?\? ""/);
  assert.match(app, /후보 변경 필수/);
  assert.match(app, /변경 증거 비필수/);
  assert.match(app, /레거시 계약 · 후보 요구 미기록/);
  assert.match(app, /function JiraIssueDetail/);
  assert.match(app, /실행 및 검증 기록/);
  assert.match(app, /verificationTargetLabel\(run\.verificationTargetKind\)/);
});

test("업무 상세는 Shadcn식 탭으로 속성·활동·기술 기록을 분리하고 사람 댓글을 남긴다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /setTab\("overview"\)/);
  assert.match(app, /setTab\("activity"\)/);
  assert.match(app, /setTab\("technical"\)/);
  assert.match(app, /담당자/);
  assert.match(app, /최근 직원 보고/);
  assert.match(app, /운영자 댓글/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/comments/);
});

test("Issue 댓글 API는 기존 issue_comments의 회사 소유 관계를 Issue로부터 유지한다", async () => {
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");

  assert.match(server, /INSERT INTO issue_comments \(issue_id, actor_type, actor_principal_id, body_markdown\)/);
  assert.doesNotMatch(server, /INSERT INTO issue_comments \(company_id, issue_id/);
});

test("웹은 직원 프롬프트를 불변 revision으로 승인·활성화한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /function PromptProfileModal/);
  assert.match(app, /새 불변 revision/);
  assert.match(app, /prompt-profiles/);
  assert.match(app, /draft 생성/);
  assert.match(app, /\"approve\" \| \"activate\"/);
  assert.match(app, /실행 시작 시 활성 버전이 고정됩니다/);
});

test("Agency Agents 고용은 활성 프롬프트를 최초 직원 row와 함께 연결한다", async () => {
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");

  assert.match(server, /const employeeId = randomUUID\(\);/);
  assert.match(server, /const profileId = randomUUID\(\);/);
  assert.match(server, /SET CONSTRAINTS agents_active_prompt_profile_fk DEFERRED/);
  assert.match(server, /active_prompt_profile_id\)/);
});

test("스킬 카탈로그는 provenance·검증 기준을 표시하고 프로젝트별 엔진 프로필을 고정한다", async () => {
  const app = await readFile(appPath, "utf8");
  const server = await readFile(new URL("../src/server/app.ts", import.meta.url), "utf8");

  assert.match(app, /function SkillCatalogPanel/);
  assert.match(app, /외부 스킬은 출처·라이선스·고정 revision·수락 기준을 확인한 뒤에만 직원 prompt에 배정됩니다/);
  assert.match(app, /게임 엔진 프로필/);
  assert.match(app, /value="phaser_2d"/);
  assert.match(server, /game_engine_profile AS/);
  assert.match(server, /sync-curated-skills/);
  assert.match(server, /assignCuratedSkills/);
  assert.match(server, /SELECT id, slug FROM skills/);
  assert.doesNotMatch(server, /RETURNING skill\.slug/);
});
