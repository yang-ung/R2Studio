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
| Delivery mode | `candidate_required`(sealed 후보 변경본 필수) 또는 `evidence_only`(변경 증거 비필수) |
| Risk class | low / medium / high |
| Budget | 최대 반복, wall time, 비용, 실패 횟수 |
| Stop conditions | 성공·정체·예산·위험·외부 blocker |
| Rollback | 상태 변경을 되돌리는 방법 |
| Escalation owner | 사람 또는 Reviewer |

현재 새 Issue는 위 실행 정보를 구조화한 `executionContract`를 API에 함께 제출해야 한다. 계약은 `scope(includePaths, excludePaths, summary)`, `allowedTools`, `deliveryMode(candidate_required | evidence_only)`, `riskClass`, `budget(maxIterations, maxRuntimeSeconds, maxCostCents, maxFailures, maxExternalActions)`, 네 개의 필수 stop flag, rollback strategy/instructions, escalation owner로 구성된다. `candidate_required`는 sealed candidate receipt와 candidate verifier 결과가 없으면 검토에 올릴 수 없는 코드 변경 업무용이고, `evidence_only`는 조사·분석·검증 업무용이다. API 저장은 SHA-256 digest를 가진 새 v2 revision snapshot을 추가한다. v1 `delivery_mode = NULL` snapshot은 기존 SHA-256 결속을 보존하려 field 없는 canonical form으로 검증하고 실행 동작에서는 `evidence_only`로 처리하지만, API/UI에서는 `deliveryMode: null`, `formatVersion: 1`로 후보 요구 미기록을 구분한다. 기존 Issue처럼 revision이 없거나 snapshot 무결성이 맞지 않으면 checkout은 fail-closed로 `blocked`된다. API mutation은 Bearer principal의 company/role을 검사하고, API/Worker runtime DB role의 tenant RLS·restricted DML, tenant-qualified composite FK와 derived-table tenant-reference trigger가 별도 company row/reference 경계를 적용한다. `020` 이후 migration 이름·SHA-256은 DB에 함께 기록되고 artifact와 다르면 migrator와 readiness가 fail-closed한다. user-to-DB identity, 다중 회사 Worker와 `FORCE RLS` controlled maintenance path는 아직 없다.

계약 변경은 실행 중이 아닌 `todo`·`blocked`·`failed` Issue에서 `status_version` CAS를 통과할 때만 새 revision으로 만든다. 기존 snapshot은 덮어쓰지 않는다. 새 revision으로 checkout된 Runtime은 과거 checkpoint의 `iteration_budget_exhausted`·실패 분류를 현재 계약의 제한으로 재사용하지 않고, 현재 scope·허용 도구·예산으로 workspace를 다시 관찰한다. 모든 criterion이 `workspace.file.v1`인 artifact 전용 Issue는 현재 workspace의 등록 artifact만 읽고 작성·보완하며, 상위 경로 탐색·다른 workspace 선행 산출물·후속 릴리스나 별도 QA 조건을 blocker로 만들지 않는다. Worker가 실제 등록 verifier를 실행해 판정한다. scope 경로는 workspace 기준 안전한 상대 경로로 입력 검증하지만, 현재 include/exclude는 prompt와 checkpoint에 전달하는 정책일 뿐 filesystem 또는 네트워크의 OS 수준 경계가 아니다.

기존 PostgreSQL volume의 role/reference 전환은 자율 remediation loop가 아니다. `db:bootstrap-roles`, `016_runtime_roles_rls.sql`~`020_migration_checksum_manifest.sql`, `021_bootstrap_access_binding.sql`, API·Worker·bootstrap startup assertion은 불명 membership/direct ACL/default ACL, allowlist 밖 public `SECURITY DEFINER`, cross-tenant reference, artifact checksum과 bootstrap binding 부재를 fail-closed로 중단한다. `021`은 bootstrap LOGIN이 singleton과 정확히 같은 tenant·identity·role·label에만 token을 만들도록 제한하며, binding 변경·replacement-first token rotate/긴급 revoke와 one-shot LOGIN 폐기는 superuser maintenance action이다. disable은 usable token handoff와 종료 session을 확인하고 `NOLOGIN`으로 전환하며 enable은 새 password가 있어야 한다. existing custom tenant binding은 추정하지 않는다. P0-4c OpenAI writer는 승인 manifest와 read-only credential file이 있고 Runner health가 `candidate_writer`를 광고할 때만 candidate_required를 실행하며, 둘 중 하나가 없으면 기존처럼 `blocked`로 이관한다.

