# R2Studio 아키텍처

## 목표와 설계 원칙

R2Studio는 여러 LLM 직원을 지속적으로 실행하면서도 업무 상태와 지식을 검토 가능하게 유지한다.

- DB가 업무·정책·실행 상태의 유일한 권위 저장소다.
- Runtime은 교체 가능하며 동일한 구조화 결과 계약을 지킨다.
- 완료는 모델의 선언이 아니라 실제 산출물과 검증 근거로 판정한다.
- 장기기억은 승인된 Wiki이며 대화 전문이나 임의 embedding 저장소가 아니다.
- 외부·비가역 행동은 명시적 승인 경계 밖에서 실행하지 않는다.
- 반복은 예산과 종료 조건을 가진다. 현재 미구현된 제어는 로드맵에 표시한다.

## 컴포넌트

| 컴포넌트 | 책임 | 구현 |
|---|---|---|
| Web | 운영 대시보드 | React/Vite, `web/` |
| API | 입력 검증, 상태 전이, 조회, 승인 | Express/Zod, `src/server/` |
| Worker | scheduler, checkout, prompt 구성, Runtime 호출, 결과 저장 | `src/worker/` |
| Runtime | OpenAI Responses, Codex CLI, HTTP, deterministic adapter | `src/worker/runtime.ts` |
| PostgreSQL | 상태, lock, migration, audit | `db/` |
| Workspace | Project workspace가 있으면 우선하고, 없으면 Issue 담당 Agent의 workspace(없으면 `runtime/agents/<slug>/workspace`)를 쓰는 유효 실행 경계. Reviewer도 같은 Issue workspace를 재사용 | `projects.workspace_path ?? issue assignee workspace ?? default` |

## 배포 구조

```text
Browser :5173
    ↓ /api proxy
Express API :3001 ─────┐
                       ├─ PostgreSQL :5432
Worker scheduler ──────┘
    ├─ OpenAI Responses API
    ├─ Codex CLI + 유효 실행 workspace
    ├─ HTTP JSON Runtime
    └─ Deterministic Runtime
```

Compose에서는 API와 Worker가 시작할 때 migration을 실행한다. migration runner는 하나의 DB session에서 advisory lock과 파일 단위 transaction을 유지하므로 동시에 시작해도 한 프로세스씩 적용한다.

## 업무 실행 흐름

1. Worker가 `active`이고 wake interval이 지난 직원을 조회한다.
2. 직원별 execution lock을 획득한다.
3. blocker가 없고 해당 직원에게 할당된 Issue를 우선 선택한다. 없으면 Legacy Task를 선택한다.
4. Issue가 Project workspace에 연결되어 있으면 그것을, 아니면 Issue 담당 Agent의 workspace(없으면 직원 slug 기반 기본 workspace)를 유효 실행 workspace로 사용한다. Reviewer도 동일 Issue workspace를 사용한다.
5. 승인·범위·만료를 만족하는 Wiki 최대 12개와 승인된 Skill을 선택한다.
6. 역할 정책, 업무, 수락 조건, 컨텍스트, JSON 출력 계약으로 prompt를 구성한다.
7. 예상 비용을 월 예산에 원자적으로 예약하고 Runtime을 호출한다.
8. Zod schema로 결과를 검증한다.
9. 완료 후보면 Runtime checkpoint의 blocker를 확인한 뒤, 현재 criterion revision의 source-controlled verifier batch를 유효 실행 workspace에서 실행한다.
10. Worker batch가 모든 criterion을 PASS하면 `in_review`, 아니면 `blocked`로 결정한다. `checkpoint.verification`은 관찰 메모로만 저장한다.
11. 상태 변경, checkpoint, work product, verifier batch/result, memory proposal, heartbeat run, activity/audit event를 동일 transaction으로 원자 저장한다.
12. `in_review` Issue는 Reviewer Worker가 현재 `status_version`과 registry digest용 verifier를 별도 heartbeat에서 재실행한다. Reviewer batch가 PASS한 뒤 신뢰된 내부 운영자의 review action이 `done`을 확정한다.
13. lock을 해제하고 다음 scheduler tick을 기다린다.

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
- `done` 또는 `in_review`를 요청한 Runtime 결과는 blocker 없는 checkpoint와 현재 criterion revision 전체의 Worker verifier PASS batch가 있을 때만 `in_review`가 된다. 모델의 verification 문장 수와 artifact 선언은 gate에 사용하지 않는다.
- `workspace.file.v1`은 유효 실행 workspace 내부의 일반 파일을 `realpath`, 크기 상한, SHA-256으로 확인한다. `npm.*` key는 source-controlled 고정 argv, 정리된 환경, timeout, 출력 상한으로 실행한다. legacy criterion·미등록 key·missing/symlink artifact는 fail-closed다.
- Reviewer Worker가 `in_review` Issue의 registry를 별도 batch로 재실행한다. batch는 현재 `criteria_revision`, `status_version`, registry digest와 일치해야 하며, 정상 결과 batch의 실패는 `blocked`, PASS batch는 신뢰된 내부 운영자의 review action을 통해 `done` 또는 `blocked`를 기록한다. 현재 agent ID 검사는 인증이 아니라 구조적 workflow 분리이며, P0-3 RBAC 전에는 신뢰 경계가 아니다.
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

