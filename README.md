# R2Studio

R2Studio는 목표를 Issue로 분해하고 AI 직원이 제한된 실행 루프 안에서 작업한 뒤, 산출물과 검증 근거를 사람에게 인계하는 회사 운영 시스템이다. 대화 전문을 장기기억으로 취급하지 않고, 승인된 지식만 Wiki로 재사용한다.

> 현재 단계: `0.1.0` 내부 운영 프로토타입. Bearer 인증, 회사 membership 역할 검사, logical workspace/HTTP runtime egress 정책, 기본 redaction, Builder→Reviewer evidence 결속, `candidate_required` no-fallback gate, 그리고 API·Worker·migrator·bootstrap의 PostgreSQL role 분리, tenant RLS, tenant-qualified composite FK와 company ID가 없는 파생 테이블의 tenant-reference trigger가 구현되어 있다. API/Worker는 서로 다른 non-owner DB role을 쓰며, API request와 Worker tick은 transaction-local company context를 설정한다. `016`은 새 설치에서 auth owner로 전환한 뒤 세 auth helper의 `PUBLIC EXECUTE`를 명시적으로 회수하고, `017`은 이미 적용된 초기 `016`의 같은 ACL만 좁게 수복하면서 extension member를 포함한 allowlist 밖 public-schema `SECURITY DEFINER`를 fail-closed한다. `018`은 cross-tenant reference preflight를 통과한 뒤 composite FK/derived trigger를 설치한다. `019`은 `016`의 `IN SCHEMA public` default revoke가 global `PUBLIC EXECUTE` default를 상쇄하지 못한 결함을 보완해 schema/auth owner의 global·public default ACL에서 owner 외 grant 또는 grant option을 fail-closed한다. `020`은 001–019의 정적 trust anchor로 기존 migration checksum을 전환하고, 이후 이름·SHA-256을 같은 transaction에 기록하며 runner와 `/api/ready`가 artifact mismatch를 fail-closed한다. 새 volume init과 `db:bootstrap-roles`는 두 owner의 global baseline을 명시적으로 revoke하며, 기존 volume의 명시 default-ACL drift는 자동 회수하지 않고 migration·startup assertion이 중단한다. 기존 volume의 불명 membership·직접 ACL·unknown definer·default ACL·불일치 tenant reference는 `db:bootstrap-roles`, `016`~`019`, API·Worker·bootstrap startup assertion이 중단시키지만 자동 회수·수정하지 않는다. 전환 운영자는 서비스를 중지하고 복구 가능한 backup을 확인한 뒤 오류로 보고된 권한 또는 reference를 명시적으로 수정하고 legacy shared/superuser credential의 폐기·회전·격리를 승인해야 한다. `r2studio_bootstrap`은 one-shot container와 별개로 지속하는 LOGIN role이며, 그 credential은 기존 company ID를 대상으로 owner membership/token을 만들 수 있으므로 P1 범위에서 축소·회전·폐기 전까지 live writer와 production multi-tenant 사용의 blocker다. live candidate producer/provider wiring, candidate diff/review UI, source apply는 P0-4c 승인 대상이고, user-to-DB identity, 다중 회사 Worker dispatcher, `FORCE RLS` maintenance path, VM 격리, WORM evidence store, 프로덕션 관측성도 아직 구현되지 않았다.

## 핵심 실행 모델

```text
Goal → Project → Issue → Heartbeat Run → Checkpoint → Work Product
  ↑                                  ↓
  └──── 검증 결과에 따른 다음 반복 ────┘
                         ↓
                 Review / Human Gate
                         ↓
                 Approved Wiki Memory
```

