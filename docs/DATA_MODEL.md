# 데이터 모델

## 관계 개요

```text
Company
├─ Department ─ Agent ─ AgentSkillAssignment ─ Skill
├─ Goal ─ Project ─ Issue ─┬─ IssueDependency
│                          ├─ IssueComment
│                          ├─ IssueCheckpoint
│                          ├─ WorkProduct
│                          └─ HeartbeatRun
├─ Task ─ TaskCheckpoint ─ HeartbeatRun
├─ WikiPage
├─ MemoryProposal
├─ Approval
├─ ActivityEvent
└─ AuditEvent
```

`Task`는 초기 모델, `Issue`는 Goal–Project 계층을 사용하는 현재 기본 모델이다. Worker는 실행 가능한 Issue를 먼저 선택하고 없을 때 Task를 선택한다.

## 핵심 테이블

| 테이블 | 책임 | 주요 불변조건 |
|---|---|---|
| `companies` | tenant 최상위 경계 | 현재 애플리케이션은 seed된 회사 하나만 사용 |
| `departments` | 조직 정책 범위 | 회사 내 slug 고유 |
| `agents` | 역할·Runtime·예산·실행 정책 | 회사 내 slug 고유, wake ≥ 60초, runtime ≤ 7200초 |
| `goals` | 수락 조건을 가진 성과 목표 | 상태는 draft부터 achieved/cancelled까지 |
| `projects` | workspace와 Goal 연결 | 회사 내 slug 고유 |
| `issues` | 현재 기본 실행 단위 | PostgreSQL sequence로 할당한 회사 내 identifier 고유, 비어 있지 않은 수락 조건 배열, priority 1–5, `status_version` CAS |
| `issue_dependencies` | Issue blocker 그래프 | 자기 참조 금지, pair 고유; cycle은 아직 DB에서 차단하지 않음 |
| `heartbeat_runs` | Runtime 호출 단위 | started/succeeded/failed, 예약 비용과 대상 기록 |
| `issue_checkpoints` | 반복 간 구조화 상태 | summary, artifacts, verification, blockers, next action |
| `issue_comments` | 상태·리뷰 근거 | actor와 Markdown 의견을 append-oriented로 저장; DB 수준 불변성은 아직 강제하지 않음 |
| `work_products` | 검토 가능한 산출물 | file/url/commit/test_report/document/other |
| `wiki_pages` | 승인된 장기 지식 | 회사 내 path 고유, version 증가 |
| `memory_proposals` | 에이전트가 제안한 기억 | confidence 0–1, 승인 전 Wiki에서 제외 |
| `skills` | 버전형 실행 지침 | 회사·slug·version 고유, 승인 후 배정 가능 |
| `approvals` | 고위험/완료/예산/Skill 승인 | pending/approved/rejected |
| `activity_events` | Issue 중심 활동 기록 | actor, 상태 version, review decision payload를 append-oriented로 저장; DB 수준 불변성은 아직 강제하지 않음 |
| `audit_events` | 회사 중심 상태 변경 감사 | actor와 event type 저장 |

## Issue 실행 상태

다음 전이 규칙과 CAS는 현재 기본 실행 모델인 `Issue`에 적용된다. Legacy `Task`는 호환 경로이며 같은 동시성 제어를 아직 사용하지 않는다.

| 상태 | 의미 | 자동 전환 원칙 |
|---|---|---|
| `todo` | 실행 대기 | blocker가 없고 담당자가 활성 상태면 checkout 가능 |
| `in_progress` | 반복 실행 중 | Worker 또는 운영자가 정해진 전이표 안에서 변경 |
| `blocked` | 외부 입력 또는 근거 부족 | blocker 해소 또는 계획 변경 후 재개 |
| `in_review` | evidence gate 통과, Reviewer 검토 대기 | Worker가 도달할 수 있는 완료 후보의 최대 상태 |
| `needs_approval` | 향후 Issue별 승인 흐름 예약 상태 | 현재 Issue Worker 요청은 이 상태를 만들지 않고 `blocked`로 기록 |
| `done` | Reviewer 결정으로 확정된 완료 | Goal 집계에 반영, 일반 PATCH와 Worker는 직접 전환 불가 |
| `failed` | 실행 실패 | 오류 분류와 재시도 정책 필요 |

Issue 상태 갱신은 `status_version`과 현재 `status`를 WHERE 조건으로 함께 확인하는 compare-and-swap(CAS)다. 성공한 전이만 version을 1 증가시키며, 동일 상태 heartbeat는 version을 바꾸지 않는다. 상태·comment·activity는 하나의 transaction으로 저장한다. `in_review → done | blocked`는 활성 Reviewer agent ID를 요구하는 전용 review action만 가능하다. 이 ID 검사는 구조적 workflow 분리와 audit에 쓰이지만 caller 인증은 P0-3에서 추가한다.

## 기억과 지식

1. Runtime 결과가 `memory_proposals` 후보를 만든다.
2. evidence, reuse condition, confidence가 필수이며 confidence 0.8 미만은 저장하지 않는다.
3. 사람이 승인하면 `wiki_pages`에 `approved_agent` 출처로 승격한다.
4. Runtime은 승인 상태, scope, authority, expiry, 관련도를 적용해 최대 12개 문서를 선택한다.
5. 원본 대화나 모델의 비공개 추론은 장기기억으로 저장하지 않는다.

## 마이그레이션

`src/server/migrate.ts`는 파일명을 정렬해 한 번씩 적용하고 `schema_migrations`에 기록한다. migration runner는 하나의 `PoolClient`에서 session advisory lock을 획득하고, 각 파일의 `BEGIN`/SQL/기록/`COMMIT`을 같은 연결에서 수행한 뒤 lock을 해제한다. 따라서 API와 Worker가 동시에 시작해도 migration 적용은 직렬화되고 파일 단위 transaction은 원자적으로 처리된다.

새 마이그레이션 규칙:

1. `NNN_description.sql`로 추가하고 이미 배포된 파일은 수정하지 않는다.
2. 가능한 경우 additive change와 backfill을 분리한다.
3. 큰 table의 lock 시간과 rollback 전략을 PR/Issue에 기록한다.
4. schema와 API 입력·응답·테스트·이 문서를 같은 변경에서 갱신한다.
5. 자동 down migration은 현재 없다. 운영 변경 전 backup과 수동 복구 SQL을 준비한다.

## 알려진 데이터 위험

- dependency cycle 검사가 없다.
- dependency를 `in_review` 또는 `done` Issue에 추가하는 정책과 cycle 검사가 아직 없다.
- Runtime 실행 중 CAS가 실패했을 때 checkpoint·산출물을 `superseded` 결과로 별도 보존하는 모델이 없다. 현재 transaction은 해당 Runtime 결과 저장을 rollback하고 heartbeat를 실패 처리한다.
- 월 지출 reset과 실제 공급자 비용 정산이 없다.
- Wiki 갱신 이력은 version 숫자만 증가하고 이전 본문을 별도 보존하지 않는다.
- 단일 회사 ID가 코드에 고정되어 다중 tenant 격리를 제공하지 않는다.
- activity/audit/run 보존 기간과 archive 정책이 없다.

이 항목의 구현 순서는 [로드맵](ROADMAP.md)을 따른다.
