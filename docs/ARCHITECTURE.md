# R2Studio 아키텍처

## 목표와 설계 원칙

R2Studio는 여러 LLM 직원을 지속적으로 실행하면서도 업무 상태와 지식을 검토 가능하게 유지한다.

- DB가 업무·정책·실행 상태의 유일한 권위 저장소다.
- Runtime은 교체 가능하며 동일한 구조화 결과 계약을 지킨다.
- 완료는 모델의 선언이 아니라 실제 산출물과 검증 근거로 판정한다.
- 장기기억은 승인된 Wiki이며 대화 전문이나 임의 embedding 저장소가 아니다.
- 외부·비가역 행동은 명시적 승인 경계 밖에서 실행하지 않는다.
- Issue 실행은 revision된 실행 계약의 checkout preflight를 통과한 뒤에만 시작한다. 현재 미구현된 제어는 로드맵에 표시한다.
- API request는 Bearer principal의 company membership/role로 범위를 정한다. 이는 application-level 경계이며 DB RLS/service role을 뜻하지 않는다.

## 컴포넌트

| 컴포넌트 | 책임 | 구현 |
|---|---|---|
| Web | 운영 대시보드 | React/Vite. Bearer token·선택 회사 ID를 sessionStorage에서 읽어 API 요청에 넣고, Project/Agent logical workspace와 Agent 실행 profile을 사용해 Issue 계약 기본값을 만든다. |
| API | Bearer principal 인증, company/role 검사, 입력 검증, 상태 전이, 조회, 승인 | Express/Zod, `src/server/` |
| Worker | scheduler, checkout, prompt 구성, Runtime 호출, 결과 저장 | `src/worker/` |
| Runtime | OpenAI Responses, Codex CLI, HTTP, deterministic adapter | `src/worker/runtime.ts` |
| PostgreSQL | 상태, lock, migration, audit | `db/` |
| Workspace | Builder는 Project 우선 logical workspace(없으면 Issue 담당 Agent, 다시 없으면 `agents/<slug>/workspace`)를 generation 안 canonical directory로 해석한다. Reviewer는 현재 Reviewer/Agent 설정을 다시 해석하지 않고 Builder evidence에 저장한 logical reference·generation·workspace fingerprint를 사용한다. | `{ rootKey, relativePath }` + runner stage generation |

## 배포 구조

```text
Authenticated API client / Browser :${R2STUDIO_WEB_PORT:-5174} → Web container :5173
    ↓ Bearer token + optional X-R2-Company-Id
Express API :3001 ─────┐
                       ├─ PostgreSQL :5432
Worker scheduler ──────┘
    ├─ OpenAI Responses API
    ├─ trusted Runner job API
    │   ├─ workspace.file verifier (runner direct, read-only)
    │   └─ Docker command job (UID 10002, network none, selected generation /input:ro)
    ├─ exact-origin allowlisted HTTP JSON Runtime
    └─ Deterministic Runtime

raw source → network-none runner-stage → named generation volume (read-only)
                                      ↓
             root Docker-socket runner supervisor (TCB) → disposable runner-job
                                      ↓
                    runner-owned candidate volume (P0-4a/4b.0 sealed producer binding only)
```

각 disposable runner-job은 stage volume과 stable deployment supervisor ID에서 파생한 scope label을 가진다. Compose 기본값은 project별 stage volume과 supervisor ID를 함께 분리하고, runner 재기동의 orphan recovery는 정확히 이 scope가 같은 이전 job만 회수한다. custom volume 또는 Compose 밖 배포는 고유·안정적인 supervisor ID를 명시해야 하며, 같은 ID의 runner는 동시에 하나만 활성화할 수 있다. v2는 scope-version 없는 legacy container를 자동 회수하지 않는다. 별도 candidate volume은 runner만 writable로 mount하며, P0-4a/4b.0 manager가 pinned stage generation을 copy-on-write candidate로 seal할 때만 사용한다. `candidate.v2.json`은 parent generation·scope·변경 digest뿐 아니라 Issue·heartbeat run·실행 계약 revision/digest binding을 content digest와 exact manifest pin에 함께 묶는다. 이 binding은 DB/Worker가 독립 검증하기 전에는 untrusted job mount나 Worker-visible API가 아니다. `scripts/runner-compose-e2e.ts`는 own orphan 회수, 같은 volume·다른 supervisor ID와 legacy sentinel 보존, runner/anchor/sandbox job image binding, candidate volume mount·fixture candidate manifest/binding·cleanup을 실제 Engine에서 검증하며 GitHub Actions gate에 포함된다.

