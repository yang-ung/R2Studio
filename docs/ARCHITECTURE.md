# R2Studio 아키텍처

## 실패 자동 재시도

Worker는 실패를 checkpoint와 audit/activity에 기록한 후 `blocked`로 전환한다. 마지막 checkpoint에서 15초가 지난 뒤, 의존성이 충족되고 현재 execution contract revision의 failed heartbeat 수가 `maxFailures`보다 적은 Issue는 같은 scheduler tick에서 `todo`로 복귀한다. 다음 heartbeat가 이를 다시 claim하므로 bridge·runner 같은 일시 환경 복구는 사용자 개입 없이 재시도된다. 승인·외부 action·high-risk 정책 차단과 계약 실패 예산 소진은 자동 복귀하지 않는다.

## 목표와 설계 원칙

R2Studio는 여러 LLM 직원을 지속적으로 실행하면서도 업무 상태와 지식을 검토 가능하게 유지한다.

- DB가 업무·정책·실행 상태의 유일한 권위 저장소다.
- Runtime은 교체 가능하며 동일한 구조화 결과 계약을 지킨다.
- 완료는 모델의 선언이 아니라 실제 산출물과 검증 근거로 판정한다.
- 장기기억은 Project Wiki이며 대화 전문이나 임의 embedding 저장소가 아니다. 저위험 실행 지식은 해당 Project(동일 repository)에 즉시 축적되고, 중요 지식만 사람 승인 후보가 된다.
- 외부·비가역 행동은 명시적 승인 경계 밖에서 실행하지 않는다.
- Issue 실행은 revision된 실행 계약의 checkout preflight를 통과한 뒤에만 시작한다. 현재 미구현된 제어는 로드맵에 표시한다.
- API request는 Bearer principal의 company membership/role로 범위를 정하고, transaction-local company context를 DB에 전달한다. API/Worker runtime role의 tenant RLS, tenant-qualified composite FK, derived-table tenant-reference trigger가 별도 row/reference boundary를 적용한다.
- schema/auth owner가 이후 만드는 object의 자동 권한은 global·public default ACL에서도 owner-only여야 한다. runtime startup은 non-owner default grant 또는 grant option drift를 허용하지 않는다.

## 컴포넌트

| 컴포넌트 | 책임 | 구현 |
|---|---|---|
| Web | 운영 대시보드 | React/Vite. Bearer token·선택 회사 ID를 sessionStorage에서 읽어 API 요청에 넣고, Project/Agent logical workspace와 Agent 실행 profile을 사용해 Issue 계약 기본값을 만든다. |
| API | Bearer principal 인증, company/role 검사, 입력 검증, 상태 전이, 조회, 승인, API deployment readiness 판정 | Express/Zod, `src/server/` |
| Worker | scheduler, checkout, prompt 구성, Runtime 호출, 결과 저장 | `src/worker/` |
| Runtime | OpenAI Responses, Codex CLI, HTTP, deterministic adapter | `src/worker/runtime.ts` |
| PostgreSQL | 상태, lock, migration, audit | `db/` |
| Workspace | Builder는 Project 우선 logical workspace(없으면 Issue 담당 Agent, 다시 없으면 `agents/<slug>/workspace`)를 generation 안 canonical directory로 해석한다. `candidate_required` 계약은 Worker 생성자에 내부 주입된 trusted receipt provider가 제공한 full sealed pin만 사용할 수 있고, provider 부재는 checkout 전에 `blocked`, completion receipt 부재는 current-stage fallback 없이 `blocked`다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 current-stage branch를 쓴다. Worker는 candidate의 Issue/run/contract/workspace/scope binding을 재검증한다. Reviewer는 현재 Reviewer/Agent 설정을 다시 해석하지 않고 Builder evidence에 저장한 exact target·local image ID·logical reference·generation·workspace fingerprint를 사용한다. | `{ rootKey, relativePath }` + runner stage/candidate generation |

## 배포 구조

```text
Authenticated API client / Browser :${R2STUDIO_WEB_PORT:-5174} → Web container :5173
    ↓ Bearer token + optional X-R2-Company-Id
one-shot migrate (`r2studio_migrator`) → one-shot bootstrap (`r2studio_bootstrap`)
                                             ↓
Express API :3001 (`r2studio_api`) ────────┐
                                             ├─ PostgreSQL :5432
Worker scheduler (`r2studio_worker`) ──────┘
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
                    runner-owned candidate volume (P0-4a/4b.0 seal, P0-4b.1 candidate-only verifier target)
```

각 disposable runner-job은 stage volume, candidate volume, stable deployment supervisor ID에서 파생한 v3 scope label을 가진다. Compose 기본값은 project별 두 volume과 supervisor ID를 함께 분리한다. runner는 orphan recovery 전에 candidate volume의 `.r2studio-supervisor-leases/<v3 scope hash>`를 원자적으로 획득하므로, 같은 scope의 두 번째 runner는 readiness를 열거나 job을 회수하기 전에 실패한다. 정상 SIGTERM/SIGINT만 owner record를 대조해 lease를 해제하며, crash·owner record 변조 뒤 lease는 자동 삭제하지 않아 운영자 확인 전 재기동도 fail-closed한다. orphan recovery는 lease를 가진 runner가 정확히 이 v3 scope의 이전 job만 회수한다. custom volume 또는 Compose 밖 배포는 고유·안정적인 supervisor ID와 두 volume 이름을 명시해야 한다. v2 또는 scope-version 없는 legacy container는 자동 회수하지 않는다. 별도 candidate volume은 runner만 writable로 mount하며, P0-4a/4b.0 manager가 pinned stage generation을 copy-on-write candidate로 seal한다. P0-4b.1은 full sealed candidate pin을 재검사한 뒤 `candidates/<executionId>/workspace`만 verifier에 read-only로 전달한다. `candidate.v2.json`은 parent generation·scope·변경 digest뿐 아니라 Issue·heartbeat run·실행 계약 revision/digest binding을 content digest와 exact manifest pin에 함께 묶는다. P0-4b.2에서 Worker는 internal trusted receipt provider가 준 pin을 자체 binding 검증 뒤에만 evidence로 소비하고, DB/review source에는 exact target·candidate full provenance·batch-stable local verifier image ID를 저장한다. `candidate_required` 계약은 provider가 없으면 `candidate_receipt_provider_unavailable`으로 Runtime 전 checkout을 막고, completion receipt가 없으면 `candidate_receipt_missing`으로 current-stage fallback 없이 막는다. v1 `delivery_mode = NULL` snapshot은 기존 SHA를 보존한 채 API/UI에서 후보 요구 미기록으로 구분된다. 이 경계는 public receipt endpoint나 live writer, candidate diff/review bundle, source apply가 아니며 P0-4c 승인 전에는 `codex` capability도 없다. `scripts/runner-compose-e2e.ts`는 duplicate supervisor lease 거부, own orphan 회수, 같은 volume·다른 supervisor ID와 legacy sentinel 보존, batch-stable runner/anchor/sandbox job image binding, exact candidate subpath mount·fixture candidate manifest/binding·cleanup을 실제 Engine에서 검증하며 GitHub Actions gate에 포함된다.

