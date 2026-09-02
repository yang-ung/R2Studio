# Prime Continuity Adoption Contract

## 목적

Prime Agent의 장기 실행·학습·협업 기구 중 R2Studio의 증거, 승인, tenant 경계를 약화하지 않는 부분만 이식한다. 모델 생성 shell/Python을 지속 실행하거나 모델이 자신의 실행 권한을 직접 확대하는 기능은 범위 밖이다.

## 범위와 결정

| 항목 | 채택 결정 | Prime 대응 기구 | R2Studio 적응 |
|---|---|---|---|
| Continual Harness | 채택 | local/global prompt·memory·skill·subagent 상태, `/refine`, rollback | Issue verifier 근거에 결속한 `learning proposal`만 생성하고 human approval 뒤에만 활성 revision을 만든다. |
| A2A messaging | 채택 | daemon-routed message, delivered/queued receipt | Issue 기반 inbox/outbox와 delivery receipt를 추가한다. 메시지는 Issue 상태·승인·검토 근거를 바꾸지 못한다. |
| Long-running observability | 채택 | goal, heartbeat, schedule, daemon recovery | Goal/run timeline과 next wake·budget·checkpoint를 API/UI에 표시한다. DB lease가 유일한 실행 권위다. |
| Persistent REPL | 미채택 | worker OS 권한 Python kernel | P0-4c, egress broker, per-run isolation 전에는 도입하지 않는다. |
| Autonomous self-apply | 미채택 | refiner가 harness state에 CRUD 적용 | 모든 role/prompt/skill/subagent 변경은 append-only proposal과 human approval을 거친다. |

## 수락 기준과 verifier

### A. 근거 결속형 학습 제안

목표: 검증된 실행에서만 재사용 가능한 정책·기억·Skill·협업 역할 후보를 만들고, 활성 상태를 인간 승인과 rollback 가능한 revision으로 제한한다.

1. proposal은 source Issue, heartbeat run, execution-contract revision/digest, Builder verification run을 모두 참조하며, PASS evidence가 없으면 생성·승인이 거부된다.
2. Runtime은 proposal의 `approved` 또는 `active` 상태를 쓰지 못한다. owner만 approve/reject/rollback할 수 있다.
3. proposal의 target은 `memory`, `prompt_profile`, `skill`, `subagent_spec`으로 제한하고 target별 scope는 `issue | project | company`로 검증한다.
4. approval·rollback은 actor principal, target id/revision, 직전 활성 revision의 복원 정보를 audit event와 proposal에 남긴다. target은 disable/retire 또는 직전 활성 revision 복원으로 rollback한다.
5. prompt/Skill/subagent spec은 승인 전 Runtime prompt에 포함되지 않는다.

Verifier: migration/tenant-reference integration, proposal API RBAC matrix, PASS-evidence negative test, rollback revision test, `npm run typecheck`, `npm test`, `npm run build`, `docker compose config --quiet`, PostgreSQL/API `npm run test:integration`.

### B. Agent Inbox

목표: 협업 요청의 수신·처리·만료를 추적하면서 기존 대표 검토 프로토콜과 Issue 상태 전이를 보존한다.

1. 수신자는 같은 회사의 다른 active Agent여야 하고, message는 source Issue와 sender·recipient identity를 가진다.
2. 상태는 `queued → delivered → acknowledged → acted | expired | cancelled`만 허용하며 전이는 CAS로 수행한다.
3. handoff 생성 시에는 항상 `queued` receipt를 기록한다. Worker가 수신 Agent의 유효한 Issue claim에 메시지를 prompt로 포함한 뒤에만 `delivered`로 바꾸며, 재전달하지 않는다.
4. `review` 메시지는 독립 Reviewer Issue 또는 기존 handoff에만 연결되며, 메시지 자체는 완료 근거가 될 수 없다.
5. company 경계 밖 inbox 조회·acknowledge는 `404`, 권한 없는 mutation은 `403`이다.

Verifier: tenant/role integration matrix, CAS duplicate-delivery unit test, Worker claim test, Issue review evidence regression, mandatory command gates.

### C. Goal/run 관찰성

목표: 운영자가 Goal의 실행 상태, 다음 실행 이유, 근거, 예산·lease 상태를 하나의 읽기 모델에서 확인한다.

1. Goal timeline은 연결 Issue, 최신 checkpoint, latest run, next eligible wake, contract budget 사용량, reviewer 상태를 반환한다.
2. 계산은 읽기 전용이며 Issue/Goal 상태를 변경하지 않는다.
3. 실행 중/만료/superseded run은 구분되어 표시된다.
4. API는 company/RBAC 정책과 tenant RLS를 따른다.

Verifier: dashboard API snapshot test, empty/blocked/in-progress/review scenarios, Web type/build tests, mandatory command gates.

## 비목표와 안전 경계

- 모델 생성 코드의 host 실행, persistent kernel, model-managed credential, source apply, external action 실행
- message를 통한 permission/contract/budget 변경
- 모델 자기보고를 학습·검토·완료의 권위 근거로 사용하는 것
- existing Wiki memory의 자동 승격 정책을 이 proposal 시스템으로 소급 변경하는 것

## 구현 순서

1. learning proposal을 Runtime 후보 → Worker PASS-evidence 결속 → owner decision → 실제 revision 적용/rollback으로 구현한다.
2. inbox를 기존 handoff와 호환되는 별도 receipt layer로 구현한다.
3. Web은 결정 가능한 상태와 근거만 표시하며, 실행 상태는 Worker lease를 재사용한다.
4. 기능별 negative test와 full gate를 통과한 뒤 `in_review`로 인계한다.
