# 구현 로드맵

## 운영 원칙

- 우선순위는 안전성 → 상태 정확성 → 관측성 → 확장성 → 편의 기능 순이다.
- 각 항목은 Issue, 수락 조건, 검증 방법, rollback 방법을 가져야 한다.
- 완료는 코드 merge가 아니라 통합 검증과 운영 문서 갱신까지 포함한다.
- 자율 구현은 [루프 엔지니어링 규약](LOOP_ENGINEERING.md)을 적용하고 `in_review`에서 멈춘다.

상태 표기: `구현됨`, `부분 구현`, `미구현`.

## P0 — 안전한 내부 운영 기반

### 인증과 권한 — 부분 구현

- API Bearer token의 SHA-256 저장, active principal/membership 검사, 다중 membership company 선택, endpoint role 검사, human actor principal audit가 구현되어 있다.
- API resource query는 선택된 company ID로 application-level filter를 적용한다.
- `r2studio_schema_owner`/`r2studio_auth_owner` NOLOGIN owner, one-shot migrator/bootstrap, distinct API/Worker login, auth Security Definer function, tenant/derived-table RLS, tenant-qualified composite FK와 company ID 없는 파생 테이블의 tenant-reference trigger가 구현되어 있다. 기존 volume은 `db:bootstrap-roles`·`016` preflight 및 API/Worker/bootstrap startup assertion으로 membership/direct ACL, global·public default ACL, extension member를 포함한 public-schema Security Definer drift를 fail-closed한다. 새 `016`은 auth owner가 세 known auth helper의 `PUBLIC EXECUTE`를 명시적으로 제거하고 exact API/bootstrap grant만 남긴다. `017`은 이미 적용된 초기 `016`의 같은 ACL만 좁게 수복하며 allowlist 밖 function/ACL을 자동 revoke하지 않고 fail-closed한다. `018`은 cross-tenant reference preflight 후 composite FK/derived trigger를 설치한다. `019`은 `016`의 schema-scoped default revoke가 global function `PUBLIC EXECUTE` default를 상쇄하지 못한 결함을 보완해 두 owner의 global·public default ACL에서 owner 외 grant 또는 grant option을 fail-closed한다. init/bootstrap은 신규·암묵 default만 global baseline으로 revoke하고 기존 명시 default-ACL drift는 자동 회수하지 않는다. integration verifier는 runtime role의 non-super/non-owner, context 없는 row read, foreign direct/indirect write, auth table direct access 거부, auth helper ACL의 fresh/upgrade regression, unknown public definer rejection, `016`·`018`·`019` rollback과 runtime default-ACL drift 차단을 확인한다.
- request ID와 기본 보안 header, response/Worker/verifier excerpt의 best-effort redaction이 구현되어 있다.

추가 구현:

- user-to-DB identity 또는 claim 검증 proxy로 compromised API credential의 arbitrary context 설정 방지
- 다중 회사 Worker dispatcher, `FORCE RLS`용 controlled maintenance path
- bootstrap LOGIN one-shot lifecycle. `021` singleton binding과 superuser-only token rotate/revoke에 더해 usable token handoff·종료 session 확인 뒤 `NOLOGIN`으로 폐기하고, 새 password의 명시 enable로만 재사용한다. live writer와 production multi-tenant 운영은 여전히 P0-4c 승인 boundary가 필요하다.
- OIDC/MFA, token 발급·만료·회전 API, trusted-proxy/distributed rate limit, CSRF/abuse 정책

완료 기준:

- 인증 없는 모든 상태 변경이 거부되고, 회사/역할 matrix의 허용·거부 통합 테스트가 있다.
- 다른 company 자원 ID가 application-level과 DB-level 모두에서 접근 불가하다.
- Worker와 API가 서로 다른 최소 권한 DB/service identity를 사용한다. **구현됨**

### API deployment readiness — 부분 구현

- 공개 `/api/health`는 최소 DB 연결을, 공개 `/api/ready`는 API migration 집합·usable 인증 주체·expected/build revision 일치를 구분해 판정한다. `bootstrap`과 `preprovisioned` startup mode는 명시적으로 분리되며 Docker target image에는 build revision OCI label이 기록된다.
- Compose API healthcheck는 `/api/ready`를 사용하고, Worker Compose healthcheck는 loopback `/ready`를 사용한다. `npm run test:e2e:compose-ready` 및 GitHub Actions는 고유 Compose stack에서 API/Web readiness, revision label, Worker scheduler-aware readiness를 검증한다.
- API ready는 Worker scheduler/lease recovery, Runtime credential·egress, runner health/profile, candidate provider/writer를 포함하지 않는다. Worker `/ready`는 runner preflight·scheduler 시작·마지막 tick 성공만 판정하며 durable instance/lease recovery는 여전히 미구현이다.

