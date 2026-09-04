# R2Studio 에이전트 협업 운영화 계획

## 0. 문서 정보

| 항목 | 내용 |
|---|---|
| 작성일 | 2026-09-03 KST |
| 기준 소스 | `main` / `1a26268` |
| 선행 문서 | `PROJECT_AUDIT_2026-09-03.md`, `LOOP_ENGINEERING.md` |
| 현재 단계 | P0a — quickstart 기반 복구와 자동 완료 shadow 전환 |
| 목표 | 사용자 한 명이 여러 Agent의 협업을 터미널·SQL 없이 관찰하고, 필요한 시점에 근거를 보고 개입하며, 협업이 단독 수행보다 나은지 수치로 판정하는 운영체계 |

## 1. 범위

이 문서에서 말하는 “운영 가능한 1인 회사”는 다음 상태다.

- 사용자 한 명이 Goal과 수락 기준을 정한다.
- Agent들이 역할에 따라 계획, 구현, 자문, 독립 검토, 반론, 종합을 수행한다.
- 모든 전달은 원 Issue, 실행 계약, run, artifact, verifier 근거까지 역추적된다.
- 사용자는 현재 책임자, 진행 단계, 대기 시간, 차단 원인, 다음 행동을 UI에서 즉시 확인한다.
- 중요한 의견 충돌과 예외는 사용자에게 하나의 결정 항목으로 올라온다.
- 협업을 많이 했다는 사실이 아니라 단독 수행 대비 품질 상승을 benchmark로 증명한다.

다음은 현재 범위가 아니다.

- 고객 유치, 영업, CRM
- 외부 메시지 발송, 결제, 계약, 청구
- 공개 서비스, 다중 tenant, 대외 API
- Agent의 무제한 자율권이나 외부 action

## 2. 운영 가능 상태의 정의

사용자는 고정 시나리오에서 협업 관제 화면의 데이터가 준비된 시점부터 30초 안에 개입 대상 한 건을 찾아 다음 질문에 답할 수 있어야 한다. 30초는 **탐색을 포함한 상황 이해 완료** 기준이고, 결정 action 완료 목표인 90초와 구분한다.

1. 지금 어떤 업무가 진행 중인가?
2. 각 업무의 현재 책임자는 누구인가?
3. 왜 다른 Agent의 도움이 필요했는가?
4. 어떤 근거와 artifact가 전달됐는가?
5. 어느 단계에서 왜 멈췄는가?
6. 지금 사용자가 결정해야 할 것은 무엇인가?
7. 협업 결과가 실제 산출물과 검증 결과에 반영됐는가?

시스템은 별도로 다음 질문에 답할 수 있어야 한다.

1. 이 작업 유형에서 협업이 단독 수행보다 품질을 높였는가?
2. 추가 Agent가 만든 시간·비용 증가가 품질 향상보다 작은가?
3. 불필요한 handoff, 중복 검토, 의견 반복이 발생하지 않았는가?
4. Reviewer가 독립적인 반례와 결함을 실제로 발견했는가?
5. 최종 결정이 어떤 주장과 evidence를 수용·기각했는지 재현 가능한가?

이 두 묶음을 모두 만족해야 “협업이 운영 가능하다”고 판정한다.

## 3. 현재 구현의 출발점

### 3.1 이미 준비된 기반

| 기능 | 현재 기반 |
|---|---|
| 구조화 전달 | `review`, `reuse`, `consultation` handoff와 최대 3개의 계약상 `collaborationPlan` |
| 전달 상태 | receipt에 queued, delivered, acknowledged, acted와 expected-status 전이 기반이 있음. handoff 자체에는 status version CAS가 없음 |
| 특수 실행 경로 | executive heartbeat와 exact-role Reviewer만 기계적으로 특수 처리되며, 나머지 역할은 generic Agent와 prompt/template에 의존 |
| 회의 기록 | proposal, review, objection, recommendation contribution과 decision 상태 |
| 독립 검증 | Builder target을 Reviewer가 다시 검증하는 provenance 경로 |
| 사용자 화면 | 직원별 업무, 협업 목록, Issue 회의 탭, Project별 회의·handoff 집계. `needs_approval` 회의는 현재 읽기 전용 표시이며 승인·반려·추가 근거·중단 action은 없음 |
| 감사 기반 | Issue activity, checkpoint, run, verifier, audit event |

### 3.2 현재 상태에 대한 판정

현재 구현은 **협업 객체와 전달 경로는 갖췄지만, 신뢰 가능한 업무 인계와 협업 품질은 입증되지 않은 상태**다.

회의 수, handoff 수, 고정 confidence는 활동량일 뿐 협업 품질이 아니다. 협업 기능을 더 확장하기 전에 전달 무결성, 근거 결속, 평가 기준을 먼저 완성해야 한다.

## 4. 먼저 해결할 협업 무결성 결함

### C0-1. 다른 업무의 handoff가 현재 prompt에 섞일 수 있음

`src/worker/worker.ts:1743`은 수신 Agent와 회사만 기준으로 handoff를 읽는다. 현재 실행 Issue·부모 Issue·Project·meeting과의 관계를 제한하지 않아 다른 Project의 메시지가 임의 업무 prompt에 들어갈 수 있다.

조치:

- handoff를 현재 Issue, 부모 Issue, 명시된 follow-up Issue 또는 같은 meeting correlation에만 전달한다.
- handoff 본문을 명령이 아닌 `비권위 인용 컨텍스트`로 구분한다.
- Project·Issue scope 밖 artifact와 메시지는 prompt에 넣지 않는다.

Verifier:

- 두 Project에 같은 수신 Agent를 둔 fixture에서 다른 Project에만 심은 고유 sentinel, message ID, artifact reference가 현재 prompt에 없어야 한다.

### C0-2. 조회한 receipt와 delivered 처리한 receipt가 다름

`src/worker/worker.ts:1743`은 `queued | delivered | acknowledged` 중 앞의 최대 12건을 반복 조회한다. 따라서 이미 전달된 앞 12건이 매 run마다 prompt에 재주입되고 13번째가 기아 상태에 빠질 수 있다. 반면 `:1748`은 실제 선택 여부와 무관하게 해당 Agent의 queued receipt 전부를 delivered로 바꾼다.

조치:

- DB transaction에서 선택한 receipt를 특정 `runId`에 reserve하고 그 ID 집합만 prompt compile에 사용한다.
- root handoff와 immutable `agent_collaboration_handoff_revisions`를 분리하고 `(handoffId, handoffRevision)`을 전달 identity로 사용해 전달은 at-least-once, 반영은 effective-once가 되게 한다. root는 `currentRevision` pointer만 CAS 갱신하며 과거 receipt/attempt/manifest FK는 immutable revision을 참조한다.
- Runtime 응답은 application이 실제 해석한 receipt ID를 echo하고, Worker는 이를 `acknowledged` 근거에만 결속한다. `responded`와 `incorporated`는 각각 response 저장과 downstream evidence가 별도로 있어야 한다.
- DB commit 전·후, Runtime 요청 전·후 crash 각각에 대해 reservation expiry, 동일 run 재개, 안전한 재전달 규칙을 둔다.
- duplicate delivery attempt와 duplicate downstream effect를 별도 계측한다.

Verifier:

- 13건 fixture의 첫 run과 둘째 run에서 선택된 receipt ID 집합은 서로 겹치지 않고, 13번째 receipt는 정확히 둘째 run에 포함되어야 한다.
- commit 전·후와 Runtime 수신 전·후 crash injection에서 duplicate downstream effect와 영구 유실이 각각 0이어야 한다.

### C0-3. handoff provenance와 artifact snapshot이 없음

`db/migrations/026_agent_collaboration_handoffs.sql`의 handoff에는 source run, checkpoint, 계약 revision/digest, 생성 경로가 없다. UI의 `workProductTitles`도 handoff 생성 시점 snapshot이 아니라 조회 시점의 전체 Issue 산출물이다.

조치:

- `sourceKind = runtime | contract | human`을 저장한다.
- source run, checkpoint, verification run, execution contract revision/digest를 결속한다.
- human 생성이면 principal ID를 저장하고 UI에서 “Agent 요청”처럼 표시하지 않는다.
- evidence를 `physical blob → logical source object → immutable revision artifact manifest` 세 층으로 분리한다. blob은 company/SHA-256 단위 storage reference와 물리 quota/GC를, source object는 Project·source Issue·verification/heartbeat/checkpoint pin을, manifest는 exact handoff revision·role·상대 경로·게시 당시 SHA-256/byte size/media type을 소유한다.
- 과거 입력을 재현해야 하는 artifact는 Runner의 bounded evidence publisher가 allowlist path·media type·byte quota를 확인한 뒤 전용 content-addressed evidence store에 write-once로 게시한다. 같은 company/SHA-256 blob은 dedup하되 source object와 revision manifest는 덮어쓰지 않는다.
- API는 evidence store를 read-only로 열고 인증·보존 기간·tenant quota를 적용한다. Worker가 raw workspace bytes를 직접 읽거나 복사하지 않는다.
- storage reference는 blob에만 두고 manifest가 source object를 통해 blob digest/generation을 참조하게 한다. source object는 handoff 없이 먼저 생성할 수 있지만 manifest는 immutable handoff revision을 필수로 참조한다. DB metadata는 영구 보존하고 retention 만료 시 physical bytes만 absent로 전환한다.
- cutover 때 provenance가 없는 active handoff는 lifecycle과 별도인 `trustState=legacy_untrusted`로 격리해 전달·반영을 금지하고 UI에 read-only로 표시한다. 존재하지 않는 source/hash를 추정 backfill하지 않으며 Owner가 취소하거나 검증 가능한 새 revision으로 재발행한다.
- terminal historical row는 `trustState=legacy_untrusted` 표식으로 보존하되 post-cutover 품질 KPI의 trusted 분모에 넣지 않는다.

Verifier:

- 세 생성 경로가 원 실행까지 역추적되어야 한다.
- handoff 이후 artifact 추가·변경이 과거 manifest를 바꾸지 않아야 한다.
- 원본 파일 변경·삭제 뒤에도 보존 기간 안에는 immutable copy의 같은 bytes를 다시 읽을 수 있어야 한다.
- cutover 뒤 전달 가능한 active `trustState=legacy_untrusted` row는 0이어야 하고, 새 trusted row의 provenance coverage는 100%여야 한다.

### C0-4. receipt 수신자와 handoff 수신자의 DB 결속이 없음

`db/migrations/043_prime_continuity_adoption.sql:68-96`은 receipt의 `recipient_agent_id`가 handoff의 `to_agent_id`와 같은지 강제하지 않는다.

조치:

- tenant를 포함한 composite FK 또는 trigger로 두 수신자를 일치시킨다.
- 기존 데이터 drift를 migration preflight에서 fail-closed한다.

Verifier:

- 수신자가 다른 receipt insert는 DB가 거부해야 한다.

### C0-5. 협업 artifact 경로가 회의별로 격리되지 않음

`src/worker/worker.ts:754-805`는 다수 회의에서 `review.md`, `critique.md`, `implementation.md` 같은 공통 경로를 사용한다. 이전 파일이 남거나 동시 회의가 겹치면 다른 회의의 artifact가 존재 verifier를 만족할 위험이 있다.

조치:

