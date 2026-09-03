# 보안 모델

## 현재 보안 수준

R2Studio 0.1.0은 접근이 통제된 내부 운영 환경용이다. API Bearer 인증, principal membership 역할 검사, application-level company resource filter, logical workspace containment, HTTP Runtime egress allowlist, best-effort redaction, Builder→Reviewer runner generation provenance pin, candidate producer binding seal, API/Worker PostgreSQL role 분리와 tenant RLS가 구현되어 있다. `019_default_privilege_guard.sql`은 schema/auth owner의 global·public default ACL에서 owner 외 grant 또는 grant option을 차단한다. 이 사실만으로 공용 인터넷 또는 적대적 Runtime 실행에 안전하다는 뜻은 아니다.

특히 OIDC/외부 identity provider, user-to-DB identity, 다중 회사 Worker dispatcher, `FORCE RLS`용 controlled maintenance path, TLS 종료, distributed edge rate limit, secret manager, 모든 Runtime의 VM 격리, WORM evidence store, generation retention/GC은 아직 구현되지 않았다. `r2studio_bootstrap`은 fresh bootstrap 중에만 LOGIN이며, superuser maintenance가 usable token handoff와 session 종료를 확인한 뒤 `NOLOGIN`으로 폐기한다. 재활성화는 새 비밀번호를 동반한 명시 action만 허용한다. command verifier마다 disposable Docker job을 만드는 baseline은 구현됐지만 Docker-socket supervisor와 local control-plane build context는 여전히 강한 TCB다. 개발 Compose의 PostgreSQL, API, Web published port는 host loopback에만 바인딩하지만, 이는 원격 ingress 감소일 뿐 신뢰 경계나 tenant 격리를 완성하지 않는다.

## 신뢰 경계

```text
인증된 사람 principal
  ↓ Bearer token + 선택 company membership
Express API (`r2studio_api`) ─ PostgreSQL
  ↓ application-level 정책·업무
Worker (`r2studio_worker`, DB service identity)
  ↓ logical workspace / source-controlled criterion
root runner supervisor + Docker socket (TCB) ← read-only generation volume ← network-none runner-stage ← raw source
  ├─ P0-4a/4b.0 candidate workspace: runner-only writable volume, sealed producer binding
  ├─ P0-4b.1 candidate verifier: full sealed pin → exact candidate subpath `/input:ro`
  ├─ P0-4b.2: internal trusted receipt consumer → exact candidate target/provenance/image ID DB·review pin
  ├─ workspace.file.v1: trusted supervisor의 read-only 검증
  └─ command: non-root disposable Docker job (socket/credential 없음, network none, selected /input:ro)
  ↓ Runtime(OpenAI / Codex / allowlisted HTTP / deterministic)
generation workspace
```

