# 보안 모델

## 현재 보안 수준

R2Studio 0.1.0은 로컬 또는 접근이 통제된 개발망용이다. API 인증, 사용자 권한, tenant 격리가 없으므로 공용 인터넷에 직접 노출하면 안 된다.

## 신뢰 경계

```text
사람 운영자
  ↓ 신뢰된 로컬/내부망 요청(인증 없음)
API ─ PostgreSQL
  ↓ 정책·업무
Worker ─ Runtime(OpenAI / Codex / HTTP / deterministic)
  ↓ 제한된 산출물
유효 실행 workspace
```

- DB와 API가 권위 있는 상태 저장소다.
- Runtime 출력, 저장소 파일, Wiki import, 외부 HTTP 응답은 신뢰하지 않는 입력이다.
- prompt의 금지 문구는 보안 경계가 아니다. sandbox, allowlist, 승인, 인증으로 집행해야 한다.

## 현재 적용된 통제

- Zod 기반 API 및 Runtime 출력 검증
- 실행 시간과 월 예산 예약 상한
- 직원별 Agent execution lease와 Issue execution lease. Builder/Reviewer는 `FOR UPDATE SKIP LOCKED`로 후보를 고르고, lease를 잃은 결과는 저장하지 않고 `superseded`로 남김
- 새 Issue에 필수인 API-level append-only 실행 계약 revision/SHA-256 snapshot. 계약 누락·무결성 실패는 checkout fail-closed
- Builder Runtime 전 계약 preflight: Agent 도구 불일치, 고위험 등급, `web` 도구·외부 action 예산, 계약별 반복·실패·예약 비용 상한, Agent 월 예산을 `blocked`로 기록
- Issue Builder Runtime의 유효 도구 집합을 계약 `allowedTools`로 축소하고 timeout을 Agent/계약 상한 중 작은 값으로 축소
- `workspace.file.v1`의 유효 실행 workspace containment, 일반 파일, symlink 거부, 크기 상한, SHA-256 artifact manifest
- source-controlled verifier registry: criterion Runtime/API 입력의 command·argv·환경을 거부하고, fixed argv에는 shell을 사용하지 않음. 단, Project `workspacePath`는 별도 API 정책 입력이며 현재 root allowlist가 없어 verifier cwd의 보안 경계가 아님
- Codex 직원별 workspace/CODEX_HOME 분리
- 컨테이너 sandbox와 제한된 volume mount
- Docker build context에서 `.env`, Codex 인증 경로, 로컬 실행 상태와 생성물을 제외
- 승인된 Wiki/Skill만 Runtime 컨텍스트에 제공
- Builder와 Reviewer의 별도 verifier batch 및 `in_review → done | blocked` 전용 Reviewer workflow/activity audit. verifier batch는 criterion·status·실행 계약 revision/digest·registry fingerprint가 모두 현재 값일 때만 재사용하고, 승인 시 현재 계약 snapshot을 다시 해시한다. 단, 요청 본문의 `reviewerAgentId`는 인증된 주체가 아니므로 권한 통제가 아니다.

현재 verifier command는 Agent가 쓰기 가능한 workspace에서 실행된다. 따라서 source-controlled command injection은 막지만 Agent가 수정한 `package.json` script까지 신뢰 경계 밖으로 분리하지는 못한다. verifier batch의 workspace fingerprint도 canonical 경로 hash일 뿐 파일 내용 snapshot이 아니며, artifact hash는 immutable copy 없이 저장된다. 읽기 전용 verifier image, evidence copy store, registry 변경 RBAC, Project workspace root allowlist는 프로덕션 전 필수 강화 항목이다.

verifier stdout/stderr의 hash와 최대 4 KiB excerpt가 DB/API activity에 저장된다. 크기는 제한하지만 secret redaction은 아직 구현하지 않았으므로, verifier가 credential을 출력하지 않게 하고 프로덕션 전 redaction·retention 정책과 회귀 테스트를 추가해야 한다.

Codex CLI child는 `DATABASE_URL`, 관례적인 PostgreSQL 변수, HTTP Runtime 연결 변수를 전달받지 않는다. 다만 다른 Worker 환경 변수와 Codex 인증 경로, `runtime/agents` 쓰기 범위가 남을 수 있으며 sandbox도 adapter 설정에 의존한다. 이는 협력적 내부 Runtime을 위한 편의 경계일 뿐 적대적 Runtime을 격리하지 않는다. Docker socket을 mount하지 않는 것은 별도 제한이다. secret allowlist, DB network 분리, per-agent volume, non-root 실행은 P0-3 blocker다.

실행 계약의 scope include/exclude와 stop condition은 prompt/checkpoint 정책이며 OS filesystem·network containment가 아니다. `allowedTools`와 timeout은 Runtime invocation에서 축소하지만, 이것도 credential 권한·외부 action adapter·host sandbox를 완전하게 대체하지 않는다.

Builder와 Reviewer는 `high` risk 계약, `web` 도구가 있는 계약, `maxExternalActions > 0` 계약을 실행 전에 차단한다. `web`은 0 예산에서도 네트워크를 열 수 있으므로 현재 승인/action accounting 모델에서는 실행할 수 없다. 이는 실제 승인과 action accounting이 없을 때 자동 외부 행동을 방지하는 fail-closed 정책이다. Issue Approval record, 승인자 identity, action별 dry-run·idempotency·실행/rollback accounting이 구현되기 전에는 그러한 계약을 실행할 수 없다.

## 프로덕션 전 필수 구현

1. 사용자 인증, service identity, company/role 기반 권한 검사
2. TLS, secret manager, token rotation, 로그 redaction
3. API rate limit, request ID, CSRF/CORS 정책
4. 외부 tool별 최소 권한 credential과 egress allowlist
5. action 위험 등급, dry-run, idempotency key, human approval
6. immutable audit export와 보존 정책
7. PostgreSQL 암호화 backup과 복구 훈련
8. dependency·artifact·URL의 SSRF/path traversal 검증 강화
9. prompt injection 테스트와 악성 Wiki/Skill 격리
10. 공급망 취약점, 컨테이너 image, dependency pinning 검사
11. 실행 계약 scope의 OS 수준 filesystem/network containment와 외부 action accounting

## 비밀 관리

- `.env`는 커밋하지 않는다.
- `OPENAI_API_KEY`, `LLM_RUNTIME_TOKEN`, Codex 인증 파일을 DB, Wiki, checkpoint, prompt, 로그에 저장하지 않는다.
- Codex 인증 경로는 Worker만 읽고 쓸 수 있게 제한한다.
- 운영 환경에서는 Compose 평문 environment 대신 secret manager를 사용한다.

## 외부 행동 승인 기준

다음 행동은 구현되더라도 기본적으로 사람 승인이 필요하다.

- 외부 메시지 또는 문서 발송
- 배포, merge, release, DNS/인프라 변경
- 결제, 주문, 계정·권한 변경
- 데이터 삭제, overwrite, 공개 범위 변경
- 새로운 credential 또는 광범위한 filesystem 접근

승인 요청에는 대상, 예상 영향, 검증 결과, 복구 방법, idempotency key가 포함되어야 한다.
