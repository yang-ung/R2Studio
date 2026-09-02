# REST API

## 계약

- Base URL: `/api`
- 요청·응답: `application/json` (`204 No Content` 제외)
- 요청 본문 제한: 256 KiB
- CORS: Web의 `/api` same-origin proxy는 browser `Origin` header를 API에 전달하지 않아 내부 proxy 요청이 cross-origin 요청으로 오인되지 않는다. API 직접 browser 요청은 `R2STUDIO_API_CORS_ALLOWED_ORIGINS`의 exact HTTPS origin만 허용하며, 허용된 preflight는 `GET, POST, PUT, PATCH`와 `Authorization, Content-Type, X-R2-Company-Id, X-Request-Id`만 열고 cookie credential은 허용하지 않는다.
- 요청 제한: `/health`, `/ready`, 성공한 CORS preflight를 제외한 `/api` 요청은 socket peer IP별 고정 window rate limit을 적용한다. `X-Forwarded-For`는 신뢰하지 않으므로 trusted proxy 배포에는 별도 edge limiter가 필요하다.
- 인증: `GET /health`, `GET /ready`를 제외한 모든 endpoint는 `Authorization: Bearer <opaque-token>`을 요구한다.
- 회사 범위: token의 활성 membership 하나를 사용한다. 활성 membership이 둘 이상이면 `X-R2-Company-Id: <uuid>`로 하나를 선택해야 한다. 이 header는 하이픈 UUID 표기 하나여야 하며 빈 값, 복수 값, 비 UUID 값은 token DB 조회 전에 거부한다.
- 날짜: ISO 8601 UTC 문자열
- ID: UUID. Issue 표시 식별자는 `R2-{number}` 형식이다.

token 원문은 DB에 저장하지 않고 SHA-256 hash만 저장한다. API 시작에는 `R2STUDIO_AUTH_MODE=bootstrap | preprovisioned`를 명시해야 한다. `bootstrap`은 유효한 `R2STUDIO_BOOTSTRAP_TOKEN`을 반드시 요구하고, `021`의 관리자 bootstrap binding과 일치하는 principal, membership, token만 만든다. binding 없는 기존 custom tenant와 다른 company·subject·display name·kind·role·label 요청은 거부된다. 기존 principal/membership이 `disabled`이거나 현재 bootstrap token이 `revoked` 또는 만료되었으면 API는 이를 재활성화하지 않고 시작을 중단한다. 활성 bootstrap identity에서 token 값을 바꾸면 같은 label의 이전 **활성** token만 revoke한다. `preprovisioned`는 bootstrap token을 허용하지 않으며, 이미 provision된 active token·principal·membership을 사용한다. public token 발급·binding 변경·만료 관리 API와 OIDC는 아직 없다.

`owner`는 모든 endpoint를 수행할 수 있다. `operator`는 Goal/Project/Issue/Task 변경과 Skill 제안을 수행하고, `reviewer`는 Issue review, `approver`는 Wiki·memory·Skill·Legacy Approval 결정을 수행한다. `viewer`는 역할 제한이 없는 조회만 수행한다. 모든 resource query는 선택된 company ID로 application-level filter를 적용하고, request transaction의 DB context와 `r2studio_api` tenant RLS가 같은 company row만 허용한다. API runtime role은 auth table을 직접 읽거나 쓰지 않는다. DB credential 탈취 시 임의 context 설정을 막는 user-to-DB identity는 아직 없다.

`GET /memory-proposals`는 후보의 `visibility: "personal" | "shared"`와 생성 Agent 정보를 반환한다. 승인 endpoint는 `personal` 후보를 해당 Agent의 개인 Wiki(`scope: "agent"`, `scopeRef: agent slug`)로, `shared` 후보를 공용 Wiki로 승격한다. Wiki 생성 시 `scope: "agent"`와 해당 직원 slug를 `scopeRef`로 지정하면 그 직원 Runtime에만 문서가 주입된다.

대시보드는 `GET /session`의 서버 확정 역할을 먼저 읽고, owner 전용 `/agents`와 owner·approver 전용 `/approvals` 요청 및 조작 버튼을 해당 역할에서만 사용한다. 클라이언트의 이 분기는 UX를 위한 것이며, 권한의 최종 경계는 각 API endpoint의 서버 검사다.

Bearer 누락·형식 오류·무효 token은 `401`, 비활성 principal/membership 또는 역할 거부는 `403`, 비허용 browser origin은 `403` (`CORS_ORIGIN_DENIED`), 복수 membership에서 회사 header를 생략하거나 잘못된 header 형식은 `400`이다. JSON 256 KiB 초과는 `413` (`REQUEST_BODY_TOO_LARGE`), socket peer 요청 한도 초과는 `429` (`RATE_LIMITED`, `Retry-After` 포함), Zod 입력 검증 실패는 `400`, 존재하지 않는 자원은 `404`, 상태 불변조건 위반은 `409`, 예상하지 못한 오류는 `500`을 반환한다. 오류 응답의 기본 형태는 다음과 같다.

```json
{ "error": "사람이 이해할 수 있는 오류 메시지" }
```

인증·workspace 정책 오류에는 안정적인 `code`도 포함된다. 응답과 서버 오류 로그는 redaction을 적용하지만, 이를 비밀 관리 시스템으로 간주해서는 안 된다.

## 상태 값

- Goal: `draft | active | paused | achieved | cancelled`
- Project: `planned | active | paused | completed | cancelled`
- Issue: `todo | in_progress | blocked | in_review | done | needs_approval | failed | paused | cancelled`
- Legacy Task: `todo | in_progress | blocked | in_review | done | needs_approval | failed`
- Agent: `active | paused | error`
- Proposal/Approval/Skill: `pending | approved | rejected`
- Runtime: `deterministic | openai_responses | codex_cli | http`

## Endpoint 목록

