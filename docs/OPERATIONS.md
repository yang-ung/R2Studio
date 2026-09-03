# 운영 가이드

## 운영 전제

현재 버전은 내부 운영 프로토타입이다. API와 Worker는 서로 다른 non-owner PostgreSQL login role을 사용하며, tenant table에는 RLS와 tenant-qualified FK/derived-reference trigger가 적용된다. schema/auth owner의 global·public default ACL은 owner 외 grant 또는 grant option을 허용하지 않는다. API request는 인증된 company ID를 transaction-local context로 설정하고, Worker는 `session_user`에 매핑된 기본 회사만 접근한다. auth table은 runtime role에 직접 노출하지 않고 Security Definer 함수로만 읽거나 bootstrap한다. API는 default-deny CORS와 process-local socket-peer rate limit을 갖지만, user-to-DB identity, 다중 회사 Worker dispatcher, OIDC, distributed edge limiter, live candidate producer/provider, 모든 적대적 Runtime의 physical isolation은 아직 없다. API와 PostgreSQL을 공용 인터넷에 노출하지 않는다. 실제 업무 전 [보안 모델](SECURITY.md)의 현재 제약을 확인한다.

개발 Compose는 `R2STUDIO_POSTGRES_PORT`, `R2STUDIO_API_PORT`, `R2STUDIO_WEB_PORT`가 unset이면 PostgreSQL과 API를 각각 `127.0.0.1:5432`, `127.0.0.1:3001`에, Web을 `127.0.0.1:5174`에만 바인딩한다. 이 변수를 명시적으로 빈 값으로 설정하면 Docker가 해당 service의 임시 loopback host port를 배정한다. 이는 병렬 E2E/일회성 stack에 유용하지만 고정 URL을 잃으므로 `docker compose port <service> <container-port>`로 실제 endpoint를 확인해야 한다. `postgres` admin DSN은 Compose 내부 API/Worker에 전달하지 않는다. host의 admin 접속은 RLS를 우회할 수 있으므로 role provisioning·backup·복구에만 사용한다.

Compose API는 `${R2STUDIO_PROJECT_WORKSPACE_HOST_PATH:-./runtime/projects}`를 `/app/runtime/projects`에 read-write로 mount한다. API는 Project 생성 때 allowlisted logical workspace 아래의 디렉터리만 준비하며, 이 mount는 API가 만든 Project를 `runner-stage`의 read-only source와 공유한다. runtime 전체나 사용자 home을 이 값으로 지정하지 않는다.

`studio.rsquared.kr`을 Cloudflare Tunnel로 개발 Web 서비스에 연결할 때는 Tunnel ingress를 loopback Web port로 향하게 하고, Vite의 `server.allowedHosts`에 정확한 hostname을 추가한다. 이 설정은 개발 preview 공개용이며 API 인증과 bootstrap token 관리 정책을 완화하지 않는다.

Cloudflare cache rule이 Vite의 `/src/*.css` 개발 자산을 강제 캐시하는 preview에서는 스타일 import에 release query key를 넣어 새 Web 배포가 기존 CSS를 재사용하지 않게 한다. Web source나 CSS를 바꿀 때 이 key를 갱신하거나 해당 cache rule을 bypass해야 하며, 그렇지 않으면 container 교체만으로 외부 브라우저 화면이 갱신되지 않을 수 있다.

Compose의 API CORS 기본 allowlist는 external preview origin인 `https://studio.rsquared.kr`이다. Web의 `/api` proxy는 browser `Origin` header를 API에 전달하지 않으므로 same-origin 요청은 이 allowlist에 넣지 않는다. 별도 배포에서 API를 browser가 직접 호출해야 하면 `R2STUDIO_API_CORS_ALLOWED_ORIGINS`를 해당 HTTPS origin의 쉼표 구분 목록으로 명시해 override한다.

외부 preview의 단순 비밀번호 로그인은 API container에만 `R2STUDIO_WEB_PASSWORD`와 `R2STUDIO_WEB_SESSION_TOKEN`을 함께 주입한다. 성공 시 API는 session token을 응답 본문이나 Web JavaScript에 넣지 않고 12시간 HttpOnly·SameSite=Lax `/api` cookie로 설정한다. session token은 최소 권한 principal 전용 token을 사용하고, bootstrap owner token 재사용은 로컬 단기 preview 외에는 허용하지 않는다.

Web은 `/login`을 인증 전용 경로로 사용한다. 대시보드 `/`는 세션 확인에 실패하면 이 경로로 이동하며, 비밀번호 입력 폼을 데이터 로딩 fallback으로 재사용하지 않는다. 따라서 대시보드의 polling·refresh 중에는 로그인 폼이 나타나지 않는다.

## 최초 기동

```bash
cp .env.example .env
export R2STUDIO_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export R2STUDIO_BUILD_REVISION="local-$(git rev-parse --short HEAD)"
export R2STUDIO_EXPECTED_BUILD_REVISION="$R2STUDIO_BUILD_REVISION"
docker compose up --build
```

상태 확인:

```bash
docker compose ps
curl --fail http://127.0.0.1:3001/api/health
curl --fail http://127.0.0.1:3001/api/ready
curl --fail \
  -H "Authorization: Bearer $R2STUDIO_BOOTSTRAP_TOKEN" \
  http://127.0.0.1:3001/api/goals
curl --fail http://127.0.0.1:5174
```

Compose는 `R2STUDIO_AUTH_MODE`가 없을 때 `bootstrap` mode를 기본으로 쓴다. 이 mode에서 `R2STUDIO_BOOTSTRAP_TOKEN`은 필수이며 API 시작 시 `bootstrap_access_binding`과 정확히 일치하는 principal, membership, token만 만든다. fresh volume은 default company의 `local-owner`/`Local Owner`/`human`/`owner`/`bootstrap` binding을 설치한다. 기존 custom tenant volume은 binding을 자동 추정하지 않으므로 아래 superuser 절차를 먼저 수행해야 한다. 활성 bootstrap identity에서 값이 바뀌면 같은 bootstrap label의 이전 **활성** token만 revoke된다. `disabled` principal/membership, `revoked` 또는 만료된 현재 bootstrap token을 발견하면 재기동으로 복구하지 않고 API 시작을 중단한다. Web 대시보드는 Bearer token과 선택적인 회사 ID를 브라우저 `sessionStorage`에만 보관하고 요청에 전송한다. owner는 Agent 정책에서 logical workspace를 지정하거나 기본 workspace로 전환할 수 있고, owner/operator는 Project 생성 때 logical workspace를 설정할 수 있다. 브라우저 session storage는 운영 token lifecycle이나 SSO를 대체하지 않는다.

새 Compose volume의 순서는 `postgres(role/init) → migrate(r2studio_migrator) → bootstrap(r2studio_bootstrap) → api(r2studio_api)`이며, Worker는 migration 완료 뒤 `r2studio_worker`로 시작한다. API/Worker image는 DDL을 실행하지 않는다. `bootstrap`은 one-shot job이고 preprovisioned mode에서는 auth write 없이 종료한다.

## API readiness와 release revision

직접 API process는 `R2STUDIO_AUTH_MODE=bootstrap | preprovisioned`가 없거나 유효하지 않으면 시작하지 않는다. Compose는 이 값이 없을 때 `bootstrap`을 주입하고, `R2STUDIO_AUTH_MODE=preprovisioned` override도 지원한다. `bootstrap`은 비어 있지 않은 단일 opaque `R2STUDIO_BOOTSTRAP_TOKEN`을 요구한다. `preprovisioned`는 bootstrap token을 비우거나 unset해야 하며, DB에 미리 만든 active access token·principal·membership을 사용한다. preprovisioned API는 시작할 수 있어도 usable 인증 주체가 없으면 `/api/ready`가 `503`이다.

| Endpoint | `200`이 뜻하는 범위 | 포함하지 않는 범위 |
|---|---|---|
| `/api/health` | API가 PostgreSQL에 `SELECT 1`을 수행할 수 있음 | migration 집합, usable 인증, release revision, Worker, runner |
| `/api/ready` | migration **파일명·SHA-256 checksum** manifest와 DB 적용 값의 exact match, bootstrap mode의 현재 token 또는 preprovisioned mode의 active API token/principal/membership, 기대 revision과 API build revision의 match, non-`development-unverified` revision | Worker scheduler/lease recovery, Runtime credential·egress, runner health/profile, candidate provider/writer |
| Worker `127.0.0.1:3003/health` | Worker process가 listener를 유지 중임 | runner preflight, scheduler 시작, tick 성공 |
| Worker `127.0.0.1:3003/ready` | runner preflight 뒤 scheduler가 시작되고 마지막 heartbeat tick이 성공함 | durable instance, Runtime abort, candidate provider/writer |

Docker build의 `R2STUDIO_BUILD_REVISION`은 API·Worker·Web·trusted runner/runner-stage image의 runtime 환경과 모든 target image의 OCI `org.opencontainers.image.revision` label에 bake된다. `runner-job`은 closed-set sandbox 환경을 보존하기 위해 runtime 환경변수 없이 label만 가진다. API의 `R2STUDIO_EXPECTED_BUILD_REVISION`은 release controller가 기대하는 값이며 없거나 bake된 값과 다르면 `/api/ready`는 `503`이다. Compose API healthcheck는 `/api/ready`를 사용하고 Web은 그 healthcheck가 통과한 뒤 시작한다. Worker는 loopback 전용 `/health`와 `/ready`를 별도로 제공하고 Compose는 `/ready`를 healthcheck로 사용한다. `/ready`는 runner preflight, scheduler 시작, 마지막 tick 성공이 모두 필요하며 tick 실패 뒤 다음 성공까지 `503`이다. API ready를 Worker/runner readiness로 사용해서는 안 된다.

기본 직원:

- Ada / CTO: seed 기준 `openai_responses`
- Lin / Builder: seed 기준 `codex_cli`
- Quinn / Reviewer: seed 기준 `codex_cli`

실제 credential과 workspace를 준비하기 전에는 API 또는 대시보드에서 `deterministic`으로 바꿔 흐름만 검증한다.

## 환경변수

