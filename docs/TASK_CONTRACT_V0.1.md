# TaskContract v0.1

## 목적과 현재 상태

모든 Runtime은 역할과 도구가 달라도 동일한 구조화 결과를 반환해야 한다. Worker가 현재 직접 검증하는 권위 계약은 `src/worker/runtime.ts`의 `runtimeResultSchema`다.

`schemas/task-contract-v0.1.json`은 목표·정책·수락 조건·결과를 하나의 portable envelope로 표현한 설계 schema다. 현재 Runtime invocation에 그대로 적용되지는 않는다. 이 차이는 숨기지 않으며 [로드맵의 TaskContract v1](ROADMAP.md#taskcontract-v1--부분-구현)에서 입력/출력 schema, criterion ID, artifact provenance를 통합한다.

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

- `prompt`: 회사 mission, 역할, 정책, 업무, 직전 checkpoint, Wiki, Skill, 출력 지침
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

## Evidence gate

Runtime이 `done` 또는 `in_review`를 요청해도 Worker는 직접 완료 처리하지 않는다.

1. Issue는 하나 이상의 수락 조건을 가져야 한다.
2. blocker가 없어야 한다.
3. artifact가 하나 이상이어야 한다.
4. verification 수가 수락 조건 수 이상이어야 한다.
5. 자동 review artifact는 절대 로컬 파일 경로여야 한다.
6. 로컬 파일은 유효 실행 workspace(`project.workspace_path ?? agent.workspace_path`) 내부의 `realpath`에 실제 파일로 존재해야 한다. workspace 안의 symlink가 밖을 가리키면 거부한다.

모두 만족하면 Issue는 `in_review`, 하나라도 실패하면 `blocked`가 된다. HTTPS URL은 checkpoint에 기록할 수 있지만 존재·내용·불변성을 현재 독립 검증하지 못하므로 자동 review 근거로 사용할 수 없다. Runtime의 `done` 요청도 직접 저장되지 않고 `in_review` 후보로만 처리된다. Issue별 Approval 모델은 아직 없으므로 Runtime의 `needs_approval` 요청은 `blocked`로 저장한다.

최종 `done`은 활성 Reviewer agent ID, review comment, 현재 `statusVersion`을 요구하는 `POST /api/issues/:id/review`의 `approve` 결정으로만 전환된다. `reject` 결정은 `blocked`로 전환된다. 이 Reviewer ID 검사는 현재 감사·workflow 분리용일 뿐 인증된 caller identity가 아니므로, 독립 verifier 재실행과 RBAC는 아직 구현되지 않았다.

현재 gate는 verification 문장과 개별 수락 조건의 의미적 대응을 검증하지 않는다. TaskContract v1에서는 criterion ID 기반 연결로 강화한다.

## 기억 후보

- title, claim, evidence, reuse condition이 모두 있어야 한다.
- Worker는 confidence 0.8 미만 후보를 저장하지 않는다.
- 저장된 후보도 `pending`이며 사람 승인 전에는 Wiki로 사용하지 않는다.
- 승인 시 `approved_agent` provenance의 Wiki 문서가 생성된다.

## Runtime 구현 체크리스트

- [ ] timeout과 cancellation을 준수한다.
- [ ] JSON 외 부가 text를 반환하지 않는다.
- [ ] 알 수 없는 필드를 추가하지 않는다.
- [ ] 실제 관찰만 verification으로 기록한다.
- [ ] 비밀, credential, 비공개 추론을 출력하지 않는다.
- [ ] 로컬 artifact를 유효 실행 workspace 밖에 만들지 않는다.
- [ ] blocker가 있으면 완료 후보(`done`, `in_review`)를 요청하지 않는다.
- [ ] contract test와 evidence gate test를 통과한다.