### 시스템과 대시보드

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/health` | 인증 없이 최소 DB 연결과 서버 시각 확인 |
| `GET` | `/ready` | 인증 없이 API migration·인증·release revision readiness 확인 |
| `GET` | `/session` | 현재 Bearer token으로 확정된 principal, company, membership role 조회 |
| `GET` | `/verifiers` | source-controlled verifier catalog 조회 |
| `GET` | `/dashboard` | 회사, 직원, Task 집계, 기억 후보, 최근 실행 조회 |
| `POST` | `/commands` | 자연어 지시를 LLM으로 Goal과 첫 Issue로 구조화 |
| `GET` | `/agency-agent-templates` | vendored Agency Agents 고용 템플릿 목록 (owner) |
| `POST` | `/agents` | Agency Agents 기본 프롬프트로 직원 고용 (owner) |
| `GET` | `/collaboration-handoffs` | 직원 간 협업 요청과 연결 산출물 조회 |
| `POST` | `/collaboration-handoffs` | Issue 기반 검토·재사용·자문 요청 생성 (owner/operator) |
| `PATCH` | `/collaboration-handoffs/:id` | 협업 요청 수락·완료·취소 (owner/operator) |

`GET /health`는 `SELECT 1`이 성공하면 `200`과 `{ "ok": true, "now": "..." }`를 반환한다. migration 집합, usable 인증 주체, build revision은 검사하지 않는다.

`GET /ready`는 API process의 deployment readiness다. 현재 artifact manifest의 migration **파일명과 SHA-256**이 `schema_migrations`의 적용 이름·checksum과 정확히 같고, `bootstrap` mode에서는 현재 bootstrap token hash에, `preprovisioned` mode에서는 임의의 만료되지 않은 active token에 active principal과 active membership이 연결되며, `R2STUDIO_EXPECTED_BUILD_REVISION`이 있고 API runtime의 `R2STUDIO_BUILD_REVISION`과 같고 `development-unverified`가 아닐 때만 `200`을 반환한다. `checksum` 열이 없는 legacy name-only 상태는 `migration_checksum_unrecorded`, 저장값과 artifact digest가 다르면 `migration_checksum_mismatch`로 같은 JSON 형태의 `503`을 반환한다.

```json
{
  "ready": true,
  "checkedAt": "2026-08-30T00:00:00.000Z",
  "authMode": "bootstrap",
  "buildRevision": "release-20260830",
  "expectedBuildRevision": "release-20260830",
  "migration": {
    "expectedCount": 15,
    "appliedCount": 15,
    "missing": [],
    "unexpected": []
  },
  "authUsable": true,
  "reasons": []
}
```

`reasons`에는 `migration_manifest_missing`, `migration_state_unavailable`, `migration_missing`, `migration_unexpected`, `bootstrap_token_binding_missing`, `authentication_state_unavailable`, `authentication_unusable`, `build_revision_expected_missing`, `build_revision_mismatch`, `build_revision_unverified`가 들어갈 수 있다. `ready`는 Worker scheduler·lease recovery, Runtime credential/egress, `runner`의 authenticated `/v1/health`, runner profile, candidate provider/writer의 가용성을 검사하거나 포함하지 않는다. 이 항목들은 Worker 및 runner의 별도 preflight 경계다.

`GET /session` 응답은 token 원문이나 token hash를 포함하지 않는다.

```json
{
  "principalId": "00000000-0000-4000-8000-000000000901",
  "companyId": "00000000-0000-4000-8000-000000000001",
  "role": "operator",
  "displayName": "Operations On-call"
}
```

### 자연어 회사 지시

`POST /commands`는 `owner` 또는 `operator`만 호출할 수 있다. 본문은 아래처럼 사람의 자연어 지시 하나다.

```json
{ "instruction": "다음 분기 신규 고객 확보를 위한 목표를 세우고 첫 조사 업무를 적절한 직원에게 배정해." }
```

API는 활성 직원의 ID·이름·역할만 Planner에 제공하고, 응답을 schema로 재검증한 다음 Goal 하나와 첫 Issue 하나를 같은 transaction으로 저장한다. Planner는 등록된 활성 직원에게만 배정할 수 있다. LLM은 실행 도구, 예산, 위험 등급을 결정하지 못한다. 서버는 생성 Issue에 `filesystem`만 허용하는 `low` / `evidence_only` 계약, 외부 action 0, 최대 2회·300초의 예산을 고정한다. 외부 발송·배포·결제·삭제·권한 변경은 이 endpoint로 실행되지 않는다.

`OPENAI_API_KEY` 또는 `R2STUDIO_PLANNER_MODEL`이 없거나 모델 응답이 계약 형식과 맞지 않으면 API는 `503`으로 실패하며, 임의의 초안으로 대체하지 않는다.

### Agency Agents 기반 직원 고용

`GET /agency-agent-templates`는 vendored Agency Agents snapshot에서 frontmatter를 가진 역할 템플릿만 반환한다. 각 항목에는 원본 영문 설명과 함께 부서의 한국어 이름, 한국어 역할 설명, 프롬프트 기반 핵심 역량 목록을 제공한다. 이 역량은 역할 프롬프트의 전문 분야를 고르기 위한 메타데이터이며 R2Studio Skill 객체·실행 권한을 뜻하지 않는다. `scripts`, `integrations`, `strategy`, `examples`는 실행 가능한 직원 템플릿으로 노출하지 않는다.

`POST /agents`는 owner만 호출할 수 있다.

```json
{
  "slug": "frontend-developer",
  "name": "프론트엔드 직원",
  "templateSlug": "engineering/engineering-frontend-developer",
  "runtimeType": "codex_cli",
  "model": "gpt-5.3-codex-spark"
}
```

고용 transaction은 선택된 snapshot 원문을 직원의 `system_prompt`와 활성 prompt-profile v1에 함께 고정한다. 이후 원본 library가 변경되거나 업데이트되어도 기존 직원의 실행 프롬프트는 바뀌지 않는다. 고용 endpoint는 Skill·외부 도구·workspace 외 권한·실행 계약을 부여하지 않으며, Worker checkout은 기존 정책과 Issue 계약을 그대로 적용한다.

### 직원 간 협업

협업 요청은 직원의 고정 역할을 대체하지 않는다. 요청자는 관련 Issue와 `review`(산출물 검토), `reuse`(지식·Skill 재사용), `consultation`(전문 자문) 중 하나를 지정하고, 수신 직원은 다음 Runtime prompt에서 대기 요청과 해당 Issue의 기록된 work product 제목을 읽는다. 요청은 `pending → accepted → completed` 또는 `cancelled`로만 전환한다. Worker가 요청 상태를 완료로 바꾸거나 외부 행동을 수행하지 않으며, 상태 변경은 owner/operator의 명시적 조작이다.

### Goal

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/goals` | Issue·완료·산출물 집계를 포함한 Goal 목록 |
| `POST` | `/goals` | Goal 생성 |
| `PATCH` | `/goals/:id/status` | Goal 상태 변경 |

