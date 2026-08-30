# R2Studio 개선 실행 계획

## 목적과 운영 원칙

이 계획의 목적은 기능 수를 늘리는 것이 아니라, **계약을 가진 Issue가 실제 검증을 거쳐 Reviewer에게 인계되고 재현 가능하게 운영되는 최소 경로**를 완성하는 것이다.

- 각 단계는 독립적인 수락 조건, 실제 verifier, rollback 성격을 가진다.
- `npm test`의 integration skip은 통과로 취급하지 않는다.
- localhost 개발 경계를 벗어난 운영은 P0-3a의 검증이 끝나고 P0-3b의 physical/DB/network 경계가 구현·검증된 뒤에만 허용한다.
- 새 상태 전이·migration·runtime 변경은 단위 검증과 PostgreSQL/API 통합 검증을 함께 통과해야 한다.

## 2026-08-30 기준선

다음 기준선은 실제 명령으로 확인했다.

| 항목 | 결과 | 한계 |
|---|---|---|
| `npm run typecheck` | 통과 | TypeScript 정적 검증만 수행 |
| `npm test` | 97개 통과, integration 21개 skip | DB/API URL을 주입하지 않으면 실제 흐름을 검증하지 않음 |
| `docker compose up -d --build postgres api web` | PostgreSQL healthy, API health 200, Web 200 | Worker는 실제 Codex 실행을 막기 위해 검증 뒤 의도적으로 정지 |
| `npm run test:integration` | 21개 통과, skip 0 | 현재 개발 DB를 사용하므로 테스트 격리가 필요 |

## 확인된 약점과 처리 상태

| 우선순위 | 처리 상태 | 약점 | 영향 | 근거 |
|---|---|---|---|---|
| P0 | 해소 | migration runner가 `Pool`의 여러 연결에서 advisory lock·transaction을 수행 | API와 Worker 동시 기동 시 migration 직렬화·원자성이 깨질 수 있었음 | PostgreSQL의 과거 lock/transaction 경고와 `src/server/migrate.ts` |
| P0 | 해소 | Issue identifier가 `MAX + 1` 방식 | 동시 생성에서 unique violation과 작업 생성 실패가 가능했음 | 과거 PostgreSQL unique violation 로그와 `src/server/app.ts` |
| P0 | in_review | Runtime verification 문자열 수에 의존하던 완료 gate | criterion ID·고정 registry·Worker/Reviewer 별도 batch와 command verifier Docker job으로 자기보고·workspace lifecycle 우회를 차단했으나 WORM evidence copy와 모든 Runtime의 physical boundary는 아직 없다 | `src/worker/verifiers.ts`, `src/server/issue-verification.ts`, `src/worker/worker.ts` |
| P0 | in_review | 실행 계약의 API-level append-only snapshot·checkout gate와 runtime DB write 권한 분리는 구현됐지만 immutable evidence·scope OS 경계·user-to-DB identity·action accounting이 없다 | 신뢰되지 않은 workspace나 외부 action을 안전하게 허용할 수 없고, Reviewer PASS 뒤 workspace 변경을 자동 감지하지 못함 | `010_issue_execution_contract.sql`, `016_runtime_roles_rls.sql`, `src/server/issue-execution-contract.ts`, `src/worker/worker.ts` |
| P0 | in_review | API Bearer auth·company/role RBAC, logical workspace root allowlist, HTTP Runtime exact-origin policy, redaction, default-deny HTTPS CORS, bounded socket-peer rate limit, command verifier Docker job, Worker DB service identity·tenant RLS와 schema/auth owner global·public default-ACL guard는 구현됐지만 WORM/VM·OIDC·distributed edge limiter·user-to-DB identity가 없다 | 외부 노출 또는 적대적 Runtime은 여전히 supervisor TCB·지식·상태·비밀 경계를 우회할 수 있다 | `011_auth_identity.sql`, `016_runtime_roles_rls.sql`, `019_default_privilege_guard.sql`, `src/server/{auth,edge-security}.ts`, `src/worker/{workspace-policy,egress-policy}.ts`, `docs/SECURITY.md` |
| P1 | 해소 | `021`은 singleton binding 밖 company/identity owner token 생성을 거부하고, superuser-only token rotate/revoke와 bootstrap LOGIN lifecycle은 usable token handoff·종료 session 확인 뒤 `NOLOGIN` 폐기, 새 password enable을 제공한다 | live writer는 별도 provider credential·egress·source apply 승인 없이는 여전히 열 수 없다 | `021_bootstrap_access_binding.sql`, `src/server/bootstrap-login.ts`, `scripts/manage-bootstrap-login.ts` |
| P1 | 부분 해소 | Worker tick이 겹치고 유휴 PostgreSQL 오류가 process 종료로 승격될 수 있었음 | 단일 Worker가 DB 재시작 뒤 멈추거나 같은 Agent를 중복 heartbeat할 수 있었음 | `src/worker/scheduler.ts`, `src/server/db.ts`, 만료·대체 started run recovery PostgreSQL integration |
| P1 | 부분 해소 | 실패 원인이 free-form message만으로 남아 같은 구조 오류를 운영자가 집계하기 어려웠음 | 동일 장애의 수동 재개가 근거 없이 반복될 수 있었음 | `022_worker_failure_metadata.sql`, Worker failure classification unit·PostgreSQL integration |
| P1 | 부분 해소 | API 업무 mutation과 audit/activity event가 분리 transaction이었음 | event insert 실패 시 상태만 남아 감사·활동 기록이 끊길 수 있었음 | `src/server/app.ts`, 강제 trigger 실패 integration 회귀 |
| P1 | 해소 | Issue dependency가 cycle을 만들거나 review/완료 뒤 blocker를 추가할 수 있었음 | 완료 조건·blocker 판정이 순환하거나 이미 확정된 review 근거가 뒤늦게 바뀔 수 있었음 | `src/server/app.ts`, `src/server/issue-state.ts`, PostgreSQL/API integration 회귀 |
| P1 | 부분 해소 | Legacy Task와 Issue가 동시에 실행 모델로 남아 있음 | 대시보드 신규 생성은 Issue로 통일했지만 API/Worker 호환 경로와 기존 데이터는 남아 상태·감사·기억 provenance가 분리된다 | `web/src/app.tsx`, `src/worker/worker.ts`, `docs/ROADMAP.md` |
| P2 | telemetry, benchmark, 실제 비용 정산이 없음 | 모델·정책 변경의 품질·비용 회귀를 판정할 수 없음 | `docs/ROADMAP.md` |

## 단계별 실행 계획

### P0-0 — DB 변경과 동시성 기준선 복구

상태: `in_review`

범위:

1. migration lock, `BEGIN`/`COMMIT`, migration SQL, schema 기록을 하나의 `PoolClient`에서 수행한다.
2. Issue identifier를 PostgreSQL sequence 기반으로 생성한다.
3. 동시에 생성된 Issue가 unique violation 없이 모두 생성되는 회귀 테스트를 추가한다.

수락 조건과 verifier:

| 수락 조건 | 실제 verifier |
|---|---|
| advisory lock과 모든 migration transaction이 하나의 DB session에서 실행된다 | migration runner 단위 테스트와 새 DB migration 실행 |
| migration 실패 시 해당 migration의 schema와 기록이 함께 rollback된다 | 실패 SQL fixture 테스트 |
| 동시 Issue 생성 요청은 모두 `201`이며 identifier가 모두 고유하다 | PostgreSQL/API 통합 테스트에서 병렬 생성 |
| 기존 DB를 additive migration으로 업그레이드할 수 있다 | `docker compose up -d --build postgres api`, `/api/health`, `npm run test:integration` |

rollback:

- migration은 additive sequence 생성만 포함한다. 애플리케이션 rollback 시에도 sequence는 무해하게 남는다.
- 적용한 migration 파일은 수정하지 않는다. 운영 rollback은 코드 revert와 새 migration으로만 수행한다.

검증 checkpoint (2026-08-30):

- `npm run typecheck` 통과
- `npm test` 통과: migration runner 성공·실패 fixture를 포함해 10개 통과, DB/API integration 8개는 환경 미주입으로 skip
- `docker compose up -d --build api` 후 `/api/health` 200 및 `007_issue_identifier_sequence.sql` 적용 확인
- `npm run test:integration` 통과: 8개 통과, skip 0. 병렬 API Issue 20건의 identifier가 모두 고유함을 확인
- 동시 `npm run db:migrate` 2개가 모두 exit 0으로 종료
- 임시 PostgreSQL DB에서 001 bootstrap과 seed 뒤 002–007 upgrade를 실행해 `schema_migrations` 7개를 확인한 뒤 임시 DB를 삭제

### P0-1 — criterion-ID 기반 verifier와 완료 gate

상태: `in_review`

범위:

1. 문자열 배열 수락 조건을 안정적인 criterion ID를 가진 계약으로 확장한다.
2. criterion별 verifier 결과, exit code, duration, artifact hash, environment fingerprint를 저장한다.
3. 모든 criterion이 독립 verifier에서 PASS하지 않으면 Worker와 API 모두 `in_review`·`done` 전환을 거부한다.
4. completion evidence로 사용할 로컬 artifact는 runner stage에서 `realpath`와 SHA-256을 확인한다. HTTPS URL은 P0 완료 근거에서 제외한다.

구현한 범위:

- `009_issue_verifier_registry.sql`은 기존 문자열 배열을 `ac-001` legacy criterion으로 additive backfill한다. 새 API는 구조화 criterion과 `criteriaRevision`을 저장하고, legacy Issue는 자동 완료에서 fail-closed 한다.
- source-controlled registry는 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`의 고정 key/argv만 허용한다. criterion Runtime/API 입력은 command, argv, environment를 줄 수 없다. Project/Agent workspace는 logical `{ rootKey, relativePath }`로만 Worker를 통과하며, trusted runner가 configured root의 `realpath` containment를 거쳐 verifier cwd를 정한다.
- Worker는 checkpoint blocker가 비어 있는 완료 후보에 대해 전체 criterion batch를 실행해 outcome, exit code, duration, stdout/stderr hash, runner environment/contract/registry fingerprint, original logical workspace, runner generation/workspace fingerprint, artifact manifest SHA-256을 저장한다. 등록 verifier가 하나라도 있으면 fingerprint는 제외 규칙과 executable bit을 포함한 sanitized runner generation content hash이며, Worker는 batch response binding을 대조한다. `checkpoint.verification`은 audit 메모로만 남긴다.
- Runtime prompt는 criterion ID·설명과 verifier key/config를 받아 필요한 artifact 위치를 알 수 있다. Runtime은 config를 수정하거나 PASS를 선언할 수 없다.
- Builder의 `in_review` 전이는 통과한 verification run을 Issue review source로 pin한다. Reviewer Worker는 현재 workspace 설정을 다시 해석하지 않고 그 Builder run의 original logical workspace·generation·workspace fingerprint에서 현재 `criteriaRevision`·`statusVersion`·registry digest용 batch를 별도 heartbeat에서 재실행한다. API `approve`는 해당 source와 exact provenance가 같은 Reviewer PASS batch가 없으면 `409`이다.
- `workspace.file.v1`은 Worker가 artifact metadata·`lstat`/`realpath`·manifest SHA-256·source fingerprint를 만들지 않고 runner의 read-only sanitized stage에서 안전한 상대 경로, 일반 파일, 10 MiB 상한, streaming SHA-256을 적용하며 symlink와 HTTPS를 완료 근거로 거부한다.

남은 범위:

- command/file verifier는 strict `verificationTarget`으로 resolved stage 또는 full sealed candidate workspace만 읽는다. `current_stage`만 raw source/current pointer freshness를 확인하고 stage pin/candidate에는 current fallback이 없다. candidate는 manifest·binding·parent/scope/change/fingerprint를 재검사한다. command verifier만 `candidates/<executionId>/workspace` 하나를 `/input:ro` Docker job에 전달하고, `workspace.file.v1`은 같은 resolved candidate path를 trusted runner가 직접 검증한다. Worker는 생성자에 직접 주입된 trusted receipt provider가 준 full pin만 candidate evidence로 소비하고 Issue·Builder heartbeat·계약 binding, logical workspace, normalized scope hash를 재검증한다. Runtime/checkpoint/일반 API는 candidate pin을 전달하지 않는다. DB/review source는 exact target, candidate full provenance, batch 시작에 한 번 고정한 local Docker verifier image ID를 보존하며 Reviewer는 target/image equality를 재실행한다. startup은 stage volume+candidate volume+stable deployment supervisor ID 기반 v3 scope orphan만 sweep하며 v2 또는 scope-version 없는 legacy container를 자동 회수하지 않는다. live candidate producer/provider wiring, VM backend, per-agent volume, signed immutable control-plane image/evidence, registry 변경 RBAC, credential/egress broker, descriptor-based no-follow traversal, generation retention/GC/quota는 남아 있다.
- 이 checkpoint의 마지막 source-configured 설명은 P0-3b.1d 이전 상태다. 현재 `npm.typecheck.v1`과 `npm.build.v1`은 candidate tsconfig/Vite config를 사용하지 않고 fixed profile/suite를 실행한다. candidate test assertion 강도와 self-hosted job image provenance는 여전히 독립 보증 범위 밖이다.
- timeout/spawn-error fixture, source descriptor traversal, WORM evidence/retention regression은 P1에서 확장한다.

검증 checkpoint (2026-08-30):

- `npm run typecheck` 통과.
- `npm test` 통과: 14개 통과, API/DB integration 9개는 환경 미주입으로 skip. verifier unit test는 Runtime 자기보고 분리, legacy fail-closed, local file SHA-256, 누락 파일, symlink와 Runtime/verifier 기본 workspace 일치를 확인한다.
- `docker compose up -d --build postgres api`가 `009_issue_verifier_registry.sql`을 적용하고 `/api/health` 200을 반환했다.
- `npm run test:integration` 통과: 9개 통과, skip 0. structured/legacy/mixed criteria API, revision upgrade, Worker PASS/FAIL batch, Builder/Reviewer workspace 일치, review-cycle freshness, Reviewer batch 없는 `done` 거부, verifier activity를 확인했다.

수락 조건과 verifier:

| 수락 조건 | 실제 verifier |
|---|---|
| 모델이 verification 문장만 제출해도 review에 들어가지 못한다 | 고정 Runtime이 shell 문자열을 checkpoint에 넣어도 missing criterion에서 `blocked`인지 통합 테스트 |
| 모든 criterion의 PASS 결과가 있을 때만 `in_review`가 된다 | Worker PASS/FAIL batch 통합 테스트 |
| symlink 또는 workspace 밖 artifact가 거부된다 | filesystem verifier 단위 테스트 |
| Builder source run의 logical workspace·generation·fingerprint와 일치하는 현재 Reviewer PASS가 있어야 `done`이 된다 | API/Worker 통합 테스트 |
| verifier 결과와 review 결정이 Issue activity에서 추적된다 | activity API e2e assertion |

### P0-2 — 실행 계약·Reviewer 상태 전이·낙관적 동시성

상태: `in_review`

범위:

1. 신규 Issue에 scope, allowed tools, risk class, budget, stop conditions, rollback, escalation owner를 추가한다.
2. 일반 상태 PATCH에서 `in_review`, `done`, `needs_approval` 전환을 제거하고 Worker/Reviewer 전용 흐름으로 분리한다.
3. 모든 Issue 상태 변경에 `expectedStatusVersion`을 요구해 stale update를 `409`로 거부한다.

구현한 범위:

- `src/server/issue-state.ts`에 운영자·Worker·Reviewer의 허용 전이표와 `status_version` CAS를 중앙화했다.
- 일반 상태 PATCH는 `todo | in_progress | blocked | failed | paused | cancelled`을 받고 `expectedStatusVersion`을 필수로 요구한다. `paused`와 `cancelled`는 operator만 실행 중 Issue lease·review source를 무효화해 늦은 결과를 격리하고 signal-aware Runtime에 abort signal을 보낸다. paused는 `todo`로만 재개한다. runner 원격 job과 외부 action abort는 별도 protocol이 필요하다. `in_review`, `done`, `needs_approval` 직접 요청은 `400`이다.
- Worker도 중앙 전이 모듈을 사용하며, 완료 후보는 evidence gate 뒤 `in_review`로만 전환한다. Issue Approval 모델이 없으므로 `needs_approval` 요청은 `blocked`로 바꾼다.
- 인증된 `owner` 또는 `reviewer`의 comment와 version을 받는 review endpoint가 `in_review → done | blocked`를 comment/activity와 human actor principal 기록을 포함한 한 transaction으로 처리한다.
- `010_issue_execution_contract.sql`은 Issue별 실행 계약을 revision과 canonical SHA-256 digest로 별도 snapshot한다. 애플리케이션 API는 새 revision만 추가하며, 새 `POST /api/issues`는 계약 누락·형식 오류를 `400`으로 거부하고 기존 Issue처럼 계약 revision이 없는 행은 실행 시 fail-closed 한다.
- 계약에는 상대 include/exclude scope, 허용 도구 집합, 위험도, 반복·Runtime·비용·실패·외부 action 한도, 중단 조건, rollback 계획, escalation owner가 필수다. 경로 escape·중복 값·서로 모순되는 예산은 입력 단계에서 거부한다.
- 계약 변경은 `todo | blocked | failed`에서만 `PUT /api/issues/:id/execution-contract`로 새 revision을 append하고 `expectedStatusVersion` CAS를 요구한다. checkout lease가 살아 있으면 criteria·계약 변경을 거부한다. 활동 조회는 현재 계약과 revision 이력을 함께 반환한다.
- Worker와 Reviewer는 `FOR UPDATE SKIP LOCKED`로 Issue를 claim하고 Issue lease·agent lock·heartbeat·예산 예약·`todo → in_progress` 전이를 하나의 transaction에서 기록한다. 결과 저장도 lease ID, status version, 계약 revision/digest를 다시 비교한다. 잃은 lease의 heartbeat는 `superseded`로 보존하며 stale evidence는 상태를 바꾸지 못한다.
- checkout 전 preflight는 계약 digest, 직원 허용 도구, 위험도, web/외부 action 예산, 월간/Issue 예산을 검사한다. 실패하면 Runtime 호출·heartbeat 생성·비용 예약 없이 Issue를 `blocked`하고 checkpoint/activity/audit만 남긴다. `web`은 네트워크 접근을 열 수 있어 외부 action 예산이 0이어도 차단하며, 양수 external action 예산도 accounting 부재로 차단한다. Runtime에는 계약 도구의 교집합과 더 작은 Runtime 한도만 전달한다.
- 같은 Issue·계약 revision의 Reviewer가 아닌 Worker run을 기준으로 반복·실패·예약 비용을 집계한다. completion 요청이 verifier evidence에서 실패하면 heartbeat도 `failed`로 기록해 `maxFailures`에 반영한다.
- Reviewer batch와 완료 freshness 판정은 계약 revision/digest와 Builder source run의 original logical workspace·generation·workspace fingerprint를 포함한다. 계약 revision이 바뀌면 과거 Reviewer PASS는 `done` 근거로 재사용되지 않으며, 승인 시 현재 contract snapshot을 다시 해시해 저장 digest 불일치를 fail-closed 한다.

남은 범위:

- `scope`는 prompt/checkpoint 정책일 뿐 filesystem syscall sandbox가 아니다. Worker source mount는 제거됐고 trusted runner의 sanitized append-only generation/read-only root와 Builder→Reviewer provenance pin, command criterion의 image-owned Docker job을 사용한다. 그러나 `workspace.file.v1`·Codex·일반 Runtime 격리, WORM evidence copy, per-agent volume, credential/egress broker, Docker-socket supervisor hardening과 VM backend가 필요하다. production Worker는 Codex child를 만들지 않지만, 이것만으로 configured runner가 hostile Runtime을 격리한다는 뜻은 아니다.
- allowlisted HTTP Runtime DTO는 canonical workspace path와 Codex home을 보내지 않고 logical workspace·축소된 Agent 정책만 전송한다. task/Wiki/Skill 본문은 여전히 업무 실행에 필요해 전송되므로 content minimization과 egress policy가 남아 있다.
- Reviewer caller 인증·RBAC, runtime DB write 권한 분리와 Worker service identity는 적용됐다. schema owner/admin write까지 막는 immutable trigger, user-to-DB identity, 외부 action 승인과 action accounting은 아직 없다. 따라서 `high` 위험도, `web` 도구, 외부 action 한도가 0보다 큰 계약은 현재 안전하게 실행하지 않고 `blocked`한다.
- 등록 verifier Builder batch는 persistent stager 확인으로 포함된 raw source/current generation의 batch 전후 변경과 stale pointer를 PASS로 승격하지 않는다. Reviewer는 의도적으로 Builder historical generation을 재현하므로 Reviewer PASS 뒤 승인 전의 새 source 변경은 자동 재검증하지 않는다. excluded file 변경, host-level generation tampering, WORM evidence와 retention/GC는 아직 없다.
- 반복 오류 fingerprint, backoff, stagnation 판정, 실제 비용 정산, scope 기반 diff/file 변경 검증은 P1 이후에 추가한다.

수락 조건과 verifier:

| 수락 조건 | 상태 | 실제 verifier |
|---|---|---|
| 계약이 불완전하거나 정책과 맞지 않는 Issue는 Runtime 호출·heartbeat·비용 예약 없이 checkout에서 차단된다 | 구현됨 | 계약 누락/도구 불일치 integration 테스트와 preflight 기록 assertion |
| 일반 상태 변경으로 완료를 우회할 수 없다 | 구현됨 | API 통합 테스트 |
| stale PATCH가 현재 상태를 덮어쓰지 못한다 | 구현됨 | 병렬 PATCH 통합 테스트 |
| Reviewer 승인·반려가 comment/activity와 함께 한 번만 기록된다 | 구현됨 | API/DB 통합 테스트 |
| 계약 revision 변경 뒤 과거 Reviewer PASS가 완료 근거로 재사용되지 않는다 | 구현됨 | revision upgrade 후 `approve` 거부 integration 테스트 |
| 만료된 lease의 Runtime 오류가 최신 Issue 상태를 덮지 않고 run이 `superseded`가 된다 | 구현됨 | lease 만료 Runtime 오류 integration 테스트 |
| `web` 권한·외부 action 예산 계약이 Runtime 전에 차단된다 | 구현됨 | `web + maxExternalActions: 0`, 양수 예산 integration 테스트 |
| contract snapshot 내용이 digest 없이 직접 바뀌면 완료 승인이 거부된다 | 구현됨 | Reviewer PASS 뒤 DB 변조 approval `409` integration 테스트 |

검증 checkpoint (2026-08-30):

- `npm run typecheck` 통과
- `npm test` 통과: 14개 통과, API/DB integration 11개는 환경 미주입으로 skip
- `docker compose up -d --build postgres api` 후 `010_issue_execution_contract.sql` 적용 및 `/api/health` 200
- `npm run test:integration` 통과: 11개 통과, skip 0. 일반 완료 우회 거부, 상태 version 누락/오래됨 거부, 병렬 PATCH 하나만 성공, Reviewer 승인·반려 audit, 계약 누락·도구 불일치·web/외부 action preflight 차단, Runtime tool/time clamp, verifier 실패 예산, lease 만료 결과 superseded, 계약 revision 및 digest 변조 뒤 Reviewer approval 거부를 확인

### P0-3a — API 인증, logical workspace, HTTP egress, redaction

상태: `in_review`

범위:

1. API Bearer token, active principal/membership, 회사 선택과 role 기반 application-level authorization을 구현한다.
2. Project/Agent의 raw filesystem path를 logical `{ rootKey, relativePath }`로 전환하고 configured root의 `realpath` containment를 강제한다.
3. HTTP Runtime endpoint를 exact HTTPS origin allowlist로 제한하고 redirect를 fail-closed 한다.
4. API request/response·Worker checkpoint/runtime error·verifier excerpt의 best-effort secret redaction과 기본 보안 response header를 적용한다.

구현한 범위:

- `011_auth_identity.sql`은 `auth_principals`, `company_memberships`, SHA-256 token hash를 저장하는 `api_access_tokens`와 human actor audit/activity/comment 연결을 추가한다. `/api/health` 외 API는 Bearer token을 요구하며, 다중 active membership은 `X-R2-Company-Id` 선택이 필요하다.
- `owner`, `operator`, `reviewer`, `approver`, `viewer` 역할을 API route에 적용하고 `GET /api/session`으로 확정 role을 반환한다. 대시보드는 이 role에 맞는 조회·조작만 호출한다. resource query는 선택된 회사 ID로 application level filter를 적용한다. `R2STUDIO_BOOTSTRAP_TOKEN`은 없는 local owner identity만 만들며 disabled/revoked identity를 재기동으로 복구하지 않는다. 활성 identity의 token 교체만 같은 label의 이전 active token을 revoke한다.
- `012_workspace_references.sql`과 workspace policy는 key→absolute root JSON map만 받고, absolute path·`..`·역슬래시·비directory·symlink escape를 거부한다. 새 Agent 기본 workspace만 containment 검사 뒤 만들 수 있으며 legacy raw `workspace_path`만 남은 Runtime은 실행하지 않는다. owner는 Agent policy API/대시보드에서 이를 explicit logical reference 또는 Agent 기본 workspace로 전환할 수 있고, Project도 logical workspace를 입력할 수 있다.
- HTTP Runtime은 `R2STUDIO_HTTP_RUNTIME_ORIGINS`의 path/query/fragment/default-port/trailing-slash 없는 canonical exact HTTPS origin만 허용한다. empty allowlist, userinfo, fragment, IP literal, loopback host, redirect는 차단한다.
- redaction은 환경 유래 secret, Bearer token, URI userinfo, 민감 key/query(접두사·percent-encoding 변형 포함)를 대상으로 한다. Runtime checkpoint artifact는 workspace 상대 경로 또는 credential/query/fragment 없는 HTTPS URL만 허용한다. 이는 로그/응답의 best-effort 처리이며 artifact 내용, 백업, 임의 인코딩, 이미 전송된 외부 요청을 완전히 보호하지 않는다.
- Codex CLI는 sanitized slug의 OS temp run directory에 schema/result를 만들고 성공·실패 모두 정리한다. POSIX timeout은 dedicated process group에 `SIGTERM` 뒤 `SIGKILL`을 보내며 close event가 오지 않아도 bounded error로 반환한다. 개발 Compose published port는 loopback으로만 bind한다.

수락 조건과 verifier:

| 수락 조건 | 실제 verifier |
|---|---|
| 인증 없는 API mutation과 잘못된 Bearer token이 `401`로 거부된다 | auth unit/API integration 권한 matrix |
| 다른 company의 특정 resource는 존재 여부를 드러내지 않고 `404`, 부족한 role의 mutation은 `403`, 다중 membership 선택 누락은 `400`이다 | tenant/role matrix integration 테스트 |
| raw absolute/traversal/backslash reference, 비directory, symlink escape가 실행 workspace가 되지 않는다 | `test/workspace-policy.test.ts`와 Worker checkout integration 테스트 |
| HTTP Runtime이 non-HTTPS, userinfo, fragment, IP literal, loopback, allowlist 밖 origin, redirect를 허용하지 않는다 | `test/egress-policy.test.ts` |
| fixture secret이 API JSON, Worker 저장 payload, verifier excerpt에 그대로 남지 않는다 | `test/redaction.test.ts`와 API/Worker 회귀 테스트 |
| legacy direct Codex adapter의 result/schema 임시 파일이 성공·실패·timeout 뒤 남지 않고, TERM을 무시하는 process group이 제한 시간 안에 종료된다 | `test/codex-runtime.test.ts` (production Worker 경로는 아님) |
| viewer/operator/approver가 허용되지 않은 owner endpoint 때문에 대시보드 전체 로딩에 실패하지 않는다 | `/api/session` 및 역할 matrix 통합 테스트, Web type/build gate |
| legacy Agent를 logical workspace로 전환한 뒤 정상 Issue가 실제 Worker checkout까지 도달한다 | Agent policy/profile API와 deterministic Worker PostgreSQL integration 테스트 |

검토 범위와 한계:

- API endpoint role 검사는 application-level이고, 별도로 API/Worker runtime DB role·tenant RLS·Worker service identity가 row boundary를 적용한다. `018`의 tenant-qualified composite FK와 company ID가 없는 파생 관계 trigger도 reference 무결성을 강제한다. `020`은 migration 이름·SHA-256을 DB 기록과 artifact manifest로 대조한다. user-to-DB identity, 다중 회사 Worker와 `FORCE RLS` maintenance path는 아직 없다.
- logical workspace와 exact HTTP URL 검사는 OS syscall containment, per-agent mount, DNS-aware egress firewall, immutable evidence를 제공하지 않는다. shared writable mount에서는 `realpath` 검사 뒤 symlink가 교체되는 TOCTOU race도 남는다.
- Web 대시보드는 Project logical workspace 입력, Agent 기본/explicit workspace 전환, 실행 가능 profile 조회를 제공한다. Bearer token과 선택 회사 ID를 sessionStorage에 보관하는 점은 OIDC나 운영 token lifecycle을 대체하지 않는다.

검증 checkpoint (2026-08-30):

- `npm run typecheck` 통과.
- `npm test` 통과: 53개 통과, API/DB integration 19개는 환경 미주입으로 skip. Codex 성공·실패·timeout/close-stall temporary directory 정리, slug traversal, bootstrap fail-closed, malformed company header, redaction query 변형, artifact reference, Worker scheduler 단일 실행, Runner payload raw path 차단·verifier outcome/exit code 불변식을 포함한다.
- `npm run build`, `docker compose config --quiet` 통과.
- `docker compose up -d --build postgres api web` 후 `/api/health`와 Web root가 `200`을 반환하고 migration `011_auth_identity.sql`, `012_workspace_references.sql`까지 12개가 적용됨을 확인했다.
- `DATABASE_URL=postgresql://r2studio:r2studio@127.0.0.1:5432/r2studio R2STUDIO_API_URL=http://127.0.0.1:3001 npm run test:integration` 통과: 19개 통과, skip 0. 인증/role/session, company non-enumeration, actor principal, redaction, legacy Agent의 logical workspace 복구 후 Worker checkout, Issue/Worker/Reviewer 흐름과 runner 부재 Builder·Reviewer·Legacy Task preflight를 확인했다.
- `docker compose build worker` 및 무마운트 image 검사 통과: Codex executable과 build-context의 `runtime/agents`·`runtime/projects` 내용이 없고, Worker Compose에는 Agent/Project source mount가 없다. raw source는 `runner-stage`만 읽는다.
- OS temp root의 stale `r2studio-*` 59개를 현재 실행 process가 없음을 확인한 뒤 정리했고, 회귀 테스트 종료 뒤 동일 prefix 디렉터리가 남지 않음을 확인했다.
- 대시보드 신규 업무 경로는 `IssueModal` 하나로 통일했다. `업무 추가`는 `POST /issues`만 사용하고, 활성 지표도 Issue 기준이다. Legacy Task는 읽기 전용으로만 표시한다. 수락 기준 입력은 명령 verifier 3열 또는 파일 verifier 4열의 정확한 형식, 고유 criterion ID, 등록 registry key, 안전한 artifact 상대 경로를 API 호출 전에 검증한다. `todo | blocked | failed`에서는 owner/operator가 수락 기준과 실행 계약을 별도 `PUT`으로 새 revision으로 추가할 수 있으며, UI는 변경 사유·다음 검증 방법과 현재 `statusVersion` CAS를 함께 보낸 뒤 목록을 새로 읽는다. `blocked | failed → todo` 재개는 owner/operator, `in_review → done | blocked` review action은 owner/reviewer만 노출한다. parser 단위·정적 UI 회귀와 Web type/build gate로 `TaskModal`·`POST /tasks` 재유입 및 손실성 criterion 입력이 없음을 확인한다.
- 이 UI checkpoint는 `npm run typecheck`, `npm test`(58개 통과, DB/API integration 19개는 환경 미주입 시 의도적으로 skip), `npm run build`, `docker compose config --quiet`, 실제 PostgreSQL/API `npm run test:integration`(19개 통과, skip 0)으로 검증했다. 합성 local API 브라우저 검증에서 잘못된 legacy criterion을 전송 전에 차단하고, criteria `PUT`의 `statusVersion 7 → 8`, contract `PUT`의 revision `3 → 4` 및 최신 목록 갱신을 확인했다.