Compose에서는 `migrate` one-shot service만 migration을 실행하고, `bootstrap` one-shot service가 auth bootstrap 함수를 호출한 뒤 API를 시작한다. migrator는 하나의 DB session에서 schema owner를 temporary `SET ROLE`하고 advisory lock과 파일 단위 transaction을 유지한다. `016`~`020`은 role·ACL·tenant reference·checksum drift를 fail-closed하고, `021`은 bootstrap LOGIN이 singleton binding과 정확히 같은 request만 위임하게 한다. bootstrap 성공 뒤에는 superuser-only `db:manage-bootstrap-login disable`이 usable access token·종료된 session을 검사해 `NOLOGIN`으로 전환하며, 재사용은 새 password를 갖는 explicit enable action이다. `db:bootstrap-roles`도 ownership 변경 전에 topology와 runtime ACL 경계를 검사하며 disabled bootstrap role을 drift로 복구하지 않는다. API·Worker·bootstrap startup assertion은 runtime role의 속성·membership·schema/database/인증 table privilege와 public `SECURITY DEFINER` allowlist drift를 검사한다. 불명 membership·직접 ACL·unknown definer·cross-tenant reference는 자동 revoke·수정하지 않으므로 기존 volume 전환은 서비스 중지·복구 가능한 backup·운영자 승인된 명시적 remediation·legacy credential 조치가 필요하다. Worker scheduler는 process 안에서 single-flight이고, 각 회사 tick은 PostgreSQL session advisory lock을 끝까지 보유해 다른 Worker process의 동시 tick을 이번 주기에서 무작업으로 끝낸다. process 또는 DB session이 종료되면 PostgreSQL이 fence를 해제한다. 각 tick 시작에는 만료·대체된 `started` run만 `superseded`로 회수하고 만료 lock을 해제한다. 유휴 PostgreSQL 연결 오류를 기록한 뒤 다음 tick에서 새 연결로 재시도한다. failed run은 redaction한 error class/fingerprint를 run·checkpoint·activity에 같은 transaction으로 저장하고 Issue를 blocked로 전환한다. Compose는 Worker에 `init`, `unless-stopped` restart policy, 2분 stop grace를 준다. 이는 Runtime abort나 durable queue·in-flight crash recovery·physical runner isolation은 아니다.

`019_default_privilege_guard.sql`은 `016`의 `IN SCHEMA public` revoke가 global function default의 `PUBLIC EXECUTE`를 상쇄하지 못한 PostgreSQL 합성 규칙을 보완한다. schema/auth owner의 global·public default ACL에서 owner 외 grant 또는 grant option이 있으면 기존 volume migration을 rollback하며 자동 회수하지 않는다. 새 volume init과 `db:bootstrap-roles`는 두 owner의 global PUBLIC default를 명시적으로 revoke한다. API·Worker·bootstrap은 startup에서 effective default ACL을 다시 계산해 이후 drift를 차단한다. 따라서 기존 volume 운영자는 backup 확인 후 오류에 나온 default privilege를 명시적으로 회수한 뒤에만 재실행한다.

### API liveness와 deployment readiness

API는 시작 시 `R2STUDIO_AUTH_MODE`를 `bootstrap` 또는 `preprovisioned`로 명시적으로 해석한다. `bootstrap`은 bootstrap token으로 local owner를 만들 수 있고, `preprovisioned`는 bootstrap token 없이 이미 provision된 인증 주체만 사용한다. `021`의 public wrapper는 관리자 singleton binding과 정확히 같은 요청만 원래 helper로 전달한다. bootstrap job 완료 뒤에는 superuser lifecycle CLI가 active token handoff와 session 종료를 검증한 뒤 DB LOGIN을 폐기한다. binding 변경은 superuser maintenance CLI만 가능하고 binding 없는 기존 tenant는 fail-closed하며, 재bootstrap은 새 password로 LOGIN을 명시 재활성화한 maintenance window에서만 수행한다. live candidate writer/production multi-tenant 승인 경계는 여전히 P1이다. Docker build는 모든 target image의 OCI `org.opencontainers.image.revision` label에 `R2STUDIO_BUILD_REVISION`을 bake한다. API·Worker·Web·trusted runner/runner-stage에는 runtime 환경변수도 bake하지만, disposable `runner-job`은 closed-set sandbox 환경을 보존하기 위해 label만 사용한다.

공개 `/api/health`는 최소 DB 연결만 확인한다. 공개 `/api/ready`는 현재 API artifact의 migration 이름·SHA-256 manifest와 DB 적용 이름·checksum의 정확한 일치, usable API 인증 주체, 기대 revision과 baked revision의 일치, unverified revision이 아님을 함께 판정한다. checksum 없는 legacy migration row와 checksum mismatch는 각각 기계 판정 가능한 `503` 사유다. API Compose healthcheck와 Web의 `depends_on`은 이 endpoint를 사용한다.

