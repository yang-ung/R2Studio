# R2Studio 루프 엔지니어링 지침

## 정의

루프 엔지니어링은 단일 prompt를 다듬는 작업이 아니라, 에이전트가 목표에 수렴하도록 **목표, 상태, 행동, 실제 관찰, 검증, 예산, 종료, 사람 이관**을 하나의 반복 가능한 시스템으로 설계하는 방법이다.

R2Studio의 표준 루프는 다음과 같다.

```text
Trigger
  → Goal/Issue 계약 로드
  → 현재 상태·직전 checkpoint·승인된 지식 로드
  → 다음 최소 행동 선택
  → 제한된 도구로 행동
  → 실제 결과 관찰
  → 독립 gate로 수락 조건 평가
  → checkpoint 저장
  → Continue | Review | Approval | Block | Fail | Stop
```

이 규약은 IBM이 설명한 Goal–Action–Observation–Adjustment 구조, OpenAI의 명시적 exit condition·재시도 임계값·다층 guardrail·human intervention, Anthropic의 evaluator–optimizer 분리를 R2Studio의 evidence gate와 승인 Wiki 모델에 맞게 적용한 것이다. 참고 자료는 문서 하단에 기록한다.

## 1. 루프로 만들 업무의 조건

다음 조건을 모두 만족할 때 루프를 사용한다.

- 여러 번의 행동과 관찰이 필요하다.
- 각 반복의 진전을 실제 데이터나 실행 결과로 확인할 수 있다.
- 실패가 복구 가능하고 반복 비용에 상한을 둘 수 있다.
- 완료 또는 중단을 기계적으로 판정할 수 있다.
- 필요한 도구와 데이터가 명시적 권한 범위 안에 있다.

한 번의 deterministic 처리로 충분한 변환, 명확한 CRUD, 비가역·고위험 행동 자체는 자율 루프로 만들지 않는다. 고위험 행동 전 준비와 검증만 반복하고 실행은 `needs_approval`에서 멈춘다.

## 2. 루프 시작 전 필수 계약

Issue는 실행 전에 다음 정보를 가져야 한다.

| 필드 | 필수 내용 |
|---|---|
| Objective | 결과 중심의 한 문장 목표 |
| Scope | 변경 가능한 project/workspace와 비범위 |
| Acceptance criteria | 각각 독립적으로 PASS/FAIL 가능한 조건 |
| Verification | 조건별 명령, query, fixture, reviewer 기준 |
| Allowed tools | 최소 권한 도구 목록 |
| Risk class | low / medium / high |
| Budget | 최대 반복, wall time, 비용, 실패 횟수 |
| Stop conditions | 성공·정체·예산·위험·외부 blocker |
| Rollback | 상태 변경을 되돌리는 방법 |
| Escalation owner | 사람 또는 Reviewer |

모호한 “개선한다”, “완벽하게 만든다”를 그대로 종료 조건으로 사용하지 않는다. 예: “API를 개선한다” 대신 “OpenAPI lint 0건, 계약 테스트 통과, 기존 endpoint 호환성 유지”로 쓴다.

## 3. 반복 단위

각 heartbeat는 하나의 **가설–행동–관찰**만 완결하는 것을 기본으로 한다.

1. 직전 checkpoint와 현재 repository/DB 상태를 다시 읽는다.
2. 아직 충족되지 않은 가장 높은 우선순위 수락 조건을 선택한다.
3. 그 조건에 필요한 최소 변경 또는 조사만 수행한다.
4. 실제 verifier를 실행한다. 모델의 자기평가를 관찰값으로 쓰지 않는다.
5. 결과가 나빠졌으면 변경을 확대하지 말고 원인을 분류한다.
6. checkpoint를 저장한 뒤에만 다음 반복으로 넘어간다.

Checkpoint는 다음을 포함한다.

```json
{
  "summary": "이번 반복에서 검증된 사실",
  "artifacts": ["/absolute/workspace/path/report.json"],
  "verification": ["npm test: exit 0, 15 passed"],
  "blockers": [],
  "nextAction": "남은 수락 조건 하나를 계약 테스트로 검증한다"
}
```

summary에는 추측과 완료 주장을 섞지 않는다. checkpoint artifact는 현재 사람이 읽는 임의 reference이며 경로 containment나 hash를 강제하지 않는다. HTTPS URL도 checkpoint 기록에는 허용되지만 자동 `in_review` evidence에는 사용할 수 없다. containment·SHA-256은 `workspace.file.v1`의 `verifierConfig.artifactPath`에만 적용된다. `verification`은 사람이 읽는 관찰 메모이며, criterion PASS의 권위 근거는 등록 verifier batch/result다.

## 4. Generator와 Evaluator 분리

- Generator는 변경을 제안하거나 수행한다.
- Deterministic evaluator는 typecheck, test, build, schema, SQL constraint, 정적 분석처럼 기계적 판정을 담당한다.
- Reviewer는 요구사항 적합성, 누락, 보안, 유지보수성을 독립적으로 검토한다.
- 최종 승인자는 외부 행동과 `done` 전환을 결정한다. 현재 API 인증 전에는 신뢰된 내부 운영자만 이 역할을 수행한다.

