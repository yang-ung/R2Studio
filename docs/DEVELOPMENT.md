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
npm run db:migrate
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
```

DB/API 변경:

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
- `test/runner-client.test.ts`: runner health/capability preflight, local fallback 차단, Worker source path 미전송, batch request/response binding·manifest digest·malformed response 차단
- `test/runner-service.test.ts`: authenticated fixed verification batch registry, strict batch/artifact path, stager probe 기반 health readiness, stage/lockfile mismatch, snapshot cleanup
- `test/runner-workspace-stage.test.ts`: credential·생성물 exclusion, symbolic link 거부, executable bit fingerprint, UDS probe·absolute deadline·bounded queue·idle shutdown
- `test/integration.test.ts`: 실제 PostgreSQL/API/Worker/Reviewer batch 흐름, criterion/실행 계약 revision, legacy upgrade, CAS·checkout lease 충돌, 계약 preflight fail-closed, evidence gate

통합 테스트의 skip은 성공으로 간주하지 않는다. DB 또는 API를 변경했다면 의존 서비스를 기동해 반드시 실행한다.

## 문서 동기화 규칙

| 변경 | 함께 갱신할 문서 |
|---|---|
| Endpoint, request, status | `API.md`, 관련 통합 테스트 |
| Table, column, migration | `DATA_MODEL.md`, `OPERATIONS.md` |
| Issue 실행 계약, checkout 예산/lease | `API.md`, `DATA_MODEL.md`, `OPERATIONS.md`, 관련 통합 테스트 |
| Runtime, 환경변수 | `README.md`, `.env.example`, `OPERATIONS.md` |
| Worker 상태 전이 | `ARCHITECTURE.md`, `LOOP_ENGINEERING.md`, TaskContract |
| 권한·외부 도구 | `SECURITY.md`, 승인 정책 |
| 신규 기능/부채 | `ROADMAP.md` 상태와 완료 기준 |

문서 예시는 현재 코드로 실행 가능해야 한다. 미구현 설계는 반드시 `계획` 또는 `미구현`으로 표시하고 현재 동작처럼 서술하지 않는다.

## 코드 기준

- 외부 입력은 경계에서 Zod로 검증한다.
- TypeScript strict mode를 유지하고 `any` 대신 명시적 type을 사용한다.
- DB 상태 변경은 불변조건이 여러 query에 걸치면 transaction과 lock을 사용한다.
- 오류에는 비밀, prompt 전문, 인증 token을 포함하지 않는다.
- verifier artifact는 Project logical workspace가 있으면 그것을, 없으면 Issue 담당 Agent workspace 또는 slug 기반 기본 workspace 안의 일반 파일만 허용한다. criterion config는 안전한 상대 경로·source-controlled verifier key만 사용한다. Worker는 logical workspace와 criterion ID/key/digest·file artifact path만 batch로 보내며, configured root allowlist의 canonical directory 해석, stage fingerprint, artifact `lstat`/`realpath`/manifest hash는 runner stage에서 수행한다. persistent stager는 batch 전후 raw source/stage fingerprint를 비교한다. Worker에는 raw workspace mount가 없고 raw `workspace_path`만 남은 Runtime은 실행하지 않는다.
- 새 Issue API는 `executionContract`를 생략할 수 없고, 계약 변경은 새 revision으로만 기록한다. checkout 구현을 바꾸면 계약 누락·무결성 불일치·고위험·external action·도구 불일치·예산 초과에서 Runtime과 heartbeat run이 생기지 않는지 통합 테스트로 검증한다.
- 계약의 scope와 `allowedTools`는 현재 prompt/Worker 정책 입력이지 OS 권한 경계가 아니다. API 인증/RBAC와 logical workspace selection은 구현됐지만, filesystem sandbox, external-action idempotency·승인·accounting을 구현하기 전에는 이를 완전한 보안 통제로 주장하지 않는다.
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