생성 본문:

```json
{
  "title": "검증 가능한 목표",
  "description": "목표의 범위와 기대 결과를 설명한다.",
  "acceptanceCriteria": ["모든 필수 테스트가 통과한다"],
  "ownerAgentId": null,
  "parentGoalId": null,
  "targetAt": null
}
```

`achieved` 전환은 연결 Issue가 하나 이상이고, 모두 `done`이며, 연결된 work product가 하나 이상일 때만 허용된다.

### Project와 Issue

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/projects` | Project 목록 |
| `GET` | `/projects/:id/pipeline` | Project별 Issue·실행·검증·산출물·회의·협업 전달을 단계별로 집계한 읽기 전용 실행 흐름 |
| `POST` | `/projects` | Project 생성 및 선택적 Goal 연결 |
| `GET` | `/issues?projectId={uuid}` | Issue 목록; Project 필터는 선택, 각 row에 `statusVersion` 포함 |
| `POST` | `/issues` | Issue 생성 |
| `PUT` | `/issues/:id/acceptance-criteria` | 새 criterion revision 생성 |
| `PUT` | `/issues/:id/execution-contract` | 새 실행 계약 revision 생성 |
| `PATCH` | `/issues/:id/status` | 운영 상태 변경 및 선택적 comment 기록 |
| `POST` | `/issues/:id/review` | 인증된 `owner` 또는 `reviewer`의 승인 또는 반려 결정 |
| `POST` | `/issues/:id/comments` | 사람이 업무 활동에 댓글 추가 |
| `POST` | `/issues/:id/dependencies` | blocker Issue 연결; cycle과 review/완료 상태 변경 차단 |
| `GET` | `/issues/:id/activity` | comment, activity, 산출물, checkpoint, 실행 기록 조회 |

`GET /issues/:id/activity`의 failed run과 그 Issue checkpoint에는 `errorClass`, `errorFingerprint`가 포함된다. fingerprint는 redaction한 오류에서 execution별 UUID·SHA-256·숫자를 제거해 만든 64자리 SHA-256이며, 동일 오류 집계용 값이지 자동 재시도 승인이나 원문 오류의 대체물이 아니다.

`POST /issues/:id/comments`는 `owner`, `operator`, `reviewer`, `approver`가 `{ "bodyMarkdown": "..." }`을 보내면 사람 댓글과 `issue.comment.created` 활동 이벤트를 함께 남긴다. 본문은 공백 제거 후 1~5,000자여야 한다.

`POST /agents`는 Agency Agents 카탈로그의 `templateSlug`로 직원을 고용한다. 생성되는 직원은 같은 transaction에서 immutable 활성 프롬프트 profile v1과 연결되며, profile 없이 임시 직원 row가 commit되지 않는다.

`POST /issues/:id/dependencies`는 같은 회사의 `{ "blockerIssueId": "<uuid>" }`만 받는다. 자기 참조는 `400`, 존재하지 않는 대상은 `404`다. 이미 있는 동일 edge는 상태를 바꾸지 않는 idempotent `204`이며 activity를 추가하지 않는다. 새 edge는 회사 단위 transaction lock과 재귀 의존성 탐색으로 순환을 `409`로 거부한다. 대상 Issue가 `in_review` 또는 `done`이면 완료 근거와 blocker 판정이 뒤늦게 바뀌지 않도록 새 edge를 `409`로 거부한다. 의존성 변경과 Issue 상태 승격은 같은 Issue row lock으로 직렬화한다.

Project 생성 본문은 raw host path 대신 선택적인 logical workspace를 쓴다.

```json
{
  "goalId": "00000000-0000-4000-8000-000000000201",
  "slug": "core",
  "name": "Core",
  "description": "핵심 구현 workspace",
  "workspace": {
    "rootKey": "agents",
    "relativePath": "lin/workspace"
  }
}
```

`workspace`는 `null`일 수 있다. 설정하면 `rootKey`와 `relativePath`만 포함해야 하며, `relativePath`의 절대 경로, `..`, 역슬래시, 빈/`.` segment는 거부된다. `rootKey`는 API process의 `R2STUDIO_WORKSPACE_ROOTS_JSON`에 있어야 한다. `null`이면 기본 허용 root(`agents`) 아래 `<project-slug>` logical workspace를 생성한다. 생성 API는 검증된 허용 root 안에서 project directory를 함께 준비한다. 실제 directory·`realpath` containment·symlink escape 검사는 Worker가 아닌 trusted runner stage에서 수행된다. `deliveryProfile`은 `standard`(기본) 또는 `web_game`이다. `engineProfile`은 `auto | vanilla_canvas | phaser_2d | godot_2d | unity_3d`이며 기본값은 `auto`다. 이 값은 프로젝트의 기술 전제로 Worker prompt에 들어가며 실행 권한을 바꾸지 않는다. `web_game` 생성은 영속 `gameplay_qa` 납품 게이트를 같이 만들며, 응답과 `GET /projects`는 `workspaceRootKey`, `workspaceRelativePath`, `deliveryProfile`, `engineProfile`을 반환한다. 이전 `workspacePath` 입력은 더 이상 허용하지 않는다.

`GET /projects/:id/pipeline`은 Issue 제목·역할·부모 관계와 실제 DB evidence를 사용해 `기획`, `구현`, `독립 검증`, `릴리스 점검`, `후속 업무`를 분류한다. 각 단계는 Issue별 담당자·상태와 heartbeat run, verifier run/PASS, work product, meeting, handoff 수를 반환한다. 이는 계획 문장이 아니라 이미 저장된 실행 이력의 읽기 모델이다. `web_game` Project의 `gameplayQa`는 `project_delivery_gates`에서 읽는다. 대표는 `pending → running`으로 QA Issue를 자동 배정하고, 그 Issue가 독립 verifier를 통과해 `done`이면 `needs_approval`로 전이한다. 실제 재미·조작감 수용은 자동화하지 않으며, owner/approver가 `POST /projects/:id/gameplay-qa/approve`에 10자 이상 `decisionNote`를 남길 때만 `passed`가 된다. Project 완료 집계는 이 gate가 `passed`가 아니면 거부된다.

Issue 생성 본문:

```json
{
  "projectId": "00000000-0000-4000-8000-000000000301",
  "goalId": "00000000-0000-4000-8000-000000000201",
  "parentIssueId": null,
  "assigneeAgentId": "00000000-0000-4000-8000-000000000012",
  "title": "기능 구현",
  "description": "범위, 비범위, 제약을 포함한 실행 설명이다.",
  "acceptanceCriteria": [
    {
      "id": "typecheck",
      "description": "타입 검사가 통과한다.",
      "verifierKey": "npm.typecheck.v1",
      "verifierConfig": {}
    },
    {
      "id": "report",
      "description": "검증 보고서가 생성된다.",
      "verifierKey": "workspace.file.v1",
      "verifierConfig": { "artifactPath": "reports/verification.md" }
    }
  ],
  "executionContract": {
    "scope": {
      "includePaths": ["src", "test"],
      "excludePaths": ["runtime/codex-auth"],
      "summary": "src와 test 안의 TypeScript 구현 및 검증만 변경한다."
    },
    "allowedTools": ["filesystem", "git", "test"],
    "deliveryMode": "candidate_required",
    "riskClass": "medium",
    "budget": {
      "maxIterations": 4,
      "maxRuntimeSeconds": 900,
      "maxCostCents": 100,
      "maxFailures": 2,
      "maxExternalActions": 0
    },
    "stopConditions": {
      "stopOnScopeViolation": true,
      "stopOnSensitiveInput": true,
      "stopOnApprovalRequired": true,
      "stopOnVerifierConflict": true
    },
    "rollbackPlan": {
      "strategy": "git_revert",
      "instructions": "검증 실패 또는 범위 위반 시 이 Issue가 만든 commit만 revert하고 checkpoint에 근거를 남긴다."
    },
    "escalationOwner": "CTO on-call"
  },
  "priority": 2
}
```

`acceptanceCriteria`와 `executionContract`는 모두 필수다. `acceptanceCriteria`는 하나 이상이어야 하며, 빈 배열·객체/문자열 혼합·중복 criterion ID·미등록 `verifierKey`는 `400`으로 거부된다. 구조화 criterion은 `id`, `description`, `verifierKey`, `verifierConfig`를 가진다. 허용 key는 `GET /api/verifiers`가 반환하며 현재 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`이다. criterion 입력은 명령·인자·환경을 정할 수 없다. 모든 등록 verifier는 Builder의 Project 또는 Issue 담당 Agent logical workspace reference와 criterion ID/key/definition digest를 trusted runner의 단일 `verification_batch`에 전달하며 Worker 안에서 실행하지 않는다. `workspace.file.v1`만 안전한 `artifactPath`를 추가한다. source fingerprint·artifact metadata·realpath·manifest SHA-256·generation provenance는 runner만 수행한다. runner endpoint/token/`verification_batch` capability 부재는 checkout에서 fail-closed하며, bundled runner는 persistent stager control probe가 실패해도 health `ready=false`와 빈 capability를 반환한다. Builder가 logical workspace를 current generation에서 해석하지 못하거나 raw source/current pointer freshness가 맞지 않으면 verifier batch가 fail-closed해 `in_review` 승격을 막는다.

