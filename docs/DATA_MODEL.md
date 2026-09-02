# 데이터 모델

## 관계 개요

```text
Company
├─ CompanyMembership ─ AuthPrincipal ─ ApiAccessToken
├─ Department ─ Agent ─┬─ AgentPromptProfile
│                      └─ AgentSkillAssignment ─ Skill
├─ Goal ─ Project ─ Issue ─┬─ IssueDependency
│                          ├─ IssueAcceptanceCriterion ─ VerificationRun ─ VerificationResult
│                          ├─ review_source_verification_run_id ───────────┘
│                          ├─ IssueExecutionContract
│                          ├─ IssueComment
│                          ├─ IssueCheckpoint
│                          ├─ WorkProduct
│                          ├─ AgentCollaborationHandoff ─ Agent (요청/수신)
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
| `companies` | tenant 최상위 경계 | API request/Worker service identity의 transaction-local company context와 DB RLS가 모두 적용 |
| `auth_principals` | 사람 또는 서비스 인증 주체 | `(kind, subject)` 고유, active/disabled 상태 |
| `company_memberships` | principal의 회사별 역할 | `(principal, company)` PK, owner/operator/reviewer/approver/viewer와 active/disabled 상태 |
| `api_access_tokens` | opaque Bearer credential hash | token 원문 대신 SHA-256 hash 고유 저장, active/revoked·만료 시각 지원 |
| `r2studio_worker_service_identities` | Worker DB service identity | 현재 `r2studio_worker` login을 seed 기본 회사 하나에만 매핑; runtime role에 direct grant 없음 |
| `departments` | 조직 정책 범위 | 회사 내 slug 고유 |
| `agents` | 역할·Runtime·예산·실행 정책 | 회사 내 slug 고유, wake ≥ 60초, runtime ≤ 7200초, logical workspace pair 또는 legacy raw path, active prompt profile 참조 |
| `agent_prompt_profiles` | 직원별 역할 템플릿과 추가 지침의 append-only revision | `(company, agent, version)` 고유, draft→approved→active→retired, 직원당 active 1개 |
| `goals` | 수락 조건을 가진 성과 목표 | 상태는 draft부터 achieved/cancelled까지. 대표는 연결 Issue가 하나 이상이고 모두 `done`이며 work product가 있을 때만 `active → achieved`로 집계한다. |
| `projects` | logical workspace와 Goal 연결 | 회사 내 slug 고유, `{workspace_root_key, workspace_relative_path}`는 함께 설정. 대표는 같은 근거에서만 `active → completed`로 집계한다. |
| `issues` | 현재 기본 실행 단위 | PostgreSQL sequence로 할당한 회사 내 identifier 고유, 비어 있지 않은 호환용 문자열 배열, `criteria_revision`, nullable `execution_contract_revision`, priority 1–5, `status_version` CAS, nullable `review_source_verification_run_id` |
| `issue_acceptance_criteria` | Issue 수락 조건의 revision별 권위 계약 | `(issue, revision, criterion_id)`와 position 고유; legacy row는 verifier가 없어 PASS 불가 |
| `issue_execution_contracts` | Issue 실행 범위·도구·완료 산출 방식·위험·예산·중단·복구·이관의 revision snapshot | `(issue, execution_contract_revision)` PK, 정규화한 계약의 SHA-256 digest 보존; v2 row는 `delivery_mode`를 기록하고 API는 기존 row를 수정하지 않고 새 revision만 insert |
| `issue_verification_runs` | 한 revision 전체를 평가한 Builder/Reviewer batch | criterion/실행 계약 revision과 digest, registry/workspace fingerprint, original logical workspace, generation ID/content SHA-256/stage format, resolved target kind, candidate full pin+image provenance, 환경 fingerprint, artifact manifest, outcome을 함께 저장 |
| `issue_verification_results` | batch 안의 criterion별 고정 verifier 결과 | batch당 criterion 하나, 현재 revision criterion FK, outcome/exit code/duration/output·artifact hash 저장 |
| `issue_dependencies` | Issue blocker 그래프 | 자기 참조 금지, pair 고유; cycle은 아직 DB에서 차단하지 않음 |
| `agent_collaboration_handoffs` | 직원 간 Issue 기반 검토·재사용·자문 요청 | 같은 company의 Issue·요청/수신 Agent만 참조, 동일 직원 간 요청 금지, `completed_at`은 completed 상태에만 존재 |
| `heartbeat_runs` | Runtime 호출 단위 | started/succeeded/failed/superseded, 예약 비용·대상·실행 계약 및 prompt profile revision/digest, 최종 조합 prompt digest 기록 |
| `issue_checkpoints` | 반복 간 구조화 상태 | summary, artifacts, verification 관찰 메모, blockers, next action; 자동 완료 근거는 아님 |
| `issue_comments` | 상태·리뷰 근거 | agent actor 또는 human `actor_principal_id`와 Markdown 의견을 append-oriented로 저장; DB 수준 불변성은 아직 강제하지 않음 |
| `work_products` | 검토 가능한 산출물 | file/url/commit/test_report/document/other |
| `project_delivery_gates` | 제품 유형별 최종 납품 게이트 | `(project_id, kind)` 복합 키. `web_game`의 `gameplay_qa`는 사용자 플레이 수용을, `web_game`·`web_app`의 `web_ui_qa`는 독립 browser evidence를 결속 |
| `wiki_pages` | 장기 지식 | 자율 지식은 Project/repository에 결속된 `project` scope, 중요 지식만 승인 후 저장 |
| `memory_proposals` | 중요 지식 승인 후보 | confidence 0–1, Project가 없거나 외부·권한·보안 관련 후보만 pending |
| `learning_proposals` | verifier PASS에 결속된 continual-harness 개선 후보 | `memory | prompt_profile | skill | subagent_spec`; human 결정 전에는 Runtime에 적용되지 않음 |
| `agent_inbox_receipts` | 협업 handoff의 전달·수신 receipt | `queued → delivered → acknowledged → acted` CAS 상태; 메시지는 완료 근거가 아님 |
| `skills` | 버전형 실행 지침 | 회사·slug·version 고유, 승인 후 배정 가능. 외부 큐레이션 Skill은 출처·URL·commit SHA·라이선스·선정 이유·목표·JSON 수락 기준·검증 계획·추천 역할을 함께 고정한다. `041`은 웹 디자인 시스템·시각 구성·접근성·독립 Finish Gate Skill을 추가한다. |
| `approvals` | 고위험/완료/예산/Skill 승인 | pending/approved/rejected. Project/Goal의 저위험 내부 완료 집계에는 Approval을 만들지 않는다. |
| `activity_events` | Issue 중심 활동 기록 | agent actor 또는 human `actor_principal_id`, 상태 version, review decision·checkout blocker payload를 append-oriented로 저장; DB 수준 불변성은 아직 강제하지 않음 |
| `audit_events` | 회사 중심 상태 변경 감사 | agent actor 또는 human `actor_principal_id`와 event type 저장 |

`040_curated_skill_catalog.sql`은 `projects.game_engine_profile`도 추가한다. 값은 `auto | vanilla_canvas | phaser_2d | godot_2d | unity_3d`이며, 전사 기본 엔진이 아니라 각 Project의 기술 전제다. `042_web_ui_delivery_gate.sql`은 `delivery_profile`에 `web_app`을 더하고 Project별 복수 품질 gate를 허용한다.

## Issue 실행 상태

다음 전이 규칙과 CAS는 현재 기본 실행 모델인 `Issue`에 적용된다. Legacy `Task`는 호환 경로이며 같은 동시성 제어를 아직 사용하지 않는다.

| 상태 | 의미 | 자동 전환 원칙 |
|---|---|---|
| `todo` | 실행 대기 | blocker가 없고 담당자가 활성 상태이며 유효 실행 계약 preflight를 통과하면 checkout 가능 |
| `in_progress` | 반복 실행 중 | Worker 또는 운영자가 정해진 전이표 안에서 변경 |
| `blocked` | 외부 입력 또는 근거 부족 | blocker 해소 또는 계획 변경 후 재개 |
| `in_review` | generation이 결속된 Builder PASS, Reviewer 재검증 대기 | Worker가 도달할 수 있는 완료 후보의 최대 상태. review source pin이 없으면 Reviewer가 fail-closed로 `blocked` |
| `needs_approval` | 향후 Issue별 승인 흐름 예약 상태 | 현재 Issue Worker 요청은 이 상태를 만들지 않고 `blocked`로 기록 |
| `done` | Reviewer 결정으로 확정된 완료 | Goal 집계에 반영, 일반 PATCH와 Worker는 직접 전환 불가 |
| `failed` | 실행 실패 | 오류 분류와 재시도 정책 필요 |

Issue 상태 갱신은 `status_version`과 현재 `status`를 WHERE 조건으로 함께 확인하는 compare-and-swap(CAS)다. 성공한 전이만 version을 1 증가시키며, 동일 상태 heartbeat는 version을 바꾸지 않는다. 상태·comment·activity는 하나의 transaction으로 저장한다. checkout은 `execution_lock_id`, `execution_lock_expires_at`, 현재 `execution_contract_revision`도 함께 비교해 한 Issue의 실행 lease를 잡는다. 계약을 수정하려면 활성 lease가 없어야 하며 새 revision과 새 status version을 transaction으로 기록한다. Builder가 `in_review`로 바뀔 때에는 같은 transaction에서 통과한 Builder `issue_verification_runs.id`를 `review_source_verification_run_id`에 pin한다. `in_review → done | blocked`는 같은 회사의 인증된 `owner` 또는 `reviewer`가 수행하는 전용 review action만 가능하고, `done`에는 현재 criterion revision, Issue status version, 실행 계약 revision/digest와 Builder source run의 original logical workspace·generation·workspace fingerprint뿐 아니라 exact stage/candidate target, candidate full pin provenance, verifier image digest가 모두 같은 Reviewer PASS batch가 있어야 한다. Reviewer 실패·reject·완료는 pointer를 비운다. review comment/activity는 human `actor_principal_id`를 기록한다. endpoint RBAC와 pin 일관성은 application-level이고, 별도로 runtime DB role/RLS가 회사 row boundary와 direct table access를 제한한다.

## 실행 계약과 checkout

`issues.execution_contract_revision`은 현재 계약 snapshot을 가리킨다. 새 API Issue는 revision 1을 반드시 만들지만, `010_issue_execution_contract.sql` 이전의 Issue는 `NULL`을 유지한다. `NULL`은 안전한 기본값이 아니며 Worker와 Reviewer는 checkout이 시도되면 이를 거부하는 fail-closed 상태다. 운영자는 `todo | blocked | failed` 상태에서 새 계약 revision을 등록한 뒤 재개해야 한다.

`issue_execution_contracts`에는 다음 값을 분리해 저장한다.

- scope JSON (`includePaths`, `excludePaths`, `summary`)
- Agent에 전달할 `allowed_tools`, `risk_class`
- v2의 `delivery_mode` (`evidence_only | candidate_required`)
- iteration, runtime, cost, failure, external-action 상한
- 고정 stop condition object
- rollback strategy와 지침, escalation owner
- 순서가 정규화된 계약 JSON의 SHA-256 digest와 생성 시각

`015_execution_contract_delivery_mode.sql` 이전 snapshot은 `delivery_mode = NULL`로 남는다. migration은 기존 row, heartbeat, verification evidence의 SHA-256을 다시 쓰지 않는다. loader는 이 row를 **v1 canonical form(산출 방식 필드 제외)** 으로 hash 검증한 뒤 실행 동작에서만 `evidence_only`로 처리한다. API/UI는 이를 명시적 `evidence_only`가 아니라 `deliveryMode: null`, `formatVersion: 1`인 “후보 요구 미기록”으로 표시한다. 새 API 생성·갱신 snapshot은 v2이며 non-null mode가 digest에 포함된다.

API 경로는 append-only revision 모델을 사용한다. 즉 새 계약은 과거 snapshot을 갱신하지 않고 `(issue_id, revision)` 새 row를 insert하고 `issues.execution_contract_revision`을 이동시킨다. runtime API/Worker role에는 `issue_execution_contracts` 직접 `UPDATE`/`DELETE` 권한이 없고 tenant RLS가 적용된다. schema owner 또는 break-glass admin의 직접 수정까지 막는 immutable trigger/WORM evidence는 아직 없으며, `approve` 경로는 현재 snapshot을 다시 canonical hash로 검증한다.

Worker는 Runtime을 호출하기 전에 현재 계약의 SHA-256을 재계산해 검증하고, 담당 Agent 정책과의 도구 부분집합, Agent 월 예산, 같은 Issue·계약 revision의 Reviewer가 아닌 run/실패/예약 비용 합계를 확인한다. `candidate_required`인데 Worker에 trusted candidate receipt provider가 없으면 `candidate_receipt_provider_unavailable`으로 heartbeat run·lease·비용 예약·Runtime 호출 없이 checkout을 `blocked`로 끝낸다. provider가 연결되어도 완료 후보에서 현재 Issue/run/계약/workspace/scope에 결속된 sealed receipt가 없으면 `candidate_receipt_missing`으로 `blocked`이며 current-stage fallback은 없다. `high` risk, `web` 도구와 `maxExternalActions: 0`의 조합, `maxExternalActions > 0`, 계약 누락 또는 무결성 오류, 필요한 `RunnerClient` URL/token 부재 또는 인증된 runner health의 `ready`/`verification_batch` capability 부재도 checkout을 즉시 `blocked`로 끝낸다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 사용할 수 있다. 이 preflight에는 `heartbeat_runs` row를 만들지 않지만, checkpoint와 `issue.checkout.blocked` activity/audit event를 남긴다. 통과한 run과 verifier batch는 모두 계약 revision/digest를 외래 키와 함께 저장한다.

계약의 `scope`와 stop condition은 현재 형식 검증 후 prompt에 전달·기록되는 값일 뿐이다. 파일시스템 경계나 경로별 sandbox가 아니며, 실제 변경 path·scope 위반·stop condition 신호를 DB나 Worker가 감시하지 않는다. `maxExternalActions`도 호출 단위 계수·승인 기록이 구현될 때까지 0이 아닌 값이면 실행을 막는 fail-closed 스위치다. `web`은 네트워크 접근을 열 수 있어 action accounting이 없는 현재 구현에서는 0 예산과도 양립하지 않는다.

## Criterion과 verifier provenance

`issues.acceptance_criteria`는 기존 API를 위한 설명 문자열 snapshot이다. 실행 gate의 권위 값은 `issue_acceptance_criteria`의 현재 `criteria_revision` row다. 구조화 criterion은 `criterion_id`, 설명, source-controlled `verifier_key`, JSON config를 가진다. 현재 key는 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`이다. command verifier는 Worker에서 cwd를 열어 실행하지 않고 Project 또는 담당 Agent의 logical workspace reference, UUID request ID, criterion contract digest와 key/digest를 authenticated runner의 단일 batch에 보낸다. `workspace.file.v1`도 Worker가 artifact metadata·realpath·manifest SHA-256·source fingerprint를 만들지 않고 strict key/digest·artifact path·logical workspace만 보낸다. runner가 sanitized stage fingerprint를 계산하고 artifact manifest를 만든다. bundled runner는 registry에서 고정 `npm.*` timeout을 선택해 임시 snapshot에서 실행하고 file artifact는 read-only stage에서 직접 캡처한다. legacy raw `workspace_path`만 남은 Runtime은 실행하지 않는다.