Web 대시보드는 운영 데이터를 읽는 데 집중한 shadcn 계열 surface를 사용한다. 기본 `업무` 탭은 Issue 보드와 실행 상태 요약만 보여주며, `프로젝트` 탭은 repository 단위로 실제 Issue·실행·검증·산출물·회의·협업 전달을 시간 순서 단계로 연결한다. `조직`은 목표·직원·협업, `지식`은 개인/공용 기억·Wiki·Skill, `운영 기록`은 실행·checkpoint·승인·레거시 Task를 분리한다. 모든 탭은 zinc 배경, white card, 8px 내외의 radius, 1px muted border, neutral primary button을 공통 primitive로 사용한다. 지식 탭은 같은 Card·Badge·Input 체계에서 실행 근거를 찾고 판별하는 화면이며, 데스크톱은 기록·본문·판단 대기열을 분리한다. 모바일 또는 coarse-pointer 환경에서는 인덱스를 `읽는 기록` 선택기로 대체하고, 헤더·신뢰 현황·검색·필터·본문·판단 대기열을 위에서 아래 한 열로 고정한다. CSS release key도 화면 계약마다 갱신해 개발 자산 캐시가 구형 3열 규칙을 재사용하지 못하게 한다. 범위·권위 필터와 제목·태그·본문 검색으로 Project 지식을 찾고, 정책·결정·학습·참조의 실행상 의미와 출처·경로·버전을 함께 표시한다. 탭별로 같은 맥락의 데이터만 표시한다. 프로젝트 파이프라인은 저장된 DB evidence만 집계하며, 제목/역할/부모 Issue 관계로 `기획 → 구현 → 독립 검증 → 릴리스 점검 → 후속 업무`를 분류한다. 게임 Project는 별도의 `게임 플레이 QA` quality gate를 보인다. 전용 QA Issue가 없으면 `미구성`으로 표시하며 파일 존재나 verifier PASS만으로 조작감·난이도·재미가 검증됐다고 표시하지 않는다. Issue 보드는 `대기·진행·검토·주의·완료` 흐름을 사용하며, 완료 열은 결과가 있을 때만 표시한다. 카드에는 Issue 식별자·우선순위·제목·프로젝트/목표·담당자·차단 여부·실행 준비 여부를 우선 표시하고 상세를 기본 진입점으로 둔다. 업무가 없을 때는 빈 열을 표시하지 않고 새 업무 생성 경로를 안내한다. 마지막 성공 dashboard 응답은 브라우저 `sessionStorage`에 UI 스냅샷으로만 저장해 재진입·polling 중 즉시 복원하며, 인증 또는 회사 선택 변경 시 즉시 폐기한다. 이 UI 표현은 권한이나 상태 전이의 근거가 아니며 API의 RBAC·검증 gate가 권위다.

`/api/ready=200`은 API data plane에만 대한 신호다. Worker는 loopback `127.0.0.1:3003`에서 `/health`와 `/ready`를 제공하며, `/ready`는 runner preflight 뒤 scheduler가 시작되고 마지막 tick이 성공했을 때만 200이다. tick 실패는 다음 성공까지 503으로 남아 Compose healthcheck가 process-only smoke를 통과시키지 않는다. 이는 durable worker instance·lease recovery나 Runtime credential/egress를 뜻하지 않으며 runner는 기본 비활성 Compose profile의 별도 authenticated health/capability 경계다. 따라서 API ready는 Worker scheduler·lease recovery, Runtime credential/egress, runner, `candidate_required` provider/writer의 준비 상태를 포함하거나 보장하지 않는다.

## 업무 실행 흐름

Web 업무 상세는 Shadcn식 `개요`·`활동`·`실행 기록` 탭으로 업무 내용과 최신 판단, 운영자 댓글·직원 보고, 기술 기록을 분리한다. 상단에는 Issue 식별자·상태·담당자·우선순위·차단 수만 고정해 보여주며, 원문 실행 기록은 기본 개요에 중복하지 않는다.