Compose에서는 API와 Worker가 시작할 때 migration을 실행한다. migration runner는 하나의 DB session에서 advisory lock과 파일 단위 transaction을 유지하므로 동시에 시작해도 한 프로세스씩 적용한다. Worker scheduler는 single-flight라 긴 heartbeat가 다음 interval과 겹치지 않으며, 유휴 PostgreSQL 연결 오류를 기록한 뒤 다음 tick에서 새 연결로 재시도한다. Compose는 Worker에 `init`, `unless-stopped` restart policy, 2분 stop grace를 준다. 이는 단일 process의 개발 복원력이며 durable queue·lease recovery·physical runner isolation은 아니다.

## 업무 실행 흐름

1. Worker가 `active`이고 wake interval이 지난 직원을 조회한다.
2. Builder 또는 Reviewer는 후보 Issue를 transaction 안에서 `FOR UPDATE SKIP LOCKED`로 선택한다. Builder는 `todo`·`in_progress`, Reviewer는 아직 현재 revision evidence가 없는 `in_review` Issue만 고른다.
3. 현재 실행 계약 revision과 SHA-256 snapshot을 읽고 checkout preflight를 수행한다. Builder는 계약 누락·무결성 실패, Agent 도구 불일치, 고위험, `web` 도구, 외부 action 예산, Issue 반복·실패·예약 비용 상한, Agent 월 예산 부족, Codex 또는 등록 criterion이 있을 때 runner URL/token·인증된 `/v1/health`의 `ready`/`codex`·`verification_batch` capability를 Runtime 전에 확인한다. 하나라도 맞지 않으면 heartbeat run·lease·비용 예약 없이 `blocked` checkpoint/activity를 남긴다. Reviewer도 `verification_batch` capability를 verifier 시작 전에 확인한다.
4. 통과한 경우 heartbeat run을 만들고 Agent lease와 Issue lease를 run ID에 묶어 claim한다. Builder는 비용 예약까지 성공해야 Runtime으로 진행한다.
5. Builder는 Issue가 Project logical workspace에 연결되어 있으면 그것을, 아니면 Issue 담당 Agent의 logical workspace(없으면 `agents/<slug>/workspace`)를 사용한다. Worker는 reference 형식과 raw legacy `workspace_path`를 fail-closed로 검사할 뿐 physical directory를 해석하지 않는다. trusted runner만 선택 generation root의 `realpath` containment·symlink escape·실제 directory를 판정한다. Reviewer는 자신의 현재 workspace 설정을 다시 해석하지 않고 Builder run에 pin된 original logical reference를 사용한다.
6. Builder Runtime의 유효 도구 집합은 실행 계약 `allowedTools`로 축소하고, timeout은 `min(Agent maxRuntimeSeconds, contract maxRuntimeSeconds)`로 축소한다. 실행 계약의 scope·stop condition·rollback·escalation은 prompt와 checkpoint 지침으로 함께 전달된다.
7. 승인·범위·만료를 만족하는 Wiki 최대 12개와 승인된 Skill을 선택하고, 역할 정책·업무·수락 조건·실행 계약·컨텍스트·JSON 출력 계약으로 prompt를 구성한다. prompt와 Runtime 결과를 저장·전송하기 전 best-effort redaction을 적용한다.
8. Zod schema로 Runtime 결과를 검증한다.
9. 완료 후보면 Runtime checkpoint의 blocker를 확인한 뒤, 현재 criterion revision 전체를 trusted runner의 단일 `verification_batch`에 요청한다. 모든 batch는 먼저 `npm.typecheck.v1` control-plane profile baseline을 실행하며 source `tsconfig` 없이 fixed compiler config와 baked suite를 사용한다. Builder batch는 `current.v1.json`이 가리키는 generation 하나를 시작 시 고정하고 raw source/current pointer freshness를 전후로 확인한다. Worker는 logical workspace와 source-controlled criterion ID/key/digest·file artifact path만 보내며, source fingerprint·artifact metadata·realpath·manifest SHA-256·physical workspace access는 runner만 수행한다. Worker는 response의 request ID, registry/contract digest, criterion set, artifact binding, manifest SHA-256, generation provenance, `controlProfile`과 baseline receipt를 다시 검사한다.
10. Worker batch가 모든 criterion과 profile baseline을 PASS하고 generation provenance가 있으면 `in_review`로 전환하며, 같은 transaction에서 Builder verification run ID와 original logical workspace·generation ID/content SHA-256/stage format·workspace fingerprint 및 control profile을 Issue review source로 pin한다. 하나라도 없거나 불일치하면 `blocked`다. `checkpoint.verification`은 관찰 메모로만 저장한다.
11. 결과를 저장하기 직전에 status/version·계약 revision·Issue lease 만료 여부를 다시 확인한다. lease가 달라졌거나 만료되었으면 결과를 저장하지 않고 heartbeat run을 `superseded`로 기록한다.
12. 정상 결과의 상태 변경, checkpoint, work product, verifier batch/result, memory proposal, heartbeat run, activity/audit event를 같은 transaction으로 저장하고 Issue lease를 해제한다.
13. `in_review` Issue는 Reviewer Worker가 pin된 Builder logical workspace와 exact generation에서 현재 `criteriaRevision`·`statusVersion`·실행 계약 revision/digest·registry digest용 verifier를 별도 heartbeat에서 재실행한다. Reviewer batch는 Builder의 generation·workspace fingerprint 및 control profile 네 필드가 정확히 같고 자신의 baseline receipt도 그 generation/fingerprint에 결속돼야 하며, raw source의 현재 상태는 Reviewer 판정에 사용하지 않는다. pin이 없는 legacy `in_review` Issue는 fail-closed로 `blocked`다. PASS 뒤 같은 회사의 인증된 `owner` 또는 `reviewer` review action이 `done`을 확정한다.
14. Agent lease를 해제하고 다음 scheduler tick을 기다린다.