### P0-3b — physical runner·DB·edge 보안 경계

상태: `in_progress` (`P0-3b.1a`~`1e`, `P0-3b.2`, runtime RLS, `016`~`019` upgrade hardening, existing-volume topology/direct ACL/default-ACL/security-definer/reference fail-closed slice 구현; WORM/VM·user-to-DB identity·다중 회사 Worker·`FORCE RLS` maintenance path·edge 경계 미구현)

범위:

1. **P0-3b.0 — fail-closed execution boundary (구현):** `RunnerClient`가 endpoint/token 부재 시 Codex·command·workspace file verifier를 checkout 전에 차단한다. Worker image에서 Codex와 build-context의 `runtime/agents`/`runtime/projects`를 제거했고, runner payload에는 logical workspace와 축소된 Agent 정책·redacted prompt만 보낸다.
2. **P0-3b.0.5 — local command/file verifier runner (구현, command 실행부는 후속 slice로 대체):** 기본 비활성 `runner` Compose profile이 authenticated `/v1/health`와 fixed verifier registry를 제공하고, network 없는 persistent `runner-stage`만 raw source를 읽는다. runner는 read-only Unix control socket으로 Builder batch 전후 raw source/current generation fingerprint가 같은지 stager에 확인한다. 이 checkpoint의 same-container command child는 P0-3b.1b-b.1 Docker command job으로 대체됐고, `workspace.file.v1`만 trusted runner의 read-only 직접 검증으로 남는다.
3. **P0-3b.1a — Runner-owned verification batch와 Worker source mount 제거 (구현):** Worker는 `verification_batch` capability 하나를 preflight하고 UUID request ID·criterion contract digest·logical workspace·source-controlled criterion ID/key/definition digest/file artifact path만 보낸다. Worker는 Agent/Project mount·physical workspace resolver·source fingerprint·artifact capture를 갖지 않는다. runner가 generation·stage fingerprint·환경 fingerprint·manifest hash를 반환하고, Worker는 request ID, registry/contract digest, criterion set, artifact binding, manifest SHA-256을 다시 검증한다. Worker Compose의 source mounts와 roots 환경을 제거했으며 raw source는 `runner-stage`만 read한다.
4. **P0-3b.1b-a — atomic generation publish와 Builder/Reviewer provenance pin (구현):** stager는 sanitized tree를 `.publishing/<uuid>`에 완성하고 source/stage fingerprint를 before/after 비교한 뒤 `generations/<uuid>`로 publish하며 `current.v1.json`을 atomic rename으로 바꾼다. 이전 generation은 자동 삭제하지 않는다. Builder는 current generation의 raw-source/current-pointer freshness를 전후 확인하고, `in_review` 전이와 같은 transaction에서 통과한 Builder run을 Issue에 pin한다. Reviewer는 자신의 현재 workspace가 아니라 Builder run의 original logical workspace·generation ID/content SHA-256/stage format·workspace fingerprint를 request pin으로 재현한다. legacy/무효 pin은 `review_generation_pin_missing`으로 fail-closed한다. 이는 runner 관점 append-only provenance이지 host tamper-proof/WORM evidence나 job sandbox가 아니다.
5. **P0-3b.1b-b.1 — Docker command-job supervisor baseline (구현):** Worker와 분리된 root Docker-socket runner supervisor가 command criterion마다 one-shot job을 만든다. payload는 inherited image `ENTRYPOINT`를 비우고 image-owned watchdog·harness만 실행한다. job은 UID 10002, `network=none`, read-only root filesystem, `CapDrop=ALL`, `no-new-privileges`, resource limit, resolved stage 또는 candidate volume subpath 하나의 `/input:ro`, credential 없는 explicit environment만 가진다. runner는 batch 시작에 mutable tag를 local Docker image ID로 한 번 해석해 baseline과 모든 criterion container에 고정하고 그 digest를 response/DB evidence에 보존한다. create 후 inspect invariant가 만족될 때만 start하고 timeout/신호/오류 뒤 force-remove하며 cleanup 오류는 PASS가 아니다. runner 종료는 finalizer를 await하고 startup은 stage volume+candidate volume+stable deployment supervisor ID 기반 v3 scope의 orphan만 sweep하며 watchdog은 supervisor crash 뒤 fixed timeout+5초 TERM·5초 KILL을 수행한다. Worker와 job에는 Docker 권한을 주지 않는다.
6. **P0-3b.1c — bounded generation snapshot (구현):** stager는 directory를 전체 배열로 읽지 않고 entry를 하나씩 소비한다. 기본값은 Agent/Project source 합산 관찰 entry 50,000개(제외 경로 이름 포함), sanitized regular file 512 MiB, canonicalization·source/stage fingerprint·streaming copy·manifest/pointer publish를 포함한 30초다. 상한·deadline·취소·copy 중 file size 불일치가 나면 `.publishing/<uuid>`를 제거하고 기존 `current.v1.json`을 그대로 둔다. Worker startup ready wait 기본값은 stage upper bound와 runner 기동 여유를 위해 60초다.
7. **P0-3b.1d — self-hosted control-plane verifier profile (구현):** 모든 batch는 `npm.typecheck.v1` baseline을 먼저 실행한다. `r2studio.project.v1`은 candidate `tsconfig`/Vite config 없이 fixed compiler/build config·baked reference suite를 사용하며, profile 네 필드와 실제 baseline receipt를 batch 및 `issue_verification_runs.environment_fingerprint`에 저장한다. Builder/Reviewer profile equality와 receipt의 generation/workspace binding을 application gate에서 fail-closed로 확인한다. `npm.test.v1`은 fixed harness에서 suite 뒤 candidate test corpus를 실행한다.
8. **P0-3b.1e — isolated actual runner Compose E2E (구현):** `npm run test:e2e:runner`은 고유 Compose project·stage/candidate volume·job image·supervisor ID와 임시 candidate source를 만들고 runner/runner-stage/runner-job OCI revision label, actual `npm.test.v1` batch/receipt, batch-stable runner/anchor/sandbox local image ID binding, running sandbox inspect, artifact-only baseline FAIL, P0-4b.1 candidate target exact subpath mount, own v3 scope orphan 회수, foreign supervisor-scope와 scope-version 없는 legacy orphan 보존, test-only container·volume·image cleanup을 자동 판정한다. GitHub Actions는 이 gate와 role bootstrap→fresh initialize→migrate→RLS integration을 실행하며 Docker daemon 부재는 skip이 아니라 실패다.
9. **P0-4a / P0-4b.0 — runner-owned candidate workspace와 producer binding (in_review):** runner만 writable로 mount한 candidate volume에 pinned input generation을 복사한다. image-owned writer 결과는 scope·민감 경로·symlink·special entry·entry/byte·10 MiB changed-file 상한을 전체 재순회로 검증하고, `candidate.v2.json`에 parent generation·workspace·scope digest·candidate fingerprint·change manifest hash와 Issue·heartbeat run·실행 계약 revision/digest binding을 content digest와 함께 seal한다. exact pin은 manifest SHA-256을 대조하며 v1 manifest는 재발행 전까지 fail-closed한다. 실패 시 publishing/published tree를 제거하며 source/stage/current pointer는 변경하지 않는다. 이 binding은 아직 caller metadata이고 runner health는 candidate root 가용성만 확인하며 `codex` capability를 광고하지 않는다.
10. **P0-4b.1 — tagged candidate verifier (구현):** `verification_batch`가 `current_stage`, historical `stage_pin`, full sealed `candidate` pin을 strict union으로 구분하고 response에 `resolvedVerificationTarget`을 반환한다. candidate verifier는 candidate ID/content/fingerprint·producer binding·parent source pin·scope/change digest의 exact match가 없으면 job을 시작하지 않고, current source 또는 stage pin으로 downgrade하지 않는다. command verifier는 candidate volume의 `candidates/<executionId>/workspace` 하나만 read-only Docker input으로 받고 `workspace.file.v1`은 같은 resolved path를 trusted runner에서 직접 검증하며 freshness는 `current_stage`에만 적용한다.
11. **P0-4b.2 — Worker/Reviewer provenance binding (구현: consumer/evidence slice):** Worker 생성자에 직접 주입된 trusted receipt provider만 Builder candidate receipt를 줄 수 있다. Worker는 full pin을 strict parse하고 Issue·Builder heartbeat·실행 계약 binding, logical workspace, normalized contract scope hash를 다시 확인한다. Runner 응답의 exact target과 batch-stable local verifier image ID를 `issue_verification_runs`/review source에 저장하며 candidate provenance는 parent generation·scope/change·contract까지 포함한 full pin이다. Reviewer는 exact target·image ID를 재요청하고 legacy/partial provenance, foreign replay, tamper, source downgrade, image mismatch, timeout은 `in_review`·approve를 fail-closed 한다. `candidate_required`는 provider 부재를 checkout 전 `candidate_receipt_provider_unavailable`으로, provider가 준 receipt가 `null`인 completion을 `candidate_receipt_missing`으로 차단하며 어느 경우에도 current-stage로 fallback하지 않는다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 실행한다. 이 slice는 Runtime/checkpoint/일반 API field, public candidate receipt/writer endpoint, source apply, `codex` capability를 만들지 않는다.
12. **P0-4c — provider execution boundary (needs_approval):** live candidate producer/provider wiring, non-root per-run execution job, broker-issued short-lived credential, provider-only egress, reviewed image digest/attestation, revoke/timeout/orphan cleanup E2E와 민감정보 처리 정책에 대한 운영자 승인이 필요하다. 이 전에는 실제 Codex/provider 호출을 허용하지 않는다.
13. **P0-3b.1b-b.2 — WORM/VM/evidence hardening (미구현):** VM backend 또는 동등 host hardening, immutable signed external runner/job image와 image provenance evidence, WORM evidence·retention/GC/quota, per-agent volume, credential/egress broker, source descriptor traversal과 independent external adversarial validation을 구현한다.
14. **P0-3b.2 — DB role compatibility migration (구현):** no-login schema/auth owner, one-shot migrator/bootstrap, 최소 권한 API/Worker role, Security Definer auth function, runtime role startup assertion을 추가했다. `016`~`020`은 ACL·tenant reference·checksum drift를 fail-closed하며, `021`은 private unbound helper의 runtime EXECUTE를 회수하고 singleton binding wrapper만 bootstrap role에 제공한다. existing custom tenant binding은 자동 추정하지 않고 superuser maintenance CLI로만 갱신한다. superuser lifecycle은 usable access token과 종료된 bootstrap session을 확인해 bootstrap LOGIN을 `NOLOGIN`으로 폐기하며, 재사용에는 새 password가 필요하다. live writer 승격은 여전히 P0-4c 승인 후속이다.
15. **P0-3b.3 — runtime RLS와 tenant reference integrity (부분 구현):** preflight를 통과한 topology에서 최소 runtime grant와 tenant/derived table RLS, API/Worker foreign direct/indirect write deny, auth table direct deny, role/ownership assertion을 실제 two-tenant PostgreSQL integration으로 검증한다. `018`은 기존 cross-tenant reference preflight가 0건일 때 company-qualified composite FK와 company ID 없는 파생 관계의 schema-owner trigger, tenant owner 변경 거부 trigger를 설치한다. legacy volume의 불명 direct grant/membership/function/reference는 자동 회수·수정하지 않고 preflight가 중단한다. append-only schema-owner write 불변성, user-to-DB identity, 다중 회사 Worker와 `FORCE RLS` maintenance path는 후속이다. migration은 API/Worker 기동과 분리된 one-shot service에서만 실행한다.
16. OIDC 또는 관리형 identity provider, MFA, token 발급·만료·회전 lifecycle, trusted-proxy/distributed rate limit, abuse/CSRF, TLS/secret manager, 운영 observability, DNS-aware egress proxy/firewall을 위 경계 위에 추가한다.

