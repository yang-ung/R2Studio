# REST API

## 계약

- Base URL: `/api`
- 요청·응답: `application/json` (`204 No Content` 제외)
- 요청 본문 제한: 256 KiB
- 인증: 현재 없음. 신뢰된 로컬/내부망 밖에 노출하지 않는다.
- 회사 범위: 현재 고정된 단일 `COMPANY_ID`만 지원한다.
- 날짜: ISO 8601 UTC 문자열
- ID: UUID. Issue 표시 식별자는 `R2-{number}` 형식이다.

Zod 입력 검증 실패는 `400`, 존재하지 않는 자원은 `404`, 상태 불변조건 위반은 `409`, 예상하지 못한 오류는 `500`을 반환한다. 오류 응답의 기본 형태는 다음과 같다.

```json
{ "error": "사람이 이해할 수 있는 오류 메시지" }
```

## 상태 값

- Goal: `draft | active | paused | achieved | cancelled`
- Project: `planned | active | paused | completed | cancelled`
- Issue/Task: `todo | in_progress | blocked | in_review | done | needs_approval | failed`
- Agent: `active | paused | error`
- Proposal/Approval/Skill: `pending | approved | rejected`
- Runtime: `deterministic | openai_responses | codex_cli | http`

## Endpoint 목록

### 시스템과 대시보드

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/health` | DB 연결 상태와 서버 시각 확인 |
| `GET` | `/verifiers` | source-controlled verifier catalog 조회 |
| `GET` | `/dashboard` | 회사, 직원, Task 집계, 기억 후보, 최근 실행 조회 |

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
| `POST` | `/projects` | Project 생성 및 선택적 Goal 연결 |
| `GET` | `/issues?projectId={uuid}` | Issue 목록; Project 필터는 선택, 각 row에 `statusVersion` 포함 |
| `POST` | `/issues` | Issue 생성 |
| `PUT` | `/issues/:id/acceptance-criteria` | 새 criterion revision 생성 |
| `PUT` | `/issues/:id/execution-contract` | 새 실행 계약 revision 생성 |
| `PATCH` | `/issues/:id/status` | 운영 상태 변경 및 선택적 comment 기록 |
| `POST` | `/issues/:id/review` | 활성 Reviewer의 승인 또는 반려 결정 |
| `POST` | `/issues/:id/dependencies` | blocker Issue 연결 |
| `GET` | `/issues/:id/activity` | comment, activity, 산출물, checkpoint, 실행 기록 조회 |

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

`acceptanceCriteria`와 `executionContract`는 모두 필수다. `acceptanceCriteria`는 하나 이상이어야 하며, 빈 배열·객체/문자열 혼합·중복 criterion ID·미등록 `verifierKey`는 `400`으로 거부된다. 구조화 criterion은 `id`, `description`, `verifierKey`, `verifierConfig`를 가진다. 허용 key는 `GET /api/verifiers`가 반환하며 현재 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`이다. criterion 입력은 명령·인자·환경을 정할 수 없다. 단, command verifier의 cwd는 Project workspace 또는 Issue 담당 Agent workspace로 결정되며, Project `workspacePath`는 현재 별도 API 정책 입력이고 root allowlist가 없다. 인증 전에는 신뢰된 로컬/내부 운영자만 이 값을 설정해야 한다.

`executionContract`는 다음을 모두 가져야 한다.

- `scope`: 하나 이상의 workspace 상대 `includePaths`, 선택적 `excludePaths`, 그리고 10자 이상 `summary`다. 절대 경로, `..`, 빈 path segment, 역슬래시, `~` 시작 path는 거부된다. include/exclude path와 도구는 중복될 수 없고, exclude path가 include path 전체를 제거할 수 없다.
- `allowedTools`: `filesystem | git | test | web` 중 하나 이상의 중복 없는 목록이다.
- `riskClass`: `low | medium | high`다.
- `budget`: `maxIterations`(1–100), `maxRuntimeSeconds`(30–7200), `maxCostCents`(0–1,000,000), `maxFailures`(1 이상이며 iteration 이하), `maxExternalActions`(0–100)를 모두 가진다.
- `stopConditions`: `stopOnScopeViolation`, `stopOnSensitiveInput`, `stopOnApprovalRequired`, `stopOnVerifierConflict`가 모두 `true`인 고정 object다.
- `rollbackPlan`: `git_revert | manual | not_applicable` 전략과 3자 이상 실행 지침이다.
- `escalationOwner`: 3자 이상의 사람/역할 식별 문자열이다. 현재 Agent ID나 인증 주체로 검증하지 않는다.