| 변수 | 대상 | 기본/필수 | 설명 |
|---|---|---|---|
| `DATABASE_URL` | 각 실행 process | process별 필수 | 실제 접속 DSN. npm script는 아래 전용 DSN을 우선 선택한다. admin DSN을 API/Worker에 넣지 않는다. |
| `R2STUDIO_DATABASE_ADMIN_URL` | `db:bootstrap-roles` | 기존 volume 전환 시 필수 | break-glass superuser DSN. role 생성·public application object ownership 전환·복구에만 사용하며 runtime container에 주입하지 않는다. 불명 membership/direct ACL과 명시 default-ACL drift는 자동 회수하지 않고 bootstrap·016·019·startup assertion이 fail-closed하므로, 운영자 승인된 명시적 권한 회수에만 사용한다. |
| `R2STUDIO_MIGRATOR_DATABASE_URL` | `db:initialize`, `db:migrate`, `db:seed`, Compose migrate | 필수 | `r2studio_migrator` login DSN. migration 동안에만 `r2studio_schema_owner`를 `SET ROLE`한다. |
| `R2STUDIO_API_DATABASE_URL` | API, integration verifier | 필수 | `r2studio_api` login DSN. table owner, superuser, BYPASSRLS, auth table direct grant가 아니어야 한다. |
| `R2STUDIO_WORKER_DATABASE_URL` | Worker, integration verifier | 필수 | `r2studio_worker` login DSN. service identity mapping이 허용한 기본 회사만 RLS로 접근한다. |
| `R2STUDIO_BOOTSTRAP_DATABASE_URL` | `auth:bootstrap`, Compose bootstrap | bootstrap mode에서 필수 | `r2studio_bootstrap` one-shot login DSN. bootstrap Security Definer 함수만 실행한다. |
| `PORT` | API | `3001` | HTTP port |
| `R2STUDIO_POSTGRES_PORT` | PostgreSQL Compose host | unset 시 `5432` | loopback host port. 명시적 빈 값이면 Docker가 임시 host port를 배정하므로 고정 DSN 대신 `docker compose port postgres 5432`로 확인한다. |
| `R2STUDIO_API_PORT` | API Compose host | unset 시 `3001` | loopback host port. 명시적 빈 값이면 Docker가 임시 host port를 배정하므로 `docker compose port api 3001`로 확인한다. |
| `R2STUDIO_AUTH_MODE` | API | direct API는 필수, Compose 기본 `bootstrap` | 시작 시 인증 provisioning 경계를 고정한다. `bootstrap`은 아래 token을 요구하고, `preprovisioned`는 token을 비우거나 unset해야 한다. Compose는 값이 없으면 `bootstrap`을 사용하며 `preprovisioned` override를 지원한다. |
| `R2STUDIO_BUILD_REVISION` | API image build | `development-unverified` | Docker build argument. API runtime value와 OCI revision label에 bake된다. `development-unverified`는 `/api/ready`가 release-ready로 인정하지 않는다. |
| `R2STUDIO_EXPECTED_BUILD_REVISION` | API runtime | release별 필수 | 기대 artifact revision. 비어 있거나 `R2STUDIO_BUILD_REVISION`과 다르면 `/api/ready`가 `503`이다. Compose는 build revision과 같은 값을 기본으로 전달한다. |
| `R2STUDIO_API_CORS_ALLOWED_ORIGINS` | API | 빈 값 | 쉼표로 구분한 exact path 없는 HTTPS browser origin allowlist. 빈 값은 cross-origin browser request를 거부한다. Web proxy/same-origin 또는 `Origin` 없는 호출에는 필요하지 않다. |
| `R2STUDIO_API_RATE_LIMIT_MAX_REQUESTS` | API | `300` | `/health`, `/ready`, 성공한 CORS preflight 외 `/api`의 socket peer별 고정 window 요청 상한. 1~10,000 정수여야 한다. |
| `R2STUDIO_API_RATE_LIMIT_WINDOW_SECONDS` | API | `60` | 위 고정 window 초. 1~3,600 정수여야 한다. |
| `WORKER_TICK_MS` | Worker | `30000` | scheduler polling 간격 |
| `R2STUDIO_WORKER_HEALTH_PORT` | Worker | `3003` | loopback 전용 Worker liveness/readiness listener 포트. Compose가 외부 publish 없이 `/ready` healthcheck에 사용한다. |
| `WORKER_SHUTDOWN_TIMEOUT_MS` | Worker | `90000` | SIGINT/SIGTERM 뒤 현재 single-flight tick을 기다리는 최대 시간. 초과 시 종료 code를 실패로 남긴다. Runtime abort와 durable instance recovery는 아직 별도 구현이 필요하다. |
| `R2STUDIO_WEB_PORT` | Web Compose host | unset 시 `5174` | Host에서 Web container의 `5173`을 공개할 loopback port. 명시적 빈 값이면 Docker가 임시 host port를 배정하므로 `docker compose port web 5173`으로 확인한다. 이미 점유된 포트면 안전한 미사용 port를 지정하거나 임시 port를 쓴다. |
| `R2STUDIO_BOOTSTRAP_TOKEN` | API bootstrap mode | bootstrap에서 필수 | opaque bootstrap token. 원문은 DB에 저장하지 않고 SHA-256 hash만 저장한다. `preprovisioned`에서는 설정할 수 없다. disabled/revoked/만료 상태는 재기동으로 되살리지 않으며 시작을 fail-closed 한다. |
| `R2STUDIO_BOOTSTRAP_COMPANY_ID` | API bootstrap mode | 선택 | bootstrap owner를 연결할 회사 UUID. 비어 있으면 seed 기본 회사 ID를 사용한다. |
| `R2STUDIO_BOOTSTRAP_SUBJECT` | API bootstrap mode | `local-owner` | bootstrap human principal의 안정적인 subject |
| `R2STUDIO_BOOTSTRAP_DISPLAY_NAME` | API bootstrap mode | `Local Owner` | bootstrap principal 표시 이름 |
| `R2STUDIO_BOOTSTRAP_PRINCIPAL_KIND` | `db:configure-bootstrap-binding` | 필수 | binding 변경용 `human | service`. API bootstrap은 현재 `human`만 사용한다. |
| `R2STUDIO_BOOTSTRAP_ROLE` | `db:configure-bootstrap-binding` | 필수 | binding 변경용 membership role. API bootstrap은 현재 `owner`만 사용한다. |
| `R2STUDIO_BOOTSTRAP_TOKEN_LABEL` | `db:configure-bootstrap-binding` | 필수 | binding 변경용 token label. API bootstrap은 현재 `bootstrap`만 사용한다. |
| `R2STUDIO_BOOTSTRAP_TOKEN_ACTION` | `db:manage-bootstrap-token` | 필수 | `rotate | revoke`. rotate는 아래 token을 요구하고 revoke는 token을 읽지 않는다. |
| `R2STUDIO_WORKSPACE_ROOTS_JSON` | API | 개발 기본 `{"agents":"<cwd>/runtime/agents"}` | API가 Project/Agent logical `rootKey`를 입력 단계에서 allowlist로 검사하는 절대 root JSON map. Worker는 source root를 mount하거나 이 값을 읽지 않는다. |
| `R2STUDIO_PROJECT_WORKSPACE_HOST_PATH` | `runner-stage` Compose | `.` | trusted host source를 network 없는 stager의 `/source/project`로 read-only mount한다. 기본 root `projects`에서는 `relativePath: "default"`를 사용한다. Worker에는 이 mount가 없다. home directory나 여러 프로젝트를 한 번에 mount하지 않는다. |
| `R2STUDIO_RUNNER_STAGE_AGENT_SOURCE_HOST_PATH` | `runner-stage` Compose | `./runtime/agents` | trusted Agent source를 network 없는 stager의 `/source/agents`로 read-only mount한다. Project source와 별도로 하나의 전용 root만 지정하며 Worker/runner/job에는 mount하지 않는다. |
| `R2STUDIO_RUNNER_URL` | Worker | 비어 있음 | runner의 credential/query/fragment 없는 HTTP(S) base URL. `codex_cli` 또는 등록 verifier의 `verification_batch`가 필요한 checkout에서 비어 있으면 fail-closed 한다. |
| `R2STUDIO_RUNNER_TOKEN` | Worker/runner | 비어 있음 | 최소 32 byte bearer token. `R2STUDIO_RUNNER_TOKEN_FILE`과 함께 설정할 수 없다. |
| `R2STUDIO_RUNNER_TOKEN_FILE` | Worker/runner | 비어 있음 | 외부 secret injection이 제공한 token 파일. inline token과 상호 배타적이다. Compose는 값을 전달하지만 file volume/secret mount는 deployment override로 Worker와 runner 모두에 별도 제공해야 한다. |
| `R2STUDIO_RUNNER_STARTUP_WAIT_MS` | Worker | `120000` | URL과 token이 모두 설정된 경우 scheduler 시작 전 authenticated `ready` health를 기다리는 1~120000ms 상한. 90초 stage snapshot과 runner 기동 시간을 기본으로 포함한다. timeout이면 Worker가 non-zero 종료해 restart 정책에 맡긴다. |
| `R2STUDIO_RUNNER_REQUIRED_PROFILE_ID` | Worker | 비어 있음 | 운영자가 허용한 runner control profile ID. 아래 네 profile 변수는 모두 비우거나 모두 설정해야 한다. |
| `R2STUDIO_RUNNER_REQUIRED_PROFILE_DIGEST` | Worker | 비어 있음 | profile manifest와 baked asset digest를 묶은 SHA-256 값. |
| `R2STUDIO_RUNNER_REQUIRED_PROFILE_SUITE_DIGEST` | Worker | 비어 있음 | image-owned reference suite SHA-256 값. |
| `R2STUDIO_RUNNER_REQUIRED_PROFILE_TRUST_LEVEL` | Worker | 비어 있음 | 현재 local Compose profile은 `self_hosted_untrusted`다. pin은 health와 batch response를 모두 대조하지만 독립 evaluator provenance를 만들지 않는다. |
| `R2STUDIO_RUNNER_WORKSPACE_ROOTS_JSON` | runner | Compose `{}` | legacy direct executor용 logical root map. production `verification_batch`는 이 map을 사용하지 않고 `R2STUDIO_RUNNER_STAGE_ROOT`의 generation pointer만 해석한다. raw source를 직접 가리키면 안 된다. |
| `R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL` | host Worker 개발 환경만 | `0` | 정확히 `1`일 때 `codex_cli`의 runner 경로를 host의 ChatGPT Codex OAuth 읽기 전용 실험 경로로 바꾼다. `--ephemeral --ignore-user-config --sandbox read-only`를 고정하고 OAuth 파일을 컨테이너나 DB에 전달하지 않는다. |
| `R2STUDIO_RUNNER_STAGE_ROOT` | runner/`runner-stage` Compose | runner `/runner-workspaces`, stager `/runner-stage` | named volume의 stage root. stager는 `generations/<uuid>`와 `current.v1.json`을 쓰고, runner는 같은 volume을 read-only로 읽는다. |
| `R2STUDIO_RUNNER_CANDIDATE_ROOT` | runner | `/runner-candidates` | P0-4a/4b.0 candidate named volume 내부의 절대 root. filesystem root나 symbolic link를 사용할 수 없고, runner readiness는 이 root를 private directory로 확인한다. P0-4b.1은 full sealed candidate pin을 재검사해 이 root의 exact workspace만 verifier에 전달한다. P0-4b.2는 Worker 내부 provider가 준 receipt를 소비할 수 있다. 그러나 이 환경값만으로는 provider를 연결하지 않으며, `candidate_required` checkout을 열지 않고 Codex capability, live candidate writer/provider, 공개 receipt endpoint, candidate diff, source apply를 켜지 않는다. |
| `R2STUDIO_RUNNER_STAGE_FRESHNESS_SOCKET` | runner/`runner-stage` Compose | `/runner-control/stage-freshness.sock` | raw source를 가진 persistent stager의 Unix socket. runner는 read-only control volume으로 Builder batch의 current pointer·raw source·generation workspace fingerprint 일치를 전후 확인한다. Reviewer pinned batch는 raw source freshness를 요청하지 않는다. |
| `R2STUDIO_RUNNER_STAGE_MAX_ENTRIES` | `runner-stage` | `50000` | Agent·Project root를 순회하며 관찰한 directory entry 총상한이다. 제외 경로 이름도 열거 자원 고갈을 막기 위해 소비한다. 1~1,000,000 정수다. |
| `R2STUDIO_RUNNER_STAGE_MAX_BYTES` | `runner-stage` | `536870912` | sanitized generation에 포함할 regular file 총바이트 상한(512 MiB)이다. 제외 경로는 바이트 합산에서 빠진다. 1~64 GiB 정수다. |
| `R2STUDIO_RUNNER_STAGE_SNAPSHOT_DEADLINE_MS` | `runner-stage` | `90000` | canonicalization, source fingerprint 전후 비교, streaming copy, stage fingerprint, pointer publish 전체의 wall-clock 상한이다. 1~600000ms 정수다. |
| `R2STUDIO_DOCKER_SOCKET_PATH` | runner | `/var/run/docker.sock` | Docker Engine Unix socket의 runner 내부 절대 경로. Docker socket을 가진 root supervisor는 TCB이며 job/Worker에는 mount하지 않는다. |
| `R2STUDIO_RUNNER_STAGE_VOLUME` | runner | `<compose-project>_runner_workspace_stage` | Docker job이 selected generation subpath를 read-only로 mount할 named volume. runner stage mount와 정확히 같은 volume이어야 하며 Compose project별로 분리된다. |
| `R2STUDIO_RUNNER_JOB_IMAGE` | runner/`runner-job-image` Compose | `r2studio-runner-job:latest` | Compose anchor와 runner가 같은 값을 사용한다. local tag는 anchor가 build하고, CI/E2E는 고유 tag를 사용한다. runner는 각 batch 시작에 이 reference를 local Docker image ID 하나로 해석해 baseline과 모든 criterion에 고정하고 `verifierImageDigest`로 저장한다. 운영은 reviewed `image@sha256:...`를 pre-pull하고 deployment override에서 anchor 의존성을 제거·교체해야 하며, local ID equality만으로 signed OCI provenance가 생기지는 않는다. |
| `R2STUDIO_RUNNER_STAGE_VOLUME_NAME` | Compose host | 비어 있음 (`<compose-project>_runner_workspace_stage`) | host-side named volume override. custom volume은 서로 다른 deployment가 공유하면 안 된다. DB evidence가 참조할 수 있으므로 운영 중 이름을 바꾸거나 volume을 삭제하지 않는다. |
| `R2STUDIO_RUNNER_CANDIDATE_VOLUME` | runner | Compose가 host-side 이름에서 주입 | P0-4b.1 verifier가 candidate target을 Docker job에 mount할 때 사용하는 실제 Docker named volume 이름. Compose 밖 기동은 이 값을 명시해야 하며 stage volume과 같게 설정할 수 없다. |
| `R2STUDIO_RUNNER_CANDIDATE_VOLUME_NAME` | Compose host | 비어 있음 (`<compose-project>_runner_candidate_workspace`) | P0-4a/4b.0 runner-owned candidate volume의 host-side 이름 override이며 runner 내부 `R2STUDIO_RUNNER_CANDIDATE_VOLUME`으로 전달된다. runner만 read/write mount하고 stage volume과 공유하지 않는다. P0-4b.2가 내부 receipt를 소비한 경우 exact full pin은 Builder/Reviewer DB evidence에 결속되지만, 이 volume은 live writer/provider나 source apply를 제공하지 않는다. v1 candidate는 재발행 전까지 해석되지 않는다. |
| `R2STUDIO_RUNNER_SUPERVISOR_ID` | runner | `<compose-project>` | orphan recovery scope와 candidate-volume supervisor lease의 안정적인 deployment ID. Compose 밖 기동 또는 custom stage volume이면 deployment마다 고유하고 재기동 뒤에도 같은 값을 명시해야 한다. 같은 scope의 두 번째 runner는 시작 전에 fail-closed한다. |
| `R2STUDIO_RUNNER_PORT` | runner | `3002` | runner 내부 listener port. Compose는 host port를 publish하지 않는다. |
| `R2STUDIO_RUNNER_MAX_CONCURRENT_JOBS` | runner | `1` | 동시에 실행할 verification batch job 수. 1~16 정수다. |
| `R2STUDIO_RUNNER_MAX_TIMEOUT_MS` | runner | `300000` | runner가 수락할 fixed command verifier timeout 상한. 현재 registry 최대 timeout 이상인 300000~600000ms 정수다. |
| `OPENAI_API_KEY` | OpenAI Runtime | 해당 Runtime 사용 시 필수 | API key |
| `R2STUDIO_PLANNER_MODEL` | API 자연어 Planner | `OPENAI_API_KEY`와 함께 설정 시 활성 | OpenAI model ID |
| `LLM_RUNTIME_URL` | HTTP Runtime | 해당 Runtime 사용 시 필수 | HTTPS JSON endpoint. origin이 allowlist에 정확히 일치해야 한다. |
| `LLM_RUNTIME_TOKEN` | HTTP Runtime | 선택 | bearer token |
| `R2STUDIO_HTTP_RUNTIME_ORIGINS` | HTTP Runtime | `[]` | exact canonical HTTPS origin JSON 배열. 비어 있으면 HTTP Runtime은 fail-closed로 비활성화된다. |
| `R2STUDIO_API_URL` | 통합 테스트 | `http://127.0.0.1:3001` | 테스트 대상 API |
| `API_PROXY_TARGET` | Vite | `http://127.0.0.1:3001` | 개발 proxy 대상 |