추가 구현:

- deployment controller의 immutable revision/attestation 검증과 release promotion 정책
- `020`은 `schema_migrations`에 적용 migration SHA-256을 저장하고 artifact manifest와 대조해, 금지된 기존 migration 본문 변경을 runner와 ready `503`으로 검출한다.
- Worker durable readiness, run/lease recovery 상태와 runner preflight를 별도 운영 신호로 노출

완료 기준:

- revision mismatch·migration 파일명/checksum drift·usable 인증 부재가 API ready `503`과 기계 판정 가능한 사유로 재현된다.
- API ready와 Worker/runner operational readiness가 별도 signal과 장애 대응 절차로 검증된다.

### 루프 제어 plane — 부분 구현

현재 heartbeat, checkpoint, evidence gate, Agent lease, Issue lease, timeout, 예산 예약이 구현되어 있다.

- 직원 프롬프트는 역할 템플릿과 직원 overlay를 가진 immutable revision으로 관리한다. owner는 draft를 승인한 뒤 활성화하고, Worker는 checkout 시 활성 version과 content/effective prompt SHA-256을 heartbeat evidence에 pin한다. UI는 직원별 revision 목록·승인·활성화와 Issue 실행 기록의 profile digest를 표시한다. 구조화된 실시간 실행 이벤트 stream과 profile 변경의 benchmark rollout은 아직 없다.

- 새 Issue는 scope, 허용 도구, `candidate_required | evidence_only` delivery mode, risk class, 반복·시간·예약 비용·실패·외부 action 상한, stop condition, rollback, escalation owner를 가진 API-level append-only 실행 계약 revision/SHA-256 snapshot을 필수로 저장한다. v1 `delivery_mode = NULL` snapshot은 기존 SHA-256을 보존하고 API/UI에서 후보 요구 미기록으로 구분한다.
- Builder checkout은 계약 누락·무결성 실패, `candidate_required` 계약의 trusted receipt provider 부재, Agent 도구 불일치, `high` risk, `web` 도구, `maxExternalActions > 0`, 같은 Issue·계약 revision의 반복·실패·예약 비용 상한, Agent 월 예산을 Runtime 전에 차단한다. provider 부재는 `candidate_receipt_provider_unavailable`으로 비용·heartbeat·Runtime 호출 없이 `blocked`된다.
- `codex_cli`, `npm.*`, `workspace.file.v1` verifier는 Worker가 직접 process로 실행하지 않고 `RunnerClient`로만 요청한다. 등록 criterion은 단일 `verification_batch`로 요청하며 Worker는 source mount·physical resolution·fingerprint·artifact capture를 수행하지 않는다. Builder는 current-stage branch에서 runner current generation을 one batch에 고정하고 raw source/current pointer freshness를 전후 확인한다. internal `TrustedCandidateReceiptProvider`가 full sealed receipt를 제공한 경우에만 candidate branch를 선택하며 Runtime·checkpoint·일반 API는 candidate pin을 전달할 수 없다. `candidate_required` completion에서 receipt가 없으면 `candidate_receipt_missing`으로 `blocked`되고 current-stage fallback은 없다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 사용한다. endpoint/token 부재, authenticated runner health 오류, `ready=false`, 필요한 capability 또는 registry digest 부재·불일치는 Builder·Reviewer·Legacy Task를 run·lease·비용 예약 전에 `isolated_runner_unavailable`으로 차단한다. health는 Issue preflight마다 live probe하며 bundled runner는 persistent stager control probe 실패 시 `ready=false`와 빈 capability를 반환한다. bundled runner는 verification batch만 제공하므로 Codex와 legacy direct verifier는 정상적으로 차단된다.
- Builder Runtime과 Reviewer verifier는 계약 도구 집합과 현재 검증 contract로 축소되고 timeout은 Agent/계약 상한 중 작은 값이 된다. 실행 중 250ms watcher는 같은 heartbeat run·Issue status/version·계약 revision·Agent lease가 모두 유효할 때만 남은 lock 기간이 원래 lease의 1/3 이하인 두 lease를 transaction으로 연장한다. pause/cancel·만료·대체에는 갱신 대신 abort/supersede를 유지한다. scope include/exclude는 prompt/checkpoint 정책이며 아직 OS containment가 아니다.
- Builder와 Reviewer는 `FOR UPDATE SKIP LOCKED` 선택 후 Agent/Issue lease를 claim한다. 저장 시 lease·status/version·계약 revision이 달라지면 결과는 `superseded` run으로 보존된다.
- 고위험·web·외부 action 계약은 Reviewer verifier도 시작하지 않는다. 외부 action accounting과 Issue Approval이 없으므로 그러한 계약은 자동 실행하지 않는다.
- Worker scheduler는 process 안의 heartbeat tick을 단일 in-flight로 제한하고, PostgreSQL 유휴 연결 오류를 기록한 뒤 다음 tick을 계속 시도한다. SIGTERM/SIGINT에서는 새 tick을 멈추고 현재 tick을 bounded drain하며 Compose restart 정책을 적용한다.