할당 업무가 없는 직원은 `last_heartbeat_at`만 갱신하며 LLM 호출과 heartbeat run을 만들지 않는다.

## 상태 전이와 Gate

| 주체 | 허용 전이 |
|---|---|
| 운영자 | `todo → in_progress\|blocked\|failed`, `in_progress → blocked\|failed`, `blocked → todo\|in_progress\|failed`, `failed → todo` |
| Worker | `todo → in_progress\|blocked\|in_review\|failed`, `in_progress → blocked\|in_review\|failed` |
| Reviewer | `in_review → done\|blocked` |

- 일반 `PATCH /issues/:id/status`는 `todo`, `in_progress`, `blocked`, `failed` 사이의 정해진 운영 전이만 수행한다. `in_review`, `done`, `needs_approval`은 이 경로에서 입력 검증으로 거부한다.
- 모든 Issue 상태 변경은 읽은 `status_version`을 `expectedStatusVersion`으로 제출하는 compare-and-swap(CAS)다. version 또는 출발 상태가 달라지면 `409`이고, 상태·comment·activity는 같은 transaction에서 rollback된다.
- 미완료 dependency가 있으면 진행·리뷰·완료 상태로 전환할 수 없다.
- Issue는 scope, 허용 도구, risk class, 반복·시간·비용·실패·외부 action 상한, stop condition, rollback, escalation owner를 가진 revision된 실행 계약이 있어야 checkout할 수 있다. 기존 Issue처럼 계약 revision이 없거나 snapshot digest가 맞지 않으면 fail-closed로 `blocked`가 된다.
- `done` 또는 `in_review`를 요청한 Runtime 결과는 blocker 없는 checkpoint와 현재 criterion revision·실행 계약 revision/digest 전체에 대응하는 Builder verifier PASS batch, 그리고 pin 가능한 generation·logical workspace·workspace fingerprint가 있을 때만 `in_review`가 된다. 모델의 verification 문장 수와 artifact 선언은 gate에 사용하지 않는다.
- `workspace.file.v1`은 runner의 sanitized stage 안에서 일반 파일·`realpath` containment·symlink 거부·10 MiB 상한·SHA-256을 확인한다. `npm.*` key는 Worker가 직접 실행하지 않고 source-controlled key/digest/timeout과 logical workspace를 trusted runner에 요청한다. legacy criterion·미등록 key·missing/symlink artifact·runner 부재는 fail-closed다.
- Reviewer Worker가 `in_review` Issue의 registry를 별도 batch로 재실행한다. batch는 현재 `criteria_revision`, `status_version`, 실행 계약 revision/digest, registry digest와 Builder review-source의 logical workspace·generation·workspace fingerprint까지 일치해야 한다. 정상 결과 batch의 실패 또는 pin 결손은 `blocked`, exact PASS batch는 인증된 `owner` 또는 `reviewer`의 review action을 통해 `done` 또는 `blocked`를 기록한다. review body는 caller가 지정하는 agent ID를 받지 않으며, human actor principal과 membership role을 audit에 기록한다.
- Builder의 고위험·`web`·`maxExternalActions > 0` 계약은 Issue Approval과 action accounting이 구현될 때까지 checkout 전에 `blocked`된다. 해당 계약은 Reviewer verifier도 시작하지 않는다.
- Goal의 `achieved`는 연결 Issue가 하나 이상이고 모두 `done`이며 work product가 있을 때만 허용된다.