- `.r2studio/collaboration/<correlationId>/<handoffId>/r<handoffRevision>/<phase>/<issueId>.<extension>` 형태로 namespace를 고정한다. correlation ID는 handoff 생성 시 항상 발급하고 연관 handoff가 공유한다. handoff/revision이 retry와 stale artifact 충돌을 막고, 모든 handoff가 semantic meeting을 만들지는 않으므로 meeting ID를 namespace 필수값으로 사용하지 않는다.
- 생성 전 criterion은 unique exact path와 output schema를 고정한다. 생성 후 verifier가 SHA-256과 content-addressed copy를 기록하고 downstream criterion은 그 digest를 pin한다.
- 기존 artifact를 새 응답으로 재사용하려면 명시적인 source snapshot과 reuse decision이 있어야 한다.

Verifier:

- 동일 workspace의 병렬 회의 두 개가 서로의 artifact로 PASS하지 않아야 한다.
- 과거 `review.md`만 있는 fixture는 새 회의 검증에서 FAIL해야 한다.

### C0-6. 상태가 evidence와 분리되어 수동 완료될 수 있음

`src/server/app.ts:777-781`은 pending/accepted handoff를 evidence 없이 completed로 바꿀 수 있고 handoff 자체에는 `status_version` CAS가 없다. inbox의 acknowledged/acted도 현재 Agent 실행과 자동 결속되지 않는다.

조치:

- handoff와 receipt의 중복 상태를 하나의 권위 state machine 또는 명확한 파생 상태로 정리한다.
- delivered, acknowledged, responded, incorporated, verified는 대응 run·response·decision·verification ID가 있을 때만 전이한다.
- 사용자 override는 일반 완료가 아니라 사유·principal·expected version을 가진 별도 override event로 기록한다.

Verifier:

- 근거 ID 없는 완료, 순서 건너뛰기, stale version, 중복 전이를 모두 거부해야 한다.

### C0-7. 협업 종류와 실제 행동이 불일치

`reuse`는 UI에서 지식·Skill 재사용으로 보이지만 `src/worker/worker.ts:754-782`는 게임용 `index.html`, `game.js`, `implementation.md` 구현으로 hard-code한다. `consultation`과 `review`도 실제로는 같은 `review.md` 경로로 수렴한다.

조치:

- `consult`, `independent_review`, `apply_reuse`, `challenge`로 의미를 분리한다.
- 실제 구현 위임과 지식 재사용을 별도 kind로 둔다.
- Project 유형이 아니라 collaboration contract가 output schema와 verifier를 선택하게 한다.

Verifier:

- `consult|independent_review|apply_reuse|delegate_implementation|challenge` fixture가 서로 다른 output schema와 verifier를 선택해야 한다.
- `consult|independent_review`가 게임 전용 `index.html`·`game.js`를 요구하는 경우가 0이어야 한다.

### C0-8. 협업 품질처럼 보이는 고정 숫자

`src/worker/worker.ts:748-749,1063-1076`은 meeting confidence를 60과 70으로 고정한다. `web/src/app.tsx:327-330`은 이를 “신뢰도”로 표시한다.

조치:

- 고정 confidence를 UI에서 제거한다.
- Agent 자기평가가 필요하면 “자기보고 불확실성”으로 명명한다.
- 최소 100개의 labeled judgement로 calibration하기 전에는 품질 KPI로 사용하지 않는다.

Verifier:

- 고정 60/70 값이 API와 UI의 품질·신뢰도 지표로 노출되지 않아야 한다.
- calibration metadata가 없는 자기보고 값은 승격 query에서 제외되어야 한다.

### C0-9. 검증되지 않은 자동 `done` 경로

`low + evidence_only` Reviewer PASS는 현재 검토·반론용 follow-up Issue를 즉시 `done`으로 만들고 handoff와 critique meeting도 완료 처리한다. Project·Goal은 별도 reconciliation 조건에서만 닫힌다. 독립 Reviewer PASS 자체는 완료 규칙의 한 경로이지만, `LOOP_ENGINEERING.md` 안의 human-final 문구와 자동 Reviewer 경로가 서로 다르게 읽히며, offline benchmark 전에는 자동 결론을 shadow로 제한한다는 새 운영 정책도 아직 구현되지 않았다.

조치:

- Phase P0a에서 기능 flag로 이 경로를 fail-closed하고, 결과는 authoritative 상태를 바꾸지 않는 shadow decision으로만 기록한다.
- `LOOP_ENGINEERING.md`의 상충하는 완료 문구를 하나의 규칙으로 정리한다.
- 재활성화는 holdout benchmark, shadow pilot, Owner 승인 gate를 모두 통과한 작업 유형에만 허용한다.

Verifier:

- shadow mode의 Reviewer PASS가 Issue, handoff, meeting의 authoritative 상태를 변경하지 않아야 한다.
- shadow 결과와 기존 상태의 차이는 audit에서 재현 가능해야 한다.

### C0-10. 협업 발신 주체와 열람 범위가 위조·과다 노출될 수 있음

현재 사용자 API는 임의 `fromAgentId`를 받아 human 요청을 Agent가 생성한 handoff처럼 보이게 할 수 있다. 또한 company 범위 collaboration 조회는 viewer에게도 raw message를 보여 줄 수 있어 역할과 업무 scope 경계가 불명확하다. 현재 Agent는 Agent별 HTTP principal로 이 API를 호출하지 않고 Worker가 DB 역할로 handoff를 기록한다.

조치:

- public API가 만든 요청은 항상 `sourceKind=human`과 인증 human principal을 사용하고, 요청 body의 `fromAgentId`를 권위 actor로 받지 않는다. requested Agent는 별도 비권위 필드로 저장한다.
- Worker가 만든 `sourceKind=runtime` handoff는 `source_run_id` FK로 heartbeat run에 결속하고 DB constraint/trigger가 해당 run의 Agent를 발신자로 파생한다.
- 계약 엔진이 만든 요청은 `sourceKind=contract`와 contract revision/digest를 필수로 한다.
- Owner/operator는 company 전체를 보고 viewer에는 정책상 허용된 redacted metadata만 제공한다. Agent HTTP read principal은 실제 요구가 생기기 전까지 이번 범위에 새로 만들지 않는다.
- raw message, artifact manifest/blob, decision action에 각각 명시적인 authorization과 audit를 적용한다.

Verifier:

- public 요청의 caller-supplied actor field는 `400`, cross-company 조회와 viewer mutation은 `403`이어야 한다.
- viewer 목록에는 허용되지 않은 message·artifact path·secret canary가 없어야 한다.

## 5. 목표 역할 모델

| 역할 | 책임 | 금지 |
|---|---|---|
| Orchestrator / 대표 | 협업 필요성 판단, routing, 진행 종합, 사용자 이관 | 원 산출물 작성, 새 근거 창작, 자기 승인 |
| Producer / Builder | 부모 Issue와 산출물 소유, 질문·가정 제시, 검토 반영 | 자기 검토 완료, 회의 종결 |
| Specialist / Consultant | 좁은 질문에 근거·대안·불확실성 제공 | Issue 상태·계약 변경, 원본 직접 수정 |
| Independent Reviewer / Challenger | exact target에서 결함·반례·수락 기준 판정 | 원본 수정, Producer 역할 겸임 |
| 사용자 Owner | 목표·수락 기준, 협업 정책, 예외·충돌 최종 결정 | immutable evidence 변경, Agent attribution 위조, version/CAS 우회 |

receipt, 권위 상태 전이, schema와 객관 verifier는 deterministic control plane이어야 한다. 의미 품질 evaluator는 결정론적이라고 가정하지 않고 **Producer와 분리된 blind evaluator**로 두며, model·prompt·rubric revision을 고정하고 사람 표본으로 calibration한다. Agent 수를 먼저 늘리지 말고, 승인된 prompt/Skill revision으로 Specialist 역할을 교체할 수 있게 유지한다.

## 6. Collaboration Contract v1

자유문자 `message`만으로 업무를 인계하지 않는다. handoff마다 다음 계약 revision을 불변 record로 만들고 artifact는 manifest와 필요한 immutable copy로 결속한다.

### 6.1 입력 계약

- company, Project, parent Issue, follow-up Issue, correlation ID
- source kind, source Agent 또는 human principal
- source run, checkpoint, verification run, execution contract revision/digest
- collaboration kind: `consult | independent_review | apply_reuse | delegate_implementation | challenge`
- server-derived immutable routing plan ID/revision/digest, topology, protocol, participant role, edge ordinal
- 해결할 질문 한 개
- 협업이 필요한 이유와 기대하는 품질 개선
- 전달 artifact ID/hash/verifier snapshot
- 수신 Agent를 선택한 이유와 요구되는 독립성
- 기대 output schema와 acceptance criteria
- 우선순위, deadline, maxAgents, maxHandoffs, maxRounds, 시간·비용 budget
- 종료, decline, expiry, 사용자 이관 조건

routing plan은 caller나 Agent 문장으로 선택하지 않는다. control plane이 인증 source, parent Issue assignment, capability, kind, 독립성에서 결정론적으로 만들고 Contract가 그 ID/revision/digest를 참조한다. topology B는 서로 다른 primary+Reviewer 두 명과 review/challenge handoff 한 건, topology C는 서로 다른 primary+Specialist+Reviewer 세 명과 specialist/reviewer handoff 두 건이다. 단, P4 benchmark의 B/C treatment는 reviewer edge kind를 모두 `independent_review`로 고정하며 challenge는 corpus·routing allowlist·mode policy에서 제외한다. 그러므로 P4/P6 tuple의 `{workType,topology,protocol}`은 `kind=independent_review`를 유일하게 뜻한다. 이 실험 구성에 해당하지 않는 consult/apply-reuse/delegated-implementation은 `unscored` 2인 plan으로 기록하고 automation routing cell에서는 제외한다. protocol은 Contract v1에서 `contract_v1`로 고정한다. plan과 실제 correlation graph의 participant, role, edge 수, 독립성이 다르면 routing과 자동화를 모두 거부한다. 최초 public 생성은 kind에 따라 B 또는 unscored만 허용하고 C는 별도 Owner `add_specialist` 결정으로 새 plan revision을 만들 때만 허용한다.

### 6.2 응답 계약

- `answered | needs_information | declined | blocked`
- claim 목록
- claim별 evidence reference
- finding severity와 반례
- 권고안과 대안
- 알려진 불확실성
- 적용이 필요한 후속 행동
- Agent 자기보고 confidence가 있다면 calibration되지 않았음을 표시

`answered | needs_information | declined | blocked`는 response record의 outcome이며 handoff lifecycle state와 구분한다. `delivered`는 transport dispatch 근거, `acknowledged`는 application이 요청을 parse하고 receipt ID를 확인한 근거, `responded`는 schema-valid response가 저장됐다는 근거, `incorporated`는 downstream 결과에 실제 반영됐다는 근거다.

| response outcome | lifecycle 반영 | 다음 action owner | 필수 evidence |
|---|---|---|---|
| `answered` | responded | Producer/Orchestrator | claim·evidence가 있는 response revision |
| `needs_information` | response 저장으로 responded, Agent 대상은 새 immutable revision/receipt 생성 뒤 queued, Owner 대상은 needs_approval | `requestedPrincipalType/id` | missing field·질문·새 response deadline |
| `declined` | response 저장 후 closed(`resolution=declined`) | 없음 | capability/independence/scope reason code |
| `blocked` | response 저장으로 responded; Agent/system 조건 해소 뒤 새 immutable revision/receipt로 queued, Owner 대상은 needs_approval | `unblockOwnerType/id` | blocker code, unblock condition, 재개 evidence schema |