생성은 Issue, criterion revision 1, 실행 계약 revision 1을 한 transaction으로 저장한다. 응답과 `GET /issues` row에는 `executionContractRevision`, `executionContract`, `executionContractDigest`, `executionReady`가 포함된다. `executionReady`는 현재 snapshot row가 존재함을 뜻하며, 도구·위험·예산·digest preflight 통과까지 보장하지는 않는다. 새 API로 만든 Issue의 `executionReady`는 `true`다. migration 전 기존 Issue는 계약 revision이 없어 `executionReady: false`일 수 있으며 Worker checkout 대상이 아니다.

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

이 endpoint는 `todo | blocked | failed`에서만 동작하고 현재 `expectedStatusVersion`이 일치해야 한다. 활성 checkout lease가 있으면 `409`이다. 성공 시 기존 snapshot을 수정하거나 삭제하지 않고 새 `executionContractRevision`과 SHA-256 digest를 추가하며, `statusVersion`도 1 증가한다. 기존 계약이 없는 legacy Issue는 이 endpoint로 첫 revision 1을 등록할 수 있다.

Issue `identifier`는 서버가 PostgreSQL sequence로 생성하는 읽기 전용 값이다. 동시 생성 요청도 서로 다른 `R2-{number}` identifier를 받는다.

일반 상태 변경 본문은 다음과 같다.

```json
{
  "status": "in_progress",
  "expectedStatusVersion": 1,
  "comment": "차단 조건이 해소되어 검증 가능한 구현을 시작한다."
}
```

`expectedStatusVersion`은 양의 정수로 필수이며 성공 응답은 증가한 `statusVersion`을 반환한다. 일반 `PATCH`가 받는 상태는 `todo | in_progress | blocked | failed`뿐이다. `in_review`, `done`, `needs_approval`은 입력 단계에서 `400`으로 거부되며, 허용되지 않은 출발 상태·오래된 version·미해결 blocker는 `409`으로 거부된다.

현재 중앙 전이표는 다음과 같다.

| 주체 | 허용 전이 |
|---|---|
| 운영자 `PATCH` | `todo → in_progress\|blocked\|failed`, `in_progress → blocked\|failed`, `blocked → todo\|in_progress\|failed`, `failed → todo` |
| Worker | `todo → in_progress\|blocked\|in_review\|failed`, `in_progress → blocked\|in_review\|failed` |
| Reviewer | `in_review → done\|blocked` |

Worker가 `done` 또는 `in_review`를 요청하면 checkpoint blocker가 비어 있고 **현재 criterion revision 및 실행 계약 revision의 모든 source-controlled verifier batch가 PASS**한 경우에만 `in_review`로 저장된다. Runtime checkpoint의 `verification` 문자열과 artifact 목록은 사람이 읽는 관찰 기록이며 gate 입력이 아니다. `workspace.file.v1`은 유효 실행 workspace 안의 일반 파일을 `realpath`, 크기 제한, SHA-256으로 캡처한다. `npm.*` verifier는 고정 argv, 정리된 환경, timeout, 출력 상한으로 실행된다. Issue별 Approval 흐름은 아직 없으므로 Worker의 `needs_approval` 요청은 `blocked`로 저장된다.

실행 전 Worker checkout은 계약이 없거나 digest 검증에 실패한 Issue, 고위험 계약, `web`을 포함하면서 `maxExternalActions: 0`인 계약, `maxExternalActions > 0`인 계약, 담당 Agent 정책에 없는 도구를 요구한 계약, Agent 월 예산 또는 계약의 반복·실패·예약 비용 한도를 넘은 계약을 fail-closed 한다. 이 경우 Runtime과 `heartbeat_runs`를 만들지 않고 Issue를 `blocked`로 전환하며, `issue_checkpoints`에 blocker/next action, `activity_events`에 `issue.checkout.blocked`를 남긴다. 계약 도구가 담당 Agent 정책의 부분집합일 때만 Runtime에는 계약의 `allowedTools` 목록을 그대로 전달하고, Runtime timeout은 Agent와 계약 상한 중 작은 값으로 제한한다.

`scope`, `stopConditions`, `rollbackPlan`, `escalationOwner`는 형식 검증 후 Runtime prompt에 전달·기록되는 계약 값이다. 파일시스템 sandbox, 경로별 OS 권한, scope 위반 감시, stop condition 신호 감시, 호출 단위 external-action accounting, Issue별 Approval, API 인증/RBAC는 아직 구현되지 않았다. 따라서 이 필드는 적대적 Runtime에 대한 보안 경계나 실제 외부 행동 권한 부여로 해석하면 안 된다.