command criterion이 있는 batch는 `npm.typecheck.v1` control-plane baseline을 먼저 실행한다. `workspace.file.v1`만 있는 batch는 profile receipt 없이 artifact evidence만 저장한다. command batch의 `environment_fingerprint` JSON에는 기존 runner 값과 함께 `controlProfile` 및 `controlProfileReceipt`를 저장한다. receipt는 실제 baseline의 definition digest, generation/workspace fingerprint, pass/exit code, duration, stdout/stderr hash를 보존한다. 새 DB column이나 migration은 없으며, Builder/Reviewer load query와 application gate가 해당 JSON을 strict schema로 다시 검증한다.

문자열 배열로 생성한 기존 Issue는 migration `009_issue_verifier_registry.sql`이 `ac-001` 형식 legacy row로 backfill한다. 원문은 보존하지만 `verifier_key = NULL`이므로 Worker와 Reviewer 모두 fail-closed 한다. 운영자는 `PUT /api/issues/:id/acceptance-criteria`로 `todo | blocked | failed` Issue에 새 revision을 추가한다. 과거 revision과 verifier 결과는 audit을 위해 남는다.

각 `issue_verification_run`은 한 번의 전체 criterion batch다. 서로 다른 실행의 PASS를 섞지 않는다. Builder와 Reviewer는 별도 batch를 남기며, batch에는 criterion 계약/registry fingerprint, 현재 실행 계약 revision/digest, runner stage workspace fingerprint, original logical workspace(`workspace_generation_root_key`, `workspace_generation_relative_path`), generation ID/content SHA-256/stage format, resolved target kind, runner 환경 fingerprint, artifact manifest SHA-256이 포함된다. `verification_target_kind`는 `stage_pin | candidate`만 허용하며, target을 해석하지 못한 legacy·오류 batch는 세 provenance 열 모두 `NULL`인 unresolved evidence로 남아 review source나 approval에 사용되지 않는다. candidate row는 `candidate_provenance` JSONB에 strict parse한 full `CandidateGenerationPin`과 `verifierImageDigest`를 함께 저장하고, 별도 `verifier_image_digest` column과 같아야 한다. DB CHECK는 candidate pin의 Issue/계약·generic generation/workspace/fingerprint를 row와 묶고, Builder worker row에서는 producer heartbeat도 일치시킨다. 등록 verifier가 하나라도 있으면 `workspace_fingerprint_sha256`은 제외 규칙과 executable bit을 포함한 sanitized **runner generation** content hash다. Builder는 `current.v1.json`의 generation을 사용하고 raw source/current pointer freshness를 전후로 확인한다. Reviewer는 `review_source_verification_run_id`가 가리키는 Builder row에서 exact stage/candidate target·image digest를 복원해 동일 값만 허용한다. Worker는 request ID, registry/contract digest, 결과 criterion set, artifact binding, manifest SHA-256과 Reviewer pin 일치를 모두 통과할 때만 run을 저장한다. generation directory는 append-only provenance이고 WORM evidence copy가 아니며, excluded file과 batch 뒤 변경은 이 확인 범위 밖이다. result는 verifier definition digest, outcome, exit code, duration, stdout/stderr SHA-256, 제한된 output excerpt, 필요한 artifact hash를 보존한다. Docker command job의 stdout/stderr hash와 excerpt는 bounded Engine retained log stream 기준이므로 full-output hash나 WORM evidence가 아니다. local `verifierImageDigest`는 Docker가 실제 job에서 해석한 local image ID hash일 뿐 OCI 서명·attestation 또는 독립 evaluator provenance가 아니다. Worker의 `checkpoint.verification`은 이 테이블을 대체할 수 없다.