세부 반복 계약은 [루프 엔지니어링](LOOP_ENGINEERING.md), API 상태 규칙은 [API 문서](API.md)를 따른다.

## 기억 수명

1. 작업 기억: Issue/Task 상태, 다음 행동, checkpoint
2. 실행 기억: heartbeat run과 activity/audit event
3. 후보 지식: 근거·재사용 조건·신뢰도를 가진 memory proposal
4. 장기 지식: 사람 승인 후 Wiki로 승격된 문서

Wiki 선택 우선순위는 policy, decision, learned, reference 순이며 범위와 현재 업무 관련성을 함께 적용한다. 만료 문서는 Runtime 컨텍스트에서 제외한다.

## Runtime 경계

### OpenAI Responses

직원별 model과 `OPENAI_API_KEY`를 사용한다. 응답 text를 Runtime schema로 검증한다. 현재 실제 token 사용량과 공급자 청구액 수집은 없다.

### Codex CLI

`codex_cli` 선택은 `RunnerCodexRuntime`으로 연결된다. Worker는 Codex binary를 설치하거나 `spawn`하지 않고, logical workspace·축소된 Agent 정책·redacted prompt만 `RunnerClient`의 trusted runner job API로 전달한다. `R2STUDIO_RUNNER_URL`/token, 인증된 `GET /v1/health`의 `ready=true`, `codex` capability가 모두 필요하며 하나라도 없으면 Builder와 Legacy Task는 heartbeat run, lease, 비용 예약 전에 `isolated_runner_unavailable`으로 `blocked`된다. 현재 bundled `runner` profile은 `codex` capability를 제공하지 않는다. P0-4a/4b.0 candidate volume은 input generation·scope·file hash·diff manifest와 sealed producer binding을 만드는 내부 primitive일 뿐, Codex 실행기·credential·egress·candidate verifier·Worker evidence binding을 제공하지 않는다. `task`, Wiki, Skill의 별도 객체와 raw canonical workspace path, Codex home, DB/API credential은 runner payload에 포함하지 않는다.