1. Worker가 `active`이고 wake interval이 지난 직원을 조회한다.
2. Builder 또는 Reviewer는 후보 Issue를 transaction 안에서 `FOR UPDATE SKIP LOCKED`로 선택한다. Builder는 `todo`·`in_progress`, Reviewer는 아직 현재 revision evidence가 없는 `in_review` Issue만 고른다.
3. 현재 실행 계약 revision과 SHA-256 snapshot을 읽고 checkout preflight를 수행한다. Builder는 계약 누락·무결성 실패, `candidate_required`에 필요한 trusted receipt provider 부재, Agent 도구 불일치, 고위험, `web` 도구, 외부 action 예산, Issue 반복·실패·예약 비용 상한, Agent 월 예산 부족, Codex 또는 등록 criterion이 있을 때 runner URL/token·인증된 `/v1/health`의 `ready`/`codex`·`verification_batch` capability를 Runtime 전에 확인한다. candidate provider 부재는 `candidate_receipt_provider_unavailable`으로, 나머지 하나라도 맞지 않으면 heartbeat run·lease·비용 예약 없이 `blocked` checkpoint/activity를 남긴다. Reviewer도 `verification_batch` capability를 verifier 시작 전에 확인한다.
4. 통과한 경우 heartbeat run을 만들고 Agent lease와 Issue lease를 run ID에 묶어 claim한다. Builder는 비용 예약까지 성공해야 Runtime으로 진행한다. Builder Runtime과 Reviewer verifier 실행 중에는 250ms 관측 loop가 동일 run·Issue status/version·계약 revision·Agent lock을 재확인하고, 남은 lease가 원래 기간의 1/3 이하일 때만 두 lease를 한 transaction으로 연장한다.
5. Builder는 Issue가 Project logical workspace에 연결되어 있으면 그것을, 아니면 Issue 담당 Agent의 logical workspace(없으면 `agents/<slug>/workspace`)를 사용한다. Worker는 reference 형식과 raw legacy `workspace_path`를 fail-closed로 검사할 뿐 physical directory를 해석하지 않는다. trusted runner만 선택 generation root의 `realpath` containment·symlink escape·실제 directory를 판정한다. Reviewer는 자신의 현재 workspace 설정을 다시 해석하지 않고 Builder run에 pin된 original logical reference를 사용한다.
6. Builder Runtime의 유효 도구 집합은 실행 계약 `allowedTools`로 축소하고, timeout은 `min(Agent maxRuntimeSeconds, contract maxRuntimeSeconds)`로 축소한다. 실행 계약의 scope·delivery mode·stop condition·rollback·escalation은 prompt와 checkpoint 지침으로 함께 전달된다.
7. 활성 `agent_prompt_profiles` revision을 checkout 시 고정하고, 승인·범위·만료를 만족하는 Wiki 최대 12개와 승인된 Skill을 선택한다. 외부 큐레이션 Skill은 고정 출처 revision·라이선스·목표·수락 기준·검증 계획을 함께 전달하되, Agent 또는 Issue의 도구 권한을 바꾸지 않는다. 역할 템플릿·직원 overlay·부서 정책·업무·수락 조건·실행 계약·프로젝트 엔진 프로필·컨텍스트·JSON 출력 계약 순으로 prompt를 구성한다. profile revision/content digest와 최종 prompt digest는 heartbeat에 저장하고 prompt 원문은 owner profile API로만 조회한다. prompt와 Runtime 결과를 저장·전송하기 전 best-effort redaction을 적용한다.
8. Zod schema로 Runtime 결과를 검증한다.
9. 완료 후보면 Runtime checkpoint의 blocker를 확인한 뒤, 현재 criterion revision 전체를 trusted runner의 단일 `verification_batch`에 요청한다. command criterion이 있는 batch만 먼저 `npm.typecheck.v1` control-plane profile baseline을 실행하며 source `tsconfig` 없이 fixed compiler config와 baked suite를 사용한다. `workspace.file.v1`만 가진 batch는 artifact manifest만 반환한다. Builder batch는 normal current-stage branch에서 `current.v1.json`이 가리키는 generation 하나를 시작 시 고정하고 raw source/current pointer freshness를 전후 확인한다. `candidate_required`는 internal provider의 current Issue·run·contract·workspace·scope binding이 맞는 full receipt가 있을 때만 sealed candidate target을 쓰며 receipt 부재면 verifier batch 없이 `candidate_receipt_missing`으로 끝난다. `evidence_only`와 v1 legacy snapshot만 receipt 부재에서 normal current-stage branch를 쓴다. Worker는 logical workspace와 source-controlled criterion ID/key/digest·file artifact path만 보내며, source fingerprint·artifact metadata·realpath·manifest SHA-256·physical workspace access는 runner만 수행한다. Worker는 response의 request ID, registry/contract digest, criterion set, artifact binding, manifest SHA-256, exact target, local image ID, generation provenance, command batch의 `controlProfile`과 baseline receipt를 다시 검사한다.

개발 workstation의 명시적 `R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL=1`은 예외적인 조사 runtime이다. `codex_cli`가 host OAuth를 통해 `--ephemeral --sandbox read-only`로 실행되지만, `evidence_only`와 `filesystem` 단일 도구만 수락하며 candidate writer, source apply, OAuth 전달, runner capability를 만들지 않는다.
10. Worker batch가 모든 criterion과 profile baseline을 PASS하고 complete target/image provenance가 있으면 `in_review`로 전환하며, 같은 transaction에서 Builder verification run ID와 exact target, original logical workspace·generation ID/content SHA-256/stage format·workspace fingerprint, control profile, local verifier image ID를 Issue review source로 pin한다. `candidate_required`는 candidate target과 provider receipt binding이 모두 있어야 하고 stage target으로 대체할 수 없다. 하나라도 없거나 불일치하면 `blocked`다. `checkpoint.verification`은 관찰 메모로만 저장한다.
11. 결과를 저장하기 직전에 status/version·계약 revision·Issue lease 만료 여부를 다시 확인한다. lease가 달라졌거나 만료되었으면 결과를 저장하지 않고 heartbeat run을 `superseded`로 기록한다.
12. 정상 결과의 상태 변경, checkpoint, work product, verifier batch/result, memory proposal, heartbeat run, activity/audit event를 같은 transaction으로 저장하고 Issue lease를 해제한다.
    Runtime은 전문 판단이 필요할 때 최대 세 건의 구조화 `collaborationRequests`를 반환할 수 있다. 실행 계약의 `collaborationPlan`은 Runtime 응답 누락에도 적용되는 필수 내부 전달 계획이다. Worker는 두 원천을 합쳐 동일 회사의 활성 직원 slug만 해석하고 자기 자신·알 수 없는 대상·같은 pending/accepted 요청은 무시한다. 유효 요청은 같은 transaction에서 handoff와 활동 기록으로 저장되며, 대표 heartbeat가 회의와 후속 Issue로 전환한다.
    `consultation`과 `review`는 수신 직원의 전문 판단을 받는 검토 Issue로, `reuse`만 수신 직원에게 실제 구현·재사용 업무를 위임하는 Issue로 전환한다. 하나의 기획 결과에 검토와 구현이 모두 필요하면 계약의 전달 계획에 두 요청을 분리해 기록한다.
13. `in_review` Issue는 Reviewer Worker가 pin된 Builder exact target·local verifier image ID·logical workspace·generation에서 현재 `criteriaRevision`·`statusVersion`·실행 계약 revision/digest·registry digest용 verifier를 별도 heartbeat에서 재실행한다. Reviewer batch는 Builder의 target/image, generation·workspace fingerprint 및 control profile 네 필드가 정확히 같고 자신의 baseline receipt도 그 target/generation/fingerprint에 결속돼야 하며, raw source의 현재 상태는 Reviewer 판정에 사용하지 않는다. target/image/candidate provenance가 없는 legacy·partial `in_review` Issue는 fail-closed로 `blocked`다. PASS 뒤 같은 회사의 인증된 `owner` 또는 `reviewer` review action이 `done`을 확정한다.
14. Agent lease를 해제하고 다음 scheduler tick을 기다린다. 같은 tick에서 due 직원은 최대 4명까지 병렬 heartbeat로 처리한다. Issue·agent lease와 회사 advisory fence가 서로 다른 직원의 실행 충돌 및 tick 중첩을 막으므로, 긴 Codex 실행이 대표·Reviewer·다른 담당자의 독립 업무를 직렬로 막지 않는다.