Reviewer 결정 본문은 다음과 같다.

```json
{
  "reviewerAgentId": "00000000-0000-4000-8000-000000000013",
  "decision": "approve",
  "expectedStatusVersion": 2,
  "comment": "수락 조건과 산출물의 근거를 독립적으로 확인했다."
}
```

`reviewerAgentId`는 같은 회사의 활성 `Reviewer` 역할이어야 하며, `approve`는 `done`, `reject`는 `blocked`로 전환한다. `approve`에는 현재 Issue의 `criteriaRevision`, `statusVersion`, 실행 계약 revision/digest, registry digest와 일치하는 **Reviewer source PASS batch**가 추가로 필요하다. 승인 경로는 현재 contract snapshot을 다시 canonical hash로 검증하므로 저장 row가 digest 없이 변조됐으면 `409`으로 거부한다. Reviewer Worker는 `in_review` Issue를 선택해 Builder와 같은 유효 실행 workspace에서 별도 heartbeat로 등록 verifier를 재실행한다. 정상 batch가 실패하면 Worker가 Issue를 `blocked`로 전환한다. 고위험 계약은 Issue Approval 모델이 구현될 때까지 Reviewer verifier도 시작하지 않고 fail-closed 한다. `in_review`가 아닌 현재 상태, 오래된 version, 비활성 또는 비-Reviewer ID, Reviewer PASS batch 누락은 `409`으로 거부한다. 성공 시 comment와 `issue.review.approved` 또는 `issue.review.rejected` activity가 동일 transaction으로 남는다. 현재 API에는 caller 인증이 없으므로 이 ID 검사는 **workflow 경계일 뿐 권한 경계가 아니다**. 이 endpoint를 신뢰된 로컬/내부망 밖에 노출해서는 안 된다. workspace fingerprint는 경로 hash일 뿐이므로 Reviewer PASS 뒤 파일·package script 변경을 자동 검출하지 않는다.

`GET /issues/:id/activity`는 checkpoint의 관찰 메모와 별도로 `runs`(실행 계약 revision/digest 포함), `verificationRuns`(source, criterion/실행 계약 revision, registry/contract/canonical-workspace-path fingerprint, artifact manifest), `verificationResults`(criterion ID, key, outcome, exit code, duration, output excerpt, artifact hash), `executionContracts`(최신부터의 API-level append-only 계약 snapshot)을 반환한다. 여기의 workspace fingerprint는 파일 내용 snapshot이 아니다. output excerpt는 제한된 진단용 데이터이며 secret redaction은 아직 구현되지 않았다.

### Agent

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/agents` | Runtime·예산·도구 정책을 포함한 직원 목록 |
| `PATCH` | `/agents/:id/policy` | 직원 실행 정책 전체 교체 |
| `POST` | `/agents/:id/wake` | 다음 scheduler tick에서 즉시 대상이 되도록 wake 요청 |

정책 변경 본문:

```json
{
  "runtimeType": "codex_cli",
  "model": null,
  "wakeIntervalSeconds": 900,
  "maxRuntimeSeconds": 900,
  "maxMonthlyCents": 5000,
  "estimatedRunCents": 10,
  "allowedTools": ["filesystem", "git", "test"],
  "status": "active"
}
```

허용 도구 값은 `filesystem | git | test | web`이다. 이 필드는 정책 표현이며, 실제 도구 adapter와 승인 계층이 구현되기 전까지 외부 행동 권한을 의미하지 않는다.

### Legacy Task

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/tasks?status={status}` | Task 목록 |
| `POST` | `/tasks` | Task 생성 |
| `PATCH` | `/tasks/:id` | 상태와 다음 행동 변경 |

Task는 초기 실행 모델과의 호환을 위해 유지된다. 신규 제품 흐름은 Goal–Project–Issue를 우선한다.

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
| `GET` | `/approvals` | 승인 요청 목록 |
| `POST` | `/approvals/:id/:decision` | `approve` 또는 `reject` 결정 |
| `GET` | `/checkpoints?taskId={uuid}` | Legacy Task checkpoint 조회 |

승인·반려 본문은 `{ "decisionNote": "결정 근거" }`이다. 직원 Skill 배정 본문은 `{ "required": true, "enabled": true }`이다.

## 호환성과 변경 정책

현재 API는 version prefix가 없는 `v0`이다. 호환성을 깨는 변경 전에는 `/api/v1` 도입, OpenAPI 생성, 오류 코드 표준화가 선행되어야 한다. DB column이나 내부 enum을 API 계약으로 암묵적으로 노출하지 않는다.