- DB와 API가 업무·정책·실행 상태의 권위 저장소다.
- Runtime 출력, workspace 파일, Wiki import, 외부 HTTP 응답은 신뢰하지 않는 입력이다.
- prompt의 금지 문구와 실행 계약 `scope`는 보안 경계가 아니다. 실제 정책은 API/Worker 검증, allowlist, OS·network control로 집행해야 한다.
- API/Worker는 서로 다른 non-owner `NOBYPASSRLS` DB role을 쓴다. API request의 transaction-local company context가 없으면 tenant table RLS는 행을 반환하지 않으며, Worker는 `session_user`→service identity mapping의 기본 회사 밖으로 나갈 수 없다. auth table은 runtime role에서 직접 읽지 못한다.
- 빈 DB에서 생성한 전용 runtime role의 최소 권한/RLS와 기존 volume의 role topology/direct ACL·legacy Security Definer·tenant reference 전환 경계는 Compose/isolated PostgreSQL 경로에서 검증한다. `db:bootstrap-roles` ownership preflight, `016` direct ACL preflight, `017_legacy_security_definer_guard.sql`, `018_tenant_reference_integrity.sql`, API·Worker·bootstrap startup assertion은 extension member를 포함한 allowlist 밖 public-schema `SECURITY DEFINER` 함수, 불명 membership/direct ACL, cross-tenant relation을 fail-closed로 중단한다. 새 `016`은 auth owner를 assume한 상태에서 세 auth helper의 `PUBLIC EXECUTE`를 명시적으로 회수하고 정확한 API/bootstrap grant만 남긴다. `017`은 이미 적용된 초기 `016`의 같은 세 ACL만 좁게 수복하고, 나머지 unknown function/ACL은 allowlist 위반으로 중단한다. `018`은 기존 cross-tenant reference가 없을 때만 composite FK와 derived-table trigger를 설치한다. 그 밖의 함수·ACL·reference는 자동 회수·수정하지 않으므로 운영자는 API/Worker를 중지하고 복구 가능한 backup을 확인한 뒤 오류에 나온 대상을 명시적으로 수정하거나 legacy 함수를 `SECURITY INVOKER`로 전환·제거하고, legacy shared/superuser login의 폐기·회전·격리를 승인해야 한다. 기존 shared/superuser login을 runtime DSN으로 쓰지 않는다.
- `016`의 `IN SCHEMA public` default privilege revoke는 PostgreSQL의 global function `PUBLIC EXECUTE` default를 상쇄하지 못한다. `019_default_privilege_guard.sql`은 schema/auth owner의 global·public default ACL에서 owner 외 grant와 grant option을 preflight·사후 검증해 fail-closed한다. 명시 default-ACL drift는 추정해 회수하지 않는다. 새 volume init과 `db:bootstrap-roles`는 두 owner의 global PUBLIC default를 명시적으로 revoke하고, 기존 volume은 backup 확인 뒤 운영자가 오류에 나온 default privilege를 명시적으로 회수한 뒤에만 migration을 재시도한다. API·Worker·bootstrap startup assertion도 이후 drift를 차단한다.
- 이 context는 application DB credential을 보유한 공격자가 SQL로 임의 설정하는 것까지 방어하지 않는다. 더 강한 사용자 단위 DB identity나 claim 검증 proxy는 후속 범위다. Compose의 `127.0.0.1` port bind도 같은 host의 admin credential을 보호하지 않는다.

## 현재 적용된 통제

### API principal과 권한

- `/api/health`, `/api/ready`만 인증 없이 호출할 수 있다. `/api/health`는 최소 DB 연결만 확인하고, `/api/ready`는 API migration 이름·SHA-256 checksum 집합, usable 인증 주체, expected/build revision만 판정한다. checksum 없는 legacy row 또는 artifact mismatch는 `503`으로 차단한다. Worker readiness는 외부 publish하지 않는 loopback listener이며 runner preflight·scheduler 시작·마지막 tick 성공만 노출한다. `/api/ready=200`은 Worker scheduler, Runtime credential/egress, runner health/profile, candidate provider/writer 준비 상태를 뜻하지 않는다.
- token 원문 대신 SHA-256 hash를 저장하고, 비활성 principal/membership, revoked token, 다중 membership의 모호한 company 선택을 fail-closed한다.
- 활성 membership이 둘 이상인 principal은 `X-R2-Company-Id`를 명시해야 한다. 이 header는 하이픈 UUID 표기 하나만 받으며, 형식 오류는 token DB 조회 전에 `400`으로 끝난다.
- `owner`, `operator`, `reviewer`, `approver`, `viewer` 역할을 endpoint에서 검사하고, human activity/audit에는 `actor_principal_id`를 기록한다.
- API 시작은 `R2STUDIO_AUTH_MODE=bootstrap | preprovisioned`를 명시한다. `bootstrap`은 `R2STUDIO_BOOTSTRAP_TOKEN`으로 singleton binding과 일치하는 local owner identity만 만들 수 있고, readiness는 바로 그 token hash의 active binding을 요구한다. `preprovisioned`는 bootstrap token 없이 미리 provision된 active token을 사용한다. 기존 disabled principal/membership, revoked 또는 만료된 현재 bootstrap token은 재활성화하지 않고 API 시작을 fail-closed 한다. 활성 identity에서만 같은 bootstrap label의 이전 활성 token을 rotation 때 revoke한다. one-shot bootstrap process 뒤 `db:manage-bootstrap-login disable`은 active token handoff와 종료된 bootstrap session을 확인한 뒤 `r2studio_bootstrap`을 `NOLOGIN`으로 폐기한다. 재활성화는 PostgreSQL superuser와 새 password를 요구하며, binding 밖 existing company ID/identity 요청은 계속 거부한다.