같은 모델의 “잘 되었다”는 완료 증거가 아니다. 가능하면 생성에 사용하지 않은 verifier, 별도 fixture, 별도 Reviewer를 사용한다. 평가 기준은 생성 결과를 보기 전에 Issue에 고정한다.

## 5. 종료 상태 결정표

| 관찰 결과 | 상태 | 다음 처리 |
|---|---|---|
| 현재 revision의 모든 등록 verifier PASS, blocker 없음 | `in_review` | Reviewer verifier 재실행 후 사람에게 인계 |
| 미충족 조건이 있고 다음 행동이 명확하며 예산 잔여 | `in_progress` | 다음 heartbeat |
| 사람 입력, credential, 외부 시스템을 기다림 | `blocked` | blocker와 해제 조건 기록 |
| 고위험·비가역 action 직전 | Legacy Task는 `needs_approval`, Issue는 현재 `blocked` | action plan과 rollback 제출 |
| 일시적 Runtime/네트워크 오류이며 재시도 여유 | `in_progress` | backoff 후 재시도 |
| 반복 불가능한 계약/데이터/환경 오류 | `failed` | 오류 분류와 재현 절차 기록 |
| Reviewer batch PASS 뒤 신뢰된 내부 운영자가 모든 근거를 수락 | `done` | Goal 집계 및 지식 후보 검토 |

### 현재 Issue 상태 경계

R2Studio의 Issue는 일반 상태 PATCH, Worker, Reviewer가 같은 전이표와 `status_version` compare-and-swap을 사용한다. 일반 PATCH는 운영 상태(`todo`, `in_progress`, `blocked`, `failed`)만 바꾸며 `in_review`, `done`, `needs_approval`을 직접 요청할 수 없다. Worker는 현재 criterion revision 전체의 등록 verifier PASS batch가 있는 완료 후보만 `in_review`로 올린다. Reviewer Worker는 같은 Issue workspace에서 현재 `criteriaRevision`·`statusVersion`·registry digest용 batch를 별도 heartbeat로 다시 실행하고, 최종 `done`은 그 Reviewer PASS batch, 활성 Reviewer agent ID, review comment를 가진 전용 review action만 수행한다. 현재 Reviewer ID는 권한 인증이 아니므로 P0-3 RBAC 전에는 신뢰된 로컬 환경에서만 사용한다.

Issue별 Approval 모델은 아직 없어 Worker의 `needs_approval` 요청은 `blocked`로 바뀐다. 이를 실제 승인 대기 상태로 바꾸려면 approval 레코드, 승인자 identity, resume/rollback 계약과 통합 검증을 함께 추가해야 한다. 이 문서의 scope, verifier, risk, budget, stop, rollback, escalation 계약은 아직 Issue DB/API에서 필수화되지 않아 checkout도 막지 않는다. 해당 계약 필수화는 P0-2의 미완료 수락 조건이다.

## 6. 예산과 브레이크

모든 루프는 다음 상한을 가져야 한다. 현재 DB가 모든 항목을 표현하지 못하므로 구현 전까지 Issue 본문에 기록한다.

- 최대 heartbeat 반복 수
- 최대 연속 실패 수
- 최대 동일 오류 반복 수
- 최대 wall-clock 시간
- 최대 token 또는 추정 비용
- 최대 변경 파일 수 또는 diff 크기
- 외부 action 수

권장 초기값은 작은 코드 Issue 기준 최대 8회 반복, 연속 실패 3회, 동일 오류 2회, 총 60분이다. 이는 기본값이지 보편적 정답이 아니다. 업무 크기와 verifier 비용에 따라 사람이 승인해 조정한다.

다음 중 하나면 즉시 중단한다.

- 예산 상한 도달
- 같은 오류 fingerprint가 허용 횟수만큼 반복
- 두 checkpoint 연속으로 수락 조건 점수가 개선되지 않음
- 변경이 허용 scope 밖으로 확장됨
- credential, 민감정보, prompt injection 의심
- 삭제·배포·결제·외부 발송 등 승인 대상 도달
- verifier 자체가 신뢰할 수 없거나 서로 모순됨

## 7. 실패 분류와 재시도

| 분류 | 예 | 처리 |
|---|---|---|
| transient | timeout, 429, 일시 DB 연결 실패 | 지수 backoff와 jitter, 제한된 재시도 |
| deterministic | type error, schema 불일치 | 원인 수정 전 동일 행동 재시도 금지 |
| environment | binary/credential/service 부재 | `blocked`, 필요한 운영자 행동 기록 |
| policy | 권한 밖 경로, 승인 없는 외부 action | 즉시 중단 및 감사 기록 |
| quality | 테스트는 통과하나 수락 조건 미충족 | Reviewer feedback으로 다음 최소 수정 |
| stagnation | 동일 patch/error 반복, 점수 불변 | 접근 변경 1회 후 사람 이관 |

재시도는 횟수만 늘리는 행위가 아니다. 직전 실패에서 입력, 도구, 전략 중 무엇을 바꾸는지 `nextAction`에 명시해야 한다.

