# 구현 로드맵

## 운영 원칙

- 우선순위는 안전성 → 상태 정확성 → 관측성 → 확장성 → 편의 기능 순이다.
- 각 항목은 Issue, 수락 조건, 검증 방법, rollback 방법을 가져야 한다.
- 완료는 코드 merge가 아니라 통합 검증과 운영 문서 갱신까지 포함한다.
- 자율 구현은 [루프 엔지니어링 규약](LOOP_ENGINEERING.md)을 적용하고 `in_review`에서 멈춘다.

상태 표기: `구현됨`, `부분 구현`, `미구현`.

## P0 — 안전한 내부 운영 기반

### 인증과 권한 — 미구현

- API 사용자 인증과 Worker service identity
- company/role/resource 기반 authorization
- CORS, rate limit, request ID, 보안 header

완료 기준:

- 인증 없는 모든 상태 변경이 거부된다.
- 다른 company 자원 ID로 접근할 수 없다.
- 권한 matrix의 허용·거부 통합 테스트가 있다.

### 루프 제어 plane — 부분 구현

현재 heartbeat, agent lock, timeout, 예산 예약, checkpoint, evidence gate는 구현되어 있다.

추가 구현:

- Issue별 반복·실패·시간·비용 상한
- `iteration_number`, `stop_reason`, `error_class`, `error_fingerprint`
- exponential backoff, jitter, dead-letter/수동 재개
- pause/resume/cancel과 lease 갱신

완료 기준:

- 성공, 정체, 예산 소진, timeout, 승인 대기의 종료 경로가 통합 테스트로 재현된다.
- 동일 오류가 무한 반복되지 않는다.
- operator가 실행을 안전하게 중단하고 재개할 수 있다.

### Issue 상태 전이 경계 — 부분 구현

- 일반 상태 PATCH에서 `in_review`, `done`, `needs_approval` 직접 전환을 제거했다.
- `status_version` CAS로 stale API 요청과 오래된 Worker 결과의 상태 덮어쓰기를 거부한다.
- 활성 Reviewer agent ID와 comment를 요구하는 전용 review action이 `in_review → done | blocked`를 기록한다.
- Reviewer Worker가 현재 criterion revision·status version·registry digest의 registry를 별도 batch로 재실행하며, `done`에는 Reviewer PASS batch가 필요하다.

추가 구현:

- 인증된 caller의 Reviewer RBAC
- Reviewer verifier의 read-only sandbox와 immutable review artifact
- Issue별 Approval 레코드, 승인/반려 resume·rollback 경로
- Worker CAS 충돌을 실패 대신 `superseded` 실행으로 보존

완료 기준:

- 일반 API, Worker, Reviewer의 상태 전이가 역할별 통합 테스트로 재현된다.
- stale status update와 중복 review decision이 `409`로 거부된다.
- 인증된 Reviewer만 read-only sandbox에서 재현한 PASS 근거와 함께 `done`을 확정한다.

### 외부 행동 승인 — 부분 구현

Approval 데이터 모델과 결정 API는 있으나 실제 action adapter와 연결되지 않았다.

추가 구현:

- tool/action 위험 등급
- dry-run과 영향 preview
- idempotency key, 승인 만료, 승인 후 resume token
- 실행 결과와 rollback 결과 감사 기록

완료 기준:

- 고위험 action은 승인 전 실행될 수 없다.
- 승인 요청을 재전송해도 action이 중복 실행되지 않는다.

### Secret·sandbox 강화 — 부분 구현

- secret manager 연동과 로그 redaction
- Runtime별 egress allowlist
- workspace mount 최소화와 read-only 기본값
- malicious Wiki/Skill 및 prompt injection 회귀 테스트

완료 기준:

- fixture secret이 prompt, DB, 로그, artifact에 나타나지 않는다.
- scope 밖 filesystem/network 접근이 실제 실행에서 거부된다.

## P1 — 정확성과 검증 가능성

### Verifier registry — 부분 구현