endpoint role 판정은 application-level 인증/인가다. 다만 API role은 `r2studio_authenticate_access_token`/`r2studio_authentication_ready` Security Definer 함수만 실행할 수 있고 `auth_principals`, `company_memberships`, `api_access_tokens`를 직접 읽거나 쓰지 못한다. bootstrap token lifecycle write는 one-shot `r2studio_bootstrap` role의 함수 호출로 분리된다. public token 발급·만료 관리 API, MFA, OIDC, user-to-DB identity는 없다.

### Workspace와 Runtime egress

- Project/Agent workspace는 raw absolute path가 아니라 `{ rootKey, relativePath }`다. `R2STUDIO_WORKSPACE_ROOTS_JSON`은 key→절대 root JSON map만 받는다.
- Worker는 logical reference의 절대 경로, `..`, 역슬래시, 빈/`.` segment를 형식 단계에서 거부한다. 허용 root의 실제 directory·`realpath` containment·symlink escape는 source를 가진 trusted runner만 검사한다. Agent 기본 workspace는 `agents/<slug>/workspace`다.
- legacy `workspace_path`만 가진 Runtime은 실행하지 않고 checkout을 `blocked`로 남긴다. owner는 Agent policy에서 logical reference 또는 기본 workspace로 전환할 수 있다. 현재 Compose 기본값은 로컬 Codex OAuth Runtime에 `workspace-write`를 켜므로 Agent가 배정된 Issue의 논리 workspace 안에서 파일 변경·테스트·Git 작업을 수행할 수 있다. logical workspace 밖 접근과 외부 발송·배포·결제·권한 변경은 이 권한에 포함되지 않는다.
- `codex_cli`, `npm.*.v1`, `workspace.file.v1` verifier는 Worker가 직접 process로 실행하지 않는다. `R2STUDIO_RUNNER_URL`과 token, 인증된 `/v1/health`의 `ready=true`, 필요한 capability, registry digest가 없으면 Builder·Reviewer·Legacy Task는 heartbeat run·lease·비용 예약 전에 `isolated_runner_unavailable`으로 차단되며 local fallback은 없다. 등록 criterion은 한 번의 `verification_batch`로만 보내며 request에는 UUID request ID, criterion contract digest, logical workspace, criterion ID/key/definition digest와 file의 안전한 `artifactPath`만 포함한다. raw path, source fingerprint, command/argv/env/timeout은 Worker payload에 없다.
- HTTP Runtime은 `R2STUDIO_HTTP_RUNTIME_ORIGINS`의 canonical exact HTTPS origin만 호출한다. userinfo, fragment, 모든 IP literal, loopback host, allowlist 밖 origin과 redirect를 거부한다.

HTTP allowlist는 fetch 직전 URL 검증일 뿐 DNS pinning, hostname 재해석 방지, egress proxy/firewall, 다른 Runtime의 network 정책을 제공하지 않는다. logical workspace containment도 Runtime process의 open/write syscall을 강제하는 물리적 sandbox가 아니다.

### 입력·검증·기록