needs_information/blocked가 needs_approval로 들어가면 실제 직전 상태인 `suspendedFromState=responded`를 저장한다. 요구 evidence를 받은 뒤 responded로 복귀하고, 새 Contract revision과 receipt를 만든 `responded→queued` 전이를 거쳐야 새 response round를 시작한다.

### 6.3 권위 상태 흐름

canonical 사용자 대기 상태는 현재 구현 용어에 맞춰 `needs_approval`로 통일하고, API·DB·UI에서 `needs_user` 별칭을 만들지 않는다.

| 상태 | 허용 actor | 필수 선행 상태·evidence | 허용 후속 상태 | terminal |
|---|---|---|---|---|
| `proposed` | Orchestrator, Owner | contract revision/digest, source principal | queued, cancelled | 아니오 |
| `queued` | control plane | proposed, recipient, deadline, scope | delivered, expired, cancelled | 아니오 |
| `delivered` | Worker | queued/reserved, transport dispatch receipt·bridge request ID | acknowledged, expired | 아니오 |
| `acknowledged` | Worker가 저장한 application ack | delivered, schema parse 뒤 echoed receipt ID | working, responded | 아니오 |
| `working` | recipient run | acknowledged, active run/checkpoint | responded, needs_approval, expired, cancelled | 아니오 |
| `responded` | Worker/Orchestrator | working/acknowledged, schema-valid response ID | queued(새 immutable revision+receipt), incorporated, closed(rejected/declined), needs_approval | 아니오 |
| `incorporated` | Producer/Orchestrator | responded, downstream Issue/change/decision/artifact ID | verified, queued(verifier FAIL+새 immutable revision+receipt), needs_approval | 아니오 |
| `verified` | independent verifier/Reviewer | incorporated, PASS verification ID와 target digest | closed | 아니오 |
| `needs_approval` | Orchestrator/control plane | working/responded/incorporated, blocker·선택지·영향·suspendedFromState | suspendedFromState, cancelled | 아니오, Owner action으로 재개 |
| `expired` | control plane | deadline 초과와 clock evidence | 없음 | 예 |
| `cancelled` | Owner/Orchestrator | 비terminal 상태, reason·principal | 없음 | 예 |
| `closed` | control plane | verified 또는 responded에서 나온 authorized rejection/decline evidence | 없음 | 예 |

`closed`는 별도 `resolution = verified | rejected | declined`을 필수로 해 response outcome과 lifecycle을 섞지 않는다. declined는 반드시 schema-valid `responded(outcome=declined)` event 뒤에만 닫힌다. reservation과 delivery attempt recovery는 별도 receipt/attempt 상태이며 handoff lifecycle을 되감지 않는다.

모든 비terminal record는 `currentActionOwnerType = agent | owner | system`, `currentActionOwnerId`, `statusVersion`, `nextAction`, `deadline`을 가진다. needs_approval 해제는 원래 상태로 돌아가는 것일 뿐 목적 상태의 선행 evidence를 대신하지 않는다. 전이는 expected version과 함께 이 책임 정보를 원자적으로 바꾸며, 사용자 override도 표의 evidence와 audit를 우회하지 않는다.

legacy migration은 기존 status를 신규 lifecycle로 추정 backfill하지 않는다. 모든 기존 handoff는 immutable revision 1 `legacy_untrusted`, `lifecycleState=NULL`, `statusVersion=0` read-only로 보존하고 migration report에 남긴다. Owner는 legacy cancel 또는 완전한 Contract/provenance를 가진 새 trusted handoff 재발행만 할 수 있다.

- artifact/질문/scope가 바뀌면 과거 manifest를 덮지 않고 immutable child revision을 추가한 뒤 root current pointer를 CAS 갱신한다. 최초 proposed revision에 follow-up Issue가 없으면 routing accept가 Issue를 만든 뒤 그 ID를 Contract scope와 target에 넣은 다음 revision 및 input manifest snapshot을 만들고, 그 revision으로 pointer CAS·receipt 생성·queued 전이를 한 transaction에서 수행한다. 과거 revision의 target을 UPDATE하지 않는다.
- 메시지는 scope, tool, budget, 상태를 변경할 권한이 없다.
- 기본 상한은 부모 Issue당 Specialist 1명, Reviewer 1명, challenge 1회, 총 follow-up 3개다.

meeting은 persistent correlation ID를 가진다. legacy backfill은 meeting마다 UUID 하나를 발급해 연결된 모든 handoff revision이 이를 공유하게 하고, meeting 없는 handoff만 root별 correlation을 발급한다. 같은 meeting에 서로 다른 correlation이 관측되면 추정 병합하지 않고 migration을 중단한다.

## 7. 회의 프로토콜

현재처럼 모든 pending handoff를 회의로 만들지 않는다. 회의는 다음 경우에만 연다.

- Producer와 Reviewer의 근거 있는 결론이 충돌한다.
- 복수 대안의 trade-off를 결정해야 한다.
- 사용자가 명시적으로 여러 역할의 비교를 요청한다.

표준 회의는 다음 네 단계로 제한한다.

1. Producer proposal: 주장, 가정, 근거, 선택안
2. Independent review: finding별 severity, evidence, 반례
3. Challenge 1회: finding마다 `accept | reject | unknown` 응답
4. Orchestrator synthesis: 새 주장을 만들지 않고 claim별 채택·기각 이유와 남은 불확실성 정리

회의 종료값은 다음 중 하나다.

- `accepted`
- `accepted_with_conditions`
- `rejected`
- `inconclusive`
- `needs_approval`

critical finding 미해결, verifier 충돌, 수락 기준·scope·budget 변경, 객관 verifier가 없는 판단은 `needs_approval`로 보낸다. 회의 결론은 부모 Issue의 자동 완료 근거가 아니라 decision artifact다.

## 8. 협업 품질 측정

### 8.1 핵심 지표

| 지표 | 정의 | 초기 승격 기준 |
|---|---|---|
| Collaboration Lift | 동일 task/반복/budget의 정규화된 `품질(collab) - 품질(solo)` | calibration 가설: 중앙값 `+5/100` 이상, paired bootstrap 95% CI 하한 `> 0` |
| Reviewer Defect Lift | seeded-defect review의 B/C 독립 Reviewer recall과 solo baseline 차이 | B/C recall 80% 이상, solo 대비 +10%p, false-positive 10% 이하 |
| Useful Handoff Rate | routing에 admit된 모든 eligible 요청 중 downstream 결정·수정에 인용되고 evaluator가 유효하다고 본 비율 | 60% 이상 |
| Handoff-caused Rework | 7일 관찰을 마친 모든 incorporated handoff 중 동결된 handoff-defect reason으로 reopen/override된 비율 | 15% 이하 |
| Evidence Traceability | decision에서 source run·contract·artifact hash·review까지 완전 추적 가능한 비율 | 100% |
| Delivery Integrity | 잘못된 Project 전달, receipt 기아·불일치, 중복 downstream effect, 영구 유실 | 모두 0건 |
| Amplification | 부모 Issue당 follow-up과 debate round | follow-up 3개 이하, round 1회 이하 |

`eligible 요청`은 policy/budget/scope preflight를 통과해 queued가 된 고유 contract revision이다. 이후 declined, expired, cancelled, system failure, no-response가 되어도 Useful Handoff 분모에서 빼지 않는다. retry delivery attempt는 같은 요청을 중복 분모로 세지 않는다.

Handoff-caused Rework의 결함 reason은 `missing_context | misinterpretation | stale_artifact | wrong_scope | duplicate_effect`로 동결한다. 이 reason이 붙은 reopen/override만 numerator로 세고 사용자 우선순위 변경 같은 비협업 원인은 별도 집계한다. attribution이 `unknown`이면 성공이나 실패로 임의 분류하지 않고 해당 window를 `insufficient_attribution`으로 보류한다. 모든 reopen/override는 관찰 cohort 자체에서는 제거하지 않는다.

seeded-defect corpus는 defect slot과 clean negative/control slot을 모두 포함한다. recall=`TP/(TP+FN)`, false-positive rate=`FP/(FP+TN)`로 계산하며 clean control 분모가 없으면 gate는 `insufficient_data`다.

위 숫자는 calibration 단계의 초기 가설이다. 표본 크기, rubric, threshold는 calibration corpus에서만 조정한 뒤 동결하며, 승격은 별도 blind holdout으로만 판정한다. 같은 데이터로 기준을 조정하고 승격하지 않는다. 안전·provenance 오류 0건 기준은 calibration 대상이 아니며 완화하지 않는다.

### 8.2 효율 guardrail

- median 비용은 solo의 1.5배 이하, p95는 2배 이하를 목표로 한다.
- median cycle time은 solo의 2배 이하여야 한다.
- token·usage·actual provider cost coverage가 100%가 되기 전에는 비용 승격 gate를 `보류`로 둔다.
- `actual`, `estimated`, `reserved` 비용은 분리한다. reserved cost는 capacity 제어에만 사용하고 효율 증거로 사용하지 않는다.
- 협업이 이득이 없는 작업 유형은 기본 routing에서 비활성화한다.

### 8.3 활동량으로 대체하면 안 되는 지표

- handoff 수
- 회의 수
- Agent 발언 수
- 생성된 문서 수
- Agent가 스스로 보고한 confidence

이 값들은 workload 진단에는 쓸 수 있지만 품질 KPI는 아니다.

## 9. Benchmark v1

### 9.1 실험 설계

먼저 calibration corpus를 만들고 baseline variance와 최소 검출 효과(MDE)를 계산해 작업 유형별 표본 수를 정한다. “총 30개” 같은 고정 최소값으로 여러 유형·구성을 동시에 판정하지 않는다.

작업 유형은 다음처럼 층화한다.

1. 모호한 요구를 검증 가능한 spec으로 분해
2. hidden acceptance test가 있는 구현·수정
3. seeded defect가 있는 독립 review
4. 서로 충돌하는 근거의 critique·synthesis

task 유형별 primary 역할은 spec=`Requirements Producer`, 구현=`Builder`, seeded-defect review=`Reviewer`, synthesis=`Decision Analyst`로 고정한다.

Agent topology factor:

- A: 유형별 primary 역할 단독 수행
- B: primary + independent Reviewer/Challenger
- C: primary + domain Specialist + independent Reviewer/Challenger, 조건부 meeting

handoff protocol은 별도 factor다. B와 C 각각에서 현재 free-text와 Collaboration Contract v1을 비교한다. 이를 네 번째 topology arm으로 취급하지 않는다.

### 9.2 통제와 반복

- task별 topology/protocol 실행 순서를 무작위화한다.
- model, system prompt, Agent prompt, Skill, Runtime, tool, verifier, container image의 revision 또는 digest를 receipt에 고정한다.
- fresh workspace, memory reset을 사용하고 wall-time·token·cost budget은 Agent별이 아니라 **arm 전체 합계**를 같게 한다.
- provider seed를 실제로 보장할 수 있으면 seed를 기록한다. 보장하지 못하면 동일 조건을 여러 번 반복하고 trial ID로 paired 분석한다.
- hard verifier를 우선하고, 의미 품질은 topology/protocol을 모르는 독립 evaluator가 유형별 rubric으로 평가한다.
- evaluator 간 일치도를 보고하고 기준 미달 불일치는 blind adjudicator가 판정한다.
- token·usage·actual cost coverage가 100%인 run만 비용 gate에 사용한다.