## 8. 컨텍스트와 기억

- 매 반복에 전체 대화와 전체 Wiki를 주입하지 않는다.
- 목표, 현재 Issue, 직전 checkpoint, 관련 정책, 승인된 Skill, 관련 Wiki만 선택한다.
- 관찰 결과는 원문 로그 전체가 아니라 artifact reference와 검증 요약으로 압축한다.
- 반복적으로 재사용할 가치가 있는 사실만 memory proposal로 제안한다.
- 실패 사례도 재사용 조건과 재현 근거가 있으면 지식 후보가 될 수 있다.
- 모델의 비공개 추론, 비밀, 일회성 추측은 저장하지 않는다.

## 9. 루프 품질 지표

최소 관찰 지표:

- Issue당 성공률과 사람 승인률
- 첫 시도 evidence gate 통과율
- 성공까지 heartbeat 수와 wall time
- 성공당 비용과 실패에 소모된 비용
- 동일 오류 반복률과 stagnation 비율
- 사람 이관 사유 분포
- Reviewer 반려율과 반려 원인
- 회귀 발생률, rollback률
- memory proposal 승인률과 실제 재사용률

모델·prompt·Skill·Runtime 변경은 고정된 대표 Issue 집합으로 전후 비교한다. 평균만 보지 말고 실패 유형, 비용, tail latency를 함께 본다. production 성공률을 올리기 위해 verifier를 약화시키는 변경은 금지한다.

## 10. R2Studio 적용 체크리스트

루프 시작:

- [ ] Issue가 Goal/Project와 연결되어 있다.
- [ ] 수락 조건이 PASS/FAIL 가능하다.
- [ ] workspace와 허용 도구가 최소 범위다.
- [ ] verifier와 artifact 위치가 정해져 있다.
- [ ] 반복·시간·비용 상한과 이관 담당자가 있다.
- [ ] 위험 action과 승인 지점이 표시되어 있다.

매 반복:

- [ ] 직전 checkpoint 이후 실제 상태를 다시 관찰했다.
- [ ] 하나의 미충족 조건에 집중했다.
- [ ] 검증 명령의 실제 결과를 저장했다.
- [ ] 상태, blocker, 다음 행동이 서로 모순되지 않는다.
- [ ] 동일 오류나 무진전 횟수를 갱신했다.

종료:

- [ ] 모든 수락 조건에 독립된 근거가 있다.
- [ ] artifact가 존재하고 workspace 경계를 만족한다.
- [ ] 전체 회귀 gate가 통과했다.
- [ ] 알려진 제한과 rollback이 기록되었다.
- [ ] Generator와 분리된 Reviewer 또는 사람이 승인했다.

## 11. 구현에 필요한 제어 기능

현재 R2Studio에는 heartbeat, checkpoint, evidence gate, 예산 예약, 실행 lock이 있다. 완전한 루프 제어를 위해 다음 기능이 추가로 필요하다.

- Issue별 `max_iterations`, `max_failures`, `deadline`, `cost_budget_cents`
- 반복 번호, 오류 fingerprint, progress score, stop reason 저장
- transient 오류의 exponential backoff와 dead-letter 상태
- read-only verifier image/asset과 immutable evidence store
- verifier command가 수정된 workspace script를 신뢰하지 않도록 하는 sandbox 분리
- context/token/cost/latency telemetry
- loop pause/resume/cancel과 operator override
- benchmark Issue suite와 회귀 dashboard
- 승인 action의 idempotency와 resume token

구체적인 우선순위와 완료 정의는 [구현 로드맵](ROADMAP.md)에 있다.

## 참고 자료

- [IBM, What Is Loop Engineering?](https://www.ibm.com/think/topics/loop-engineering): recursive goal과 Goal–Action–Observation–Adjustment 구조
- [OpenAI, A practical guide to building agents](https://openai.com/business/guides-and-resources/a-practical-guide-to-building-ai-agents/): exit condition, retry threshold, guardrail, human intervention
- [OpenAI, Harness engineering](https://openai.com/index/harness-engineering/): 저장소를 에이전트가 읽고 집행할 수 있는 시스템으로 만드는 방식
- [OpenAI, Inside our in-house data agent](https://openai.com/index/inside-our-in-house-data-agent/): 지속 실행 agent의 품질 drift와 systematic evaluation
- [Anthropic, Building Effective AI Agents](https://www.anthropic.com/engineering/building-effective-agents): workflow/agent 구분과 evaluator–optimizer 패턴
- [Martin Fowler, Continuous Delivery](https://martinfowler.com/bliki/ContinuousDelivery.html): 자동화된 build/test와 사용자 feedback loop
- [Lulla et al., Loop Engineering: Building Blocks, Adoption, and Impact](https://arxiv.org/abs/2608.21884): stop condition, persistent state, verifier, budget, escalation에 대한 초기 실증 연구

루프 엔지니어링은 2026년에 정착 중인 용어이므로 특정 글의 구현을 그대로 복제하지 않는다. 위 원칙을 R2Studio의 실제 측정 결과로 검증하고, 유효하지 않은 기본값은 benchmark와 운영 지표를 근거로 수정한다.
