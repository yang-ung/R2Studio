# TaskContract v0.1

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

- `prompt`: 회사 mission, 역할, 정책, 업무, 현재 criterion의 ID·설명·verifier key/config, 실행 계약의 scope·위험·budget·stop condition·rollback·escalation, 직전 checkpoint, Wiki, Skill, 출력 지침
- `agent`: runtime type, model, logical workspace reference와 canonical workspace path, timeout, 예산, 허용 도구. Issue Builder에는 계약 `allowedTools`만 남긴 유효 도구 집합과 `min(Agent maxRuntimeSeconds, contract maxRuntimeSeconds)` timeout이 전달된다. raw legacy `workspace_path`만 가진 Agent는 Runtime으로 전달되지 않는다. `codex_cli` runner payload는 id/slug/name/role/model/허용 도구/timeout, logical workspace, redacted prompt로 더 축소하며 canonical path, Codex home, `task`/Wiki/Skill 원문은 보내지 않는다.
- `task`: 현재 Issue를 Task 형태로 정규화한 객체 또는 Legacy Task
- `wiki`: 승인·범위·만료 필터를 통과한 문서
- `skills`: 직원에게 배정된 승인 Skill

## Issue 실행 계약과 checkout

새 Issue는 구조화된 `executionContract`와 함께 생성된다. 계약은 scope include/exclude/summary, `filesystem | git | test | web`의 허용 도구, `low | medium | high` risk class, 반복·Runtime 시간·예약 비용·실패·외부 action 상한, 필수 stop flag, rollback plan, escalation owner를 포함한다. API는 SHA-256 digest를 가진 새 revision snapshot을 보존하며, 계약 갱신은 실행 중이 아닌 `todo`·`blocked`·`failed` 상태에서만 새 revision을 만든다. 기존 Issue에 revision이 없거나 저장 snapshot의 digest가 맞지 않으면 checkout은 fail-closed로 `blocked`된다. API Bearer principal의 company/role 검사는 적용되지만 DB-level 계약 write 권한 분리(RLS/service role)는 P0-3b 범위다.

Builder는 Runtime 전에 다음을 검사한다: 계약 누락 또는 무결성 실패, 계약 도구가 Agent 정책의 부분집합이 아닌 경우, `high` risk, `web` 도구와 `maxExternalActions: 0`의 조합, `maxExternalActions > 0`, 같은 Issue·계약 revision의 반복·실패·예약 비용 상한, Agent 월 예산, Codex 또는 command verifier가 필요할 때 `R2STUDIO_RUNNER_URL`/`R2STUDIO_RUNNER_TOKEN` 부재. 이 경우 Runtime 호출과 비용 예약을 하지 않는다. 고위험·web·외부 action 계약은 Reviewer verifier도 시작하지 않는다. Issue Approval과 외부 action accounting이 아직 없으므로, 그러한 계약은 자동 실행할 수 없다.

계약 scope와 stop condition은 Runtime prompt와 checkpoint의 정책 지침이다. `includePaths`/`excludePaths` 입력은 workspace 기준 상대 경로로 검증된다. 별도로 Worker는 Project/Agent의 `{ rootKey, relativePath }`를 `R2STUDIO_WORKSPACE_ROOTS_JSON` 아래 canonical directory로 해석해 raw absolute path·traversal·symlink escape를 거부한다. 그러나 scope 자체가 Runtime의 filesystem syscall, 파일 변경, DNS/network 접근을 OS 수준에서 containment하지는 않는다. 도구 집합과 timeout은 Worker가 Runtime invocation에 전달하는 값을 실제로 축소하지만, 외부 action adapter, credential 권한, 전면적인 OS sandbox를 대체하지 않는다.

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

Codex runner adapter는 모든 top-level 필드를 요구한다. Zod parser는 `taskPatch`, `checkpoint`, `memoryCandidates`를 선택 필드로 허용한다. Runtime 간 일관성을 위해 실제 adapter 구현은 빈 배열을 포함해 네 필드를 모두 반환해야 한다.

## Evidence gate와 Issue verifier 계약

Runtime이 `done` 또는 `in_review`를 요청해도 Worker는 직접 완료 처리하지 않는다.

