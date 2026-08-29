# AI 회사 운영 및 멀티에이전트 오케스트레이션 시장조사

- 조사 기준일: 2026-08-29
- 조사 범위: Paperclip, OpenAI Agents SDK, LangGraph의 공식 문서 및 공식 저장소
- 목적: R2Studio의 제품 포지셔닝과 향후 90일 실행 우선순위 결정

## 결론 요약

세 제품은 직접적인 동급 경쟁재라기보다 서로 다른 계층을 점유한다. Paperclip은 회사·조직·목표·예산·승인을 다루는 **AI 회사 제어면**, OpenAI Agents SDK는 에이전트·도구·핸드오프·가드레일을 코드로 조합하는 **경량 애플리케이션 SDK**, LangGraph는 체크포인트와 재개 가능한 그래프로 장기 실행을 보장하는 **상태 기반 실행 엔진**이다.

R2Studio는 네 번째 실행 엔진을 만드는 대신 이들 런타임 위에서 동작하는 **검증 가능한 회사 운영 계층**에 집중해야 한다. 핵심 차별화는 (1) 주장과 산출물을 원문 근거에 연결하는 검증 원장, (2) 승인된 사실만 장기기억으로 승격하고 성과로 교정하는 Wiki 기억, (3) 어느 런타임에서도 동일하게 검증되는 업무 계약이다.

## 포지셔닝 비교

| 기준 | Paperclip | OpenAI Agents SDK | LangGraph |
|---|---|---|---|
| 핵심 포지셔닝 | 자율 AI 회사를 위한 command/communication/control plane | 에이전트 앱을 구성하는 Python/TypeScript SDK | 장기 실행·상태 보존 에이전트용 저수준 오케스트레이션 런타임 |
| 주 추상화 | 회사, 직원, 조직도, 목표, 이슈, 예산, heartbeat, 승인 | Agent, Runner, tool, handoff, guardrail, session, trace | graph, node, edge, state, thread, checkpoint, interrupt |
| 오케스트레이션 방식 | 외부 런타임을 adapter로 호출·관찰하는 제어면 | LLM 주도 handoff 또는 코드 주도 실행 루프 | 명시적 그래프와 영속 상태에 따른 결정적 흐름 |
| 상태·기억 | 회사/업무/실행 상태를 중앙에서 관리하되 지식의 진실성 모델은 핵심이 아님 | session으로 대화 상태를 유지; trace는 실행 관찰 목적 | 단계별 checkpoint, thread 상태, store를 통한 지속성 |
| 검증·관찰 | 활동 감사, 비용/예산, 승인, 산출물 추적 | 생성·도구·handoff·guardrail·custom event의 내장 tracing | checkpoint 이력, time travel, 재개 및 LangSmith 연계 |
| Human-in-the-loop | board approval과 거버넌스가 회사 모델에 내장 | guardrail/애플리케이션 코드로 구성 | interrupt와 checkpoint를 이용한 검사·승인·재개 |
| 런타임 결합도 | 낮음: Codex, Claude, shell, HTTP 등 adapter 경계 | 중간: 모델 공급자 확장은 가능하나 SDK 실행 모델을 채택 | 중간: LangGraph의 상태/그래프 모델을 채택 |
| 가장 강한 구매 이유 | AI 인력을 실제 회사처럼 한 화면에서 통제 | 적은 코드로 에이전트 기능과 관찰성을 제품에 삽입 | 실패 복구와 사람이 개입하는 장기 실행 워크플로 구축 |
| R2Studio가 피할 정면 경쟁 | 범용 조직도·이슈·예산 대시보드 | 또 하나의 agent loop/handoff SDK | 또 하나의 graph/checkpointer 엔진 |

### 제품별 해석

#### Paperclip

Paperclip 공식 제품 정의는 스스로를 “autonomous AI companies”의 control plane으로 규정한다. 회사가 최상위 객체이며 직원, 보고 체계, 예산, 계층적 업무가 회사 목표에 연결된다. 에이전트는 외부에서 실행되고 adapter를 통해 호출·관찰되므로 실행 엔진이 아닌 조직 운영 제어면에 가깝다. 이는 R2Studio와 가장 가까운 인접 제품이지만, 공식 경계상 범용 지식베이스나 코드 리뷰 도구가 핵심은 아니다.