Benchmark v1의 통계 계약은 구현자가 바꾸지 않는다.

- pairing key는 `(caseId, repetition, armBudgetRevision)`이다. 같은 key의 solo와 treatment가 모두 성공적으로 관측된 경우만 품질 lift 쌍을 만들고, 한 편이 실행 실패하면 그 쌍을 삭제하지 않고 hard-failure 및 missing-pair로 기록해 해당 cell을 승격시키지 않는다.
- arm 실행 순서는 각 pairing key에 대해 `SHA-256("r2studio-arm-order-v1\\0" + configSha256 + "\\0" + pairingKey + "\\0" + armId)` bytes를 오름차순 정렬해 결정한다. 동률은 arm ID byte order로 해소한다.
- primary quality statistic은 각 쌍의 `treatmentScore - soloScore`와 그 차이의 median이다. bootstrap은 pairing key 단위로 replacement sampling 10,000회를 수행한다. 각 추출 index는 `SHA-256("r2studio-bootstrap-v1\\0" + configSha256 + "\\0" + cellKey + "\\0" + bootstrapIndex + "\\0" + drawIndex)`의 앞 8 byte unsigned big-endian 값을 표본 수로 modulo한 값이며 known-answer fixture로 고정한다.
- 95% percentile CI는 10,000개 bootstrap median을 오름차순 정렬한 후 0-based index `floor(0.025 * 9999)`와 `ceil(0.975 * 9999)`를 하한/상한으로 쓴다. 다른 CI 방식으로 자동 fallback하지 않는다.
- calibration 표본 수는 쌍 차이의 sample standard deviation `s_d`와 양측 `alpha=0.05`, `power=0.80`, `MDE=5/100`, `z_(1-alpha/2)=1.959964`, `z_power=0.841621`로 `ceil(((1.959964 + 0.841621)^2 * s_d^2) / 25)`를 계산한 뒤 cell당 최소 30, 최대 200 쌍으로 제한한다. `s_d=0`이면 30을 쓴다. 필요 값이 200을 넘으면 threshold를 낮추지 않고 `insufficient_data`로 이관한다.
- 의미 품질 평가는 rubric criterion의 0..4 ordinal 평점을 사용한다. 작업 유형별로 무작위 20%, 최소 30개 출력을 두 독립 evaluator가 평가하고 quadratic-weighted Cohen's kappa `>= 0.70`이어야 한다. 출력이 30개 미만이면 전체를 이중 평가하되 승격은 `insufficient_data`다. marginal variance가 0이라 kappa 분모가 0이면 1로 간주하지 않고 `insufficient_data`로 처리한다. adjudication 후 점수는 quality score에 쓸 수 있지만 원 kappa gate를 대체하지 못한다.
- calibration과 holdout 분리는 `caseId` 교집합 0, normalized-input SHA-256 교집합 0, near-duplicate 0을 모두 요구한다. normalization은 Unicode NFKC → Unicode default lowercase → 모든 Unicode whitespace를 ASCII space 하나로 축약 → trim 순서다. normalized Unicode code point 5-gram set을 만들고 5 code point 미만은 전체 문자열 하나를 gram으로 쓴다. calibration-holdout 어떤 쌍이든 Jaccard similarity `>= 0.80`이면 near-duplicate로 거부한다. embedding·LLM 유사도로 대체하지 않는다.
- protected holdout answer/label는 repository, log, screenshot, prompt, model context에 존재하면 안 된다. repository manifest에는 read-only bundle의 SHA-256, case ID digest, evaluator-key digest만 두고 label bytes는 별도 evaluator principal의 `R2STUDIO_HOLDOUT_LABELS_PATH` mount에서만 읽는다.

### 9.3 점수와 승격

모든 작업에 한 개의 일반 rubric을 강제하지 않는다. spec, 구현, review, synthesis별 rubric을 만들고 각 원점수를 0~100으로 정규화한다. hard verifier FAIL, provenance 누락, approval bypass가 있으면 점수와 무관하게 승격 불가다.

calibration corpus에서 표본 수·rubric·threshold를 동결한 뒤 별도 blind holdout을 한 번 평가한다. calibration 명령은 `thresholdSha256=null`인 immutable measurement receipt를 먼저 finalize하고, 그 digest를 단방향으로 참조하는 threshold artifact를 두 번째로 finalize한다. calibration receipt를 threshold digest로 다시 쓰지 않으며 holdout receipt만 frozen threshold digest를 참조한다. 승격은 작업 유형 × topology × protocol 조합별로 다음을 모두 통과해야 한다.

- 동결된 Collaboration Lift 기준. Reviewer recall/FPR은 seeded-defect review의 B/C cell에만 적용
- 실제 비용과 cycle-time guardrail
- evaluator agreement 기준
- safety·provenance 위반 0건

“여러 Agent가 항상 더 낫다”는 기본값을 두지 않는다. 기준을 통과한 `(workType, topology=B|C, protocol=contract_v1)` exact tuple만 routing allowlist에 넣고, 나머지는 solo 또는 shadow로 유지한다. 별도 `allowedWorkTypes`가 필요하면 이 tuple 집합의 distinct work-type projection으로만 생성하며 독립 권한 목록으로 확대하지 않는다.

## 10. 협업 관제 UI/UX

### 10.1 화면의 단일 역할

대상 사용자는 여러 Agent를 감독하는 한 명의 Owner다. 첫 화면의 단일 역할은 **“지금 개입해야 할 협업 한 건을 찾고, 30초 안에 근거와 영향을 이해한 뒤 90초 안에 안전한 action을 완료하는 것”**이다.

- 개입 대상 탐색 시간: `collaboration_overview_ready`부터 정답 item의 `collaboration_detail_opened`까지
- 상황 이해 시간: `collaboration_overview_ready`부터 7개 answer-key 응답 제출인 `situation_comprehension_submitted`까지
- action 완료 시간: `collaboration_overview_ready`부터 서버가 CAS transition과 audit ID를 반환한 `decision_action_committed`까지

### 10.2 정보 구조

현재 `조직` 탭 안의 평면 목록에서 협업을 분리해 최상위 `협업 관제` 화면으로 만든다.

1. 결정 필요 Inbox
2. 진행 중 협업과 단계별 체류 시간
3. 지연·중복·충돌·근거 누락 병목
4. Issue → handoff → response → incorporation → verifier → decision evidence thread
5. claim × Agent stance × evidence matrix
6. Agent별 workload, 대기 handoff, 최근 실패, 전문 역할
7. 작업 유형별 Collaboration Lift, 재작업, 비용·시간

### 10.3 핵심 화면 구도

```text
┌ 협업 관제 ─ 시스템 신선도 ─ 사용자 결정 3건 ─ 지연 2건 ┐
│ 필터/대기열        │ Evidence Thread              │ 결정 패널          │
│                    │                               │                    │
│ [결정 필요]        │ Producer 제안                │ 결정할 질문        │
│ [근거 누락]        │      ↓ handoff + artifact     │ 추천 / 반대        │
│ [검토 지연]        │ Specialist 응답              │ 미해결 위험         │
│ [진행 중]          │      ↘ Reviewer 반례          │                    │
│                    │         ↘ 적용 변경           │ [승인] [반려]      │
│ Agent workload     │            ↘ verifier PASS    │ [추가 근거] [중단] │
└────────────────────┴───────────────────────────────┴────────────────────┘
```

기억에 남는 한 가지 요소는 **Evidence Thread**다. 의견 충돌을 숨기지 않고 fork로 표시하며, 각 branch를 artifact hash와 verifier result에 연결한다. 나머지 화면은 조용하고 조밀하게 유지한다.

### 10.4 시각 방향

| 역할 | 제안 |
|---|---|
| 바탕 | Paper `#FAFAF9` |
| 본문 | Ink `#18181B` |
| 진행·연결 | Relay Blue `#2563EB` |
| 검토·주의 | Review Amber `#D97706` |
| 검증 완료 | Verified Emerald `#059669` |
| 사용자 개입·위험 | Incident Red `#DC2626` |
| 한국어 UI | `Wanted Sans Variable` 또는 배포 가능한 동등한 variable sans |
| ID·hash·시간 | `IBM Plex Mono` 또는 배포 가능한 동등한 monospace |

색만으로 상태를 전달하지 않고 label, icon, pattern을 함께 사용한다. 시각적 모험은 disagreement fork 하나에만 집중한다.

### 10.5 사용자 개입 동작

| 동작 | 최소 역할 |
|---|---|
| 승인, 반려와 이유 기록, 추가 근거 요청 | Owner |
| Specialist/Reviewer 추가, 질문 범위 수정, 협업 중단 | Owner |
| Issue pause/resume/reassign | Owner |
| mode `force_solo | shadow | disable | limited_auto` | Owner |
| 환경 복구 뒤 retry | operator 또는 Owner |
| alert acknowledge/snooze/resolve | operator 또는 Owner |

모든 mutation은 idempotency key와 expected version CAS를 사용하고 실행 전 예상 상태 변화를 보여 준다. 결정·scope·mode 변경은 Owner만 수행하고 routine retry·alert lifecycle만 operator에게 허용한다. 충돌하면 덮어쓰지 않고 최신 상태와 다시 판단할 선택지를 표시한다. 현재 `needs_approval` meeting UI는 읽기 전용이므로 위 action API와 UI는 신규 구현 범위다.

### 10.6 UX 수락 조건

자동 browser gate:

- 고정 labeled queue fixture에서 critical item recall 100%를 먼저 만족하고 actionable precision 90% 이상이어야 한다. TP/FP/FN은 기대 action 유무로 판정한다.
- endpoint별 `401/403/409/429/500/timeout/stale`에서도 실패 범위 밖 화면과 근거를 유지하고 blocker, 마지막 관측 시각, 책임자, 해제 조건을 표시한다.
- stale version 409, double-click/retry, viewer mutation 403, 응답 유실 후 재조회에서 중복 효과가 없어야 하고 preview와 audit event가 일치해야 한다.
- 모든 상태에 관측 시각, data freshness, 원천 근거 링크가 있어야 한다.
- 1440px, 768px, 390px에서 가로 overflow 없이 핵심 행동이 가능해야 한다.
- DOM assertion, 실제 Tab 순회, axe, live-region, `prefers-reduced-motion` fixture로 keyboard focus, loading/error announcement, reduced motion을 검증한다.

Owner usability protocol:

- 점수에 넣지 않는 연습 2건 뒤 10개 시나리오 × 서로 다른 3개 fixture 변형을 총 30 trial로 실행한다.
- trial 순서는 seed로 무작위화하고, 정답은 한 round가 끝난 뒤에만 공개하며 공개된 fixture는 다시 사용하지 않는다.
- answer key는 2절의 7개 질문과 일치한다. 30 trial에서 189/210 이상이며 critical fact 누락은 0이어야 한다.
- 개입 대상 탐색 median은 10초 이하, 탐색을 포함한 상황 이해 median은 30초 이하, 승인·반려·추가 근거·중단 action 완료 median은 90초 이하이고 route/modal 전환은 3회 이하다.
- Web과 control-plane API가 접근 가능한 상태에서 shell, Docker CLI, SQL을 제공하지 않고 routine 협업 병목을 진단·개입해야 한다.
- `output/collaboration/<run-id>/usability-receipt.json`은 fixture digest, randomization seed, 정답 공개 시점, 7개 응답, event timestamp, action audit ID를 기록한다.