complete passing run은 profile과 receipt도 요구한다. receipt의 baseline definition digest는 현재 registry의 `npm.typecheck.v1` digest여야 하며 receipt generation/workspace fingerprint는 run의 저장 값과 같아야 한다. Reviewer run은 Builder source run의 profile 네 필드와 정확히 같아야 한다. runtime DB role의 tenant RLS와 restricted DML은 적용되지만, schema owner/break-glass admin의 profile·receipt JSON 수정까지 막는 immutable trigger/WORM은 아직 없다.

## 기억과 지식

1. Runtime 결과의 evidence, reuse condition, confidence가 필수이며 confidence 0.8 미만은 저장하지 않는다.
2. 저위험 후보는 현재 Project의 `projects/<project.slug>/knowledge/` Wiki로 즉시 저장되며, title·claim·evidence·재사용 조건에서 추출한 최대 12개 태그를 함께 기록한다.
3. Project가 없거나 외부 행동·권한·예산·보안·비밀 관련 후보만 `memory_proposals.pending`으로 남는다.
4. 사람이 승인한 후보도 Project가 있으면 같은 Project Wiki로 승격한다.
5. Runtime은 승인 상태, scope, authority, expiry, 관련도를 적용해 최대 12개 문서를 선택한다.
6. 원본 대화나 모델의 비공개 추론은 장기기억으로 저장하지 않는다.

