# TaskContract v0.1

## 목적과 현재 상태

모든 Runtime은 역할과 도구가 달라도 동일한 구조화 결과를 반환해야 한다. Worker가 현재 직접 검증하는 권위 계약은 `src/worker/runtime.ts`의 `runtimeResultSchema`다.

`schemas/task-contract-v0.1.json`은 목표·정책·수락 조건·결과를 하나의 portable envelope로 표현한 설계 schema다. 현재 Runtime invocation에 그대로 적용되지는 않는다. Issue의 criterion ID·registry verifier·artifact provenance는 Runtime 출력 바깥에서 구현되었고, portable input/output schema와 version negotiation은 [로드맵의 TaskContract v1](ROADMAP.md#taskcontract-v1--부분-구현)에 남아 있다.

## 현재 Runtime 입력

HTTP Runtime은 다음 구조를 받는다. OpenAI/Codex Runtime은 같은 정보를 compile한 prompt와 adapter 설정으로 받는다.

```ts
interface RuntimeInvocation {
  prompt: string;
  agent: RuntimeAgent;
  task: unknown;
  wiki: unknown[];
  skills: unknown[];
}
```

- `prompt`: 회사 mission, 역할, 정책, 업무, 현재 criterion의 ID·설명·verifier key/config, 직전 checkpoint, Wiki, Skill, 출력 지침
- `agent`: runtime type, model, workspace, timeout, 예산, 허용 도구
- `task`: 현재 Issue를 Task 형태로 정규화한 객체 또는 Legacy Task
- `wiki`: 승인·범위·만료 필터를 통과한 문서
- `skills`: 직원에게 배정된 승인 Skill

## 현재 Runtime 출력

```json
{
  "summary": "이번 실행에서 확인된 결과",
  "taskPatch": {
    "status": "in_review",
    "nextAction": "Reviewer가 수락 조건별 근거를 재현한다"
  },
  "checkpoint": {
    "artifacts": ["/absolute/project/workspace/report.json"],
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

Codex CLI adapter는 모든 top-level 필드를 요구한다. Zod parser는 `taskPatch`, `checkpoint`, `memoryCandidates`를 선택 필드로 허용한다. Runtime 간 일관성을 위해 실제 adapter 구현은 빈 배열을 포함해 네 필드를 모두 반환해야 한다.

## Evidence gate와 Issue verifier 계약

Runtime이 `done` 또는 `in_review`를 요청해도 Worker는 직접 완료 처리하지 않는다.

1. Issue는 현재 `criteriaRevision`에 하나 이상의 구조화 criterion을 가져야 한다.
2. Runtime checkpoint가 존재하고 blocker가 비어 있어야 한다.
3. 각 criterion에는 source-controlled `verifierKey`가 있어야 한다. legacy 문자열 criterion은 자동 완료에 사용할 수 없다.
4. Worker가 현재 revision 전체를 하나의 batch로 재실행하고 모든 result를 `PASS`해야 한다.
5. `workspace.file.v1` artifact는 Project workspace가 있으면 그것을, 없으면 Issue 담당 Agent workspace(없으면 slug 기반 기본 workspace)를 쓰는 유효 실행 workspace 내부의 일반 파일이어야 하며 `realpath`, 크기 상한, SHA-256을 통과해야 한다. symlink는 완료 근거로 허용하지 않는다.
6. command verifier는 고정 argv·정리된 환경·timeout·출력 상한으로 실행되며 criterion Runtime/API 입력의 문자열, artifact 경로, command, argv, env를 입력으로 받지 않는다. command cwd는 위 유효 실행 workspace이며, Project `workspacePath`는 별도 API 정책 입력으로 현재 root allowlist가 없다.

모두 만족하면 Issue는 `in_review`, 하나라도 실패하면 `blocked`가 된다. HTTPS URL과 `checkpoint.verification` 문자열은 checkpoint 기록에는 허용되지만 자동 review 근거로 사용할 수 없다. Runtime의 `done` 요청도 직접 저장되지 않고 `in_review` 후보로만 처리된다. Issue별 Approval 모델은 아직 없으므로 Runtime의 `needs_approval` 요청은 `blocked`로 저장한다.

최종 `done`은 Reviewer Worker가 현재 revision·`statusVersion`·registry digest용 batch를 별도로 재실행해 PASS한 뒤, 활성 Reviewer agent ID, review comment, 현재 `statusVersion`을 받는 `POST /api/issues/:id/review`의 `approve` 결정으로만 전환된다. `reject` 결정 또는 정상 결과 Reviewer batch 실패는 `blocked`로 전환된다. Runtime/DB 오류로 Reviewer batch를 저장하지 못하면 Issue는 `in_review`에 남고 Reviewer run이 `error`가 되므로 운영자가 복구해야 한다. 이 Reviewer ID 검사는 현재 감사·workflow 분리용일 뿐 인증된 caller identity가 아니므로 RBAC는 아직 구현되지 않았다.

`checkpoint.verification`과 `checkpoint.artifacts`는 사람에게 보여 주는 관찰 메모/참조다. artifact 문자열 자체에는 containment나 hash가 강제되지 않으며, 해당 보장은 `workspace.file.v1`의 `verifierConfig.artifactPath`에만 적용된다. 권위 있는 PASS/FAIL, exit code, duration, artifact hash, environment/workspace/contract/registry fingerprint는 verifier batch/result에만 저장한다. 현재 source-controlled command가 Agent write workspace의 package script를 실행할 수 있으므로, 읽기 전용 verifier image와 immutable evidence store는 아직 남은 강화 항목이다.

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
- [ ] 로컬 artifact를 유효 실행 workspace 밖에 만들지 않는다.
- [ ] blocker가 있으면 완료 후보(`done`, `in_review`)를 요청하지 않는다.
- [ ] contract test와 evidence gate test를 통과한다.