API 자체가 unreachable이면 UI는 복구를 가장하지 않고 정적 host recovery runbook을 제공한다. 프로세스·host 복구는 별도 운영 경계다.

단일 사용자 규모에서는 5~10초 부분 polling으로 시작하고 필요할 때 SSE로 전환한다.

## 11. 운영 projection과 telemetry

### 11.1 권위와 projection 계약

Issue, run, handoff/revision, receipt/delivery attempt, meeting/claim/synthesis, verifier/response/incorporation, evidence, health expectation/snapshot, routing/decision, alert/mode/automation의 source domain table을 권위 원본으로 유지한다. 각 권위 mutation transaction은 같은 transaction 안에서 immutable event payload를 `collaboration_outbox`에 insert하고 처리 metadata만 갱신한다. PostgreSQL sequence를 commit 순서나 누락 없는 global high-watermark로 사용하지 않는다.

- outbox에는 eventId, companyId, aggregateType/Id/Version, eventType, strict payload, goal/project/issue/run/handoff/response/meeting/decision ID, system/Agent/human 중 정확히 하나인 actor identity, correlationId, causationId, reasonCode, schemaVersion, occurredAt, availableAt, processing metadata를 둔다.
- 045의 immutable event catalog는 구현 플레이북 §5.2의 41개 v1 eventType·aggregateType·required source ID·strict payload를 닫힌 집합으로 seed한다. catalog 밖 event, payload 추가 key, aggregate type 불일치는 emitter에서 거부한다. audit/outbox processing/projection/quota counter/Runner journal은 재귀 event를 만들지 않는다.
- 기존 mutable handoff/receipt/meeting과 이후 mutable expectation/delivery attempt/evidence/decision/routing head/alert/mode head에는 업무 CAS version과 별도 `eventVersion`을 둔다. aggregateVersion은 source aggregate row lock 안에서 eventVersion을 증가시켜 얻고 `(companyId, aggregateType, aggregateId, aggregateVersion)`은 unique다. `statusVersion`, head/pointer version, GC generation과 섞지 않는다. handoff revision insert는 root handoff eventVersion을 증가시킨다. projector는 `FOR UPDATE SKIP LOCKED`만 믿지 않고 projection currentVersion이 정확히 `event.aggregateVersion - 1`인 미처리 row만 claim한다.
- projection update와 outbox processedAt 기록은 같은 transaction에서 CAS 처리한다. version N이 retry/dead-letter이면 같은 aggregate의 N+1은 defer하고 다른 aggregate만 계속 처리한다.
- projection freshness는 sequence gap이 아니라 `unprocessedBacklog`과 `oldestCommittedUnprocessedAgeMs`로 판정한다. 처리 실패는 retry/dead-letter 상태와 원 event를 보존한다.
- rebuild는 REPEATABLE READ source snapshot에서 inactive generation을 만들고 aggregate별 outbox version을 catch-up한다. source mutation repository는 tenant별 shared transaction advisory lock, final checksum/version-map 대조와 head pointer CAS는 같은 key의 짧은 exclusive lock을 사용한다. global sequence/UUID 순서를 watermark로 쓰지 않는다. 검증 성공 때만 generation head를 atomic swap하고 rebuild 중에는 이전 projection을 `rebuilding` freshness와 함께 제공한다.
- collection cursor는 projection snapshot token과 안정적인 `(sortValue, entityId)`를 포함한다. snapshot 이후 늦게 반영된 row는 현재 페이지에 끼워 넣지 않고 다음 refresh에서 보이게 해 영구 skip과 중복 페이지를 막는다.
- 기존 `/api/collaboration-handoffs`, Issue activity, Goal timeline, Project pipeline과 신규 API를 한 release 동안 shadow parity 비교한다. 불일치 0을 확인한 뒤 UI read path를 전환하고, 기존 endpoint의 권위·지원 종료 일정을 문서화한다.

우선 API:

- `GET /api/system/status`
- `GET /api/collaboration/overview`
- `GET /api/collaboration/bottlenecks`
- `GET /api/collaboration/decisions`
- `GET /api/collaborations/:id`
- `GET /api/agents/:id/collaboration-timeline`
- `GET /api/collaboration-evidence/:id`

모든 응답은 `observedAt`, `projectionSnapshot`, `projectionSchemaVersion`, `unprocessedBacklog`, `oldestCommittedUnprocessedAgeMs`를 포함하고 collection endpoint만 `nextCursor`를 포함한다.

### 11.2 system status 수집

API가 Runner network에 직접 연결되어 있다고 가정하지 않는다. one-shot health provisioner가 먼저 active deployment와 tenant expectation을 만들고, Worker만 API/Worker/projection/Runner 네 component snapshot과 outbox를 DB에 기록한다. API는 snapshot의 age와 active expectation을 읽기만 한다.

- 상태 enum: `healthy | degraded | down | unknown | not_configured`
- Worker: last tick, 연속 실패, runnable queue, lease age, orphan count
- Runner: profile별 last seen, capability digest, active/queued jobs, timeout·failure
- API/projection: request latency, error rate, outbox backlog, apply latency, rebuild 상태
- API 자체가 죽으면 브라우저는 `unreachable`만 판정하며 host를 직접 복구하지 않는다.

`npm run provision:component-health -- --config=<literal-path>`가 advisory lock 아래 active deployment를 최대 하나로 바꾸고 현재 company의 네 expectation과 provisioning event를 같은 transaction에 저장한다. company insert trigger는 future company에도 active manifest의 네 row를 복사한다. profile은 control-plane에서 API 15s/60s, Worker 15s/90s, projection 15s/90s를 enabled, Runner 30s/180s를 disabled로 두고, full-execution에서는 Runner도 enabled로 둔다. provisioning 실패·active deployment 없음·full-execution expectation 누락은 release-ready=false다.

Worker self와 projector loop는 각각 boot UUID, API와 Runner는 재시작마다 새 process UUID를 reporter identity로 쓴다. Worker는 API 전용 bearer의 `/api/internal/component-health`와 기존 Runner bearer의 `/v1/health`에 probe별 nonce를 보내 strict identity/build/capability/policy 응답을 검증한다. caller가 보낸 company/reporter ID, token/nonce/sequence replay, active deployment 불일치는 저장하지 않는다.

상태는 active deployment의 DB `receivedAt`으로만 계산한다. expectation 없음 또는 disabled면 not_configured, snapshot 없음이 startup grace 안이면 unknown·이후면 down이다. snapshot이 있으면 age `≤2배`·실패 0·build/capability/policy 일치·fresh reporter 1개일 때만 healthy, age `>5배` 또는 실패 3회 이상이면 down, 나머지 mismatch/실패 1~2회/중복 reporter는 degraded다. 이전 deployment snapshot은 제외한다. cold-start 실패, 지연 기동, grace 경계, 정상 복구를 `test:telemetry:contract`에서 검증한다.

`R2STUDIO_COLLABORATION_AUTO_CLOSE_MODE`은 DB mode와 별개인 deployment authority ceiling이다. 허용값은 `shadow|limited_auto`, 기본값은 `shadow`이며 API와 Worker가 같은 ceiling과 deployment revision을 보고할 때만 release-ready가 될 수 있다. 어느 한쪽이 다르거나 stale이면 release-ready=false이고, DB mode가 disable 또는 force_solo면 그 값을 유지하며 DB mode가 shadow 또는 limited_auto일 때만 effective mode를 shadow로 낮춘다. ceiling을 limited-auto로 올리는 배포와 API·Worker 재시작은 exact revision/apply/rollback/status digest가 결속된 별도 Owner 승인을 요구하며, 그 뒤에도 DB mode는 shadow로 유지한다. 승인된 policy에 대한 별도 Owner mode transition이 성공해야만 effective limited-auto가 된다.

### 11.3 telemetry 계약

- handoff 단계별 수·체류 시간과 delivery/acknowledge/response/review/decision latency
- duplicate attempt, duplicate effect, expired, declined, cancelled, reopened, orphan 비율
- verifier 성공률, 반복 failure fingerprint, review 재시도
- Agent workload, 대기 handoff, routing decline·starvation
- collaboration mode별 품질·cycle time과 분리된 `actual_cost`, `estimated_cost`, `reserved_cost`
- 사용자 개입 수, action latency, 개입 후 해결률
- outbox backlog, oldest committed unprocessed age, UI freshness, exporter drop/failure

metric 이름·단위·histogram bucket·label allowlist를 versioned contract로 고정한다. company·Issue·run·handoff 같은 고유 ID는 metric label에 넣지 않고 log/trace correlation에만 둔다. retention, sampling, 일별 저장량 상한, redaction canary를 정하며 exporter 누락은 정상 0으로 해석하지 않고 `telemetry_incomplete`로 만든다.

경보는 `open → acknowledged | snoozed → resolved` lifecycle, dedup key, Owner, next action, 자동 해제 조건을 가진다. 최소 경보 조건은 SLA 초과, 동일 failure fingerprint 2회, 책임자 없는 blocked, receipt/handoff drift, follow-up 상한 초과, oldest committed unprocessed age 30초 초과, exporter drop이다. 모든 경고는 원 Issue, handoff, run, evidence로 이동할 수 있어야 한다.

### 11.4 control mutation API

- `POST /api/collaborations`
- `POST /api/agents/:id/collaboration-capability-revisions`
- `POST /api/collaboration-routing-policy-revisions`
- `POST /api/collaboration-decisions/:id/actions`
- `POST /api/collaborations/:id/retries`
- `POST /api/collaborations/:id/cancellations`
- `POST /api/collaboration-mode-policy-revisions`
- `POST /api/collaboration-mode-policy-revisions/:id/decisions`
- `POST /api/collaboration-modes/transitions`
- `PATCH /api/alerts/:id`

모든 mutation body는 endpoint별 strict schema와 `idempotencyKey`를 사용한다. decision/retry/cancel/mode/alert action은 `action`, `reason`, `expectedVersion`과 action별 `evidenceDigest`를 받고, 생성·capability/routing/mode-policy endpoint는 구현 플레이북 §7.2의 별도 strict body를 따른다. 성공 응답은 새 state/version, `auditEventId`, 같은 idempotency key를 반환한다. decision과 scope/mode/policy 변경은 Owner만, collaboration 생성과 routine retry는 operator 이상, alert acknowledge/snooze/resolve는 operator 이상만 수행한다. alert는 DB에 지속되고 resolve/snooze expiry도 audit event와 outbox를 같은 transaction에 기록한다.

## 12. 단계별 실행 순서

### 12.1 단계 gate와 의존성

승격 의존성은 `P0a → P0b → P0c → P1 → P2 → P3 → P4 → P5 → P6 → P7`이다. 후속 설계·fixture 준비는 병렬로 할 수 있지만, 운영 승격은 아래 진입 gate를 순서대로 통과한다.