일반 직원은 배정된 runnable Issue·Task 또는 Reviewer 검토 대상이 없으면 scheduler 후보가 되지 않는다. 회사 전체총괄 한 명만 주기 점검에서 유휴 상태를 기록할 수 있다.

## 상태 전이와 Gate

| 주체 | 허용 전이 |
|---|---|
| 운영자 | `todo → in_progress\|blocked\|failed\|paused\|cancelled`, `in_progress → blocked\|failed\|paused\|cancelled`, `blocked → todo\|in_progress\|failed\|paused\|cancelled`, `in_review → paused\|cancelled`, `needs_approval → paused\|cancelled`, `failed → todo\|paused\|cancelled`, `paused → todo\|cancelled` |
| Worker | `todo → in_progress\|blocked\|in_review\|failed`, `in_progress → blocked\|in_review\|failed` |
| Reviewer | `in_review → done\|blocked` |

- 일반 `PATCH /issues/:id/status`는 `todo`, `in_progress`, `blocked`, `failed`, `paused` 사이의 정해진 운영 전이와 operator의 `cancelled` 전이만 수행한다. `in_review`, `done`, `needs_approval`은 이 경로의 target으로 입력 검증에서 거부한다.
- operator의 `paused`와 `cancelled`는 유효한 Issue checkout lease를 무효화하고 review-source pin을 비운 뒤 started heartbeat를 `superseded`로 기록한다. paused는 `todo`로만 재개하며 terminal cancelled와 달리 Issue를 보존한다. 늦은 Runtime 결과는 저장되지 않는다. Worker는 250ms 안에 이를 관찰해 signal-aware OpenAI·HTTP adapter와 로컬 Codex process group에 abort signal을 보내며 Agent lock은 Runtime `finally` 또는 lease 만료까지 유지한다. 기본 runner의 원격 Codex job·이미 시작된 외부 호출은 취소 endpoint가 없어 종료를 보장하지 않는다.
- 모든 Issue 상태 변경은 읽은 `status_version`을 `expectedStatusVersion`으로 제출하는 compare-and-swap(CAS)다. version 또는 출발 상태가 달라지면 `409`이고, 상태·comment·activity는 같은 transaction에서 rollback된다.
- 미완료 dependency가 있으면 진행·리뷰·완료 상태로 전환할 수 없다.
- Issue는 scope, 허용 도구, delivery mode, risk class, 반복·시간·비용·실패·외부 action 상한, stop condition, rollback, escalation owner를 가진 revision된 실행 계약이 있어야 checkout할 수 있다. 기존 Issue처럼 계약 revision이 없거나 snapshot digest가 맞지 않으면 fail-closed로 `blocked`가 된다. v1 snapshot의 `delivery_mode = NULL`은 후보 요구 미기록으로 표시하고 원래 SHA로 검증한다.
- `done` 또는 `in_review`를 요청한 Runtime 결과는 blocker 없는 checkpoint와 현재 criterion revision·실행 계약 revision/digest 전체에 대응하는 Builder verifier PASS batch, 그리고 pin 가능한 generation·logical workspace·workspace fingerprint가 있을 때만 `in_review`가 된다. `candidate_required`에는 trusted provider와 full sealed candidate receipt/target이 추가로 필요하며 provider 부재 또는 receipt 부재는 stage fallback 없이 `blocked`다. 모델의 verification 문장 수와 artifact 선언은 gate에 사용하지 않는다.
- `workspace.file.v1`은 runner의 sanitized stage 안에서 일반 파일·`realpath` containment·symlink 거부·10 MiB 상한·SHA-256을 확인한다. `npm.*` key는 Worker가 직접 실행하지 않고 source-controlled key/digest/timeout과 logical workspace를 trusted runner에 요청한다. legacy criterion·미등록 key·missing/symlink artifact·runner 부재는 fail-closed다.
- Reviewer Worker가 `in_review` Issue의 registry를 별도 batch로 재실행한다. batch는 현재 `criteria_revision`, `status_version`, 실행 계약 revision/digest, registry digest와 Builder review-source의 logical workspace·generation·workspace fingerprint까지 일치해야 한다. 정상 결과 batch의 실패 또는 pin 결손은 `blocked`, exact PASS batch는 인증된 `owner` 또는 `reviewer`의 review action을 통해 `done` 또는 `blocked`를 기록한다. review body는 caller가 지정하는 agent ID를 받지 않으며, human actor principal과 membership role을 audit에 기록한다.
- Builder의 고위험·`web`·`maxExternalActions > 0` 계약은 Issue Approval과 action accounting이 구현될 때까지 checkout 전에 `blocked`된다. 해당 계약은 Reviewer verifier도 시작하지 않는다.
- Goal의 `achieved`는 연결 Issue가 하나 이상이고 모두 `done`이며 work product가 있을 때만 허용된다.

세부 반복 계약은 [루프 엔지니어링](LOOP_ENGINEERING.md), API 상태 규칙은 [API 문서](API.md)를 따른다.

## 기억 수명

1. 작업 기억: Issue/Task 상태, 다음 행동, checkpoint
2. 실행 기억: heartbeat run과 activity/audit event
3. 후보 지식: 근거·재사용 조건·신뢰도를 가진 memory proposal
4. 장기 지식: 사람 승인 후 공용 Wiki 또는 해당 Agent의 개인 Wiki로 승격된 문서

Wiki 선택 우선순위는 policy, decision, learned, reference 순이며 범위와 현재 업무 관련성을 함께 적용한다. Agent가 자율 축적한 지식은 `scope=project`, `scope_ref=project.slug`, `source_project_id`로 저장되어 같은 Project의 workspace/repository 업무에만 포함된다. Runtime은 회사 정책·자신의 Agent scope·현재 Project scope만 읽고, 다른 Project 또는 다른 직원의 개인 Wiki는 포함하지 않는다. 외부 행동·권한/예산 확대·보안·비밀 관련 지식이나 Project를 결정할 수 없는 후보만 `pending` 승인 흐름으로 남는다.