추가 구현:

- `iteration_number`, `stop_reason`, `error_class`, `error_fingerprint`
- exponential backoff, jitter, dead-letter/수동 재개
- stagnation/progress score와 동일 오류 반복 중단
- 전체 deadline, 변경 파일 수·diff 크기, 외부 action 수의 실제 계수
- durable in-flight crash recovery
- scope include/exclude의 OS 수준 filesystem/network containment
- runner 원격 job·외부 action 취소 protocol, durable Worker instance recovery, error fingerprint 기반 backoff·명시적 재개

완료 기준:

- 계약 누락·도구 불일치·고위험·web/외부 action·반복/실패/예약 비용/월 예산 초과가 Runtime 호출과 비용 예약 전에 차단되는 통합 테스트가 있다.
- lease 충돌·만료 결과가 상태를 덮어쓰지 않고 `superseded`로 남는 통합 테스트가 있다.
- 성공, 정체, 예산 소진, timeout, 승인 대기의 종료 경로가 통합 테스트로 재현되고 동일 오류가 무한 반복되지 않는다.
- operator가 실행 중 Issue를 취소해 늦은 결과 저장을 차단하고, 재개 가능한 상태를 안전하게 재개할 수 있다.

### Issue 상태 전이 경계 — 부분 구현

- 일반 상태 PATCH에서 `in_review`, `done`, `needs_approval` 직접 전환을 제거했다.
- operator `paused`와 `cancelled`는 실행 중 Issue lease·review source를 무효화하고 started heartbeat를 `superseded`로 기록한다. paused는 `todo`로만 재개하며 Worker는 signal-aware Runtime을 abort한다. runner 원격 job·외부 action 취소는 별도 범위다.
- `status_version` CAS로 stale API 요청과 오래된 Worker 결과의 상태 덮어쓰기를 거부한다.
- 인증된 `owner` 또는 `reviewer`의 comment를 받는 전용 review action이 `in_review → done | blocked`와 human actor principal을 기록한다.
- Worker/Reviewer checkout은 Issue lease를 claim하고 결과 저장 전에 lease·계약 revision·status version을 재검증한다. 충돌·만료 결과는 `superseded`로 보존한다.
- Builder `in_review` 전이는 통과한 Builder verification run을 Issue review source로 pin한다. review source는 exact resolved stage/candidate target, original logical workspace·generation·workspace fingerprint, control profile과 local verifier image ID를 함께 가진다. Reviewer Worker는 현재 criterion revision·실행 계약 revision/digest·status version·registry digest와 함께 이 exact target·image ID의 registry를 별도 batch로 재실행하며, `done`에는 exact Reviewer PASS batch가 필요하다. target/image/candidate provenance가 없는 legacy·partial `in_review`는 fail-closed로 `blocked`다.
- 운영 대시보드는 `todo | blocked | failed` Issue에서만 owner/operator에게 수락 기준·실행 계약 revision 편집을 제공하며, 변경 사유와 CAS version을 전송한 뒤 최신 상태를 다시 읽는다.
- dependency 추가는 회사별 transaction lock과 재귀 graph 검사로 cycle을 거부하며, `in_review`·`done` Issue에는 새 blocker를 추가할 수 없다. 상태 승격은 같은 Issue row lock을 사용해 blocker 검사와 dependency 변경 사이의 경합을 막는다.