1. Issue는 무결성이 확인된 현재 실행 계약 revision/digest와 하나 이상의 구조화 criterion을 가져야 한다.
2. Runtime checkpoint가 존재하고 blocker가 비어 있어야 한다.
3. 각 criterion에는 source-controlled `verifierKey`가 있어야 한다. legacy 문자열 criterion은 자동 완료에 사용할 수 없다.
4. Worker가 현재 criterion revision과 실행 계약 revision/digest 전체를 하나의 batch로 재실행하고 모든 result를 `PASS`해야 한다.
5. `workspace.file.v1` artifact는 Project logical workspace가 있으면 그것을, 없으면 Issue 담당 Agent workspace(없으면 `agents/<slug>/workspace`)를 쓰는 유효 실행 workspace의 sanitized runner stage 안 일반 파일이어야 한다. Worker는 논리 workspace·sanitized tree fingerprint·고정 `workspace.file.v1` key/digest·안전한 상대 `artifactPath`를 보내며 artifact metadata·`realpath`·manifest SHA-256은 만들지 않는다. Worker의 batch 전후 source fingerprint에는 tree 파일 streaming read가 남아 있다. runner는 fingerprint와 definition digest가 일치할 때만 `realpath`, 일반 파일, 10 MiB 상한, streaming SHA-256을 확인해 manifest를 반환한다. workspace root containment와 artifact symlink 검사는 fail-closed이고, `pass`에는 요청한 `artifactPath`와 정확히 일치하며 raw stage 경로 대신 논리 상대 경로 기반 hash가 있는 artifact가 반드시 포함되어야 한다. 공유 writable source와 static stage 사이의 TOCTOU 및 immutable evidence 부재는 physical runner isolation 전에는 완전히 막지 못한다.
6. command verifier는 Worker가 직접 실행하지 않는다. Worker는 source-controlled verifier key/digest/exact timeout, logical workspace, 제외 규칙과 executable bit을 포함한 sanitized workspace content fingerprint만 trusted runner에 전달하며 command criterion은 Runtime/API 입력의 문자열, command, argv, env를 입력으로 받지 않는다. file criterion의 `artifactPath`도 Runtime 입력이 아니라 source-controlled config에서만 온다. runner stage가 이 fingerprint와 다르면 command child를 실행하거나 file artifact를 열지 않는다. command 결과는 `pass=exit 0`, `fail=nonzero exit`, `timeout/error=null exit` 불변식과 output excerpt 상한을 통과해야 한다.

모두 만족하면 Issue는 `in_review`, 하나라도 실패하면 `blocked`가 된다. HTTPS URL과 `checkpoint.verification` 문자열은 checkpoint 기록에는 허용되지만 자동 review 근거로 사용할 수 없다. Runtime의 `done` 요청도 직접 저장되지 않고 `in_review` 후보로만 처리된다. Issue별 Approval 모델은 아직 없으므로 Runtime의 `needs_approval` 요청은 `blocked`로 저장한다.

최종 `done`은 Reviewer Worker가 현재 criterion revision·실행 계약 revision/digest·`statusVersion`·registry digest용 batch를 별도로 재실행해 PASS한 뒤, 현재 `statusVersion`과 review comment를 받는 `POST /api/issues/:id/review`의 `approve` 결정으로만 전환된다. 호출자는 같은 회사의 인증된 `owner` 또는 `reviewer` membership이어야 한다. `reject` 결정 또는 정상 결과 Reviewer batch 실패는 `blocked`로 전환된다. Runtime/DB 오류로 Reviewer batch를 저장하지 못하면 Issue는 `in_review`에 남고 Reviewer run이 `failed` 또는 lease 충돌 시 `superseded`가 되므로 운영자가 복구해야 한다. 이 API RBAC는 application level이며 OIDC, Worker service identity, PostgreSQL RLS/service role은 아직 없다.