다음 P0 실행 순서와 이관 조건:

1. **P0-4b.0 producer binding → P0-4b.1 strict target → P0-4b.2 evidence consumer:** candidate primitive의 source/stage/pointer 보존, path/symlink/size/tamper 거부, v2 manifest·exact pin 검증과 Compose volume cleanup을 확인했다. P0-4b.2는 trusted internal receipt만 Worker/Reviewer DB pin으로 소비한다. caller-provided Runtime/API/checkpoint 값과 candidate batch PASS 자체는 자동 완료 근거가 아니다. 다음 실행 권한 확장은 P0-4c의 승인된 live producer/provider boundary다.
2. **external verifier provenance:** local profile은 candidate config 우회를 줄였지만 `self_hosted_untrusted`다. signed external `image@sha256`, OCI image ID evidence·attestation, broad evaluator suite와 adversarial validation으로 job image와 profile provenance를 독립화한다.
3. **DB role/RLS 후속:** runtime role 분리·tenant RLS·tenant child composite FK/derived trigger와 global·public default-ACL guard, migration SHA-256 manifest 대조, singleton bootstrap binding과 LOGIN one-shot lifecycle은 구현됐다. 다음은 append-only schema-owner write 불변성, user-to-DB identity, multi-company Worker와 `FORCE RLS` maintenance path다.
4. **P0-4c live writer approval gate:** live provider activation은 [P0-4c 승인 게이트](P0_4C_APPROVAL_GATE.md)의 provider·egress·secret·non-root image·candidate-only scope 결정을 모두 받아야 한다. 현재는 capability와 credential을 열지 않는다.
4. **external WORM seal:** hash·DB trigger·volume 권한만으로 WORM이라고 부르지 않는다. Object Lock 등 별도 immutable store, retention 기간, KMS/credential 분리와 read-only receipt verifier는 운영자 선택이 필요한 `needs_approval` 설계 조건이다.
5. **VM/egress expansion:** hostile Runtime, Codex, `web`/외부 action을 열기 전 VM 또는 동등 host hardening, per-agent volume, credential/egress broker와 controlled adversarial evaluator가 필요하다.