추가 구현:

- reviewer membership을 DB claim으로 결속하는 user-to-DB identity, 다중 회사 Worker dispatcher, `FORCE RLS` controlled maintenance path
- Reviewer verifier의 job별 read-only sandbox와 WORM review artifact
- Issue별 Approval 레코드, 승인/반려 resume·rollback 경로
- stale lease 회수, durable in-flight crash recovery

완료 기준:

- 일반 API, Worker, Reviewer의 상태 전이가 역할별 통합 테스트로 재현된다.
- stale status update와 중복 review decision이 `409`로 거부된다.
- 인증된 Reviewer만 read-only sandbox에서 재현한 PASS 근거와 함께 `done`을 확정한다.

### 외부 행동 승인 — 부분 구현

Legacy Task의 Approval 데이터 모델은 있으나 Issue Approval과 실제 action adapter는 연결되지 않았다. 현재 Builder는 `high` risk 또는 `maxExternalActions > 0` 실행 계약을 checkout 전에 `blocked`로 막아, 승인/action accounting이 없는 자동 실행을 fail-closed 한다.

추가 구현:

- tool/action 위험 등급
- dry-run과 영향 preview
- idempotency key, 승인 만료, 승인 후 resume token
- 실행 결과와 rollback 결과 감사 기록

완료 기준:

- 고위험 action은 승인 전 실행될 수 없다.
- 승인 요청을 재전송해도 action이 중복 실행되지 않는다.

### Secret·sandbox 강화 — 부분 구현

- Project/Agent workspace는 logical `{ rootKey, relativePath }`로 저장한다. API는 `R2STUDIO_WORKSPACE_ROOTS_JSON` allowlist로 key를 입력 검증하고, actual `realpath` containment·symlink escape·비디렉터리 거부는 source를 가진 trusted runner가 적용한다.
- owner는 Agent legacy raw workspace를 logical reference 또는 기본 workspace로 전환하고 Project logical workspace를 설정할 수 있다. 개발 Compose의 host Project mount는 network 없는 `runner-stage`만 읽으며 Worker에는 source mount가 없다.
- HTTP Runtime은 `R2STUDIO_HTTP_RUNTIME_ORIGINS`의 exact HTTPS origin만 사용하고 redirect, userinfo, fragment, IP literal, loopback host를 거부한다.
- request/response, Worker 기록, verifier excerpt에는 best-effort redaction을 적용한다.
- 실행 계약 scope include/exclude는 여전히 prompt/checkpoint 정책이며 Runtime filesystem·network의 OS 수준 경계가 아니다.
- command verifier마다 Docker job을 만든다. job은 image-owned harness만 실행하고, UID 10002, `network=none`, read-only root filesystem, capability 없음, resolved stage 또는 candidate subpath 하나의 `/input:ro`, private tmpfs와 PID/CPU/memory/SHM 한도를 사용한다. runner는 batch 시작에 mutable job image tag를 local Docker image ID로 한 번 해석해 baseline과 모든 criterion에 고정하고 response/DB evidence에 64자리 digest를 남긴다. runner는 Docker socket을 가진 root TCB로서 inspect-before-start와 timeout/오류 뒤 force-remove를 수행하며 job에는 socket·DB/API/runner credential을 전달하지 않는다. startup orphan recovery는 stage volume·candidate volume·stable deployment supervisor ID에서 파생한 v3 scope label이 같은 job만 회수한다. v2 또는 scope-version 없는 legacy container는 자동 회수하지 않는다. `npm run test:e2e:runner`/CI는 actual Compose image binding·mount·profile baseline·candidate exact subpath·own orphan 회수·foreign supervisor/legacy scope 보존·cleanup을 회귀 검증한다.
- **P0-4a / P0-4b.0 candidate producer binding (in_review):** runner만 writable로 mount한 별도 named volume에 pinned stage generation을 복제하고, image-owned fixture 뒤 scope·민감 경로·symlink·entry/byte·10 MiB changed-file 상한을 검사한다. 성공 후보의 `candidate.v2.json`은 parent generation, normalized scope digest, workspace fingerprint, file hash/size/executable diff manifest뿐 아니라 Issue·heartbeat run·실행 계약 revision/digest를 content digest와 함께 seal하고 exact pin은 manifest SHA-256을 대조한다. source, stage generation, current pointer는 변경하지 않으며 v1 candidate는 재발행 전까지 fail-closed한다. 이것은 worker API, `codex` capability, DB evidence, source 반영이 아니다. strict candidate verifier target은 P0-4b.1로 분리한다.