#### OpenAI Agents SDK

공식 문서는 Agent, tool, handoff, guardrail과 Runner를 중심으로 최소한의 추상화를 제공한다. 내장 tracing은 LLM 생성, 도구 호출, handoff, guardrail 및 사용자 정의 이벤트를 수집한다. 따라서 조직 운영 시스템보다는 개발자가 멀티에이전트 기능을 애플리케이션에 넣는 구성요소다. 추적 데이터가 풍부하지만, 업무 수락 조건과 근거 문서를 연결해 회사 차원의 검증 상태를 판정하는 모델은 별도 제품 계층의 몫이다.

#### LangGraph

공식 문서는 LangGraph를 장기 실행·상태 보존 에이전트용 저수준 오케스트레이션 프레임워크로 설명한다. persistence는 각 단계의 상태를 checkpoint로 저장하고 human-in-the-loop, memory, time travel, fault tolerance를 가능하게 한다. 실행 신뢰성에는 강하지만 회사 목표, 부서 정책, 업무 수락 조건, 근거 품질을 직접 모델링하는 운영 제품은 아니다.

## R2Studio 차별화 기회 3개

### 1. 업무 수락 조건 중심의 검증 원장

모든 완료 주장을 `업무 → 수락 조건 → 산출물 → 근거 링크/테스트 → 검토 결정`의 불변 이력으로 연결한다. 단순 trace나 활동 로그와 달리 “무엇을 실행했는가”가 아니라 “왜 완료로 인정할 수 있는가”를 판정한다.

- 최소 제품: 수락 조건별 evidence 객체, URL/파일 해시, 테스트 결과, 검토자 결정, 실패 사유
- 차별화 지표: 자동 완료 판정 정확도, 근거 누락률, 검토 반려율, 완료 후 회귀율
- 방어력: 시간이 지날수록 축적되는 업무-근거-결과 데이터셋과 조직별 품질 기준

### 2. 검증 기반 Wiki 장기기억과 자기개선 루프

실행 대화 전체를 기억하지 않고, 검증을 통과한 사실·결정·절차만 출처와 유효기간을 붙여 Wiki로 승격한다. 새 업무 시작 시 관련 기억을 주입하고, 결과가 반려되거나 회귀하면 해당 기억의 신뢰도를 낮추거나 폐기 후보로 만든다.

- 최소 제품: provenance, 승인 상태, 유효기간, supersedes 관계, 업무 결과 피드백
- 차별화 지표: 기억 재사용률, 오래된 기억 탐지율, 기억 사용 시 성공률 상승, 잘못된 기억으로 인한 반려율
- 방어력: 회사 고유의 승인된 지식 그래프와 성과 기반 신뢰도 이력

### 3. 런타임 중립의 검증 가능한 업무 계약

Paperclip, OpenAI Agents SDK, LangGraph 및 CLI 에이전트가 공통으로 소비·반환할 수 있는 `TaskContract`를 정의한다. 입력에는 목적·정책·권한·수락 조건을, 출력에는 산출물·근거·제한·다음 행동을 구조화한다. R2Studio는 실행 경로를 강제하지 않고 결과의 검증 가능성을 강제한다.

- 최소 제품: JSON Schema, adapter 2종, conformance test suite, 표준 결과 envelope
- 차별화 지표: 런타임별 계약 통과율, adapter 구현 시간, 동일 업무의 교체 실행 성공률
- 방어력: 공개 계약을 중심으로 한 adapter 생태계와 축적된 호환성 테스트

## 90일 우선순위

### 1–30일: 검증 원장과 업무 계약의 얇은 수직 슬라이스

1. `TaskContract v0.1` JSON Schema를 확정한다: 목표, 정책, 권한, 수락 조건, 산출물, evidence, 제한, 다음 행동.
2. 로컬 파일·웹 URL·테스트 실행 결과를 evidence로 수집하고 해시/시각을 기록한다.
3. 수락 조건마다 근거 존재 여부와 검증 상태를 계산하는 완료 게이트를 구현한다.
4. 현재 R2Studio 업무 20건으로 기준 데이터셋을 만들고 사람 판정과 비교한다.

검증 게이트: 스키마 conformance 100%, 20건에서 근거 누락 탐지 재현율 90% 이상, 모든 완료 결과가 산출물 경로와 검증 근거를 포함.