직원별 workspace와 `CODEX_HOME`을 사용하고 JSON schema, timeout, sandbox를 강제한다. Docker에서는 Worker 컨테이너가 쓰기 가능한 격리 경계다. 민감한 host 경로나 Docker socket을 mount하지 않는다.

### HTTP JSON

`LLM_RUNTIME_URL`로 prompt와 구조화된 context를 전송하고 선택적으로 bearer token을 사용한다. 응답은 동일 Runtime schema를 통과해야 한다.

### Deterministic

연결·scheduler·DB 흐름 검증용이다. 실제 제품 산출물을 만드는 Runtime으로 사용하지 않는다.

## 트랜잭션과 동시성

- DB 다중 변경은 `withTransaction`을 사용한다.
- agent execution lock은 동일 직원의 중복 실행을 막는다.
- migration은 하나의 `PoolClient`의 PostgreSQL advisory lock과 파일 단위 transaction으로 직렬화한다.
- Issue identifier는 PostgreSQL sequence로 생성해 동시 API 요청에서도 고유성을 보장한다.
- Issue 상태 변경은 `status_version`과 기존 status를 조건으로 하는 CAS이며, Worker도 같은 전이 모듈을 사용한다. 따라서 stale API 요청과 오래된 Runtime 결과가 상태를 덮어쓰지 못한다.
- dependency cycle과 checkout 결과의 superseded 처리 등 남은 동시성 위험은 [데이터 모델](DATA_MODEL.md)에 기록한다.

## 안전 경계

- API와 Runtime 출력을 구조적으로 검증한다.
- filesystem verifier artifact는 유효 실행 workspace 안의 일반 파일이어야 하며, DB에는 host 절대 경로 대신 상대 경로·hash·크기·media type·resolved path hash만 남긴다.
- verifier registry는 source code에 고정되어 있고 criterion Runtime/API 입력은 command, argv, 환경을 제공할 수 없다. 다만 Project `workspacePath`는 별도 API 정책 입력이며 현재 root allowlist가 없어 command verifier cwd의 보안 경계가 아니다.
- 승인되지 않은 Wiki와 Skill은 컨텍스트에 포함하지 않는다.
- 외부 발송, 배포, 결제, 삭제는 현재 도구로 제공하지 않는다.
- `allowedTools`는 정책 선언이며 외부 행동 adapter가 아니다.

프로덕션 요구사항은 [보안 모델](SECURITY.md)을 따른다.

## 현재 제약

- 인증 없는 단일 회사 프로토타입
- 단일 scheduler와 DB polling
- Task/Issue 이중 실행 모델
- 실제 비용 정산, token telemetry, retry backoff 부재
- OpenAPI, pagination, API versioning 부재
- 자동 backup, retention, distributed tracing 부재
- registry command가 Agent write workspace의 package script를 실행하고 Project workspace root allowlist가 없으므로 read-only verifier image/evidence store 부재
- workspace fingerprint가 파일 내용 snapshot이 아니고 verifier output excerpt redaction이 부재
- benchmark suite 부재

구현 우선순위와 완료 정의는 [로드맵](ROADMAP.md)에 있다.