추가 구현:

- **P0-4b.1 tagged candidate verifier (구현):** `verification_batch` request는 `current_stage`, `stage_pin`, full sealed `candidate` pin의 strict tagged `verificationTarget` union이며 response는 exact stage/candidate pin을 `resolvedVerificationTarget`으로 반환한다. candidate target은 sealed manifest·producer binding·parent source pin·scope/change digest·fingerprint를 재검사하고, current pointer fallback 없이 candidate volume의 `candidates/<executionId>/workspace` exact read-only subpath만 verifier에 전달한다. freshness는 `current_stage`에만 적용한다.
- **P0-4b.2 Worker/Reviewer provenance binding 및 completion delivery gate (구현: consumer/evidence slice):** Worker 생성자에 직접 주입된 trusted receipt provider만 full candidate pin을 전달할 수 있다. Worker는 현재 Issue·Builder heartbeat·실행 계약 binding, logical workspace, normalized contract scope hash를 재검증하고 exact candidate target을 batch로 보낸다. `issue_verification_runs`와 review source는 target kind, candidate full pin(부모 generation·scope/change·contract 포함), local verifier image ID를 저장한다. Reviewer는 같은 target과 image ID만 재실행한다. foreign replay·tamper·partial/legacy provenance·target/image mismatch·timeout은 `in_review` 또는 approve를 열지 않는다. 새 v2 `candidate_required`는 provider 부재를 `candidate_receipt_provider_unavailable`, completion receipt 부재를 `candidate_receipt_missing`으로 차단하고 stage fallback을 허용하지 않는다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 수행하며, candidate receipt를 Runtime/checkpoint/일반 API 또는 runner health capability로 받지 않는다.
- **P0-4c provider execution gate (부분 구현):** strict `candidate_writer`/`candidate_receipt` Runner operation, Worker preflight/provider adapter, sealed workspace producer executor와 host ChatGPT Codex OAuth bridge writer가 구현됐다. Runner는 exact `.publishing/<executionId>/workspace`만 localhost bridge로 전달하고, bridge는 고정 candidate volume helper로 임시 workspace를 왕복 복사한 뒤 `codex exec --ephemeral --sandbox workspace-write`를 실행한다. OAuth credential은 host에만 남고 Runner는 bridge bearer token만 가진다. bridge·token·candidate volume·transfer image 중 하나라도 없으면 capability를 열지 않는다. egress proxy, 실제 비용 계수, reviewed transfer-image attestation, cleanup E2E, 읽기 전용 candidate diff/review bundle과 민감정보 처리 정책은 미구현이다. source apply는 별도의 승인형 기능으로 유지한다.
- secret manager 연동, redaction coverage/retention 검증
- DNS-aware egress proxy/firewall과 Runtime별 network policy
- Docker command-job baseline 위의 VM/host hardening, per-agent volume, `workspace.file.v1`·Codex·일반 Runtime 격리, credential/egress broker, WORM evidence store·retention/GC, source descriptor traversal을 포함한 physical runner isolation. local runner의 health/capability/registry probe·Runner-owned verification batch·sanitized append-only generation/atomic current pointer·Builder batch 전후 raw source freshness·Builder→Reviewer original logical workspace/generation/fingerprint pin·stage content/lockfile fingerprint·Docker command job은 구현됐지만, local Compose control-plane build는 reviewed immutable external artifact가 아니라 same-repository build context를 신뢰한다. 포함된 sanitized tree 변경은 manual republish가 필요하고, pin은 immutable evidence를 제공하지 않는다.
- malicious Wiki/Skill, prompt injection, DNS rebinding 회귀 테스트

완료 기준:

- fixture secret이 prompt, DB, 로그, artifact에 나타나지 않는 범위를 독립 evaluator가 검증한다.
- scope 밖 filesystem/network 접근이 physical runner와 egress boundary에서 실제 거부된다.

## P1 — 정확성과 검증 가능성

### Prime continuity adoption — 구현 중

