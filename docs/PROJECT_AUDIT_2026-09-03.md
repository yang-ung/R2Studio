# R2Studio 프로젝트 종합 점검 보고서

## 0. 보고서 정보

| 항목 | 내용 |
|---|---|
| 점검 일시 | 2026-09-03 KST |
| 기준 소스 | `main` / `1a26268` |
| 점검 범위 | 목적·계약, 문서와 구현 정합성, 로컬/Compose 실행환경, 테스트·CI, 현재 실행 스택, 운영 데이터, 보안·운영 준비도 |
| 점검 방식 | 정적 대조, 표준 검증 명령 실행, 고유 Compose 환경 재현, 현재 스택 health/readiness 확인, 운영 DB 집계 확인 |
| 변경 범위 | 애플리케이션 코드·설정은 변경하지 않고 이 보고서, 후속 협업 계획, 문서 색인만 변경. live 통합 테스트가 DB fixture와 Agent 상태를 일시 변경한 뒤 bootstrap 로그인·Agent 상태·API readiness를 복원함 |
| 제외 사항 | 기존 untracked `runtime/`·`output/` 산출물은 소스 기준선으로 간주하지 않음 |
| 후속 실행 범위 | 고객·영업 기능이 아니라 Agent 협업 품질과 사용자 관찰·개입 UI/UX에 한정하며 [에이전트 협업 운영화 계획](AGENT_COLLABORATION_OPERATING_PLAN.md)에서 다룸 |

## 1. 종합 결론

R2Studio의 목적은 명확하고, 그 목적에 맞는 핵심 기술 구조도 상당 부분 준비되어 있다. 그러나 현재 상태는 **내부 개발용 프로토타입을 제한적으로 시연할 수 있는 수준**이며, **재현 가능한 정상 운영 환경이나 프로덕션 승격 가능 상태는 아니다**.

가장 중요한 결론은 다음과 같다.

1. Goal을 Issue로 분해하고, 제한된 실행 루프와 실제 verifier로 artifact/evidence를 만든 뒤 사람 검토와 학습으로 연결한다는 목적은 일관되고 타당하다.
2. PostgreSQL 권위 모델, lease/CAS, 실행 계약, Builder/Reviewer 분리, 격리 verifier, migration 검증, 감사 로그 등은 목적에 적합한 기반이다.
3. 현재 실행 중인 서비스는 health/readiness를 통과하지만, 빠른 시작 절차는 fresh 환경에서 실패하고 현재 `main` CI도 실패한다.
4. 승인되지 않은 `candidate_writer`가 실제로 광고·활성화될 수 있고, 명시적 실행 예산도 코드에서 상향된다. 두 문제는 시스템의 핵심 안전 계약을 무효화하므로 P0이다.
5. 현재 개발 DB 스냅샷은 프로세스가 동작했음을 보여 주지만, 높은 취소·재시도·차단 비율과 미완료 delivery gate 때문에 업무 루프의 정상 수렴을 보여 주지 못한다.

### 1.1 판정표

| 평가 영역 | 판정 | 핵심 근거 |
|---|---|---|
| 목적의 명확성 | 적합 | Goal → Issue → bounded loop → verification → review → memory 흐름이 문서화됨 |
| 아키텍처의 목적 적합성 | 조건부 적합 | DB 권위, lease/CAS, verifier 격리, provenance 기반이 양호하나 승인·예산 계약이 구현에서 우회됨 |
| 개발 빌드 환경 | 적합 | typecheck, unit, build, Compose config, 두 E2E 통과 |
| 신규 설치 재현성 | 부적합 | 문서의 `.env.example` 빠른 시작을 그대로 수행하면 migrate가 DB에 연결하지 못함 |
| 현재 소스의 통합 품질 | 부적합 | 현재 `main` CI 통합 테스트 43/44로 실패 |
| 현재 서비스 생존성 | 조건부 적합 | API·DB·Worker·Runner·Web은 응답하지만 revision provenance가 신뢰 불가 |
| 업무 루프 수렴성 | 미입증·판정 보류 | 개발 DB에 테스트·실험 이력이 섞여 제품 수렴률로 해석할 수 없고, 코드상 retry·gate 결함은 별도 확인됨 |
| 보안·승인 경계 | 부적합 | 미승인 writer capability 활성화, host 환경 상속, egress·권한·secret 경계 미완성 |
| 프로덕션 준비도 | 부적합 | OIDC/MFA, TLS, secret manager, HA, PITR, telemetry, WORM, 공급망 gate 등이 미완성 |

### 1.2 운영 판정

