# TaskContract v0.1

`evidence_only` Issue는 current-stage verifier만 실행한다. candidate writer/receipt는 `candidate_required` 완료 후보에서만 사용하며, 문서·조사 업무에 파일 변경을 강제하지 않는다.

## 목적과 현재 상태

모든 Runtime은 역할과 도구가 달라도 동일한 구조화 결과를 반환해야 한다. Worker가 현재 직접 검증하는 권위 계약은 `src/worker/runtime.ts`의 `runtimeResultSchema`다.

`schemas/task-contract-v0.1.json`은 목표·정책·수락 조건·결과를 하나의 portable envelope로 표현한 설계 schema다. 현재 Runtime invocation에 그대로 적용되지는 않는다. Issue의 criterion ID·registry verifier·artifact provenance와 revision된 실행 계약은 Runtime 출력 바깥에서 구현되었고, portable input/output schema와 version negotiation은 [로드맵의 TaskContract v1](ROADMAP.md#taskcontract-v1--부분-구현)에 남아 있다.

## 현재 Runtime 입력

HTTP Runtime은 다음 구조를 받는다. OpenAI Runtime은 같은 정보를 compile한 prompt와 adapter 설정으로 받고, `codex_cli`는 Worker가 직접 binary를 실행하지 않고 축소된 runner DTO를 사용한다.

```ts
interface RuntimeInvocation {
  prompt: string;
  agent: RuntimeAgent;
  task: unknown;
  wiki: unknown[];
  skills: unknown[];
}
```

- `prompt`: 회사 mission, 역할, 정책, 업무, 현재 criterion의 ID·설명·verifier key/config, 실행 계약의 scope·완료 산출 방식·위험·budget·stop condition·rollback·escalation, 직전 checkpoint, Wiki, Skill, 출력 지침
- `agent`: runtime type, model, logical workspace reference, timeout, 예산, 허용 도구. Issue Builder에는 계약 `allowedTools`만 남긴 유효 도구 집합과 `min(Agent maxRuntimeSeconds, contract maxRuntimeSeconds)` timeout이 전달된다. raw legacy `workspace_path`만 가진 Agent는 Runtime으로 전달되지 않는다. `codex_cli` runner payload는 id/slug/name/role/model/허용 도구/timeout, logical workspace, redacted prompt로 더 축소하며 canonical path, Codex home, `task`/Wiki/Skill 원문은 보내지 않는다. allowlisted HTTP Runtime도 canonical path와 Codex home 없이 같은 logical workspace DTO만 받는다.
- `task`: 현재 Issue를 Task 형태로 정규화한 객체 또는 Legacy Task
- `wiki`: 승인·범위·만료 필터를 통과한 문서
- `skills`: 직원에게 배정된 승인 Skill

## Issue 실행 계약과 checkout

새 Issue는 구조화된 `executionContract`와 함께 생성된다. 계약은 scope include/exclude/summary, `filesystem | git | test | web`의 허용 도구, `evidence_only | candidate_required` 완료 산출 방식, `low | medium | high` risk class, 반복·Runtime 시간·예약 비용·실패·외부 action 상한, 필수 stop flag, rollback plan, escalation owner를 포함한다. `candidate_required`는 sealed candidate receipt와 candidate verifier evidence를 요구하는 코드 변경 업무용이고, `evidence_only`는 조사·분석·검증 업무용이다. 승인 manifest와 read-only credential file을 갖춘 Runner는 `openai_responses` provider를 candidate workspace의 제한된 파일 도구로 실행할 수 있고, 그 외 provider 또는 입력은 capability를 열지 않는다. API는 SHA-256 digest를 가진 새 v2 revision snapshot을 보존하며, 계약 갱신은 실행 중이 아닌 `todo`·`blocked`·`failed` 상태에서만 새 revision을 만든다. `delivery_mode = NULL`인 v1 snapshot은 기존 digest를 보존하기 위해 field 없는 canonical form으로 검증되고, 실행 동작에서는 `evidence_only`로 취급되지만 API/UI에는 `deliveryMode: null`, `formatVersion: 1`로 노출되어 후보 요구 미기록임을 구분한다. 기존 Issue에 revision이 없거나 저장 snapshot의 digest가 맞지 않으면 checkout은 fail-closed로 `blocked`된다. API Bearer principal의 company/role 검사와 runtime DB role/RLS, tenant-qualified composite FK·derived-table tenant-reference trigger 기반 계약 write/reference 경계는 적용된다. 기존 volume의 불명 runtime-role membership/direct ACL, allowlist 밖 public `SECURITY DEFINER`, cross-tenant reference는 bootstrap·`016`~`021` migration·API/Worker/bootstrap startup assertion에서 fail-closed하지만 자동 회수·수정하지 않는다. `021` singleton binding은 bootstrap LOGIN이 정확히 승인된 tenant·identity·role·label에만 token을 만들게 하며, superuser lifecycle은 usable token handoff 뒤 `NOLOGIN`으로 폐기하고 새 password가 있는 explicit maintenance action으로만 재활성화한다.

새 Project가 `workspace: null`로 생성되면 API는 `projects/<project-slug>` logical workspace를 자동으로 만들고 Project에 기록한다. 따라서 같은 Project는 같은 repository와 Project Wiki 범위를 공유하며, workspace가 없어 첫 Issue가 즉시 차단되는 상태를 만들지 않는다. 별도 workspace를 지정할 때도 허용 root·상대 경로·symlink containment 검사를 통과해야 한다.

Builder는 Runtime 전에 다음을 검사한다: 계약 누락 또는 무결성 실패, `candidate_required`인데 trusted candidate receipt provider 또는 `candidate_writer` capability가 없는 경우, 계약 도구가 Agent 정책의 부분집합이 아닌 경우, `high` risk, `web` 도구와 `maxExternalActions: 0`의 조합, `maxExternalActions > 0`, 같은 Issue·계약 revision의 반복·실패·예약 비용 상한, Agent 월 예산, Codex 또는 command verifier가 필요할 때 `R2STUDIO_RUNNER_URL`/`R2STUDIO_RUNNER_TOKEN` 부재. provider 부재는 `candidate_receipt_provider_unavailable`, writer 부재는 `candidate_writer_unavailable` checkpoint로 Runtime 호출·heartbeat run·비용 예약 전에 `blocked`된다. 고위험·web·외부 action 계약은 Reviewer verifier도 시작하지 않는다. Issue Approval과 외부 action accounting이 아직 없으므로, 그러한 계약은 자동 실행할 수 없다.

계약 scope와 stop condition은 Runtime prompt와 checkpoint의 정책 지침이다. `includePaths`/`excludePaths` 입력은 workspace 기준 상대 경로로 검증된다. Worker는 Project/Agent의 `{ rootKey, relativePath }` 형식과 legacy raw workspace를 fail-closed로 검사할 뿐이며, `R2STUDIO_RUNNER_WORKSPACE_ROOTS_JSON` 아래 canonical directory 해석·실제 directory·symlink escape 판정은 source를 가진 trusted runner만 수행한다. 그러나 scope 자체가 Runtime의 filesystem syscall, 파일 변경, DNS/network 접근을 OS 수준에서 containment하지는 않는다. 도구 집합과 timeout은 Worker가 Runtime invocation에 전달하는 값을 실제로 축소하지만, 외부 action adapter, credential 권한, 전면적인 OS sandbox를 대체하지 않는다.

Builder와 Reviewer는 후보 Issue를 `FOR UPDATE SKIP LOCKED`로 고르고 Agent lease와 Issue lease를 heartbeat run ID에 묶어 claim한다. Runtime 또는 Reviewer 결과를 저장하기 직전에 status/version·실행 계약 revision·Issue lease를 재검증한다. 다른 실행이 lease를 대체했거나 lease가 만료된 경우 결과를 저장하지 않고 heartbeat run을 `superseded`로 남긴다.

## 현재 Runtime 출력

```json
{
  "summary": "이번 실행에서 확인된 결과",
  "taskPatch": {
    "status": "in_review",
    "nextAction": "Reviewer가 수락 조건별 근거를 재현한다"
  },
  "checkpoint": {
    "artifacts": ["reports/verification.md"],
    "verification": ["npm test: exit 0, 15 passed"],
    "blockers": [],
    "nextAction": "Reviewer 검토"
  },
  "memoryCandidates": [
    {
      "title": "재사용 가능한 사실",
      "claim": "검증으로 확인된 구체적인 주장",
      "evidence": "명령 결과 또는 산출물 reference",
      "reuseWhen": "이 지식이 유효한 조건",
      "confidence": 0.9
    }
  ]
}
```

필드 제한:

- `summary`: 1–10,000자
- `taskPatch.status`: `todo | in_progress | blocked | in_review | done | needs_approval | failed`. Issue Worker는 중앙 전이표 밖의 요청을 저장하지 않는다.
- `checkpoint.artifacts`: 최대 30개
- `checkpoint.verification`: 최대 30개
- `checkpoint.blockers`: 최대 20개
- `memoryCandidates`: 최대 8개, confidence 0–1
- `collaborationRequests`: 최대 3개. 각 요청은 현재 prompt에 공개된 활성 직원의 `toAgentSlug`, `review | reuse | consultation` 종류, 3–2,000자 메시지를 가진다.
- `executionContract.collaborationPlan`: 최대 3개. 운영자가 계약에 명시한 필수 내부 전달 계획이며, Runtime이 이를 누락해도 Worker가 산출물과 함께 handoff를 저장한다. 대표만 해당 handoff를 회의와 후속 Issue로 전환한다.

전달 종류는 `consultation`(전문 자문), `review`(독립 검토), `reuse`(수신 직원에게 실제 구현 또는 재사용 업무 위임)로 구분한다. 기획 검토와 구현이 모두 필요하면 두 요청을 분리한다.

대표가 `reuse` 전달을 실제 웹게임 구현 Issue로 전환할 때에는 `index.html`(브라우저 진입점), `game.js`(게임 동작), `implementation.md`(사용자 경험·검증·제한 보고서)를 각각 등록 verifier로 요구한다. `review.md`는 존재할 때만 구현의 입력으로 사용하므로, 아직 독립 검토가 없는 최초 구현을 막지 않는다.

Codex runner adapter는 모든 top-level 필드를 요구한다. Zod parser는 `taskPatch`, `checkpoint`, `memoryCandidates`, `collaborationRequests`를 선택 필드로 허용한다. Runtime 간 일관성을 위해 실제 adapter 구현은 빈 배열을 포함해 다섯 필드를 모두 반환해야 한다.

`runtimeResultSchema`와 checkpoint/public Issue API에는 candidate execution ID, candidate pin, candidate receipt 필드가 없다. 이 값은 Runtime이 제안·재생·변조할 수 없는 Worker 내부의 trusted receipt provider 경계에서만 다룬다.

## Evidence gate와 Issue verifier 계약

Runtime이 `done` 또는 `in_review`를 요청해도 Worker는 직접 완료 처리하지 않는다.

1. Issue는 무결성이 확인된 현재 실행 계약 revision/digest와 하나 이상의 구조화 criterion을 가져야 한다.
2. Runtime checkpoint가 존재하고 blocker가 비어 있어야 한다.
3. 각 criterion에는 source-controlled `verifierKey`가 있어야 한다. legacy 문자열 criterion은 자동 완료에 사용할 수 없다.
4. Builder Worker가 현재 criterion revision과 실행 계약 revision/digest 전체를 하나의 batch로 재실행하고 모든 result를 `PASS`해야 한다. Builder result에는 exact resolved target(stage pin 또는 full sealed candidate pin), original logical workspace, generation ID/content SHA-256/stage format, workspace fingerprint, control profile, baseline receipt, batch 시작에 고정한 local verifier image ID가 있어야 하며 이 값이 없으면 `in_review`가 될 수 없다. `candidate_required`에는 full sealed candidate pin이 필수이며 current-stage result로 대체할 수 없다.
5. `workspace.file.v1` artifact는 Builder의 Project logical workspace(없으면 Issue 담당 Agent workspace, 다시 없으면 `agents/<slug>/workspace`)를 쓰는 sanitized runner generation 안 일반 파일이어야 한다. Worker는 UUID request ID, criterion contract digest, 논리 workspace, 고정 `workspace.file.v1` key/digest와 안전한 상대 `artifactPath`만 보낸다. artifact metadata·`realpath`·manifest SHA-256·generation fingerprint는 Worker가 만들지 않고 runner가 만든다. runner는 definition digest가 일치할 때만 `realpath`, 일반 파일, 10 MiB 상한, streaming SHA-256을 확인해 manifest를 반환한다. workspace root containment와 artifact symlink 검사는 fail-closed이고, persistent trusted stager는 Builder batch 전후 raw source/current generation pointer fingerprint도 비교한다. `pass`에는 요청한 `artifactPath`와 정확히 일치하며 raw stage 경로 대신 논리 상대 경로 기반 hash가 있는 artifact가 반드시 포함되어야 한다. generation publish는 pointer 원자성을 제공하지만 source descriptor traversal TOCTOU와 WORM evidence는 아직 제공하지 않는다.
6. command verifier는 Worker가 직접 실행하지 않는다. Worker는 command·argv·env·timeout·source fingerprint를 보내지 않고 source-controlled criterion ID/key/definition digest만 `verification_batch`에 넣는다. candidate target은 Worker 생성자에 직접 주입된 trusted receipt provider가 full receipt를 준 경우에만 선택할 수 있고, Worker는 Issue·Builder heartbeat·실행 계약 binding, logical workspace, normalized contract scope hash를 다시 확인한다. runner가 registry에서 exact timeout을 선택하고 generation workspace fingerprint를 계산하며, current-stage Builder의 persistent stager 확인이 실패하면 child를 시작하거나 PASS 응답을 반환하지 않는다. file criterion의 `artifactPath`도 Runtime 입력이 아니라 source-controlled config에서만 온다. command 결과는 `pass=exit 0`, `fail=nonzero exit`, `timeout/error=null exit` 불변식과 output excerpt 상한을 통과해야 한다.
7. command criterion이 하나 이상인 `verification_batch`는 `npm.typecheck.v1` control-plane baseline을 먼저 실행한다. `workspace.file.v1`만 있는 batch는 command Docker job·profile receipt 없이 artifact manifest만 만든다. profile `r2studio.project.v1`은 candidate `tsconfig` 없이 생성 compiler config와 baked reference suite를 사용한다. runner는 command batch 시작에 mutable Docker tag를 local image ID로 한 번 해석하고 baseline과 모든 command criterion을 그 ID로 실행한다. receipt는 정확한 baseline definition digest, 현재 generation/workspace fingerprint, `pass`/exit code `0`, output hash를 가져야 하며 response `environmentFingerprint.verifierImageDigest`에 64자리 image ID digest를 남긴다. `npm.build.v1`은 image-owned Vite config·고정 entry를 사용하고, `npm.test.v1`은 suite 뒤 candidate test corpus를 기능 신호로 실행한다.

P0-4a/4b.0 candidate workspace의 producer request는 `{ executionId, binding, inputGeneration, workspace, scope }`이고 `binding`은 Issue ID, heartbeat run ID, 실행 계약 revision/digest를 가진다. runner는 pinned input fingerprint를 재확인한 뒤 별도 candidate volume에 결과를 `candidate.v2.json`으로 seal한다. manifest와 candidate content digest는 parent generation, binding, normalized scope digest, candidate workspace fingerprint, 변경 파일 hash/size/executable metadata와 change-manifest digest를 함께 묶고, exact candidate pin은 manifest SHA-256까지 대조한다. P0-4b.1은 이 full sealed `CandidateGenerationPin`을 `verification_batch`의 `candidate` target으로 수락한다. runner는 manifest, binding, parent generation, scope/change digest와 fingerprint를 재검사한 뒤 `candidates/<executionId>/workspace`만 read-only verifier input으로 사용하며 current pointer나 stage pin으로 fallback하지 않는다. v1 manifest는 현재 format과 달라 fail-closed하며 재발행해야 한다. P0-4b.2는 full pin을 Runtime 결과가 아닌 Worker 내부 trusted receipt provider에서만 받고, Worker/DB가 binding·workspace·scope와 exact resolved target/image ID를 다시 결속한다. `candidate_required`에서 provider가 없으면 checkout이 `candidate_receipt_provider_unavailable`으로 중단되고, provider가 completion 후보에 receipt를 주지 않으면 `candidate_receipt_missing`으로 중단한다. 두 경우 normal current-stage verification으로 전환하지 않는다. provider가 없거나 receipt가 `null`이어도 normal current-stage verification이 가능한 것은 `evidence_only`와 v1 legacy snapshot뿐이다. malformed·foreign·tampered·partial receipt, verifier target/image mismatch, timeout은 `in_review` 근거가 될 수 없다. 이 consumer/evidence slice는 public receipt/writer endpoint, candidate diff/review bundle, source apply, Codex credential·egress 권한을 제공하지 않으며 live producer wiring은 P0-4c 승인 대상이다.

모두 만족하면 Issue는 `in_review`, 하나라도 실패하면 `blocked`가 된다. `candidate_required`의 receipt 부재는 verifier batch를 current stage에서 실행하지 않고 `candidate_receipt_missing`으로 처리한다. HTTPS URL과 `checkpoint.verification` 문자열은 checkpoint 기록에는 허용되지만 자동 review 근거로 사용할 수 없다. Runtime의 `done` 요청도 직접 저장되지 않고 `in_review` 후보로만 처리된다. Issue별 Approval 모델은 아직 없으므로 Runtime의 `needs_approval` 요청은 `blocked`로 저장한다.

최종 `done`은 Reviewer Worker가 Builder source run에 pin된 **exact resolved stage/candidate target, original logical workspace, generation ID/content SHA-256/stage format, workspace fingerprint, local verifier image ID**에서 현재 criterion revision·실행 계약 revision/digest·`statusVersion`·registry digest용 batch를 별도로 재실행해 PASS한 뒤, 현재 `statusVersion`과 review comment를 받는 `POST /api/issues/:id/review`의 `approve` 결정으로만 전환된다. Reviewer는 현재 Reviewer/Agent workspace 설정을 다시 해석하지 않으며 current-stage가 아닌 historical target에는 raw source freshness도 다시 적용하지 않는다. pin이 없는 legacy `in_review`, source run의 현재 criterion/계약 검증 실패, target/image/provenance 불일치가 있는 Reviewer run은 `review_generation_pin_missing` 또는 batch 실패로 `blocked`이고 approve는 `409`이다. `reject` 결정도 `blocked`로 전환한다. Runtime/DB 오류로 Reviewer batch를 저장하지 못하면 Issue는 `in_review`에 남고 Reviewer run이 `failed` 또는 lease 충돌 시 `superseded`가 되므로 운영자가 복구해야 한다. API RBAC는 application level이고 Worker service identity/tenant RLS·composite FK/derived trigger는 runtime/reference 경계에서 구현됐다. 기존 volume role topology/direct ACL/unknown public definer/cross-tenant reference는 bootstrap·`016`~`021`·startup assertion으로 fail-closed하되 자동 remediation은 없으므로 운영자 승인 전환 절차가 필요하다. OIDC, user-to-DB identity, 다중 회사 Worker와 `FORCE RLS` maintenance path는 아직 없다.

`checkpoint.verification`과 `checkpoint.artifacts`는 사람에게 보여 주는 관찰 메모/참조다. Runtime 결과 parser는 artifact에 허용 workspace 기준 상대 경로 또는 credential·query·fragment 없는 HTTPS URL만 허용하고 절대 경로, 상위 경로, 역슬래시를 거부한다. 그렇더라도 이 목록 자체에는 containment, 존재성, hash가 강제되지 않으며 해당 보장은 `workspace.file.v1`의 `verifierConfig.artifactPath`와 runner artifact manifest에만 적용된다. 권위 있는 PASS/FAIL, exit code, duration, artifact hash, runner environment/workspace fingerprint, exact resolved target, candidate full provenance, local verifier image ID, original logical workspace, generation provenance, criterion contract fingerprint, 실행 계약 revision/digest, registry fingerprint는 verifier batch/result에만 저장한다. Worker는 runner response의 request ID, registry/contract digest, criterion 결과 집합, artifact binding, manifest SHA-256, target/image equality와 Reviewer pin을 모두 확인할 때만 PASS를 저장한다. excluded file 변경과 batch 뒤 변경은 이 확인 범위 밖이며 generation metadata도 immutable evidence store를 대체하지 않는다.

Reviewer batch의 profile `{ id, digest, suiteDigest, trustLevel }`와 local verifier image ID는 Builder source run과 정확히 같아야 하며, Reviewer receipt도 자신의 stored generation/workspace fingerprint와 exact target에 결속돼야 한다. 이 조건은 `POST /api/issues/:id/review` 승인 query에서 다시 확인한다. local same-repository Compose profile과 image ID는 `self_hosted_untrusted`이므로 이 equality는 independent evaluator 또는 signed image provenance를 뜻하지 않는다.

## Runtime transport와 redaction

HTTP Runtime은 `LLM_RUNTIME_URL`의 origin이 `R2STUDIO_HTTP_RUNTIME_ORIGINS`의 canonical exact HTTPS origin JSON 배열에 있을 때만 선택된다. 빈 allowlist, non-HTTPS URL, userinfo, fragment, IP literal, loopback host, allowlist 밖 origin은 fail-closed하며 fetch redirect도 허용하지 않는다. 이는 DNS-aware egress firewall이 아니다.

Codex와 등록 verifier는 `R2STUDIO_RUNNER_URL`의 `POST /v1/jobs`를 사용한다. Worker는 checkout 전에 같은 bearer token으로 `GET /v1/health`를 호출해 `version: 1`, `ready: true`, 필요한 operation capability와 registry digest를 확인한다. URL/token 부재, HTTP 오류, malformed health, `ready=false`, capability/digest 부재·불일치는 heartbeat run·lease·비용 예약 전에 `isolated_runner_unavailable`으로 차단되며 direct execution fallback은 없다. URL과 token이 모두 구성된 Worker는 scheduler 시작 전에 bounded ready wait를 수행하고 timeout이면 restart한다. 현재 bundled runner health는 `verification_batch`와 sealed manifest를 읽는 `candidate_receipt`만 광고하며 `codex`, legacy direct verifier, `candidate_writer` operation은 제공하지 않는다. candidate root readiness는 sealed target/receipt route에 필요하지만 Codex executor·credential·egress 또는 live candidate producer/provider를 광고하지 않는다. default Worker의 internal provider는 `candidate_writer` capability를 checkout 전에 요구하므로 이 상태에서 `candidate_required`는 fail-closed한다.

`verification_batch` payload는 `{ requestId, criteriaContractDigest, verificationTarget, criteria }` strict object다. `verificationTarget`은 `{ kind: "current_stage", workspace }`, `{ kind: "stage_pin", pin: RunnerGenerationPin }`, `{ kind: "candidate", pin: CandidateGenerationPin }` 중 하나이며 unknown field, partial pin, command/argv/env/timeout/raw path/source fingerprint를 거부한다. 각 criterion은 source-controlled key/digest와 file의 안전한 `artifactPath`만 가진다. `current_stage`는 runner가 현재 pointer를 exact stage pin으로 resolve해 `resolvedVerificationTarget`에 반환하고 이 경우에만 raw source/current pointer freshness를 전후 확인한다. `stage_pin`과 `candidate`는 current pointer fallback 없이 exact pin만 사용한다. candidate는 full sealed pin을 재검사한 뒤 candidate volume의 `candidates/<executionId>/workspace` 하나만 Docker job의 `/input:ro`로 전달한다. harness는 sealed input mount를 바꾸지 않고 private tmpfs scratch copy만 owner-writable로 재귀 정규화해 toolchain을 실행한다. stage와 candidate volume을 하나의 job에 함께 mount하지 않는다. command criterion은 image-owned watchdog·harness의 disposable Docker job에서 실행하며 workspace `npm run`과 lifecycle script를 호출하지 않는다. job은 UID 10002, `network=none`, read-only root filesystem, capability 없음, private tmpfs와 resource limit을 가진다. orphan sweep은 stage volume·candidate volume·stable deployment supervisor ID에서 파생한 v3 scope만 대상으로 하며 v2 또는 scope-version 없는 legacy container는 자동 회수하지 않는다. response는 request ID, `resolvedVerificationTarget`, registry/contract digest, runner environment·workspace fingerprint·generation, batch-stable `verifierImageDigest`, manifest SHA-256, timestamps, criterion 결과를 포함한다. Worker는 internal trusted receipt provider가 제공하고 자체 binding 검증을 통과한 candidate만 전송·저장하며, 일반 Runtime/API 입력으로 candidate pin을 받지 않는다. Docker job baseline은 PostgreSQL RLS와 별개이며 WORM evidence, VM backend, source descriptor TOCTOU 방어, per-agent volume, credential/egress broker, Codex capability를 제공하지 않는다.

Worker는 prompt, Runtime 결과, checkpoint/audit payload, verifier output excerpt에 best-effort redaction을 적용한다. Runtime은 이를 비밀 전달 허가로 해석하면 안 되며, credential·secret·private reasoning을 반환하거나 workspace artifact에 기록해서는 안 된다. arbitrary encoding과 artifact 내부 비밀을 완전하게 탐지하는 기능은 아직 없다.

현재 profile semantics는 앞선 Docker 경계 설명 중 source-configured 의미 부분을 대체한다. `npm.typecheck.v1`은 candidate `tsconfig`을 읽지 않고, `npm.build.v1`은 candidate Vite config를 읽지 않으며, 두 mode 모두 baked suite를 실행한다. `npm.test.v1`의 candidate test/assertion은 기능 신호로 남아 있어 coverage 또는 독립 evaluator provenance를 보장하지 않는다. local Compose image는 `self_hosted_untrusted`이며 signed external image/attestation이 구현되기 전에는 독립 evaluator가 아니다.

## 기억 후보

- title, claim, evidence, reuse condition이 모두 있어야 한다.
- Worker는 confidence 0.8 미만 후보를 저장하지 않는다.
- confidence 0.8 이상이고 현재 Project가 있으며 중요 승인 신호가 없는 후보는 즉시 그 Project Wiki로 저장된다. 저장 시 title·claim·evidence·reuse condition에서 최대 12개의 검색 태그를 추출해, 같은 Project의 후속 업무가 최신 무관 지식에 밀리지 않도록 한다.
- Project가 없거나 외부 행동·권한/예산·보안·비밀 신호가 있는 후보만 `pending`이며, 승인 시에도 연결 Project Wiki로 생성된다.

로컬 Codex OAuth의 `evidence_only` 조사 Issue가 등록 verifier 없는 legacy 사람 검토 기준만 가지면 Worker는 Runner stage 재발행 없이 직원의 보고·산출물을 저장하고 `human_review_required`로 `blocked` 전환한다. 등록 verifier가 있는 경우에만 Runner preflight·stage 재발행·독립 verification batch를 요구한다.

## Runtime 구현 체크리스트

- [ ] timeout과 cancellation을 준수한다.
- [ ] JSON 외 부가 text를 반환하지 않는다.
- [ ] 알 수 없는 필드를 추가하지 않는다.
- [ ] 실제 관찰만 verification에 기록하고 PASS를 선언하는 근거로 쓰지 않는다.
- [ ] 비밀, credential, 비공개 추론을 출력하지 않는다.
- [ ] 로컬 artifact를 유효 실행 workspace 밖에 만들지 않으며 raw absolute workspace path를 요구하지 않는다.
- [ ] 전달된 유효 도구 집합과 timeout을 넓히려 하지 않고, scope 위반·민감 입력·승인 필요·verifier 충돌은 checkpoint blocker와 escalation으로 기록한다.
- [ ] blocker가 있으면 완료 후보(`done`, `in_review`)를 요청하지 않는다.
- [ ] contract test와 evidence gate test를 통과한다.