수락 조건과 verifier:

| 수락 조건 | 실제 verifier |
|---|---|
| runner endpoint 없이 Worker가 Codex/등록 verifier를 직접 실행하지 못한다 | `RunnerClient` fail-closed unit/API checkout regression |
| dead runner, registry version skew 또는 필요한 capability 없는 runner가 run·lease·비용 예약 전에 차단된다 | authenticated health/capability/registry client regression과 Worker checkout integration |
| local runner가 batch request의 command/raw path/unsafe artifact path/digest/stale-stage/lockfile mismatch에서 child를 시작하거나 artifact를 열지 않는다 | runner HTTP strict-schema·batch binding·lockfile/artifact regression |
| Worker가 source path/fingerprint를 보내지 않고 Runner stage evidence만 저장한다 | runner-client raw path regression, batch response request/digest/result/manifest binding regression, Compose Worker mount inspection |
| publish 실패가 기존 `current.v1.json`을 바꾸지 않고, 새 publish 뒤에도 이전 generation이 그대로 해석된다 | runner workspace-stage unit regression |
| 과도한 source entry·included byte·snapshot deadline/취소가 directory 열거·streaming copy를 무한 점유하지 않고 기존 `current.v1.json`을 유지한다 | `test/runner-workspace-stage.test.ts` 상한·deadline·취소 regression, Compose에서 1-entry override 실패 후 volume pointer 동일성 확인 |
| Builder는 current generation만 source freshness로 승격하고 Reviewer는 Builder original logical workspace·generation·fingerprint만 재현한다 | runner service/client regression과 PostgreSQL/API Worker–Reviewer integration |
| pin 없는 legacy `in_review` 또는 Builder/Reviewer provenance 불일치는 승인되지 않는다 | Reviewer checkout fail-closed 및 approval `409` integration |
| Docker command job이 selected generation 밖 mount·network·credential을 받지 않고 entrypoint/inspect drift·timeout/cleanup 실패를 PASS로 만들지 않는다 | `test/docker-job-executor.test.ts`, authenticated actual Docker batch/inspect, timeout·SIGTERM·startup orphan sweep 뒤 sandbox label container 목록 assertion |
| 실제 Compose runner wiring이 image build/binding·stage volume·job inspect·profile baseline·own orphan 회수·foreign supervisor/legacy scope 보존·cleanup을 함께 만족한다 | `npm run test:e2e:runner`, GitHub Actions `quality-and-runner-e2e` |
| pinned input에서 허용 경로 파일 하나를 바꾼 candidate가 parent/scope/workspace/change digest와 Issue·heartbeat·계약 digest binding을 가진 v2 sealed manifest와 exact pin으로 publish되고 source·stage·current pointer는 바뀌지 않는다 | `test/candidate-workspace.test.ts` positive/pin regression |
| scope 밖·민감 경로·symlink·10 MiB 초과·input pin·producer binding·legacy v1/candidate manifest 변조는 publish 또는 resolve를 fail-closed하고 partial tree를 남기지 않는다 | `test/candidate-workspace.test.ts` negative/tamper regression |
| 실제 Compose runner가 candidate producer seal과 full pin을 검증하고, candidate target의 exact `candidates/<executionId>/workspace`만 read-only mount하며 v3 own orphan만 회수하고 `codex` capability를 계속 광고하지 않는다 | `npm run test:e2e:runner` |
| mutable verifier image tag가 batch 시작에 local image ID 하나로 고정되고 baseline/모든 criterion이 그 ID를 사용한다 | `test/docker-job-executor.test.ts`, `test/runner-service.test.ts`, `npm run test:e2e:runner` |
| Runtime/checkpoint/일반 API가 candidate pin을 주입하지 못하고 trusted provider receipt의 Issue·run·계약·workspace·scope binding만 candidate evidence가 된다 | `test/evidence-gate.test.ts`, `test/integration.test.ts`, candidate receipt regression |
| Builder/Reviewer candidate target·full provenance·local image ID가 정확히 같지 않으면 `in_review`/approve가 거부된다 | PostgreSQL/API Worker–Reviewer integration, legacy/foreign replay/image mismatch regression |
| candidate tsconfig 은폐·Vite config 교체·profile 보호 verifier reference 변조가 PASS를 만들지 못하고 workspace.file-only batch도 baseline을 우회하지 못한다 | `test/control-plane-verifier-profile.test.ts`, runner service baseline regression, actual Docker batch |
| hostile Runtime이 다른 Agent workspace·host filesystem에 접근하지 못하며 WORM/VM·control-plane trust까지 독립적으로 보장된다 | VM/independent adversarial evaluator·WORM evidence verifier (미구현) |
| workspace file verifier가 runner stage에서만 일반 파일 SHA-256 evidence를 만든다 | runner artifact path·symlink·missing/stale-stage regression과 evidence digest integration 테스트 |
| API/Worker DB role이 다른 회사 row 또는 허용되지 않은 write를 직접 수행하지 못한다 | PostgreSQL role/RLS integration 테스트와 direct SQL deny assertion |
| Worker가 DB `session_user`에 매핑된 회사 범위 밖 checkout·상태 변경을 수행하지 못한다 | worker role impersonation·RLS integration 테스트 |
| 기존 volume의 불명 membership/direct ACL이 ownership·migration·runtime 기동을 통과하지 못한다 | `db:bootstrap-roles`/`016` preflight와 API·Worker·bootstrap startup assertion integration |
| 새 pre-`016` DB의 direct-ACL preflight 실패가 부분 schema를 남기지 않는다 | fault injection 뒤 `016_runtime_roles_rls.sql` marker와 `r2studio_worker_service_identities` 부재 assertion |
| 새 `016`은 auth owner로 세 auth helper의 `PUBLIC EXECUTE`를 회수하고, 초기 `016` upgrade는 `017`이 같은 ACL만 수복한다 | fresh/upgrade auth-helper ACL integration과 `017` migration marker assertion |
| extension member를 포함한 allowlist 밖 public `SECURITY DEFINER` 또는 ACL drift가 migrate·startup을 통과하지 못한다 | isolated PostgreSQL unknown definer/`PUBLIC`·NULL ACL fixture와 runtime startup assertion |
| 기존 cross-tenant reference가 `018` 이후 FK/trigger 설치 또는 migration marker를 통과하지 못한다 | isolated PostgreSQL preflight failure/rollback 및 tenant-reference integrity integration |
| schema/auth owner의 global·public default ACL에서 owner 외 grant 또는 grant option이 `019` migration·runtime startup을 통과하지 못하고, 기존 명시 drift는 marker 없이 rollback한다 | isolated PostgreSQL default-ACL fixture, `019` marker rollback, init/bootstrap baseline 및 API·Worker·bootstrap startup assertion |
| browser origin·과도 요청·token lifecycle 위반이 edge에서 거부된다 | CORS allowlist·256 KiB body·socket-peer rate-limit regression, token lifecycle integration; OIDC와 distributed edge limiter는 미구현 |
| DNS가 private/link-local/multicast address로 재해석돼도 Runtime egress가 차단된다 | controlled DNS/egress proxy regression 테스트 |