command criterion을 포함한 batch는 `npm.typecheck.v1` control-plane baseline을 먼저 실행한다. `workspace.file.v1`만 가진 batch는 baseline 없이 artifact manifest만 반환한다. baseline은 candidate `tsconfig` 없이 image-owned compiler config와 baked reference suite를 사용한다. `npm.build.v1`은 fixed Vite config와 `web/src/main.tsx` entry를 사용하고, `npm.test.v1`은 같은 suite 뒤 candidate test corpus를 실행한다. command batch response에는 profile `{ id, digest, suiteDigest, trustLevel }`와 실제 baseline PASS receipt가 포함되며 candidate test assertion의 강도는 profile의 독립 증거가 아니다.

`executionContract`는 다음을 모두 가져야 한다.

- `scope`: 하나 이상의 workspace 상대 `includePaths`, 선택적 `excludePaths`, 그리고 10자 이상 `summary`다. 절대 경로, `..`, 빈 path segment, 역슬래시, `~` 시작 path는 거부된다. include/exclude path와 도구는 중복될 수 없고, exclude path가 include path 전체를 제거할 수 없다.
- `allowedTools`: `filesystem | git | test | web` 중 하나 이상의 중복 없는 목록이다.
- `deliveryMode`: 새 계약에서 필수인 완료 산출 방식이다. `candidate_required`는 sealed candidate receipt와 그 후보 대상의 verifier PASS가 있어야만 `in_review`를 허용하는 코드 변경 업무용이고, `evidence_only`는 조사·분석·검증처럼 후보 파일 변경 자체를 완료 조건으로 삼지 않는 업무용이다.
- `riskClass`: `low | medium | high`다.
- `budget`: `maxIterations`(1–100), `maxRuntimeSeconds`(30–7200), `maxCostCents`(0–1,000,000), `maxFailures`(1 이상이며 iteration 이하), `maxExternalActions`(0–100)를 모두 가진다.
- `stopConditions`: `stopOnScopeViolation`, `stopOnSensitiveInput`, `stopOnApprovalRequired`, `stopOnVerifierConflict`가 모두 `true`인 고정 object다.
- `rollbackPlan`: `git_revert | manual | not_applicable` 전략과 3자 이상 실행 지침이다.
- `escalationOwner`: 3자 이상의 사람/역할 식별 문자열이다. 현재 Agent ID나 인증 주체로 검증하지 않는다.