## 마이그레이션

`020_migration_checksum_manifest.sql`부터 `schema_migrations`는 `name`, 적용 시각, SHA-256 `checksum`을 함께 저장하며 format check와 `NOT NULL`을 강제한다. `020`은 검토한 001–019의 **정적** checksum manifest만으로 기존 name-only row를 한 번 backfill한다. 이는 현재 파일 hash를 사후 신뢰하는 방식이 아니므로, 전환 transaction 안에서 runner가 모든 저장 digest와 artifact를 다시 대조해 하나라도 다르면 rollback한다. 이후 `src/server/migrate.ts`는 정렬한 파일의 SHA-256을 계산하고 새 migration SQL·이름·checksum을 같은 transaction에 기록하며, 이미 적용된 row의 checksum이 현재 artifact와 다르면 SQL을 건너뛰지 않고 fail-closed한다. API와 Worker는 migration을 실행하지 않는다. fresh DB는 historical baseline seed 의존성 때문에 먼저 `db:initialize`를 실행한다.

`021_bootstrap_access_binding.sql`은 singleton `bootstrap_access_binding`을 추가한다. 행은 `company_id`, principal subject/display/kind, membership role, token label과 갱신 시각을 가지며, `binding_key = TRUE` 하나만 허용한다. fresh seed 기본 회사에는 `local-owner`/`Local Owner`/`human`/`owner`/`bootstrap`을 넣는다. 기존 custom volume에서 기본 회사를 읽어 추정하지 않아 binding 행이 없을 수 있으며, 그 상태의 bootstrap 함수 호출은 fail-closed한다. 원래 auth helper는 `..._unbound`로 이름을 바꾸어 모든 runtime role의 EXECUTE를 회수하고, 공개 wrapper만 binding과 완전히 같은 요청을 전달한다.

