# 개발 가이드

## 기준 환경

- Node.js 25
- TypeScript 5.9 strict mode
- PostgreSQL 17
- Express 5, React 19, Vite 8
- Docker Compose v2

## 로컬 준비

```bash
cp .env.example .env
docker compose up -d postgres
npm ci
set -a
. ./.env
set +a
export R2STUDIO_AUTH_MODE=bootstrap
export R2STUDIO_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export R2STUDIO_BUILD_REVISION=local-dev
export R2STUDIO_EXPECTED_BUILD_REVISION=local-dev
DATABASE_URL="$R2STUDIO_MIGRATOR_DATABASE_URL" npm run db:migrate
npm run dev
```

프로세스를 분리하려면 `npm run api`, `npm run worker`, `npm run web`을 각각 실행한다.

## 변경 절차

1. Goal 또는 Issue의 수락 조건을 기계적으로 확인 가능한 문장으로 작성하고, Issue에는 scope·도구·위험·예산·중단 조건·rollback·escalation owner를 모두 갖춘 실행 계약을 만든다.
2. 관련 코드, migration, API, 테스트, 운영 문서를 함께 식별한다. 계약의 각 한도와 상태가 어떤 DB query 또는 verifier로 판정되는지도 함께 적는다.
3. 실패하는 테스트나 재현 명령으로 현재 상태를 고정한다.
4. 가장 작은 변경을 구현한다.
5. 좁은 테스트부터 전체 gate 순서로 검증한다.
6. 산출물과 수락 조건별 검증 결과를 checkpoint에 기록한다.
7. 위험·비가역 변경은 `needs_approval`, 코드 완료는 `in_review`로 인계한다.

## 필수 품질 gate

```bash
npm run typecheck
npm test
npm run build
docker compose config --quiet
npm run test:e2e:runner
npm run test:e2e:compose-ready
```

DB/API/Worker 변경:

```bash
docker compose up -d postgres api
npm run test:integration
```

검증 명령의 exit code와 핵심 결과를 기록한다. “테스트 완료” 같은 서술만으로는 증거가 아니다.

## 테스트 배치

- `test/runtime.test.ts`: Runtime 결과 Zod 검증
- `test/migrate.test.ts`: migration session lock·transaction·rollback 경로
- `test/prompt.test.ts`: Wiki 선택 정책
- `test/evidence-gate.test.ts`: Runtime 자기보고 분리, legacy fail-closed, runner-side artifact manifest 소비, symlink 거부, registry fingerprint gate
- `test/issue-state.test.ts`: 역할별 Issue 상태 전이표와 terminal 상태 봉쇄
- `test/openai-runtime.test.ts`: OpenAI adapter
- `test/codex-runtime.test.ts`: Codex CLI 격리와 schema 호출
- `test/runner-client.test.ts`: runner health/capability/profile pin preflight, local fallback 차단, Worker source path 미전송, Builder/Reviewer exact target·generation·profile·local image ID receipt binding, manifest digest·malformed response 차단
- `test/runner-service.test.ts`: authenticated fixed verification batch registry와 command batch의 profile baseline, artifact-only batch의 baseline 미실행, batch 시작에 고정한 verifier image ID, strict batch/artifact path, Builder current generation freshness, Reviewer exact stage/candidate target·logical workspace 거부·허용, stager probe 기반 health readiness, stage/lockfile mismatch, snapshot cleanup
- `test/control-plane-verifier-profile.test.ts`: candidate tsconfig/Vite config 우회, verifier control-plane reference 변조, lifecycle script, candidate test failure, Docker receipt mismatch negative fixture
- `test/docker-job-executor.test.ts`: disposable Docker verifier payload·batch-stable Docker image ID·빈 entrypoint/image-owned watchdog command·selected generation subpath, inspect invariant drift, sandbox 오류/cleanup fail-closed, graceful shutdown 중 in-flight settle 대기
- `test/runner-workspace-stage.test.ts`: credential·생성물 exclusion, symbolic link 거부, executable bit fingerprint, atomic generation publish/current pointer, 이전 generation 보존, snapshot entry·byte·deadline/취소 초과 시 pointer·publishing cleanup 보존, UDS probe·absolute deadline·bounded queue·idle shutdown
- `test/candidate-receipt.test.ts`: sealed candidate receipt의 current parent/binding 재확인과 foreign·tamper fail-closed
- `test/live-writer-config.test.ts`: P0-4c 승인 manifest의 strict schema, HTTPS provider origin, immutable writer image digest, secret reference-only 입력, human source apply 및 malformed config fail-closed
- `test/runtime-config.test.ts`: API bootstrap/preprovisioned startup mode와 build revision 입력 fail-closed
- `test/readiness.test.ts`: API migration·usable 인증·expected/build revision readiness 및 503 사유
- `test/integration.test.ts`: 실제 PostgreSQL/API/Builder/Reviewer stage·candidate exact target/image provenance pin 흐름, criterion/실행 계약 revision, legacy in-review fail-closed, CAS·checkout lease 충돌·동시 Worker tick의 회사 advisory fence·Builder Runtime과 Reviewer verifier 실행 중 동일 run/계약/Agent lock 조건의 두 lease 갱신, 계약 preflight fail-closed, evidence gate, API/Worker runtime role의 RLS·foreign direct/indirect write·auth table direct access 거부, 여섯 DB role의 exact membership topology/option, 불명 direct ACL·membership startup assertion 거부, 새 pre-`016` DB의 direct-ACL fault injection 뒤 migration marker·`r2studio_worker_service_identities` table rollback, 새 `016`의 auth helper exact ACL, 과거 `016`의 `017` narrow repair, extension member를 포함한 unknown public `SECURITY DEFINER`/ACL fail-closed, `018` cross-tenant composite FK·derived trigger preflight/rollback, `019` global·public default-ACL의 owner 외 grant/grant-option migration rollback과 runtime drift 차단