생성은 Issue, criterion revision 1, 실행 계약 revision 1을 한 transaction으로 저장한다. 생성·갱신 응답의 새 `executionContract`에는 non-null `deliveryMode`가 포함된다. `GET /issues` row와 `GET /issues/:id/activity`의 `executionContracts` 이력은 추가로 `formatVersion`을 제공한다. 새 v2 snapshot은 `formatVersion: 2`와 non-null `deliveryMode`를 가지며, migration 이전 v1 snapshot은 원래 SHA-256 결속을 보존하기 위해 `deliveryMode: null`, `formatVersion: 1`로 반환된다. `null`은 `evidence_only`를 명시적으로 선택했다는 뜻이 아니라 **후보 요구가 당시 계약에 기록되지 않았음**을 뜻한다. `executionReady`는 현재 snapshot row가 존재함을 뜻하며, 도구·위험·예산·digest preflight 통과까지 보장하지는 않는다. 새 API로 만든 Issue의 `executionReady`는 `true`다. migration 전 기존 Issue는 계약 revision이 없어 `executionReady: false`일 수 있으며 Worker checkout 대상이 아니다.

기존 클라이언트의 문자열 배열은 읽기 호환을 위해 계속 허용한다. 이 경우 서버는 `ac-001` 형식의 legacy criterion으로 저장하지만 verifier가 없으므로 자동 `in_review` 또는 `done` 근거가 될 수 없다. 생성 응답에는 후속 상태 변경에 사용할 `statusVersion: 1`, 현재 criterion 버전 `criteriaRevision: 1`, 실행 계약 버전 `executionContractRevision: 1`이 포함된다. `GET /issues`는 기존 `acceptanceCriteria: string[]`와 함께 현재 구조화 `criteria`, `criteriaRevision`, `executionContractRevision`, `statusVersion`을 반환한다.

legacy 또는 실패한 계약은 다음 endpoint로 새 revision을 만든다.

```json
PUT /api/issues/{id}/acceptance-criteria
{
  "expectedStatusVersion": 1,
  "acceptanceCriteria": [
    {
      "id": "report",
      "description": "검증 보고서가 생성된다.",
      "verifierKey": "workspace.file.v1",
      "verifierConfig": { "artifactPath": "reports/verification.md" }
    }
  ],
  "comment": "legacy criterion을 등록 verifier 계약으로 교체한다."
}
```

이 endpoint는 `todo | blocked | failed` 상태에서만 현재 `statusVersion`과 일치할 때 동작한다. 과거 criterion과 verifier result는 삭제하지 않으며, 성공 시 `criteriaRevision`과 `statusVersion`이 각각 증가한다.

실행 계약도 별도 revision으로만 교체한다. 요청의 `executionContract` object는 Issue 생성 본문과 같은 완전한 형식을 사용한다.

```json
PUT /api/issues/{id}/execution-contract
{
  "expectedStatusVersion": 3,
  "executionContract": {
    "scope": {
      "includePaths": ["src", "test"],
      "excludePaths": ["runtime/codex-auth"],
      "summary": "실패 원인을 재현한 뒤 src와 test의 구현 및 검증만 수정한다."
    },
    "allowedTools": ["filesystem", "git", "test"],
    "deliveryMode": "candidate_required",
    "riskClass": "medium",
    "budget": {
      "maxIterations": 5,
      "maxRuntimeSeconds": 900,
      "maxCostCents": 150,
      "maxFailures": 2,
      "maxExternalActions": 0
    },
    "stopConditions": {
      "stopOnScopeViolation": true,
      "stopOnSensitiveInput": true,
      "stopOnApprovalRequired": true,
      "stopOnVerifierConflict": true
    },
    "rollbackPlan": {
      "strategy": "git_revert",
      "instructions": "새 revision에서 만든 변경만 revert하고 원인과 복구 결과를 checkpoint에 기록한다."
    },
    "escalationOwner": "CTO on-call"
  },
  "comment": "실패 원인을 반영해 반복·비용 한도를 재설정한다."
}
```

이 endpoint는 `todo | blocked | failed`에서만 동작하고 현재 `expectedStatusVersion`이 일치해야 한다. 활성 checkout lease가 있으면 `409`이다. 요청의 새 contract에는 `deliveryMode`가 반드시 있어야 한다. 성공 시 기존 snapshot을 수정하거나 삭제하지 않고 새 `executionContractRevision`과 SHA-256 digest를 추가하며, `statusVersion`도 1 증가한다. 기존 계약이 없는 legacy Issue는 이 endpoint로 첫 revision 1을 등록할 수 있다. v1 snapshot은 이 경로로 수정하지 않으며, 후보 요구를 명시하려면 새 v2 revision을 만든다. 운영 대시보드는 이 두 `PUT` endpoint를 같은 상태의 owner/operator에게만 노출하고, 변경 사유·다음 검증 방법을 3자 이상 받는다. 저장 성공 뒤에는 최신 Issue를 다시 읽어 stale version으로 재개하지 않는다.

Issue `identifier`는 서버가 PostgreSQL sequence로 생성하는 읽기 전용 값이다. 동시 생성 요청도 서로 다른 `R2-{number}` identifier를 받는다.

일반 상태 변경 본문은 다음과 같다.

```json
{
  "status": "in_progress",
  "expectedStatusVersion": 1,
  "comment": "차단 조건이 해소되어 검증 가능한 구현을 시작한다."
}
```

`expectedStatusVersion`은 양의 정수로 필수이며 성공 응답은 증가한 `statusVersion`을 반환한다. 일반 `PATCH`가 받는 상태는 `todo | in_progress | blocked | failed | paused | cancelled`다. `in_review`, `done`, `needs_approval`은 입력 단계에서 `400`으로 거부되며, 허용되지 않은 출발 상태·오래된 version·미해결 blocker는 `409`으로 거부된다.

현재 중앙 전이표는 다음과 같다.

| 주체 | 허용 전이 |
|---|---|
| 운영자 `PATCH` | `todo → in_progress\|blocked\|failed\|paused\|cancelled`, `in_progress → blocked\|failed\|paused\|cancelled`, `blocked → todo\|in_progress\|failed\|paused\|cancelled`, `in_review → paused\|cancelled`, `needs_approval → paused\|cancelled`, `failed → todo\|paused\|cancelled`, `paused → todo\|cancelled` |
| Worker | `todo → in_progress\|blocked\|in_review\|failed`, `in_progress → blocked\|in_review\|failed` |
| Reviewer | `in_review → done\|blocked` |