command와 workspace file verifier도 같은 client의 단일 `verification_batch`를 사용한다. command result는 `pass=exit 0`, `fail=nonzero exit`, `timeout/error=null exit` 불변식을, workspace file result는 `pass=exit 0`과 요청 key/digest·artifact path에 일치하는 non-null artifact manifest를 HTTP transport와 evidence 소비 지점에서 모두 검증한다. health는 registry digest와 control profile을 제공하고 Worker가 batch operation에 대해 이를 확인한다. bundled runner는 request의 command/argv/env/timeout/raw path/source fingerprint를 받지 않고 registry key/digest에서 timeout을 고정한다. 모든 batch는 `r2studio.project.v1` fixed baseline을 먼저 실행하고, response에는 profile 및 baseline 실행 receipt를 넣는다. `npm.typecheck.v1`은 candidate `tsconfig` 없이 생성 config와 baked suite를, `npm.build.v1`은 image-owned Vite config와 고정 entry·suite를 쓴다. `npm.test.v1`은 suite 뒤 candidate test corpus를 실행하지만 후보 assertion은 기능 신호일 뿐 profile의 독립 증거가 아니다. profile은 필수 source root/확장자, HTML shell과 좁은 verifier control-plane reference만 검사하며 일반 기능·coverage를 보장하지 않는다. stager는 raw source를 `.publishing/<uuid>`에 sanitized copy하고 before/after fingerprint를 비교한 뒤 `generations/<uuid>`와 원자적 `current.v1.json` pointer를 publish한다. source directory는 bounded iterator로 열거하며 기본 50,000 entry(제외 경로 이름 포함), included regular file 512 MiB, 전체 30초를 넘기면 partial publish를 제거하고 기존 pointer를 유지한다. runner는 batch 하나에서 pointer를 한 번만 읽는다. Builder는 current generation·raw source freshness를 전후 확인하고, Reviewer는 request에 있는 Builder generation pin과 original logical workspace·workspace fingerprint를 검증해 historical generation만 읽는다. startup은 stale socket을 제거하고 actual protocol probe가 응답할 때만 healthy이며, runner health도 stager probe·Docker API v1.46 이상·seccomp·job image·named stage volume을 모두 확인하지 못하면 `ready=false`와 빈 capability를 응답한다. socket request는 8개 connection·1개 실행/2개 대기·absolute deadline으로 제한해 overload를 `422`로 fail-closed 한다. Worker에는 Agent/Project mount가 없고 response binding만 검증한다. command criterion마다 root Docker-socket supervisor가 새 Docker job을 만들고, payload가 inherited image `ENTRYPOINT`를 비운 뒤 image-owned watchdog·harness만 실행한다. harness가 selected `generations/<id>/projects/default` 또는 agent workspace subpath 하나를 `/input:ro`로 mount해 scratch `/tmp/workspace`로 복사한 뒤 실행한다. job은 UID 10002, `network=none`, read-only root filesystem, `CapDrop=ALL`, `no-new-privileges`, PID/CPU/memory/SHM 한도와 private tmpfs만 가지며 Docker socket·DB/API/runner token은 받지 않는다. create 뒤 inspect가 이 불변식을 확인한 경우에만 start하고 timeout·signal·오류 뒤 force-remove하며 cleanup 실패는 PASS가 아니라 error다. image watchdog은 supervisor crash 뒤에도 fixed timeout+5초에 same-UID process를 TERM하고 5초 뒤 KILL하며 startup은 stage volume과 stable deployment supervisor ID에서 파생한 v2 scope label이 같은 orphan만 sweep한다. `workspace.file.v1`은 execution이 아니므로 trusted supervisor의 read-only generation 검증으로 남는다. generation은 runner read-only mount 관점의 append-only provenance이며 host tamper-proof/WORM evidence가 아니고 자동 GC·quota도 없다. local Compose profile은 같은 repository build context를 사용하므로 `self_hosted_untrusted`다. profile receipt가 asset mismatch를 감지해도 악성 image provenance를 검증하지 않으며, signed external image/OCI attestation은 후속 운영 요구사항이다. `runner-stage`는 자동 재시작하지 않으며 재publish 운영 절차는 [운영 가이드](OPERATIONS.md#command-verifier-runner)를 따른다.

### HTTP JSON

`LLM_RUNTIME_URL`의 origin은 `R2STUDIO_HTTP_RUNTIME_ORIGINS` JSON allowlist의 canonical exact HTTPS origin과 같아야 한다. userinfo, fragment, IP literal, loopback host, redirect는 거부되며 선택적 bearer token은 redaction 대상이다. 응답은 동일 Runtime schema를 통과한다. DNS pinning·egress proxy는 아직 없다.

### Deterministic

연결·scheduler·DB 흐름 검증용이다. 실제 제품 산출물을 만드는 Runtime으로 사용하지 않는다.

## 트랜잭션과 동시성

- API mutation의 business write와 audit/activity는 같은 `withTransaction` client에서 commit하거나 rollback한다. Worker의 정상 Issue 결과도 상태·checkpoint·evidence·run·audit을 같은 transaction으로 저장한다.
- Agent execution lease는 동일 직원의 중복 실행을 막고, Issue execution lease는 하나의 Issue를 Builder 또는 Reviewer 중 하나만 checkout하게 한다.
- Builder와 Reviewer의 Issue 선택은 `FOR UPDATE SKIP LOCKED`를 사용하고, lease claim은 status version·계약 revision·만료 조건을 다시 확인한다. Builder의 `in_review` 전이와 review-source pin, reviewer failure/reject/완료의 pin 해제는 해당 상태·evidence transaction에 함께 기록한다.
- migration은 하나의 `PoolClient`의 PostgreSQL advisory lock과 파일 단위 transaction으로 직렬화한다.
- Issue identifier는 PostgreSQL sequence로 생성해 동시 API 요청에서도 고유성을 보장한다.
- Issue 상태 변경은 `status_version`과 기존 status를 조건으로 하는 CAS이며, Worker도 같은 전이 모듈과 Issue lease를 사용한다. 따라서 stale API 요청과 lease를 잃은 Runtime/Reviewer 결과가 상태를 덮어쓰지 못하며, 후자는 `superseded` run으로 보존한다.
- lease 갱신·crash recovery, dependency cycle 등 남은 동시성 위험은 [데이터 모델](DATA_MODEL.md)에 기록한다.

## 안전 경계

- API와 Runtime 출력을 구조적으로 검증한다.
- `/api/health` 외 API는 Bearer token을 요구하고, 선택 company membership과 endpoint 역할을 application level에서 검사한다. human activity/audit에는 principal ID를 기록한다.
- request/response, Worker 오류, verifier excerpt, 저장 payload에는 best-effort redaction을 적용한다.
- workspace root allowlist는 raw host path를 API/DB 입력으로 받지 않고 logical reference를 canonical directory로 해석한다.
- filesystem verifier artifact는 유효 실행 workspace 안의 일반 파일이어야 하며, DB에는 host 절대 경로 대신 상대 경로·hash·크기·media type·resolved path hash만 남긴다.
- verifier registry는 source code에 고정되어 있고 criterion Runtime/API 입력은 command, argv, 환경을 제공할 수 없다. `npm.*`는 workspace package script가 아니라 image-owned harness mode를 선택하며 command는 Builder current generation 또는 Reviewer가 pin한 Builder logical workspace/generation의 selected subpath에서 disposable Docker job으로 실행된다.
- 승인되지 않은 Wiki와 Skill은 컨텍스트에 포함하지 않는다.
- 외부 발송, 배포, 결제, 삭제는 현재 도구로 제공하지 않는다.
- Issue Builder Runtime의 `allowedTools`는 계약 값으로 축소되고 timeout도 계약 상한으로 축소된다. 그러나 `allowedTools`는 외부 행동 adapter·OS 권한 allowlist 전체를 대체하지 않는다.
- 실행 계약의 scope include/exclude는 prompt와 checkpoint 정책이다. P0-4a/4b.0 candidate primitive는 sealed output의 **변경 경로**가 include/exclude와 민감 경로 규칙을 만족하는지만 후검사하고 producer metadata를 content digest에 묶지만, Runtime filesystem syscall·읽기 범위·DNS/network egress를 OS 수준에서 containment하지는 않는다.
- Builder의 고위험 계약과 외부 action 예산은 자동 실행하지 않고 checkout 전에 막는다. 승인 record·action accounting·idempotency가 생기기 전에는 이를 해제할 수 없다.

프로덕션 요구사항은 [보안 모델](SECURITY.md)을 따른다.

## 현재 제약

- API의 OIDC/MFA/token lifecycle, Worker service identity, PostgreSQL RLS/service role 부재
- 단일 scheduler와 DB polling
- Task/Issue 이중 실행 모델
- 실제 비용 정산, token telemetry, error fingerprint·stagnation 판정, retry backoff 부재
- OpenAPI, pagination, API versioning 부재
- 자동 backup, retention, distributed tracing 부재
- command verifier Docker job은 image-owned harness와 per-criterion network-none/read-only input 경계를 제공하지만, `workspace.file.v1`과 Codex/일반 Runtime은 아직 trusted supervisor 밖으로 격리되지 않는다. candidate primitive도 trusted runner 내부의 image-owned fixture만 검증했으며 future non-root execution job 또는 provider 경계가 아니다.
- generation directory와 Builder→Reviewer pin은 같은 staged contents를 재현하고 stage snapshot의 entry·byte·deadline은 제한하지만, host tamper-proof/WORM evidence, automatic GC·retention·quota, descriptor-based source traversal은 부재다.
- raw source의 concurrent symlink/path replacement TOCTOU, VM backend, per-agent volume, credential/egress broker, Docker-socket supervisor와 control-plane build context의 TCB 위험, DNS rebinding 방어 부재
- 실행 계약 scope의 OS 수준 집행, 외부 action accounting·승인 resume, lease 갱신/복구 부재
- benchmark suite 부재

구현 우선순위와 완료 정의는 [로드맵](ROADMAP.md)에 있다.
