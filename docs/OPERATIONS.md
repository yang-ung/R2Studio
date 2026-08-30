# 운영 가이드

## 운영 전제

현재 버전은 인증이 없는 내부 프로토타입이다. API와 PostgreSQL을 공용 인터넷에 노출하지 않는다. 실제 업무 전 [보안 모델](SECURITY.md)의 현재 제약을 확인한다.

## 최초 기동

```bash
cp .env.example .env
docker compose up --build
```

상태 확인:

```bash
docker compose ps
curl --fail http://localhost:3001/api/health
curl --fail http://localhost:5173
```

기본 직원:

- Ada / CTO: seed 기준 `openai_responses`
- Lin / Builder: seed 기준 `codex_cli`
- Quinn / Reviewer: seed 기준 `codex_cli`

실제 credential과 workspace를 준비하기 전에는 API 또는 대시보드에서 `deterministic`으로 바꿔 흐름만 검증한다.

## 환경변수

| 변수 | 대상 | 기본/필수 | 설명 |
|---|---|---|---|
| `DATABASE_URL` | API/Worker/migrate | 필수 | PostgreSQL connection string |
| `PORT` | API | `3001` | HTTP port |
| `WORKER_TICK_MS` | Worker | `30000` | scheduler polling 간격 |
| `OPENAI_API_KEY` | OpenAI Runtime | 해당 Runtime 사용 시 필수 | API key |
| `LLM_RUNTIME_URL` | HTTP Runtime | 해당 Runtime 사용 시 필수 | JSON endpoint |
| `LLM_RUNTIME_TOKEN` | HTTP Runtime | 선택 | bearer token |
| `CODEX_EXECUTABLE` | Codex Runtime | `codex` | executable path/name |
| `CODEX_USE_CONTAINER_SANDBOX` | Codex Runtime | Compose에서 `true` | 컨테이너를 쓰기 경계로 사용 |
| `R2STUDIO_CODEX_AUTH_DIR` | Compose host | `./runtime/codex-auth` | `/codex-auth`로 mount할 인증 디렉터리 |
| `R2STUDIO_API_URL` | 통합 테스트 | `http://localhost:3001` | 테스트 대상 API |
| `API_PROXY_TARGET` | Vite | `http://localhost:3001` | 개발 proxy 대상 |

비밀을 `.env.example`, Wiki, checkpoint, 로그에 넣지 않는다.

## 런타임 설정