기준 checkpoint (2026-08-30, P0-3b.1a 및 P0-3b.1b-b.1):

- artifact: `src/runner/{app,contracts,index,stage-freshness,verification-batch-executor,verifier-executor,workspace-file-executor,workspace-stage,stage-workspaces}.ts`, `src/shared/{runner-contract,verifier-artifact,verifier-workspace}.ts`, Worker batch preflight/response binding, source-mount 없는 Worker Compose, 기본 비활성 persistent `runner`/`runner-stage` Compose profile, read-only control socket, runner stage/image lock/freshness·artifact regression을 추가했다.
- `npm run typecheck`, `npm run build`, `docker compose config --quiet`, `docker compose --profile runner config --quiet`, `git diff --check`를 통과했고 `npm test`는 97개 통과·21개 환경 미주입 integration skip이었다. file artifact path/manifest binding, 동일 artifactPath 복수 criterion, legacy Worker-local absolute path hash 재사용, stager pre/post freshness 실패, UDS absolute deadline·bounded queue·idle shutdown, stager loss 때 runner health `ready=false`, file definition digest와 Docker shutdown/entrypoint 회귀를 포함한다.
- `R2STUDIO_RUNNER_TOKEN=<32-byte token> docker compose --profile runner up -d --build --force-recreate runner-stage runner`로 새 named-volume stage와 당시 P0-3b.1a runner를 실제 기동했다. health는 `verification_batch`만 광고했고 legacy direct command endpoint는 `409`, authenticated mixed command/file batch는 `200` PASS였다. raw source probe 추가 뒤 재기동 없이 같은 batch는 `422`이며 result를 반환하지 않았고, 재stage 뒤에는 다시 `200` PASS였다. 실제 inspect에서 Worker는 source/control/stage mount가 없고, runner는 read-only stage/control volume만, network-none stager만 raw source read-only bind mount와 writable stage/control volume을 가짐을 확인했다.
- stale socket health race와 UDS flood P1 보완: stage 시작 전에 stale socket inode를 제거하고 `test -S` 대신 protocol probe healthcheck를 추가했다. runner health도 같은 probe 실패 시 `ready=false`와 빈 capability를 반환한다. stager는 8개 connection, 1개 active/2개 queued freshness check, 500ms read·4초 absolute check deadline, fingerprint AbortSignal과 shutdown 시 idle socket 강제 종료를 적용한다. `runner-stage` auto-restart를 꺼 예기치 않은 publish를 막는다. raw source path의 concurrent symlink replacement TOCTOU는 descriptor-based no-follow traversal 전까지 남아 있어 operator-owned quiescent source만 허용한다.
- Compose P1 e2e: 새 runner-stage의 protocol health가 healthy일 때 runner `/v1/health`는 `ready=true`와 `verification_batch`만 반환했고, stager를 중지하면 같은 runner health가 즉시 `ready=false`, 빈 capability로 전환했다.
- PostgreSQL/API가 기동된 상태에서 `DATABASE_URL=postgresql://r2studio:r2studio@127.0.0.1:5432/r2studio R2STUDIO_API_URL=http://127.0.0.1:3001 npm run test:integration`은 21개 통과·skip 0이었다. logical workspace recovery integration은 별도 Compose Worker가 남긴 heartbeat 시각에 영향받지 않도록 해당 fixture의 due heartbeat를 명시적으로 초기화한다. atomicity fixture의 의도된 trigger 오류 로그는 해당 rollback assertion의 관찰값이다.
- P0-3b.1b-a artifact: `src/shared/runner-generation.ts`, `src/runner/stage-generation.ts`, atomic generation publisher/current pointer, batch generation selection, Builder→Reviewer logical workspace/generation/fingerprint binding, migration `013_verification_generation_pin.sql`, activity provenance, runner/client/stage/Worker–Reviewer regressions을 추가했다. 이 slice의 full gate와 PostgreSQL/API integration 결과는 변경 commit의 검증 기록으로 보존한다.
- `runner-stage`가 새 generation을 publish하지 않은 상태에서 포함된 sanitized tree를 바꾸면 Builder freshness는 `422`를 반환하는 것이 정상이다. 재publish는 operator action이며 pointer swap 중 Builder batch는 fail-closed한다. Reviewer는 이미 pin된 historical generation을 raw source 변경과 무관하게 재현한다.
- P0-3b.1b-b.1 artifact: `src/runner/docker-job-executor.ts`, `src/runner/verifier-harness.ts`, `src/runner/verifier-watchdog.sh`, Docker runner/job image targets, per-criterion Docker payload/empty-entrypoint/inspect/cleanup·shutdown regressions을 추가했다. `test/runner-service.test.ts test/docker-job-executor.test.ts`는 16개 통과했다. `docker compose --profile runner up -d --build --force-recreate runner-stage runner-job-image runner worker` 뒤 authenticated actual batch에서 `npm.typecheck.v1`(17.082초), `npm.test.v1`(19.580초), `npm.build.v1`(0.683초)가 모두 PASS했다. 실행 중 inspect는 `Entrypoint=[]`, UID `10002:10002`, `network=none`, read-only root, `CapDrop=["ALL"]`, PID 256, 1 GiB memory와 exact read-only stage subpath mount를 확인했다. TERM을 무시하는 probe도 watchdog deadline 1초·kill grace 1초 뒤 3초 안에 종료했고, 실행 중 runner SIGTERM과 startup orphan sweep 뒤 모두 `com.r2studio.sandbox=verifier-v1` container 0개를 확인했다. 이 actual Engine 검증은 CI 자동 회귀가 아니라 재현 가능한 운영 checkpoint다.
- P0-3b.1c artifact: `src/shared/verifier-workspace.ts`의 bounded directory iterator/byte budget, `src/runner/workspace-stage.ts`의 deadline-aware streaming copy·partial publishing cleanup, `stage-workspaces` 환경 파서, Compose/.env 기본값과 stage regression을 추가했다. `test/runner-workspace-stage.test.ts`는 12개 통과했으며 entry/byte 초과, deadline, 외부 취소가 기존 pointer와 `.publishing` cleanup을 보존함을 확인했다. 실제 Compose default stage는 nonzero snapshot entry/byte를 publish하고 healthcheck `healthy`가 됐다. `R2STUDIO_RUNNER_STAGE_MAX_ENTRIES=1` override는 stager가 non-zero로 끝나고 기존 named-volume `current.v1.json` bytes가 동일하게 남음을 확인했다.
- P0-3b.1d artifact: `src/runner/control-plane-verifier-profile.ts`, `control-plane-verifier-suite.ts`, `control-plane-vite-config.mjs`, fixed harness/registry, health·batch profile receipt, Worker/DB Builder→Reviewer profile pin 및 negative fixture 회귀를 추가했다. local Compose profile은 `self_hosted_untrusted`이며 external signed image/OCI provenance를 뜻하지 않는다.
- P0-3b.1d verification: `npm run typecheck`, `npm test`(105 pass, DB/API integration 21 skip), `npm run build`, `docker compose config --quiet`, `docker compose --profile runner config --quiet`, `git diff --check`를 통과했다. 새 runner/job image를 Compose로 실제 build한 뒤 artifact-only batch와 `npm.test.v1` batch가 모두 `200` PASS였고, 각 response의 `controlProfileReceipt`는 `npm.typecheck.v1` PASS·동일 generation/workspace fingerprint를 보존했다. PostgreSQL/API를 재기동한 뒤 `npm run test:integration`은 21 pass, skip 0이었다.
- P0-3b.1e artifact/verification: `scripts/runner-compose-e2e.ts`, `.github/workflows/verify.yml`, stage volume+candidate volume+stable deployment ID 기반 v3 Docker orphan label, project-scoped default volumes, configurable Agent source host mount와 E2E cleanup을 추가했다. 실제 `npm run test:e2e:runner`은 positive `npm.test.v1` receipt/inspect, runner/anchor/sandbox image binding, artifact-only TypeScript-negative `422`, own orphan sentinel 회수와 같은 volume·foreign supervisor ID 및 scope-version 없는 legacy sentinel 보존, 고유 container·volume·image 제거를 PASS했다. 최종 gate는 `npm run typecheck`, `npm test`(106 pass, integration 21 skip), `npm run build`, `docker compose config --quiet`, `docker compose --profile runner config --quiet`, `npm run test:e2e:runner`, `npm run test:integration`(21 pass, skip 0), `git diff --check`다. CI gate는 동일한 runner E2E와 Compose profile config를 실행한다. 이 E2E는 local image provenance 또는 DB/API integration isolation을 대체하지 않는다.
- P0-4a artifact/verification (2026-08-30): `src/shared/candidate-generation.ts`, `src/runner/candidate-workspace.ts`, runner candidate-root readiness, separate Compose candidate volume, candidate unit regressions와 actual E2E fixture를 추가했다. `npm run typecheck`, `npm test`(110 pass, integration 21 skip), `npm run build`, `docker compose config --quiet`, `docker compose --profile runner config --quiet`, `npm run test:e2e:runner`, `npm run test:integration`(21 pass, skip 0), `git diff --check`를 통과했다. E2E는 candidate volume의 runner-only writable mount, fixture manifest, stage/current pointer 보존, cleanup과 health의 `verification_batch` 단일 capability를 확인했다. 이 결과는 trusted runner 내부 primitive의 근거일 뿐 non-root agent sandbox, candidate verifier/Worker binding, source 반영, provider credential/egress approval의 근거가 아니다.
- P0-4b.0 artifact/verification (2026-08-30): candidate manifest format을 `candidate.v2.json`으로 올리고 `CandidateExecutionBinding`(Issue ID, heartbeat run ID, 실행 계약 revision/digest)을 manifest·candidate content digest에 포함했다. `CandidateGenerationPin`은 manifest SHA-256까지 포함하며 `resolvePinned`는 candidate workspace 재검사 뒤 pin 전체가 같을 때만 성공한다. legacy v1 manifest와 producer binding 변조는 `CandidateWorkspaceError`로 fail-closed한다. `npm run typecheck`, `npm test`(111 pass, integration 21 skip), `npm run build`, `docker compose config --quiet`, `docker compose --profile runner config --quiet`, `npm run test:e2e:runner`(actual Docker PASS), `npm run test:integration`(21 pass, skip 0), `git diff --check`를 통과했다. 이 결과는 caller-provided metadata의 sealed provenance 기반이며 P0-4b.1 strict candidate-only verifier와 P0-4b.2 trusted Worker receipt/DB review pin은 별도 후속 slice다.
- P0-4b.1/4b.2 구현 범위: strict `verificationTarget` union과 response `resolvedVerificationTarget`, full sealed candidate pin 재검사, candidate volume의 exact `candidates/<executionId>/workspace` read-only Docker mount, current-stage-only freshness, stage+candidate volume+supervisor ID의 v3 orphan scope를 유지한다. P0-4b.2는 `TrustedCandidateReceiptProvider` 소비, Worker binding 재검증, migration `014_candidate_verification_provenance.sql`, exact target·candidate full provenance·local verifier image ID의 Builder/Reviewer DB review pin, Docker batch-stable image ID, isolated PostgreSQL/API CI gate를 추가한다. 이 구현은 live producer/provider wiring이나 source apply가 아니며 P0-4c 승인 전에는 기본 Worker가 receipt를 발급하거나 `codex` capability를 광고하지 않는다.
- P0-4b.1/4b.2 artifact/verification (2026-08-30): `src/runner/candidate-receipt.ts`의 internal receipt executor, Worker의 생성자 주입형 receipt provider와 binding 재검증, `014_candidate_verification_provenance.sql`, Builder/Reviewer exact target·candidate provenance·local image ID pin, GitHub Actions의 role bootstrap → fresh initialize → migrate → API integration gate를 추가했다. `npm run typecheck`, `npm test`(117 pass, 환경 미주입 integration 23 skip), `npm run build`, `docker compose config --quiet`, `docker compose --profile runner config --quiet`, `git diff --check`를 통과했다. 현재 소스 API와 PostgreSQL에서 `npm run test:integration`은 23 pass·skip 0이었고, 실제 Docker `npm run test:e2e:runner`도 PASS했다. candidate receipt 회귀와 PostgreSQL/API integration은 receipt의 foreign replay·binding/image/provenance tamper·legacy/partial evidence 거부와 Builder→Reviewer 동일 candidate pin 재실행을 확인한다. 이 검증은 test adapter가 제공한 internal receipt 소비 경로의 근거이며, 실제 AI/Codex가 candidate를 생성하는 producer·credential/egress·writer 경로의 근거는 아니다. 이는 당시 P0-4b.2 checkpoint 기록이며 현재 hardening change의 최종 전체 gate 상태를 뜻하지 않는다.
- P0-Ops-1/P1 운영 readiness 범위: API는 public `/api/health`와 별도로 migration 집합·usable 인증·expected/build revision을 검사하는 `/api/ready`를 제공한다. API 시작은 `bootstrap | preprovisioned` mode를 명시적으로 요구하며 Docker target image는 build revision OCI label을 가진다. Worker는 loopback `/health`와 `/ready`를 제공하고, `/ready`는 runner preflight·scheduler 시작·마지막 tick 성공만 200으로 판정한다. `npm run test:e2e:compose-ready`와 GitHub Actions는 isolated Compose API/Web readiness, revision label과 Worker scheduler-aware healthcheck를 실행한다. API ready는 여전히 Worker lease recovery·runner health·candidate provider/writer readiness를 포함하지 않으며 durable Worker instance/lease recovery는 후속 P1 범위다.
- P1 migration content integrity 구현: `020_migration_checksum_manifest.sql`은 정적 001–019 SHA-256 manifest만으로 기존 name-only row를 backfill하고, runner는 같은 transaction에서 `020`과 모든 기존 row를 현재 artifact와 대조한다. 따라서 전환 도중 과거 SQL이 바뀌면 marker·checksum 열을 함께 rollback한다. 이후 새 migration은 이름·checksum을 같은 transaction에 기록하고, applied artifact digest가 저장값과 다르면 SQL을 건너뛰지 않고 fail-closed한다. `/api/ready`는 `migration_checksum_unrecorded | migration_checksum_mismatch`로 `503`을 반환한다. unit 회귀는 stored mismatch·legacy name-only ready 차단을, isolated PostgreSQL integration은 001→019 후 변조된 019가 020 전환을 rollback하고 원상 복구 뒤 001→020 전체 name/hash가 일치함을 검증한다. 이 trust anchor는 020 적용 이전에 실제로 실행된 historical SQL 본문을 소급 증명하지는 않는다.
- P0-3b DB role/RLS·existing-volume hardening artifact/verification: `db/migrations/016_runtime_roles_rls.sql`, `017_legacy_security_definer_guard.sql`, `018_tenant_reference_integrity.sql`, `019_default_privilege_guard.sql`, `db/init/`, `scripts/bootstrap-db-roles.ts`, `scripts/initialize-db.ts`, API/Worker/bootstrap role assertion, one-shot Compose topology, CI role bootstrap, two-tenant direct SQL integration을 추가했다. isolated PostgreSQL verification은 exact membership topology/option, runtime role dangerous attribute·membership·schema/database/auth-table privilege 거부, 새 pre-`016` DB의 direct-ACL fault injection 뒤 marker와 `r2studio_worker_service_identities` rollback, fresh/upgrade auth-helper ACL, unknown public `SECURITY DEFINER` allowlist rejection, `018` cross-tenant reference preflight/rollback, `019` explicit default-ACL marker rollback과 runtime drift 차단을 포함한다. 현재 isolated PostgreSQL/API `npm run test:integration` 결과는 30/30 pass, skip 0이다. 이 수치는 integration slice 결과이며 최종 전체 quality/runner E2E gate 상태는 해당 변경의 마지막 verifier 기록에서만 확정한다.
- P1 bootstrap binding artifact/verification: `021_bootstrap_access_binding.sql`은 기존 helper를 private unbound routine으로 바꾸고 runtime EXECUTE를 회수한 뒤 singleton binding wrapper만 `r2studio_bootstrap`에 제공한다. fresh default binding, superuser-only transaction CLI, unit의 runtime credential 거부와 isolated PostgreSQL의 foreign company/subject bootstrap 거부를 추가했다. `npm run test:integration`은 31/31 pass, skip 0이었다.
- blocker/next action: Codex capability·credential/egress broker, WORM evidence/retention/automatic GC, source descriptor traversal, VM backend/per-agent volume, signed immutable control-plane image, user-to-DB identity·multi-company Worker·`FORCE RLS` maintenance path, distributed edge controls는 아직 없다. candidate-volume supervisor lease는 같은 scope의 중복 runner와 stale lease를 fail-closed한다. live writer와 production multi-tenant deployment는 P0-4c 승인 경계가 검증되기 전까지 승격하지 않는다.