## Runtime 경계

### OpenAI Responses

직원별 model과 `OPENAI_API_KEY`를 사용한다. 응답 text를 Runtime schema로 검증한다. 현재 실제 token 사용량과 공급자 청구액 수집은 없다.

### 자연어 Planner

Web의 한 줄 지시는 API의 `POST /api/commands`로 들어간다. API는 활성 직원 목록을 최소 문맥으로 전달해 OpenAI Chat Completions의 JSON 응답을 받고 Goal·첫 Issue·담당자·다음 행동만 schema로 검증한다. Planner 모델 설정이 없거나 응답이 유효하지 않으면 fail-closed로 `503`을 반환한다. 데이터 저장과 activity 기록은 하나의 DB transaction이다.

OpenAI API key가 없을 때에는 macOS host의 `planner-bridge`가 localhost-only로 실행하는 Codex OAuth 경로를 사용할 수 있다. Compose API는 `host.docker.internal`의 브리지와 token으로만 통신하며, 브리지는 `codex exec --ephemeral --ignore-user-config --sandbox read-only`를 고정한다. 브리지는 DB·API session·Runner credential을 받지 않고 plan JSON만 반환한다.

동일 host bridge는 `R2STUDIO_CODEX_EXECUTION_BRIDGE_URL`이 설정된 경우 `codex_cli` 직원의 저위험 `evidence_only` 실행도 수행한다. Worker는 고정된 `http://host.docker.internal:<port>/v1/runtime`과 bearer token만 사용하며 bridge는 host의 승인된 logical workspace를 다시 resolve한 뒤 `workspace-write` sandbox를 해당 workspace 하나에 한정한다. 결과는 Runtime JSON schema로 검증되어 checkpoint·협업 요청·project 지식 후보로만 DB에 기록된다. OAuth credential·DB credential·runner token은 서로 전달하지 않는다. 이 bridge는 live candidate writer/provider나 source apply 권한이 아니므로 `candidate_required` 계약의 sealed receipt gate를 대체하지 않는다.

bridge가 verifier artifact를 workspace에 남긴 경우 Worker는 verifier batch 직전에 trusted runner stage 재발행을 요청한다. 따라서 raw workspace를 직접 읽는 것은 stager뿐이며 runner job은 새 immutable generation에서만 artifact를 확인한다.

macOS Documents TCC와 Codex sandbox가 결합해 read-only QA artifact조차 열지 못하는 local workstation에는, 사용자 승인 하의 `danger-full-access` bridge opt-in이 있다. 이 값은 bridge process의 Codex shell sandbox만 확장하며 Worker 계약·candidate gate·외부 action gate를 해제하지 않는다. 운영 배포나 `candidate_required` source 변경에는 사용할 수 없다.

Planner는 실행 계약을 생성할 권한이 없다. API가 조사·계획 전용 `evidence_only`, `filesystem`, `low`, 외부 action 0 계약을 고정한다. 따라서 한 줄 지시는 운영 계획을 만들고 기존 Worker에게 checkout 가능한 첫 업무를 제공하지만, 외부 행동이나 source 변경 권한을 자동으로 넓히지 않는다. 실제 수행 가능 여부는 직원 Runtime·workspace·runner preflight가 별도로 판정한다.

## Third-party prompt library

`third_party/agency-agents/`에는 Agency Agents의 MIT 라이선스 snapshot을 원문·LICENSE·commit provenance와 함께 보관한다. 이 자료는 역할별 프롬프트와 산출물 형식의 참고 라이브러리다. 고용 API는 허용된 역할 템플릿만 immutable prompt-profile revision으로 고정하며, 외부 원문의 tool·권한·실행 지시는 R2Studio 실행 계약이나 역할 RBAC를 바꾸지 않는다.

Owner는 Agency Agents 카탈로그에서 하나를 선택해 새 직원을 고용할 수 있다. 이때 API는 vendored snapshot의 frontmatter agent file만 허용하고, 원문을 새 직원의 `system_prompt`와 활성 prompt-profile v1에 같은 transaction으로 저장한다. 따라서 고용 순간의 upstream commit·파일 내용은 재현 가능하지만, 원본의 script·integration·tool 설정은 실행하지 않으며 새 직원의 허용 도구는 기본 `filesystem` 하나로 제한된다. 이후 커스터마이즈는 새 immutable prompt-profile revision을 만들고 owner가 승인·활성화한다.

직원 협업은 `agent_collaboration_handoffs`의 Issue 기반 요청으로 모델링한다. 역할 프롬프트와 담당 Issue는 각 직원의 지속 책임을 정하고, handoff는 다른 전문 역할에 검토·재사용·자문을 요청하는 보조 컨텍스트다. API는 각 요청에 연결 Issue의 기록된 work product 제목을 조회해 수신 직원의 Runtime prompt에 최대 12건을 넣는다.

대표가 handoff를 수락하면 `agent_meetings`에 안건을 열고, 요청자의 최초 제안·수신 직원의 checkpoint·Reviewer 결과를 `agent_meeting_contributions`로 분리해 남긴다. 표준 회의는 제안 → 독립 검토 → 원 제안자의 반론 순서로 진행되며, 반론 업무에는 앞선 회의록 전문을 전달한다. Issue 상세의 회의 탭은 안건, 참여자별 제안/검토/이견/권고, 대표 결정을 보여 준다. 마지막 반론 Issue가 low-risk `evidence_only` 계약에서 독립 verifier PASS를 받아야만 대표 결정이 자동 기록된다. 그 밖의 위험도, 외부 action, 또는 근거 부족은 `needs_approval`로 남아 사용자 판단을 요구한다.