직원 정책은 `PATCH /api/agents/:id/policy`로 전체 교체한다. 입력 예시는 [API 문서](API.md#agent)에 있다.

### OpenAI Responses

1. Worker 환경에 `OPENAI_API_KEY`를 설정한다.
2. 직원의 `runtimeType`을 `openai_responses`, `model`을 실제 사용 모델로 설정한다.
3. 작은 검증 Issue로 schema 응답과 예산 차감을 확인한다.

### Codex CLI

1. 로그인된 Codex 인증 디렉터리를 `R2STUDIO_CODEX_AUTH_DIR`로 지정한다.
2. 직원의 `codex_home_path`를 Compose 내부 `/codex-auth`로 설정한다.
3. Project `workspace_path`를 쓸 경우 Worker 컨테이너에서 접근 가능한 경로인지 확인한다. 없으면 Issue 담당 Agent의 workspace(없으면 `runtime/agents/<slug>/workspace`)가 Runtime과 verifier의 공통 실행 경로가 된다.
4. `allowedTools`는 업무에 필요한 최소 집합만 부여한다.

Codex는 `--ignore-user-config`를 사용하므로 host 전역 plugin/config가 자동 주입되지 않는다. Docker socket은 mount하지 않지만, 현재 Compose 쓰기 Runtime은 `danger-full-access`, Worker 환경 상속, 전체 agent workspace mount를 사용한다. 따라서 컨테이너는 협력적 내부 Runtime용 경계일 뿐 credential·DB·다른 Agent workspace를 적대적 Runtime에서 격리하지 않는다.

### HTTP JSON

Worker가 전송한 prompt에 대해 README와 TaskContract를 만족하는 JSON을 반환해야 한다. token은 로그에 기록하지 않으며 TLS endpoint를 사용한다. timeout 후 동일 action이 중복되지 않도록 endpoint도 idempotent하게 설계한다.

### Deterministic

DB migration, scheduler, 상태 저장 흐름 확인 전용이다. 실제 산출물 품질 검증에는 사용하지 않는다.

## 예산 정책

실행 직전 `estimated_run_cents`를 `monthly_spend_cents`에 예약한다. 월 상한을 넘으면 Runtime을 호출하지 않고 실행을 실패 처리한다.

현재 예약액은 실제 공급자 청구액이 아니다. 월별 reset과 reconciliation이 구현되지 않았으므로 운영자는 정기적으로 공급자 청구와 DB 예약액을 별도 대조해야 한다. 비용 정확성이 필요한 운영 배포는 로드맵의 비용 수집기를 구현한 뒤 진행한다.

## 승인 정책

- 새 Wiki 지식과 Skill: 사람 승인
- 외부 메시지, 배포, 결제, 삭제: 사람 승인
- Runtime의 완료 요청: 최대 `in_review`
- Issue `done`: Worker PASS batch → 현재 review cycle의 Reviewer 재실행 PASS batch → 신뢰된 내부 운영자의 review action 순서로 확정. API 인증 전에는 권한 통제가 아니다.
- Goal `achieved`: 모든 Issue `done`과 work product 존재 필요
- confidence 0.8 미만 또는 evidence 없는 기억: 자동 폐기

## 배포와 마이그레이션

API와 Worker image는 시작 시 `npm run db:migrate`를 실행한다. migration은 하나의 DB session에서 advisory lock을 유지하고 파일별 transaction으로 순차 적용된다. `009_issue_verifier_registry.sql`은 기존 Issue의 `acceptance_criteria`가 문자열 배열인지 preflight한다. 비문자 JSON 원소가 있으면 자동 변환하지 않고 migration을 중단하므로, 배포 전에 해당 legacy Issue를 명시적으로 정리해야 한다.

운영 절차:

1. DB backup과 복구 가능 여부를 확인한다.
2. 새 image의 migration SQL과 lock 영향을 검토한다.
3. staging에서 migration 및 통합 테스트를 실행한다.
4. Worker를 중지해 새 실행 유입을 막는다.
5. API/Worker를 배포하고 health를 확인한다.
6. 대표 Issue를 deterministic 또는 제한된 실제 Runtime으로 실행한다.
7. 오류율, lock, 비용 예약, checkpoint를 확인한다.

자동 down migration은 없다. destructive migration은 별도의 수동 rollback SQL과 복구 시점을 반드시 갖는다.

## 백업과 복구

현재 자동 backup은 제공하지 않는다. 개발 DB의 수동 예시:

```bash
docker compose exec -T postgres pg_dump -U r2studio -d r2studio -Fc > r2studio.dump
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
- wake interval과 `last_heartbeat_at`을 확인한다.
- 담당 Issue가 `todo|in_progress`이고 dependency가 해제되었는지 확인한다. `blocked` Issue는 운영자가 재개 전이를 결정해야 한다.
- execution lock의 만료 시각을 확인한다.
- 유효 실행 workspace(Project workspace가 있으면 그것, 없으면 Issue 담당 Agent workspace 또는 `runtime/agents/<slug>/workspace`)가 컨테이너에서 존재하는지 확인한다. Project `workspace_path`는 현재 root allowlist가 없으므로 신뢰된 내부 운영자만 설정한다.

### 완료가 `blocked`로 바뀜

- `/api/issues/:id/activity`의 최신 `verificationRuns`와 `verificationResults`를 먼저 확인한다. checkpoint `verification` 문자열은 관찰 메모이며 PASS 근거가 아니다.
- current `criteriaRevision`의 모든 Worker result가 `pass`인지, legacy 또는 미등록 verifier가 없는지 확인한다.
- `workspace.file.v1`이면 relative artifact path, SHA-256, size와 workspace mount를 확인한다. command verifier면 fixed key의 exit code, timeout, output excerpt를 확인한다.
- Worker batch는 통과했지만 `done`이 거부되면 Reviewer Worker를 wake해 현재 `criteriaRevision`·`statusVersion`의 별도 Reviewer batch가 PASS했는지 확인한다. Reviewer run 자체가 `error`면 Issue는 `in_review`에 남으므로 runtime/DB 오류를 복구한 뒤 wake한다.
- checkpoint blocker가 비어 있는지 확인한 뒤, verifier 설정 또는 실제 산출물을 보강하고 새 반복을 실행한다.

### DB 연결 실패

- `docker compose ps`와 PostgreSQL healthcheck를 확인한다.
- `DATABASE_URL`, DNS, credential, connection 수를 확인한다.
- 실패한 Runtime 결과로 업무 상태를 수동 완료 처리하지 않는다.

## 변경 후 검증

```bash
npm run typecheck
npm test
npm run build
docker compose config --quiet
docker compose up --build -d
curl --fail http://localhost:3001/api/health
npm run test:integration
```

통합 테스트 skip은 검증 완료가 아니다. 결과와 알려진 제한을 Issue checkpoint에 남긴다.

장기 자율 실행의 정지 조건과 운영 지표는 [루프 엔지니어링](LOOP_ENGINEERING.md)을 따른다.