새 마이그레이션 규칙:

1. `NNN_description.sql`로 추가하고 이미 배포된 파일은 수정하지 않는다.
2. 가능한 경우 additive change와 backfill을 분리한다.
3. 큰 table의 lock 시간과 rollback 전략을 PR/Issue에 기록한다.
4. schema와 API 입력·응답·테스트·이 문서를 같은 변경에서 갱신한다.
5. 자동 down migration은 현재 없다. 운영 변경 전 backup과 수동 복구 SQL을 준비한다.

`009_issue_verifier_registry.sql`은 기존 `acceptance_criteria`의 모든 원소가 JSON string인지 먼저 검사한다. 비문자 legacy 값이 있으면 자동 변환하지 않고 migration을 실패시킨다. 이는 임의 JSON을 verifier 계약으로 오인하지 않기 위한 fail-closed 정책이다.

`010_issue_execution_contract.sql`은 `issues.execution_contract_revision`과 Issue checkout lease 만료 시각을 추가하고, API가 append-only로 관리하는 `issue_execution_contracts` table을 만든다. 기존 Issue에 추측한 계약 revision을 backfill하지 않는다. 따라서 migration 직후 기존 Issue는 `execution_contract_revision = NULL`이며 실행하지 않고 차단 checkpoint로 이관된다. 같은 migration은 `heartbeat_runs`, `issue_verification_runs`에 계약 revision/digest와 해당 `(issue, revision)` 외래 키를 추가하고, lease 상실 결과를 보존하는 `heartbeat_runs.status = superseded`를 허용한다.

`011_auth_identity.sql`은 `auth_principals`, `company_memberships`, `api_access_tokens`를 additive하게 만들고, `audit_events`, `activity_events`, `issue_comments`에 nullable `actor_principal_id`를 추가한다. access token 원문은 저장하지 않으며 SHA-256 hash만 저장한다.

`012_workspace_references.sql`은 `agents`와 `projects`에 `workspace_root_key`, `workspace_relative_path`를 추가한다. 두 값은 함께 있어야 하며 raw `workspace_path`와 공존할 수 없다. 기존 Agent 중 raw path가 없던 row는 `agents/<slug>/workspace` 논리 reference로 backfill한다. 기존 raw path row는 호환을 위해 유지하지만 Worker가 checkout에서 fail-closed한다.

`013_verification_generation_pin.sql`은 `issue_verification_runs`에 nullable generation ID/content SHA-256/stage format과 original logical workspace root key/relative path를 추가한다. generation 값은 전부 함께 있거나 전부 `NULL`이어야 하고, content SHA-256·stage format·logical reference 형식을 CHECK로 제한한다. `issues.review_source_verification_run_id`는 verification run FK이며 `ON DELETE SET NULL`이다. 기존 run과 기존 `in_review` Issue를 추측해 backfill하지 않는다. 따라서 legacy `in_review`는 Reviewer checkout에서 `review_generation_pin_missing`으로 `blocked`되고, 운영자는 `todo`로 재개해 새 Builder evidence를 만들어야 한다.

`014_candidate_verification_provenance.sql`은 `issue_verification_runs`에 nullable `verification_target_kind`, `candidate_provenance`, `verifier_image_digest`를 additive하게 추가한다. 새 resolved target은 stage pin 또는 candidate여야 하며 image digest는 64자리 lowercase SHA-256이다. candidate JSONB는 top-level `pin`과 `verifierImageDigest`만 허용하고 별도 image column·Issue/계약·generic generation/workspace/fingerprint와 CHECK로 결속된다. Builder worker row는 candidate producer heartbeat도 같아야 한다. Reviewer는 자신만의 heartbeat로 Builder candidate를 재현하므로 그 heartbeat equality는 source worker row에만 적용한다. migration은 기존 row를 추측해 backfill하지 않는다. 그러므로 기존 run은 unresolved evidence이며 review source load와 approve lookup에서 fail-closed한다. 파일 단위 transaction 안에서 CHECK를 검증하고 non-concurrent lookup/unique index도 같은 transaction으로 만든다. 실패 시 migration runner가 해당 파일의 DDL을 rollback한다.