Builder checkout은 Runtime 전에 계약 누락·무결성 실패, `candidate_required` 계약의 trusted candidate receipt provider 부재, Agent 허용 도구와의 불일치, 고위험 등급, `web` 도구와 0 외부 action 예산의 조합, `maxExternalActions > 0`, 현재 계약 revision의 반복·실패·예약 비용 상한, Agent 월 예산, Codex 또는 등록 verifier가 필요할 때 runner URL/token과 인증된 health의 `ready`/`codex`·`verification_batch` capability를 검사한다. provider 부재는 `candidate_receipt_provider_unavailable`으로 Runtime·heartbeat run·비용 예약 없이 `blocked` checkpoint/activity를 남긴다. 고위험·web·외부 action 계약은 Reviewer verifier도 시작하지 않는다. 실제 승인 record와 외부 action accounting이 없으므로 그러한 계약은 자동 실행할 수 없다.

command criterion은 sanitized runner generation 또는 P0-4b.1 full sealed candidate target에서만 실행할 수 있다. `verificationTarget`은 current stage, stage pin, candidate full pin의 strict union이며 current stage만 batch 전후 raw source/current pointer freshness를 확인한다. candidate는 sealed manifest/binding/parent/scope/change/fingerprint를 재검사해 `candidates/<executionId>/workspace` 하나만 `/input:ro`로 mount하며 stage target으로 fallback하거나 두 volume을 함께 mount하지 않는다. Docker job은 `network=none`, read-only root filesystem, capability 없음, private tmpfs와 resource limit을 가지고 inspect invariant가 맞을 때만 시작한다. runner는 batch 시작에 mutable job image tag를 local image ID 하나로 고정해 baseline과 모든 command criterion에 사용한다. startup orphan recovery는 stage volume·candidate volume·stable deployment supervisor ID에서 파생한 v3 scope가 같은 job만 회수하며 v2 또는 scope-version 없는 legacy container는 자동 회수하지 않는다. Worker의 Builder loop는 생성자에 직접 주입된 trusted receipt provider가 full receipt를 준 경우에만 candidate evidence를 소비한다. Runtime/checkpoint/일반 API는 candidate pin을 줄 수 없고 Worker는 Issue·heartbeat·계약·workspace·normalized scope binding을 다시 확인한다. Reviewer는 Builder가 pin한 exact stage/candidate target과 local image ID만 재현한다. 안전한 재publish 절차는 [운영 가이드](OPERATIONS.md#command-verifier-runner)를 따른다.

P0-4a/4b.0 candidate primitive는 이 snapshot 흐름과 분리된 준비 단계다. 입력 generation을 새 candidate volume으로 복사해 hash·diff manifest와 Issue·heartbeat·실행 계약 digest binding을 `candidate.v2.json`으로 seal하고, exact pin은 manifest SHA-256까지 대조한다. P0-4b.1 candidate-only verifier는 runner 내부의 strict read-only target 해석을 제공한다. P0-4b.2는 trusted internal receipt consumer와 DB evidence binding만 제공한다. P0-4c OpenAI writer는 승인 manifest와 read-only credential file이 있을 때 candidate tree의 bounded read/list/write/delete 함수로 변경을 만들고, manager의 seal 전 diff 검사와 같은 receipt/evidence binding을 그대로 사용한다. `candidate_required`는 full receipt를 current Builder claim과 재검증한 경우에만 target kind·candidate full pin·local verifier image ID를 Builder/Reviewer evidence에 저장하고, provider 부재는 checkout에서 `candidate_receipt_provider_unavailable`, completion receipt 부재는 `candidate_receipt_missing`으로 fail-closed한다. 이 두 경로는 stage fallback을 허용하지 않는다. `evidence_only`와 v1 legacy snapshot만 receipt가 없을 때 current-stage 검증을 계속한다. foreign replay·tamper·partial provenance·target/image mismatch·timeout은 fail-closed한다. candidate의 변경 경로 후검사는 Runtime의 read/write syscall·network를 완전 격리하지 않으며, candidate diff/review bundle, source apply, Codex credential broker·egress proxy는 아직 없다. v1 candidate는 재해석하지 않는다.

command criterion이 하나라도 있는 `verification_batch`만 `r2studio.project.v1`의 `npm.typecheck.v1` baseline을 먼저 실행한다. typecheck는 candidate `tsconfig` 없이 생성 compiler config와 baked suite를, build는 candidate Vite config 없이 고정 entry와 suite를 사용한다. `workspace.file.v1`만 가진 artifact-only batch는 실행 가능한 R2Studio source tree를 전제하지 않으므로 control profile을 발급하지 않고, sealed generation의 canonical regular file·SHA-256·manifest만 근거로 사용한다. command batch의 Builder와 Reviewer는 profile 네 필드, exact target, local verifier image ID가 같고 각 receipt가 자기 generation/workspace fingerprint에 결속될 때만 gate를 통과한다. `low` + `evidence_only` 업무는 Reviewer PASS가 곧 자동 `done`이며 해당 협업 handoff도 완료한다. 그 밖의 위험도·delivery mode·외부 action·승인 요청은 사용자 결정 없이 완료하지 않는다. local Compose build의 trust level과 image ID는 `self_hosted_untrusted`이며 signed external evaluator가 아니다.

모호한 “개선한다”, “완벽하게 만든다”를 그대로 종료 조건으로 사용하지 않는다. 예: “API를 개선한다” 대신 “OpenAPI lint 0건, 계약 테스트 통과, 기존 endpoint 호환성 유지”로 쓴다.

## 3. 반복 단위

각 heartbeat는 하나의 **가설–행동–관찰**만 완결하는 것을 기본으로 한다.

대표 heartbeat는 구현자처럼 파일을 고치지 않는다. Goal·Issue·직원 협업 요청을 관찰하고, pending 협업 요청은 수신 직원의 독립 검토 Issue로 분해한다. 결정마다 원 Issue activity와 comment에 담당자·후속 Issue·근거를 기록한다. 검토 Issue는 등록 verifier가 있는 low-risk 계약만 사용한다. 외부 행동, 배포, 결제, 삭제, 권한/예산 확대, 목표 scope 변경은 대표가 실행하지 않고 사용자 승인으로 이관한다.

협업 회의의 표준 저위험 루프는 `제안 → 독립 검토 → 원 제안자의 반론 → 대표 결정`이다. 대표는 최초 handoff에서 회의 안건과 제안을 열고, 검토 결과가 독립 verifier를 통과하면 원 제안자에게 앞선 회의록 전체를 포함한 반론 Issue를 배정한다. 반론의 verifier PASS 전에는 `decided`를 기록하지 않는다. 중대 위험, 외부 action, 의견의 근거 부족은 반론 이후에도 `needs_approval`로 사용자에게 이관한다.

1. 직전 checkpoint와 현재 repository/DB 상태를 다시 읽는다.
2. 아직 충족되지 않은 가장 높은 우선순위 수락 조건을 선택한다.
3. 그 조건에 필요한 최소 변경 또는 조사만 수행한다.
4. 실제 verifier를 실행한다. 모델의 자기평가를 관찰값으로 쓰지 않는다.
5. 결과가 나빠졌으면 변경을 확대하지 말고 원인을 분류한다.
6. checkpoint를 저장한 뒤에만 다음 반복으로 넘어간다.

`web_game` 플레이 QA는 `gameplay-qa-scenario.json`에 고정된 입력을 host browser에서 실제 재생하고 `gameplay-qa-evidence.json`·`gameplay-qa-screenshot.png`를 남긴다. 보고서만 있거나 browser console 오류가 있으면 수락 조건을 통과하지 못한다.

`[게임 플레이 QA]`와 `[웹 UI 디자인 QA]`의 실제 browser·local server·console·DOM·screenshot 관찰은 Worker의 전용 host QA bridge가 수행한다. 담당 직원은 filesystem 계약 안에서 scenario와 report만 만든 뒤 완료 후보를 제출한다. 대표 회의는 browser evidence 재수집·독립 검토 요청을 일반 `filesystem` Issue로 분해하지 않고 해당 handoff를 취소해, browser 권한 부재를 같은 형태의 후속 Issue로 증식시키지 않는다.

웹 UI 변경은 UI Designer의 계약과 UI Finish-Gate Reviewer의 독립 검토를 분리한다. `web_app`·`web_game` Project는 일반 구현 Issue가 끝난 뒤 대표가 `web_ui_qa` gate Issue를 자동 배정한다. 1440px·768px·390px screenshot, viewport별 overflow·console·focus 관찰, `Before → After → Why` 형식의 `web-ui-qa-report.md`가 없는 UI 완료 주장은 PASS가 아니다. 수평 overflow, console 오류, 색상만으로 전달된 상태, 구현자의 자기 통과, 3점 미만의 품질 항목은 HOLD다.

외부 Skill은 실행 권한이 아니라 검증 가능한 작업 절차다. Worker는 직원에게 명시적으로 배정되고 승인된 Skill만 prompt에 넣으며, 큐레이션 Skill은 원 저장소·commit SHA·라이선스·목표·수락 기준·검증 계획을 함께 고정한다. Skill이 요구하는 도구는 Agent 정책과 Issue 계약의 허용 도구 교집합 밖에서 실행할 수 없다. 게임 Project는 `game_engine_profile`을 기술 전제로 전달한다. `auto`인 경우 첫 기획·기술 결정 Issue는 `docs/game-technical-plan.md`에 엔진 선택·대안·QA·rollback 조건을 남겨야 하며, 이 문서가 없는 구현 확장은 기술 결정을 추정하지 않는다.

Checkpoint는 다음을 포함한다.

```json
{
  "summary": "이번 반복에서 검증된 사실",
  "artifacts": ["reports/verification.md"],
  "verification": ["npm test: exit 0, 15 passed"],
  "blockers": [],
  "nextAction": "남은 수락 조건 하나를 계약 테스트로 검증한다"
}
```

summary에는 추측과 완료 주장을 섞지 않는다. checkpoint artifact는 workspace 안전 상대 경로 또는 credential·query·fragment 없는 HTTPS URL만 받지만, 파일 존재·canonical containment·content hash를 자동 검증하는 완료 근거는 아니다. HTTPS URL도 checkpoint 기록에는 허용되지만 자동 `in_review` evidence에는 사용할 수 없다. canonical containment·일반 파일 확인·SHA-256은 `workspace.file.v1`의 `verifierConfig.artifactPath`에만 적용된다. `verification`은 사람이 읽는 관찰 메모이며, criterion PASS의 권위 근거는 등록 verifier batch/result다.

`blockers`는 수락 조건 또는 다음 담당자 인계를 실제로 막는 조건만 기록한다. 향후 개선, 추가 실험 제안, 이번 범위 밖의 체감 검증은 보고서의 `제한 사항`으로 남기며 완료한 업무를 blocker로 되돌리지 않는다.

## 4. Generator와 Evaluator 분리

- Generator는 변경을 제안하거나 수행한다.
- Deterministic evaluator는 typecheck, test, build, schema, SQL constraint, 정적 분석처럼 기계적 판정을 담당한다.
- Reviewer는 요구사항 적합성, 누락, 보안, 유지보수성을 독립적으로 검토한다.
- 최종 승인자는 외부 행동과 `done` 전환을 결정한다. 현재 `done` review action은 인증된 `owner` 또는 `reviewer` membership을 요구하며 Worker는 DB service identity/RLS로 기본 회사에 제한된다. 외부 행동 승인 record, user-to-DB identity, 다중 회사 Worker는 아직 없다.

같은 모델의 “잘 되었다”는 완료 증거가 아니다. 가능하면 생성에 사용하지 않은 verifier, 별도 fixture, 별도 Reviewer를 사용한다. 평가 기준은 생성 결과를 보기 전에 Issue에 고정한다.

## 5. 종료 상태 결정표

| 관찰 결과 | 상태 | 다음 처리 |
|---|---|---|
| 현재 revision의 모든 등록 verifier·control-profile baseline PASS, blocker 없음, Builder exact target·logical workspace·generation/fingerprint·profile receipt·local image ID를 pin 가능 | `in_review` | `candidate_required`이면 full sealed candidate receipt/target도 필요; exact pinned target·image·profile에서 Reviewer verifier 재실행 후 사람에게 인계 |
| 미충족 조건이 있고 다음 행동이 명확하며 예산 잔여 | `in_progress` | 다음 heartbeat |
| 사람 입력, credential, 외부 시스템을 기다림 | `blocked` | blocker와 해제 조건 기록 |
| `evidence_only` 조사 결과가 legacy 사람 검토 기준만 충족 | `blocked` | 오류가 아닌 `human_review_required` 검토 대기다. checkpoint를 사람이 검토하거나 등록 verifier를 가진 새 criteria revision으로 보강한다. |
| Builder checkout의 고위험·`web` 계약 또는 `maxExternalActions > 0` | `blocked` | Issue Approval·action accounting 구현 전에는 자동 실행하지 않음 |
| `candidate_required`인데 provider가 없거나 completion receipt가 없음 | `blocked` | 각각 `candidate_receipt_provider_unavailable` 또는 `candidate_receipt_missing`을 기록하고 stage fallback 없이 provider/receipt를 복구 |
| Runtime·Reviewer 오류, transient runner/bridge 오류, legacy/partial review-source, candidate binding/target/image mismatch | Issue는 잠시 `blocked` | Worker가 15초 backoff 뒤 계약의 `maxFailures` 범위에서 자동으로 `todo`로 되돌려 재시도한다. |
| 반복 불가능한 계약/데이터/환경 오류 | `failed` | 오류 분류와 재현 절차 기록 |
| Reviewer batch PASS 뒤 인증된 `owner` 또는 `reviewer`가 모든 근거를 수락 | `done` | Goal 집계 및 지식 후보 검토 |

### 현재 Issue 상태 경계

Builder가 `in_review`로 올리려면 non-null control profile과 현재 `npm.typecheck.v1` digest·동일 generation/workspace fingerprint·exact resolved target·local verifier image ID·`pass/exitCode 0`을 가진 receipt가 필요하다. `candidate_required`에는 internal provider receipt의 Issue/run/contract/workspace/scope binding과 candidate target이 추가로 필요하며, 없으면 stage branch로 전환하지 않는다. Reviewer는 Builder profile 네 필드·target·image ID와 정확히 같고 자신의 receipt도 자기 run과 결속될 때만 승인 가능한 PASS evidence를 만든다.

R2Studio의 Issue는 일반 상태 PATCH, Worker, Reviewer가 같은 전이표와 `status_version` compare-and-swap을 사용한다. 일반 PATCH는 운영 상태(`todo`, `in_progress`, `blocked`, `failed`, `paused`)와 operator의 terminal `cancelled`만 바꾸며 `in_review`, `done`, `needs_approval`을 target으로 직접 요청할 수 없다. `paused`와 `cancelled`는 유효한 Issue lease·review source를 즉시 비우고 started heartbeat를 `superseded`로 바꿔 늦은 결과 저장을 차단한다. paused는 `todo`로만 재개해 Builder 검증을 새로 만들고, cancelled는 terminal이다. Builder Runtime과 Reviewer verifier 실행 중 Worker는 250ms poll로 pause/cancel·대체를 확인해 signal-aware OpenAI·HTTP adapter와 로컬 Codex process group에 abort signal을 보내며, 같은 heartbeat run·Issue status/version·계약 revision·Agent lock이 모두 유효하고 남은 기간이 원래 lease의 1/3 이하일 때만 두 lock을 함께 연장한다. 이 조건이 깨지면 연장하지 않고 결과 저장 직전 supersede 경로를 따른다. runner 원격 Codex job과 이미 시작된 외부 호출은 취소 protocol이 없어 종료를 보장하지 않는다. Worker는 현재 criterion revision과 실행 계약 revision/digest 전체의 등록 verifier PASS batch, Builder exact target/image provenance가 있는 완료 후보만 `in_review`로 올리고 source run ID를 pin한다. candidate target은 Runtime/API/checkpoint가 아니라 Worker의 internal trusted receipt provider에서만 오며 Worker가 binding을 다시 확인한다. Reviewer Worker는 자신의 현재 logical workspace가 아니라 Builder가 저장한 exact target·local image ID·original logical workspace·generation·workspace fingerprint에서 현재 `criteriaRevision`·`statusVersion`·실행 계약 revision/digest·registry digest용 batch를 별도 heartbeat로 다시 실행한다. 최종 `done`은 그 exact Reviewer PASS batch와 review comment를 가진 전용 review action만 수행한다. pin 없는 legacy `in_review` 또는 source run의 criterion/contract/target/image/generation 값이 더 이상 유효하지 않은 Issue는 `review_generation_pin_missing`으로 `blocked`다. API caller는 동일 company의 `owner` 또는 `reviewer`여야 하며 human actor principal이 기록된다. 이 application-level RBAC는 PostgreSQL RLS/service role이나 Worker identity를 대체하지 않는다.

Builder와 Reviewer는 후보 Issue를 `FOR UPDATE SKIP LOCKED`로 고른 뒤 Agent lease와 Issue lease를 heartbeat run ID에 묶어 claim한다. Worker tick은 PostgreSQL session advisory lock으로 회사별로 fence되어, 한 Worker가 실행 중이면 경쟁 Worker는 이번 tick에서 checkout·stale recovery를 수행하지 않는다. session이 끊기면 lock은 PostgreSQL이 해제한다. Builder Runtime과 Reviewer verifier는 위의 동시 lock 갱신 조건을 지키며, 결과 저장 직전에 status/version·계약 revision·lease를 재확인한다. lease가 만료되거나 다른 실행으로 바뀌면 결과를 저장하지 않고 run을 `superseded`로 남긴다. durable in-flight crash recovery는 아직 없다. Issue별 Approval 모델은 아직 없어 Runtime의 `needs_approval` 요청도 `blocked`로 바뀐다. 실제 승인 대기 상태에는 approval record, 승인자 identity, action accounting, resume/rollback 계약과 통합 검증이 필요하다.

## 6. 예산과 브레이크

현재 Builder는 같은 Issue와 실행 계약 revision의 모든 run에 대해 다음 상한을 기계적으로 집행한다.

- 최대 heartbeat 반복 수(`maxIterations`)
- 최대 실패 run 수(`maxFailures`)
- 각 Runtime timeout(`min(Agent maxRuntimeSeconds, contract maxRuntimeSeconds)`)
- 누적 예약 비용(`maxCostCents`)과 Agent 월 예산
- 외부 action 수: action accounting이 없으므로 `maxExternalActions`는 반드시 `0`이어야 하며, 네트워크를 여는 `web` 도구는 현재 checkout할 수 없음

다음 제어는 아직 자동 집행하지 않는다.

- 동일 오류 fingerprint와 무진전(stagnation) 판정
- 전체 deadline, 변경 파일 수, diff 크기
- execution contract scope 밖 변경의 실제 filesystem 검출 및 차단
- 외부 action의 실제 계수·승인·idempotency
- jitter, dead-letter, 동일 fingerprint 기반 전략 변경

권장 초기값은 작은 코드 Issue 기준 최대 8회 반복, 연속 실패 3회, 동일 오류 2회, 총 60분이다. 이는 기본값이지 보편적 정답이 아니다. 업무 크기와 verifier 비용에 따라 사람이 승인해 조정한다.

현재 기계적으로 중단하는 조건은 계약/Agent 예산 상한, 계약 누락·무결성 실패, 도구 불일치, 고위험, 외부 action 예산, Codex·command verifier·workspace file verifier가 필요할 때 runner URL/token 부재 또는 인증된 health의 `ready`/capability 부재다. 마지막 조건은 `isolated_runner_unavailable` checkpoint를 남기며 heartbeat run·lease·비용 예약 전에 차단한다. Runtime/Reviewer 오류도 Issue를 `blocked`로 전환한다. failed run은 redaction 뒤 class·source·정규화한 message의 `errorFingerprint`를 run/checkpoint/activity에 함께 기록해 동일 구조 오류를 운영자가 판정할 수 있다. 자동 backoff·재개와 두 checkpoint의 무진전, scope 위반 실제 탐지, verifier 모순 분류는 여전히 P1 후속이다.

## 7. 실패 분류와 재시도

Issue Worker는 실패 직후 원인·error fingerprint를 checkpoint/activity에 남기고 `blocked`로 전환한다. 이후 15초 backoff가 지나면, 의존성이 충족되고 같은 execution contract revision의 failed heartbeat 수가 계약의 `maxFailures`보다 작고 전체 실행 횟수가 `max(maxIterations, 3)`보다 작은 Issue만 `todo`로 자동 복귀한다. 수동 재개도 checkout에서 현재 revision의 실패 상한을 검사하며, 실패 예산에는 최소 3회 보정을 적용하지 않는다. 다음 scheduler tick은 이를 다시 claim한다. 외부 action/승인 필요, high-risk 정책 차단과 이 실패 예산 소진은 자동 재개 대상이 아니다.

| 분류 | 예 | 처리 |
|---|---|---|
| transient | timeout, 429, 일시 DB 연결 실패 | 15초 backoff 후 계약 `maxFailures`까지 자동 재시도 |
| deterministic | type error, schema 불일치 | 원인 수정 전 동일 행동 재시도 금지 |
| environment | binary/credential/service 부재 | 15초 backoff로 자동 복구를 확인하고, 계약 실패 예산 소진 시 `blocked` 유지 |
| policy | 권한 밖 경로, 승인 없는 외부 action | 즉시 중단 및 감사 기록 |
| quality | 테스트는 통과하나 수락 조건 미충족 | Reviewer feedback으로 다음 최소 수정 |
| stagnation | 동일 patch/error 반복, 점수 불변 | 접근 변경 1회 후 사람 이관 |

재시도는 횟수만 늘리는 행위가 아니다. Worker가 복구한 환경을 다시 관찰하고, 직전 오류 지문과 새 결과를 checkpoint에 남긴다. 동일 지문 기반 전략 변경·jitter·dead-letter는 후속 구현 대상이다.

## 8. 컨텍스트와 기억

- 직원 지침은 활성 `agent_prompt_profiles` revision을 checkout 시점에 pin한다. 실행 중 프로필을 활성화해도 이미 시작한 heartbeat에는 적용하지 않으며, run은 profile ID/version/content digest와 최종 조합 prompt digest를 남긴다.
- 역할 템플릿과 직원별 overlay는 새 draft revision으로만 변경하고, owner가 승인·활성화한다. prompt는 권한 부여 수단이 아니며 실제 tool·workspace·network 경계는 Runner가 별도로 집행해야 한다.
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
- [ ] workspace `{ rootKey, relativePath }`가 `R2STUDIO_WORKSPACE_ROOTS_JSON` allowlist 안에 있고 허용 도구가 최소 범위다.
- [ ] `R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL=1` 또는 host Codex 실행 bridge를 쓰는 경우에는 조사·분석·검증만 `evidence_only`로 등록하고 `allowedTools`를 `filesystem`만으로 제한했다. 이 경로의 host OAuth는 candidate receipt/source apply 승인 근거가 아니다.
- [ ] verifier와 artifact 위치가 정해져 있다.
- [ ] command criterion이면 Builder current generation이 포함된 sanitized tree와 일치하고, 재publish 필요 여부를 확인했다.
- [ ] host Codex bridge 또는 local OAuth가 verifier artifact를 만들었다면 verifier batch 전에 trusted runner stage가 새 raw workspace generation을 재발행했다.
- [ ] 코드 변경 Issue라면 `candidate_required`를 선택했고, trusted provider가 현재 계약 binding의 sealed receipt를 낼 수 있는지 확인했다. 조사·분석 업무만 `evidence_only`를 선택했다.
- [ ] `candidate_required`라면 runner health의 `candidate_writer` capability를 확인했다. `candidate_receipt`만 있는 기본 runner는 candidate를 생성하지 않으므로 checkout이 `candidate_writer_unavailable`으로 차단되는 것이 정상이다.
- [ ] `in_review` 검토라면 Builder run의 exact target·local verifier image ID·original logical workspace·generation·workspace fingerprint pin이 있고, Reviewer 설정 변경이 이를 대체하지 않음을 확인했다.
- [ ] 반복·시간·비용 상한과 이관 담당자가 있다.
- [ ] 위험 action과 승인 지점이 표시되어 있다.

매 반복:

- [ ] 직전 checkpoint 이후 실제 상태를 다시 관찰했다.
- [ ] 하나의 미충족 조건에 집중했다.
- [ ] 검증 명령의 실제 결과를 저장했다.
- [ ] runner/job image·Compose wiring을 바꿨다면 `npm run test:e2e:runner`의 actual Engine 결과, batch-stable image ID, test-only cleanup을 확인했다.
- [ ] DB/API/Worker provenance를 바꿨다면 isolated PostgreSQL/API `npm run test:integration`을 skip 0으로 확인했다.
- [ ] 기존 volume role/tenant-reference 전환 또는 DB role/ACL을 바꿨다면, 불명 membership/direct ACL/default ACL·unknown public `SECURITY DEFINER`·cross-tenant reference의 자동 회수/수정이 아니라 fail-closed인지, `016` fault injection 뒤 marker·service identity table rollback, `017` auth-helper upgrade repair/allowlist 거부, `018` preflight rollback, `019` owner 외/grant-option global·public default ACL marker rollback과 runtime startup drift 거부를 확인했고, 서비스 중지·backup·명시 remediation·legacy credential 조치의 승인 기록을 남겼다.
- [ ] 상태, blocker, 다음 행동이 서로 모순되지 않는다.
- [ ] 동일 오류나 무진전 횟수를 갱신했다.

종료:

- [ ] 모든 수락 조건에 독립된 근거가 있다.
- [ ] artifact가 존재하고 workspace 경계를 만족한다.
- [ ] 전체 회귀 gate가 통과했다.
- [ ] 알려진 제한과 rollback이 기록되었다.
- [ ] Generator와 분리된 Reviewer 또는 사람이 승인했다.

## 11. 구현에 필요한 제어 기능

현재 local control profile은 candidate configuration 우회를 줄이는 self-hosted control이며 image provenance, 제품 기능 coverage, candidate test assertion의 독립 평가는 다음 P0 범위다.

현재 R2Studio에는 heartbeat, checkpoint, evidence gate, Agent lease, Issue lease, 회사별 Worker tick advisory fence, 실행 계약 revision/digest, 계약별 반복·실패·시간·비용 preflight가 있다. Codex·등록 verifier는 `RunnerClient`를 통해서만 요청하며 endpoint/token 부재 또는 authenticated health의 `ready`/capability 부재는 checkout 전 차단한다. bundled runner는 Worker 경로용 `verification_batch`만 제공하므로 Codex와 legacy direct verifier는 정상적으로 blocked된다. Worker에는 source workspace mount가 없고 logical reference와 runner response binding만 처리하며, loopback `/ready`는 runner preflight·scheduler 시작·마지막 tick 성공을 실제 Compose healthcheck로 노출한다. tick 시작에는 만료되거나 새 run으로 대체된 `started` heartbeat만 `superseded`로 회수하고 해당 만료 lock만 해제한다. Builder Runtime과 Reviewer verifier는 동일 run·Issue status/version·계약 revision·Agent lock이 살아 있고 남은 기간이 원래 lease의 1/3 이하일 때만 두 lease를 transaction으로 갱신한다. runner는 orphan recovery 전에 candidate volume의 scope lease를 원자적으로 획득해 같은 scope의 동시 supervisor를 차단하고, crash 뒤 stale lease는 운영자 확인 전 자동 삭제하지 않는다. candidate는 internal trusted receipt provider가 주입한 full pin만 Worker가 재검증해 소비하며 default Worker/live runner health는 producer/writer capability를 제공하지 않는다. `candidate_required`는 provider 부재를 checkout 전, receipt 부재를 completion 시 no-fallback `blocked`로 처리한다. stager는 atomic current generation pointer를 publish하며 Builder는 current-stage batch 전후 raw source/current pointer freshness를, Reviewer는 Builder source run의 exact target·image·logical workspace·generation·fingerprint pin을 검증한다. candidate manifest/diff의 사람 검토 UI와 source apply는 아직 없으며, lease를 잃은 결과는 상태를 덮어쓰지 않고 `superseded` run으로 보존한다. 완전한 루프 제어를 위해 다음 기능이 추가로 필요하다.

웹 게임의 생산 루프는 별도 `project_delivery_gates`를 사용한다. 대표가 `pending` gate를 발견하면 Game Designer 우선 담당자에게 QA Issue와 정형 보고서 verifier를 배정하고, Issue의 Builder/Reviewer 근거가 모두 `done`이 된 뒤에만 gate를 `needs_approval`로 바꾼다. 실제 브라우저 입력과 재미의 최종 수용은 제품 방향을 바꾸는 중대 결정이므로 사람 수용 메모 없이 `passed`로 전이하지 않는다. 따라서 QA 보고서가 없거나 인간 수용이 빠진 게임은 다른 Issue가 완료되어도 Project/Goal 완료 집계에서 제외된다.

웹 UI 품질도 별도 `web_ui_qa` gate를 사용한다. 대표는 구현 Issue가 모두 끝난 뒤 구현자와 분리된 Finish-Gate Reviewer에게 evidence-only Issue를 배정한다. bridge가 `web-ui-qa-scenario.json`의 entrypoint를 실제 browser로 열어 desktop/tablet/mobile screenshot과 console·overflow 결과를 기록하고, 어느 viewport라도 오류나 가로 넘침이 있으면 Worker가 완료 후보를 차단한다. 현재 `web-ui-qa-scenario.v1`과 기존 생산 루프의 `schemaVersion: "1.0"` 형식은 모두 안전한 workspace 상대 entrypoint와 0~5초 대기 시간으로 정규화하며, 형식 불일치를 502로 숨기지 않는다. 이 gate는 제품 방향을 결정하지 않으므로 독립 verifier 근거가 `done`이면 대표가 자동 `passed`로 기록한다.

- 반복 번호, 오류 fingerprint, progress score, stop reason 저장
- transient 오류의 exponential backoff와 dead-letter 상태
- 전체 deadline, 변경 파일 수·diff 크기, 실제 외부 action 수의 집행
- scope include/exclude의 filesystem·네트워크 수준 containment, VM backend와 `workspace.file.v1`·Codex·일반 Runtime 격리
- WORM evidence store, generation retention/GC/quota, immutable signed verifier/control-plane image
- per-agent volume, credential/egress broker와 Docker-socket supervisor hardening
- context/token/cost/latency telemetry
- loop pause/resume, runner 원격 job·외부 action 취소 protocol과 operator override
- benchmark Issue suite와 회귀 dashboard
- 승인 action의 idempotency와 resume token
- user-to-DB identity, 다중 회사 Worker, `FORCE RLS` controlled maintenance path, OIDC/token lifecycle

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