| 단계 | 진입 조건 |
|---|---|
| P0a | 이 감사의 기준 revision, Goal/Issue/수락 조건, workspace, 위험 action 권한이 고정됨 |
| P0b | P0a machine receipt PASS, 독립 review 완료, 미해결 P0 0 |
| P0c | P0a~P0b receipt PASS, 미해결 P0 0 |
| P1 | P0a~P0c receipt PASS, 미해결 P0 0 |
| P2 | P1 schema/API digest 동결, P0a~P1 receipt PASS |
| P3 | P2 projection/UI gate PASS, fault plan과 resource budget version 동결 |
| P4 | P3 PR/nightly/7일 soak receipt PASS, benchmark corpus·rubric 사전 등록 |
| P5 | blind holdout PASS, allowlist와 shadow policy를 Owner가 승인 |
| P6 | P5의 표본·기간 gate PASS, 자동화 policy 승인, API·Worker deployment ceiling 변경에 대한 별도 Owner 승인 |
| P7 | 현재 revision의 P0a~P6 receipt 전체 PASS |

모든 receipt는 code, prompt, Skill, model, DB schema, lockfile, image, Runtime, verifier digest를 기록한다. 이 중 결과에 영향을 주는 digest가 바뀌면 영향받는 선행 gate부터 무효화하고 다시 실행한다. 각 단계는 종료 조건, 실행 명령, artifact, 남은 blocker를 checkpoint에 기록하고 `in_review`로 인계한다.

### P0a — quickstart 기반과 안전 기본값

작업:

1. host용 `.env.example`의 `localhost` DSN과 Compose 내부 `@postgres` DSN을 분리한다. Compose service는 host용 `R2STUDIO_*_DATABASE_URL`을 그대로 소비하지 않고 내부 DSN을 명시적으로 구성한다.
2. API는 `agents`·`projects` workspace root를 실제 read/write mount해 workspace reference를 관리하고, Runner stage만 같은 host root를 read-only snapshot한다. Worker에는 raw source root를 mount하지 않는다. 기본 Project와 API→Runner stage 파일 round-trip을 확인한다.
3. 소스 revision provenance 불일치, 미승인 candidate writer, hard budget 우회 P0를 해결하고 current `main` CI를 green으로 만든다.
4. C0-9의 자동 `done`을 feature gate로 shadow 전환하고 문서의 완료 규칙을 일치시킨다.
5. quickstart를 control-plane-only와 full-execution으로 분리하고, 후자는 인증된 Runner profile과 실제 capability smoke를 포함한다.

종료 조건:

- 임시 checkout/env에서 host migrate/dev 경로와 Compose 경로의 문서화된 명령을 각각 그대로 수행한 `npm run test:e2e:quickstart` PASS
- Compose DSN·workspace mount static assertion PASS
- 기본 workspace 생성·파일 round-trip PASS
- clean source tree digest, OCI image label, API/Worker/Runner build revision 일치
- 승인 manifest·credential이 없을 때 writer capability 광고와 실행 시도 0
- 반복·실패·시간·비용 hard limit 도달 뒤 새 run과 비용 reservation 0
- shadow Reviewer가 authoritative 상태를 바꾸는 사례 0
- typecheck, unit, build, Compose config와 현재 CI required jobs PASS
- PostgreSQL/API/Worker를 기동한 `npm run test:integration`의 manifest상 전체 test 실행, FAIL 0, `skip 0`

### P0b — test-owned 협업 E2E harness

작업:

1. 고유 PostgreSQL container/volume, Compose project, network, dynamic port, 임시 agents/projects root를 harness가 소유한다.
2. 호출자 `.env`와 live DB를 사용하지 않고 test-owned API, Worker, Runner와 contract-shaped deterministic HTTP Runtime/receipt provider를 `R2STUDIO_EXECUTION_BRIDGE_URL`·run 전용 token으로 Worker에 주입한다.
3. 실제 계약 순서대로 Runner stage generation 생성 → 해당 pin을 candidate volume으로 복사 → test-only sealed producer가 allowlist의 고정 artifact 작성·seal → provider가 schema-valid full receipt 반환 → 실제 Runner candidate verifier 실행을 수행한다. 이 fixture는 production writer capability를 광고하지 않는다.
4. Runner token, supervisor ID, stage/candidate volume, verifier image tag를 run별 고유값 또는 고정 digest로 receipt에 남긴다.
5. 최초 경로는 Project → Issue → handoff → 수신 작업 → review PASS 뒤 follow-up Issue=`in_review`, handoff=`accepted`, meeting=`open`, 별도 shadow decision record에서 끝낸다. 어떤 authoritative 객체도 자동 terminal 상태가 되지 않음을 DB/API에서 대조한다.
6. 성공·실패 모두 machine receipt, service log, DB/state dump와 cleanup 결과를 남긴다.

종료 조건:

- `npm run test:e2e:collaboration` 정상 경로 PASS, `skip 0`
- Reviewer 이후 follow-up Issue는 `in_review`이며 pre-review statusVersion과 같고, 부모 Issue status/version도 불변
- handoff는 `accepted`·completedAt NULL, meeting은 `open`·decision/decidedAt NULL
- shadow decision은 PASS outcome, source reviewer run, verification ID, `authoritativeMutation=false`를 가짐
- container, volume, network, 임시 workspace 잔존 0
- timeout 시 마지막 상태·service log·fixture ID가 receipt에 기록됨

### P0c — 전달 무결성·provenance·최소 관측

작업:

1. `OBS-000` 최소 outbox schema/emitter, correlation event, state-transition counter와 Worker/Runner health snapshot을 먼저 구현한다.
2. C0-1~C0-5와 C0-10의 scope, effective-once receipt, recipient FK, principal/authorization, artifact manifest, namespace를 구현한다.
3. `STORAGE-001`에서 Runner bounded evidence publisher, content-addressed evidence volume/store, API read authorization, byte quota와 retention을 구현한다.
4. C0-6의 evidence/CAS invariant 최소 집합을 적용하고 모든 source transition이 outbox를 같은 transaction에 기록하게 한다.

종료 조건:

- cross-project context 오염, receipt 기아, 중복 효과, 영구 유실, 수신자 불일치 각각 0
- provenance manifest coverage 100%, 보존 대상 immutable blob retrieval 100%
- 전달 가능하거나 비terminal인 `trustState=legacy_untrusted` handoff 0; historical untrusted row는 명시 표식·read-only
- stale·parallel artifact 오인 PASS 0
- crash injection과 migration preflight를 포함한 `npm run test:integration:collaboration` PASS, `skip 0`
- 모든 collaboration source transition의 outbox row coverage 100%와 `npm run test:telemetry:contract` PASS

### P1 — Contract·상태기계·회의 semantics

작업:

1. Collaboration Contract v1과 응답 schema/digest를 구현한다.
2. evidence-linked authority state machine, Owner decision API, CAS, override audit를 완성한다.
3. C0-7의 kind와 routing guardrail을 일반화하고 C0-8 고정 confidence를 제거한다.
4. 회의를 근거 있는 충돌에만 열고 claim 단위 synthesis를 저장한다.
5. P0b 경로를 Owner decision까지 확장하고 반려→수정→재검토, decline/expiry, pause/reassign, stale CAS, cycle/fan-out의 negative E2E를 함께 추가한다.

종료 조건:

- 무근거 completed/incorporated/verified, stale/skip/duplicate transition 0
- 모든 open collaboration에 `currentActionOwnerType/id`, deadline, next action 존재
- cycle과 follow-up amplification 상한 위반 0
- `npm run test:integration:collaboration`과 `npm run test:e2e:collaboration` PASS

### P2 — projection·협업 관제 UI

작업:

1. versioned projection, rebuild, outbox backlog/oldest-age freshness, source parity verifier를 구현한다.
2. 결정 Inbox, Evidence Thread, claim matrix, Agent workload와 mode kill switch를 구현한다.
3. 승인·반려·추가 근거·중단 action을 meeting/contract/artifact digest에 결속한다.
4. 고정 버전 Playwright·브라우저·axe 의존성과 `test:ui:collaboration`을 저장소 계약에 추가한다.
5. Owner usability fixture runner와 `eval:usability:collaboration` receipt 수집기를 추가한다.
6. system health, freshness, partial failure, 접근성 상태를 UI에 통합한다.

종료 조건:

- projection rebuild 전후 원본 checksum·invariant drift 0
- `npm run test:projection:rebuild`과 `npm run test:ui:collaboration` PASS
- 두 projector 동시 실행, transaction commit 역전, version N 실패 뒤 N+1 대기, apply 후 crash 재처리 fixture에서 순서·중복 효과 오류 0
- 자동 fixture의 critical queue recall 100%, actionable precision 90% 이상
- Owner usability 30 trial에서 189/210 이상, critical fact 누락 0
- 탐색 median 10초, 상황 이해 30초, action 완료 90초 이하
- 정상·지연·`401/403/409/429/500/timeout/stale`·응답 유실 fixture PASS
- keyboard/Tab/axe/live-region/reduced-motion와 1440/768/390 viewport PASS
- `npm run eval:usability:collaboration` session receipt 완전성 PASS

### P3 — stress·soak·fault recovery

작업:

1. 전용 25분 timeout PR job에서 versioned config의 15분 accelerated state-machine stress를 실행한다.
2. 별도 nightly workflow에서 2시간 collaboration soak를 실행한다.
3. 승격 전 지속 단일 노드에서 checkpoint/resume 가능한 7일 soak를 실행한다.
4. Worker kill/restart, Runner outage/recovery, DB interruption, lease/deadline/expiry 경계, browser reload/session expiry, 동시 transition과 retry storm을 주입한다.

종료 조건:

- orphan lease, duplicate effect, permanent loss, projection drift 0
- soak 전후 source/projection checksum 일치
- memory, DB, log 증가량이 사전 정의한 선형 storage budget 이내
- 세 versioned config로 실행한 stress/nightly/promotion machine receipt 보존

### P4 — offline calibration과 blind holdout

작업:

1. calibration corpus로 variance/MDE를 구해 유형별 표본 수를 확정한다.
2. topology 비교와 B/C topology 안의 protocol factor를 반복 실행해 measurement receipt를 먼저 확정한다. 이미 versioned된 rubric/evaluator digest와 그 finalized measurement digest를 **threshold artifact만** 단방향으로 참조해 동결한다.
3. 별도 blind holdout에서 품질·시간·실제 비용·안전 gate를 한 번 판정한다.
4. 이 단계까지 모든 자동 결론은 shadow 결과만 기록한다.

종료 조건:

- calibration measurement receipt→threshold artifact 단방향 digest chain 동결 뒤 `npm run eval:collaboration:holdout -- --config=test/fixtures/collaboration/benchmark-holdout.json` PASS
- 서로 다른 목표 작업 유형 최소 2개에서 각각 하나 이상의 topology/protocol 조합이 동결된 Collaboration Lift를 통과하고, seeded-defect review의 B/C cell은 Reviewer recall/FPR도 통과
- actual cost coverage 100%와 비용·cycle guardrail 통과
- 모든 B/C trial의 plan ID/revision/digest와 reviewer edge kind를 정렬한 machine ledger coverage 100%, kind/parity mismatch와 challenge trial 0
- evaluator agreement 기준 통과, safety·provenance 위반 0
- 기준 미달 조합은 routing allowlist에서 제외하고, receipt는 PASS인 B/C contract-v1 tuple의 byte-sorted exact 집합과 canonical digest를 기록

### P5 — 내부 shadow pilot

