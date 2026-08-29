# R2Studio 에이전트 실행 지침

이 저장소에서 자율 또는 반복 작업을 수행하는 모든 에이전트는 `docs/LOOP_ENGINEERING.md`를 실행 규약으로 사용한다.

## 작업 시작

1. Goal, Project, Issue, 수락 조건, workspace 범위를 확인한다.
2. `README.md`, 관련 설계 문서, 직전 checkpoint를 읽는다.
3. 미충족 수락 조건과 이를 판정할 실제 verifier를 대응시킨다.
4. 최대 반복, 시간, 비용, 실패 횟수와 사람 이관 조건을 확인한다.
5. 계약이 모호하거나 고위험 action 권한이 필요하면 구현 전에 `blocked` 또는 `needs_approval`로 이관한다.

## 반복 실행

각 반복은 하나의 미충족 조건을 대상으로 한다.

1. 현재 파일·DB·외부 상태를 다시 관찰한다.
2. 최소 변경을 수행한다.
3. 실제 명령이나 독립 evaluator로 결과를 검증한다.
4. artifact, verification, blocker, next action을 checkpoint에 기록한다.
5. 동일 오류 또는 무진전이 반복되면 접근을 한 번 변경하고, 개선이 없으면 중단한다.

모델의 자기평가, 계획, “완료했다”는 문장은 검증 근거가 아니다.

## 완료와 중단

- 모든 수락 조건에 재현 가능한 근거가 있고 artifact가 존재하면 `in_review`로 인계한다.
- 외부 발송, 배포, 결제, 삭제, 권한 변경은 실행하지 말고 `needs_approval`로 인계한다.
- credential, 환경, 사람 결정이 필요하면 해제 조건을 적어 `blocked`로 인계한다.
- 예산 소진, 반복 오류, scope 이탈, verifier 불신 상태에서는 루프를 중단한다.
- `done`은 독립 Reviewer 또는 사람이 검증한 뒤에만 확정한다.

## 필수 검증

```bash
npm run typecheck
npm test
npm run build
docker compose config --quiet
```

DB/API/Worker 변경은 PostgreSQL과 API를 기동해 `npm run test:integration`까지 실행한다. skip된 통합 테스트는 통과로 보고하지 않는다.

## 문서화

코드를 변경하면 같은 작업에서 관련 문서를 갱신한다.

- API: `docs/API.md`
- DB/migration: `docs/DATA_MODEL.md`, `docs/OPERATIONS.md`
- Worker/상태 전이: `docs/ARCHITECTURE.md`, `docs/LOOP_ENGINEERING.md`
- Runtime/계약: `docs/TASK_CONTRACT_V0.1.md`
- 보안/권한/tool: `docs/SECURITY.md`
- 미구현 후속 작업: `docs/ROADMAP.md`

현재 구현과 계획을 구분하고 실행 불가능한 예시나 생략 placeholder를 남기지 않는다.