`015_execution_contract_delivery_mode.sql`은 `issue_execution_contracts.delivery_mode`를 nullable additive column과 `NULL | evidence_only | candidate_required` CHECK로 추가한다. `NULL`은 migration 이전 v1 snapshot의 표식이며, default/backfill을 넣지 않아 기존 contract SHA-256과 이를 참조하는 heartbeat·verification evidence를 보존한다. application loader는 `NULL` row를 v1 canonical serialization으로만 검증하고, 새 v2 row는 mode를 포함한 canonical serialization으로 검증한다. DB CHECK만으로 새 row의 non-null mode를 강제하지 않고 API input/insert 경로가 이를 강제한다.

`016_runtime_roles_rls.sql`은 externally provisioned `r2studio_schema_owner`, `r2studio_auth_owner`, `r2studio_migrator`, `r2studio_api`, `r2studio_worker`, `r2studio_bootstrap` role을 preflight한다. 허용 membership은 부여 role→member 기준 `r2studio_auth_owner → r2studio_schema_owner`, `r2studio_schema_owner → r2studio_migrator` 두 edge뿐이고 각 edge의 `admin=false`, `inherit=false`, `set=true`를 요구한다. public application object의 불명 direct ACL 또는 topology/속성 위반은 baseline grant/RLS 전에 fail-closed하며 자동 revoke하지 않는다. bootstrap role은 fresh installation에서 LOGIN으로 생성되지만 one-shot lifecycle이 `NOLOGIN`으로 전환한 기존 role은 `db:bootstrap-roles`가 drift로 자동 재활성화하지 않는다. 따라서 기존 volume 운영자는 서비스를 중지하고 복구 가능한 backup을 확인한 뒤 오류에 나온 membership/direct ACL을 명시적으로 회수하고 legacy shared/superuser credential의 폐기·회전·격리를 승인한 후 재실행해야 한다. `016`은 파일 단위 transaction으로 적용되므로 새 pre-`016` DB의 direct-ACL fault injection 실패 시 migration marker와 `r2studio_worker_service_identities` table이 남지 않는다. 통과한 경우에만 API/Worker tenant 및 derived relation RLS, Worker `session_user` service-company mapping, auth Security Definer function, 최소 runtime grant를 설치한다. API·Worker·bootstrap startup assertion도 runtime role 속성·membership·schema/database/auth-table privilege drift를 fail-closed한다. `FORCE RLS`는 후속 작업이다.

`018_tenant_reference_integrity.sql`은 기존 FK가 ID 존재만 보던 tenant-scoped 관계를 `(company_id, id)` 복합 unique/FK로 교체한다. 직접 company를 가진 `agents`, `tasks`, `wiki_pages`, `memory_proposals`, `heartbeat_runs`, `approvals`, `goals`, `projects`, `issues`, `work_products`, `activity_events`, `issue_verification_runs`의 agent/task/goal/project/issue/run 참조가 대상이다. `agent_skill_assignments`, `task_checkpoints`, `agent_execution_locks`, `issue_dependencies`, `issue_checkpoints`처럼 `company_id`를 저장하지 않는 파생 table은 기준 row와 나머지 FK row의 company를 비교하는 restricted Security Definer trigger를 사용한다. tenant-owned row의 `company_id` 변경도 trigger가 거부하므로, 이후 parent row 이동으로 이 불변조건을 우회할 수 없다. migration은 모든 기존 관계를 먼저 검사해 불일치가 있으면 최대 20개 예시와 함께 fail-closed하고, constraint/trigger/marker를 남기지 않는다. 자동 backfill·tenant 이동·참조 수정은 하지 않으므로 운영자가 backup 뒤 명시적으로 데이터를 수리해야 한다. `auth_principals`와 `actor_principal_id`는 한 principal이 여러 company membership을 가질 수 있는 전역 identity이고, polymorphic `actor_id`도 FK가 아니므로 이 tenant-equality 계약 대상이 아니다.

`026_agent_collaboration_handoffs.sql`은 Issue와 두 Agent를 같은 company 복합 FK로 결속한 협업 요청을 추가한다. API runtime만 상태를 만들거나 전이하고 Worker는 pending/accepted 요청을 prompt context로 읽기만 한다. 새 table은 별도 RLS policy와 API/Worker 최소 SELECT grant를 가진다.

`027_agent_heartbeat_policy.sql`은 `agents.heartbeat_mode`를 `task_assigned | executive`으로 추가한다. 회사별 partial unique index가 `executive`를 최대 한 명으로 제한한다. `task_assigned` 직원은 배정된 runnable Issue·legacy Task 또는 Reviewer의 미검증 `in_review` Issue가 있을 때만 scheduler 후보가 되고, 빈 idle heartbeat를 남기지 않는다. `executive` 한 명만 `wake_interval_seconds`에 따라 전체 점검을 실행한다.

`028_agent_memory_visibility.sql`은 `memory_proposals.visibility`를 `personal | shared`로 추가한다. 기존 후보는 공유 지식으로 보존한다. 새 LLM 후보의 기본값은 개인 기억이며, 승인 시 원본 Agent slug를 `wiki_pages.scope_ref`로 저장해 다른 Agent prompt에 섞이지 않게 한다.