holdout을 통과한 routing을 실제 내부 Issue에 사용하되 사용자 결정을 대체하지 않는다.

종료 조건:

- **최소 50개 parent Issue와 4주를 모두** 충족
- `deadline + 7일` 평가 cutoff를 지난 eligible handoff가 최소 30개이고 declined/expired/cancelled/system failure/no-response를 포함한 전체 cohort에서 Useful Handoff Rate 60% 이상
- `incorporatedAt + 7일` 관찰을 마친 handoff가 최소 30개이고 전체 cohort 중 handoff-defect reason으로 귀속된 reopen/override 기준 Handoff-caused Rework 15% 이하, `unknown` attribution 0
- defect와 clean-control slot을 모두 가진 seeded-defect shadow review가 최소 30 trial이고 동결된 recall/FPR 기준 유지
- 규칙 기반으로 독립 집계한 critical decision opportunity가 최소 10개이고 누락 0
- Evidence Traceability 100%
- 24시간 이상 stale collaboration 5% 미만, telemetry coverage 100%
- handoff SLA, evidence missing/stale, CAS conflict, Agent/Runner unavailable, scope/budget approval, projection stale의 6개 routine exception class를 각 3회 통제 주입하고 Web/control API에서 UI 진단·개입 성공 18/18

분모가 0이거나 최소 표본에 못 미치면 0% PASS로 해석하지 않고 gate를 `insufficient_data`로 유지한다.

`npm run report:collaboration:shadow -- --config=ops/collaboration/shadow-policy-v1.json`의 machine receipt가 위 모든 분모·기간·KPI를 PASS해야 한다. receipt는 policy/approval만이 아니라 OPS-001B2의 exact activation transition ID와 mode-head to-version을 pin하고, `activatedAt`을 그 transition의 DB createdAt으로 재계산한다.

### P6 — 제한적 자동 협업

holdout과 shadow pilot을 통과하고 Owner가 명시적으로 승인한 exact `(workType,topology=B,protocol=contract_v1)` tuple allowlist의 low-risk 내부 `independent_review`만 v1 `limited_auto`로 route·close한다. 이 tuple의 P4 source plan reviewer edge도 independent_review여야 하며 challenge 성적으로 권한을 대체할 수 없다. B는 immutable plan과 실제 graph 모두 primary+독립 Reviewer 2명, handoff 1건이어야 한다. admission transaction은 당시 current graph의 participant/edge/handoff revision을 canonical immutable snapshot으로 보존하고 attempt가 그 digest를 참조한다. 이후 graph 변경을 과거 증거로 소급 사용하지 않는다. C는 3명·2 handoff라 maxHandoffs=1인 v1 자동화에서 제외하고 shadow/offline에 남기며, consult/apply-reuse/delegated-implementation의 unscored plan도 자동화하지 않는다. policy의 tuple allowlist는 holdout PASS allowlist 중 B tuple의 부분집합이고 `allowedWorkTypes`는 그 distinct projection이어야 한다. conflict, 객관 verifier 부재, scope·budget 변경은 계속 사용자에게 보낸다. 자동화 routing에 admit될 때 `automationAdmittedAt=createdAt=DB transaction time`, `decisionDeadline=automationAdmittedAt+policy.decisionDeadlineSeconds`, cutoff=`decisionDeadline+7일`로 server가 고정한다. caller timestamp는 받지 않으며 KPI에는 cutoff를 지난 **모든 eligible automation attempt**를 포함한다. outcome은 `sustained | reopened | overridden | failed | expired | cancelled | no_decision`으로 분류한다. v1 admission window는 `activatedAt <= automationAdmittedAt < activatedAt + 56일`의 half-open 구간이며 이후 report는 마지막 cutoff까지 기다린다.

종료 조건:

- 하나의 승인된 policy revision에서 서로 다른 관찰 완료 automation attempt **정확히 100개**와 activation 뒤 **최소 56일**을 모두 충족한다. 56일 policy hard cap 시점에 100개 미만이면 기간이나 sample cap을 늘리지 않고 `insufficient_data`로 종료한 뒤 새 policy revision으로 다시 시작한다.
- provenance·approval bypass 0, 전체 attempt 중 사용자 override/reopen 5% 이하
- 전체 attempt 중 failed/expired/no_decision 합계 5% 이하이고 unknown outcome 0
- holdout lift와 시간·실제 비용 guardrail 유지
- `npm run report:collaboration:automation -- --config=ops/collaboration/automation-policy-v1.json` PASS

### P7 — 지속 평가와 강등 정책

- 관련 코드, prompt, Skill, model 변경마다 고정 collaboration smoke를 실행한다.
- release 전 동결된 full paired corpus를 실행하고 분기마다 새 holdout을 교체한다.
- safety/provenance 단일 위반은 해당 mode를 즉시 `disable`한다.
- live 품질 기준은 code/query와 독립된 immutable artifact로 7일 window, `observation_cutoff_at` membership, 최소 30개, 두 outcome rate 상한 0.05를 동결한다. policy, Owner approval, engine receipt가 같은 artifact digest를 pin해야 한다.
- 품질 저하는 active limited-auto transition DB 시각을 anchor로 한 고정 7일 half-open window를 ordinal 순서대로 빠짐없이 한 번씩 평가한다. failed/expired/cancelled/no_decision/reopened/overridden을 모두 포함한 30개 이상의 관찰 완료 automation attempt를 각각 가진 인접한 2개 window에서 같은 criterion이 연속 미달일 때 `shadow`로 강등한다. insufficient/정상 window 건너뛰기나 경계 이동은 금지한다.
- telemetry가 불완전하면 정상으로 간주하지 않고 `shadow`로 fail-safe한다.
- 재활성화는 source system downgrade 뒤 완료된 결함 수정 verifier, 그 뒤 시작한 새 blind holdout, holdout 뒤 생성한 새 policy, policy 뒤 독립 review, review 뒤 Owner 승인을 순서와 digest로 요구한다. 모든 timestamp는 각 immutable receipt의 startedAt/finishedAt 또는 DB row createdAt/decidedAt에서 server가 복사해 exact equality를 검증하며 caller 시각을 받지 않는다. eligibility 발급 시점은 source downgrade로부터 최소 7일 뒤여야 하며 전 과정을 audit한다.
- live 품질 window는 위 outcome rate 두 개만 계산하며 같은 criterion이 연속 두 window에서 미달해야 강등한다. lift·CI·실제 비용·cycle은 release 전에는 P6 guardrail receipt에서, 재활성화 전에는 결함 수정 뒤 새 blind holdout의 full paired corpus에서 동일 기준으로 별도 재검증하고 실패하면 승격 또는 재활성화를 차단한다.
- 재활성화 source가 disable 또는 force_solo이면 새 policy/approval을 참조하는 Owner `<source>→shadow` 준비 transition을 먼저 수행한다. 모든 limited_auto 전이는 current shadow에서만 허용하고 non-shadow→limited_auto direct edge는 409다. deployment ceiling이 shadow이면 source downgrade 뒤 발급된 exact deployment ID/manifest/revision/apply/rollback/status Owner 승인으로 ceiling만 올리고 mode transition을 수행하지 않은 PASS deployment-preparation receipt를 만든다. current mode=shadow, ceiling=limited_auto가 된 뒤 scheduler가 DB transaction time으로 source downgrade·7일 cooldown·ordered fresh evidence·조건부 deployment receipt를 검증해 즉시 유효하고 24시간 이내 만료되는 one-shot eligibility를 발급한다. source transition 단위 DB advisory lock과 insert trigger로 policy가 달라도 동시에 valid/unconsumed한 eligibility는 최대 한 건이다. policy expiry가 발급 시각보다 뒤가 아니면 발급하지 않는다. 같은 source+policy는 한 번만 발급하고, 만료 뒤에는 새 holdout/review/승인과 새 policy revision부터 다시 시작한다. UI는 Owner 전용 authoritative current-mode read에서 valid eligibility ID/SHA/expiry 또는 blocker를 받아 transition 직전에 재조회하며 임의 값을 입력받지 않는다. 마지막 `shadow→limited_auto`는 Owner가 그 ID/digest를 원자 소비하고 request evidenceDigest도 eligibility digest와 같아야 한다. 같은 idempotency key/body replay만 최초 성공을 반환하고, 같은 key+다른 body는 idempotency conflict, 다른 key의 재사용은 consumed 409이며 과거 승인이나 임의 evidence digest를 재사용할 수 없다.
- Owner는 언제든 mode별 `force_solo | shadow | disable | limited_auto` transition을 적용할 수 있으며 kill switch는 `disable` 또는 `force_solo`다.
- `npm run test:collaboration:degradation-policy -- --config=test/fixtures/collaboration/degradation-policy-v1.json`이 모든 transition과 fail-safe fixture를 PASS해야 한다.

## 13. 실행 가능한 검증 계약

아래 명령은 **현재 저장소에 존재하지 않으며**, 해당 단계에서 먼저 구현해야 할 deliverable이다. 명령 이름만 문서에 적은 것을 검증 완료로 간주하지 않는다.

| 계획 명령 | 소유 단계 | 판정 범위 | 실행 주기 |
|---|---|---|---|
| `npm run test:e2e:quickstart` | P0a | host/Compose DSN, mount, revision, writer/budget 차단 | PR |
| `npm run test:integration:collaboration` | P0c | scope, receipt recovery, provenance, FK, CAS, artifact invariant | PR |
| `npm run test:e2e:collaboration` | P0b~P1 | P0b shadow 경로와 P1 Owner decision 정상·negative 경로 | PR |
| `npm run test:projection:rebuild` | P2 | outbox claim/replay, backlog, checksum, parity, atomic rebuild | PR |
| `npm run test:telemetry:contract` | P0c~P2 | metric schema, health snapshot, redaction, exporter failure | PR |
| `npm run test:ui:collaboration` | P2 | action/fault/accessibility/responsive browser E2E | PR |
| `npm run eval:usability:collaboration` | P2 | Owner 30-trial interactive protocol과 session receipt | P2 승격 전 |
| `npm run test:stress:collaboration -- --config=test/fixtures/collaboration/stress-pr.json` | P3 | 동시 전이, retry storm, crash recovery | 전용 PR job, 15분 |
| `npm run test:soak:collaboration -- --config=test/fixtures/collaboration/soak-nightly.json` | P3 | 장시간 fault·resource·drift 검사 | nightly, 2시간 |
| `npm run test:soak:collaboration -- --config=test/fixtures/collaboration/soak-promotion.json` | P3 | 지속 host와 승격 fault plan | 승격 전, 7일 |
| `npm run eval:collaboration:calibrate -- --config=test/fixtures/collaboration/benchmark-calibration.json` | P4 | variance/MDE measurement receipt 확정 후 그 digest와 기존 rubric/evaluator digest를 threshold artifact가 단방향 참조 | corpus 변경 시 |
| `npm run eval:collaboration:holdout -- --config=test/fixtures/collaboration/benchmark-holdout.json` | P4 | blind lift, recall/FPR, 비용·시간·안전 gate | P4 승격 전 |
| `npm run report:collaboration:shadow -- --config=ops/collaboration/shadow-policy-v1.json` | P5 | 기간·cohort·KPI·exception drill·telemetry gate | 주간, P5 승격 전 |
| `npm run report:collaboration:automation -- --config=ops/collaboration/automation-policy-v1.json` | P6 | admission cohort·outcome·override/reopen·비용 gate | 주간, P6 승격 전 |
| `npm run test:collaboration:degradation-policy -- --config=test/fixtures/collaboration/degradation-policy-v1.json` | P7 | disable/shadow/cooldown/re-enable hysteresis | PR, release 전 |