### P1 — Worker lifecycle, 루프 제어, 단일 실행 모델

상태: `in_review` (기초 복구·원자성만 구현)

- `WorkerScheduler`는 같은 process의 heartbeat tick을 단일 in-flight로 직렬화하고, transient tick 오류가 다음 interval을 멈추게 하지 않는다.
- PostgreSQL pool의 유휴 연결 오류를 process-level listener에서 redaction과 함께 기록한다. Compose Worker는 `init`, `restart: unless-stopped`, 2분 stop grace를 사용하고 SIGTERM/SIGINT에서 새 tick을 중단한 뒤 현재 tick을 bounded drain한다.
- API의 business mutation과 audit/activity event를 하나의 DB transaction으로 묶었다. 강제 audit/activity insert 실패 시 Goal, Issue/criteria/contract, Approval 상태 변경이 함께 rollback되는 회귀 테스트를 추가했다.
- Worker는 `paused`/`cancelled`/lease 상실을 250ms poll해 signal-aware OpenAI·HTTP adapter와 로컬 Codex process group에 abort signal을 보낸다. signal-safe shutdown의 runner 원격 job·외부 action 취소 protocol, durable instance recovery, fingerprint 기반 automatic backoff/dead-letter는 아직 구현하지 않는다. 반면 만료·대체된 `started` run의 stale lease recovery, scheduler-aware Worker `/ready`, 오류 class/fingerprint 저장과 operator Issue pause/cancel의 늦은 결과 격리는 구현·통합 검증한다.
- Issue별 iteration/failure/error fingerprint/backoff/dead-letter와 runner 원격 job·외부 action 취소 protocol을 추가한다.
- Legacy Task를 Issue로 migrate하고 memory proposal에 Issue provenance를 기록한다.
- GitHub Actions의 PostgreSQL service/API를 사용한 격리 integration slice를 유지하고, 별도 test Compose project/database가 필요해지면 확장한다.