Worker가 `done` 또는 `in_review`를 요청하면 checkpoint blocker가 비어 있고 **현재 criterion revision 및 실행 계약 revision의 모든 source-controlled Builder verifier batch가 PASS**하며 exact resolved target, original logical workspace, generation ID/content SHA-256/stage format, workspace fingerprint, local verifier image ID를 저장할 수 있을 때만 `in_review`로 저장된다. 같은 transaction에서 이 Builder verification run ID가 Issue review source로 pin된다. `candidate_required`이면 trusted provider가 현재 Issue·Builder heartbeat·실행 계약·logical workspace·normalized scope에 결속된 full sealed receipt를 제공해야 하고, Worker는 그 exact candidate target만 batch로 보낸다. provider가 checkout 전에 없으면 `candidate_receipt_provider_unavailable`으로 Runtime 호출·heartbeat run·비용 예약 없이 `blocked`가 되며, 완료 후보에서 receipt가 없으면 `candidate_receipt_missing`으로 `blocked`가 된다. 두 경우 모두 current-stage fallback이나 `in_review` 승격은 없다. `evidence_only`와 v1 legacy snapshot만 receipt가 없을 때 기존 current-stage verification branch를 사용할 수 있다. Runtime checkpoint의 `verification` 문자열과 artifact 목록은 사람이 읽는 관찰 기록이며 gate 입력이 아니다. candidate target은 Runtime 결과·checkpoint·이 API의 request body에서 받지 않는다. `workspace.file.v1`은 Worker가 artifact metadata·realpath·manifest SHA-256을 만들지 않고 runner의 sanitized generation에서 안전한 상대 경로·일반 파일·symlink 거부·10 MiB 상한·streaming SHA-256을 검증해 요청 경로와 일치하는 artifact manifest를 반환할 때만 PASS다. `npm.*` verifier는 Worker가 직접 실행하지 않고 logical workspace와 고정 verifier key/digest를 trusted runner의 batch로 요청하며 runner가 timeout과 generation fingerprint를 결정한다. persistent trusted stager는 current-stage Builder batch 전후 raw source와 current pointer가 같은지도 확인한다. Worker는 response의 request ID, registry/contract digest, criterion set, artifact binding, manifest SHA-256, target/image provenance가 모두 맞을 때만 `pass=0`, `fail=nonzero`, `timeout/error=null` 결과를 인정한다. Issue별 Approval 흐름은 아직 없으므로 Worker의 `needs_approval` 요청은 `blocked`로 저장된다.

`paused`와 `cancelled`는 `owner` 또는 `operator`만 실행 중 Issue lease를 무효화할 수 있는 전이다. 둘 다 review-source pin을 비우고 해당 `started` heartbeat를 각각 `operator_paused` 또는 `operator_cancelled` 사유의 `superseded`로 남겨 늦은 결과 저장을 차단한다. `paused`는 terminal이 아니지만 review 근거를 재사용하지 않으며 `todo`로만 재개한다. `cancelled`는 terminal이다. Worker는 250ms polling으로 두 상태를 확인해 signal-aware OpenAI·HTTP adapter와 로컬 Codex process group에 abort signal을 보낸다. 기본 runner의 원격 Codex job에는 아직 취소 endpoint가 없으므로 이미 시작된 runner job·외부 호출의 종료를 보장하지 않는다. Agent lock은 Runtime의 `finally` 또는 lease 만료까지 유지한다.

추가로 Builder batch에는 non-null control profile과, 현재 `npm.typecheck.v1` definition digest·같은 generation/workspace fingerprint·`pass/exitCode 0`을 가진 baseline receipt가 있어야 한다. 둘 중 하나라도 없거나 형식이 다르면 `in_review`가 아니라 `blocked`다.

실행 전 Worker checkout은 계약이 없거나 digest 검증에 실패한 Issue, trusted receipt provider가 없는 `candidate_required` 계약, 고위험 계약, `web`을 포함하면서 `maxExternalActions: 0`인 계약, `maxExternalActions > 0`인 계약, 담당 Agent 정책에 없는 도구를 요구한 계약, Agent 월 예산 또는 계약의 반복·실패·예약 비용 한도를 넘은 계약, 필요한 runner endpoint/token이 없는 계약을 fail-closed 한다. 이 경우 Runtime과 `heartbeat_runs`를 만들지 않고 Issue를 `blocked`로 전환하며, `issue_checkpoints`에 blocker/next action, `activity_events`에 `issue.checkout.blocked`를 남긴다. provider 부재의 안정적인 reason code는 `candidate_receipt_provider_unavailable`이다. 계약 도구가 담당 Agent 정책의 부분집합일 때만 Runtime에는 계약의 `allowedTools` 목록을 그대로 전달하고, Runtime timeout은 Agent와 계약 상한 중 작은 값으로 제한한다.

`scope`, `stopConditions`, `rollbackPlan`, `escalationOwner`는 형식 검증 후 Runtime prompt에 전달·기록되는 계약 값이다. API Bearer 인증·회사/역할 검사는 구현되었지만, 파일시스템 sandbox, 경로별 OS 권한, scope 위반 감시, stop condition 신호 감시, 호출 단위 external-action accounting, Issue별 Approval은 아직 구현되지 않았다. 따라서 이 필드는 적대적 Runtime에 대한 보안 경계나 실제 외부 행동 권한 부여로 해석하면 안 된다.

Reviewer 결정 본문은 다음과 같다.

```json
{
  "decision": "approve",
  "expectedStatusVersion": 2,
  "comment": "수락 조건과 산출물의 근거를 독립적으로 확인했다."
}
```