`029_executive_orchestration_permissions.sql`은 대표 Worker가 협업 요청을 내부 검토 Issue로 분해할 때 필요한 `issue_identifier_sequence`, 수락 조건, 실행 계약의 최소 INSERT 권한만 추가한다. `030_executive_handoff_update_permission.sql`은 분해한 handoff 상태의 제한된 UPDATE 권한만, `031_executive_issue_comment_permission.sql`은 대표 회의 기록을 위한 Issue comment INSERT 권한만 추가한다. `032_worker_handoff_insert_permission.sql`은 Reviewer가 검증 완료된 기획 검토를 구현 담당자에게 후속 handoff로 넘길 때만 필요한 INSERT 권한을 추가한다. 외부 action 권한은 추가하지 않는다.

`033_agent_meeting_protocol.sql`은 협업 요청을 `agent_meetings` 안건과 `agent_meeting_contributions` 발언으로 보존한다. 최초 요청은 제안, 수신 직원의 checkpoint는 검토 또는 권고로 기록되며, 대표 결정은 근거·후속 조치와 함께 session에 고정된다. low/evidence-only와 독립 verifier PASS가 아니면 session은 `needs_approval`에 머문다.

`034_agent_meeting_deliberation_round.sql`은 한 회의에 여러 handoff를 연결할 수 있게 한다. 표준 저위험 회의는 제안 → 독립 검토 → 원 제안자의 반론 순서이며, 반론에는 앞선 제안과 검토 전문을 함께 전달한다. 마지막 반론 Issue의 독립 verifier PASS 뒤에만 대표 결정이 `decided`로 전환된다.

`035_project_scoped_autonomous_wiki.sql`은 `memory_proposals.project_id`와 `wiki_pages.source_project_id`를 추가한다. Worker는 confidence 0.8 이상인 저위험 지식을 현재 Project scope Wiki로 자율 저장하며, Project가 없거나 외부/권한/예산/보안/비밀 신호가 있는 후보만 승인 대기열에 둔다.

## 알려진 데이터 위험

- `022_worker_failure_metadata.sql`은 `heartbeat_runs`, `task_checkpoints`, `issue_checkpoints`에 nullable `error_class`와 64자리 SHA-256 `error_fingerprint`를 additive하게 추가한다. 실패 기록 경로는 redaction 뒤 오류 class·source·UUID/SHA/numeric value를 정규화한 message digest를 같은 transaction으로 저장한다. 기존 실패 행은 무리한 backfill 없이 `NULL`로 남는다. fingerprint는 동일한 구조의 실패를 묶는 관측 key일 뿐 자동 재개·backoff·stale lease 회수를 수행하지 않는다.

- `023_issue_cancelled_status.sql`은 shared `task_status` enum에 `cancelled`를 additive하게 등록한다. Issue API만 이 terminal 상태를 전이 대상으로 노출한다. operator 취소는 Issue lease·review source를 비우고 연결된 started heartbeat를 `superseded`로 바꾸므로 늦은 결과 저장을 막는다. Worker는 이를 poll해 signal-aware adapter에 abort signal을 보내지만 runner 원격 Codex job과 외부 호출의 종료 보장은 별도 취소 protocol이 필요하다.

- `024_issue_paused_status.sql`은 shared `task_status` enum에 `paused`를 additive하게 등록한다. Issue API에서만 재개 가능한 operator 보류 상태로 사용하며, 활성 lease·review source를 비우고 started heartbeat를 `operator_paused` 사유의 `superseded`로 만든다. 재개는 `paused → todo`만 허용하므로 이전 review evidence를 재사용하지 않는다.

