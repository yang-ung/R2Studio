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
| `GET` | `/issues?projectId={uuid}` | Issue 목록; Project 필터는 선택 |
| `POST` | `/issues` | Issue 생성 |
| `PATCH` | `/issues/:id/status` | Issue 상태 변경 및 선택적 comment 기록 |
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
  "acceptanceCriteria": ["타입 검사와 테스트가 통과한다"],
  "priority": 2
}
```

`acceptanceCriteria`는 하나 이상 필수이며, 빈 배열은 `400`으로 거부된다. DB도 같은 불변조건을 강제한다. `in_progress`, `in_review`, `done`, `needs_approval` 전환은 완료되지 않은 blocker가 있으면 `409`로 거부된다. 달성 또는 취소된 Goal에는 Issue를 추가할 수 없다.

Issue `identifier`는 서버가 PostgreSQL sequence로 생성하는 읽기 전용 값이다. 동시 생성 요청도 서로 다른 `R2-{number}` identifier를 받는다.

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