- Worker는 기한이 된 직원을 선택하고, 해당 직원에게 할당된 실행 가능한 Issue를 원자적으로 checkout한다.
- 새 Issue는 scope, 허용 도구, 완료 산출 방식(`candidate_required | evidence_only`), 위험도, 반복·시간·비용 한도, 중단 조건, rollback, escalation owner를 담은 revision 실행 계약을 함께 생성한다. API 경로는 새 snapshot만 추가하고, Worker는 Runtime을 호출하거나 비용을 예약하기 전에 이 계약과 직원 정책을 검사한다.
- Runtime은 역할·업무·승인된 Wiki·승인된 Skill을 받아 구조화된 결과를 반환한다.
- Worker는 source-controlled criterion 계약을 trusted runner의 단일 verification batch로 요청하고, Runtime의 자기보고와 분리된 generation provenance 결과만 저장한다.
- Builder batch가 PASS한 완료 요청은 자동 `done`이 아니라 `in_review`로 전환되며, 그 Builder run의 exact resolved target(stage 또는 sealed candidate), original logical workspace·generation·workspace fingerprint, local verifier image ID를 Issue에 pin한다. `candidate_required`는 trusted provider의 sealed candidate receipt가 없으면 provider 부재 시 checkout 전, receipt 부재 시 completion에서 `blocked`되며 stage fallback을 허용하지 않는다. Reviewer는 자신의 현재 workspace 설정이나 raw source의 현재 상태가 아니라 이 exact target과 image ID에서 별도 batch를 재실행하고, 인증된 `owner` 또는 `reviewer`의 review action으로만 `done`이 된다.
- 근거가 없거나 blocker가 있으면 `blocked`로 전환되고 다음 행동을 checkpoint에 남긴다.
- 기억 후보는 근거와 신뢰도 검사를 통과해도 사람이 승인하기 전에는 Wiki 컨텍스트에 포함되지 않는다.

## 제공 기능

- PostgreSQL 기반 회사, 직원, Goal, Project, Issue, Legacy Task, Wiki, Skill, 승인, 실행 기록 영속화
- SHA-256 저장 Bearer token, 활성 principal/membership 선택, 회사·역할 기반 API 검사와 human actor audit 연결
- 빈 DB의 no-login schema/auth owner, one-shot migrator/bootstrap, API/Worker 최소 권한 DB role, Security Definer 인증 함수, tenant RLS, tenant-qualified composite FK와 derived-table tenant-reference trigger, 실제 two-tenant direct SQL 검증. `016`의 새 설치 ACL 회수와 `017`의 좁은 upgrade repair, allowlist 밖 public `SECURITY DEFINER`/ACL drift, `018` cross-tenant reference, `019` global·public default-ACL drift는 fail-closed하며, 기존 volume의 명시 grant는 자동 회수·수정하지 않음
- 직원별 heartbeat 주기, 런타임 제한, 월 예산 예약, 실행 잠금
- revision·SHA-256으로 식별하는 Issue 실행 계약 snapshot, checkout lease, 위험·도구·예산 사전 차단
- OpenAI Responses, Codex CLI, HTTP JSON, 결정론적 런타임
- Wiki 범위·태그·권위·만료·출처 기반 컨텍스트 선택
- criterion ID·revision·registry batch·artifact hash·runner generation 기반 완료 검증
- Issue 의존성 차단, checkpoint, work product, activity 기록
- 기억 후보 승인·반려 및 회사 Wiki 승격
- React 운영 대시보드와 Express REST API
- workspace root allowlist·`realpath` containment·symlink escape 거부와 HTTP Runtime exact-origin egress allowlist
- API/Worker/verifier 출력·오류·저장 payload의 best-effort secret redaction
- 순차 개선을 위한 루프 엔지니어링 운영 규약