- `issue_dependencies`는 application transaction에서 회사별 advisory lock과 재귀 reachability 검사로 cycle을 차단한다. 동일 edge는 idempotent하며, `in_review` 또는 `done` Issue에는 새 blocker를 추가할 수 없다. 상태 승격과 dependency 추가는 Issue row lock을 공유하므로 blocker 확인 뒤 새 edge가 끼어드는 write-skew를 허용하지 않는다. schema trigger는 tenant reference만 보장하므로 이 graph/state 불변성은 API writer 경로를 우회하는 privileged SQL에 적용되지 않는다.
- Builder Runtime과 Reviewer verifier 실행 중 watcher는 같은 heartbeat run·Issue status/version·계약 revision·Issue/Agent lock이 모두 유효할 때만 남은 lease가 원래 기간의 1/3 이하인 두 lock을 함께 연장한다. 그 조건 하나라도 달라지거나 만료되면 heartbeat는 `superseded`로 남기고 Runtime checkpoint·산출물·verifier 결과는 현재 Issue 상태에 저장하지 않는다. operator `cancelled`도 같은 저장 격리를 적용하고 signal-aware adapter에는 abort signal을 보낸다. runner 원격 job 또는 이미 수행 중인 외부 action 취소에는 별도 확인 가능한 protocol이 필요하다.
- Worker tick은 DB row lease가 아닌 PostgreSQL session advisory lock으로 고정 회사 범위에서 fence한다. lock을 보유한 tick만 checkout·stale recovery를 수행하고 경쟁 Worker tick은 상태를 쓰지 않고 반환한다. session 종료는 PostgreSQL이 자동 해제한다. 이는 Runtime 중 process crash가 남긴 in-flight 작업을 재개하거나 durable queue를 제공하지 않으며, 그 경우에는 기존 Issue/Agent lease 만료 후 stale recovery가 `superseded` evidence만 남긴다.
- scope는 prompt 값일 뿐 OS/filesystem sandbox가 아니다. Agent가 실행 workspace 밖을 읽거나 쓰지 못하게 하는 경계와 변경 path의 독립 검증은 아직 없다. 다만 command verifier는 resolved sanitized stage 또는 full sealed candidate의 선택된 subpath 하나를 read-only Docker input으로 mount하고, `workspace.file.v1`은 같은 resolved read-only target을 trusted runner에서 검증한다. 이 verifier 경계는 Runtime의 임의 filesystem 접근을 격리하거나 live candidate writer를 제공하지 않는다.
- `candidate_required`는 후보 receipt가 없는 완료 요청을 막지만 live candidate producer/provider는 기본 Worker·bundled runner에 연결되어 있지 않다. public API/UI에는 candidate full pin·manifest 또는 파일 diff를 열람·승인하는 bundle이 없고 source apply도 구현되지 않았다.
- 실행 계약의 `allowed_tools`는 Worker가 Runtime에 전달하는 정책 목록이다. API 인증/RBAC와 logical workspace selection, command verifier의 Docker job boundary는 적용됐지만, adapter 수준의 도구 권한, credential 분리, 모든 Runtime의 physical runner isolation이 없으므로 적대적 Runtime을 차단하는 완전한 보안 경계가 아니다.
- `maxExternalActions`는 0보다 크면 fail-closed 하고, `web` 도구도 0 예산에서 네트워크를 열 수 있어 현재 checkout할 수 없다. action별 idempotency key·승인 범위·실제 action count·실제 공급자 비용 정산은 없다. iteration/failure/reserved-cost 집계는 같은 Issue·계약 revision의 Reviewer가 아닌 Agent run을 합산하지만 새 계약 revision은 누적 한도를 새로 시작한다.
- verifier registry의 고정 command는 Worker가 아니라 bundled runner가 선택한 sanitized generation에서 실행된다. raw source는 trusted persistent stager만 읽고 runner는 read-only stage를 받으며 Worker에는 source mount가 없다. stage는 자동 동기화되지 않지만 새 generation은 atomic pointer publish로 current가 된다. Builder가 source/current pointer freshness를 전후 확인하므로 포함된 sanitized tree 변경은 Builder PASS가 아니라 fail-closed batch 오류가 되며 운영자가 재publish해야 한다. Reviewer는 원래 Builder workspace와 generation을 pin했으므로 이후 raw source 변경이 Reviewer evidence를 바꾸지는 않는다. command criterion은 workspace package script가 아니라 image-owned harness의 disposable Docker job에서 실행되고, job은 selected generation subpath 하나만 read-only로 mount한 non-root·network-none boundary다. `npm.typecheck.v1`과 `npm.build.v1`은 fixed profile config/suite를 사용하고, `npm.test.v1`은 profile suite 뒤 candidate test corpus를 실행한다. profile은 candidate config 우회를 줄이지만 test assertion strength·제품 coverage·job image provenance를 독립 보증하지 않는다. source path의 concurrent symlink replacement TOCTOU는 descriptor-based no-follow traversal 전까지 남으므로 raw source는 publish 중 mutation하지 않는 operator-owned tree여야 한다. WORM evidence, VM backend, per-agent volume, credential/egress broker, Docker-socket supervisor와 control-plane build context의 TCB 분리는 아직 구현되지 않았다.
- generation directory와 verification row는 hash·metadata만 보존하며 host tamper-proof/WORM evidence copy를 만들지 않는다. automatic GC·retention·quota도 없으므로 generation volume을 정리하면 pin된 Reviewer evidence를 훼손할 수 있다. evidence lifecycle/retention이 구현되기 전에는 참조 중일 수 있는 generation을 수동 삭제하지 않는다.
- `018` 이후 direct tenant FK는 schema owner/admin write에서도 같은 company parent만 허용하고, `company_id` 없는 파생 관계는 기준 row company와 모든 structured FK parent company를 trigger로 대조한다. 따라서 다른 company Project ID를 Issue에 넣는 write는 RLS visibility와 무관하게 composite FK로 거부된다. 다만 review source가 같은 Issue의 통과한 Builder run인지, Reviewer가 pin을 재현했는지는 여전히 application query가 판정한다.
- verifier output excerpt는 4 KiB로 제한하고 best-effort secret redaction을 적용한다. artifact 내부 비밀, 임의 인코딩, 이미 외부로 전송한 입력을 완전하게 보호하지는 못한다.
- 월 지출 reset과 실제 공급자 비용 정산이 없다.
- Wiki 갱신 이력은 version 숫자만 증가하고 이전 본문을 별도 보존하지 않는다.
- API는 membership이 선택한 회사 ID를 transaction-local DB context로 전달하고, Worker는 고정 `COMPANY_ID`를 DB `session_user` service identity mapping과 대조한다. API/Worker runtime role에는 tenant RLS가 적용된다. API credential 탈취 시 임의 context 설정을 막는 user-to-DB identity와 다중 회사 Worker mapping은 아직 없다.
- activity/audit/run 보존 기간과 archive 정책이 없다.

이 항목의 구현 순서는 [로드맵](ROADMAP.md)을 따른다.