- `r2studio_schema_owner`와 `r2studio_auth_owner`는 NOLOGIN owner role이고, migrator만 migration 동안 schema owner를 assume한다. API/Worker는 startup에서 expected role·non-superuser·NOBYPASSRLS·non-owner를 확인해 잘못된 DSN을 fail-closed한다.
- `016`은 auth helper owner 전환 직후 `r2studio_auth_owner`를 assume해 `PUBLIC EXECUTE`를 회수하고 API/bootstrap의 정확한 EXECUTE grant만 남긴다. `017`은 이미 적용된 초기 `016`의 같은 세 ACL만 수복한 뒤, extension member를 포함한 모든 public-schema `SECURITY DEFINER` 함수를 exact signature·owner·EXECUTE ACL allowlist로 제한한다. `proacl IS NULL`의 PostgreSQL 기본 `PUBLIC EXECUTE`, 필요한 grant의 누락, `PUBLIC`/runtime/기타 role grant 또는 grant option drift는 migration·startup에서 중단된다. `018`이 추가한 tenant-reference 및 company-immutability trigger helper도 startup catalog allowlist에 포함된다.
- `019`은 `pg_default_acl`의 global·public scope와 relation/sequence/function/type/schema default를 검사한다. owner 자신 외 grant 또는 owner에게도 부여된 grant option은 허용하지 않는다. global ACL 행이 없는 PostgreSQL 기본 `PUBLIC EXECUTE`도 effective ACL로 계산해 runtime startup에서 차단한다. 반면 fresh init과 bootstrap의 표준 baseline 설정 전에는 그 암묵값만 허용해 두 owner의 global PUBLIC default를 revoke하고, 명시 default-ACL drift는 자동 회수하지 않는다.
- tenant 및 tenant-derived relation은 RLS policy를 사용하고, company ID가 있는 관계는 tenant-qualified composite FK로, company ID가 없는 파생 관계는 schema-owner `SECURITY DEFINER` trigger로 같은-company를 강제한다. `018`은 기존 위반 row를 preflight에서 보고하고 transaction 전체를 중단한다. API/Worker role의 context 없는 query, foreign direct/indirect write, auth table direct select는 PostgreSQL integration verifier가 거부를 확인한다. `FORCE ROW LEVEL SECURITY`는 controlled maintenance 경로가 없으므로 아직 적용하지 않았다.
- Zod 기반 API 및 Runtime 출력 검증
- 사람의 Issue 완료 승인 경로는 Reviewer control-profile receipt가 존재하면 criterion 종류와 무관하게 verifier digest, workspace fingerprint, immutable generation ID/content hash/stage format을 다시 대조한다. workspace-file 전용 batch도 receipt 사후 변조를 완료 근거로 사용할 수 없다.
- 실행 시간과 월 예산 예약 상한, Agent/Issue lease, `FOR UPDATE SKIP LOCKED`, lease 상실 결과의 `superseded` 보존
- append-only 실행 계약 revision/SHA-256 snapshot과 계약·도구·예산·고위험 preflight fail-closed
- runner-side `workspace.file.v1`의 일반 파일, symlink 거부, 10 MiB 상한, streaming SHA-256 artifact manifest
- source-controlled verifier registry와 runner로 전달하는 immutable verifier key/digest/exact timeout, sanitized generation content fingerprint와 image lockfile digest
- 기본 비활성 Compose `runner` profile: raw source는 network 없는 `runner-stage`만 read-only로 읽고, stager는 `.publishing/<uuid>`에서 확인한 tree를 `generations/<uuid>`로 publish한 뒤 `current.v1.json`을 원자적으로 교체한다. directory entry는 bounded iterator로 읽으며 기본 50,000개(제외 경로 이름 포함), included regular file 512 MiB, 전체 90초를 넘기면 partial publish를 제거하고 기존 pointer를 보존한다. runner는 sanitized named volume을 read-only로 받으며 host Docker socket을 사용해야 하므로 root supervisor/TCB다. orphan recovery 전 candidate volume의 owner-bound atomic scope lease를 획득해 같은 stage/candidate volume·supervisor ID의 중복 supervisor를 차단한다. 정상 종료만 owner record를 대조해 lease를 해제하고 crash·record tamper 뒤 lease는 자동 회수하지 않는다. runner job에는 socket, DB/API/bootstrap/runner token, host credential을 전달하지 않는다.
- P0-4a/4b.0 candidate primitive는 runner만 writable로 mount한 별도 named volume에 pinned input generation의 exact workspace를 private publishing tree로 복사한다. trusted image-owned fixture 뒤 전체 tree를 다시 순회하여 scope 밖 변경, stage exclusion에 해당하는 민감 경로, symlink·special entry, 10 MiB 초과 변경 파일, traversal 상한 초과를 거부한다. 성공한 `candidate.v2.json`만 parent generation·workspace·scope digest·workspace fingerprint·변경 manifest SHA-256와 Issue ID·heartbeat run ID·실행 계약 revision/digest binding을 content digest와 함께 seal하고, exact pin은 manifest SHA-256까지 대조한다. P0-4b.1 `verification_batch`는 full sealed candidate pin의 모든 필드를 재검사한 뒤 candidate volume의 `candidates/<executionId>/workspace` 하나만 verifier Docker job에 `/input:ro`로 전달한다. current pointer fallback, stage volume 동시 mount, partial pin은 거부한다. candidate target에는 stage freshness를 적용하지 않는다. 실패하면 publishing/published tree를 제거한다. raw source·stage generation·`current.v1.json`은 이 primitive가 쓰지 않는다.
- P0-4b.2는 Worker 생성자에 내부 주입된 trusted receipt provider의 full receipt만 소비한다. Worker는 Issue·Builder heartbeat·실행 계약·logical workspace·normalized scope binding을 재검증한 exact candidate target만 batch로 보내고, target kind·candidate full provenance·batch-stable local verifier image ID를 Builder/Reviewer DB evidence와 review source에 pin한다. Reviewer는 같은 target·image ID만 재실행한다. Runtime/checkpoint/일반 API와 runner health는 candidate pin·receipt를 주지 않으며, malformed·foreign·tampered·partial receipt 또는 target/image mismatch·timeout은 fail-closed다.
- command verifier는 criterion마다 Docker Engine API v1.46 이상으로 별도 job을 만든다. job은 UID/GID 10002, `network=none`, read-only root filesystem, `CapDrop=ALL`, `no-new-privileges`, init, PID/CPU/memory/SHM 한도, private `/tmp` tmpfs와 resolved stage 또는 candidate subpath 하나의 `/input:ro` mount만 가진다. payload는 image `ENTRYPOINT`를 비우고 image-owned watchdog·harness만 실행한다. harness는 sealed input mount를 변경하지 않고 private tmpfs scratch copy만 owner-writable로 재귀 정규화해 toolchain을 실행하며, `npm run`이나 workspace lifecycle script를 호출하지 않는다. supervisor는 create 후 inspect가 image ID·빈 entrypoint·명령·환경 allowlist·mount·network·resource invariant를 만족할 때만 start하고 timeout/신호/오류 뒤 force-remove한다. watchdog은 supervisor crash 때 fixed timeout+5초에 same-UID process에 TERM, 5초 뒤 KILL을 보낸다. Worker-facing 오류 evidence는 HTTP status 또는 고정 inspect/cleanup category만 남기며 daemon 원문·host path·runtime 설정은 노출하지 않는다. startup orphan sweep은 owner-bound atomic lease를 보유한 runner만 수행하며 stage volume·candidate volume·stable deployment supervisor ID에서 파생한 v3 `com.r2studio.supervisor-scope` label이 같은 job만 회수한다. Compose 기본값은 project별 두 volume/ID를 분리하고, custom volume 또는 Compose 밖 배포는 고유·안정적인 ID와 volume 이름을 명시해야 하며, stale lease를 정리하기 전 기존 runner와 같은 scope job이 모두 종료됐음을 운영자가 확인해야 한다. v2 또는 scope-version label이 없는 legacy container는 자동 회수하지 않는다. cleanup 실패는 error다.
- `npm run test:e2e:runner`와 CI는 고유 Compose project·stage/candidate volume·image·supervisor ID에서 실제 runner HTTP batch, 중복 supervisor lease의 startup 거부, runner/anchor/sandbox image binding, 실행 중 inspect, artifact-only fast path와 TypeScript-negative command baseline, full sealed candidate pin의 exact candidate subpath mount, own v3 orphan 회수와 다른 supervisor ID 및 scope-version 없는 legacy sentinel 보존, container/volume/image cleanup을 확인한다. 이는 Engine wiring regression gate이며 external image provenance attestation은 아니다.
- command criterion을 하나 이상 포함한 `verification_batch`는 image-owned `r2studio.project.v1` control-plane profile의 `npm.typecheck.v1` baseline을 먼저 PASS해야 한다. `workspace.file.v1`만 포함한 batch는 command sandbox와 profile baseline 없이 stage artifact SHA-256만 만든다. profile은 candidate `tsconfig` 없이 fixed compiler config·baked suite를 사용하고, command batch response/DB evidence에는 profile 네 필드와 실제 baseline receipt(정의 digest, generation/workspace fingerprint, exit code, output hash)를 기록한다. Builder와 Reviewer의 profile은 정확히 같아야 하며 receipt는 각 run의 generation/fingerprint와 일치해야 한다.
- stager control socket: stale inode는 stage publish 전에 제거하고 healthcheck는 protocol probe round-trip으로 현재 process를 확인한다. Builder batch는 current pointer·raw source·generation workspace fingerprint가 전후 모두 같아야 하며, source hash 요청은 8개 연결, 1개 full-tree freshness 실행·2개 대기, 500ms read·4초 absolute check deadline과 AbortSignal 기반 fingerprint 중단으로 bounded fail-closed `422`를 적용한다. runner-stage의 snapshot publish 전체 wall-clock 상한은 기본 90초이며, runner health는 stager probe뿐 아니라 Docker API·seccomp·job image·named volume도 확인한다. `runner-stage` 자동 restart는 예기치 않은 publish를 막기 위해 비활성이다.
- Builder/Reviewer의 분리된 verifier batch, Builder original logical workspace·generation·workspace fingerprint·control profile pin, 현재 revision/digest 검사, 인증된 `owner`/`reviewer` review action
- API mutation의 업무 row와 audit/activity event를 하나의 transaction으로 기록해 event insert 실패 시 업무 변경도 rollback
- 유휴 PostgreSQL 연결 오류 listener, 단일 in-flight Worker scheduler, 마지막 tick 결과를 반영하는 loopback readiness, SIGTERM drain, Compose restart 정책
- request/response payload, Worker 오류·checkpoint·audit/activity payload, verifier excerpt에 대한 best-effort redaction. Worker failure fingerprint는 redaction 뒤 error class·source·정규화 message만 SHA-256으로 계산하며 credential·raw workspace·실행별 UUID/digest를 별도 관측 식별자로 보존하지 않는다.
- `X-Request-Id`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`
- API는 `R2STUDIO_API_CORS_ALLOWED_ORIGINS`의 exact HTTPS origin 외 browser 요청을 `403`으로 거부하고, cookie credential CORS를 열지 않는다. empty allowlist가 기본값이다. `/health`, `/ready`, 성공한 preflight 외 `/api`는 socket peer IP별 process-local bounded rate limit을 적용하며 proxy header는 신뢰하지 않는다. 추적 map은 10,000 client로 상한을 두고 포화 시 새 client를 `429`로 fail-closed한다.

redaction은 환경 변수 이름/알려진 token·URI 패턴/민감 object key 및 현재 환경의 일부 secret 값을 치환한다. arbitrary encoding, 짧은 비밀, artifact 파일, 이미 외부로 보낸 prompt·HTTP 요청, DB backup을 포괄적으로 탐지하지 못한다. secret manager나 data-loss-prevention 경계가 아니다.

## 아직 남은 위험

- bundled local runner는 authenticated health/capability/registry preflight와 fixed `verification_batch`를 제공하지만 `codex` capability는 제공하지 않는다. trusted stager는 exclusion 규칙에 정의된 credential·생성물 경로와 symbolic link를 제외한 raw source를 volume에 복사하고 atomic current generation pointer를 publish한다. Builder는 batch 전후 raw source/current generation 일치를, Reviewer는 Builder run의 original logical workspace·generation·workspace fingerprint pin을 검증한다. command에는 image lockfile digest가 적용되고, image-owned Docker job은 runner와 PID/UID/network을 공유하지 않는다. file verifier는 raw path 없이 trusted supervisor의 read-only generation 일반 파일만 capture해 logical relative path hash를 evidence에 남긴다. Worker는 response의 request ID, registry/contract digest, criterion ID/key/digest set, artifact binding, manifest SHA-256과 Reviewer pin을 다시 검증한다. 제외 목록은 secret scanner가 아니며 재publish는 operator action이다. generation directory는 runner 관점 append-only provenance일 뿐 host tamper-proof/WORM evidence가 아니고 automatic GC·retention·quota도 없다.
- command job에는 host `~/.codex`, `OPENAI_API_KEY`, DB/API/bootstrap token, runner token, Docker socket이 없고 scrubbed explicit environment allowlist만 전달한다. 그러나 root Docker-socket supervisor는 host-equivalent TCB이며 local Compose는 same-repository control-plane image build를 신뢰한다. `r2studio-runner-job:latest`는 create 직전 image ID로 resolve하지만 signed immutable external image 또는 그 digest를 evidence에 보존하지 않는다. `.dockerignore`와 stage filter는 `.env`, `.env.*`, `.envrc`, `.direnv`, `.r2studio-codex-home`을 포함한 npm/cloud/Codex credential 경로, key/certificate·log 파일, `coverage`/정의된 build output을 제외하지만 알려지지 않은 이름의 비밀은 보호하지 못한다. inline runner token 자체는 현재 개발 Compose environment이며 secret manager·rotation·job-scoped credential을 대체하지 않는다.
- image-owned profile은 candidate `tsconfig`과 Vite config로 typecheck/build 의미를 축소하는 우회, profile이 보호하는 verifier control-plane reference 변경을 fail-closed한다. 그러나 `npm.test.v1`의 candidate assertion·coverage는 기능 신호일 뿐 profile receipt의 독립 근거가 아니고, suite도 일반 제품 기능을 포괄하지 않는다. local Compose가 같은 repository에서 job image를 build하므로 profile trust는 `self_hosted_untrusted`다. injected profile receipt는 우발적인 asset mismatch만 검출하며 악성 image, OCI provenance, 서명·attestation을 막지 못한다. `network=none`, read-only input, non-root job은 이 공급망·의미적 한계를 해결하지 않는다.
- Docker `json-file` log rotation은 disk 사용을 제한하지만, 저장하는 stdout/stderr SHA-256과 excerpt는 Engine이 보존한 bounded stream의 값이다. full process output hash 또는 WORM evidence는 아니다.
- Worker image와 Compose service에는 Agent/Project source mount가 없다. Worker는 `workspace.file.v1` artifact metadata·realpath·manifest hash뿐 아니라 source tree fingerprint와 physical workspace resolution도 수행하지 않는다. 이는 tenant 또는 hostile Runtime의 완전한 경계는 아니다.
- raw path 미전송 보장은 Codex/verification batch와 allowlisted HTTP Runtime DTO에 적용된다. HTTP Runtime에는 canonical workspace path와 Codex home을 보내지 않고 logical workspace와 축소된 Agent 정책만 보낸다. task/Wiki/Skill 본문 자체는 업무 실행에 필요하므로 별도 content minimization·egress 정책이 남아 있다.
- runner stage는 read-only generation volume이며 Builder→Reviewer generation/logical workspace pin, bounded snapshot publish, command별 selected-subpath Docker mount는 구현되었다. 그러나 generation dir의 host-level immutable/WORM 보호, automatic GC, content retention, per-agent volume, VM backend, credential/egress broker, `workspace.file.v1`·Codex·일반 Runtime의 physical boundary는 후속 항목이다.
- P0-4a/4b.0 candidate volume은 runner root supervisor가 신뢰하는 내부 storage이며 WORM·독립 sandbox·untrusted execution job이 아니다. P0-4b.1은 `verification_batch`에서 full sealed candidate pin을 exact read-only target으로 검증하고, P0-4b.2는 Worker의 internal trusted receipt consumer가 binding을 재검증한 exact candidate target·full provenance·local image ID를 Builder/Reviewer DB evidence와 Issue review source에 결속한다. P0-4c `openai_responses` writer는 승인 manifest의 exact HTTPS origin·model·scope·runtime 한도와 runner의 read-only credential file을 모두 요구하며, 모델은 candidate workspace의 bounded read/list/write/delete 함수만 사용한다. write/delete는 scope 밖과 excluded path에서 거부되고 CandidateWorkspaceManager가 seal 전에 전체 diff·symlink·민감 경로를 다시 검사한다. manifest·credential·provider 준비가 하나라도 없으면 `candidate_writer` capability를 광고하지 않아 `candidate_required`는 checkout 전 `blocked`되고 stage fallback이 없다. public writer endpoint, candidate diff/review bundle, source apply, Codex capability는 제공하지 않는다. v1 manifest는 format mismatch로 fail-closed하며 재발행 외 자동 migration은 없다.
- source filter의 symlink 거부와 before/after fingerprint는 stage copy·fingerprint 사이에 hostile host process가 path를 교체하는 TOCTOU까지 막지 못한다. 현재 raw source는 operator가 소유하고 stage publish 동안 mutation하지 않는 trusted local tree여야 하며, descriptor 기반 `O_NOFOLLOW` traversal 전에는 source path를 적대적으로 쓰는 Builder를 수용하지 않는다.
- 기본 `codex_cli`는 trusted runner만 사용한다. 단, `R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL=1`인 개발 workstation은 host의 기존 ChatGPT Codex OAuth를 읽어 `--ephemeral --ignore-user-config`로 실행할 수 있다. 기본 sandbox는 `read-only`다. 운영자가 추가로 `R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL=1`을 명시하면 현재 논리 workspace에 한해 `workspace-write`를 허용한다. 이 예외는 계속 `evidence_only`, `filesystem` 단일 도구, network 금지이며 OAuth 파일을 Docker·DB·runner에 복사하거나 mount하지 않는다. host process 경계이므로 hostile prompt에 대한 production isolation, candidate receipt, source apply 또는 외부 action 권한을 제공하지 않는다.
- API auth는 API process에서 membership role을 판정한다. Worker는 PostgreSQL에 직접 연결하지만 `r2studio_worker` role과 `session_user` service identity mapping/RLS가 기본 회사 접근만 허용한다. 다중 회사 dispatch와 compromised API credential의 arbitrary context 설정 방지는 아직 없다. bootstrap credential은 `021` singleton binding 밖 tenant/identity bootstrap을 거부하고, superuser-only lifecycle이 one-shot 완료 뒤 LOGIN을 폐기한다.
- DB 재시작 뒤 pool 오류를 기록하고 다음 scheduler tick을 계속 시도한다. 마지막 tick 실패는 Worker loopback `/ready`를 503으로 내려 Compose가 관찰할 수 있지만, 실행 중 Runtime abort, stale lease 회수, durable instance/lease recovery는 아직 없다.
- CSRF 모델, TLS 종료, trusted-proxy/distributed rate limit, token expiration/rotation API, anomaly detection, immutable audit export가 없다.
- 실행 계약 `scope` include/exclude와 stop condition은 prompt/checkpoint 정책이다. path별 변경 차단, network containment, 실제 external action accounting·승인 resume은 없다.

## 프로덕션 전 필수 구현

1. OIDC 또는 관리형 identity provider, MFA, token lifecycle과 user-to-DB identity/claim proxy
2. multi-company Worker dispatcher, `FORCE RLS`용 controlled maintenance 경로
3. TLS, trusted-proxy/distributed rate limit, CSRF·abuse 정책, immutable audit export
4. secret manager, key rotation, redaction coverage 검증, retention·backup 정책
5. Docker command-job baseline 위의 VM/host hardening, per-agent volume, credential/egress broker, immutable signed external image, WORM evidence store·retention을 포함한 physical runner isolation
6. DNS-aware egress proxy/firewall과 Runtime별 최소 network/credential 권한
7. tool/action 위험 등급, dry-run, idempotency key, human approval, action/rollback accounting
8. prompt injection·악성 Wiki/Skill·symlink/DNS rebinding 회귀 테스트와 공급망 검사

P0-3b의 현재 단계는 Worker direct execution과 Worker source mount를 제거하고, 빈 DB에서 생성한 API/Worker/migrator/bootstrap DB role, tenant RLS, tenant-qualified composite FK와 derived-table trigger, auth Security Definer boundary를 실제 PostgreSQL verifier로 확인한 상태다. 기존 volume도 `db:bootstrap-roles`의 exact role topology/direct ACL preflight, `016`~`020` guard, `021` bootstrap binding, API·Worker·bootstrap startup assertion으로 fail-closed한다. `021`의 public wrapper는 관리자 singleton binding과 정확히 같은 tenant·identity·role·token label만 허용하고 unbound helper에는 runtime EXECUTE grant가 없다. superuser lifecycle은 active token handoff와 종료 session을 검증한 뒤 bootstrap LOGIN을 `NOLOGIN`으로 폐기하며, 재활성화에는 새 password가 필요하다. user-to-DB identity, multi-company Worker, `FORCE RLS` maintenance path와 P0-4c의 secret broker·egress isolation 경계는 아직 남아 있다. 기본 Worker는 approved OpenAI writer manifest와 credential mount가 없으면 `candidate_required`를 no-fallback `blocked`한다. WORM/retention/quota, host tamper-proof evidence, source descriptor traversal, per-agent volume, VM backend, signed immutable control-plane image와 independent external validation도 아직 없다.

## 비밀 관리

- `.env`와 bootstrap token은 커밋하지 않는다.
- `OPENAI_API_KEY`, `LLM_RUNTIME_TOKEN`, bootstrap token, Codex 인증 상태를 Wiki, Issue/Task checkpoint, artifact, 로그, API 응답에 넣지 않는다.
- Compose의 평문 environment는 개발용이다. 운영에서는 secret manager와 최소 권한 secret injection을 사용한다.
- redaction이 있어도 비밀을 prompt나 Runtime 입력에 전달하지 않는 것이 우선이다.

## 외부 행동 승인 기준

다음 행동은 구현되더라도 기본적으로 사람 승인이 필요하다.

- 외부 메시지 또는 문서 발송
- 배포, merge, release, DNS/인프라 변경
- 결제, 주문, 계정·권한 변경
- 데이터 삭제, overwrite, 공개 범위 변경
- 새로운 credential 또는 광범위한 filesystem 접근

승인 요청에는 대상, 예상 영향, 검증 결과, 복구 방법, idempotency key가 포함되어야 한다.