비밀을 `.env.example`, Wiki, checkpoint, 로그에 넣지 않는다.

## 런타임 설정

직원 정책은 `PATCH /api/agents/:id/policy`로 전체 교체한다. 입력 예시는 [API 문서](API.md#agent)에 있다.

### OpenAI Responses

1. Worker 환경에 `OPENAI_API_KEY`를 설정한다.
2. 직원의 `runtimeType`을 `openai_responses`, `model`을 실제 사용 모델로 설정한다.
3. 작은 검증 Issue로 schema 응답과 예산 차감을 확인한다.

### 자연어 Planner

1. API 환경에 `OPENAI_API_KEY`와 `R2STUDIO_PLANNER_MODEL`을 함께 설정한다. Compose에서는 두 값을 `api` service에만 전달한다.
2. Web 상단의 **한 줄 지시**로 목표와 첫 업무가 생성되는지 확인한다.
3. 생성된 Issue의 실행 계약이 `evidence_only`, `low`, `filesystem`, 외부 action `0`으로 고정됐는지 확인한다.

Planner credential이나 모델 응답을 Wiki, checkpoint, activity payload, 로그에 기록하지 않는다. 두 설정 중 하나라도 비어 있으면 `/api/commands`는 `503`으로 중단하며, 생산 환경에서 무의미한 자동 초안을 만들지 않는다.

macOS host의 Codex OAuth를 사용할 경우에는 `R2STUDIO_PLANNER_BRIDGE_TOKEN`에 32자 이상 무작위 값을 넣고 `R2STUDIO_PLANNER_BRIDGE_URL=http://host.docker.internal:3004`를 API에 설정한다. host에서는 같은 token과 선택적 `R2STUDIO_PLANNER_CODEX_MODEL`을 설정한 뒤 `npm run planner-bridge`를 실행한다. Docker Desktop의 `host.docker.internal` 연결을 위해 bridge 기본 bind는 `0.0.0.0`이며 모든 endpoint는 동일한 Bearer token을 요구한다. host 방화벽에서 LAN inbound를 차단하고 Cloudflare Tunnel·public port로 노출하지 않는다. Docker가 필요 없는 host 단독 실행은 `R2STUDIO_PLANNER_BRIDGE_BIND_HOST=127.0.0.1`로 좁힐 수 있다.

### Host Codex 실행 bridge

저위험 `evidence_only` Issue(기획, 리서치, 게임 플레이 QA)는 호스트의 ChatGPT Codex OAuth로 실제 실행할 수 있다. Docker에 OAuth 파일을 복사하지 않는다. `.env`에 다음 두 실행 값을 넣고 Worker를 재생성한다.

```dotenv
R2STUDIO_CODEX_EXECUTION_BRIDGE_URL=http://host.docker.internal:3004/v1/runtime
R2STUDIO_CODEX_EXECUTION_BRIDGE_TOKEN=<32 byte 이상 무작위 token>
```

host에서는 같은 token을 `R2STUDIO_PLANNER_BRIDGE_TOKEN`에도 설정하고, host 경로를 가리키는 workspace root만 명시해 실행한다.

```bash
R2STUDIO_PLANNER_BRIDGE_TOKEN="$R2STUDIO_CODEX_EXECUTION_BRIDGE_TOKEN" \
R2STUDIO_WORKSPACE_ROOTS_JSON='{"agents":"/absolute/path/to/R2Studio/runtime/agents","projects":"/absolute/path/to/R2Studio/runtime/projects"}' \
npm run codex-bridge
```

macOS에서 Project가 `Documents` 아래에 있다면 LaunchAgent는 privacy 권한 때문에 workspace를 읽지 못할 수 있다. 이 경우 LaunchAgent가 아니라 로그인 사용자의 Terminal 세션에서 `npm run codex-bridge:host`를 실행한다. 이 스크립트는 `~/.config/r2studio/planner-bridge.env`만 읽고 bridge token을 command line에 노출하지 않는다.

게임 Project의 실제 플레이 QA도 동일한 localhost-only bridge에서 실행한다. host bridge 환경 파일에 Codex가 설치한 `develop-web-game` Playwright client와 전역 Playwright module 경로를 절대 경로로 설정한다. bridge는 프로젝트의 `gameplay-qa-scenario.json`만 읽고 browser 결과를 해당 workspace의 evidence·screenshot 파일로만 기록한다.

```bash
R2STUDIO_GAMEPLAY_QA_CLIENT_PATH=/Users/<user>/.codex/skills/develop-web-game/scripts/web_game_playwright_client.js
R2STUDIO_GAMEPLAY_QA_NODE_PATH=/opt/homebrew/lib/node_modules
```

웹 앱·웹 게임의 UI 품질 gate도 같은 localhost-only bridge에서 실행한다. repository의 Playwright client와 동일한 전역 module 경로를 host 환경 파일에 절대 경로로 지정한다. 이 client는 1440px·768px·390px에서 entrypoint를 열고, screenshot·console 오류·가로 overflow만 workspace에 기록한다.

```dotenv
R2STUDIO_WEB_UI_QA_CLIENT_PATH=/absolute/path/to/R2Studio/scripts/web_ui_playwright_client.cjs
R2STUDIO_WEB_UI_QA_NODE_PATH=/opt/homebrew/lib/node_modules
# Playwright bundled Chromium이 없으면 host의 검증된 Chrome binary를 명시한다.
R2STUDIO_WEB_UI_QA_BROWSER_PATH=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome
```

통합 테스트는 실행 중인 Compose의 admin 암호를 추정하지 않는다. `R2STUDIO_DATABASE_ADMIN_URL`을 현재 PostgreSQL admin 역할의 실제 localhost DSN으로 설정한 뒤 `npm run test:integration`을 실행한다. 이 값이 없으면 개발 기본 DSN을 시도하며, 이미 초기화된 volume의 암호가 다르면 인증 실패는 테스트 실패로 남는다.

일부 macOS 환경은 Codex의 `workspace-write` sandbox에서도 `Documents` 읽기를 막는다. 사용자 승인으로 로컬 개발 workstation의 저위험 evidence-only 업무만 실행할 때에 한해 host bridge env에 아래 두 값을 함께 둘 수 있다. 이 opt-in은 source apply, candidate receipt, 외부 action을 허용하지 않으며 bridge prompt와 Worker execution contract의 기존 차단은 그대로 적용된다.

```dotenv
R2STUDIO_CODEX_EXECUTION_BRIDGE_SANDBOX=danger-full-access
R2STUDIO_CODEX_EXECUTION_BRIDGE_ALLOW_DANGER_FULL_ACCESS=1
```

bridge는 `127.0.0.1`에서 `/v1/plan`, `/v1/runtime`만 제공하고 bearer token·고정 local URL·workspace reference를 검증한다. `codex_cli` 직원은 bridge가 설정되면 runner의 `codex` capability 대신 이 health check를 먼저 통과해야 한다. `candidate_required` 코드 변경, 배포, 외부 행동에는 이 경로를 쓰지 않으며 기존 sealed candidate/provider gate가 계속 차단한다.

### Command verifier runner

1. 직원의 logical workspace `{ rootKey, relativePath }`가 허용 root를 가리키는지 확인한다. Project workspace가 있으면 우선하며, 없으면 담당 Agent workspace(없으면 `agents/<slug>/workspace`)를 사용한다. legacy raw workspace는 실행 전 차단된다.
2. Docker Engine API v1.46 이상과 seccomp를 확인하고, 32 byte 이상 무작위 token과 `R2STUDIO_RUNNER_URL=http://runner:3002`을 Worker와 runner에 동일하게 설정한다. 기존 Worker가 있으면 새 환경을 받도록 반드시 함께 recreate한다.

   ```bash
   docker compose --profile runner up -d --build --force-recreate runner-stage runner-job-image runner worker
   ```

   profile은 raw Agent/Project source를 network 없는 `runner-stage`에만 read-only mount하고, runner에는 named volume의 sanitized stage와 Docker socket만 mount한다. root runner supervisor는 Docker socket 때문에 TCB이며 host port를 publish하지 않는다. socket은 disposable job과 Worker에 mount하지 않는다.
   profile/harness/suite/lockfile이 바뀐 release는 stage 재publish만으로 반영되지 않는다. runner job image와 runner, profile pin을 쓰는 Worker를 함께 rebuild·recreate한 뒤 health의 profile 값을 다시 확인한다.
3. Worker는 checkout 전에 bearer 인증 `GET /v1/health`로 `ready=true`, operation capability, registry digest를 확인한다. successful health도 Issue preflight 사이에 cache하지 않는다. bundled runner의 ready probe는 persistent stager control socket의 lightweight protocol 응답과 Docker API v1.46 이상·seccomp·job image·named stage volume을 모두 확인하므로 어느 하나라도 실패하면 health가 capability를 비운다. URL/token 부재, health 오류, `ready=false`, `verification_batch` capability/digest 불일치는 모두 run·lock·비용 예약 전에 `isolated_runner_unavailable` checkpoint로 차단되며 local fallback은 없다. URL과 token이 모두 설정된 Worker는 scheduler 시작 전에 `R2STUDIO_RUNNER_STARTUP_WAIT_MS` 동안 ready health를 backoff로 기다리고, timeout이면 restart한다.
   profile pin 네 값이 설정되면 Worker는 health와 실제 batch response의 `{ id, digest, suiteDigest, trustLevel }`가 모두 정확히 일치할 때만 checkout을 진행한다.
4. bundled runner는 Worker 경로용 `verification_batch`와 sealed target을 읽기 전용으로 재해석하는 `candidate_receipt`를 광고한다. `R2STUDIO_LIVE_WRITER_APPROVAL_MANIFEST_FILE`과 `R2STUDIO_LIVE_WRITER_CREDENTIAL_ROOT`가 runner 내부의 read-only mount를 가리키고, manifest가 `approved` `openai_responses` provider·exact HTTPS origin·scope·runtime 한도를 통과하며 credential file이 안전한 일반 파일일 때만 `candidate_writer`도 광고한다. 모델은 candidate workspace의 bounded read/list/write/delete 함수만 사용하고 write/delete는 manifest scope 밖에서 거부된다. 이 mount/configuration이 없거나 검증에 실패하면 writer capability는 열리지 않는다. `codex`, legacy direct verifier는 계속 제공하지 않는다. `POST /v1/jobs` payload는 strict `{ requestId, criteriaContractDigest, verificationTarget, criteria }`다. `verificationTarget`은 `{ kind: "current_stage", workspace }`, `{ kind: "stage_pin", pin }`, `{ kind: "candidate", pin }`의 tagged union이며 unknown field·partial pin·command·argv·env·timeout·raw path·source fingerprint를 거부한다. `current_stage`는 batch 시작에 exact stage pin으로 resolve되어 response `resolvedVerificationTarget`으로 반환되고 이 경우에만 freshness를 확인한다. `stage_pin`과 `candidate`는 current pointer fallback 없이 exact full pin만 사용한다. candidate는 sealed manifest/binding/parent/scope/change/fingerprint를 재검사한 뒤 `candidates/<executionId>/workspace` 하나만 candidate volume에서 Docker job의 `/input:ro`로 mount한다. Worker는 Runtime/checkpoint/API가 아닌 생성자 주입 trusted receipt provider가 현재 Builder claim과 일치하는 full receipt를 줄 때만 candidate target을 보낸다. `candidate_required` 계약은 provider가 없으면 `candidate_receipt_provider_unavailable`으로 Runtime 전 checkout이 차단되고, completion receipt가 없으면 `candidate_receipt_missing`으로 verifier batch·stage fallback 없이 차단된다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 쓴다. response에는 request ID, `resolvedVerificationTarget`, registry/contract digest, runner 환경·workspace fingerprint·generation, batch-stable `verifierImageDigest`, artifact manifest와 SHA-256, timestamps, criterion 결과가 포함된다. target/image/provenance가 불일치하거나 partial이면 Worker DB evidence와 Issue 상태 전이에 쓰이지 않는다.
   command criterion이 있는 batch만 먼저 `npm.typecheck.v1` control-plane baseline을 실행하며, Issue가 동일 criterion을 요청했을 때만 그 결과를 재사용한다. `workspace.file.v1`만 있는 artifact-only batch는 게임·문서처럼 R2Studio source profile이 아닌 workspace도 검증할 수 있도록 baseline/profile receipt 없이 canonical regular file·SHA-256·manifest만 저장한다. runner는 command batch 시작에 mutable job image tag를 local Docker image ID로 한 번 해석하고 baseline/모든 command criterion을 그 ID로 실행한다. response의 `controlProfileReceipt`에는 그 실제 PASS의 definition digest, generation/workspace fingerprint, exit code, duration, stdout/stderr hash가 담기고 DB evidence에는 `verifierImageDigest`와 함께 저장된다.
5. stage는 `.env`, `.env.*`, `.envrc`, `.direnv`, `.npmrc`, `.netrc`, `.r2studio-codex-home`을 포함한 known cloud/Codex credential directory, key/certificate·`*.log` 파일, `.DS_Store`, `.git`, `node_modules`, `coverage`, `.runner-jobs`, top-level `dist`, `web/dist`, symbolic link를 제외한다. 이 고정 목록은 arbitrary secret scanner가 아니다.
6. 포함된 sanitized tree를 변경한 뒤에는 API로 stage를 갱신할 수 없다. 로컬 Codex OAuth의 `evidence_only` artifact는 Worker가 verifier 직전에 인증된 Runner control endpoint로 재발행을 요청한다. Runner는 Unix socket으로 stager에게만 요청하고 raw source를 직접 읽지 않는다. 운영자가 수동 재publish할 때는 새 batch 유입을 먼저 멈추고 stager만 명시적으로 재생성한다. 기존 generation은 삭제되지 않으므로 이미 `in_review`인 Reviewer는 Builder가 pin한 generation을 계속 재현할 수 있다.

   ```bash
   docker compose --profile runner stop worker
   docker compose --profile runner up -d --force-recreate runner-stage
   docker compose --profile runner up -d worker
   ```

   stager는 `.publishing/<uuid>`에서 source/stage fingerprints를 before/after 비교한 뒤 `generations/<uuid>`를 publish하고 `current.v1.json`을 atomic rename으로 교체한다. source directory는 전체 배열로 읽지 않고 entry를 하나씩 소비하며 상한을 먼저 검사한다. 기본값은 관찰 entry 50,000개(제외 경로 이름 포함), 포함 regular file 512 MiB, 전체 90초다. 상한·deadline·취소·복사 중 file-size 불일치가 발생하면 partial publishing tree를 제거하고 기존 current pointer를 바꾸지 않으며, stager는 non-zero로 종료해 runner health가 `ready=false`가 된다. 시작 시 stale control socket inode를 제거하며 Compose healthcheck는 socket 파일 존재가 아니라 lightweight protocol probe 응답을 확인한다. Builder는 batch 시작·종료에 raw source/current pointer/generation workspace가 같아야 한다. 포함된 source 또는 pointer가 다르거나 확인 중 바뀌면 runner HTTP `422`이며 verifier `error`, Issue `blocked`로 귀결된다. control socket은 최대 8개 연결과 1개 실행·2개 대기 freshness 검사, 500ms request read·4초 check deadline을 적용하므로 과부하도 PASS가 아니라 `422`로 끝난다. `runner-stage` 자동 재시작은 예기치 않은 publish를 막기 위해 꺼져 있다. 작업이 실행 중일 때 stager를 재생성하면 Builder batch는 fail-closed할 수 있으므로 위 quiesce 절차를 따른다.
7. runner는 candidate volume의 `.r2studio-supervisor-leases/<scope>` atomic directory lease를 먼저 잡는다. 같은 stage/candidate volume·supervisor ID의 두 번째 runner와 crash 뒤 stale lease는 자동 제거하지 않고 fail-closed한다. 정상 SIGTERM/SIGINT만 owner record를 대조한 뒤 lease를 해제한다. stale lease를 정리하려면 기존 runner가 실제 종료됐고 해당 scope의 verifier job도 없음을 운영자가 확인해야 한다. runner는 resolved stage 또는 candidate의 exact volume subpath 하나만 `/input:ro`로 mount한 disposable Docker job을 만든다. candidate target은 `candidates/<executionId>/workspace` 이외의 candidate 경로와 stage volume 동시 mount를 허용하지 않는다. payload는 image `ENTRYPOINT`를 비우고 image-owned watchdog·harness만 command로 지정한다. harness는 sealed input mount를 그대로 두고 private tmpfs scratch copy만 owner-writable로 재귀 정규화해 toolchain을 실행한다. job은 UID 10002, `network=none`, read-only root filesystem, `CapDrop=ALL`, `no-new-privileges`, 1 GiB memory/no swap, 0.5 CPU, PID 256, 64 MiB SHM, `/tmp` noexec 및 제한된 `/tmp/exec` tmpfs를 사용한다. runner는 create 뒤 inspect로 batch 시작에 고정한 image ID·빈 entrypoint·명령·환경 allowlist·mount·network·resource limit을 다시 확인한 경우에만 start한다. startup orphan sweep은 stage volume·candidate volume·stable `R2STUDIO_RUNNER_SUPERVISOR_ID`에서 파생한 v3 `com.r2studio.supervisor-scope` label이 같은 이전 job만 회수한다. v2 또는 scope-version label이 없는 legacy container는 자동 회수하지 않으므로, 전환 전 기존 runner/Worker를 quiesce하고 최대 verifier timeout과 watchdog grace가 지난 뒤 소유권을 확인해 수동 정리한다. cleanup 확인 실패는 PASS가 아닌 error다. Docker `json-file` log rotation 때문에 command result의 stdout/stderr SHA-256과 excerpt는 Engine이 보존한 bounded stream 기준이며 full-output/WORM proof가 아니다. `workspace.file.v1` artifact는 Docker job이 아니라 trusted runner가 resolved read-only workspace에서 직접 검증한다. Worker는 source mount가 없고 target/provenance/image evidence만 저장한다. generation과 candidate volume은 host tamper-proof/WORM evidence가 아니며, 운영 중 `docker compose down -v` 또는 수동 삭제·교체하지 않는다.
8. `codex_cli`는 현재 capability가 없으므로 의도적으로 preflight 차단된다. OpenAI candidate writer의 credential은 `R2STUDIO_LIVE_WRITER_CREDENTIAL_ROOT` 아래 일반 파일로만 읽고, model input·checkpoint·Runner HTTP response에 포함하지 않는다. runner의 outbound HTTPS는 manifest origin을 SDK base URL로만 사용하지만 network-level egress proxy는 아직 없으므로 내부 승인 환경에서만 운영한다. job에는 host `~/.codex`, DB/API/bootstrap token, runner token, Docker socket을 전달하지 않으며 explicit environment allowlist만 전달한다. 그러나 Docker socket을 가진 root runner supervisor와 local Compose control-plane build context는 강한 TCB다. `R2STUDIO_RUNNER_JOB_IMAGE`의 batch-stable local ID는 Builder/Reviewer equality evidence일 뿐 local base Compose의 `runner-job-image` anchor를 trusted external provenance로 만들지 않는다. Codex credential broker, egress proxy, reviewed external image build·signing은 후속 P0 범위다.

P0-4a/4b.0는 runner의 `/runner-candidates` named volume에 pinned stage generation을 복제하고, image-owned fixture의 결과를 scope·민감 경로·symlink·entry/byte·10 MiB 변경 파일 상한으로 검사한 뒤 `candidate.v2.json`으로 seal한다. 이 manifest와 content digest에는 Issue ID·heartbeat run ID·실행 계약 revision/digest binding이 포함되고 exact pin은 manifest SHA-256을 대조한다. P0-4b.1은 strict target union의 `candidate` branch에서 이 full pin을 재검사하고 exact workspace를 read-only verifier job에만 전달한다. P0-4b.2는 Worker 내부 trusted receipt provider가 제공하고 Issue/run/contract/workspace/scope binding을 재검증한 full pin만 DB evidence와 review source에 target kind·local verifier image ID와 함께 저장한다. Reviewer는 exact same candidate pin·image ID만 재실행한다. `candidate_required` 계약은 provider 부재를 `candidate_receipt_provider_unavailable`, completion receipt 부재를 `candidate_receipt_missing`으로 차단하고 stage fallback을 허용하지 않는다. 이는 consumer/evidence/no-fallback slice다. candidate writer, live provider wiring, candidate diff/review bundle, source apply, Codex 실행 권한은 여전히 없으며 P0-4c 승인 전에는 제공하지 않는다. v1 candidate는 자동 migration하지 않는다.

현재 Docker job은 execution entrypoint와 좁은 control-plane profile을 고정한다. `npm.typecheck.v1`은 candidate `tsconfig` 없이 생성한 compiler config와 baked suite를, `npm.build.v1`은 candidate Vite config 없이 image-owned config·고정 entry와 baked suite를 사용한다. `npm.test.v1`은 suite 뒤 candidate test corpus를 실행하므로 lifecycle script는 우회할 수 없지만 후보 assertion의 강도·기능 coverage는 독립 보증하지 않는다. profile은 필수 파일·source root·허용 확장자, HTML shell 및 현재 verifier registry/Worker verifier reference만 좁게 보장한다. same-repository Compose build는 `self_hosted_untrusted`이며 signed external image, OCI image digest/attestation, 더 넓은 evaluator suite가 구현되기 전에는 독립 evaluator로 운영하지 않는다.

현재 Compose의 Worker에는 `projects/default`와 `runtime/agents` mount가 없다. raw source는 `runner-stage`만 읽고 runner에는 sanitized read-only generation volume만 전달된다. Builder→Reviewer exact target/generation/fingerprint/local image ID pin, command verifier Docker job baseline, runtime DB role/RLS는 구현됐지만, VM backend, per-agent volume, immutable/WORM evidence store, source descriptor TOCTOU 방어, user-to-DB identity, live candidate provider/writer를 대신하지는 않는다.

### Runner actual E2E

`npm run test:e2e:runner`는 운영 stage volume이나 사용자의 source tree를 사용하지 않는다. 매 실행은 실제 project의 package/source/test/web/db 및 test가 참조하는 versioned `third_party` snapshot만 담은 임시 candidate 복사본, 고유 Compose project·stage/candidate named volume·job image tag·supervisor ID를 만들고 실제 runner HTTP batch를 호출한다. fixture source root는 Docker UID mapping에서도 read-only stager가 traverse할 수 있도록 0755이며, 비밀·실행 환경 파일은 포함하지 않는다. runner/runner-stage/runner-job OCI revision label, positive `npm.test.v1`의 control-profile receipt와 batch-stable `verifierImageDigest`, 실행 중 job inspect, runner/anchor/sandbox의 job image ID binding, P0-4a/4b.0 fixture candidate seal/exact pin 재해석, P0-4b.1 candidate target의 exact `candidates/<executionId>/workspace` read-only mount, same-v3-scope own orphan 회수와 foreign supervisor ID 및 scope-version 없는 legacy orphan sentinel 보존, 종료 뒤 test container·stage/candidate volume·image 제거를 판정한다. Docker daemon/API v1.46/seccomp가 없거나 cleanup을 확인하지 못하면 실패한다.

```bash
npm run test:e2e:runner
```

실패 diagnostics는 `.r2studio/runner-e2e/`에만 남으며 token이나 E2E env file은 기록하지 않는다. E2E fixture의 snapshot 제한 시간은 shared CI filesystem 변동을 흡수하도록 180초로 명시하지만 제품 Compose 기본값은 90초다. 이 검증은 Docker/Compose wiring regression을 자동화할 뿐, local same-repository control-plane build를 signed external provenance로 승격하지는 않는다.

### Compose API readiness E2E

`npm run test:e2e:compose-ready`는 호출자의 `.env`와 credential을 쓰지 않고, 임시 env file·고유 Compose project·임시 loopback port·무작위 bootstrap token·고유 build revision으로 role 분리 PostgreSQL, migrate, bootstrap, API, Worker, Web을 새로 build/recreate한다. `/api/ready`의 migration/auth/revision response, 공개 `/api/health`, Bearer가 필요한 API session, Web proxy의 `/api/ready`, API/Worker/Web OCI revision label, Worker container가 실행 중인지를 검사하고 test-only container/volume/local image cleanup을 수행한다. 성공한 readiness JSON은 `.r2studio/compose-readiness-e2e/`에, 실패 원인과 Compose log는 같은 경로에 남긴다.

이 E2E의 Worker 확인은 process가 실행 중인 smoke일 뿐 scheduler progress·Runtime·runner health를 검증하지 않는다. runner profile은 시작하지 않으며 API `/api/ready`의 조건에도 포함되지 않는다. GitHub Actions `quality-and-runner-e2e`는 runner E2E 다음에 이 readiness E2E를 필수 실행하고, 실패 시 `.r2studio/compose-readiness-e2e/`를 별도 artifact로 업로드한다. 이어 빈 PostgreSQL service에서 role bootstrap→fresh initialize→migrate→tenant reference live regression→one-shot auth bootstrap→preprovisioned API→two-tenant RLS integration을 실행한다.

### HTTP JSON

Worker가 전송한 prompt에 대해 README와 TaskContract를 만족하는 JSON을 반환해야 한다. `R2STUDIO_HTTP_RUNTIME_ORIGINS`에는 `https://runtime.example.com`처럼 path, query, fragment, trailing slash, default-port 표기가 없는 exact HTTPS origin만 넣는다. HTTP Runtime은 empty allowlist, HTTP, userinfo, fragment, IP literal, `localhost`/`*.localhost`, allowlist 밖 origin과 redirect를 거부한다. token은 best-effort redaction 대상이지만 secret manager를 대체하지 않는다. timeout 후 동일 action이 중복되지 않도록 endpoint도 idempotent하게 설계한다.

이 정책은 hostname DNS 재해석, private DNS address, egress proxy/firewall을 검증하지 않는다. private/multicast/link-local IP literal은 IP literal 거부로 차단하지만 hostname이 그런 주소로 해석되는 경우는 P0-3b의 네트워크 경계가 필요하다.

### Deterministic

DB migration, scheduler, 상태 저장 흐름 확인 전용이다. 실제 산출물 품질 검증에는 사용하지 않는다.

## Issue 실행 계약 운영

새 Issue는 수락 조건과 함께 완전한 `executionContract`가 있어야 한다. 운영자는 생성 또는 재개 전에 다음을 확인한다.

1. `GET /api/issues`에서 `executionReady: true`, 현재 `executionContractRevision`, `executionContractDigest`, `executionContract.deliveryMode`를 확인한다. `deliveryMode: null`과 `formatVersion: 1`은 후보 요구 미기록 legacy snapshot이므로 코드 변경 Issue에는 새 v2 revision으로 명시한다.
2. scope의 include/exclude path가 의도한 workspace 상대 경로인지, rollback 지침과 escalation owner가 실제로 실행 가능한지 확인한다.
3. `allowedTools`가 담당 Agent 정책의 부분집합인지 확인한다. Worker는 이 계약 목록만 Runtime에 전달하지만 현재 adapter 권한 경계는 아니다.
4. 자동 Builder checkout은 `riskClass: high`, `web` 도구가 있으면서 `maxExternalActions: 0`인 계약, `maxExternalActions > 0`을 허용하지 않는다. 각각 Issue Approval과 action accounting이 구현될 때까지 `blocked`가 정상 동작이다.
5. 코드 변경 Issue는 `candidate_required`를 선택하고 trusted provider가 current Issue/run/계약/workspace/scope binding의 sealed receipt를 제공할 수 있는지 확인한다. OpenAI writer를 쓸 때는 승인 manifest와 credential root를 Runner에 read-only mount하고 health의 `candidate_writer` capability를 확인한다. 이 조건이 없으면 이 선택은 `candidate_writer_unavailable`으로 정상 차단된다. 조사·분석·검증 업무만 `evidence_only`를 선택한다.
6. 계약의 iteration·failure·예약 비용 상한이 담당 Agent의 `estimatedRunCents`와 월 예산을 감당하는지 확인한다. Runtime timeout은 계약과 Agent 정책 중 작은 값으로 제한된다.

계약 revision을 바꾸려면 Issue가 `todo | blocked | failed`여야 하고 활성 checkout lease가 없어야 한다. 최신 `statusVersion`을 읽은 뒤 `PUT /api/issues/:id/execution-contract`를 호출한다. 이 호출은 과거 계약을 수정하지 않고 새 revision/digest와 새 status version을 만든다. 계약을 고친 뒤에는 운영자가 상태 전이 규칙에 따라 `todo`로 재개한다.

실행 중인 Issue를 중단해야 하면 최신 `statusVersion`과 3자 이상 사유를 포함해 `PATCH /api/issues/:id/status`에 `status: "cancelled"`을 보낸다. 이 전이는 Issue lease·review-source를 즉시 무효화하고 started heartbeat를 `superseded`로 남겨 늦은 결과 저장을 차단한다. Worker는 250ms poll 뒤 signal-aware OpenAI·HTTP adapter와 로컬 Codex process group에 abort signal을 보낸다. 기본 runner의 원격 Codex job과 이미 시작된 외부 action은 종료 endpoint가 없으므로 강제 abort를 보장하지 않는다. Agent lock은 현재 Runtime의 `finally` 또는 lease 만료까지 유지되므로 같은 Agent를 즉시 다른 Issue에 재배정하지 않는다.

재개 의도가 있는 중단에는 같은 endpoint에 `status: "paused"`를 보낸다. 활성 실행이면 lease·review-source를 비우고 `operator_paused` heartbeat로 늦은 결과를 격리하며, signal-aware Runtime에도 abort signal을 보낸다. paused Issue는 `todo`로만 재개한다. 따라서 검토 중 Issue를 pause한 경우에도 기존 review evidence를 재사용하지 않고 새 Builder 검증을 만든다.

기존 Issue는 migration이 임의 계약을 만들지 않으므로 `executionReady: false`일 수 있다. Worker는 이를 Runtime 호출이나 heartbeat run 생성 전에 fail-closed 하며, `blocked` checkpoint와 `issue.checkout.blocked` activity에 해제 행동을 기록한다. 이 상황은 Agent 장애가 아니라 운영자가 계약을 등록해야 하는 상태다.

`scope`, delivery mode, stop condition, rollback, escalation owner는 현재 형식 검증 후 Runtime prompt와 audit에 기록되는 계약 정보다. `candidate_required`는 receipt 없는 완료 승격을 막지만 writer sandbox·credential 격리·실제 candidate diff 검토·source apply를 제공하지 않는다. API Bearer authentication과 company/role RBAC는 적용되지만, filesystem syscall 수준 sandbox, path별 변경 검증, scope/stop condition 위반 감시, credential 격리, 실제 external-action count/승인 기록은 아직 없다. 따라서 scope가 있더라도 신뢰할 수 없는 Runtime을 실행하거나 API를 외부에 노출해서는 안 된다.

## 예산 정책

실행 계약 preflight를 통과한 Issue run은 실행 직전 `estimated_run_cents`를 `monthly_spend_cents`에 예약한다. Agent 월 상한 또는 현재 계약 revision의 iteration·failure·예약 비용 상한을 넘으면 Runtime을 호출하지 않고 Issue를 `blocked`로 기록한다. 계약별 집계는 같은 Issue·계약 revision의 Reviewer가 아닌 담당 Agent run을 합산하므로 담당자 변경만으로 누적치를 초기화할 수 없고, 새 계약 revision은 별도 예산으로 시작한다. 완료 요청이 verifier evidence에서 실패한 run은 heartbeat `failed`로 기록되어 실패 상한에 포함된다.

현재 예약액은 실제 공급자 청구액이나 external action count가 아니다. 월별 reset과 reconciliation이 구현되지 않았으므로 운영자는 정기적으로 공급자 청구와 DB 예약액을 별도 대조해야 한다. 비용 정확성 또는 외부 행동 추적이 필요한 운영 배포는 로드맵의 비용 수집기와 action accounting을 구현한 뒤 진행한다.

## 승인 정책

- 새 Wiki 지식: Project에 연결된 저위험 실행 지식은 Worker가 자동 저장한다. 외부 행동·권한/예산 확대·보안·비밀 또는 Project 미결정 후보만 사람 승인
- 외부 메시지, 배포, 결제, 삭제: 사람 승인
- Runtime의 완료 요청: 최대 `in_review`
- `evidence_only` 조사 Issue가 legacy 사람 검토 기준만 가지고 checkpoint를 남긴 경우에는 Worker가 verifier 실패로 기록하지 않고 `blocked` 검토 대기로 전환한다. 이 상태의 next action은 사람의 결과 검토 또는 등록 verifier를 포함한 criteria revision 보강이며, 자동 `in_review`/`done` 전환 근거는 아니다.
- 기본 Issue 입력은 자연어 지시·기대 결과·담당 직원만으로 `evidence_only`/`filesystem` 조사 계약을 만든다. 코드 변경·명령 verifier·외부 action은 고급 실행 설정에서 명시적으로 계약을 바꾸고, 현재 local OAuth Worker에서는 자동 실행되지 않는다.
- 직원별 결과 포맷은 승인된 Markdown Skill로 관리한다. Worker는 해당 Skill을 실행 prompt에 포함하며, `summary`와 `checkpoint.summary`가 `결론 → 확인한 사실 → 다음 판단 → 제한 사항` 순서를 따르도록 강제한다.
- Issue `done`: Builder PASS batch와 source run pin → Builder original logical workspace·generation·workspace fingerprint의 Reviewer 재실행 PASS batch → 같은 회사의 인증된 `owner` 또는 `reviewer` review action 순서로 확정. legacy/무효 pin이면 Reviewer는 `review_generation_pin_missing`으로 `blocked`, approve는 `409`이다. endpoint role 검사는 application level이고, DB tenant row boundary와 direct auth-table 차단은 별도 role/RLS 경계가 적용된다.
- Goal `achieved`: 모든 Issue `done`과 work product 존재 필요
- confidence 0.8 미만 또는 evidence 없는 기억: 자동 폐기

## 배포와 마이그레이션

API와 Worker image는 migration을 실행하지 않는다. `r2studio_migrator`만 one-shot `npm run db:migrate`로 `r2studio_schema_owner`를 일시 assume하고, advisory lock과 파일별 transaction으로 순차 적용한다. `016_runtime_roles_rls.sql`은 role 존재·least-privilege 속성·정확한 membership topology와 public application object direct ACL을 먼저 preflight하고, auth helper owner 전환 뒤에는 auth owner로 `PUBLIC EXECUTE`를 회수해 정확한 API/bootstrap grant만 준다. `017_legacy_security_definer_guard.sql`은 초기 `016`이 남긴 세 auth helper ACL만 같은 방식으로 수복한 뒤 `proacl IS NULL`의 기본 `PUBLIC EXECUTE`를 포함해 extension member를 포함한 allowlist 밖 public-schema `SECURITY DEFINER` routine, expected function의 owner·누락/과다 EXECUTE ACL drift를 중단한다. `018_tenant_reference_integrity.sql`은 tenant-scoped FK 전반의 현재 company 불일치를 먼저 검사한 뒤 direct relation을 `(company_id, id)` FK로 바꾸고, `company_id` 없는 derived relation에는 same-company trigger를 설치한다. 불일치가 하나라도 있으면 018은 marker나 constraint/trigger를 남기지 않으며 자동 수리하지 않는다. 이 preflight들은 알려진 017 auth ACL repair를 제외하고 기존 grant/function/data를 자동 revoke·rewrite하지 않는다. schema owner는 RLS bypass가 가능한 maintenance owner이므로 runtime DSN으로 쓰면 안 된다. `FORCE ROW LEVEL SECURITY`는 future maintenance/backfill 절차를 설계하기 전까지 의도적으로 적용하지 않았다.

`019_default_privilege_guard.sql`은 `016`의 `IN SCHEMA public` default revoke가 global function `PUBLIC EXECUTE` default를 상쇄하지 못한 문제를 보완한다. schema/auth owner의 global·public default ACL에 owner 외 grant 또는 grant option이 있으면 migration은 marker를 남기지 않고 rollback한다. `019`은 기존 명시 default-ACL drift를 추정해 revoke하지 않는다. 운영자는 API/Worker를 멈추고 backup 복구 가능성을 확인한 뒤 오류에 나온 `ALTER DEFAULT PRIVILEGES` grant를 명시적으로 회수해야 한다. fresh init과 `db:bootstrap-roles`는 신규·암묵 PostgreSQL 기본값에 대해서만 두 owner의 global PUBLIC default를 revoke하며, API·Worker·bootstrap startup assertion은 effective default ACL drift를 다시 차단한다.

`021_bootstrap_access_binding.sql`은 기존 bootstrap Security Definer helper를 private `..._unbound` helper로 바꾸고 모든 runtime role의 EXECUTE를 회수한다. 공개 wrapper는 singleton binding의 company, subject, display name, kind, membership role, token label이 모두 정확히 같을 때만 위임한다. fresh seed의 default binding 외에는 값을 추정하지 않는다. existing custom tenant의 binding 부재는 bootstrap을 중단시키는 정상 fail-closed 상태다. 변경은 API, `r2studio_bootstrap`, migrator credential로 하지 말고 backup과 maintenance window 뒤 PostgreSQL superuser로만 실행한다.

```bash
export R2STUDIO_DATABASE_ADMIN_URL='postgresql://postgres:<password>@<host>:5432/r2studio'
export R2STUDIO_BOOTSTRAP_COMPANY_ID='<company-uuid>'
export R2STUDIO_BOOTSTRAP_SUBJECT='local-owner'
export R2STUDIO_BOOTSTRAP_DISPLAY_NAME='Local Owner'
export R2STUDIO_BOOTSTRAP_PRINCIPAL_KIND='human'
export R2STUDIO_BOOTSTRAP_ROLE='owner'
export R2STUDIO_BOOTSTRAP_TOKEN_LABEL='bootstrap'
npm run db:configure-bootstrap-binding
```

명령은 singleton을 transaction으로 갱신하며 superuser가 아니면 거부된다. 먼저 `R2STUDIO_AUTH_MODE=preprovisioned`로 API/Worker를 안전하게 유지하고, binding·bootstrap token을 변경한 뒤 `/api/ready`와 인증 session을 확인한다.

bootstrap token의 계획 회전 또는 긴급 폐기도 같은 break-glass DSN으로만 수행한다. token 원문은 출력·DB 저장·checkpoint 기록을 하지 않는다. `rotate`는 새 hash를 먼저 active로 저장한 뒤 binding의 같은 principal/label에서 기존 active token만 revoke한다. `revoke`는 그 active token 전부를 revoke해 bootstrap mode를 fail-closed로 만든다.

```bash
# 계획 회전: API/Worker를 preprovisioned로 유지한 상태에서 새 token을 안전한 secret store에서 주입한다.
export R2STUDIO_BOOTSTRAP_TOKEN_ACTION='rotate'
export R2STUDIO_BOOTSTRAP_TOKEN='<new-opaque-token>'
npm run db:manage-bootstrap-token

# 긴급 폐기: 이후 bootstrap mode를 재개하려면 관리자 rotate가 필요하다.
export R2STUDIO_BOOTSTRAP_TOKEN_ACTION='revoke'
unset R2STUDIO_BOOTSTRAP_TOKEN

npm run db:manage-bootstrap-token
```

두 명령 모두 binding과 활성 principal/membership을 transaction으로 잠그며, runtime/migrator/bootstrap credential은 실행할 수 없다.

### bootstrap LOGIN one-shot 폐기와 재활성화

bootstrap service가 성공해 active token을 만든 직후, API/Worker를 `preprovisioned` mode로 유지한 상태에서 PostgreSQL superuser만 다음 명령을 실행한다. 명령은 singleton binding과 일치하는 만료되지 않은 active token, 종료된 bootstrap session을 transaction에서 다시 확인한 뒤 `r2studio_bootstrap`을 `NOLOGIN`으로 바꾼다. 조건이 하나라도 없으면 권한을 바꾸지 않는다.

```bash
R2STUDIO_DATABASE_ADMIN_URL='postgresql://postgres:<admin-password>@<host>:5432/r2studio' \
R2STUDIO_BOOTSTRAP_LOGIN_ACTION=disable \
npm run db:manage-bootstrap-login
```

이후 기본 Compose `bootstrap` mode로 재기동하면 의도적으로 실패한다. 배포는 `R2STUDIO_AUTH_MODE=preprovisioned`와 이미 검증한 active token을 사용한다. 다시 bootstrap이 꼭 필요할 때만 maintenance window에서 새 32자 이상 비밀번호를 지정해 명시적으로 재활성화하고, bootstrap을 마친 뒤 다시 `disable`한다. 기존 bootstrap 비밀번호 재사용은 지원하지 않는다.

```bash
R2STUDIO_DATABASE_ADMIN_URL='postgresql://postgres:<admin-password>@<host>:5432/r2studio' \
R2STUDIO_BOOTSTRAP_LOGIN_ACTION=enable \
R2STUDIO_BOOTSTRAP_LOGIN_PASSWORD="$(openssl rand -hex 32)" \
npm run db:manage-bootstrap-login
```

`018`은 unique/FK 검증과 기존 FK 교체 동안 관련 table lock을 취한다. 기존 volume에는 API/Worker를 멈추고 backup 복구를 확인한 maintenance window에서 적용한다. preflight 오류가 나면 오류에 나온 child/parent reference를 운영자가 명시적으로 같은 company로 수리하거나 관계를 제거한 뒤 다시 실행한다. `company_id`는 migration 뒤 일반 update로 이동할 수 없으며, tenant 이동은 승인된 export/import 또는 break-glass 데이터 수리 절차로 별도 설계해야 한다. 실제 PostgreSQL regression은 admin/API DSN을 명시한 아래 명령으로 실행한다.

```bash
export R2STUDIO_TENANT_INTEGRITY_DATABASE_URL='postgresql://<admin>:<password>@<host>:5432/r2studio'
export R2STUDIO_TENANT_INTEGRITY_API_DATABASE_URL='postgresql://r2studio_api:<password>@<host>:5432/r2studio'
npm run test:tenant-reference-integrity
```

fresh DB는 `npm run db:initialize`로 `001_initial.sql`과 baseline seed를 하나의 transaction으로 설치한 뒤 `npm run db:migrate`를 실행한다. historical `002` migration이 seed 회사와 Agent를 전제하므로 fresh DB에서 migrate만 먼저 실행하면 안 된다. Compose init은 같은 순서를 init script로 수행한다. 기존 DB에서는 `db:initialize`를 실행하지 않는다.

## PostgreSQL role 전환

기존 shared `r2studio` volume을 전환하는 작업은 배포 중 실행하지 않는다. API와 Worker를 중지하고, 복구를 실제로 확인한 backup을 만든 maintenance window에서 아래 절차를 수행한다. 이 전환은 자동 권한 정리 기능이 아니라 fail-closed preflight와 운영자 승인 remediation의 조합이다.

```bash
export R2STUDIO_DATABASE_ADMIN_URL='postgresql://<break-glass-admin>:<password>@<host>:5432/r2studio'
export R2STUDIO_MIGRATOR_DATABASE_URL='postgresql://r2studio_migrator:<password>@<host>:5432/r2studio'
export R2STUDIO_API_DATABASE_URL='postgresql://r2studio_api:<password>@<host>:5432/r2studio'
export R2STUDIO_WORKER_DATABASE_URL='postgresql://r2studio_worker:<password>@<host>:5432/r2studio'
export R2STUDIO_BOOTSTRAP_DATABASE_URL='postgresql://r2studio_bootstrap:<password>@<host>:5432/r2studio'
npm run db:bootstrap-roles
DATABASE_URL="$R2STUDIO_MIGRATOR_DATABASE_URL" npm run db:migrate
DATABASE_URL="$R2STUDIO_BOOTSTRAP_DATABASE_URL" R2STUDIO_AUTH_MODE=bootstrap R2STUDIO_BOOTSTRAP_TOKEN='<new token>' npm run auth:bootstrap
```

`db:bootstrap-roles`는 ownership 변경 전에 여섯 R2Studio role의 속성, 허용 role membership topology, runtime direct ACL, global·public default ACL과 extension member를 포함한 allowlist 밖 public-schema `SECURITY DEFINER` routine을 검사하고 불명 edge/grant/function/default privilege이면 중단한다. 필요한 topology는 `r2studio_auth_owner → r2studio_schema_owner → r2studio_migrator` 두 edge뿐이며, 각각 `admin=false`, `inherit=false`, `set=true`여야 한다. bootstrap은 새 owner의 암묵 global PostgreSQL default만 표준 owner-only baseline으로 바꾸며, 명시 default ACL은 ownership 변경 전에 fail-closed한다. `016`은 migration 직전에 public application object의 direct ACL을, `017`은 알려진 초기 auth helper PUBLIC ACL만 수복한 뒤 expected Security Definer owner·누락/과다 EXECUTE ACL과 legacy/custom definer를 다시 검사한다. `019`은 migration 시 global·public default ACL을 같은 owner-only 규약으로 다시 검사한다. 이 단계들은 그 알려진 repair 외 불명 membership/direct ACL/function/default privilege를 자동 revoke·rewrite하지 않는다. bootstrap은 public application schema의 table/sequence/type/non-extension function ownership만 `r2studio_schema_owner`로 옮기며 PostgreSQL catalog 또는 extension member를 `REASSIGN OWNED`하지 않는다. 기존 bootstrap superuser를 API/Worker DSN으로 재사용하지 말고, 더 이상 쓰지 않는 legacy login은 조직의 break-glass 정책에 맞춰 폐기·회전·격리한다. rollback은 backup restore와 이전 image/DSN 복구이며, role ownership을 부분적으로 되돌리는 자동 명령은 제공하지 않는다.

운영 절차:

1. API와 Worker를 중지하고 DB backup과 복구 가능 여부를 확인한다.
2. 새 image의 migration SQL·lock 영향과 기존 role/membership/direct ACL/Security Definer inventory를 검토한다.
3. break-glass DSN으로 `db:bootstrap-roles`를 실행한다. topology, ACL, default privilege 또는 Security Definer 오류가 나면 재시도하거나 자동 revoke를 기대하지 말고, 해당 edge/grant/function/default의 소유·영향을 검토한 뒤 승인된 maintenance action으로 명시 회수하거나 legacy function을 `SECURITY INVOKER`로 전환·제거한다.
4. migrator DSN으로 현재 migration 집합까지 적용한다. 새 pre-`016` 상태에서 `016` direct-ACL preflight가 실패하면 파일 단위 transaction이 rollback되므로 `016_runtime_roles_rls.sql` marker와 `r2studio_worker_service_identities` table이 남지 않아야 한다. `017`은 알려진 초기 auth helper PUBLIC ACL만 수복하고, unknown definer 또는 그 밖의 expected function ACL drift가 있으면 자신의 marker를 남기지 않는다. `019`은 owner 외 grant 또는 grant option default ACL이 있으면 marker 없이 rollback하며, 운영자가 해당 `ALTER DEFAULT PRIVILEGES` grant를 명시적으로 회수한 뒤에만 재시도한다. 승인된 remediation 뒤에만 다시 실행한다.
5. legacy shared/superuser credential이 API/Worker/runtime DSN에 남지 않았는지 확인하고, 폐기·회전·격리 또는 남은 break-glass 예외를 승인·기록한다. break-glass identity는 RLS runtime 경계 밖이다.
6. staging에서 migration 및 통합 테스트를 실행한다.
7. API/Worker를 전용 runtime DSN으로 배포하고 `/api/health`와 `/api/ready`를 각각 확인한다. API ready는 Worker readiness가 아니므로 Worker run/lease 및 runner preflight는 별도로 점검한다. `037_executive_project_goal_completion.sql` 이후에는 대표 Worker만 `projects.status`와 `goals.status`를 갱신할 수 있다. 이 권한은 같은 회사 RLS 정책 아래에서만 적용되며, 대표는 연결 Issue 전체 `done` 및 work product 존재를 transaction에서 다시 확인한 뒤에만 `active → completed|achieved`로 전이한다.
8. 대표 Issue를 deterministic 또는 제한된 실제 Runtime으로 실행한 뒤 오류율, lock, 비용 예약, checkpoint를 확인한다.

자동 down migration은 없다. destructive migration은 별도의 수동 rollback SQL과 복구 시점을 반드시 갖는다.

## 백업과 복구

현재 자동 backup은 제공하지 않는다. 개발 DB의 수동 예시:

```bash
docker compose exec -T postgres pg_dump -U postgres -d r2studio -Fc > r2studio.dump
```

복구는 빈 DB에서 수행하고 기존 데이터를 덮어쓰지 않는다. 운영에서는 암호화, 외부 저장소, PITR, 보존 기간, 정기 restore test를 별도로 구성해야 한다.

`docker compose down -v`는 PostgreSQL volume을 삭제하므로 개발 데이터 초기화에만 사용한다.

## 장애 대응

### Agent `error` 또는 반복 실패

1. `/api/issues/:id/activity`의 run과 checkpoint를 확인한다.
2. `error_message`를 transient/environment/policy/quality/stagnation으로 분류한다.
3. credential, endpoint, workspace, 예산, timeout을 확인한다.
4. 같은 오류를 무조건 재실행하지 말고 원인 또는 입력을 변경한다.
5. 연속 실패가 임계값을 넘으면 직원을 pause하고 사람에게 이관한다.

### 실행이 시작되지 않음

- Agent가 `active`인지 확인한다.
- 일반 직원은 wake interval을 사용하지 않는다. 배정된 runnable Issue(Reviewer는 미검증 `in_review` Issue)가 있는지 확인한다. 회사 전체총괄 한 명만 wake interval과 `last_heartbeat_at`을 사용한다.
- 담당 Issue가 `todo|in_progress`이고 dependency가 해제되었는지 확인한다. `blocked` Issue는 운영자가 재개 전이를 결정해야 한다.
- execution lock의 만료 시각을 확인한다.
- 유효 실행 workspace(Project logical workspace가 있으면 그것, 없으면 Issue 담당 Agent workspace 또는 `agents/<slug>/workspace`)가 `{ rootKey, relativePath }` 형식을 지키고 raw legacy `workspace_path`가 아닌지 확인한다. 실제 directory·`realpath` containment·stage/source freshness는 Worker가 아니라 trusted runner batch가 fail-closed로 판정한다.
- `GET /api/issues`에서 `executionReady`, 현재 계약 revision/digest와 담당 Agent `allowedTools`를 확인한다. 계약이 없거나 digest 검증, 위험 등급, external action, 도구, 예산 preflight가 실패하면 Runtime은 시작되지 않는다.
- `candidate_required` Issue면 trusted provider가 현재 Worker에 연결되어 있는지 확인한다. 기본 Worker에는 없으므로 `candidate_receipt_provider_unavailable`은 구성 누락을 알리는 정상 fail-closed blocker다.

### checkout이 Runtime 없이 `blocked`가 됨

1. `/api/issues/:id/activity`에서 최신 checkpoint의 `blockers`, `nextAction`, 그리고 `issue.checkout.blocked` event의 `reasonCode`를 확인한다.
2. `execution_contract_missing` 또는 `execution_contract_integrity_failed`이면 완전한 계약을 새 revision으로 등록한다.
3. `approval_required`이면 고위험 계약을 자동 재시도하지 않는다. Issue Approval 모델과 승인 근거가 구현되기 전에는 사람 이관 상태다.
4. `web_requires_external_action_budget`이면 `web` 도구를 제거한다. 현재는 외부 action accounting이 없으므로 양수 예산으로 바꿔도 실행되지 않는다.
5. `external_action_budget_unsupported`이면 action accounting 구현 뒤에만 재개한다.
6. `candidate_receipt_provider_unavailable` 또는 `candidate_writer_unavailable`이면 manifest, credential root, Runner health capability와 provider origin을 확인한다. current-stage로 우회하지 말고 `evidence_only`가 맞는 업무인지 재검토하거나 승인된 writer 구성을 복구한다.
7. `tool_policy_mismatch`, `agent_monthly_budget_exhausted`, `iteration_budget_exhausted`, `failure_budget_exhausted`, `issue_cost_budget_exhausted`이면 checkpoint의 next action에 맞춰 Agent 정책 또는 새 계약 revision을 조정한다.
8. `workspace_policy_violation`이면 `R2STUDIO_WORKSPACE_ROOTS_JSON`, `{ rootKey, relativePath }`, 실제 directory와 symlink를 확인하고 raw legacy `workspace_path`를 제거한 뒤 재개한다.

preflight blocker는 heartbeat run과 Runtime 비용을 만들지 않는다. 같은 입력을 즉시 재시도하지 말고 계약·환경·예산 중 하나를 실제로 변경한 뒤 `todo`로 재개한다.

### 완료가 `blocked`로 바뀜

- `/api/issues/:id/activity`의 최신 `verificationRuns`와 `verificationResults`를 먼저 확인한다. checkpoint `verification` 문자열은 관찰 메모이며 PASS 근거가 아니다.
- current `criteriaRevision`과 `executionContractRevision`/digest의 모든 Worker result가 `pass`인지, legacy 또는 미등록 verifier가 없는지 확인한다.
- `workspace.file.v1`이면 runner artifact manifest의 relative path, SHA-256, size, logical resolved-path hash와 Builder generation provenance를 확인한다. command verifier면 fixed key의 exit code, timeout, redaction된 output excerpt를 확인한다.
- `candidate_receipt_missing`이면 `candidate_required` 완료 후보에 sealed receipt가 없었던 것이다. verifier를 current stage에서 재실행하거나 status를 수동 `in_review`로 바꾸지 말고 provider가 current Issue/run/계약/workspace/scope binding의 receipt를 만들 수 있는지 복구한다.
- Worker batch는 통과했지만 `done`이 거부되면 `reviewSourceVerificationRunId`가 Builder PASS run을 가리키는지, Builder/Reviewer의 `verificationTargetKind`와 `verifierImageDigest`를 먼저 확인한다. candidate의 full provenance·generation·workspace equality는 public activity API가 아닌 권한 있는 DB evidence에서만 점검한다. legacy·partial target/image/provenance는 fail-closed이며 current `in_review`를 수동 수정하지 않는다. Reviewer는 현재 Agent/Project workspace 설정이 아니라 이 stored source를 재현해야 한다. Reviewer run 자체가 `error`면 Issue는 `in_review`에 남으므로 runtime/DB 오류를 복구한 뒤 wake한다.
- `review_generation_pin_missing`이면 legacy 또는 무효 review source다. current `in_review`를 직접 고치지 말고 Issue를 `todo`로 재개해 Builder가 새 generation evidence를 만들도록 한다.
- checkpoint blocker가 비어 있는지 확인한 뒤, verifier 설정 또는 실제 산출물을 보강하고 새 반복을 실행한다.

### DB 연결 실패

- `docker compose ps`와 PostgreSQL healthcheck를 확인한다.
- 해당 process의 `DATABASE_URL`과 `R2STUDIO_*_DATABASE_URL`, DNS, credential, connection 수를 확인한다. API는 `r2studio_api`, Worker는 `r2studio_worker`, migration은 `r2studio_migrator`여야 한다.
- Worker는 process 안의 single-flight 외에 고정 회사 범위의 PostgreSQL session advisory lock을 tick 전체에 보유한다. 경쟁 Worker process는 lock을 얻지 못하면 checkout이나 stale recovery를 수행하지 않고 해당 tick을 끝낸다. process·DB session 종료 시 PostgreSQL이 lock을 해제하므로 다음 Worker tick이 이어받을 수 있다. 유휴 PostgreSQL connection의 error event는 기록하고 다음 tick에서 pool이 만든 새 connection으로 재시도한다. Compose Worker는 `unless-stopped` restart policy를 사용한다. 실제 DB restart 뒤 `worker`가 계속 `Up`인지 확인한다.
- Worker는 각 tick 시작에 lease가 만료됐거나 새 run으로 대체된 `started` heartbeat를 `superseded`로 바꾸고 만료된 Issue/Agent lock만 해제한다. 같은 run의 activity/audit에는 `heartbeat.stale_recovered`와 failure fingerprint가 남는다. 이는 Runtime process abort나 durable Worker instance record가 아니므로, lease가 아직 유효한 실행은 회수하지 않으며 DB 장기 장애·shutdown timeout 뒤에는 run을 계속 점검해야 한다.
- failed Issue run은 activity, checkpoint, `heartbeat_runs`에 같은 `errorClass`/`errorFingerprint`를 남긴다. fingerprint가 같으면 UUID·digest·숫자만 다른 같은 구조의 오류로 보고 먼저 runner/DB/계약 환경을 한 번 수정한 뒤 재개한다. fingerprint 자체는 자동 재시도·backoff 권한이 아니며, Issue는 계속 `blocked`로 남는다.
- 실패한 Runtime 결과로 업무 상태를 수동 완료 처리하지 않는다.

## 게임 Project 플레이 QA gate

1. `GET /api/projects/:id/pipeline`의 `gameplayQa.status`가 `pending`이면 대표 heartbeat가 다음 tick에서 QA Issue를 자동 배정한다.
2. `running`이면 QA 담당자의 `gameplay-qa-report.md`와 해당 Issue의 Builder/Reviewer verifier run을 Issue 상세에서 확인한다. `blocked`이면 QA Issue의 preflight·checkpoint blocker를 고쳐 `todo`로 재개한다. 대표가 다음 tick에서 gate를 `running`으로 되돌린다.
3. QA Issue가 `done`이면 대표가 gate를 `needs_approval`로 전이한다. 이는 자동 실패가 아니라 실제 재미·조작감 수용을 사람에게 남긴 정상 중단점이다.
4. owner 또는 approver는 프로젝트 화면의 수용 카드 또는 `POST /api/projects/:id/gameplay-qa/approve`에 직접 플레이한 근거와 남은 위험을 10자 이상 기록한다. 이 요청은 QA Issue의 독립 검증 완료가 아니면 `409`로 거부된다.
5. `passed` 전에는 대표가 web_game Project나 연결 Goal을 완료 집계하지 않는다. 승인 뒤에도 다른 Issue·산출물 조건은 별도로 모두 충족돼야 한다.
6. 038 이전에 이미 완료된 웹 게임은 039 migration이 `active`로 되돌린다. 이는 과거 완료를 임의로 취소하는 것이 아니라, 당시 존재하지 않았던 필수 플레이 QA 증거를 보충하도록 생산 계약을 정정하는 조치다.

## 변경 후 검증

```bash
npm run typecheck
npm test
npm run build
docker compose config --quiet
docker compose up --build -d
curl --fail http://127.0.0.1:3001/api/health
curl --fail http://127.0.0.1:3001/api/ready
npm run test:e2e:compose-ready
npm run test:integration
```

통합 테스트 skip은 검증 완료가 아니다. 결과와 알려진 제한을 Issue checkpoint에 남긴다. 2026-08-31 isolated PostgreSQL/API `npm run test:integration`은 35/35 pass, skip 0으로 topology/direct ACL negative case, 새 pre-`016` DB의 marker rollback, auth helper ACL fresh/upgrade regression, unknown public `SECURITY DEFINER` rejection, `018` tenant-reference integrity, `019` default-ACL drift, `020` checksum transition, `021` foreign bootstrap binding 거부, 만료 `started` run recovery, 실행 중 Issue pause/cancel 뒤 늦은 결과 격리와 signal-aware Runtime abort·todo 재개, dependency cycle·동시 반대 edge 및 `in_review`/`done` dependency 거부를 확인했다. 이 수치는 integration slice 결과이며 전체 quality/runner E2E gate 완료를 뜻하지 않는다.

GitHub Actions는 개발 DB를 재사용하지 않는다. 빈 PostgreSQL service에서 `db:bootstrap-roles`, `db:initialize`, `db:migrate`, admin/API DSN을 명시한 `test:tenant-reference-integrity`, one-shot `auth:bootstrap`, preprovisioned API health/`/api/ready`, `test:integration`을 순서대로 실행하고 실패 시 API log를 artifact로 보존한다. `test:integration`에는 `019` default-ACL drift/rollback, `020` checksum transition/rollback, `021` binding의 foreign bootstrap 거부 회귀가 포함된다. `db:initialize`는 fresh database 전용이고, 기존 volume에는 실행하지 않는다. CI fresh DB 경로는 legacy volume의 권한 회수를 대행하지 않으므로 기존 volume은 위 maintenance 절차와 승인 기록이 별도로 필요하다.

장기 자율 실행의 정지 조건과 운영 지표는 [루프 엔지니어링](LOOP_ENGINEERING.md)을 따른다.