- Issue criterion ID와 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`의 source-controlled verifier를 연결했다.
- Worker/Reviewer가 별도 batch로 exit code, duration, stdout/stderr hash, environment/workspace/contract/registry fingerprint, artifact manifest를 남긴다.
- Runtime의 `checkpoint.verification`은 관찰 메모로 분리했고, legacy 문자열 criterion은 fail-closed 한다.

추가 구현:

- schema/HTTP/SQL verifier 표준 interface와 typed result artifact
- read-only verifier image/asset, immutable evidence copy, timeout/exit fixture 확장
- registry 변경 RBAC와 command가 Agent-modified package script를 신뢰하지 않도록 하는 sandbox

완료 기준:

- 각 수락 조건이 verifier 결과 하나 이상과 식별자로 연결된다.
- 모델 자기보고만으로 `in_review`에 갈 수 없다.
- verifier 실패·timeout·서로 모순되는 결과가 구분되고 immutable evidence copy로 재현된다.

### TaskContract v1 — 부분 구현

- 입력과 결과 schema 분리
- criterion ID와 verification 구조화
- artifact hash, media type, producer, provenance
- version negotiation과 backward compatibility

완료 기준:

- OpenAI, Codex, HTTP Runtime이 동일 contract test suite를 통과한다.
- 계약 위반 결과는 어떤 업무 상태도 변경하지 않는다.

### 데이터 무결성 — 부분 구현

- PostgreSQL sequence 기반 Issue identifier
- Issue `status_version` 기반 CAS와 병렬 PATCH 충돌 거부

추가 구현:

- dependency cycle 검출
- 완료/리뷰 상태에 새 dependency를 추가하는 정책
- Wiki revision history와 rollback
- 월 비용 period와 실제 사용량 reconciliation

완료 기준:

- 동시 Issue 생성·상태 갱신·checkout 경쟁 테스트가 통과한다.
- cycle과 stale update가 `409`로 거부된다.

### Legacy Task 통합 — 부분 구현

Task와 Issue의 중복 모델을 제거하거나 명확한 migration 경계를 만든다.

완료 기준:

- 신규 실행 경로가 하나로 통합된다.
- 기존 Task 데이터 migration과 호환 기간이 문서화된다.

## P2 — 관측성과 평가

### Telemetry — 미구현

- structured log, metric, trace correlation
- run별 model, token, 비용, latency, tool call, retry
- queue depth, lock contention, failure class, stagnation 지표
- OpenTelemetry export

완료 기준:

- Issue에서 모든 run·tool·verifier trace를 역추적할 수 있다.
- secret과 비공개 추론은 telemetry에서 제외된다.

### Eval/benchmark suite — 미구현

- 대표 Issue corpus와 고정 fixture
- 성공률, 승인률, 반복 수, 비용, latency, 회귀율 측정
- prompt/model/Skill/Runtime 전후 비교
- reward hacking과 verifier 우회 사례

완료 기준:

- 정책 또는 모델 변경 PR에 baseline 대비 결과가 자동 첨부된다.
- 품질 하락이나 비용 상한 초과 시 CI가 실패한다.

### 운영 dashboard — 부분 구현

현재 기본 현황, 직원, 업무, Wiki, 기억, 실행 내역 UI가 있다.

추가 구현:

- Goal/Issue dependency와 loop progress
- 비용·성공률·정체·승인 SLA
- run trace와 verifier artifact
- pause/resume/cancel 및 안전한 operator override

## P3 — 프로덕션 신뢰성

### Queue와 고가용성 — 미구현

- DB polling을 durable queue/lease model로 확장
- 다중 Worker, heartbeat lease, crash recovery
- per-company/per-agent concurrency와 fairness
- graceful shutdown과 in-flight recovery

### 백업과 재해 복구 — 미구현

- 암호화된 자동 backup, PITR, restore runbook
- RPO/RTO 정의와 정기 복구 훈련
- audit/run archive와 retention

### API 제품화 — 미구현

- `/api/v1`, OpenAPI 3.1, 표준 오류 code
- pagination, filter, sort, idempotency
- generated TypeScript client와 contract test
- webhook/event delivery와 서명 검증

## P4 — 확장 기능

- 다중 company/tenant self-service
- GitHub, 브라우저, 이메일 등 승인형 tool adapter
- Skill dependency와 rollout/canary/rollback
- Wiki 충돌 해결, citation graph, staleness review
- 조직도 기반 위임과 capacity planning
- 공급자별 실제 비용 수집과 예산 예측

## 권장 구현 순서

1. 인증·권한과 secret 통제
2. Issue별 루프 budget/stop reason/backoff
3. verifier registry와 TaskContract v1
4. 동시성·dependency·Wiki revision 무결성
5. telemetry와 benchmark suite
6. action approval의 실제 집행
7. queue/HA와 backup/restore
8. versioned API와 외부 tool 확장

각 단계는 앞 단계의 제어와 측정 기반을 재사용한다. 새로운 자율 기능을 먼저 추가하고 나중에 guardrail을 붙이는 순서는 허용하지 않는다.