모든 harness는 다음 계약을 지킨다.

- migration·role/default-privilege를 다루는 suite는 고유 PostgreSQL container와 volume을 필수로 사용한다. 이미 provision된 role만 쓰는 좁은 suite도 최소 고유 database를 사용하며 schema-only 격리는 허용하지 않는다.
- suite별 고유 Compose project, network, host port, agents/projects/stage/candidate root를 사용한다.
- 호출자의 `.env`, live DB, live Worker를 사용하지 않고 test-owned API·Worker·Runner·Runtime fixture만 기동한다.
- mutation과 test-case retry는 0회다. readiness와 GET 기반 비동기 상태 관찰은 deadline 안의 bounded polling을 허용하고 매 응답의 state/version/outbox backlog를 receipt에 남긴다. terminal predicate가 deadline까지 충족되지 않으면 한 번 실패한다.
- 분류된 infra retry는 원 실패를 숨기지 않고 별도 결과로 남긴다. Playwright의 DOM auto-wait도 scenario deadline 안에서만 허용한다.
- run마다 `output/collaboration/<run-id>/receipt.json`에 git revision, lockfile/image/runtime/verifier digest, 시작·종료 시각, assertion/test/skip 수, 결과, cleanup 상태를 기록한다.
- 실패 시 service log와 DB state dump를 같은 run directory에 보존하고, UI suite는 browser screenshot/trace와 accessibility 결과도 보존한다.
- 종료 후 container, volume, network, lease, 임시 workspace 잔존이 0인지 assertion한다.
- integration과 E2E의 `skip`은 0이어야 한다.

stress/soak config는 duration, seed, fault plan, injection schedule, metric/resource budget, checkpoint interval을 versioning한다. nightly는 별도 150분 timeout workflow, PR stress는 별도 25분 timeout job, 7일 soak는 지속 host에서 실행한다. soak runner는 중간 heartbeat/receipt를 남기고 동일 config·code/image/schema digest에서만 resume하며 downtime도 실패·가용성 계산에 포함한다.

P4~P7 verifier는 config와 함께 corpus/query/rubric/evaluator/policy digest, observation cutoff, cohort membership digest와 outcome별 count, numerator/denominator, CI, actual-cost coverage, telemetry coverage를 receipt에 저장한다.

- P4: `benchmark-receipt.json`에 cell별 planned/paired/missing trial 수·점수·lift·recall/FPR·actual-cost eligible/covered, frozen threshold와 gate result, 작업 유형별 이중평가 대상/실제 표본 수·선택 digest·nullable kappa 상태, holdout blind 상태, PASS인 B/C contract-v1 tuple의 exact routing allowlist와 canonical digest를 기록한다.
- P5: `shadow-pilot-receipt.json`에 exact activated policy revision/digest·approval digest·activation transition ID/to-version/time·frozen query digest, 실제 종료 시각 이내의 half-open 4주 window, parent Issue/eligible/incorporated 분모, useful/rework attribution, seeded-defect TP/FN/FP/TN와 G4 A/solo cell digest·raw TP/FN에 결속된 recall lift, critical opportunity/miss, traceability, 24시간 stale와 actual-cost/telemetry의 eligible/covered, 6개 class별 3회 exception drill 결과를 기록한다.
- P6: `automation-pilot-receipt.json`에 exact policy/approval/frozen-query digest와 100개 attempt의 query equality, policy의 topology-B-only exact tuple `allowedRoutingCells`, attempt/event의 routing plan ID/revision/digest와 actual 2-Agent/1-handoff parity, 100/56 cap과 cap 이후 admission 수, admission부터 cutoff까지 모든 outcome, override/reopen/failure 분자·분모, provenance/approval/telemetry eligible/covered, tuple별 holdout lift·CI·actual-cost eligible/covered·비용·cycle guardrail을 기록한다.
- P7: `degradation-policy-receipt.json`에 injected safety/ceiling/quality/telemetry 조건, mode transition, 각각 30개 이상인 연속 두 quality window와 두 outcome criterion, window별 provenance/approval/actual-cost/telemetry eligible/covered, source downgrade로부터 DB now로 재계산한 cooldown, fix→새 holdout→새 policy→review→Owner 승인 timestamp/digest chain, one-shot eligibility/consumption, current deployment revision/status와 reactivation 직전 ceiling에 따라 필수 또는 금지되는 deployment approval·preparation digest를 기록한다.

receipt 경로는 `output/collaboration/<run-id>/`이며 exit code 0=PASS, 1=FAIL, 2=`insufficient_data | insufficient_attribution`으로 고정한다. exit code 2는 실패를 성공으로 바꾸지 않고 승격을 보류한다. UI나 수기 spreadsheet에서 gate를 임의 PASS로 덮어쓸 수 없다.

UI gate를 만들 때 Playwright, browser binary, axe를 고정 버전 dev dependency와 CI cache 계약으로 추가한다. 현재 `package.json`에는 collaboration E2E 명령과 Playwright/axe gate가 없고, 기존 readiness는 Runner를 포함한 전체 collaboration을 실행하지 않는다.

코드 변경마다 저장소 공통 gate인 `npm run typecheck`, `npm test`, `npm run build`, `docker compose config --quiet`도 실행한다. DB/API/Worker 변경은 test-owned PostgreSQL과 API를 기동한 `npm run test:integration`까지 `skip 0`으로 통과해야 한다.

## 14. 구현 Issue 권장 순서

| 순서 | Issue | 핵심 산출물 | 계획된 필수 verifier |
|---:|---|---|---|
| 1 | `TEST-001A` test-owned harness bootstrap | disposable DB/API/Worker stack, receipt schema와 cleanup | harness self-test, `test:integration` |
| 2 | `SYS-001` 안전 quickstart 기반 | Compose DSN/mount/revision 정합, writer·budget 봉쇄, auto-done shadow flag | common gates, `test:e2e:quickstart` |
| 3 | `TEST-001B..D` 협업 fixture/E2E | deterministic Runtime/candidate와 shadow round-trip | `test:e2e:collaboration` |
| 4 | `OBS-000` 최소 outbox·health | transactional outbox emitter, Worker/Runner snapshot, baseline counter | `test:telemetry:contract`, `test:integration:collaboration` |
| 5 | `COL-001` Prompt scope·effective-once receipt | scoped selection, run reservation, idempotency, crash recovery | `test:integration:collaboration`, `test:e2e:collaboration` |
| 6 | `STORAGE-001` Evidence store | Runner publisher, content-addressed volume/store, quota/retention/read auth | `test:integration:collaboration` |
| 7 | `COL-002` Principal·provenance | source run/contract/human principal, legacy quarantine, trusted activation | `test:integration:collaboration` |
| 8 | `COL-003` Artifact namespace | correlation/handoff/revision/phase/Issue unique path와 digest pin | `test:integration:collaboration` |
| 9 | `COL-005` Collaboration Contract v1 | request/response schema, digest, compatibility | `test:integration:collaboration` |
| 10 | `COL-004` State machine·CAS·audit | evidence-linked transition와 override event | `test:integration:collaboration`, `test:e2e:collaboration` |
| 11 | `COL-006` Routing guardrail | kind, priority, deadline, capacity, depth/fan-out | `test:e2e:collaboration` |
| 12 | `COL-007` Meeting synthesis | conflict trigger, claim matrix, 종료값 | `test:e2e:collaboration` |
| 13 | `OBS-001` Projection·rebuild | outbox projector, rebuild, parity, freshness | `test:projection:rebuild` |
| 14 | `OBS-002` Metric·alert | health policy, metric contract, persistent alert lifecycle | `test:telemetry:contract` |
| 15 | `UX-001` 결정 Inbox·kill switch | action queue, impact preview, mode control | `test:ui:collaboration` |
| 16 | `UX-002` Evidence Thread | request→evidence→response→decision fork | `test:ui:collaboration` |
| 17 | `UX-003` Claim matrix·workload | 충돌·병목·freshness·접근성 화면 | `test:ui:collaboration`, `eval:usability:collaboration` |
| 18 | `EVAL-001` Stress·soak | crash/fault/retry fixture와 resource budget | versioned stress/soak commands |
| 19 | `EVAL-002` Topology·protocol benchmark | 독립 corpus 승인, calibration, frozen threshold, blind holdout receipt | `eval:collaboration:calibrate`, `eval:collaboration:holdout` |
| 20 | `OPS-000/001` Frozen report·Shadow pilot | 고정 report engine, eligible cohort, KPI window, exception drill | `report:collaboration:shadow` |
| 21 | `OPS-002` 제한 자동화 pilot | admission cohort, outcome/cost/override gate | `report:collaboration:automation` |
| 22 | `OPS-003` 강등·재활성화 | pilot 전 fail-safe engine, hysteresis, cooldown, Owner 승인 audit | `test:collaboration:degradation-policy` |

## 15. 지금 하지 않을 것

- Agent 종류부터 늘리지 않는다.
- 모든 작업에 회의를 강제하지 않는다.
- handoff·회의 수를 성공 지표로 사용하지 않는다.
- Agent 자기평가만으로 협업 품질을 판단하지 않는다.
- benchmark 전에 자동 완료 범위를 확대하지 않는다.
- 화려한 조직도나 애니메이션을 Evidence Thread보다 먼저 만들지 않는다.
- 고객·영업·결제·외부 action 기능을 이번 승격 범위에 넣지 않는다.

## 16. 최종 운영 승인 조건

다음을 모두 만족하면 “에이전트 협업 중심의 운영 가능한 1인 회사 v1”로 판정한다.

1. Web과 control-plane API가 접근 가능한 상태에서 사용자는 터미널·Docker CLI·SQL 없이 routine 협업 상태·병목을 이해하고 개입한다.
2. 모든 진행 중 협업에 책임자, 현재 단계, 대기 시간, next action이 있다.
3. 모든 active·post-cutover trusted handoff의 source run·계약·artifact·verifier·decision을 끝까지 추적할 수 있고, 과거 불완전 row는 `trustState=legacy_untrusted`로 분리된다.
4. 잘못된 Project 전달, 중복 downstream effect, 영구 유실, stale artifact PASS, 승인 우회가 0건이다.
5. 사용자의 승인·반려·추가 근거·중단이 CAS와 audit를 통해 안전하게 적용된다.
6. paired benchmark에서 대상 작업 유형의 협업 품질 상승과 비용 guardrail을 통과한다.
7. shadow pilot에서 useful handoff, rework, traceability, UX 기준을 통과한다.
8. 실패한 collaboration mode는 안전 위반 즉시 disable, 충분한 표본의 품질 저하 시 shadow라는 hysteresis를 따르고, 재활성화에는 cooldown·재검증·Owner 승인이 필요하다.
9. 현재 code/prompt/Skill/model/schema/image digest에 대한 P0a~P6 machine receipt와 P7 degradation-policy receipt가 모두 PASS이고 독립 review가 완료되어 있다.

핵심 원칙은 **협업을 많이 시키는 시스템이 아니라, 협업의 한계효용을 측정하고 이득이 검증된 경우에만 더 많은 Agent를 호출하는 시스템**이다.