호출자는 같은 회사의 `owner` 또는 `reviewer` membership이어야 한다. `approve`는 `done`, `reject`는 `blocked`로 전환한다. `approve`에는 현재 Issue의 `criteriaRevision`, `statusVersion`, 실행 계약 revision/digest, registry digest와 일치하는 **Reviewer source PASS batch**뿐 아니라, Issue가 pin한 Builder run과 동일한 exact stage/candidate target, candidate full provenance(해당 시), local verifier image ID, original logical workspace, generation ID/content SHA-256/stage format, workspace fingerprint가 추가로 필요하다. 승인 경로는 현재 contract snapshot을 다시 canonical hash로 검증하므로 저장 row가 digest 없이 변조됐으면 `409`으로 거부한다. Reviewer Worker는 `in_review` Issue를 선택해 자신의 현재 Agent/Project workspace 설정을 재해석하지 않고 Builder source run의 stored target과 image ID를 request pin으로 보낸다. 정상 batch가 실패하거나 target/image/provenance pin이 없거나 무효이면 Worker가 `review_generation_pin_missing` 또는 batch 실패로 Issue를 `blocked`로 전환한다. 고위험 계약은 Issue Approval 모델이 구현될 때까지 Reviewer verifier도 시작하지 않고 fail-closed 한다. `in_review`가 아닌 현재 상태, 오래된 version, exact Reviewer PASS batch 누락은 `409`으로 거부한다. 성공 시 comment와 `issue.review.approved` 또는 `issue.review.rejected` activity가 동일 transaction으로 남고 human actor principal도 기록된다. 이 검사는 application level authorization이며 PostgreSQL RLS/service role이나 OIDC를 대체하지 않는다. workspace fingerprint는 runner sanitized generation content hash다. Builder freshness는 current-stage batch 전후 raw source/current pointer를 확인하지만 Reviewer는 historical target을 재현하므로 이후 raw source 변경을 자동 재검증하지 않는다. generation provenance는 WORM evidence store가 아니다.

Reviewer profile 네 필드와 local verifier image ID는 Builder source run과 정확히 같아야 하고, Reviewer 자신의 baseline receipt도 Reviewer의 stored generation/workspace fingerprint와 exact target에 결속돼야 한다. 이 비교 또는 receipt 검증이 실패한 `approve`는 `409`이다.

`GET /issues/:id/activity`는 checkpoint의 관찰 메모와 별도로 `runs`(실행 계약 revision/digest 포함), `verificationRuns`(source, criterion/실행 계약 revision, registry/contract digest, nullable workspace/generation provenance, `verificationTargetKind`, nullable `verifierImageDigest`, `environmentFingerprint`, artifact manifest), `verificationResults`(criterion ID, key, outcome, exit code, duration, output excerpt, artifact hash), `executionContracts`(최신부터의 API-level append-only 계약 snapshot과 `deliveryMode`/`formatVersion`), 현재 `reviewSourceVerificationRunId`를 반환한다. `verificationTargetKind`는 resolved evidence에서만 `stage_pin | candidate`이다. candidate row는 internal `CandidateGenerationPin`의 일부를 재조합할 수 없도록 workspace fingerprint와 generation ID/content/stage/workspace fields를 모두 `null`로 돌려주며 candidate provenance·execution ID를 전혀 노출하지 않는다. 같은 이유로 candidate row의 `environmentFingerprint`에서는 generation binding을 가진 `controlProfileReceipt`도 제거한다. 현재 API/UI는 target 종류를 표시할 뿐 candidate manifest·파일 diff·source apply 제어를 제공하지 않는다. legacy·오류 batch의 target/image 필드는 `null`이며 review source나 approve 근거가 될 수 없다. 등록 verifier가 하나라도 있는 stage batch의 workspace fingerprint는 runner sanitized generation content hash이며 Worker는 response binding 검증 뒤에만 이를 저장한다. `reviewSourceVerificationRunId`는 `in_review` 동안 Builder source run을 가리키며 reject·reviewer failure·완료 후에는 `null`이다. 어느 값도 host tamper-proof/WORM evidence copy는 아니다. output excerpt는 길이 제한과 best-effort secret redaction을 적용하지만, arbitrary encoding·artifact 파일·외부 시스템의 비밀 유출을 완전하게 막지는 못한다.

각 verification run의 `environmentFingerprint`에는 `controlProfile`, `controlProfileReceipt`, `verifierImageDigest`도 포함된다. 마지막 값은 runner가 batch 시작에 Docker tag를 실제 local image ID로 해석한 64자리 SHA-256이며 baseline과 모든 command criterion에 공통이다. 이는 local execution equality evidence일 뿐 OCI image digest/attestation 또는 signed external provenance를 뜻하지 않는다.