완료 판정:

- PostgreSQL 재시작과 Worker SIGTERM 시 정의된 복구 정책을 만족한다.
- 같은 오류가 반복 한도를 넘으면 Runtime 호출을 중단한다.
- `npm run test:integration`은 격리 DB에서 실행되고 skip 0이다.
- 강제 audit insert 실패 시 business mutation과 audit row가 함께 rollback된다.

검증 checkpoint (2026-08-30):

- `test/worker-scheduler.test.ts`는 overlap 억제, drain 성공·timeout, transient failure 뒤 다음 tick, env 값 검증, pool error listener 등록을 확인한다.
- running Worker에서 PostgreSQL을 재시작했을 때 `57P01` idle-client 오류가 기록됐고 다음 scheduler 주기 뒤 Worker container가 실행 상태를 유지했다. 검증 중 Agent를 일시 pause하고 종료 뒤 원래 state/timestamp로 복원했다.
- `npm run test:integration`은 activity/audit insert를 강제로 실패시키는 DB trigger에서 business row가 rollback되는 세 경로를 포함한다.
- Worker startup tick은 lease가 없거나 만료된 `started` run만 `superseded`와 `lease_expired_recovered` fingerprint로 전환하고, 유효한 실행 lease·Runtime에는 개입하지 않는 PostgreSQL 통합 회귀를 통과했다. `/ready`는 runner preflight·scheduler 시작·마지막 tick 성공 후에만 `200`을 반환하며 실패 뒤 다음 성공 전까지 내려간다.
- dependency writer는 회사 단위 transaction lock과 재귀 reachability 검사로 cycle을 차단한다. PostgreSQL/API 회귀는 A→B→C 뒤 C→A 거부, 동시에 요청한 A→B/B→A 중 정확히 하나만 저장, `in_review`·`done` 대상의 신규 blocker 거부를 확인한다.
- 검증 종료 뒤 실제 Codex 작업이 재개되지 않도록 Worker container는 의도적으로 정지했다. 이는 Worker의 readiness 또는 runtime abort 보장이 아니다.

### P2 — 관측성, benchmark, 운영 확장

상태: `planned`

- Issue, run, verifier, review를 trace ID로 연결하고 token/cost/latency/retry를 기록한다.
- 고정 Issue corpus 및 regression eval을 CI에 추가한다.
- Queue/HA, backup/restore, versioned API와 외부 tool adapter는 P0/P1의 검증 결과가 축적된 뒤 진행한다.

완료 판정:

- 모델·prompt·Skill 변경마다 benchmark 비교 artifact가 생성된다.
- 성공률 하락 또는 비용 상한 초과가 CI 실패로 판정된다.
- backup restore drill과 trace 역추적이 재현 가능하다.

## 단계 진행 규칙

1. 각 단계는 먼저 실패하거나 누락을 재현하는 테스트를 추가한다.
2. 최소 변경을 구현한 뒤 단위 테스트, API/DB 통합 테스트, Compose 검증 순서로 실행한다.
3. 검증 결과, migration 영향, rollback, 남은 blocker를 이 문서와 Issue checkpoint에 기록한다.
4. P0-0이 통과하기 전에는 새로운 상태 모델·Runtime adapter·대시보드 기능을 추가하지 않는다.
5. P0-3a는 현재 구현의 review gate이며, P0-3b의 physical runner·DB·edge 경계가 통과하기 전에는 localhost 개발 환경 밖으로 배포하지 않는다.