통합 테스트의 skip은 성공으로 간주하지 않는다. DB 또는 API를 변경했다면 의존 서비스를 기동해 반드시 실행한다.

`test/docker-job-executor.test.ts`의 Docker Engine 호출은 contract double로 격리한다. `npm run test:e2e:runner`는 이를 보완하는 실제 Engine gate다. 고유 Compose project·stage volume·job image·supervisor ID와 임시 candidate를 만들고, runner/runner-stage/runner-job OCI revision label, actual `npm.test.v1` batch의 baseline receipt, runner/anchor/sandbox image binding, 실행 중 job inspect, artifact-only fast path와 TypeScript-negative command baseline, own orphan 회수와 같은 volume·다른 supervisor ID 및 scope-version 없는 legacy orphan 보존, 종료 후 container·volume·image 정리를 확인한다. Docker daemon/API v1.46/seccomp가 없으면 skip하지 않고 실패한다. 사용자 Compose project·volume·workspace를 재사용하거나 삭제하지 않는다.

GitHub Actions의 `quality-and-runner-e2e` job은 `typecheck`, unit test, build, Compose config, `npm run test:e2e:runner`, `npm run test:e2e:compose-ready`를 필수 실행하며, 실패 시 runner E2E의 `.r2studio/runner-e2e`와 readiness E2E의 `.r2studio/compose-readiness-e2e` Compose log·inspect artifact를 각각 업로드한다. readiness E2E는 고유 Compose stack에서 role 분리 PostgreSQL과 bootstrap API의 `/api/health`·`/api/ready`, Web proxy, API/Worker/Web revision label과 Worker process smoke를 검사한다. 같은 job은 빈 PostgreSQL service에서 `db:bootstrap-roles` → `db:initialize` → `db:migrate` → one-shot `auth:bootstrap` → preprovisioned API → `test:integration` 순으로 skip 0 실행한다. integration은 API/Worker runtime role의 two-tenant RLS, exact role topology/direct ACL startup assertion, 새 `016` auth helper ACL, `017` unknown public `SECURITY DEFINER` guard, `018` tenant-reference preflight/rollback, `019` global·public default-ACL migration rollback/runtime drift, 만료 started run recovery, 동시 Worker tick의 회사 advisory fence, 동일 run·계약·Agent lock 조건에서 Builder Runtime과 Reviewer verifier의 Issue/Agent lease 동시 갱신, 실행 중 Issue pause/cancel 뒤 늦은 결과 격리와 signal-aware Runtime abort·todo 재개, dependency cycle·동시 반대 edge와 `in_review`/`done` dependency 거부를 검사한다. 2026-08-31 격리 PostgreSQL/API verifier의 현재 결과는 38/38 pass, skip 0이다. 이 수치는 integration slice 결과이며, 이 설명 자체는 전체 quality/runner E2E gate 완료 선언이 아니다.