`checkpoint.verification`과 `checkpoint.artifacts`는 사람에게 보여 주는 관찰 메모/참조다. Runtime 결과 parser는 artifact에 허용 workspace 기준 상대 경로 또는 credential·query·fragment 없는 HTTPS URL만 허용하고 절대 경로, 상위 경로, 역슬래시를 거부한다. 그렇더라도 이 목록 자체에는 containment, 존재성, hash가 강제되지 않으며 해당 보장은 `workspace.file.v1`의 `verifierConfig.artifactPath`와 runner artifact manifest에만 적용된다. 권위 있는 PASS/FAIL, exit code, duration, artifact hash, environment/workspace fingerprint, criterion contract fingerprint, 실행 계약 revision/digest, registry fingerprint는 verifier batch/result에만 저장한다. 등록 verifier가 하나라도 있는 batch의 workspace fingerprint는 포함된 sanitized tree content hash이며 Worker가 batch 전후 값이 다르면 PASS를 무효화한다. runner stage 불일치도 PASS가 아닌 오류다. excluded file 변경과 batch 뒤 변경은 이 확인 범위 밖이며 어느 값도 immutable evidence store를 대체하지 않는다.

## Runtime transport와 redaction

HTTP Runtime은 `LLM_RUNTIME_URL`의 origin이 `R2STUDIO_HTTP_RUNTIME_ORIGINS`의 canonical exact HTTPS origin JSON 배열에 있을 때만 선택된다. 빈 allowlist, non-HTTPS URL, userinfo, fragment, IP literal, loopback host, allowlist 밖 origin은 fail-closed하며 fetch redirect도 허용하지 않는다. 이는 DNS-aware egress firewall이 아니다.

Codex와 등록 verifier는 `R2STUDIO_RUNNER_URL`의 `POST /v1/jobs`를 사용한다. Worker는 checkout 전에 같은 bearer token으로 `GET /v1/health`를 호출해 `version: 1`, `ready: true`, 필요한 operation capability와 registry digest를 확인한다. URL/token 부재, HTTP 오류, malformed health, `ready=false`, capability/digest 부재·불일치는 heartbeat run·lease·비용 예약 전에 `isolated_runner_unavailable`으로 차단되며 direct execution fallback은 없다. URL과 token이 모두 구성된 Worker는 scheduler 시작 전에 bounded ready wait를 수행하고 timeout이면 restart한다. 현재 bundled runner health는 `command_verifier`와 `workspace_file_verifier`를 광고하며 `codex`는 제공하지 않는다.

`command_verifier` payload는 `{ verifierKey, verifierDefinitionDigest, timeoutMs, workspaceFingerprint, workspace }` strict object다. `workspace_file_verifier` payload는 `{ verifierKey: "workspace.file.v1", verifierDefinitionDigest, artifactPath, workspaceFingerprint, workspace }` strict object이며 artifact path의 absolute·상위·`.`·빈 segment·역슬래시를 거부한다. runner는 request의 command/argv/env/raw path를 허용하지 않고 source-controlled registry의 fixed `npm.*` 또는 `workspace.file.v1` key, SHA-256 definition digest와 staged sanitized tree fingerprint를 대조한 뒤 command만 tmpfs snapshot에서 실행한다. file verifier는 같은 read-only stage에서만 artifact를 capture한다. raw source는 network 없는 trusted stager가 stage 발행에 읽고 Worker는 논리 workspace 검증·batch 전후 tree fingerprint 계산에만 읽으며 runner는 stage만 받는다. stage가 자동 갱신되지 않아 포함된 sanitized tree 변경 뒤 operator 재stage가 필요하며, stale stage는 error가 된다. snapshot과 runner process가 physical sandbox·immutable evidence를 제공하는 것은 아니다. `codex` health capability와 job별 container/network/credential boundary는 아직 없다.

Worker는 prompt, Runtime 결과, checkpoint/audit payload, verifier output excerpt에 best-effort redaction을 적용한다. Runtime은 이를 비밀 전달 허가로 해석하면 안 되며, credential·secret·private reasoning을 반환하거나 workspace artifact에 기록해서는 안 된다. arbitrary encoding과 artifact 내부 비밀을 완전하게 탐지하는 기능은 아직 없다.

## 기억 후보

- title, claim, evidence, reuse condition이 모두 있어야 한다.
- Worker는 confidence 0.8 미만 후보를 저장하지 않는다.
- 저장된 후보도 `pending`이며 사람 승인 전에는 Wiki로 사용하지 않는다.
- 승인 시 `approved_agent` provenance의 Wiki 문서가 생성된다.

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