### 31–60일: Wiki 기억 승격과 런타임 연결

1. 검토 승인된 결과에서 후보 기억을 추출하고 사람 승인 후 Wiki에 반영한다.
2. 기억에 원문 provenance, 유효기간, supersedes 관계와 신뢰 상태를 저장한다.
3. OpenAI Agents SDK와 LangGraph adapter를 각각 하나씩 구현해 동일 TaskContract를 왕복한다.
4. 반복 업무 10쌍으로 기억 미사용/사용 결과를 비교한다.

검증 게이트: 모든 기억 항목의 provenance 보유율 100%, 두 adapter의 공통 conformance suite 통과율 100%, 기억 사용군의 수락 조건 충족률이 기준선보다 15%p 이상 상승.

### 61–90일: 자기교정과 파일럿 증명

1. 반려·회귀 결과가 원인이 된 기억을 자동 표시하고 재검토 큐에 넣는다.
2. 검증 원장 대시보드에서 업무별 근거 계보, 정책 위반, 기억 영향도를 조회한다.
3. 내부 2개 업무 흐름(시장조사, 소프트웨어 변경)을 4주간 운영한다.
4. Paperclip 연동은 전체 제어면 재구현 대신 TaskContract import/export의 얇은 adapter로 검증한다.

검증 게이트: 파일럿 업무 50건 이상, 근거 없는 완료 0건, 반려율 기준선 대비 30% 감소, 잘못된 기억의 탐지 후 재검토 큐 진입률 90% 이상, 세 런타임 연동 데모 재현 가능.

## 의사결정 원칙

- 먼저 만들 것: 검증 원장 → Wiki 승격/교정 → 런타임 adapter.
- 나중에 만들 것: 범용 조직도, 자체 그래프 실행 엔진, 범용 tracing 백엔드, 대규모 agent marketplace.
- 중단 조건: 30일 데이터에서 수락 조건과 evidence 구조가 사람 검토 결과를 예측하지 못하면 UI나 adapter 확대 전에 계약 모델을 수정한다.

## 1차 근거

1. [Paperclip Product Definition](https://github.com/paperclipai/paperclip/blob/master/doc/PRODUCT.md) — 회사가 최상위 객체이며 control plane이지 execution plane이 아니라는 제품 경계.
2. [Paperclip: What is Paperclip?](https://github.com/paperclipai/paperclip/blob/master/docs/start/what-is-paperclip.md) — 조직, 목표, 예산, 거버넌스와 adapter 기반 실행 구조.
3. [Paperclip Adapters Overview](https://github.com/paperclipai/paperclip/blob/master/docs/adapters/overview.md) — 외부 에이전트 런타임 호출과 결과 캡처 방식.
4. [OpenAI Agents SDK 공식 문서](https://openai.github.io/openai-agents-python/) — agents, tools, handoffs, guardrails, sessions 및 tracing의 SDK 범위.
5. [OpenAI Agents SDK Tracing](https://openai.github.io/openai-agents-python/tracing/) — 생성, 도구 호출, handoff, guardrail과 custom event의 추적 범위.
6. [LangGraph Overview](https://docs.langchain.com/oss/python/langgraph/overview) — durable execution, human-in-the-loop, memory를 제공하는 저수준 오케스트레이션 포지셔닝.
7. [LangGraph Persistence](https://docs.langchain.com/oss/python/langgraph/persistence) — checkpoint, thread, time travel, fault tolerance의 공식 동작.

## 조사 한계

- 본 문서는 공식 제품 문서 기반의 기능·포지셔닝 조사이며 매출, 고객 수, 시장점유율을 추정하지 않았다.
- 빠르게 변하는 제품 특성상 기능 비교는 조사 기준일의 공식 문서를 기준으로 한다.
- R2Studio의 차별화와 우선순위는 공식 문서에서 확인한 제품 경계에 기반한 전략적 추론이며, 고객 인터뷰로 아직 검증되지 않았다.

## 다음 행동

`TaskContract v0.1` 스키마 초안을 별도 설계 문서로 만들고, 과거 업무 20건을 표본화해 수락 조건-근거-검토 결과를 라벨링한다. 이 데이터로 30일 검증 게이트의 기준선과 자동 판정 정확도를 측정한다.