## 문서 동기화 규칙

| 변경 | 함께 갱신할 문서 |
|---|---|
| Endpoint, request, status | `API.md`, 관련 통합 테스트 |
| Table, column, migration | `DATA_MODEL.md`, `OPERATIONS.md` |
| Issue 실행 계약, checkout 예산/lease | `API.md`, `DATA_MODEL.md`, `OPERATIONS.md`, 관련 통합 테스트 |
| Runtime, runner generation, 환경변수 | `README.md`, `.env.example`, `OPERATIONS.md`, `ARCHITECTURE.md`, TaskContract |
| Worker 상태 전이·Reviewer provenance pin | `ARCHITECTURE.md`, `LOOP_ENGINEERING.md`, `API.md`, `DATA_MODEL.md`, TaskContract |
| DB role·Security Definer·default privilege·tenant FK/trigger | `SECURITY.md`, `ARCHITECTURE.md`, `LOOP_ENGINEERING.md`, `ROADMAP.md`, `DATA_MODEL.md`, `OPERATIONS.md`, 관련 격리 migration 테스트 |
| 권한·외부 도구·job 격리 | `SECURITY.md`, `ROADMAP.md`, 승인 정책 |
| 신규 기능/부채 | `ROADMAP.md` 상태와 완료 기준 |

문서 예시는 현재 코드로 실행 가능해야 한다. 미구현 설계는 반드시 `계획` 또는 `미구현`으로 표시하고 현재 동작처럼 서술하지 않는다.

## 코드 기준