대표(`heartbeat_mode=executive`)는 일반 구현을 직접 수행하지 않는다. 매 heartbeat에서 아직 후속 업무가 없는 pending handoff 하나를 선택해 수신 직원에게 부모 Issue 기반 후속 업무를 생성하고, handoff를 `accepted`로 전이한다. `consultation`·`review`는 `review.md` 존재 verifier를 가진 독립 검토 업무로, `reuse`는 `index.html`·`game.js`·`implementation.md` 존재 verifier를 모두 가진 실제 구현 업무로 전환한다. 구현 지시는 `review.md`가 있을 때만 이를 반영하고, 항상 프로젝트 기획 문서도 근거로 사용한다. 모든 후속 업무는 수신 직원의 기본 `filesystem` 도구만 쓰는 low-risk·외부 action 0 실행 계약을 사용한다. 이 대표 결정은 원 Issue의 `executive.meeting.decision` activity와 Markdown comment로 남는다. pending handoff가 없을 때는 직원의 heartbeat 시각만 갱신하며 회의·감사 이벤트를 남기지 않는다. 배포·외부 발송·결제·삭제·권한 확대·예산 또는 scope 확장은 이 경로에서 생성할 수 없으며 사용자 승인 흐름으로 이관해야 한다.

대표 heartbeat는 `active` Project/Goal도 통합한다. 해당 Project 또는 Goal에 연결된 Issue가 하나 이상 있고 모두 `done`이며 work product가 하나 이상일 때만 Project를 `completed`, Goal을 `achieved`로 전이하고 근거를 activity/audit에 남긴다. `web_game`은 대표가 Game Designer 우선(없으면 QA/Test, 마지막으로 Reviewer)으로 `[게임 플레이 QA]` Issue를 만들고, 게임별 `gameplay-qa-scenario.json`의 제한된 입력 choreography를 host browser에서 실제 실행한다. 실행 결과는 `gameplay-qa-evidence.json`(상태·console 오류·scenario hash·screenshot hash), `gameplay-qa-screenshot.png`, 정형 `gameplay-qa-report.md`로 분리되며 모두 독립 `workspace.file.v1` verifier를 통과해야 한다. browser console 오류 또는 evidence 생성 실패는 fail-closed다. 그 뒤 실제 플레이 경험의 수용은 owner/approver에게 `needs_approval` gate로 이관한다. gate가 `passed`가 아니면 Issue가 전부 done이어도 Project/Goal은 완료되지 않는다. 이 상태 전이는 외부 action이 아닌 내부 완료 정리이며, 미완료·차단·취소 Issue나 산출물 없는 Goal을 자동으로 승격하지 않는다.

### Codex CLI

`codex_cli` 선택은 `RunnerCodexRuntime`으로 연결된다. Worker는 Codex binary를 설치하거나 `spawn`하지 않고, logical workspace·축소된 Agent 정책·redacted prompt만 `RunnerClient`의 trusted runner job API로 전달한다. `R2STUDIO_RUNNER_URL`/token, 인증된 `GET /v1/health`의 `ready=true`, `codex` capability가 모두 필요하며 하나라도 없으면 Builder와 Legacy Task는 heartbeat run, lease, 비용 예약 전에 `isolated_runner_unavailable`으로 `blocked`된다. 현재 bundled `runner` profile은 `codex`, candidate receipt, candidate writer capability를 제공하지 않는다. P0-4b.2는 preconfigured internal receipt consumer/evidence path만 제공하며 live candidate producer, Codex credential·egress는 P0-4c 승인 후 범위다. `task`, Wiki, Skill의 별도 객체와 raw canonical workspace path, Codex home, DB/API credential은 runner payload에 포함하지 않는다.

command와 workspace file verifier는 같은 client의 단일 `verification_batch`를 사용한다. strict `verificationTarget`은 `{ kind: "current_stage", workspace }`, `{ kind: "stage_pin", pin }`, `{ kind: "candidate", pin }` 중 하나이며 request의 raw path·command·argv·env·timeout·source fingerprint를 허용하지 않는다. `current_stage`는 batch 시작에 stage pin으로 resolve되어 response의 `resolvedVerificationTarget`에 반환되고 이 경우에만 raw source/current pointer freshness를 검사한다. `stage_pin`과 `candidate`는 current pointer fallback 없이 exact full pin만 사용한다. candidate pin은 sealed manifest, producer binding, parent generation, scope/change digest와 fingerprint를 재검사한다. command verifier는 candidate volume의 `candidates/<executionId>/workspace` 하나만 Docker job에 `/input:ro`로 mount하고 harness는 sealed input mount를 유지한 채 private tmpfs scratch copy만 owner-writable로 재귀 정규화해 toolchain을 실행한다. `workspace.file.v1`은 같은 resolved candidate path를 trusted runner가 직접 read-only 검증한다. stage와 candidate volume을 함께 job에 mount하지 않는다. Worker는 Runtime/API/checkpoint 입력이 아니라 internal trusted receipt provider가 준 full receipt만 candidate target으로 전송하고 response target/full pin/image ID를 DB evidence에 다시 결속한다. command result는 `pass=exit 0`, `fail=nonzero exit`, `timeout/error=null exit`이고 workspace file result는 요청 key/digest·artifact path에 맞는 non-null artifact manifest를 요구한다. 모든 batch는 fixed baseline을 먼저 실행하며, Docker job은 batch 시작에 해석한 local image ID 하나, UID 10002, `network=none`, read-only root filesystem, capability 없음, single `/input:ro` mount, resource limit을 가진다. supervisor는 inspect 불변식이 맞을 때만 start하고 cleanup 실패는 error다. startup orphan sweep은 stage volume·candidate volume·stable supervisor ID의 v3 scope가 같은 job만 대상으로 하며 v2 또는 scope-version 없는 legacy container를 자동 회수하지 않는다. generation은 runner 관점 append-only provenance이고 local Compose profile/image ID는 `self_hosted_untrusted`라 WORM 또는 signed external evidence가 아니다.

### HTTP JSON

`LLM_RUNTIME_URL`의 origin은 `R2STUDIO_HTTP_RUNTIME_ORIGINS` JSON allowlist의 canonical exact HTTPS origin과 같아야 한다. userinfo, fragment, IP literal, loopback host, redirect는 거부되며 선택적 bearer token은 redaction 대상이다. 응답은 동일 Runtime schema를 통과한다. DNS pinning·egress proxy는 아직 없다.