- **개발자 로컬 검증:** 가능
- **내부 통제 환경의 제한적 데모:** P0 기능을 봉쇄한 뒤 가능
- **자율 writer 실행:** 승인 전 금지
- **현재 `main` 배포:** 금지 — CI red
- **프로덕션·다중 tenant·비신뢰 입력 운영:** 불가
- **권고 인계 상태:** `needs_approval` — writer 봉쇄, token 회전, 서비스 재기동은 운영 변경 승인이 필요함

## 2. 목적과 준비 내용의 적절성

### 2.1 정의된 목적

`README.md:3-25`, `docs/ARCHITECTURE.md`, `docs/LOOP_ENGINEERING.md`가 정의하는 제품 목적은 다음과 같다.

- 사람이 Goal과 제약을 정의한다.
- 시스템이 Goal을 bounded Issue로 분해한다.
- AI 직원이 계약된 workspace·tool·예산 안에서 반복 실행한다.
- 실제 명령 또는 독립 evaluator가 결과를 검증한다.
- artifact, verification, checkpoint, handoff를 DB 권위 상태와 결속한다.
- 검토된 결과만 완료·재사용 가능한 지식으로 승격한다.

이 목적은 “에이전트가 작업했다고 주장하는 시스템”이 아니라 “재현 가능한 근거를 남기는 업무 실행 시스템”을 지향한다. 방향은 적절하다.

### 2.2 목적에 적합하게 준비된 기반

| 기반 | 평가 |
|---|---|
| PostgreSQL domain model과 43개 migration | Goal, Project, Issue, run, verification, audit, approval, memory를 지속 가능한 권위 상태로 관리함 |
| tenant-qualified FK, 역할 분리, RLS, migration checksum | 잘못된 tenant 접근과 schema drift를 fail-closed로 다루는 기반이 양호함 |
| lease, CAS, heartbeat, checkpoint, handoff | 중복 실행·유실·고아 작업을 다루는 구조가 목적에 적합함 |
| append-only execution contract와 provenance | 실행 시점 계약과 Builder→Reviewer 대상 결속을 추적할 수 있음 |
| Docker verifier job | non-root, network-none, read-only input, resource 제한을 적용한 검증 경로가 존재함 |
| Worker, API, Runner, React UI | 계획·스케줄·실행·검증·운영 화면의 수직 절편이 구현됨 |
| CI/E2E/통합 테스트 구조 | 단위 빌드뿐 아니라 migration, readiness, 실제 Runner를 확인하는 기반이 있음 |
| 운영·보안·계약 문서 | 의도와 미구현 범위를 상당히 구체적으로 기록함 |

### 2.3 목적 달성을 증명하기에 부족한 부분

기술 계약은 상세하지만 제품 수준의 수락 기준이 없다.

- 대상 사용자와 대표 업무 corpus가 고정되어 있지 않다.
- end-to-end 성공률, 사람 승인률, 비용, 지연, 재시도율, 취소율 목표가 없다.
- 현재 verifier registry는 파일 존재와 `npm` 명령 중심이라 산출물의 의미·품질을 충분히 판정하지 못한다.
- `docs/ROADMAP.md:239-249`도 eval/benchmark 미구현을 인정한다.

따라서 현재 근거로는 “기술 요소가 존재한다”는 판단은 가능하지만, “제품 목적을 반복적으로 달성한다”는 판단은 불가능하다.

## 3. 시스템 실행환경 점검

### 3.1 표준 검증 결과

| 검증 | 결과 | 해석 |
|---|---|---|
| `npm run typecheck` | PASS | TypeScript 정적 검증 통과 |
| `npm test` | PASS: 206, FAIL: 0, SKIP: 44 | unit 경로는 통과했으나 DB/API 통합 44개는 이 명령에서 skip |
| `npm run build` | PASS | 애플리케이션과 Web production build 성공 |
| `docker compose config --quiet` | PASS | 기본 Compose 구문·보간 유효 |
| `docker compose --profile runner config --quiet` | PASS | Runner profile 구문·보간 유효 |
| `npm run test:e2e:runner` | PASS | 고유 컨테이너/volume을 사용한 Runner E2E 통과 |
| `npm run test:e2e:compose-ready` | PASS | 고유 Compose 환경의 기본 readiness E2E 통과 |
| 현재 `main` CI | FAIL: integration 43/44 | hard budget 회귀로 현재 HEAD 승격 불가 |
| live 대상 `npm run test:integration` | PASS 40 / FAIL 4 / SKIP 0 | 운영 상태·Worker와 격리되지 않아 정식 통과 증거로 사용할 수 없음 |