대시보드에서 새 업무를 만들 때는 항상 실행 계약과 구조화된 criterion을 포함한 **Issue**를 생성한다. Criterion 입력은 명령 verifier에 `id | 설명 | key`, 파일 verifier에 `id | 설명 | workspace.file.v1 | artifactPath` 형식을 사용하며, 등록되지 않은 verifier·경로 탈출·중복 ID는 API 호출 전에 거부한다. 새 Issue form은 코드 변경이 receipt 없이 완료되는 것을 막기 위해 `후보 변경 필수`(`candidate_required`)를 기본값으로 제시하고, 조사·분석 업무에는 `변경 증거 비필수`(`evidence_only`)를 명시적으로 선택할 수 있다. v1 계약은 `레거시 계약 · 후보 요구 미기록`으로 표시되며 새 revision을 저장할 때 mode를 정해야 한다. 기본 Worker에는 live provider가 없으므로 `candidate_required`는 현재 정상적으로 `candidate_receipt_provider_unavailable`으로 차단된다. Legacy Task는 기존 기록 호환을 위한 읽기 전용 목록으로만 표시하며, 신규 Task 생성 UI는 제공하지 않는다. `todo | blocked | failed` Issue는 owner/operator가 수락 기준 또는 실행 계약을 새 revision으로 저장할 수 있고, 변경 사유와 다음 검증 방법을 남겨야 한다. 저장 뒤 최신 상태를 다시 읽은 뒤에만 재개할 수 있다. Legacy Task의 자동 이관은 수락 조건과 실행 계약을 추측할 수 없으므로 별도 운영 결정으로 남아 있다.

## 빠른 시작

필수 조건은 Docker Desktop/OrbStack 또는 Node.js 25와 PostgreSQL 17이다.

```bash
cp .env.example .env
export R2STUDIO_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export R2STUDIO_BUILD_REVISION="local-$(git rev-parse --short HEAD)"
export R2STUDIO_EXPECTED_BUILD_REVISION="$R2STUDIO_BUILD_REVISION"
docker compose up --build
```

- 대시보드: `http://127.0.0.1:5174` (`R2STUDIO_WEB_PORT`로 변경 가능)
- API 요청: `Authorization: Bearer $R2STUDIO_BOOTSTRAP_TOKEN`
- API liveness: `http://127.0.0.1:3001/api/health`
- API deployment readiness: `http://127.0.0.1:3001/api/ready`

Compose는 `R2STUDIO_AUTH_MODE`가 없을 때 `bootstrap` mode로 기동하므로 이 경우 유효한 `R2STUDIO_BOOTSTRAP_TOKEN`이 필수다. 이미 active 인증 주체를 provision한 배포는 `R2STUDIO_AUTH_MODE=preprovisioned`으로 override하고 bootstrap token을 비워야 한다. `R2STUDIO_BUILD_REVISION`은 이미지에 bake되고 OCI `org.opencontainers.image.revision` label에도 기록되며, `R2STUDIO_EXPECTED_BUILD_REVISION`은 API가 받아야 할 release revision이다. `development-unverified` 또는 두 revision의 불일치는 `/api/ready`를 `503`으로 남긴다. `200`인 `/api/ready`는 API의 migration·인증·revision 조건만 뜻하며 Worker scheduler, Runtime, runner profile 또는 live candidate provider의 준비 상태는 뜻하지 않는다.