### Deterministic

연결·scheduler·DB 흐름 검증용이다. 실제 제품 산출물을 만드는 Runtime으로 사용하지 않는다.

## 트랜잭션과 동시성

- API mutation의 business write와 audit/activity는 같은 `withTransaction` client에서 commit하거나 rollback한다. Worker의 정상 Issue 결과도 상태·checkpoint·evidence·run·audit을 같은 transaction으로 저장한다.
- Agent execution lease는 동일 직원의 중복 실행을 막고, Issue execution lease는 하나의 Issue를 Builder 또는 Reviewer 중 하나만 checkout하게 한다.
- Builder와 Reviewer의 Issue 선택은 `FOR UPDATE SKIP LOCKED`를 사용하고, lease claim은 status version·계약 revision·만료 조건을 다시 확인한다. Builder Runtime과 Reviewer verifier는 같은 run·Issue status/version·계약 revision·Agent lock이 모두 살아 있을 때만 lease를 갱신하며, pause/cancel·대체·만료 시에는 갱신하지 않고 결과를 격리한다. Builder의 `in_review` 전이와 review-source pin, reviewer failure/reject/완료의 pin 해제는 해당 상태·evidence transaction에 함께 기록한다.
- migration은 하나의 `PoolClient`의 PostgreSQL advisory lock과 파일 단위 transaction으로 직렬화한다.
- Issue identifier는 PostgreSQL sequence로 생성해 동시 API 요청에서도 고유성을 보장한다.
- Issue 상태 변경은 `status_version`과 기존 status를 조건으로 하는 CAS이며, Worker도 같은 전이 모듈과 Issue lease를 사용한다. 따라서 stale API 요청과 lease를 잃은 Runtime/Reviewer 결과가 상태를 덮어쓰지 못하며, 후자는 `superseded` run으로 보존한다.
- 회사별 Worker tick fencing은 PostgreSQL session advisory lock으로 구현됐지만, durable in-flight crash recovery는 남은 동시성 위험으로 [데이터 모델](DATA_MODEL.md)에 기록한다.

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
- 실행 계약의 scope include/exclude는 prompt와 checkpoint 정책이다. P0-4a/4b.0 candidate primitive는 sealed output의 **변경 경로**를 후검사하고 producer metadata를 content digest에 묶으며, P0-4b.1은 그 full sealed pin을 exact read-only verifier target으로 사용한다. P0-4b.2는 receipt binding과 DB evidence equality를 만들지만 Runtime filesystem syscall·읽기 범위·DNS/network egress를 OS 수준에서 containment하지 않으며 live writer/provider 권한도 만들지 않는다.
- Builder의 고위험 계약과 외부 action 예산은 자동 실행하지 않고 checkout 전에 막는다. 승인 record·action accounting·idempotency가 생기기 전에는 이를 해제할 수 없다.
- `candidate_required`는 Worker의 `RunnerCandidateReceiptProvider`가 checkout 전에 runner `candidate_writer` capability를 확인한다. Runner는 strict request에서 binding·logical workspace·scope·업무 지시문만 받고, 실제 provider에는 runner가 만든 private candidate publishing workspace만 전달한다. P0-4c는 승인 manifest와 read-only credential file이 모두 있는 경우 `openai_responses` writer를 활성화한다. 모델은 제한된 read/list/write/delete 함수로 candidate workspace만 다루며 write/delete는 계약 scope 안에서만 허용된다. manifest·credential·provider health 중 하나라도 없으면 capability를 광고하지 않는다. source apply와 `codex_cli` writer는 별도 승인 경계로 남는다.

프로덕션 요구사항은 [보안 모델](SECURITY.md)을 따른다.

## 현재 제약

- API의 OIDC/MFA/token lifecycle, user-to-DB identity, 다중 회사 Worker dispatcher, `FORCE RLS`용 controlled maintenance path
- 단일 scheduler와 DB polling
- Task/Issue 이중 실행 모델
- 실제 비용 정산, token telemetry, error fingerprint·stagnation 판정, retry backoff 부재
- OpenAPI, pagination, API versioning 부재
- 자동 backup, retention, distributed tracing 부재
- command verifier Docker job은 image-owned harness와 per-criterion network-none/read-only input 경계를 제공하지만, `workspace.file.v1`과 Codex/일반 Runtime은 아직 trusted supervisor 밖으로 격리되지 않는다. P0-4c OpenAI writer는 runner process의 secret file과 exact HTTPS provider origin을 사용하고 candidate tree의 제한된 함수 도구만 제공한다. 이는 VM 격리·독립 credential broker·실제 비용 계수·candidate diff/review bundle·Codex capability를 대체하지 않으며 source apply는 구현되지 않았다.
- generation directory와 Builder→Reviewer pin은 같은 staged contents를 재현하고 stage snapshot의 entry·byte·deadline은 제한하지만, host tamper-proof/WORM evidence, automatic GC·retention·quota, descriptor-based source traversal은 부재다.
- raw source의 concurrent symlink/path replacement TOCTOU, VM backend, per-agent volume, credential/egress broker, Docker-socket supervisor와 control-plane build context의 TCB 위험, DNS rebinding 방어 부재
- 실행 계약 scope의 OS 수준 집행, 외부 action accounting·승인 resume, durable in-flight crash recovery 부재
- benchmark suite 부재

구현 우선순위와 완료 정의는 [로드맵](ROADMAP.md)에 있다.
# Prime continuity adoption

Prime의 continual harness와 A2A는 Worker 실행 권한과 분리된다. `learning_proposals`는 Builder verifier PASS 뒤에만 만들 수 있고 승인 전에는 prompt profile, Skill, subagent spec을 활성화하지 않는다. collaboration handoff는 기존 Issue 중심 책임 모델을 유지하며 `agent_inbox_receipts`가 전달·수신 상태만 추적한다. Goal timeline은 lease·checkpoint·run을 읽기 전용으로 투영한다. 상세 계약은 [PRIME_CONTINUITY_ADOPTION.md](PRIME_CONTINUITY_ADOPTION.md)에 있다.