- 현재 slice는 Runtime 자동 후보를 Worker의 PASS verifier·execution-contract digest에 결속하고, owner approval로 Wiki/prompt profile/Skill/subagent spec을 실제 적용·rollback한다. `043`은 이 흐름의 schema/RBAC와 Inbox receipt·Goal timeline 기반도 설치한다.
- 다음 slice는 이 학습 target들의 효과 측정과 Inbox/Goal 기능의 독립 acceptance loop다.

### Verifier registry — 부분 구현

- Issue criterion ID와 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`의 source-controlled verifier를 연결했다.
- Worker/Reviewer가 별도 batch로 exit code, duration, stdout/stderr hash, environment/workspace/contract/registry fingerprint, artifact manifest와 exact stage/candidate target, original logical workspace/generation provenance, local verifier image ID를 남긴다.
- Runtime의 `checkpoint.verification`은 관찰 메모로 분리했고, legacy 문자열 criterion은 fail-closed 한다.
- execution contract revision/digest가 현재 Issue와 일치할 때만 verifier batch를 완료 근거로 재사용한다. command와 workspace-file Builder batch는 current-stage에서 Runner current generation content fingerprint를 쓰고 Worker가 response request ID/digest/result set/manifest SHA-256을 재검증한다. trusted receipt가 선택한 candidate batch는 full sealed pin·binding·logical workspace·normalized scope hash를 Worker가 재검증한다. persistent stager가 current-stage batch 전후 raw source/current pointer 불일치를 error로 무효화한다. snapshot은 directory entry 50,000개(제외 이름 포함), included regular file 512 MiB, 전체 30초를 넘기면 partial publish를 제거하고 기존 pointer를 유지한다. Reviewer batch는 Builder source run의 exact target·local verifier image ID·original logical workspace·generation·fingerprint와 완전히 일치해야 한다. excluded file, batch 뒤 변경, host-level generation tampering은 감지하지 않으며, provenance pin도 immutable evidence store는 아니다.
- command criterion을 포함한 `verification_batch`는 profile `r2studio.project.v1`의 `npm.typecheck.v1` baseline을 먼저 실행하고 profile 네 필드와 실제 execution receipt를 evidence로 남긴다. `workspace.file.v1`만 포함한 batch는 command sandbox 없이 artifact SHA-256 evidence만 만든다. `npm.typecheck.v1`은 candidate `tsconfig` 없이 생성 compiler config·baked suite를, `npm.build.v1`은 fixed Vite config·entry·suite를 사용한다. `npm.test.v1`은 suite 뒤 candidate test corpus를 실행한다. command criterion은 selected generation subpath만 mount한 disposable Docker job에서 실행되며, job create 후 empty entrypoint/inspect invariant와 cleanup failure fail-closed를 적용한다. isolated actual Compose E2E는 artifact-only fast path와 candidate TypeScript-negative command baseline, test-only resource cleanup을 자동 확인한다.

추가 구현:

- schema/HTTP/SQL verifier 표준 interface와 typed result artifact 확장
- WORM evidence copy, generation retention/GC/quota, source descriptor traversal, timeout/exit fixture 확장
- registry 변경 RBAC, immutable signed verifier image/evidence provenance, VM backend와 Docker-socket supervisor hardening
- signed external job image·OCI digest/attestation·broad evaluator suite로 local `self_hosted_untrusted` profile을 독립 provenance로 승격

완료 기준:

- 각 수락 조건이 verifier 결과 하나 이상과 식별자로 연결된다.
- 모델 자기보고만으로 `in_review`에 갈 수 없다.
- `candidate_required` Issue가 provider 또는 sealed receipt 없이 current-stage evidence로 `in_review`에 갈 수 없다는 통합 테스트가 있다.
- verifier 실패·timeout·서로 모순되는 결과가 구분되고 WORM evidence copy로 재현된다.
- tsconfig 은폐, candidate Vite config 대체, profile 보호 verifier reference 변조는 command negative fixture에서 FAIL이다. workspace.file-only batch는 baseline 없이 artifact evidence만 만들며 command evidence로 승격되지 않는다. candidate test의 skip·약한 assertion은 여전히 기능 coverage 약화로 남으므로 external evaluator 범위에서 보완한다.

### TaskContract v1 — 부분 구현

- Runtime 결과 schema, criterion ID/verification 구조화, Issue 실행 계약 revision/digest·delivery mode와 Runtime 유효 도구·timeout 축소는 구현되어 있다.

추가 구현:

- portable input/output schema 분리
- artifact hash, media type, producer, provenance
- version negotiation과 backward compatibility
- contract scope의 OS 집행과 external action adapter 계약

완료 기준:

- OpenAI, Codex, HTTP Runtime이 동일 contract test suite를 통과한다.
- 계약 위반 결과는 어떤 업무 상태도 변경하지 않는다.

### 데이터 무결성 — 부분 구현

- PostgreSQL sequence 기반 Issue identifier
- Issue `status_version` 기반 CAS와 병렬 PATCH 충돌 거부
- `FOR UPDATE SKIP LOCKED` 후보 선택, Agent/Issue lease claim, lease 상실 결과의 `superseded` 보존
- append-only execution contract revision과 revision/digest를 포함한 heartbeat·verifier provenance
- API business mutation과 audit/activity event의 같은-transaction 기록; event insert 실패 시 business row rollback
- `018`의 tenant-qualified composite FK, company ID 없는 파생 관계의 tenant-reference trigger, tenant owner 변경 거부 trigger

추가 구현:

- dependency cycle 검출
- 완료/리뷰 상태에 새 dependency를 추가하는 정책
- Wiki revision history와 rollback
- 월 비용 period와 실제 사용량 reconciliation
- lease renewal, stale lease recovery, 다중 Worker crash recovery
- bootstrap LOGIN lifecycle의 운영자 실행 기록·secret manager 연동

완료 기준:

- 동시 Issue 생성·상태 갱신·checkout 경쟁 테스트가 통과한다.
- cycle과 stale update가 `409`로 거부된다.

### Legacy Task 통합 — 부분 구현

대시보드의 신규 업무 생성은 Issue로 통일했고 Legacy Task는 읽기 전용 기록으로만 표시한다. API/Worker의 Legacy Task 호환 경로와 기존 데이터는 아직 남아 있다.

완료 기준:

- 신규 대시보드 실행 경로는 Issue 하나로 통합된다. **구현됨**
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

### 게임 플레이 QA 게이트 — 부분 구현

프로젝트 파이프라인은 게임 프로젝트에서 전용 `게임 플레이 QA` Issue의 존재와 상태를 표시한다. 현재 파일·릴리스 verifier PASS는 조작감, 난이도, 재미를 자동 통과로 만들지 않으며 전용 QA Issue가 없으면 `missing`으로 남는다.

추가 구현:

- 실제 브라우저 입력·상태 관찰을 실행하는 격리된 playtest evaluator
- 플레이 시나리오, 난이도/재미 관찰, 재현 절차와 증거를 구조화한 QA report 계약
- QA evidence와 사람/Reviewer 최종 판단을 게임 Project 완료 gate에 결속

### 운영 dashboard — 부분 구현

현재 기본 현황, 직원, 업무, Wiki, 기억, 실행 내역 UI가 있다.

추가 구현:

- Goal/Issue dependency와 loop progress
- 비용·성공률·정체·승인 SLA
- run trace와 verifier artifact
- pause/resume, runner 원격 job·외부 action 취소 protocol 및 안전한 operator override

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

1. P0-4b.0/4b.1 candidate seal·strict target, P0-4b.2 consumer/evidence binding, `candidate_required` no-fallback gate와 v1 SHA 호환성의 unit·PostgreSQL/API integration·Compose E2E 검증을 유지
2. 코드 변경 Issue의 live producer를 열기 전에 bootstrap LOGIN lifecycle의 운영자 실행 기록·secret manager 연동을 마치고, P0-4c 운영 승인을 받아 non-root writer, credential/egress broker, revocation·cleanup E2E, 읽기 전용 candidate diff/review bundle의 수락 기준을 확정
3. 인증·권한과 secret/sandbox 통제
4. Issue Approval·외부 action accounting·scope의 OS 수준 집행
5. P0-4c 승인 후 실제 Codex candidate writer/provider 경계; source apply는 별도 승인형 단계로 유지
6. error fingerprint·stagnation·backoff·dead-letter를 포함한 루프 제어
7. verifier WORM evidence·generation retention/GC와 TaskContract v1
8. lease recovery·dependency·Wiki revision 무결성
9. telemetry와 benchmark suite
10. queue/HA와 backup/restore
11. versioned API와 승인형 외부 tool 확장

각 단계는 앞 단계의 제어와 측정 기반을 재사용한다. 새로운 자율 기능을 먼저 추가하고 나중에 guardrail을 붙이는 순서는 허용하지 않는다.