현재 `main` 실패 근거는 [GitHub Actions run 33748227095](https://github.com/yang-ung/R2Studio/actions/runs/33748227095)다. `maxFailures: 1` 계약 뒤 Runtime 무호출을 기대하는 테스트에서 추가 호출이 발생했다.

### 3.2 확인한 도구 환경

| 구성 | 버전 |
|---|---|
| Host Node.js | 25.6.0 |
| Host npm | 11.8.0 |
| Docker | 29.2.1 |
| Docker Compose | 5.1.2 |
| Git | 2.50.1 |
| Container Node.js | 25.9.0 |
| PostgreSQL | 17.10 |

`package.json`에는 `engines`와 `packageManager`가 없고 `.nvmrc`/`.node-version`도 없다. 또한 Node 25는 점검 시점에 지원 종료된 비-LTS 계열이므로 [지원 중인 Node.js 릴리스](https://nodejs.org/en/about/previous-releases)로 고정해야 한다.

### 3.3 현재 실행 스택

점검 시점의 PostgreSQL, API, Worker, Runner stage, Runner, Web 컨테이너는 실행 중이었다.

- API `/api/health`: HTTP 200
- API `/api/ready`: HTTP 200, migration 43/43, bootstrap auth usable
- Web `/`: HTTP 200
- Worker `/ready`: HTTP 200, scheduler 시작, 최근 tick 성공
- Runner `/health`: HTTP 200, `verification_batch`, `candidate_receipt`, `candidate_writer` 광고

그러나 이 green 상태는 현재 소스의 신뢰 가능한 배포 증거가 아니다.

- checkout HEAD: `1a26268`
- API/Worker/Runner image label과 expected revision: `4af9d65`
- `docs/PROJECT_STATUS.md` 검증 기준: `39bd6c0`
- 일부 핵심 컨테이너 파일 hash는 checkout과 일치했으므로 단순히 “낡은 코드가 실행 중”이라고 단정할 수는 없다.
- readiness는 운영자가 넣은 build/expected 문자열의 자기 일치만 확인한다. 실제 Git tree 또는 image digest와 결속되지 않아 잘못된 provenance도 ready가 된다.

결론적으로 프로세스 생존성은 확인했지만, 배포 재현성과 provenance는 확인하지 못했다.

### 3.4 신규 설치 재현 실패

`README.md:51`의 다음 흐름은 그대로 실행하면 실패한다.

```bash
cp .env.example .env
export R2STUDIO_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export R2STUDIO_BUILD_REVISION="local-$(git rev-parse --short HEAD)"
export R2STUDIO_EXPECTED_BUILD_REVISION="$R2STUDIO_BUILD_REVISION"
docker compose up --build
```

원인은 `.env.example:10-14`의 역할별 PostgreSQL DSN이 모두 `localhost:5432`이고, Compose가 이를 컨테이너 환경에 그대로 우선 주입하기 때문이다. 컨테이너 안의 `localhost`는 PostgreSQL 서비스가 아니다.

고유 fresh Compose project에서 재현한 결과는 다음과 같다.

- PostgreSQL: healthy
- migrate: `ECONNREFUSED ::1/127.0.0.1:5432`
- migrate exit code: 1

호스트 CLI용 DSN과 Compose 내부 DSN을 분리하고, README에 있는 실제 빠른 시작 절차 전체를 CI fixture로 실행해야 한다.

DB 연결을 수정해도 현재 명령은 완전한 자율 실행 환경을 만들지 않는다.

- 기본 `docker compose up`은 profile 대상 Runner를 시작하지 않는다.
- `.env.example:68-69`는 execution bridge URL을 정의하지만 token은 비어 있다.
- `src/worker/runtime.ts:345-347`은 token 유효성보다 URL 환경 변수의 존재를 기준으로 bridge가 구성되었다고 판단한다.
- 그 결과 Issue가 host bridge 경로를 선택한 뒤 인증 설정 부재로 실패할 수 있다.

문서와 명령을 “control plane only”와 “full execution”으로 분리하고, 후자에는 Runner 또는 인증된 bridge의 실제 기동·capability smoke를 포함해야 한다.

### 3.5 현재 개발 DB 스냅샷이 보여 주는 상태

점검 시점 집계는 다음과 같다.

| 지표 | 관측값 |
|---|---:|
| Issue | 230 |
| 완료 | 39, 17% |
| 취소 | 191, 83% |
| Heartbeat run | 874 |
| Heartbeat 성공 / 실패 / superseded | 587 / 283 / 4 |
| `retry_scheduled` activity | 1,263 |
| `checkout.blocked` activity | 754 |
| Memory proposal pending | 9 |
| 활성 Project | 3 |

주요 checkout 차단 원인은 `execution_contract_integrity_failed` 395건, `iteration_budget_exhausted` 323건, `failure_budget_exhausted` 29건이다. 일부 Issue는 100회가 넘는 retry 기록을 가진다.

두 게임 Project의 gameplay gate는 `needs_approval`, web UI gate는 `blocked`였다. 연결된 QA Issue는 이미 `done`인 경우가 있어 gate 상태와 Issue 상태도 불일치한다. 이 데이터는 테스트·실험 이력이 섞였을 수 있으므로 제품 KPI로 일반화할 수는 없지만, 현재 업무 상태가 정상 수렴했다고 판단할 근거는 아니다.

## 4. 부족한 부분과 보완 방법

### 4.1 P0 — 자율 실행 전에 반드시 해결

#### P0-1. 미승인 `candidate_writer`가 fail-open으로 활성화됨

승인 계약은 manifest, 승인 기록, credential, immutable image, non-root 격리, provider-only egress, cleanup 검증이 끝나기 전 writer capability를 광고하지 말라고 요구한다.

- 계약: `docs/P0_4C_APPROVAL_GATE.md:3-61`
- 승인 기록: `docs/P0_4C_APPROVAL_RECORD_TEMPLATE.md:3-47`, 현재 draft
- 실제 provider fallback: `src/runner/host-codex-oauth-candidate-writer-provider.ts:40-50`
- Runner 조립: `src/runner/index.ts:98-108`

실제 환경에는 writer 전용 URL/token과 approval manifest가 없었지만 generic `R2STUDIO_PLANNER_BRIDGE_TOKEN`만으로 Runner가 `candidate_writer`를 광고했다. 구현된 approval manifest parser는 Runner 시작 경로에서 호출되지 않는다.

실행 경계도 승인 계약을 충족하지 못한다. 계약상 immutable non-root writer job이 존재해야 하지만, 실제로는 host writer와 root transfer helper 조합으로 대체되어 있다.

- `src/planner-bridge.ts:199-217`의 실제 writer는 container job이 아니라 host 로그인 사용자로 실행되는 `codex exec --sandbox workspace-write`다.
- `src/planner-bridge.ts:202,223-232`의 root transfer helper는 candidate volume 전체를 RW mount한다.
- mutable `r2studio-runner-job:latest`는 writer image가 아니라 transfer helper의 기본 image다.
- `runner_bridge` network는 `internal`이 아니어서 provider-only egress를 강제하지 못한다.
- non-root writer job, read-only rootfs, capability drop, no-new-privileges, 정확한 subpath mount 검증이 없다.

즉시 보완:

1. Worker를 일시정지한 뒤 Runner의 planner-token fallback과 writer endpoint를 비활성화한다.
2. 승인 전 Runner health가 `verification_batch`, `candidate_receipt`만 광고하는지 확인한다.
3. generic token을 회전하고 planner/writer token을 분리한다.

영구 보완과 verifier:

1. 승인된 manifest digest, exact image digest, 전용 secret reference, exact origin, egress policy가 모두 일치할 때만 executor를 조립한다.
2. `planner token only`, manifest 없음/draft, mutable image, credential 없음 각각에서 capability 비광고를 검증한다.
3. 별도 non-root writer job에 exact candidate subpath만 RW mount한다.
4. Docker inspect로 user, mount, rootfs, cap drop, no-new-privileges, PID/CPU/memory, immutable digest를 검사한다.
5. 외부·사설주소 egress 거부, secret의 env/log/DB 비노출, timeout 후 process/container/temp cleanup을 E2E로 검증한다.

#### P0-2. 명시적 hard budget이 코드에서 상향됨

`src/worker/worker.ts:318,324,1522-1525`는 `maxIterations`, `maxFailures`에 최소 3을 적용한다. 계약값이 1 또는 2여도 더 실행될 수 있어 비용·실패 중단 계약을 신뢰할 수 없다. 현재 `main` CI 실패가 이 회귀를 실제로 검출했다.

보완:

1. 계약 생성 시 기본값만 3으로 두고, 실행 시 저장된 maximum은 그대로 강제한다.
2. 최소 3이 제품 규칙이라면 DB/schema/API validation에서 3 미만을 거부하고 문서와 UI에 effective budget을 명시한다.
3. 숨은 `Math.max`/`GREATEST` 상향은 제거한다.

완료 verifier:

- `maxFailures=1`, `maxIterations=1` 도달 뒤 추가 heartbeat, lease, Runtime 호출, 비용 기록이 모두 0인지 PostgreSQL 통합 테스트로 확인한다.
- 현재 실패한 CI를 포함한 전체 required checks가 green이어야 한다.

#### P0-3. Host bridge가 process·credential 경계를 충분히 제한하지 않음

- Planner subprocess는 `src/planner-bridge.ts:164`에서 명시적 `env` 없이 실행되어 bridge host 환경 전체를 상속한다.
- repository `.env`와 host bridge env 파일 권한은 점검 시점에 `0644`였다.
- bridge는 `*:3004`에서 수신하며 endpoint들이 같은 bearer token을 공유한다.
- `src/planner-bridge.ts:350`의 QA 경로 검사는 문자열 containment 중심이어서 symlink 대상 쓰기 방어가 충분하지 않다.
- Web UI QA는 host Chromium에서 프로젝트 JavaScript를 실행하지만 request/egress 차단이 없다.
- subprocess timeout은 SIGTERM 이후 SIGKILL 절대 상한이 없다.

보완:

1. subprocess env를 PATH·locale·필요 최소값 allowlist로 재구성하고 credential broker를 분리한다.
2. env 파일을 `0600`으로 제한하고 token 회전·endpoint별 분리를 수행한다.
3. bridge를 loopback/Unix socket 또는 host firewall로 제한한다.
4. 모든 경로 component를 `lstat`/`realpath`하고 symlink·special file을 거부하며 no-follow/atomic write를 적용한다.
5. Browser route를 default-deny하고 필요한 local asset만 허용한다.
6. TERM→grace→KILL supervisor와 절대 deadline을 공통 적용한다.

완료 verifier:

- secret fixture가 child env, stdout/stderr, log, DB에 나타나지 않는다.
- workspace 밖 sentinel을 향한 symlink 공격이 실패하고 sentinel hash가 유지된다.
- 외부·loopback beacon 수신이 0건이다.
- SIGTERM 무시 fixture 이후 process, temp, container가 남지 않는다.

### 4.2 P1 — 내부 운영의 정상 수렴을 위해 해결

#### P1-1. retry 정책이 안정적 blocker까지 hot-loop함

`src/worker/worker.ts:282-348`의 재시도 경로는 15초 고정 지연 후 blocked Issue를 폭넓게 다시 enqueue한다. preflight blocker는 heartbeat run을 만들지 않아 시도 횟수가 증가하지 않는 경우가 있고, 최신 blocker reason의 retryability를 구분하지 않는다.

보완:

- blocker reason을 `retryable`, `approval_required`, `contract_invalid`, `terminal`로 분류한다.
- `next_retry_at`, preflight attempt count, exponential backoff와 jitter를 저장한다.
- 안정적 계약/승인/config 오류는 dead-letter 또는 수동 resume로 전환한다.
- 동일 blocker의 상한, backoff, 사람 이관을 통합 테스트한다.

#### P1-2. Delivery gate가 완료된 QA Issue와 재조정되지 않음

`src/worker/worker.ts:566-590`는 연결 Issue가 일시적으로 blocked가 되면 gate를 blocked로 바꾸지만, 이후 Issue가 done이어도 blocked→passed로 복구하는 경로가 없다. 실제 DB에서 연결 QA Issue가 done인데 web UI gate는 blocked였다.

보완:

- 연결 Issue의 최종 verified 상태를 기준으로 gate를 단조롭게 reconciliation한다.
- retryable Issue 상태만으로 gate를 영구 blocked 처리하지 않는다.
- `blocked → todo/in_review → done → passed` 회귀 테스트를 추가한다.

#### P1-3. 취소된 Issue가 Project/Goal 완료를 영구 차단함

`src/worker/worker.ts:646-680`의 완료 조건은 모든 Issue가 `done`이어야 한다. 현재 Project에는 cancelled Issue가 다수 존재하므로 gate를 통과해도 완료할 수 없다.

보완:

- cancelled가 superseded/out-of-scope/waived인지 구조화된 resolution으로 기록한다.
- 승인된 replacement 또는 waiver가 있는 cancelled Issue는 완료 판정에서 별도로 처리한다.
- 미해결 cancellation은 Project-level 결정으로 이관한다.

#### P1-4. API workspace 기본 경로가 실제 Compose mount와 불일치

- `.dockerignore:29`는 `runtime/agents`를 image에서 제외한다.
- `docker-compose.yml:83-88`은 API 허용 root에 `/app/runtime/agents`를 선언하지만 `runtime/projects`만 mount한다.
- live API container에서 agents root는 `ENOENT`, projects root만 directory였다.
- `src/worker/workspace-policy.ts:5`, `src/server/app.ts:458-462`는 workspace가 없는 Project를 기본 agents root 아래에 만들려 한다.

보완:

1. Project 기본 root와 Agent 기본 root를 별도 상수·타입으로 분리한다.
2. Project 기본값은 `projects/<slug>`로 고정한다.
3. 필요한 agents root를 API에 정확한 권한으로 mount하거나 API 쓰기 책임을 제거한다.
4. 실제 Compose E2E에 workspace 미지정 Project 생성과 Agent policy workspace 생성 smoke를 추가한다.

#### P1-5. 통합 테스트가 운영 상태와 격리되지 않음

live 대상 4개 실패는 기존 executive unique 충돌 1개, agents root 부재 2개, live Worker claim race 1개였다. 기본 DSN은 legacy volume credential과도 달라 44개가 `28P01`로 실패했다.

보완:

- 통합 테스트마다 고유 DB 또는 고유 Compose project를 사용한다.
- 독립 API를 띄우고 실제 Worker는 중지하거나 test 전용 queue/tenant를 사용한다.
- 기존 volume migration은 승인된 break-glass DSN과 명시적 전환 절차로 처리한다.
- 테스트 종료 시 DB, container, volume, credential 복원을 자동 검증한다.

#### P1-6. 완료 승인과 memory 신뢰 정책이 문서·코드에서 충돌

- Worker는 `low + evidence_only` Reviewer PASS를 자동 `done` 처리한다: `src/worker/worker.ts:1207-1217`.
- 여러 문서는 모든 `done` 전에 사람 review action이 필요하다고 기술한다.
- Worker는 고신뢰 Project memory를 `agent_autonomous` Wiki로 즉시 저장한다: `src/worker/worker.ts:1863-1876`.
- `src/worker/prompt.ts:19-53`는 이를 승인된 Wiki와 구분하지 않고 prompt에 포함한다.

보완:

- risk × review mode별 단일 상태 전이표를 계약의 권위 원본으로 만든다.
- 자동 완료 허용 여부를 API, Worker, UI, 문서, 테스트에 동일하게 반영한다.
- 사람 승인 shared Wiki와 project-local 자동 memory를 타입·표시·검색 정책으로 분리한다.
- 자동 memory에는 provenance, TTL, rollback, cross-project reuse 금지를 적용한다.

#### P1-7. 배포 provenance와 상태 문서가 current source를 증명하지 못함

보완:

1. build revision과 source tree digest를 CI가 직접 생성한다.
2. image digest, Git SHA, dirty 여부, migration set, test receipt를 서명된 release manifest에 결속한다.
3. readiness는 임의 환경 문자열이 아니라 manifest와 실제 binary/image identity를 검증한다.
4. `docs/PROJECT_STATUS.md`는 현 HEAD를 기준으로 자동 갱신하고 SHA가 다르면 CI에서 실패시킨다.
5. capability마다 `implemented`, `configured`, `default_enabled`, `approved`, `verified_at_sha`를 한 표로 관리한다.

#### P1-8. 문서·설정 drift

현재 확인된 불일치는 다음과 같다.

- Project workspace가 `agents/<slug>`와 `projects/<slug>`로 혼재
- API 문서의 `deliveryProfile`에 실제 `web_app` 누락
- stage timeout 30초/90초 혼재
- Runner startup timeout 60초/120초 혼재
- bridge bind가 문서에 따라 `127.0.0.1`/`0.0.0.0`로 혼재
- 실제 `/v1/candidate-writer`·QA endpoint가 일부 운영 문서에 누락
- fresh DB 개발 절차에 `auth:bootstrap` 누락
- `README.md`에 writer 구현·미구현·승인 전 금지가 동시에 존재
- `docs/ARCHITECTURE.md:55,162`의 writer/capability 없음 설명과 이후 host writer 구현 설명이 충돌
- `docs/TASK_CONTRACT_V0.1.md:33`의 manifest writer와 `:101,115`의 live producer 향후 구현 설명이 충돌
- `docs/OPERATIONS.md:230-236`에 OpenAI writer 경로와 writer 없음 설명이 함께 존재
- `docs/ROADMAP.md:136,306-309`에 부분 구현과 승인 뒤 구현 순서가 함께 존재
- `web/src/app.tsx:422`의 빈 workspace 안내와 `src/server/app.ts:458-462`의 실제 기본 생성 경로가 다름

보완:

- capability matrix와 상태 전이표를 권위 문서로 정한다.
- API enum과 환경 변수 표를 코드/schema에서 생성하거나 CI contract test로 대조한다.
- 실행 불가능한 quickstart와 과거 SHA 상태 보고서를 release gate에서 차단한다.

### 4.3 P2 — 프로덕션 승격 전에 해결

| 영역 | 부족한 부분 | 필수 보완과 검증 |
|---|---|---|
| 인증·tenant | OIDC/MFA, user-to-DB identity, multi-company Worker, FORCE RLS 경로 미완성 | 실제 identity propagation, cross-tenant negative test, break-glass audit |
| Network | TLS/edge, 분산 rate limit, DNS-aware provider egress 미완성 | default-deny egress, allowlist DNS/IP 변화 시험, 인증 실패·rate-limit E2E |
| Secret | secret manager와 자동 rotation 미완성 | secret reference만 배포, rotation·폐기·비노출 시험 |
| 격리 | per-agent VM/물리 경계, adversarial workload 검증 미완성 | hostile fixture, escape/DoS/side-channel 경계 시험 |
| 증거 보존 | WORM, retention, quota, GC 미완성 | immutable store, hash 재검증, 보존·삭제 승인 시험 |
| 가용성 | queue/HA, leader election, 장애조치 미완성 | duplicate prevention, failover, partition, clock-skew 시험 |
| 복구 | 자동 off-host backup, WAL/PITR, RPO/RTO, restore drill 없음 | 정기 fresh restore와 migration/auth/data hash 검증 |
| 관측성 | metric/trace/cost/queue/lease/stagnation alert 부족 | correlation ID, 구조화 로그, redaction, SLO와 alert drill |
| API 계약 | versioned API, OpenAPI, idempotency 미완성 | schema compatibility와 retry/idempotency 시험 |
| 공급망 | mutable image/action tag, root runtime, SCA/SAST/SBOM/서명/scan gate 부족 | digest/commit pin, non-root/read-only image, zero-unapproved advisory gate |
| 제품 검증 | 대표 corpus, benchmark, 비용·품질 KPI 없음 | 고정 corpus와 성공률·승인률·비용·지연 threshold를 release gate에 포함 |

점검 중 production dependency에서 moderate 취약점 1건이 보고되었고, 현재 CI에는 이를 차단하는 SCA gate가 없다. Docker base image와 GitHub Actions도 immutable digest/commit으로 고정되어 있지 않다.

## 5. 권고 실행 순서

### 5.1 즉시: 0~2일

1. 운영 승인을 받아 Worker와 미승인 writer 경로를 봉쇄한다.
2. planner-token fallback을 제거하고 token을 분리·회전한다.
3. hard budget 상향을 제거하고 현재 red CI를 green으로 복구한다.
4. host subprocess env allowlist와 env 파일 `0600`을 적용한다.
5. 현재 capability와 승인 상태를 운영 화면/readiness에 분리 표시한다.

### 5.2 단기: 1~2주

1. `.env`/Compose DSN 분리와 실제 README quickstart E2E를 구축한다.
2. agents/projects workspace root와 mount를 정합화한다.
3. blocker taxonomy, backoff, dead-letter/manual resume를 구현한다.
4. delivery gate reconciliation과 cancellation 완료 의미를 구현한다.
5. 독립 DB/API/Worker를 쓰는 격리 통합 테스트를 표준화한다.
6. 완료 승인·memory 신뢰·capability의 단일 계약을 만들고 문서 drift를 CI에서 검사한다.
7. 현 HEAD 기반 release manifest와 `PROJECT_STATUS`를 생성한다.

### 5.3 프로덕션 전

1. OIDC/MFA, tenant identity, TLS, secret manager, default-deny egress를 완료한다.
2. non-root 최소 image, immutable digest, SBOM·서명·SCA/SAST/container scan을 release gate로 만든다.
3. PostgreSQL HA, off-host backup, PITR, restore drill과 RPO/RTO를 운영한다.
4. WORM evidence, retention/GC/quota와 외부 action approval/accounting을 완료한다.
5. 대표 업무 corpus와 정량 KPI를 기준으로 반복 가능한 eval을 통과시킨다.

## 6. 재검토 수락 조건

| 조건 | 독립 verifier |
|---|---|
| 미승인 writer 완전 비활성 | 인증된 Runner health에 `candidate_writer` 부재 + planner-token-only negative E2E |
| 승인된 writer 경계 충족 | signed manifest/digest 검증 + Docker inspect + egress/secret/cleanup adversarial E2E |
| 실행 예산 정확 강제 | budget 1 fixture 이후 추가 Runtime·lease·비용 0인 PostgreSQL 통합 테스트 |
| fresh 설치 성공 | clean host에서 문서 quickstart 그대로 실행 후 migration/auth/API/Worker/Runner/Web smoke |
| workspace 정책 정상 | workspace-null Project와 Agent policy 생성 Compose E2E |
| retry 수렴 | 안정 blocker가 상한 후 자동 재시도되지 않고 승인/수동 경로로 이관됨 |
| gate·Project 완료 정상 | blocked→done gate 복구와 승인된 cancelled resolution 완료 회귀 테스트 |
| current source 승격 가능 | 현 HEAD의 typecheck, unit, build, Compose, E2E, integration 모두 green |
| provenance 신뢰 | Git SHA/source digest/image digest/release manifest/readiness 일치 |
| 운영 복구 가능 | 정기 fresh restore drill에서 RPO/RTO와 데이터 hash 충족 |
| 제품 목적 달성 | 고정 corpus에서 합의된 성공률·승인률·비용·지연 threshold 충족 |

## 7. 검증 receipt와 한계

### 7.1 실행 식별자

| 항목 | 값 |
|---|---|
| 관측 종료 시각 | 2026-09-03 20:36:42 KST |
| Git HEAD | `1a262681af02d8ed282cc44a1e2a7af1346582cf` |
| `origin/main` | `1a262681af02d8ed282cc44a1e2a7af1346582cf` |
| 실패 CI | `33748227095`, `main`, integration 43/44 |
| `.env.example` 재현 Compose project | `r2envaudit0903`, 종료 후 container·volume 정리 확인 |

### 7.2 재현 명령 요약

| 목적 | 명령 또는 probe | 결과 |
|---|---|---|
| 정적 검증 | `npm run typecheck` | exit 0 |
| unit 검증 | `npm test` | exit 0, pass 206, skip 44 |
| build | `npm run build` | exit 0 |
| Compose 구문 | `docker compose config --quiet` | exit 0 |
| Runner Compose 구문 | `docker compose --profile runner config --quiet` | exit 0 |
| Runner 실제 E2E | `npm run test:e2e:runner` | exit 0, 고유 자원 cleanup 확인 |
| readiness E2E | `npm run test:e2e:compose-ready` | exit 0, 고유 자원 cleanup 확인 |
| 문서 quickstart 구성 | `docker compose --env-file .env.example config` | DB service DSN이 `localhost:5432`로 해석됨 |
| 문서 quickstart fresh 기동 | 고유 project `r2envaudit0903`으로 PostgreSQL·migrate 기동 | PostgreSQL healthy, migrate `ECONNREFUSED`, exit 1 |
| live integration 기본 DSN | `npm run test:integration` | credential drift로 44개 `28P01` |
| live integration 실제 legacy credential | secret을 기록하지 않고 환경으로 주입해 같은 suite 실행 | pass 40, fail 4, skip 0 |
| 현재 서비스 | API/Web/Worker/Runner의 health/readiness HTTP probe | 모두 HTTP 200 |
| 권한 | `stat`으로 repository `.env`, host bridge env 확인 | 모두 `0644` |
| dependency | `npm audit --omit=dev` | production moderate advisory 1건 |

live integration은 운영 DB에 fixture를 쓰고 전체 Agent 상태를 일시 `paused`로 변경하는 테스트를 포함한다. 종료 후 bootstrap LOGIN 성공, Agent 상태, API readiness를 다시 확인했고 고유 E2E/재현 자원을 정리했다. 다만 실행 중인 Worker와 race가 발생했으므로 이 결과는 **진단 근거**일 뿐 격리된 통합 테스트 PASS receipt가 아니다.

### 7.3 동적 관측의 한계

- health, DB 집계, file mode, dependency advisory는 위 시점의 관측값이며 이후 변경될 수 있다.
- DB 집계는 상태별 Issue/run/activity, checkout blocker reason, delivery gate를 read-only SQL로 집계했지만 테스트·실험 데이터와 실제 업무를 구분하는 tag가 없다.
- 민감정보 보호를 위해 DSN, bearer token, env 내용은 receipt에 기록하지 않았다.
- raw terminal stream은 별도 WORM artifact로 보존하지 않았다. 이 보고서는 redacted 요약 receipt이며, 독립 재검토 시 동일 명령을 다시 실행해야 한다.
- 현재 프로젝트 자체에도 immutable evidence store와 signed release manifest가 없어 실행 환경의 완전한 재현성을 증명할 수 없다.

## 8. 최종 판단

R2Studio는 설계 방향과 핵심 기반이 좋은 프로젝트다. 특히 DB 권위, 실행 계약, verifier 격리, provenance를 중심으로 한 구조는 목적에 맞는다. 그러나 현재 안전 계약의 가장 중요한 두 축인 **승인**과 **실행 예산**이 실제 실행 경로에서 우회되고, 신규 설치와 current-main 통합 검증도 실패한다.

따라서 현재 상태를 “정상 운영 가능”으로 판정할 수 없다. P0 항목을 봉쇄하고 current HEAD의 전체 검증을 통과한 뒤 내부 통제 환경으로 재심사해야 하며, 프로덕션 승격은 P1/P2 항목과 제품 KPI 검증이 끝난 이후에만 검토해야 한다.
