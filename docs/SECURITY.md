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
- 직원별 execution lock
- 유효 실행 workspace 밖·symlink escape 로컬 산출물과 HTTPS 자동 완료 근거 거부
- Codex 직원별 workspace/CODEX_HOME 분리
- 컨테이너 sandbox와 제한된 volume mount
- Docker build context에서 `.env`, Codex 인증 경로, 로컬 실행 상태와 생성물을 제외
- 승인된 Wiki/Skill만 Runtime 컨텍스트에 제공
- 고위험 외부 행동 금지 정책과 감사 이벤트
- `in_review → done | blocked`의 전용 Reviewer workflow와 activity audit. 단, 요청 본문의 `reviewerAgentId`는 인증된 주체가 아니므로 권한 통제가 아니다.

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
