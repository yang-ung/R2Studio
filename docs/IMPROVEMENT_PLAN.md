# R2Studio 개선 실행 계획

## 목적과 운영 원칙

이 계획의 목적은 기능 수를 늘리는 것이 아니라, **계약을 가진 Issue가 실제 검증을 거쳐 Reviewer에게 인계되고 재현 가능하게 운영되는 최소 경로**를 완성하는 것이다.

- 각 단계는 독립적인 수락 조건, 실제 verifier, rollback 성격을 가진다.
- `npm test`의 integration skip은 통과로 취급하지 않는다.
- localhost 개발 경계를 벗어난 운영은 인증·권한·egress 통제가 완료된 뒤에만 허용한다.
- 새 상태 전이·migration·runtime 변경은 단위 검증과 PostgreSQL/API 통합 검증을 함께 통과해야 한다.

## 2026-08-30 기준선

다음 기준선은 실제 명령으로 확인했다.

| 항목 | 결과 | 한계 |
|---|---|---|
| `npm run typecheck` | 통과 | TypeScript 정적 검증만 수행 |
| `npm test` | 14개 통과, integration 11개 skip | DB/API가 없으면 실제 흐름을 검증하지 않음 |
| `docker compose up -d --build postgres api` | PostgreSQL healthy, API health 200 | Worker·Web lifecycle은 아직 미검증 |
| `npm run test:integration` | 11개 통과, skip 0 | 현재 개발 DB를 사용하므로 테스트 격리가 필요 |

## 확인된 약점과 처리 상태

| 우선순위 | 처리 상태 | 약점 | 영향 | 근거 |
|---|---|---|---|---|
| P0 | 해소 | migration runner가 `Pool`의 여러 연결에서 advisory lock·transaction을 수행 | API와 Worker 동시 기동 시 migration 직렬화·원자성이 깨질 수 있었음 | PostgreSQL의 과거 lock/transaction 경고와 `src/server/migrate.ts` |
| P0 | 해소 | Issue identifier가 `MAX + 1` 방식 | 동시 생성에서 unique violation과 작업 생성 실패가 가능했음 | 과거 PostgreSQL unique violation 로그와 `src/server/app.ts` |
| P0 | in_review | Runtime verification 문자열 수에 의존하던 완료 gate | criterion ID·고정 registry·Worker/Reviewer 별도 batch로 자기보고 우회를 차단했으나 read-only verifier sandbox와 immutable evidence copy는 아직 없다 | `src/worker/verifiers.ts`, `src/server/issue-verification.ts`, `src/worker/worker.ts` |
| P0 | in_review | 실행 계약의 API-level append-only snapshot·checkout gate는 구현됐지만 DB write 권한 분리·immutable evidence·scope OS 경계·RBAC·action accounting이 없다 | 신뢰되지 않은 workspace나 외부 action을 안전하게 허용할 수 없고, Reviewer PASS 뒤 workspace 변경을 자동 감지하지 못함 | `010_issue_execution_contract.sql`, `src/server/issue-execution-contract.ts`, `src/worker/worker.ts` |
| P0 | 인증·권한·tenant 격리·workspace root allowlist가 없음 | 외부 노출 또는 잘못된 내부 호출이 정책·지식·상태를 변조할 수 있음 | `docs/SECURITY.md` |
| P1 | Worker lifecycle과 Compose recovery가 검증되지 않음 | DB 종료 시 Worker가 비정상 종료하고 복구 경로가 불명확 | 기존 container log, `src/worker/index.ts` |
| P1 | Legacy Task와 Issue가 동시에 실행 모델로 남아 있음 | 상태·감사·기억 provenance가 분리됨 | `src/worker/worker.ts`, `docs/ROADMAP.md` |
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
4. completion evidence로 사용할 로컬 artifact는 workspace의 `realpath`와 SHA-256을 확인한다. HTTPS URL은 P0 완료 근거에서 제외한다.

구현한 범위:

- `009_issue_verifier_registry.sql`은 기존 문자열 배열을 `ac-001` legacy criterion으로 additive backfill한다. 새 API는 구조화 criterion과 `criteriaRevision`을 저장하고, legacy Issue는 자동 완료에서 fail-closed 한다.
- source-controlled registry는 `workspace.file.v1`, `npm.typecheck.v1`, `npm.test.v1`, `npm.build.v1`의 고정 key/argv만 허용한다. criterion Runtime/API 입력은 command, argv, environment를 줄 수 없다. 단, Project `workspacePath`는 별도 정책 입력이고 root allowlist가 없어 verifier cwd의 권한 경계가 아니다.
- Worker는 checkpoint blocker가 비어 있는 완료 후보에 대해 전체 criterion batch를 실행해 outcome, exit code, duration, stdout/stderr hash, environment/contract/registry fingerprint, canonical workspace 경로 hash, artifact manifest SHA-256을 저장한다. `checkpoint.verification`은 audit 메모로만 남긴다.
- Runtime prompt는 criterion ID·설명과 verifier key/config를 받아 필요한 artifact 위치를 알 수 있다. Runtime은 config를 수정하거나 PASS를 선언할 수 없다.
- Reviewer Worker는 `in_review` Issue의 같은 유효 실행 workspace에서 현재 `criteriaRevision`·`statusVersion`·registry digest용 batch를 별도 heartbeat에서 재실행한다. API `approve`는 해당 review cycle의 Reviewer PASS batch가 없으면 `409`이다.
- `workspace.file.v1`은 안전한 상대 경로, `lstat`/`realpath`, 일반 파일, 10 MiB 상한, streaming SHA-256을 적용하며 symlink와 HTTPS를 완료 근거로 거부한다.

남은 범위:

- command verifier는 Agent가 쓰기 가능한 workspace의 package script를 실행한다. Project workspace root allowlist가 없고 Compose 쓰기 Runtime은 Worker 환경·전체 agent workspace를 상속한다. workspace fingerprint는 내용 snapshot이 아니고 artifact immutable copy도 없으며, verifier output excerpt의 secret redaction도 없다. 읽기 전용 verifier image/asset, immutable evidence copy, registry 변경 RBAC, path allowlist, child env/DB network 분리, redaction 정책이 필요하다.
- timeout/spawn-error fixture와 artifact 변경 후 Reviewer 재검증 regression은 P1에서 확장한다.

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
| 이전 review cycle의 PASS가 재사용되지 않고 현재 Reviewer 재실행 PASS가 있어야 `done`이 된다 | API/Worker 통합 테스트 |
| verifier 결과와 review 결정이 Issue activity에서 추적된다 | activity API e2e assertion |

### P0-2 — 실행 계약·Reviewer 상태 전이·낙관적 동시성

상태: `in_review`

범위:

1. 신규 Issue에 scope, allowed tools, risk class, budget, stop conditions, rollback, escalation owner를 추가한다.
2. 일반 상태 PATCH에서 `in_review`, `done`, `needs_approval` 전환을 제거하고 Worker/Reviewer 전용 흐름으로 분리한다.
3. 모든 Issue 상태 변경에 `expectedStatusVersion`을 요구해 stale update를 `409`로 거부한다.

구현한 범위:

- `src/server/issue-state.ts`에 운영자·Worker·Reviewer의 허용 전이표와 `status_version` CAS를 중앙화했다.
- 일반 상태 PATCH는 `todo | in_progress | blocked | failed`만 받고 `expectedStatusVersion`을 필수로 요구한다. `in_review`, `done`, `needs_approval` 직접 요청은 `400`이다.
- Worker도 중앙 전이 모듈을 사용하며, 완료 후보는 evidence gate 뒤 `in_review`로만 전환한다. Issue Approval 모델이 없으므로 `needs_approval` 요청은 `blocked`로 바꾼다.
- 활성 Reviewer agent ID, comment, version을 받는 review endpoint가 `in_review → done | blocked`를 comment/activity와 한 transaction으로 기록한다.
- `010_issue_execution_contract.sql`은 Issue별 실행 계약을 revision과 canonical SHA-256 digest로 별도 snapshot한다. 애플리케이션 API는 새 revision만 추가하며, 새 `POST /api/issues`는 계약 누락·형식 오류를 `400`으로 거부하고 기존 Issue처럼 계약 revision이 없는 행은 실행 시 fail-closed 한다.
- 계약에는 상대 include/exclude scope, 허용 도구 집합, 위험도, 반복·Runtime·비용·실패·외부 action 한도, 중단 조건, rollback 계획, escalation owner가 필수다. 경로 escape·중복 값·서로 모순되는 예산은 입력 단계에서 거부한다.
- 계약 변경은 `todo | blocked | failed`에서만 `PUT /api/issues/:id/execution-contract`로 새 revision을 append하고 `expectedStatusVersion` CAS를 요구한다. checkout lease가 살아 있으면 criteria·계약 변경을 거부한다. 활동 조회는 현재 계약과 revision 이력을 함께 반환한다.
- Worker와 Reviewer는 `FOR UPDATE SKIP LOCKED`로 Issue를 claim하고 Issue lease·agent lock·heartbeat·예산 예약·`todo → in_progress` 전이를 하나의 transaction에서 기록한다. 결과 저장도 lease ID, status version, 계약 revision/digest를 다시 비교한다. 잃은 lease의 heartbeat는 `superseded`로 보존하며 stale evidence는 상태를 바꾸지 못한다.
- checkout 전 preflight는 계약 digest, 직원 허용 도구, 위험도, web/외부 action 예산, 월간/Issue 예산을 검사한다. 실패하면 Runtime 호출·heartbeat 생성·비용 예약 없이 Issue를 `blocked`하고 checkpoint/activity/audit만 남긴다. `web`은 네트워크 접근을 열 수 있어 외부 action 예산이 0이어도 차단하며, 양수 external action 예산도 accounting 부재로 차단한다. Runtime에는 계약 도구의 교집합과 더 작은 Runtime 한도만 전달한다.
- 같은 Issue·계약 revision의 Reviewer가 아닌 Worker run을 기준으로 반복·실패·예약 비용을 집계한다. completion 요청이 verifier evidence에서 실패하면 heartbeat도 `failed`로 기록해 `maxFailures`에 반영한다.
- Reviewer batch와 완료 freshness 판정은 계약 revision/digest를 포함한다. 계약 revision이 바뀌면 과거 Reviewer PASS는 `done` 근거로 재사용되지 않으며, 승인 시 현재 contract snapshot을 다시 해시해 저장 digest 불일치를 fail-closed 한다.

남은 범위:

- `scope`는 prompt/checkpoint 정책일 뿐 filesystem sandbox나 workspace root allowlist가 아니다. path containment, read-only verifier image, immutable evidence copy, child env/DB network 분리가 필요하다. Codex child에는 PostgreSQL 연결 변수를 전달하지 않지만, 이것만으로 hostile Runtime 격리가 되지는 않는다.
- Reviewer caller 인증·RBAC, 계약 snapshot DB write 권한 분리, 외부 action 승인과 action accounting은 아직 없다. 따라서 `high` 위험도, `web` 도구, 외부 action 한도가 0보다 큰 계약은 현재 안전하게 실행하지 않고 `blocked`한다.
- Reviewer PASS 뒤 workspace artifact·package script가 변경됐는지 자동 검증하지 않으며, workspace fingerprint는 경로 hash다. 승인 시 재검증 또는 immutable evidence/content snapshot이 필요하다.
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

### P0-3 — 외부 노출 전 최소 보안 경계

상태: `planned`

범위:

1. 사용자·Worker service identity와 company/role/resource 권한 검사를 구현한다.
2. workspace root allowlist와 `realpath` containment, HTTP runtime egress allowlist를 강제한다.
3. CORS allowlist, rate limit, request ID, security header, secret redaction을 추가한다.

수락 조건과 verifier:

| 수락 조건 | 실제 verifier |
|---|---|
| 인증 없는 mutation이 거부된다 | 권한 matrix 통합 테스트 |
| 다른 company/role 자원 접근이 거부된다 | tenant/role matrix 통합 테스트 |
| fixture secret이 로그·DB·API 응답에 남지 않는다 | redaction 회귀 테스트 |
| workspace escape와 private URL 접근이 거부된다 | path/SSRF 테스트 |

### P1 — Worker lifecycle, 루프 제어, 단일 실행 모델

상태: `planned`

- signal-safe shutdown, DB 오류 정책, restart/readiness/healthcheck를 Compose와 Worker에 구현한다.
- Issue별 iteration/failure/error fingerprint/backoff/dead-letter/pause/resume/cancel을 추가한다.
- Legacy Task를 Issue로 migrate하고 memory proposal에 Issue provenance를 기록한다.
- 통합 테스트를 개발 DB와 격리한 test Compose project/database에서 실행한다.

완료 판정:

- PostgreSQL 재시작과 Worker SIGTERM 시 정의된 복구 정책을 만족한다.
- 같은 오류가 반복 한도를 넘으면 Runtime 호출을 중단한다.
- `npm run test:integration`은 격리 DB에서 실행되고 skip 0이다.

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
5. P0-3이 통과하기 전에는 localhost 개발 환경 밖으로 배포하지 않는다.