### Agent

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/agents` | owner 전용 Runtime·예산·도구 정책을 포함한 직원 목록 |
| `GET` | `/agents/execution-profiles` | owner/operator용 Issue 생성 보조 프로필(도구·workspace 준비 상태) |
| `PATCH` | `/agents/:id/policy` | 직원 실행 정책 전체 교체 |

정책 변경 본문:

```json
{
  "runtimeType": "codex_cli",
  "model": null,
  "wakeIntervalSeconds": 900,
  "heartbeatMode": "task_assigned",
  "maxRuntimeSeconds": 900,
  "maxMonthlyCents": 5000,
  "estimatedRunCents": 10,
  "allowedTools": ["filesystem", "git", "test"],
  "status": "active",
  "workspace": {
    "rootKey": "agents",
    "relativePath": "lin/workspace"
  }
}
```

`workspace`는 생략하면 기존 logical reference를 유지한다. `null`이면 legacy raw `workspace_path`와 명시적 reference를 지우고 `agents/<agent-slug>/workspace` 기본 경로를 사용한다. object면 Project workspace와 같은 `{ rootKey, relativePath }` 검증을 통과해야 하며, raw path는 받아들이지 않는다. object 또는 `null`을 저장할 때는 legacy raw path도 함께 제거한다.

`GET /agents/execution-profiles`는 `owner` 또는 `operator`가 호출할 수 있다. 각 row는 `id`, `name`, `role`, `status`, `allowedTools`, `workspaceConfigured`를 반환한다. `workspaceConfigured: false`는 legacy raw `workspace_path`가 남아 Worker가 실행 전에 차단한다는 뜻이다. 이 endpoint는 예산·model·raw host path를 노출하지 않으며, Issue form이 실제 Agent policy 밖의 도구를 기본 선택하지 않도록 하기 위한 read-only 보조 정보다.

### 직원 프롬프트 프로필

직원별 prompt는 `agents.system_prompt`를 직접 수정하지 않는다. 활성 `agent_prompt_profiles` revision을 Worker가 heartbeat 시작 시 고정한다. `GET /agents`의 owner 응답은 `activePromptProfileId`, `activePromptProfileVersion`, `activePromptProfileDigest`를 추가로 제공한다.

| Method | Path | 권한 | 동작 |
| --- | --- | --- | --- |
| `GET` | `/agents/:id/prompt-profiles` | owner | 해당 직원의 revision과 템플릿/overlay 원문 조회 |
| `POST` | `/agents/:id/prompt-profiles` | owner | 새 immutable `draft` revision 생성 |
| `POST` | `/agents/:id/prompt-profiles/:profileId/approve` | owner | `draft → approved` |
| `POST` | `/agents/:id/prompt-profiles/:profileId/activate` | owner | `approved → active`, 기존 active는 `retired` |

새 revision 본문은 `roleTemplateName`, `roleTemplateMarkdown`, 선택 `agentOverlayMarkdown`이다. 활성화 전에는 draft를 먼저 승인해야 하며, 실행 중인 heartbeat를 바꾸지 않는다. heartbeat run은 `promptProfileId`, `promptProfileVersion`, `promptProfileDigest`, `effectivePromptDigest`를 저장한다. activity API의 `runs`는 version과 digest만 노출하며 프롬프트 원문은 owner 전용 profile API로 제한한다.

허용 도구 값은 `filesystem | git | test | web`이다. 이 필드는 정책 표현이며, 실제 도구 adapter와 승인 계층이 구현되기 전까지 외부 행동 권한을 의미하지 않는다.

`runtimeType: "http"`는 `LLM_RUNTIME_URL`과 `R2STUDIO_HTTP_RUNTIME_ORIGINS`가 Worker 환경에 함께 있어야 한다. allowlist는 `["https://runtime.example.com"]`처럼 path, query, fragment, trailing slash, default port 표기가 없는 canonical exact HTTPS origin JSON 배열이다. 비어 있는 allowlist, HTTP, userinfo, fragment, IP literal, loopback host, allowlist 밖 origin은 Runtime 시작 전에 거부되며 fetch redirect도 허용하지 않는다. 이는 hostname DNS 재해석을 막는 proxy/egress firewall을 대체하지 않는다.

### Legacy Task

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/tasks?status={status}` | Task 목록 |
| `POST` | `/tasks` | 호환 목적의 Legacy Task 생성 |
| `PATCH` | `/tasks/:id` | 상태와 다음 행동 변경 |

Task는 초기 실행 모델과의 호환을 위해 유지된다. 대시보드는 기존 Task를 읽기 전용으로만 표시하고 `POST /tasks`를 호출하지 않는다. 신규 제품 흐름은 Goal–Project–Issue이며, 새 업무는 `POST /issues`에서 구조화 criterion과 실행 계약을 함께 등록해야 한다. Legacy Task의 `objective`와 `nextAction`만으로는 검증 계약을 안전하게 추론할 수 없으므로 API가 자동 Issue 변환을 수행하지 않는다.

### Wiki와 기억

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/wiki` | 승인된 Wiki 문서 조회 |
| `POST` | `/wiki` | path 기준 Wiki 생성 또는 새 버전 갱신 |
| `GET` | `/memory-proposals` | 기억 후보 목록 |
| `POST` | `/memory-proposals/:id/approve` | 후보 승인 및 Wiki 승격 |
| `POST` | `/memory-proposals/:id/reject` | 후보 반려 |

Wiki의 `scope`는 `company | department | agent | project`, `authority`는 `policy | decision | learned | reference`, `source`는 `human | approved_agent | import`이다. Runtime 컨텍스트에는 승인되고 만료되지 않았으며 현재 범위와 일치하는 문서만 선택된다.

### Skill과 승인

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/skills` | 모든 Skill 버전 조회 |
| `POST` | `/skills` | 같은 slug의 다음 버전을 `pending`으로 생성 |
| `POST` | `/skills/:id/approve` | Skill 승인 |
| `POST` | `/agents/:agentId/skills/:skillId` | 승인된 Skill을 직원에게 배정 |
| `POST` | `/agents/:id/sync-curated-skills` | 현재 역할·활성 prompt template에 맞는 승인된 큐레이션 Skill을 재동기화 |
| `GET` | `/approvals` | 승인 요청 목록 |
| `POST` | `/approvals/:id/:decision` | `approve` 또는 `reject` 결정 |
| `GET` | `/checkpoints?taskId={uuid}` | Legacy Task checkpoint 조회 |

승인·반려 본문은 `{ "decisionNote": "결정 근거" }`이다. 직원 Skill 배정 본문은 `{ "required": true, "enabled": true }`이다. `GET /skills`는 일반 Skill 필드 외에 큐레이션 출처(`originName`, `originUrl`, `originRevision`, `licenseSpdx`), 선택 근거, 목표, 수락 기준, 검증 계획, 추천 역할을 반환한다. `source: import`인 Skill은 고정 provenance가 없는 경우 DB 제약에서 거부된다.

## 호환성과 변경 정책

현재 API는 version prefix가 없는 `v0`이다. 호환성을 깨는 변경 전에는 `/api/v1` 도입, OpenAPI 생성, 오류 코드 표준화가 선행되어야 한다. DB column이나 내부 enum을 API 계약으로 암묵적으로 노출하지 않는다.
# Prime continuity API

- `GET /api/goals/:id/timeline`: Goal의 Issue, 최신 checkpoint, run, 현재 계약 예산 사용량을 읽기 전용으로 반환한다.
- `GET|POST /api/learning-proposals`, `POST /api/learning-proposals/:id/:decision`: PASS verifier와 execution-contract revision/digest에 결속된 학습 후보를 조회·제안·approve/reject/rollback한다. approve는 target별 Wiki/prompt profile/Skill/subagent spec revision을 적용하며, Runtime은 이 endpoint를 호출할 수 없다.
- `PATCH /api/agent-inbox/:handoffId`: `queued → delivered → acknowledged → acted`의 순방향 CAS 상태만 바꾼다. 다른 회사의 receipt는 404이며 collaboration handoff나 Issue 상태를 직접 바꾸지 않는다.