- 외부 입력은 경계에서 Zod로 검증한다.
- TypeScript strict mode를 유지하고 `any` 대신 명시적 type을 사용한다.
- DB 상태 변경은 불변조건이 여러 query에 걸치면 transaction과 lock을 사용한다.
- 오류에는 비밀, prompt 전문, 인증 token을 포함하지 않는다.
- verifier artifact는 Project logical workspace가 있으면 그것을, 없으면 Issue 담당 Agent workspace 또는 slug 기반 기본 workspace 안의 일반 파일만 허용한다. criterion config는 안전한 상대 경로·source-controlled verifier key만 사용한다. Worker는 logical workspace와 criterion ID/key/digest·file artifact path만 batch로 보낸다. runner는 `current.v1.json`의 generation을 한 batch에 고정하고 canonical directory 해석, stage fingerprint, artifact `lstat`/`realpath`/manifest hash를 수행한다. persistent stager는 Builder batch의 전후 raw source/current pointer freshness를 비교한다. `in_review` 전이에는 Builder run의 original logical workspace·generation·workspace fingerprint가 필요하며 Reviewer는 현재 Agent/Project workspace를 다시 해석하지 않고 그 pin만 요청해야 한다. Worker에는 raw workspace mount가 없고 raw `workspace_path`만 남은 Runtime은 실행하지 않는다.
- generation publish 변경은 성공 generation과 atomic current pointer만 관찰 가능하고, 실패 publish가 기존 current pointer를 바꾸지 않으며, Reviewer가 새 current generation 대신 Builder pin을 사용하는 회귀 테스트를 포함한다. stager는 directory entry를 bounded iterator로 소비하고 entry·included byte·전체 deadline을 적용해야 하며, 상한·취소·stream copy 중 source-size 불일치에서 partial publishing tree를 정리한다. generation은 WORM evidence가 아니므로 보존·GC·quota 설계 없이 자동 삭제 기능을 추가하지 않는다.
- command verifier 변경은 image-owned harness가 workspace `npm run`/lifecycle script를 호출하지 않는지, 모든 batch의 fixed control-profile baseline/receipt가 exact target·generation·local verifier image ID에 결속되는지, candidate tsconfig/Vite config 및 protected verifier control-plane reference 변조가 negative fixture에서 fail-closed하는지, Docker job의 batch-stable image ID·empty entrypoint·selected read-only volume subpath·network·user·capability·resource limit inspect가 drift에서 fail-closed하는지, timeout 또는 supervisor 종료 뒤 **같은 deployment scope** job container가 남지 않는지를 회귀와 `npm run test:e2e:runner` 실제 Compose에서 확인한다. candidate evidence 변경은 Runtime/checkpoint/일반 API가 pin을 주입하지 못하고 Worker 내부 trusted receipt provider의 binding·scope 검증과 Builder/Reviewer exact target/image equality를 PostgreSQL/API integration으로 확인한다. orphan sweep은 stage volume·candidate volume과 stable supervisor ID로 파생한 v3 scope label이 같은 이전 job만 회수한다. Compose 기본값은 project별 volume/ID를 사용하며, custom volume 또는 Compose 밖 배포는 고유·안정적인 ID를 설정하고 같은 ID의 runner를 동시에 하나만 활성화해야 한다. v2 또는 scope-version 없는 legacy container는 자동 회수하지 않는다. Docker socket은 root supervisor TCB에만 허용하며 job/Worker에는 주지 않는다. local profile과 local image ID는 self-hosted control일 뿐 signed external image provenance나 제품 기능 coverage를 주장하지 않는다. Docker log rotation hash는 retained stream만 증명하므로 WORM/full-output evidence로 서술하지 않는다.
- 새 Issue API는 `executionContract`를 생략할 수 없고, 계약 변경은 새 revision으로만 기록한다. checkout 구현을 바꾸면 계약 누락·무결성 불일치·고위험·external action·도구 불일치·예산 초과에서 Runtime과 heartbeat run이 생기지 않는지 통합 테스트로 검증한다.
- 계약의 scope와 `allowedTools`는 현재 prompt/Worker 정책 입력이지 OS 권한 경계가 아니다. API 인증/RBAC와 logical workspace selection은 구현됐지만, filesystem sandbox, external-action idempotency·승인·accounting을 구현하기 전에는 이를 완전한 보안 통제로 주장하지 않는다.
- `016`~`019` 또는 bootstrap credential을 바꾸면 새 DB와 과거 migration upgrade 양쪽을 검증한다. 새 설치에서는 auth owner가 세 auth helper의 `PUBLIC EXECUTE`를 명시적으로 회수하고 init의 두 owner global default-ACL baseline이 runtime role에 자동 권한을 주지 않는지, upgrade에서는 `017`이 그 세 ACL만 좁게 수복하고 unknown public `SECURITY DEFINER`/ACL을 fail-closed하는지, `018`은 cross-tenant reference를 부분 schema 없이 중단하는지, `019`는 owner 외 grant 또는 grant option default ACL을 marker 없이 rollback하고 startup drift를 차단하는지를 격리 PostgreSQL에서 확인한다. 기존 volume의 명시 default-ACL drift는 자동 회수하지 않는다. `r2studio_bootstrap`은 persistent LOGIN credential이므로 existing tenant owner bootstrap 범위가 남아 있는 동안 live writer·production multi-tenant 기능을 추가하지 않는다.
- 외부 action tool은 위험 등급, idempotency key, dry-run, 승인, audit를 갖추기 전 추가하지 않는다.

## PR/Issue 완료 템플릿

```markdown
### 목표
- 해결할 문제와 비범위

### 수락 조건
- [ ] 기계적으로 검증 가능한 조건

### 변경
- 파일 또는 API별 핵심 변경

### 검증
- `명령`: PASS/FAIL과 핵심 출력

### 위험과 복구
- 알려진 제한, migration 영향, rollback 방법

### 다음 행동
- 리뷰 또는 후속 Issue
```

자율 작업은 [루프 엔지니어링 지침](LOOP_ENGINEERING.md)의 반복 예산과 종료 조건을 추가로 적용한다.