새 Compose volume은 init 단계에서 runtime role·schema owner·baseline data와 두 owner의 global default-ACL baseline을 만들고, one-shot `migrate`와 `bootstrap`이 완료된 뒤에만 API를 시작한다. API와 Worker image는 migration을 실행하지 않는다. 기존 volume은 서비스 중지와 복구 가능한 backup 뒤에 break-glass admin DSN으로 `npm run db:bootstrap-roles`를 실행해 role/ownership 전환을 준비한다. bootstrap과 `016`~`019` preflight, API·Worker·bootstrap startup assertion은 허용되지 않은 membership/direct ACL, allowlist 밖 public `SECURITY DEFINER`, global·public default ACL, cross-tenant reference drift를 fail-closed로 중단하지만 자동 revoke·수정하지 않는다. 특히 `016`의 schema-scoped default revoke만으로는 global function default를 상쇄할 수 없으므로 `019` 전환 오류는 해당 default privilege를 운영자가 명시적으로 회수한 뒤에만 재시도한다. 오류가 나면 운영자가 권한 또는 reference를 검토·명시적으로 수정하고 legacy shared/superuser credential의 폐기·회전·격리를 승인한 뒤 재실행해야 한다. `r2studio_bootstrap` LOGIN credential은 one-shot service 종료만으로 비활성화되지 않으며, 기존 tenant에 owner token을 만들 수 있는 P1 위험이 남아 있다. 이 credential의 범위 축소·회전·폐기 전에는 live writer나 production multi-tenant 사용을 열지 않는다. 구체적인 순서와 rollback은 [운영 가이드](docs/OPERATIONS.md#postgresql-role-전환)를 따른다.

`R2STUDIO_POSTGRES_PORT`, `R2STUDIO_API_PORT`, `R2STUDIO_WEB_PORT`를 unset하면 각각 `5432`, `3001`, `5174`의 loopback port를 유지한다. 변수를 명시적으로 빈 값으로 두면 Docker가 임시 host port를 배정하므로 병렬 E2E/일회성 stack에 쓸 수 있지만, 위의 고정 URL은 더 이상 유효하지 않다. 이 경우 `docker compose port postgres 5432`, `docker compose port api 3001`, `docker compose port web 5173`로 실제 port를 확인한다.

```bash
curl --fail \
  -H "Authorization: Bearer $R2STUDIO_BOOTSTRAP_TOKEN" \
  http://127.0.0.1:3001/api/goals
```

대시보드는 Bearer token과 선택적인 회사 ID를 브라우저 `sessionStorage`에만 보관하고 API 요청에 전송한다. owner는 Agent 정책에서 기본 또는 명시적 logical workspace를 설정할 수 있고, operator/owner는 Project 생성 때 `{ rootKey, relativePath }`를 지정할 수 있다. Compose 기본값은 현재 저장소를 **network 없는 `runner-stage`만** `projects/default` source로 읽으므로, Project에는 `rootKey: "projects"`, `relativePath: "default"`를 사용할 수 있다. Agent source는 `R2STUDIO_RUNNER_STAGE_AGENT_SOURCE_HOST_PATH`, Project source는 `R2STUDIO_PROJECT_WORKSPACE_HOST_PATH`로 각각 하나의 trusted directory만 지정한다.

`codex_cli`, `npm.*.v1`, `workspace.file.v1` verifier는 Worker 내부에서 실행되지 않는다. `runner` Compose profile은 기본 비활성이며 authenticated health/capability probe와 고정 `verification_batch`를 제공한다. Worker는 raw workspace를 mount·resolve·fingerprint·artifact capture하지 않고 logical workspace, criterion ID/key/definition digest와 `workspace.file.v1`의 안전한 `artifactPath`만 보낸다. raw Agent/Project source는 network 없는 trusted `runner-stage`만 읽고, stager는 sanitized tree를 `generations/<uuid>`에 publish한 뒤 `current.v1.json` pointer를 원자적으로 바꾼다. snapshot은 기본적으로 탐색한 directory entry 50,000개(제외 경로 이름 포함), 포함된 일반 파일 512 MiB, 시작부터 30초를 넘기면 fail-closed하며 기존 pointer를 유지한다. Docker socket을 가진 root `runner` supervisor는 이 named volume을 read-only로 받고 batch 하나가 시작할 때 generation 하나와 `R2STUDIO_RUNNER_JOB_IMAGE`의 local Docker image ID를 고정한다. baseline과 모든 command criterion은 같은 image ID를 사용하며, response `environmentFingerprint.verifierImageDigest`에는 그 64자리 SHA-256 값이 남는다. 각 command criterion은 UID 10002, `network=none`, read-only root filesystem, capability 없음, selected generation subpath 하나만 `/input:ro`로 mount한 disposable Docker job에서 실행한다. supervisor는 image `ENTRYPOINT`를 비워 image-owned watchdog·harness만 실행하고, watchdog은 verifier timeout보다 5초 늦게 같은 UID의 job process에 TERM을 보낸 뒤 5초 뒤 KILL한다. image-owned harness는 `npm run`이나 workspace lifecycle script를 호출하지 않고 typecheck/test/build mode를 선택한다. `workspace.file.v1`은 execution이 아닌 read-only 검증이므로 trusted supervisor에서 직접 수행한다. runner가 workspace fingerprint·generation metadata·환경 fingerprint·manifest hash를 계산하고 registry key/digest/고정 timeout과 image lock digest를 대조한 뒤 evidence를 반환한다. 시작하려면 32 byte 이상 token과 Worker URL을 함께 명시한다.

P0-4a/4b.0 candidate primitive는 pinned input generation을 별도 `runner_candidate_workspace` volume에 복사하고, 이미지 소유 fixture가 만든 변경만 scope·민감 경로·symlink·크기 검사 뒤 `candidate.v2.json` manifest로 seal한다. manifest와 candidate content digest에는 Issue ID, heartbeat run ID, 실행 계약 revision/digest가 포함되고 exact pin에는 manifest SHA-256도 포함된다. P0-4b.1의 `verification_batch`는 strict `verificationTarget` union으로 `current_stage`, full stage pin, full sealed candidate pin을 구분한다. candidate target은 full pin을 재검사한 뒤 candidate volume의 `candidates/<executionId>/workspace` 하나만 Docker verifier job에 `/input:ro`로 전달하며, current pointer fallback이나 stage volume 동시 mount를 허용하지 않는다. harness는 sealed input mount를 바꾸지 않고 private tmpfs scratch로 복사한 뒤 owner-writable mode로 정규화해 toolchain을 실행한다. 응답은 실제 해석한 stage pin 또는 candidate pin을 `resolvedVerificationTarget`으로 반환하고 freshness는 `current_stage`에만 적용한다. P0-4b.2에서 Worker는 생성자에 직접 주입된 `TrustedCandidateReceiptProvider`가 반환한 full receipt만 소비한다. Runtime 결과, checkpoint, 일반 API에는 candidate execution ID나 pin 필드가 없고, Worker는 Issue·Builder heartbeat·실행 계약 binding, logical workspace, 정규화한 contract scope hash를 다시 확인한 뒤 exact candidate target을 batch로 보낸다. candidate full pin과 local verifier image ID는 Builder/Reviewer DB evidence와 review source에 함께 저장되며 Reviewer는 같은 target·image ID를 재실행해야 한다. `candidate_required`에서 provider가 없으면 checkout은 `candidate_receipt_provider_unavailable`, completion receipt가 없으면 `candidate_receipt_missing`으로 `blocked`되고 current-stage fallback은 없다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 쓴다. receipt가 malformed·foreign·tampered·partial이거나 batch/image가 일치하지 않으면 `in_review`를 열지 않는다. 이 consumer/evidence/no-fallback slice는 공개 receipt endpoint, candidate writer, candidate diff/review UI, `codex` capability, source 반영을 만들지 않는다. 기본 Worker에는 live receipt provider가 없으며 그 producer wiring은 P0-4c 승인 후 작업이다. 기존 `candidate.v1.json`은 의도적으로 재해석하지 않으며 후보를 재발행해야 한다.

모든 `verification_batch`는 요청 criterion과 관계없이 먼저 `npm.typecheck.v1` control-plane baseline을 실행한다. profile `r2studio.project.v1`은 source `tsconfig` 대신 image-owned compiler config와 baked reference suite를 사용하며, response에는 `controlProfile`과 실제 baseline PASS receipt가 포함된다. `npm.build.v1`은 고정 Vite config·`web/src/main.tsx` entry를 사용하고, `npm.test.v1`은 profile suite를 먼저 실행한 뒤 candidate test corpus를 기능 신호로 실행한다.

```bash
export R2STUDIO_RUNNER_TOKEN="$(openssl rand -hex 32)"
export R2STUDIO_RUNNER_URL=http://runner:3002
docker compose --profile runner up -d --build --force-recreate runner-stage runner-job-image runner worker
```

기존 Worker가 있으면 위 명령처럼 `worker`를 함께 recreate해야 새 URL/token 환경을 받는다. runner가 `ready=false`, 도달 불가, 인증 실패, registry digest 불일치이거나 필요한 capability를 광고하지 않으면 Worker는 heartbeat run·lease·비용 예약 전에 `isolated_runner_unavailable`으로 차단한다. bundled runner의 `ready=true`는 persistent stager의 lightweight control-socket probe까지 성공한 경우에만 나온다. stager 또는 UDS가 사라지면 health가 capability를 비우므로 Worker preflight가 batch 실행 전에 차단한다. URL과 token을 모두 설정한 Worker는 기동 race를 피하려고 최대 `R2STUDIO_RUNNER_STARTUP_WAIT_MS` 동안 ready health만 기다리며(Compose 기본 60초), timeout이면 Issue를 임의로 blocked로 만들지 않고 non-zero 종료한다. 이 checkpoint에는 Codex capability가 없으므로 `codex_cli` Agent는 의도적으로 차단된다. candidate volume readiness와 P0-4b.1 runner verifier route는 provider credential·egress·실행 권한을 뜻하지 않는다. P0-4b.2의 receipt consumer는 내부 생성자 주입 경로에만 있고, health capability나 공개 HTTP operation으로 candidate receipt를 제공하지 않는다. 따라서 현재 `candidate_required`를 실제로 실행 가능하게 만들려면 P0-4c 승인과 provider wiring이 별도로 필요하다.

stage는 자동 동기화되지 않는다. `runner-stage`는 시작 때 새 sanitized generation을 `.publishing/<uuid>`에 완성한 뒤 `generations/<uuid>`로 publish하고 `current.v1.json` pointer를 원자적으로 교체한다. 전체 snapshot에는 directory entry 50,000개·포함 regular file 512 MiB·30초 상한이 적용되며, streaming copy 중 deadline/취소·상한 초과가 나면 partial publishing tree를 제거하고 기존 pointer를 그대로 남긴다. 이전 generation은 삭제하지 않으므로 이미 pin된 Reviewer가 같은 bytes를 다시 읽을 수 있다. Builder batch는 current-stage branch에서만 현재 pointer와 raw source/current generation workspace fingerprint가 시작·종료 모두 일치할 때 성공하고, pointer 또는 source 변경은 `422`로 fail-closed 한다. candidate branch는 sealed full pin을 historical evidence로 재검사하며 current pointer로 fallback하지 않는다. Reviewer batch는 Builder가 저장한 exact resolved target, original logical workspace·generation ID/content SHA-256·stage format·workspace fingerprint, control profile 네 필드, local verifier image ID를 request pin으로 보내며, Reviewer의 현재 workspace 설정과 raw source freshness를 재검사하지 않는다. pin이 없거나 무효인 기존 `in_review` Issue는 Reviewer checkout에서 `review_generation_pin_missing`으로 `blocked`되고, approve도 `409`으로 거부된다. 시작 시 stale socket inode를 제거하고 Compose healthcheck는 실제 lightweight probe 응답을 확인한다. socket은 최대 8개 연결, source hash 검사는 1개 실행·2개 대기로 제한되며 read/check deadline을 넘거나 과부하가 나면 runner batch는 `422`로 fail-closed 한다. 변경 반영과 안전한 재publish 절차는 [운영 가이드](docs/OPERATIONS.md#command-verifier-runner)를 따른다. raw source는 publish 중 path 교체가 없는 operator-owned trusted tree여야 하며 concurrent symlink replacement TOCTOU는 남아 있다. generation directory는 runner 관점의 append-only provenance이지 host tamper-proof/WORM evidence가 아니며, 자동 GC·retention·quota도 없다. excluded file 변경은 fingerprint 대상이 아니며 `workspace.file.v1` artifact도 sanitized stage 안에 있어야 하므로 제외된 경로는 완료 근거가 될 수 없다. 현재 exclusion 목록은 secret scanner가 아니므로 알려지지 않은 이름의 비밀을 workspace에 두면 안 된다. profile은 필수 파일·source root·허용 확장자, HTML shell 및 현재 verifier registry/Worker verifier reference만 좁게 검사한다. candidate `tsconfig`과 Vite config로 typecheck/build 의미를 축소하는 우회는 막지만, candidate test의 skip·약한 assertion은 기능 test 자체의 약화일 뿐 profile evidence가 아니다. Builder와 Reviewer evidence에는 각 baseline receipt가 자기 generation/workspace fingerprint·exact target·local verifier image ID에 결속되어 저장된다. local Compose control-plane image는 같은 repository build context에서 만들어지므로 이 profile은 `self_hosted_untrusted`이며 독립 evaluator가 아니다. job receipt는 우발적인 asset 불일치를 검출할 뿐 악성 image를 막지 못한다. tenant RLS는 이미 회사 row boundary에 적용되지만, VM backend, per-agent volume, credential/egress broker, immutable evidence store, 서명된 외부 image provenance가 완료되기 전에는 전체 Runtime의 physical isolation 또는 독립 평가를 주장하지 않는다. `sessionStorage` 보관은 운영 secret manager나 SSO를 대체하지 않는다.

로컬 개발:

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
DATABASE_URL="$R2STUDIO_BOOTSTRAP_DATABASE_URL" R2STUDIO_AUTH_MODE=bootstrap R2STUDIO_BOOTSTRAP_TOKEN="$R2STUDIO_BOOTSTRAP_TOKEN" npm run auth:bootstrap
npm run dev
```

실제 모델 없이 scheduler·DB 상태 저장만 확인하려면 직원의 `runtimeType`을 `deterministic`으로 지정한다. 이 Runtime은 산출물을 만들거나 verifier PASS를 만들어 완료 흐름을 통과하지 않는다. 실제 실행과 검토에는 workspace와 실제 Runtime을 준비해야 한다. 설정은 [운영 가이드](docs/OPERATIONS.md#런타임-설정)를 따른다.

## 검증

```bash
npm run typecheck
npm test
npm run build
docker compose config --quiet
npm run test:e2e:runner
npm run test:e2e:compose-ready
```

PostgreSQL과 API를 실행한 상태에서는 다음 통합 검증을 추가한다.

```bash
npm run test:integration
```

`test:e2e:runner`는 고유 Compose project·stage/candidate volume·job image·supervisor ID와 임시 candidate source를 만들고 실제 `verification_batch`, runner/runner-stage/runner-job OCI revision label과 batch 시작에 고정한 runner/anchor/sandbox local image ID binding, 실행 중 Docker inspect, artifact-only baseline 실패, full sealed candidate pin의 exact `candidates/<executionId>/workspace` read-only mount, 같은 v3 scope에서 own orphan 회수, 다른 supervisor ID와 scope-version 없는 legacy orphan sentinel 보존, cleanup을 검증한다. `test:e2e:compose-ready`는 별도 Compose project에서 role 분리 PostgreSQL·migrate·bootstrap·API·Worker·Web을 빌드해 bootstrap 인증, `/api/health`와 `/api/ready`, Web proxy, API/Worker/Web OCI revision label, Worker container 실행 상태를 확인하고 자원을 정리한다. GitHub Actions는 빈 PostgreSQL에서 role bootstrap → `db:initialize` → migrate → one-shot auth bootstrap → API role 기동 → two-tenant RLS integration을 skip 없이 실행한다. Docker daemon 부재는 skip이 아니라 실패다. 이 경계는 same-repository image build의 `self_hosted_untrusted` provenance 한계를 해소하지는 않는다.

## 문서 지도

| 문서 | 대상 | 내용 |
|---|---|---|
| [아키텍처](docs/ARCHITECTURE.md) | 설계자 | 컴포넌트, 경계, 실행·기억 흐름, 현재 제약 |
| [API](docs/API.md) | 클라이언트 개발자 | endpoint, 입력 계약, 상태·오류 규칙 |
| [데이터 모델](docs/DATA_MODEL.md) | 백엔드/운영자 | 테이블 관계, 불변조건, 마이그레이션 |
| [운영 가이드](docs/OPERATIONS.md) | 운영자 | 기동, 런타임, 예산, 장애 대응, 백업 |
| [개발 가이드](docs/DEVELOPMENT.md) | 기여자 | 변경 절차, 테스트, 문서 동기화 기준 |
| [루프 엔지니어링](docs/LOOP_ENGINEERING.md) | 에이전트/설계자 | 반복 실행 계약, 종료·정체·승인·평가 규칙 |
| [구현 로드맵](docs/ROADMAP.md) | 제품/기술 책임자 | 구현 필요 항목, 우선순위, 완료 정의 |
| [개선 실행 계획](docs/IMPROVEMENT_PLAN.md) | 개발·운영 책임자 | 확인된 약점, 단계별 수락 조건, verifier, rollback |
| [보안 모델](docs/SECURITY.md) | 운영/보안 담당자 | 신뢰 경계, 위협, 배포 전 필수 통제 |
| [TaskContract v0.1](docs/TASK_CONTRACT_V0.1.md) | Runtime 구현자 | 구조화된 업무 결과 계약 |
| [Paperclip 참조](docs/PAPERCLIP_ADOPTION.md) | 설계자 | 채택한 도메인 경계와 출처 |

## 저장소 구조

```text
db/migrations/       순차 PostgreSQL 마이그레이션
db/seed.sql          기본 회사, 직원, 정책 Wiki
scripts/initialize-db.ts fresh DB의 001 schema와 baseline seed를 원자적으로 적용하는 wrapper
scripts/bootstrap-db-roles.ts 기존 volume의 role/ownership 전환 및 topology/direct ACL fail-closed preflight wrapper
docs/                설계·운영·개발 문서
runtime/             직원별 workspace 예시와 실행 상태
schemas/             Runtime JSON Schema
src/server/          Express API, DB 연결, 마이그레이션 실행기
src/worker/          scheduler, runtime adapter, prompt, workspace policy
src/shared/          source-controlled verifier registry와 runner 공용 계약
test/                단위·통합 테스트
web/                 React/Vite 운영 대시보드
```

## 현재 범위와 비범위

현재 구현은 내부 프로토타입용이다. 다음 기능은 제공하지 않는다.

- OIDC/외부 identity provider, user-to-DB identity, 다중 회사 Worker dispatcher, `FORCE RLS`용 controlled maintenance path, bootstrap LOGIN credential의 tenant 범위 축소·회전·폐기
- 실제 candidate producer/provider wiring과 Codex의 credential/egress broker(P0-4c 승인 대상), candidate diff/review UI, source apply, 모든 Runtime을 위한 VM backend, per-agent volume과 전체 physical isolation
- WORM evidence store, generation 자동 GC·retention·quota, source descriptor traversal 기반 TOCTOU 방어
- 외부 발송·배포·결제·삭제 도구
- 공급자 실제 청구액 정산
- 분산 scheduler, queue, 고가용성
- 자동 rollback, backup scheduler, telemetry backend
- OpenAPI 자동 생성과 SDK

Project/Agent workspace는 raw 절대 경로 대신 `{ rootKey, relativePath }`로 저장한다. Worker는 이 reference의 형식만 fail-closed로 검사하고, physical directory·`realpath` containment·symlink escape는 source를 가진 trusted runner가 선택한 generation root에서 판정한다. HTTP Runtime도 `R2STUDIO_HTTP_RUNTIME_ORIGINS`의 exact HTTPS origin만 호출하고 redirect를 따르지 않는다. generation pin은 Builder와 Reviewer가 같은 staged contents를 보게 하지만, 모든 Runtime의 물리적 sandbox, DNS 수준 egress 검증, DB 쓰기 권한 분리, immutable evidence store를 대체하지 않는다. 실행 계약 `scope` 역시 Runtime prompt/checkpoint 정책으로 남아 있다.

구현 순서는 [로드맵](docs/ROADMAP.md)을 기준으로 하며, 자율 반복 작업은 [루프 엔지니어링 규약](docs/LOOP_ENGINEERING.md)을 반드시 적용한다.
