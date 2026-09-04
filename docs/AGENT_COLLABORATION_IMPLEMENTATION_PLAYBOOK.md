# R2Studio 에이전트 협업 구현 플레이북

## 0. 문서 상태

| 항목 | 값 |
|---|---|
| 작성일 | 2026-09-03 KST |
| 기준 revision | `1a26268` |
| 선행 설계 | `docs/AGENT_COLLABORATION_OPERATING_PLAN.md` |
| 실행 규약 | `docs/LOOP_ENGINEERING.md` |
| 현재 구현 상태 | 이 문서의 신규 기능은 아직 구현하지 않음 |
| 문서 목적 | 저비용 구현 Agent가 추가 설계 판단 없이 한 작업 카드씩 구현·검증·인계하도록 작업, 계약, 파일, 명령, 중단 조건을 고정 |

이 문서는 상위 설계를 대체하지 않는다. 충돌 시 권위 순서는 다음과 같다.

1. `AGENTS.md`와 `docs/LOOP_ENGINEERING.md`
2. `docs/AGENT_COLLABORATION_OPERATING_PLAN.md`
3. 이 플레이북
4. 각 작업의 checkpoint

구현 Agent는 이 문서 전체를 한 번에 구현하지 않는다. 반드시 §9의 정규 dispatch 순서와 work order에 따라 §8의 **한 작업 카드만** 수행하고 `in_review`에서 멈춘다. §8의 카드 배치는 설명 grouping이며 실행 순서를 뜻하지 않는다.

## 1. 구현 Agent에게 그대로 전달할 실행 프롬프트

아래 프롬프트에서 `<WORK_ITEM_ID>`와 `<WORK_ORDER_PATH>`를 dispatcher가 실제 값으로 바꾼다. work order의 deadline/budget envelope를 강제할 수 없으면 Agent를 dispatch하지 않는다.

```text
R2Studio 저장소에서 <WORK_ITEM_ID> 한 건만 구현하라.

실행 계약: <WORK_ORDER_PATH>의 JSON을 먼저 검증하고 그 값만 사용한다.

필독 순서:
1. AGENTS.md
2. docs/LOOP_ENGINEERING.md 전체
3. docs/AGENT_COLLABORATION_OPERATING_PLAN.md의 해당 Issue와 단계
4. docs/AGENT_COLLABORATION_IMPLEMENTATION_PLAYBOOK.md 전체, 특히 <WORK_ITEM_ID>
5. 직전 작업 checkpoint

규칙:
- 현재 작업 카드의 허용 파일만 수정한다. 다른 파일이 꼭 필요하면 코드를 바꾸지 말고 blocked checkpoint로 인계한다.
- work order의 base/doc/predecessor/review/gate hash가 현재 파일과 다르면 blocked/card_superseded로 멈춘다.
- 기존 사용자 변경과 untracked runtime/output 파일을 수정·삭제·포함하지 않는다.
- 먼저 현재 구현과 실제 verifier를 관찰한다. 이미 수락 조건을 만족하면 불필요한 재작성 없이 증거만 남긴다.
- 한 반복에서 수락 조건 하나만 해결한다. 같은 실패가 두 번 반복되면 접근을 한 번 바꾸고, 세 번째에도 실패하면 blocked로 멈춘다.
- migration은 번호와 이름을 바꾸지 않고 파일 단위 transaction 규칙을 지킨다. destructive backfill, 추정 provenance, 테스트용 production bypass를 만들지 않는다.
- 테스트를 skip, retry, sleep 연장, assertion 완화로 통과시키지 않는다.
- 코드 변경과 같은 작업에서 지정 문서를 갱신한다.
- 외부 발송, 배포, 결제, 삭제, 권한 변경은 실행하지 말고 needs_approval로 인계한다.
- 모든 수락 조건의 재현 가능한 근거가 있을 때만 in_review로 인계한다. done이라고 선언하지 않는다.

종료 출력:
- 변경 파일
- 수락 조건별 verifier와 결과
- 생성 artifact/checkpoint 경로
- 남은 blocker와 다음 작업 ID
- git diff --check 결과
- git status --short 결과
```

Reviewer에게는 다음 프롬프트를 사용한다.

```text
R2Studio의 <WORK_ITEM_ID> 구현을 독립 검토하라. 코드는 수정하지 마라.
작업 카드의 수락 조건을 각각 실제 명령, DB query, API 호출 또는 브라우저 assertion에 대응시켜 검증하라.
구현자의 자기보고나 checkpoint 문구를 증거로 인정하지 마라.
회귀, tenant/RLS, CAS, provenance, idempotency, fail-closed, cleanup, skip 0을 확인하라.
결과는 PASS 또는 FAIL로 판정하고, FAIL이면 재현 명령과 정확한 파일/행을 기록하라.
PASS여도 done으로 바꾸지 말고 사람 승인 대상으로 인계하라.
```

## 2. 실행 제어 규약

### 2.1 시작 전 고정 절차

모든 작업은 아래 순서로 시작한다.

```bash
pwd
git rev-parse --show-toplevel
git rev-parse HEAD
git branch --show-current
git status --short
git diff --name-only
git diff --cached --name-only
shasum -a 256 AGENTS.md docs/LOOP_ENGINEERING.md docs/AGENT_COLLABORATION_OPERATING_PLAN.md docs/AGENT_COLLABORATION_IMPLEMENTATION_PLAYBOOK.md
```

dispatcher는 `output/collaboration/work-orders/<WORK_ITEM_ID>.json`을 만들고 그 absolute path를 `<WORK_ORDER_PATH>`로 넘긴다. JSON은 추가 key를 금지하며 다음 필드를 모두 가진다.

```json
{
  "schemaVersion": 1,
  "workItemId": "COL-001A",
  "implementationPrincipalId": "dispatcher가 발급한 stable principal ID",
  "implementationModel": "실행 모델의 exact provider/model ID",
  "bootstrapContract": false,
  "dispatcherAttestation": {
    "path": "output/collaboration/dispatcher-attestations/<UUID>.json",
    "sha256": "64자리 hex"
  },
  "baseRevision": "40자리 git SHA",
  "documentSha256": {
    "AGENTS.md": "64자리 hex",
    "docs/LOOP_ENGINEERING.md": "64자리 hex",
    "docs/AGENT_COLLABORATION_OPERATING_PLAN.md": "64자리 hex",
    "docs/AGENT_COLLABORATION_IMPLEMENTATION_PLAYBOOK.md": "64자리 hex"
  },
  "predecessors": [
    {
      "workItemId": "OBS-000C5",
      "checkpointPath": "상대 경로",
      "checkpointSha256": "64자리 hex",
      "reviewReceiptPath": "상대 경로",
      "reviewReceiptSha256": "64자리 hex"
    }
  ],
  "gateReceipts": [
    { "gateId": "G0", "path": "상대 경로", "sha256": "64자리 hex" }
  ],
  "approvalReceipts": [
    { "approvalType": "owner_policy", "path": "상대 경로", "sha256": "64자리 hex" }
  ],
  "deadlineAt": "RFC3339",
  "budgetEnvelopeId": "dispatcher opaque ID",
  "budget": {
    "maxIterations": 6,
    "maxRuntimeSeconds": 3600,
    "maxCostCents": 300,
    "maxFailures": 3,
    "maxExternalActions": 0
  },
  "allowedFiles": ["카드의 정확한 repository-relative path"],
  "allowedDirtyPaths": [
    {
      "path": "dispatch 전부터 존재한 repository-relative path",
      "kind": "file",
      "porcelainStatus": " M",
      "sha256": "64자리 hex 또는 null",
      "manifestSha256": null
    }
  ]
}
```

`allowedDirtyPaths` entry는 `path`, `kind=file|directory`, `porcelainStatus`, `sha256`, `manifestSha256` 다섯 key를 모두 가진다. file은 dispatch 시점 `git status --porcelain=v1 --untracked-files=all`의 정확한 2-byte XY status와 현재 bytes SHA-256을 기록하고, 삭제된 file만 `sha256=null`이다. directory는 `porcelainStatus=null`, `sha256=null`이며 모든 descendant의 `<XY>\0<path>\0<regular|symlink|deleted>\0<content-or-link-target-sha256|->\n`을 path byte sort한 manifest의 SHA-256을 `manifestSha256`에 기록한다. directory entry는 glob이 아니며 manifest에 없는 새 descendant도 변경으로 판정한다. 실행 전후 같은 알고리즘으로 재계산해 한 byte라도 다르면 카드 변경과 무관하게 `blocked/user_dirty_state_changed`다.

`allowedFiles`는 commit 후보인 repository source/test/document 경로만 담는다. 실행 Agent에게는 예외적으로 자신의 `output/collaboration/implementation/<WORK_ITEM_ID>/<UTC_TIMESTAMP>/` 신규 directory에 receipt/checkpoint/log를 쓸 수 있지만, 기존 `output/` descendant를 수정·삭제하거나 이 경로를 stage/commit/`changedFiles`에 넣을 수 없다. Reviewer와 gate Reviewer도 각각 자신의 신규 review/gate directory만 같은 예외을 가진다. dispatcher는 새 output directory의 parent가 기존 `allowedDirtyPaths` directory snapshot에 속해 있어도 해당 exact new directory만 post-run comparison에서 제외하고 다른 descendant는 계속 digest를 대조한다.

첫 카드는 세 receipt array가 모두 빈 배열이다. 나머지는 카드의 모든 direct dependency에 대한 `in_review` checkpoint+PASS review receipt, 요구되는 모든 gate receipt와 Owner/Curator/사람 승인 receipt를 각각 배열에 빠짐없이 pin한다. 단일 직전 카드만 기록해서 다른 dependency를 생략하면 invalid다. Agent는 work order 자체를 수정하지 않는다.

`BASE-000`과 `TEST-001A` work order만 schema file 생성 전 bootstrap 예외다. dispatcher가 이 절의 inline shape를 자체 validator로 검증한다. attestation과 work order가 서로의 완성 SHA를 포함하는 순환 digest는 금지하고 다음 6단계로 고정한다.

1. dispatcher는 모든 field를 채운 work order의 `dispatcherAttestation.sha256`만 64개 `0`으로 놓는다.
2. 그 object를 §7.3 canonical JSON 규칙으로 serialize한 SHA-256을 `workOrderContractSha256`로 계산한다.
3. attestation은 추가 key 없이 `schemaVersion=1`, `workOrderPath`, `workOrderContractSha256`, `validatorSourcePath`, `validatorSourceSha256`, `validationResult=pass|fail`, `dispatcherPrincipal`, `startedAt`, `finishedAt`을 담는다. bootstrap 두 카드에서는 `validatorSourcePath=docs/AGENT_COLLABORATION_IMPLEMENTATION_PLAYBOOK.md`이고 SHA는 checkout의 이 파일 전체 raw bytes digest다. `TEST-001A`의 PASS review 뒤 생성되는 모든 work order, 즉 `SYS-001A`부터는 `validatorSourcePath=scripts/collaboration/work-order-validator.ts`이고 해당 checkout의 source bytes digest다.
4. attestation canonical bytes의 SHA-256을 계산해 최종 work order의 `dispatcherAttestation.sha256`에 넣고 두 파일을 write-once로 저장한다.
5. 실행 Agent는 attestation 실제 bytes SHA, 자신의 work order에서 attestation SHA를 64개 `0`으로 바꿔 재계산한 contract SHA, checkout 안 exact `validatorSourcePath`의 bytes SHA, `validationResult=pass`를 모두 대조한다. path가 없거나 repository 밖이거나 symlink면 실패다.
6. 두 파일의 임의 field가 다르거나 검증 후 수정되면 `blocked/dispatcher_attestation_mismatch`로 멈춘다.

이 방식은 attestation↔work-order 순환 해시를 만들지 않으면서 attestation SHA와 work order 계약 전체를 모두 pin한다. BASE Reviewer는 §2.4 inline review shape로 receipt를 만든다. `TEST-001A` 구현 종료 시에는 그 카드가 생성한 checkpoint/review/receipt schema와 known-answer validator로 자신의 checkpoint를 먼저 검증하고, 독립 Reviewer도 새 schema로 review receipt를 검증한다. `SYS-001A`부터는 `bootstrapContract=false`이며 schema validator를 반드시 사용하고 bootstrap 예외를 다시 사용할 수 없다.

판정 규칙:

- 저장소 root가 `/Users/yangd/Documents/ChatGPT/R2Studio`가 아니면 `blocked`.
- 기준 revision 이후 변경이 있으면 현재 변경을 폐기하지 않고, 작업 허용 파일과 겹치는지 먼저 판정한다.
- dispatcher는 위 네 문서 hash와 base commit을 카드에 기록한다. 실행 시 하나라도 다르면 `blocked/card_superseded`이며 실행 Agent가 새 hash를 채워 계속하지 않는다.
- 허용 파일과 기존 변경이 겹치면 임의 merge하지 않고 `blocked`.
- `output/`, `runtime/agents/`, `runtime/projects/`의 기존 untracked 항목은 사용자 소유로 간주하되, dispatcher가 위 file/directory snapshot과 digest를 work order에 고정해야 한다. 경로 문자열만 허용 목록에 넣는 것은 invalid다.
- 새 branch가 필요하면 `codex/<work-item-id-lowercase>`를 사용한다. branch 생성/commit이 사용자 workflow와 충돌하면 구현을 시작하지 않고 `blocked/worktree_policy`로 인계한다.

### 2.2 반복·비용 상한

| 항목 | 상한 |
|---|---:|
| 한 작업 카드의 구현 반복 | 6회 |
| 동일 failure fingerprint | 2회 뒤 접근 변경, 3회째 중단 |
| 한 카드에서 새 migration | 지정된 1개만 |
| 한 카드에서 신규 production module | 지정 파일 수 이내 |
| 한 카드에서 범위 밖 refactor | 0 |
| 자동 test retry | 0 |
| 운영 데이터 수동 수정 | 0 |

구현 Agent는 verifier 시간이 오래 걸려도 timeout을 임의로 늘리지 않는다. dispatcher는 카드 deadline과 아래 명령별 hard timeout 중 먼저 도달하는 시점에 process tree를 종료한다. 신규 script는 같은 값을 내부 timeout으로도 강제하고 timeout receipt를 남긴다.

| 명령 분류 | hard timeout |
|---|---:|
| 시작 절차, `git diff --check`, Compose config | 120초 |
| literal unit test 한 묶음 | 300초 |
| `npm run typecheck` | 600초 |
| `npm test`, `npm run build` | 각 900초 |
| integration, tenant integrity, Runner/quickstart/collaboration E2E | 각 1,800초 |
| telemetry, projection rebuild, UI E2E, degradation self-test | 각 1,800초 |
| PR stress, soak self-test | 각 1,500초 |
| calibration, holdout | 각 3,600초 |
| pilot report | 각 1,800초 |

nightly 2시간과 promotion 7일 soak는 구현 카드에서 실행하지 않는다. versioned scheduler job 자체가 각각 9,000초와 608,400초 hard timeout을 강제하며 별도 Owner 승인과 budget envelope를 요구한다.

카드별 실행 budget은 다음과 같다. 비용은 구현 모델 호출과 외부 provider 사용량의 합계다. dispatcher가 dispatch 전에 이 상한을 강제하고 `<BUDGET_ENVELOPE_ID>`를 발급한다. 구현 Agent는 숨겨진 모델 billing을 직접 추정하지 않으며, 관측 가능한 provider usage만 checkpoint에 기록한다. envelope가 없거나 만료됐으면 `blocked/budget_envelope_missing`이고, 정상 envelope가 있는 실행을 단순히 billing API가 보이지 않는다는 이유로 중단하지 않는다.

| 카드 종류 | maxIterations | maxRuntimeSeconds | maxCostCents | maxFailures | maxExternalActions |
|---|---:|---:|---:|---:|---:|
| `BASE-000` | 2 | 1,800 | 100 | 1 | 0 |
| 소형 pure/schema leaf | 3 | 2,400 | 150 | 2 | 0 |
| 소형 wiring/integration leaf | 4 | 3,600 | 250 | 2 | 0 |
| `SYS-*`, `TEST-*`, `OBS-*`, `COL-*` | 6 | 3,600 | 300 | 3 | 0 |
| `UX-*` | 6 | 5,400 | 400 | 3 | 0 |
| `EVAL-*` 구현 | 6 | 5,400 | 400 | 3 | 0 |
| `OPS-*` 구현 | 4 | 3,600 | 250 | 2 | 0 |
| `OPS-002A4` 승인된 deployment+activation | 1 | approval 유효 기간 이내 | Owner 승인값 | 1 | 4 |
| `OPS-003B` 승인된 degradation/reactivation drill | 1 | approval 유효 기간 이내 | Owner 승인값 | 1 | 4 |
| `G0..G7`, `G3A`, `G5A` 독립 gate review | 2 | 5,400 | 300 | 1 | 0 |
| `P3-RUN` | 1 | approval config의 7일+2시간 상한 | Owner 승인값 | 1 | 0 |
| `UX-GATE-HUMAN` | 1 | Owner 승인 study deadline | Owner 승인값 | 1 | 승인된 human trial 30 |

가장 구체적인 행이 우선한다.

- 소형 pure/schema leaf: `OBS-000B1`, `OBS-000C1`, `STORAGE-001A1`, `STORAGE-001A2`, `STORAGE-001A3`, `STORAGE-001A4`, `STORAGE-001B1`, `STORAGE-001B2`, `COL-004A1`, `COL-004A2`, `COL-006A`, `COL-006B`, `COL-007A`, `COL-007B`, `OBS-001A1`, `OBS-002A`, `OBS-002B`, `OPS-001A1`.
- 소형 wiring/integration leaf: `OBS-000B2`, `OBS-000B3`, `OBS-000C2`, `OBS-000C3`, `OBS-000C4`, `OBS-000C5`, `STORAGE-001A5`, `STORAGE-001B3`, `STORAGE-001B4`, `COL-004A3`, `COL-006C`, `COL-006D`, `COL-006E`, `COL-007C`, `COL-007D`, `OBS-001A2`, `OBS-001A3`, `OBS-001A4`, `OBS-001A5`, `OBS-002C`, `OBS-002D`, `OBS-002E`, `OPS-001A2`, `OPS-001A3`.

범위 미분류 또는 두 목록에 동시 포함된 ID는 invalid work order이며 dispatcher가 임의로 상한을 고르지 않는다.

stress/soak/benchmark/pilot의 실제 실행 시간과 provider 비용은 이 구현 budget에 포함하지 않는다. 해당 실행은 versioned config의 별도 hard budget과 Owner 승인 없이는 시작하지 않는다.

### 2.3 공통 완료 gate

모든 코드 카드:

```bash
npm run typecheck
npm test
npm run build
docker compose config --quiet
docker compose --profile runner config --quiet
git diff --check
```

DB, API 또는 Worker 변경 카드(`TEST-001A` 완료 후에만 시작 가능):

```bash
npm run test:integration
```

`TEST-001A` 이후의 DB/API/Worker 카드에는 다음도 추가한다. 두 명령 모두 동일한 test-owned stack 안에서 실행되며 host 기본 DSN을 사용하지 않는다.

```bash
npm run test:integration:collaboration
npm run test:tenant-reference-integrity
```

판정은 exit code 0, FAIL 0, `skip 0`이다. 현재 `test:integration`이 환경 부재로 skip되면 PASS가 아니라 `blocked`다. 카드 전용 명령은 §8에 별도로 적는다.

카드의 targeted verifier 실행법은 고정한다.

- 변경 허용 목록에서 현재 카드가 소유한 경로 중 suffix가 `.test.ts`이고 `test/integration/`, `test/e2e/` 밖인 파일을 `npx tsx --test <각 literal path>` 한 번에 전달한다. root와 `test/fixtures/` 모두 포함하며 glob을 쓰지 않는다.
- `test/integration/` 파일이 하나라도 있으면 unit 뒤 `npm run test:integration:collaboration` 전체를 실행한다. test-name filter로 다른 case를 숨기지 않는다.
- Runner 변경이면 `npm run test:e2e:runner`, harness/quickstart/collaboration/UI/eval 카드는 카드에 적힌 전용 npm 명령을 추가한다.
- verifier bullet에 쉼표로 적힌 각 fixture는 독립 top-level test가 되어야 한다. receipt의 assertion 수가 fixture 수보다 작으면 FAIL이다.
- 명령이 아직 등록되지 않은 소유 카드에서는 먼저 literal `npx tsx` 명령으로 targeted test를 통과시키고, 같은 카드에서 npm script 등록 후 npm 명령을 다시 실행한다.

### 2.4 checkpoint 위치와 형식

작업 결과는 `output/collaboration/implementation/<WORK_ITEM_ID>/<UTC_TIMESTAMP>/checkpoint.json`과 같은 directory의 `summary.md`에 남긴다. `output/`은 commit하지 않는다.

`checkpoint.json`의 필수 shape:

```json
{
  "schemaVersion": 1,
  "workItemId": "COL-001A",
  "implementationPrincipalId": "work order와 같은 stable principal ID",
  "implementationModel": "work order와 같은 exact provider/model ID",
  "baseRevision": "40자리 git SHA",
  "resultRevision": "40자리 git SHA",
  "resultTreeSha256": "changedFiles의 path/NUL/blobSha256/newline manifest digest",
  "status": "in_review",
  "startedAt": "RFC3339",
  "finishedAt": "RFC3339",
  "changedFiles": [
    { "path": "repository-relative path", "sha256": "64자리 hex" }
  ],
  "acceptanceCriteria": [
    {
      "id": "COL-001A-AC1",
      "verifier": "실행한 정확한 명령",
      "exitCode": 0,
      "evidence": "artifact 상대 경로",
      "result": "pass"
    }
  ],
  "testSummary": {
    "assertions": 0,
    "passed": 0,
    "failed": 0,
    "skipped": 0
  },
  "remainingBlockers": [],
  "nextWorkItemId": "STORAGE-001A1"
}
```

각 §8 카드의 `수락 <WORK_ITEM_ID>-ACn` label은 checkpoint와 review receipt의 유일한 criteria ID다. 한 label 안의 쉼표로 나뉜 조건은 모두 필요한 conjunctive subassertion이며 receipt가 subassertion별 실제/기대값을 기록한다. 조건을 임의로 쪼개 새 ID를 만들거나 일부만 PASS 처리하지 않는다. 카드의 `verifier`에 적힌 명령과 fixture 전체가 해당 label에 1:1로 결속된다.

허용 `status`는 `in_review | blocked | needs_approval`뿐이다. `done`은 구현 Agent가 기록하지 않는다.

구현 카드의 `in_review`는 카드 변경만 포함한 commit이 존재할 때만 허용하며 `resultRevision`은 그 commit SHA다. §8에 `변경 허용: 없음`이라고 적힌 실행-only 카드는 유일한 예외로 0 commit, `resultRevision=baseRevision`, 빈 changedFiles와 empty-bytes SHA-256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`를 허용하고 machine receipt digest를 review한다. blocked/needs_approval에서 변경이 없다면 같은 형식을 쓴다. `resultTreeSha256`은 changedFiles를 path byte sort한 뒤 `<path>\0<file-sha256>\n` bytes로 만들어 SHA-256한다. Reviewer와 다음 work order는 commit/tree 또는 실행-only receipt digest를 대조한다.

독립 Reviewer는 `output/collaboration/reviews/<WORK_ITEM_ID>/<RESULT_REVISION>/review-receipt.json`을 남긴다. 필수 field는 `schemaVersion=1`, `workItemId`, `baseRevision`, `resultRevision`, `implementationPrincipalId`, `implementationModel`, `reviewerPrincipalId`, `reviewerModel`, `implementationCheckpointPath/Sha256`, `startedAt`, `finishedAt`, `criteria[] { id, verifier, exitCode, evidencePath, evidenceSha256, result=pass|fail }`, `securityChecks { tenantRls, cas, provenance, idempotency, failClosed, cleanup, skipZero }`, `result=pass|fail`이다. 두 principal/model field는 work order와 checkpoint/실제 review execution metadata에 각각 일치해야 하고 `reviewerPrincipalId != implementationPrincipalId`여야 한다. 각 security check 값은 `{ result: pass|fail|not_applicable, reason, evidencePath?, evidenceSha256? }`다. `not_applicable`은 변경 파일과 수락 조건상 해당 concern이 없음을 path/source scan으로 증명한 경우만 허용하고 reason을 비울 수 없다. 모든 criteria가 pass이고 security check가 pass 또는 정당화된 not_applicable이며 fail이 0일 때만 top-level pass다.

gate Reviewer는 `output/collaboration/gates/<GATE_ID>/<UTC_TIMESTAMP>/gate-receipt.json`을 남긴다. 필수 field는 `schemaVersion=1`, `gateId`, `baseRevision`, `resultRevision`, `gateReviewerPrincipalId`, `gateReviewerModel`, `includedWorkItems[] { workItemId, checkpointSha256, reviewReceiptSha256 }`, `machineReceipts[] { path, sha256 }`, `migrationRange`, `schemaManifestSha256`, `startedAt`, `finishedAt`, `criteria[]`, `result=pass|fail`이다. gate reviewer principal은 포함된 어떤 implementation principal과도 달라야 하며 모든 linked review receipt의 독립성 조건을 다시 검증한다. 다음 Wave 첫 work order는 이 digest를 pin한다. review/gate receipt는 구현 Agent의 자체 생성물이 아니며 해당 구현 commit에 포함하지 않는다.

### 2.5 commit 규칙

- 한 작업 카드 = 정확히 0 또는 1 commit. 구현 `in_review`는 1, 명시된 실행-only 카드와 코드 변경 없는 blocked/needs_approval은 0이다.
- 검증 순서는 고정한다. `(1)` dispatch snapshot과 기존 targeted test 관찰, `(2)` 구현, `(3)` 변경 working tree에서 카드 targeted verifier와 공통 gate 전부 PASS, `(4)` 허용 파일만 stage해 카드 commit 1개 생성, `(5)` 그 commit의 clean HEAD에서 같은 targeted verifier와 공통 gate 전부 다시 실행해 `gitRevision=resultRevision`인 최종 receipt 생성, `(6)` tracked source 변경 0과 allowedDirtyPaths digest 불변 확인, `(7)` checkpoint 작성 순서다. commit 전 receipt는 진단 자료일 뿐 review 증거가 아니다. post-commit verifier가 실패하거나 tracked file을 생성하면 in_review로 인계하지 않고 blocked로 멈춘다.
- commit 전후 `git status --short --untracked-files=all`, `git diff --name-only`, `git diff --cached --name-only`, `git diff --name-only <baseRevision>...HEAD`를 모두 수집한다. 새 untracked file을 포함한 카드 변경 경로가 허용 파일의 부분집합이고, work order의 기존 `allowedDirtyPaths` file SHA 또는 directory manifest SHA가 동일한지 확인한다.
- migration, 구현, 해당 테스트, 해당 문서는 같은 commit에 둔다.
- generated build output, `.env`, secret, `output/`, runtime workspace는 commit하지 않는다.
- 권장 제목: `<type>(collaboration): <WORK_ITEM_ID> <한글 요약>`.
- 단계 gate review가 끝나기 전 squash, rebase, push, deploy를 하지 않는다.

### 2.6 approval receipt 계약

`schemas/collaboration-approval-receipt-v1.json`은 additionalProperties=false인 strict discriminated union이다. 모든 approval은 다음 common field를 가진다.

```text
schemaVersion=1
approvalId UUID
approvalType owner_policy | provider_cost | ux_study | corpus_curation | corpus_review | protected_labels | soak_run | deployment_ceiling
principal { principalId UUID, role owner | curator | reviewer }
companyId UUID
projectId UUID | null
workItemIds non-empty unique string[]
subjects non-empty array<{ kind, name, sha256 }>, (kind,name) unique
decision approved | rejected
scope { allowedActions unique string[], maxCostCents integer>=0, maxRuntimeSeconds integer>=1, maxExternalActions integer>=0, validFrom RFC3339, validUntil RFC3339 }
independence { implementationPrincipalId UUID | null, excludedPrincipalIds unique UUID[] }
reason 3..5000 chars
issuedAt RFC3339
expiresAt RFC3339
details approvalType별 strict object
```

`expiresAt > issuedAt`, scope interval 안에 issued/expiry가 있어야 하며 rejected receipt는 어떤 dispatch도 허용하지 않는다. `subjects` digest가 work order/config/current file과 다르거나 principal이 `excludedPrincipalIds` 또는 implementation principal과 같으면 invalid다. type별 details는 다음과 같다.

| approvalType | details |
|---|---|
| `owner_policy` | `{ policyRevisionId, policySha256, targetMode, routingAllowlistSha256, allowedRoutingCells[], allowedWorkTypes[], querySha256, qualityThresholdSha256 }` |
| `provider_cost` | `{ providerKind, model, maxCostCents, pricingSnapshotSha256 }` |
| `ux_study` | `{ configSha256, trialCount=30, participantDataPolicySha256 }` |
| `corpus_curation` | `{ artifactCount=8, protectedBundleSha256 }` |
| `corpus_review` | `{ artifactCount=8, protectedBundleSha256 }` |
| `protected_labels` | `{ protectedBundleSha256, mountMode=read_only, repositoryAnswerKeyCount=0 }` |
| `soak_run` | `{ nightlyConfigSha256, promotionConfigSha256, imageDigest, resourceBudgetSha256 }` |
| `deployment_ceiling` | `{ fromCeiling: shadow|limited_auto, toCeiling: shadow|limited_auto, deploymentId: UUID, deploymentManifestSha256: digest, deploymentRevision: 40-lowercase-hex, applyAction: action-id, rollbackAction: action-id, affectedServices: [api,worker], expectedStatusSha256: digest }` |

dispatcher와 Reviewer는 approval path/SHA뿐 아니라 schema, role, independence, subject digest, action scope, 유효기간을 검증한다. approval receipt는 구현 Agent가 만들거나 수정할 수 없다. `deployment_ceiling`은 `principal.role=owner`, from/to가 서로 다름, 두 service의 고정 순서, `scope.maxExternalActions<=4`를 요구한다. deploymentId/manifestSha256/revision은 대상 active component-health manifest의 ID/canonical digest/top-level 40-hex buildRevision과 같고, applyAction/rollbackAction은 승인 receipt가 subject digest로 pin한 `ops/collaboration/deployment-actions-v1.json`의 서로 다른 action ID여야 하며 raw shell 문자열을 receipt에 넣지 않는다. OPS-002A4 activation에서는 from=shadow, to=limited_auto만 허용한다. expectedStatusSha256는 `{ schemaVersion:1, deploymentId, deploymentManifestSha256, deploymentRevision, services:[{name:api,configuredCeiling:limited_auto},{name:worker,configuredCeiling:limited_auto}], dbConfiguredMode:shadow, effectiveMode:shadow, releaseReady:true }`의 timestamp를 제외한 static projection을 §7.3 canonical JSON으로 digest한 값이다.

## 3. 고정 아키텍처 결정

다음 항목은 구현 Agent가 재설계하지 않는다.

1. PostgreSQL source table이 권위 원본이다. UI projection은 재생성 가능해야 한다.
2. 협업 aggregate는 기존 `agent_collaboration_handoffs`를 확장한다. 비슷한 두 번째 handoff root table을 만들지 않는다.
3. 기존 `status`는 한 release 동안 legacy 호환에만 유지하고, 신규 권위 상태는 `lifecycle_state`와 `status_version`이다.
4. 신규 runtime/human/contract handoff는 `trust_state=trusted`와 완전한 provenance가 없으면 queued로 갈 수 없다.
5. 과거 provenance를 추정해 채우지 않는다. 과거 row는 `legacy_untrusted` read-only로 격리한다.
6. 전달은 at-least-once, downstream 반영은 `(handoff_id, handoff_revision, effect_kind, effect_target_id)` unique key로 effective-once다. 과거 revision FK 부모는 immutable `agent_collaboration_handoff_revisions`이며 root의 `current_revision`을 FK 부모로 사용하지 않는다.
7. Runtime이 echo한 receipt는 `acknowledged` 근거일 뿐 `responded`, `incorporated`, `verified` 근거가 아니다.
8. 상태 전이는 한 service와 한 transition table만 사용한다. API와 Worker의 임의 SQL 상태 변경을 금지한다.
9. source mutation, audit event, outbox event는 같은 DB transaction에서 commit한다.
10. outbox sequence를 global commit order로 해석하지 않는다. aggregate version만 순서를 보장한다.
11. artifact bytes는 Worker가 읽거나 복사하지 않는다. Runner만 bounded publisher로 evidence store에 쓴다. API는 read-only다.
12. evidence store key는 `<company-id>/<sha256[0:2]>/<sha256>`로 서버가 계산한다. 사용자 경로를 key로 사용하지 않는다.
13. collaboration output path는 `.r2studio/collaboration/<correlation-id>/<handoff-id>/r<handoff-revision>/<phase>/<issue-id>.<extension>`이다. correlation ID는 handoff 생성 시 항상 발급하고 연관 handoff가 공유한다. handoff ID와 immutable revision이 retry/stale artifact 충돌을 막고 meeting은 metadata로만 결속한다.
14. `consult`, `independent_review`, `apply_reuse`, `delegate_implementation`, `challenge`는 서로 다른 output schema와 verifier를 가진다.
15. 고정 60/70 confidence는 삭제한다. calibration 전 자기보고 값은 `selfReportedUncertainty`로만 저장·표시한다.
16. 자동 완료 기본값은 `shadow`다. benchmark와 Owner 승인 전 authoritative close를 허용하지 않는다.
17. 첫 UI는 조직도가 아니라 `협업 관제`다. 핵심 탐색 구조는 decision queue → Evidence Thread → decision action이다.
18. polling은 5초 기본, document hidden 시 30초다. 이번 범위에서 SSE를 추가하지 않는다.
19. 신규 API는 strict Zod input, tenant/RBAC, CAS, idempotency key, audit ID를 공통 계약으로 사용한다.
20. UI test 의존성은 `npm install --save-dev --save-exact @playwright/test @axe-core/playwright`로 lockfile에 정확히 pin한다. package version을 문서의 추정 숫자로 고정하지 않는다.

### 3.1 현재 존재하지 않는 명령

다음 명령은 계획 산출물이며 기준 revision의 `package.json`에는 없다. 소유 카드 전에는 실행 실패가 정상이고, 소유 카드가 명령을 등록한 뒤에는 명령 부재가 FAIL이다.

| 명령 | 최초 등록 카드 |
|---|---|
| `npm run test:e2e:quickstart` | `SYS-001D` |
| `npm run test:integration:collaboration` | `TEST-001A` |
| `npm run test:e2e:collaboration` | `TEST-001D` |
| `npm run provision:component-health` | `OBS-000C2` |
| `npm run test:telemetry:contract` | `OBS-000C5` |
| `npm run test:projection:rebuild` | `OBS-001A5` |
| `npm run test:ui:collaboration` | `UX-000` |
| `npm run eval:usability:collaboration` | `UX-004` |
| `npm run test:stress:collaboration` | `EVAL-001A` |
| `npm run test:soak:collaboration` | `EVAL-001B` |
| `npm run eval:collaboration:calibrate` | `EVAL-002A1` |
| `npm run eval:collaboration:holdout` | `EVAL-002A1` |
| `npm run report:collaboration:shadow` | `OPS-000` |
| `npm run report:collaboration:automation` | `OPS-000` |
| `npm run test:collaboration:degradation-policy` | `OPS-003A` |

등록할 `package.json` value도 다음으로 고정한다.

| script key | value |
|---|---|
| `test:integration` | `tsx scripts/collaboration/integration.ts all` |
| `test:integration:cases` | 카드 적용 직전의 기존 `test:integration` value를 byte-for-byte 이동 |
| `test:integration:collaboration` | `tsx scripts/collaboration/integration.ts collaboration` |
| `test:tenant-reference-integrity` | `tsx scripts/collaboration/integration.ts tenant` |
| `test:tenant-reference-integrity:cases` | 카드 적용 직전의 기존 `test:tenant-reference-integrity` value를 byte-for-byte 이동 |
| `test:e2e:quickstart` | `tsx scripts/collaboration/quickstart-e2e.ts` |
| `test:e2e:collaboration` | `tsx scripts/collaboration/collaboration-e2e.ts` |
| `provision:component-health` | `tsx scripts/collaboration/provision-health.ts` |
| `test:telemetry:contract` | `tsx scripts/collaboration/telemetry-contract.ts` |
| `test:projection:rebuild` | `tsx scripts/collaboration/projection-rebuild.ts` |
| `test:ui:collaboration` | `tsx scripts/collaboration/ui-e2e.ts` |
| `eval:usability:collaboration` | `tsx scripts/collaboration/usability.ts` |
| `test:stress:collaboration` | `tsx scripts/collaboration/stress.ts` |
| `test:soak:collaboration` | `tsx scripts/collaboration/soak.ts` |
| `eval:collaboration:calibrate` | `tsx scripts/collaboration/benchmark.ts calibrate` |
| `eval:collaboration:holdout` | `tsx scripts/collaboration/benchmark.ts holdout` |
| `report:collaboration:shadow` | `tsx scripts/collaboration/pilot-report.ts shadow` |
| `report:collaboration:automation` | `tsx scripts/collaboration/pilot-report.ts automation` |
| `test:collaboration:degradation-policy` | `tsx scripts/collaboration/degradation-policy.ts` |

두 `*:cases` value 안의 기존 environment default와 test file 목록은 삭제하거나 다시 작성하지 않는다. wrapper가 모든 host/live DSN을 제거하고 test-owned DSN을 명시적으로 주입한 뒤 해당 value를 호출한다.

## 4. 목표 소스 구조

기존 대형 파일은 route/wiring만 남기고 협업 규칙을 다음 module로 분리한다. 카드가 지정하기 전 빈 파일을 미리 만들지 않는다.

```text
src/shared/
  build-provenance.ts
  collaboration-contract.ts
  collaboration-delivery.ts
  collaboration-events.ts
  collaboration-metrics.ts
  collaboration-routing.ts
  collaboration-meeting.ts
  collaboration-provenance.ts
  collaboration-artifact.ts
  collaboration-projection.ts
  evidence-contract.ts
  telemetry-contract.ts
src/server/collaboration/
  authorization.ts
  evidence.ts
  health.ts
  outbox.ts
  projection.ts
  queries.ts
  repository.ts
  service.ts
  state-machine.ts
src/worker/collaboration/
  inbox.ts
  meeting.ts
  prompt-context.ts
  responses.ts
  routing.ts
  health-reporter.ts
  evidence-publisher.ts
  evidence-retention.ts
  collaboration-projector.ts
  collaboration-alert-evaluator.ts
  collaboration-degradation-scheduler.ts
src/runner/
  evidence-store.ts
  evidence-journal.ts
  evidence-publisher.ts
  evidence-retention.ts
web/src/collaboration/
  api.ts
  types.ts
  workspace.tsx
  decision-inbox.tsx
  evidence-thread.tsx
  claim-matrix.tsx
  workload.tsx
  system-health.tsx
  collaboration.css
scripts/collaboration/
  harness.ts
  provision-health.ts
  quickstart-e2e.ts
  collaboration-e2e.ts
  projection-rebuild.ts
  telemetry-contract.ts
  ui-e2e.ts
  stress.ts
  soak.ts
  benchmark.ts
  holdout-evaluator.ts
  pilot-report.ts
  degradation-policy.ts
src/evaluation/collaboration/
  fault-harness.ts
  statistics.ts
  rubric.ts
schemas/
  collaboration-work-order-v1.json
  collaboration-checkpoint-v1.json
  collaboration-review-receipt-v1.json
  collaboration-gate-receipt-v1.json
  collaboration-approval-receipt-v1.json
  collaboration-execution-receipt-v1.json
  collaboration-telemetry-receipt-v1.json
  collaboration-projection-receipt-v1.json
  collaboration-event-v1.json
  collaboration-ui-receipt-v1.json
  collaboration-usability-receipt-v1.json
  collaboration-stress-receipt-v1.json
  collaboration-soak-receipt-v1.json
  collaboration-benchmark-receipt-v1.json
  collaboration-pilot-receipt-v1.json
  collaboration-degradation-outcome-threshold-v1.json
  collaboration-degradation-receipt-v1.json
test/fixtures/collaboration/
  compose.yml
  runtime-fixture.ts
  candidate-producer.ts
  runtime-script-v1.json
  scenarios/shadow-happy-path.json
  stress-pr.json
  soak-self-test.json
  soak-nightly.json
  soak-promotion.json
  benchmark-calibration.json
  benchmark-calibration-corpus.jsonl
  benchmark-holdout.json
  benchmark-holdout-manifest.json
  rubric-spec-v1.json
  rubric-implementation-v1.json
  rubric-review-v1.json
  rubric-synthesis-v1.json
  ui-harness-scenario.json
  ui-decision-scenarios.json
  ui-evidence-scenarios.json
  ui-overview-scenarios.json
  usability-v1.json
  degradation-policy-v1.json
  health-profile-full-execution-v1.json
ops/collaboration/
  degradation-outcome-threshold-v1.json
  shadow-policy-v1.json
  automation-policy-v1.json
```

## 5. 고정 데이터 모델

### 5.1 migration 배정

기존 마지막 migration은 `043_prime_continuity_adoption.sql`이다. 파일 이름과 책임은 다음처럼 고정한다.

| 번호 | 파일 | 소유 카드 | 책임 |
|---:|---|---|---|
| 044 | `db/migrations/044_collaboration_shadow_decisions.sql` | `SYS-001C` | 자동 완료 shadow 결과, meeting tenant composite key 보강 |
| 045 | `db/migrations/045_collaboration_outbox.sql` | `OBS-000A` | transactional outbox, event catalog와 기존 mutable aggregate의 event version |
| 046 | `db/migrations/046_component_health_snapshots.sql` | `OBS-000C1` | expectation과 Worker/Runner health |
| 047 | `db/migrations/047_collaboration_delivery_integrity.sql` | `COL-001A` | immutable handoff revision/scope/trust base, meeting correlation, root current pointer, receipt reservation, delivery attempt, incorporation ledger, 수신자 결속 |
| 048 | `db/migrations/048_collaboration_evidence_store.sql` | `STORAGE-001A1` | physical evidence blob, source object, revision artifact, quota/reservation, retention·GC metadata |
| 049 | `db/migrations/049_collaboration_provenance.sql` | `COL-002A` | revision source principal/run/execution-contract provenance, legacy quarantine constraint |
| 050 | `db/migrations/050_collaboration_contract_v1.sql` | `COL-005B` | handoff revision의 불변 Contract v1 payload/digest, server-derived routing plan과 response revision |
| 051 | `db/migrations/051_collaboration_lifecycle.sql` | `COL-004A1` | lifecycle CAS, state event, incorporation evidence 확장, decision, control idempotency |
| 052 | `db/migrations/052_collaboration_routing.sql` | `COL-006A` | capability/policy revision과 routing decision |
| 053 | `db/migrations/053_collaboration_claim_synthesis.sql` | `COL-007A` | claim, stance, meeting synthesis |
| 054 | `db/migrations/054_collaboration_projections.sql` | `OBS-001A1` | UI read projection과 projector failure |
| 055 | `db/migrations/055_collaboration_alerts_and_modes.sql` | `OBS-002A` | alert lifecycle, immutable mode-policy revision/Owner approval, mode head CAS, reactivation eligibility/consumption, limited-auto admission decision·attempt/event·quality-window ledger와 audit |

각 migration은 다음을 모두 만족해야 한다.

- 모든 tenant table에 `company_id`를 둔다. UUID `id` column이 있는 table은 `UNIQUE(company_id, id)`, natural-key table은 `company_id`가 첫 column인 PK/UNIQUE를 둔다.
- `ENABLE ROW LEVEL SECURITY`와 API/Worker 최소 권한 policy를 둔다.
- API는 조회와 사용자 action에 필요한 권한만, Worker는 inbox/state/projector에 필요한 권한만 가진다.
- Runner는 DB credential을 받지 않는다.
- invalid legacy row가 있으면 migration preflight가 row ID와 reason을 출력하고 전체 file transaction을 rollback한다.
- constraint는 이름을 명시하고 integration test에서 이름과 정의를 검증한다.
- human principal FK는 단독 `auth_principals(id)`가 아니라 `(principal_id, company_id) → company_memberships(principal_id, company_id)`로 결속한다. source/current owner/decision/mode approval/outbox human actor 모두 같은 규칙을 쓴다.

044는 먼저 `agent_meetings UNIQUE(company_id,id)`를 추가하고 drift preflight 뒤 handoff와 contribution의 단독 `meeting_id` FK를 `(company_id,meeting_id)` composite FK로 교체한다. migration 034가 이미 제거한 `agent_collaboration_handoffs_meeting_id_unique`는 재생성하지 않는다. 053은 방어적으로 `DROP INDEX IF EXISTS`를 실행하고 `(company_id,meeting_id,created_at,id)` non-unique index를 보장한다.

각 migration은 신규 object에 `PUBLIC` 권한 0, owner 외 `TRUNCATE/REFERENCES/TRIGGER` 권한 0을 확인하고 아래 runtime grant를 정확히 적용한다. 표에 없는 operation은 revoke 상태다.

| migration/object | `r2studio_api` | `r2studio_worker` |
|---|---|---|
| 044 shadow decision | `SELECT` | `SELECT, INSERT` |
| 045 event catalog | `SELECT` | `SELECT` |
| 045 outbox | `SELECT, INSERT` | `SELECT, INSERT`, processing metadata column만 `UPDATE` |
| 046 deployment/expectations | `SELECT` | `SELECT` |
| 046 health snapshots | `SELECT` | `SELECT, INSERT` |
| 047 handoff revision/receipt/attempt/incorporation | `SELECT, INSERT`; root `current_revision`과 legacy mirror column만 `UPDATE` | `SELECT, INSERT`; reservation/attempt/root `current_revision`과 legacy mirror column만 `UPDATE` |
| 048 blob/object/manifest/quota | `SELECT` | `SELECT, INSERT`; blob GC·reservation·quota metadata column만 `UPDATE` |
| 049 provenance alteration | 047 권한 유지 | 047 권한 유지 |
| 050 Contract payload/response | revision `SELECT, INSERT`; response `SELECT` | revision `SELECT, INSERT`; response `SELECT, INSERT` |
| 051 state event/decision/idempotency/migration report | `SELECT, INSERT`; root lifecycle column만 `UPDATE` | `SELECT, INSERT`; root lifecycle column만 `UPDATE` |
| 052 capability/policy heads·routing decision | `SELECT, INSERT`; provisioning head만 CAS `UPDATE` | `SELECT, INSERT`; routing decision만 `INSERT`, provisioning DML 0 |
| 053 claim/stance/synthesis | `SELECT` | `SELECT, INSERT` |
| 054 projection/failure | `SELECT` | `SELECT, INSERT, UPDATE` |
| 055 alert/mode policy·approval·ledger | alert/policy/approval/transition `SELECT, INSERT`; eligibility `SELECT`; consumption `SELECT, INSERT`; alert와 mode head 허용 column만 CAS `UPDATE` | policy/approval DML 0; mode/approval/eligibility/consumption `SELECT`; eligibility와 admission decision·attempt·attempt event `INSERT`; degradation scheduler만 mode head 허용 column CAS `UPDATE` |

045 outbox의 Worker `UPDATE` column은 `claimed_by, claimed_at, processed_at, retry_count, last_error_fingerprint, dead_lettered_at`뿐이다. blob bytes와 manifest는 어떤 DB role도 UPDATE/DELETE하지 못한다. Runner는 모든 DB object 권한이 0이다. RLS policy는 `company_id` session binding과 operation별 `WITH CHECK`를 모두 테스트한다.

### 5.2 핵심 table 계약

아래는 필수 column이다. 추가 column은 verifier 또는 query에 꼭 필요한 경우만 허용한다.

#### `collaboration_shadow_decisions`

| column | type / rule |
|---|---|
| `id` | UUID PK |
| `company_id` | tenant FK |
| `issue_id`, `handoff_id`, `meeting_id` | tenant-bound FK, nullable only when source object is inapplicable |
| `source_run_id`, `verification_run_id` | trusted source FK, NOT NULL |
| `outcome` | `passed | failed | needs_approval` |
| `proposed_mutations` | JSON object |
| `authoritative_mutation` | BOOLEAN, 반드시 false |
| `policy_version` | non-empty text |
| `created_at` | timestamptz |

#### `collaboration_outbox`

`event_id UUID PK`, `company_id`, `aggregate_type`, `aggregate_id`, `aggregate_version >= 1`, `event_type`, `payload JSON object`, `schema_version >= 1`, `goal_id`, `project_id`, `issue_id`, `run_id`, `handoff_id`, `response_id`, `meeting_id`, `decision_id`, `actor_type`, `actor_agent_id`, `actor_principal_id`, `actor_system_key`, `correlation_id`, `causation_id`, `reason_code`, `occurred_at`, `available_at`, `claimed_by`, `claimed_at`, `processed_at`, `retry_count`, `last_error_fingerprint`, `dead_lettered_at`을 가진다.

045는 immutable `collaboration_event_catalog(event_type, schema_version, aggregate_type, payload_schema_name, owning_migration, audit_required, projection_relevant, created_at)`도 만들고 PK `(event_type,schema_version)`, unique `(event_type,schema_version,aggregate_type)`를 둔다. 아래 41개 v1 row를 모두 seed하며 API/Worker는 SELECT만 가진다. outbox의 `(event_type,schema_version,aggregate_type)`는 catalog composite FK다. catalog row는 update/delete하지 않으며 이후 event v2는 새 row로만 추가한다.

필수 constraint:

- `UNIQUE(company_id, aggregate_type, aggregate_id, aggregate_version)`
- actor는 system/agent/human별 `actor_system_key|actor_agent_id|actor_principal_id` 정확히 하나만 존재
- `processed_at`과 `dead_lettered_at` 동시 존재 금지
- payload는 insert 뒤 update 금지; processing metadata만 별도 trigger가 허용

`schemas/collaboration-event-v1.json`과 `src/shared/collaboration-events.ts`의 `collaborationEventCatalogV1`은 아래 catalog를 additionalProperties=false strict union으로 그대로 표현한다. catalog 밖 event type, required ID 누락, payload 추가 key는 emitter에서 거부한다. `aggregateVersion source`의 row lock/increment와 source mutation과 outbox insert는 한 transaction이다. `immutable 1`은 해당 UUID aggregate의 첫 insert만 version 1이다.

| eventType | aggregateType / aggregateVersion source | required source IDs | strict payload | projector effect / redaction |
|---|---|---|---|---|
| `collaboration.shadow.recorded` | `shadow_decision / immutable 1` | project, issue, handoff?, meeting?, run, verification, correlation | `outcome, policyVersion, authoritativeMutation=false` | shadow metric upsert / viewer는 summary만 |
| `collaboration.handoff.revision_created` | `handoff / handoff.event_version` | project, parent issue, handoff, correlation | `revision, targetIssueId?, meetingId?, kind, trustState, contractSha256?, routingPlanId?, routingPlanRevision?, routingPlanSha256?, routingEdgeOrdinal?` | overview/thread revision append / raw question 제외 |
| `collaboration.handoff.state_changed` | `handoff / handoff.event_version` | project, parent issue, handoff, correlation, decision? | `fromState?, toState, fromVersion, toVersion, resolution?, ownerType?, ownerAgentId?, ownerPrincipalId?, ownerSystemKey?, nextAction?, deadlineAt?, reasonCode` | overview state replace / viewer allowlist |
| `collaboration.receipt.created` | `receipt / receipt.event_version` | project, target issue, handoff, correlation | `receiptId, handoffRevision, recipientAgentId, status, attemptNumber` | queue insert / recipient ID operator-only |
| `collaboration.receipt.reserved` | `receipt / receipt.event_version` | project, target issue, handoff, run, correlation | `receiptId, handoffRevision, reservedUntil, attemptNumber` | queue→reserved transport / IDs operator-only |
| `collaboration.receipt.delivered` | `receipt / receipt.event_version` | project, target issue, handoff, run, correlation | `receiptId, handoffRevision, attemptNumber, bridgeRequestId` | delivery timestamp append / bridge ID operator-only |
| `collaboration.receipt.acknowledged` | `receipt / receipt.event_version` | project, target issue, handoff, run, correlation | `receiptId, handoffRevision, attemptNumber` | acknowledgement append / viewer timestamp only |
| `collaboration.receipt.lease_released` | `receipt / receipt.event_version` | project, target issue, handoff, correlation | `receiptId, handoffRevision, attemptNumber, reasonCode` | transport retry state / operator-only reason detail |
| `collaboration.delivery_attempt.recorded` | `delivery_attempt / delivery_attempt.event_version` | project, target issue, handoff, run?, correlation | `deliveryAttemptId, receiptId, handoffRevision, attemptNumber, fromStatus?, toStatus, bridgeRequestId?, errorFingerprint?` | transport attempt append/replace / bridge·error operator-only |
| `collaboration.response.recorded` | `response / immutable 1` | project, target issue, handoff, response, run, correlation | `handoffRevision, responseRevision, outcome, responseSha256` | thread response append / digest visible, body role-redacted |
| `collaboration.incorporation.recorded` | `incorporation / immutable 1` | project, target issue, handoff, response, correlation | `handoffRevision, effectKind, effectTargetId, manifestId, payloadSha256` | thread incorporation append / raw path 제외 |
| `collaboration.verification.bound` | `handoff / handoff.event_version` | project, target issue, handoff, verification, correlation | `handoffRevision, targetDigest, verdict, verifierKey` | verification node/state evidence / digest visible |
| `collaboration.decision.created` | `decision / decision.event_version` | project, issue, handoff?, meeting?, decision, correlation | `question, allowedActions, evidenceDigest, impactPreviewDigest` | decision queue insert / raw preview Owner-only |
| `collaboration.decision.resolved` | `decision / decision.event_version` | project, issue, handoff?, meeting?, decision, actor principal, correlation | `action, reasonCode, fromVersion, toVersion, evidenceDigest` | decision queue resolve / principal viewer-redacted |
| `collaboration.routing.evaluated` | `routing_decision / immutable 1` | project, parent issue, handoff, correlation | `handoffRevision, routingPlanId, routingPlanRevision, routingPlanSha256, routingEdgeOrdinal, outcome, reasonCode, capabilityRevisionId?, policyRevisionId?, evaluatedInputsDigest` | routing node/metric append / capacity detail operator-only |
| `collaboration.routing.capability_activated` | `capability_head / capability_head.event_version` | actor principal | `agentId, capabilityRevisionId, capabilitySha256, fromVersion, toVersion` | active capability metadata replace / principal viewer-redacted |
| `collaboration.routing.policy_activated` | `routing_policy_head / routing_policy_head.event_version` | project?, actor principal | `scopeType, scopeId, policyRevisionId, policySha256, fromVersion, toVersion` | active policy metadata replace / principal viewer-redacted |
| `collaboration.meeting.opened` | `meeting / meeting.event_version` | project, issue, meeting, correlation | `trigger, handoffIds, agendaDigest` | meeting/thread node insert / agenda role-redacted |
| `collaboration.meeting.contribution_recorded` | `meeting_contribution / immutable 1` | project, issue, meeting, response?, correlation | `contributionId, kind, agentId, bodySha256` | claim/thread contribution append / body role-redacted |
| `collaboration.meeting.state_changed` | `meeting / meeting.event_version` | project, issue, meeting, decision?, correlation | `fromState, toState, fromVersion, toVersion, synthesisId?, reasonCode` | meeting state replace / reason role-redacted |
| `collaboration.claim.recorded` | `claim / immutable 1` | project, target issue, handoff, response, meeting?, correlation | `claimId, responseRevision, claimSha256, evidenceManifestIds` | claim matrix append / raw claim role-redacted |
| `collaboration.claim_stance.recorded` | `claim_stance / immutable 1` | project, issue, meeting, response, correlation | `stanceId, claimId, agentId, stance, rationaleSha256, evidenceManifestIds` | claim matrix stance append / rationale role-redacted |
| `collaboration.synthesis.recorded` | `synthesis / immutable 1` | project, issue, meeting, decision?, correlation | `outcome, acceptedClaimIds, rejectedClaimIds, unresolvedRiskIds, synthesisSha256` | claim matrix/thread replace / evidence IDs visible |
| `collaboration.evidence.blob_reserved` | `evidence_reservation / evidence_reservation.event_version` | project, source issue | `reservationId, blobId, sha256, byteSize, mediaType, chargeBytes, expiresAt` | reserved quota metric / storage key 제외 |
| `collaboration.evidence.blob_available` | `evidence_blob / evidence_blob.event_version` | 없음; company scope | `blobId, sha256, byteSize, mediaType, deduplicated` | physical availability metric / storage key 제외 |
| `collaboration.evidence.source_object_bound` | `evidence_object / immutable 1` | project, source issue, verification? | `evidenceObjectId, blobId, sourceKind, sourcePinSha256` | evidence inventory insert / storage key 제외 |
| `collaboration.artifact.linked` | `artifact_manifest / immutable 1` | project, target issue, handoff, verification?, correlation | `manifestId, handoffRevision, evidenceObjectId, artifactRole, sha256` | thread artifact edge insert / relative path operator-only |
| `collaboration.evidence.tombstoned` | `evidence_blob / evidence_blob.event_version` | 없음; company scope | `blobId, sha256, effectiveRetainUntil, reasonCode` | evidence unavailable marker / storage key 제외 |
| `collaboration.evidence.purged` | `evidence_blob / evidence_blob.event_version` | 없음; company scope | `blobId, sha256, gcRequestId, gcGeneration, purgeReceiptSha256` | physical bytes absent marker / storage key 제외 |
| `collaboration.evidence.reservation_released` | `evidence_reservation / evidence_reservation.event_version` | project, source issue | `reservationId, blobId, fromStatus, toStatus, reasonCode` | reserved quota release / storage key 제외 |
| `collaboration.evidence.gc_failed` | `evidence_blob / evidence_blob.event_version` | 없음; company scope | `blobId, sha256, gcRequestId, gcGeneration, attemptCount, errorFingerprint, nextAttemptAt` | GC failure metric/alert source / storage key 제외 |
| `collaboration.health_expectation.provisioned` | `health_expectation / health_expectation.event_version` | 없음; company scope | `deploymentId, component, profile, enabled, expectedBuildRevision, expectedCapabilityDigest?, policyVersion, expectedSince` | expected component inventory replace / instance ID 없음 |
| `collaboration.component_health.observed` | `health_snapshot / immutable 1` | 없음; company scope | `component, profile, state, observedAt, capabilityDigest, policyVersion` | system health replace / instance ID 제외 |
| `collaboration.alert.state_changed` | `alert / alert.event_version` | project?, issue?, handoff?, actor principal? | `kind, severity, fromState?, toState, fromVersion, toVersion, dedupKey, reasonCode` | alert upsert / principal viewer-redacted |
| `collaboration.mode.policy_created` | `mode_policy_revision / immutable 1` | project?, actor principal | `scopeType, scopeId, policyRevisionId, intendedMode, policySha256, effectiveAt, expiresAt` | policy inventory append / principal viewer-redacted |
| `collaboration.mode.policy_decided` | `mode_policy_approval / immutable 1` | project?, decision, actor principal | `approvalId, policyRevisionId, policySha256, approvalSha256, decision, evidenceBundleSha256` | policy approval append / evidence digest visible |
| `collaboration.mode.reactivation_eligibility_created` | `reactivation_eligibility / immutable 1` | project?, actor system | `eligibilityId, sourceDegradationTransitionId, policyRevisionId, approvalId, expectedModeHeadVersion, eligibleAt, expiresAt, eligibilitySha256` | reactivation gate append / evidence digest visible |
| `collaboration.mode.changed` | `mode_head / mode_head.event_version` | project?, decision?, actor principal 또는 system | `scopeType, scopeId, fromMode, toMode, policyRevisionId?, approvalId?, policySha256?, approvalSha256?, reactivationEligibilityId?, reactivationEligibilitySha256?, fromVersion, toVersion, reasonCode` | mode banner replace / approval digest visible |
| `collaboration.automation.admission_evaluated` | `automation_admission_decision / immutable 1` | project, issue, handoff, decision?, correlation | `admissionDecisionId, requestedAction, workType, topology, protocol, routingCellSha256, routingPlanId, routingPlanRevision, routingPlanSha256, actualGraphSha256, outcome, reasonCode, policyRevisionId?, approvalId?, policySha256?, approvalSha256?, evaluatedInputsSha256, authoritativeMutation, attemptId?` | admission audit append / no prompt body |
| `collaboration.automation.admitted` | `automation_attempt / immutable 1` | project, issue, handoff, decision, correlation | `attemptId, requestedAction, workType, topology, protocol, routingCellSha256, routingPlanId, routingPlanRevision, routingPlanSha256, actualGraphSha256, policyRevisionId, approvalId, policySha256, approvalSha256, admittedAt, decisionDeadlineSeconds, decisionDeadline, cutoffAt, reservedCostCents` | automation cohort insert / no prompt body |
| `collaboration.automation.attempt_event_recorded` | `automation_attempt / attempt_event.sequence` | project, issue, handoff, decision?, correlation | `attemptId, sequence, eventType, workType, topology, protocol, routingCellSha256, routingPlanId, routingPlanRevision, routingPlanSha256, policyRevisionId, approvalId, policySha256, approvalSha256, occurredAt, outcome?, actualCostCents?, evidenceSha256` | automation attempt timeline append / cost Owner-only |

모든 payload digest/ID는 lowercase canonical representation을 쓰고 timestamp는 RFC3339 UTC다. projector reducer는 `(eventType,schemaVersion)` exhaustive switch이며 unknown version을 dead-letter하고 현재 generation을 갱신하지 않는다. viewer redaction은 projection/API 단계에서 catalog allowlist로만 수행하며 원 outbox payload를 변조하지 않는다. catalog는 권위 collaboration mutation coverage의 닫힌 집합이다. audit row, outbox processing metadata, projection row/failure, quota 파생 counter, Runner filesystem journal은 재귀 outbox를 만들지 않는다.

045는 기존 mutable aggregate `agent_collaboration_handoffs`, `agent_inbox_receipts`, `agent_meetings`에 `event_version BIGINT NOT NULL DEFAULT 0 CHECK (event_version >= 0)`을 추가한다. repository는 source row를 `FOR UPDATE`로 잠근 뒤 source mutation과 `event_version = event_version + 1`을 수행하고, 반환된 값을 outbox `aggregate_version`에 같은 transaction으로 넣는다. 046~055가 새로 만드는 mutable expectation, delivery attempt, evidence blob/reservation, decision, capability/policy head, alert, mode head에도 같은 `event_version`을 정의한다. `status_version`, `head_version`, `pointer_version`, GC generation은 CAS/업무 상태 전용이며 outbox ordering에 사용하지 않는다. handoff revision insert는 별도 revision aggregate가 아니라 root handoff event로 기록해 root `event_version`을 증가시킨다. immutable shadow decision과 response처럼 자체 UUID aggregate ID가 있는 첫 insert만 aggregate version 1을 쓴다.

#### `component_health_expectations` / `component_health_snapshots`

046은 global `component_health_deployments`와 `component_health_deployment_components`, tenant별 expectation/snapshot을 만든다.

- deployment: `deployment_id UUID PK`, `profile=control_plane|full_execution`, `build_revision CHAR(40)`, `policy_version=component-health-v1`, `manifest_sha256`, `expected_since`, `active`, `created_at`; partial unique는 active row를 최대 하나로 제한하고 provisioner/readiness가 등록 완료 뒤 정확히 하나임을 강제한다.
- deployment component: `(deployment_id,component)` PK, component=`api|worker|projection|runner`, `enabled`, `expected_interval_ms`, `startup_grace_ms`, `expected_reporter_count=1`, `expected_build_revision`, nullable `expected_capability_digest`. enabled row는 capability digest가 필수고 disabled row만 NULL을 허용한다.
- expectation: `id UUID`, `company_id`, `deployment_id`, `component`, `profile`, `expected_since`, interval/grace/build/capability, `policy_version`, `enabled`, `event_version`; unique `(company_id,component,profile)`.
- snapshot: `id`, company/deployment/component/profile, `reporter_kind=api|worker|projection|runner`, `reporter_instance_id`, `reported_by_kind=worker`, `reported_by_instance_id`, `reporter_sequence>=1`, reporter build revision, `observed_at`, DB `received_at`, failures, capability digest, strict payload, policy version; unique `(company_id,deployment_id,component,reporter_instance_id,reporter_sequence)`.

profile 값은 고정한다.

| profile | api | worker | projection | runner |
|---|---|---|---|---|
| `control_plane` | enabled, 15s/60s | enabled, 15s/90s | enabled, 15s/90s | disabled, 30s/180s |
| `full_execution` | enabled, 15s/60s | enabled, 15s/90s | enabled, 15s/90s | enabled, 30s/180s |

`scripts/collaboration/provision-health.ts`의 `npm run provision:component-health -- --config=<literal-path>`만 one-shot migrator credential로 deployment를 등록한다. job은 `R2STUDIO_MIGRATOR_DATABASE_URL`로 연결한 한 transaction 안에서만 `SET LOCAL ROLE r2studio_schema_owner`를 사용하고 commit/rollback 후 즉시 종료한다. bootstrap/API/Worker DSN으로 fallback하거나 migrator credential을 장기 실행 service에 주입하지 않는다. config는 strict JSON이며 `deploymentId`, `profile`, 40-hex `buildRevision`, `policyVersion=component-health-v1`, `expectedSince`, 정확히 네 component row만 받는다. 이 top-level buildRevision이 mode ceiling 승인과 system status의 `deploymentRevision` 단일 공급원이며 API·Worker는 다른 환경값으로 덮어쓰지 않는다. canonical JSON SHA-256이 `manifest_sha256`다. same deployment ID+digest는 no-op이고 다른 digest는 실패한다. 새 ID는 advisory lock 안에서 이전 active row를 내리고 현재 company expectation을 DB transaction timestamp로 upsert한 뒤 active로 만든다. 각 실제 insert/update는 증가한 expectation `event_version`의 `collaboration.health_expectation.provisioned`를 같은 transaction에 기록하고 actor는 `system/health_provisioner`다. schema-owner `AFTER INSERT ON companies` trigger도 active deployment의 네 expectation과 version 1 event를 future company에 복사한다. Compose 순서는 migrate → health-provision → bootstrap/API/Worker/Runner이며 provisioning 실패, active deployment 0건, full-execution expectation 누락은 release-ready=false다.

Worker만 DB snapshot/outbox를 쓴다. worker는 process boot 때 만든 self UUID를, projection은 projector loop 시작 때 만든 UUID를 reporter로 사용한다. API는 Worker만 접근 가능한 `GET /api/internal/component-health`에서 `R2STUDIO_COMPONENT_HEALTH_TOKEN` bearer와 매 probe의 128-bit nonce를 검증하고 `schemaVersion=1, component=api, processId, buildRevision, capabilityDigest, policyVersion, observedAt, nonce`를 strict 반환한다. Runner의 인증된 `GET /v1/health`도 같은 identity field와 nonce echo를 포함한다. 두 token은 32-byte 이상이며 서로 재사용하지 않는다. component-health token은 API와 Worker에만, 기존 Runner token은 Runner와 Worker에만 배포한다. process UUID는 재시작 때 바뀌고 `reporter_sequence`는 해당 process UUID 안에서 1부터 단조 증가한다. Worker는 응답의 caller 제공 company ID를 절대 신뢰하지 않고 active deployment expectation별 tenant row를 파생한다. wrong token/nonce/deployment/build/policy/reporter-kind, sequence replay, 미래 `observed_at > DB now()+30s`는 snapshot/outbox 모두 0건으로 거부한다.

상태 query는 active deployment의 expectation과 snapshot만 읽고 age는 DB `received_at`으로 계산한다. expectation 없음 또는 disabled=`not_configured`; valid snapshot 없음과 grace 이내=`unknown`; grace 초과=`down`; expected reporter 1개가 정확히 존재하고 latest age≤2×interval, failures=0, build/capability/policy 일치=`healthy`; age>5×interval 또는 failures≥3=`down`; 나머지와 mismatch 또는 freshness window 안 reporter identity가 2개 이상=`degraded`다. 이전 deployment snapshot은 판정에서 제외한다.

#### handoff root와 immutable `agent_collaboration_handoff_revisions`

`agent_collaboration_handoffs`는 aggregate identity와 현재 lifecycle만 가진다. 047은 root에 `current_revision INTEGER NOT NULL DEFAULT 1 CHECK (current_revision >= 1)`과 nullable `supersedes_handoff_id`를 추가한다. `supersedes_handoff_id`는 `(company_id,supersedes_handoff_id)` tenant composite FK이며 self-reference와 cycle을 거부한다. 기존 `issue_id/from_agent_id/to_agent_id/kind/message/status`는 한 release 동안 current-revision 호환 projection으로 남지만 과거 revision FK의 부모가 아니며 신규 service만 같은 transaction에서 mirror한다.

047은 `agent_collaboration_handoff_revisions`를 다음 계약으로 만든다.

- key: `PRIMARY KEY(company_id, handoff_id, revision)`과 `UNIQUE(company_id, handoff_id, revision, to_agent_id)`.
- base column: `company_id`, `handoff_id`, `revision`, `project_id`, `parent_issue_id`, `target_issue_id`, `meeting_id`, `correlation_id`, `from_agent_id`, `to_agent_id`, `requested_from_agent_id`, `kind`, `legacy_message`, `trust_state`, `created_at`.
- `project_id`, 두 Issue, meeting, Agent는 모두 tenant composite FK다. 047에서는 `target_issue_id`를 nullable FK로만 만든다. 051이 lifecycle-aware constraint를 추가하고, `COL-006E` service가 queued 전 non-null을 같은 transaction에서 강제한다.
- 047은 `agent_meetings.correlation_id`도 추가한다. 기존 meeting마다 UUID 하나를 발급하고, 그 meeting에 연결된 **모든** 기존 handoff revision 1은 같은 값을 사용한다. meeting 없는 handoff만 root별 UUID를 발급한다. `(company_id,id,correlation_id)`를 meeting의 unique key로 만들고 revision의 `(company_id,meeting_id,correlation_id)`가 이를 참조하게 한다. 새 legacy dual-write가 기존 meeting을 참조하면 meeting row를 lock하고 그 correlation을 상속한다.
- 기존 root마다 revision 1을 immutable `legacy_untrusted`로 backfill한다. Project는 existing parent Issue FK에서 결정론적으로 결속하되 correlation, source, provenance를 기존 데이터에서 추정하지 않는다.
- insert 뒤 update/delete를 trigger로 거부한다.

root `(company_id,id,current_revision)`은 revision table `(company_id,handoff_id,revision)`을 `DEFERRABLE INITIALLY DEFERRED` composite FK로 참조한다. 새 root transaction은 root와 revision 1을 함께 insert한다. 새 revision transaction은 immutable child를 먼저 insert하고 `WHERE current_revision=<expectedRevision>` CAS로 root pointer와 호환 projection을 갱신한다. 과거 receipt/attempt/manifest/effect의 FK는 절대 current pointer를 참조하지 않는다.

#### `agent_inbox_receipts` 확장과 `collaboration_delivery_attempts`

receipt 추가 column: `handoff_revision INTEGER NOT NULL DEFAULT 1 CHECK (handoff_revision >= 1)`, `reservation_run_id`, `reserved_at`, `reserved_until`, `idempotency_key`, `bridge_request_id`, `last_delivery_attempt_at`. 실제 migration 순서는 nullable column 추가 → 모든 기존 receipt를 revision 1로 backfill → orphan/recipient drift 0 preflight → 기존 unique/FK 제거 → composite unique/FK 추가 → `SET DEFAULT 1`, `SET NOT NULL`, CHECK 추가다. 신규 repository는 값을 명시하며 default는 legacy compatibility에만 사용한다.

- 기존 `UNIQUE(company_id, handoff_id)`는 `UNIQUE(company_id, handoff_id, handoff_revision)`으로 교체한다.
- `(company_id,handoff_id,handoff_revision,recipient_agent_id)`는 immutable revision의 `(company_id,handoff_id,revision,to_agent_id)`를 참조한다. recipient가 다르면 SQLSTATE `23503`이다.
- reservation은 `queued` 또는 lease가 만료된 `delivered`만 `FOR UPDATE SKIP LOCKED`로 최대 12건 선택한다.
- selected receipt ID만 delivered 처리한다. 수신자 전체 update를 금지한다.

delivery attempt 필수 column: `id`, `company_id`, `receipt_id`, `handoff_id`, `handoff_revision`, `run_id`, `attempt_number`, `status`, `status_version`, `event_version`, `reserved_at`, `reserved_until`, `dispatched_at`, `acknowledged_at`, `bridge_request_id`, `error_fingerprint`.

필수 unique/FK:

- `(company_id, receipt_id, attempt_number)`
- `(company_id, run_id, receipt_id)`
- handoff identity는 immutable revision composite FK를 참조하고 receipt identity와 일치해야 한다.

`collaboration_incorporations`의 최소 ledger도 047에 추가한다. 필수 column은 `id`, `company_id`, `handoff_id`, `handoff_revision`, `effect_kind`, `effect_target_id`, `source_run_id`, `payload_sha256`, `created_at`이며 immutable revision FK와 `(company_id, handoff_id, handoff_revision, effect_kind, effect_target_id)` unique를 둔다. 051은 같은 table에 `response_id`, `manifest_id`, `verification_run_id` FK와 target-state evidence constraint를 additive하게 추가한다.

#### evidence blob → source object → revision artifact

048은 물리 bytes, source provenance, handoff link를 세 층으로 분리한다.

`collaboration_evidence_blobs`는 company 단위 physical content와 quota/GC의 권위 row다. column은 `id`, `company_id`, `sha256`, `byte_size`, `media_type`, `storage_key`, `state=pending|available|gc_pending|gc_retry|absent`, `generation BIGINT>=1`, `owning_publisher_request_id`, `event_version`, `available_at`, `effective_retain_until`, `tombstoned_at`, `gc_generation`, `gc_request_id`, `gc_claimed_by`, `gc_claimed_at`, `gc_claim_until`, `gc_attempt_count`, `gc_last_error_fingerprint`, `gc_next_attempt_at`, `purge_receipt_sha256`, `absent_at`, `created_at`이다. `UNIQUE(company_id,sha256)`, `UNIQUE(company_id,id)`를 두며 storage key는 `<company-id>/<sha256[0:2]>/<sha256>`만 허용한다.

`collaboration_evidence_objects`는 handoff 없이 먼저 만들 수 있는 immutable logical source다. column은 `id`, company/project/source issue composite FK, `publisher_request_id`, `blob_id`, `blob_generation`, `source_kind=verification_run|heartbeat_run|issue_checkpoint`, 대응하는 source FK 세 개, `source_pin_sha256`, `created_at`이다. source kind에 대응하는 FK 정확히 하나만 non-null이어야 한다. 048은 drift preflight 뒤 `issues(company_id,id,project_id)`, `heartbeat_runs(company_id,id,issue_id)`, `issue_verification_runs(company_id,id,issue_id)`, `issue_checkpoints(id,issue_id)` 참조용 unique key를 추가하고 가능한 관계는 composite FK로 고정한다. issue checkpoint처럼 `company_id`가 없는 기존 source는 immutable object insert trigger가 checkpoint→Issue→Project를 join해 세 scope가 모두 일치하지 않으면 거부한다. `blob_generation`은 mutable blob row에 FK를 걸 수 없는 fencing token이므로 `(company_id,blob_id)`만 FK로 결속하고 insert trigger가 현재 generation과 같음을 확인한다. `UNIQUE(company_id,publisher_request_id)`, `UNIQUE(company_id,id,project_id)`를 두고 update/delete를 금지한다.

`collaboration_artifact_manifests`만 immutable handoff revision을 필수로 참조한다. column은 `id`, company/project, `handoff_id`, `handoff_revision`, `evidence_object_id`, `artifact_role=input|response|incorporation|verification|decision`, normalized `relative_path`, blob과 동일한 sha/size/media, `retention_class=collaboration_90d|decision_365d`, nullable `verification_run_id`, `response_id`, `incorporation_id`, `decision_id`, `created_at`이다. Project는 revision과 source object 양쪽에 composite FK로 일치한다. input은 네 source FK가 모두 null이고 나머지 role은 대응 FK만 정확히 하나 필수다. 048은 input/verification constraint, 050은 response FK, 051은 incorporation/decision FK를 additive하게 완성한다. unique는 `(company_id,handoff_id,handoff_revision,artifact_role,relative_path,sha256)`이며 update/delete를 금지한다.

v1 MIME은 `application/json`, `text/plain; charset=utf-8`, `text/markdown; charset=utf-8`, `image/png`, `image/jpeg`, `image/webp` 여섯 개뿐이다. text 계열은 valid UTF-8, JSON은 전체 parse, image는 `.png|.jpg|.jpeg|.webp` 확장자·선언·magic bytes가 일치해야 한다. SVG/HTML/GIF/PDF/archive/executable과 다른 MIME parameter는 거부한다.

quota 값은 single blob 10,485,760 bytes, revision distinct blob 합계 41,943,040 bytes, company physical 2,147,483,648 bytes, reservation TTL 900초다. `collaboration_evidence_quotas(company_id PK,max_bytes,used_bytes,reserved_bytes,version,updated_at)`와 publish reservation을 quota/blob row lock으로 갱신한다. 048은 existing company에 max=2GiB/used=reserved=0/version=1을 insert하고 schema-owner company-insert trigger가 future company에도 만든다. 같은 available digest는 charge 0, 같은 pending digest는 `evidence_blob_busy`, expired owner만 takeover할 수 있다. used/reserved와 revision limit은 manifest row가 아니라 distinct blob ID 합으로 계산한다. bind에서만 reserved 감소+used 증가, purge receipt 결속 뒤에만 used 감소한다.

`collaboration_evidence_publish_reservations`의 필수 column은 `id`, `company_id`, `project_id`, `source_issue_id`, `publisher_request_id`, nullable `handoff_id`, nullable `handoff_revision`, `blob_id`, `blob_generation`, `payload_sha256`, `payload_byte_size`, `media_type`, `source_pin_sha256`, `charge_bytes`, `status=reserved|bound|released|expired`, `event_version`, `expires_at`, `bound_at`, `released_at`, `created_at`, `updated_at`이다. handoff ID/revision은 둘 다 NULL이거나 둘 다 non-null이고 revision mode면 same-company/project immutable revision을 참조한다. `charge_bytes`는 0 또는 `payload_byte_size`이며 `UNIQUE(company_id,publisher_request_id)`, `UNIQUE(company_id,id)`를 둔다. 같은 request ID+canonical request digest는 현재 reservation/결과를 재생하고 다른 payload는 409다.

blob state와 generation 전이는 `absent 또는 신규 → pending(generation+1) → available → gc_pending → absent` 및 `gc_pending → gc_retry → gc_pending`만 허용한다. expired pending takeover도 generation을 증가시켜 늦게 도착한 이전 Runner receipt를 fence한다. available/gc_pending/gc_retry만 `used_bytes`에, pending의 `charge_bytes`만 `reserved_bytes`에 포함한다. bind transaction은 reservation·blob generation/owner, Runner publish receipt와 실제 SHA/size/MIME를 다시 검사한 뒤 blob available, reservation bound, source object, quota, audit/outbox를 함께 commit한다. dedup hit는 `charge_bytes=0`이고 available blob을 변경하지 않은 채 reservation bound와 새 source object만 commit한다.

publish는 두 mode다. `source_object`는 project/sourceIssue/source pin에 결속한 blob+evidence object만 만들고 handoff/manifest는 금지한다. `revision_artifact`는 위 source object를 exact handoff revision manifest에 연결한다. `COL-002B`는 source_object IDs를 same-project input manifest snapshot으로 결속한다. 네트워크 Runner call 동안 DB transaction을 유지하지 않는다.

retention은 manifest 없는 source object 7일, input/response/incorporation/verification은 root 최초 terminal event 뒤 90일, decision은 365일, DB-unbound Runner publish는 24시간이다. root nonterminal 또는 아직 만료되지 않은 reference가 하나라도 있으면 blob을 지우지 않는다. 여러 reference는 가장 늦은 만료를 쓴다. 051 적용 전, lifecycle/state-event가 없거나 terminal timestamp를 계산할 수 없는 manifest reference는 무기한 nonterminal로 취급해 fail-closed하고, 051 적용 뒤에만 terminal 기준 90/365일 계산을 활성화한다. object/manifest metadata는 영구 보존하고 physical bytes만 absent로 바꾼다. 만료 read는 metadata/digest와 HTTP 410을 반환한다.

GC는 5분마다 `(COALESCE(gc_next_attempt_at,tombstoned_at),id)` keyset으로 최대 100 blob을 5분 lease claim하고 Runner purge 최대 동시 4, 개별 30초 timeout으로 처리한다. 실패 backoff는 1분, 5분, 15분, 1시간, 6시간, 이후 24시간이다. 매 실패는 `collaboration.evidence.gc_failed` audit/outbox를 남기고 계속 재시도한다. 055 적용 전에는 아직 없는 alert table에 DML하지 않는다. `OBS-002C`가 적용될 때 attempt 6 이상인 현재 `gc_retry` row를 재생해 `evidence_gc_failed` alert를 열고 이후 6회째부터 같은 dedup alert를 유지한다. offset pagination과 metadata 선삭제는 금지한다.

Runner journal은 `<evidence-root>/.journal/v1/publish/<company-id>/<publisher-request-id>.json`과 `.../purge/<company-id>/<gc-request-id>.json`이다. 64KiB 이하, temp write→file fsync→atomic rename→directory fsync, mode 0440이며 read API가 `.journal`을 거부한다. publish receipt의 strict field는 `schemaVersion=1`, `operation=publish`, `publisherRequestId`, `blobGeneration`, `companyId`, `sourcePinSha256`, `expectedSha256`, `actualSha256`, `byteSize`, `mediaType`, `storageKey`, `deduplicated`, `contentSealed`, `runnerInstanceId`, `runnerBuildRevision`, `runnerCapabilityDigest`, `publishedAt`이다. purge receipt는 `schemaVersion=1`, `operation=purge`, `gcRequestId`, `gcGeneration`, `blobId`, `companyId`, `sha256`, `byteSize`, `mediaType`, `storageKey`, `existedBefore`, `absentAfter=true`, `idempotentReplay`, `runnerInstanceId`, `runnerBuildRevision`, `runnerCapabilityDigest`, `purgedAt`이다. bearer token, absolute host path, 원문 payload는 journal에 쓰지 않는다. 같은 request와 다른 payload는 409, 같은 request 재호출은 byte-identical receipt를 반환하며 journal 없는 missing file 첫 purge는 integrity failure다. orphan publish journal은 `(publishedAt,publisherRequestId)` keyset page 100으로 reconcile하고 24시간 안 DB bind가 없으면 같은 purge 경로로 회수한다. 성공 purge journal은 30일 보존한다.

#### immutable handoff revision의 provenance 확장

049가 `agent_collaboration_handoff_revisions`에 추가할 column:

- `source_kind`: `human | runtime | contract`
- `source_principal_id`, `source_run_id`
- `source_contract_issue_id`, `source_contract_revision`, `source_contract_sha256`

047에서 이미 추가한 `trust_state`는 `trusted | legacy_untrusted`다. 049는 위 provenance constraint와 legacy quarantine만 추가하고 production trusted 생성 path는 열지 않는다. `source_contract_*`는 현재 Issue의 `issue_execution_contracts` provenance를 뜻하며 Collaboration Contract v1 payload는 050이 같은 revision row에 추가한다.

provenance 규칙:

- human: 인증 `source_principal_id`와 같은 company의 active membership 필수, `from_agent_id`는 NULL, run/contract source 금지. UI의 선택 Agent는 비권위 `requested_from_agent_id`에만 저장.
- runtime: `source_run_id` 필수이며 DB trigger가 run Agent를 `from_agent_id`로 파생·검증.
- contract: issue/revision/digest 세 값 필수이며 저장된 execution contract와 digest 일치.
- 신규 public input의 `fromAgentId`는 strict schema가 400으로 거부.
- migration 시 기존 revision은 모두 `legacy_untrusted`; source/hash를 추정하지 않는다.
- nonterminal `legacy_untrusted`는 reserve/dispatch/transition할 수 없다.
- 기존 `kind` check에는 legacy `review | reuse | consultation`과 신규 다섯 kind를 함께 허용한다. trusted row에는 신규 kind만 허용하고, legacy 값을 의미가 비슷하다는 이유로 변환하지 않는다.
- provenance composite FK를 위해 `issue_execution_contracts(issue_id, execution_contract_revision, contract_sha256)` unique를 049에서 추가한다.

#### Contract v1 payload / `collaboration_responses`

050은 별도 중복 request root를 만들지 않고 immutable `agent_collaboration_handoff_revisions`에 `schema_version=1`, canonical `contract_payload`, `contract_sha256`를 추가한다. trusted revision은 세 값이 필수이고 JSON scope/recipient/kind와 해당 revision column이 일치해야 한다. legacy revision은 세 값이 NULL이다.

050은 Contract가 실제 협업 구성을 증명할 수 있도록 `collaboration_routing_plans`도 만든다. 필수 column은 `id`, `company_id`, `correlation_id`, `revision`, `work_type`, `topology=unscored|B|C`, `protocol=contract_v1`, `primary_agent_id`, nullable `specialist_agent_id`, nullable `reviewer_agent_id`, canonical `participant_payload`, canonical `edge_payload`, `derivation_version=route-plan-v1`, `plan_sha256`, `created_at`이며 `(company_id,id,revision)`과 `(company_id,correlation_id,revision)`은 unique이고 insert 뒤 update/delete를 거부한다. B는 서로 다른 primary/reviewer 두 명, specialist NULL, `primary→reviewer`인 `independent_review|challenge` edge 정확히 하나, `maxAgents=2`, `maxHandoffs=1`이다. C는 서로 다른 primary/specialist/reviewer 세 명, `primary→specialist` consult edge와 `primary→reviewer` independent-review/challenge edge가 이 순서로 정확히 둘, `maxAgents=3`, `maxHandoffs=2`다. 단, P4 benchmark의 모든 B/C treatment plan은 reviewer edge kind를 `independent_review`로 고정하며 challenge plan은 corpus, cell, routing allowlist, mode policy 후보에서 모두 제외한다. 따라서 P4/P6의 `{workType,topology,protocol}` tuple에는 kind field가 없어도 `kind=independent_review`가 유일하게 결정된다. `unscored`는 B/C 실험 구성에 해당하지 않는 일반 handoff에만 쓰며 consult→specialist, apply_reuse→reuser, delegate_implementation→implementer인 edgeRole을 kind에서 exact 유도한다. 서로 다른 primary/recipient 2명과 edge 하나를 갖고 어떤 benchmark·mode-policy routing cell에도 들어갈 수 없다. participant와 edge payload는 이 scalar와 exact equality여야 한다.

050은 plan payload에 future handoff ID를 넣는 대신 immutable `collaboration_routing_plan_edges(company_id, routing_plan_id, routing_plan_revision, edge_ordinal, handoff_id, edge_sha256, created_at)`를 둔다. PK는 `(company_id,routing_plan_id,routing_plan_revision,edge_ordinal)`, handoff root는 한 plan revision에 한 번만 결속되도록 `(company_id,routing_plan_id,routing_plan_revision,handoff_id)`도 unique다. B/unscored plan은 edge binding 한 건, C는 두 건을 plan/root/Contract와 같은 transaction에서 모두 만들며 부분 binding을 허용하지 않는다.

각 trusted handoff revision은 same-tenant routing plan의 ID/revision/digest와 자기 edge binding을 FK로 참조하고 Contract의 routingPlan object와 byte-equivalent해야 한다. target 보강이나 재질문으로 같은 root의 immutable child revision이 생기면 같은 edge binding을 상속하며 root current pointer가 가리키는 revision만 current graph parity에 포함한다. historical plan/root/revision은 audit history로 보존하되 현재 count에 섞지 않는다. plan에는 아직 생성되지 않은 handoff ID를 넣지 않는다. 최초 public collaboration은 server가 인증 source/Issue assignment, recipient capability, kind와 독립성에서 independent_review/challenge이면 B, 그 밖이면 unscored plan을 결정론적으로 만든다. C plan은 Owner의 `add_specialist` 결정으로 기존 Reviewer 역할을 새 reviewer root에 재발행하고 specialist edge와 함께 결속하거나 benchmark fixture의 internal provisioning처럼 명시적으로 허용된 control-plane 경로만 새 immutable plan revision으로 만들 수 있다. public body의 topology/protocol/participant/edge/plan ID 또는 digest는 400이며, protocol은 Contract v1 자체에서 `contract_v1`으로 결정된다. 후보 Agent 정렬과 tie-break는 UUID byte order이고 LLM 문장은 plan 권위가 아니다.

`collaboration_responses` PK는 `id`; `(company_id, handoff_id, contract_revision, response_revision)` unique다. contract identity는 immutable handoff revision FK를 참조한다. `responder_agent_id`, `source_run_id`, `outcome`, canonical JSON, digest, 생성 시각을 저장한다. outcome은 `answered | needs_information | declined | blocked`다.

#### root lifecycle column

051이 root에 추가할 column은 `lifecycle_state`, `resolution`, `status_version`, `current_action_owner_type`, `current_action_owner_agent_id`, `current_action_owner_principal_id`, `current_action_owner_system_key`, `next_action`, `deadline_at`, `suspended_from_state`다. owner type별 `agent_id | principal_id | system_key` 정확히 하나만 non-null이고 system key는 `router|worker|projector|review_gate|scheduler` 중 하나다. trusted 신규 root만 lifecycle state와 `status_version >= 1`을 가진다. `legacy_untrusted` root는 `lifecycle_state=NULL`, `status_version=0`인 read-only compatibility row로 남기고 기존 status를 추정 backfill하지 않는다. 051은 legacy ID/reason을 immutable migration report에 기록한다. Owner는 legacy row를 신규 trusted handoff로 재발행하거나 기존 legacy cancel endpoint로만 닫을 수 있다.

#### lifecycle와 decision

권위 상태:

`proposed | queued | delivered | acknowledged | working | responded | incorporated | verified | needs_approval | expired | cancelled | closed`

`closed` resolution은 `verified | rejected | declined` 중 하나다. 다른 terminal은 자체 state를 쓴다.

| 현재 state | actor | 다음 state | 필수 evidence |
|---|---|---|---|
| proposed | Orchestrator/Owner | queued | contract digest, recipient, scope, deadline |
| proposed | routing service | needs_approval | policy/capability/budget/capacity routing decision, suspendedFromState=proposed |
| proposed | routing service | expired | deadline_expired decision과 DB clock evidence |
| proposed | routing service | closed | 영구 부적격 declined routing decision, resolution=declined |
| proposed | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| queued | Worker | delivered | reserved receipt, delivery attempt, bridge request ID |
| queued | control plane | expired | clock evidence |
| queued | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| delivered | Worker | acknowledged | parsed runtime echo와 reserved receipt ID |
| delivered | control plane | expired | clock evidence |
| delivered | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| acknowledged | recipient run | working | active run 또는 checkpoint |
| acknowledged | Worker | responded | schema-valid response ID |
| acknowledged | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| working | Worker | responded | schema-valid response ID |
| working | control plane | needs_approval/expired | blocker bundle 또는 clock evidence |
| working | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| responded | Orchestrator | queued | 새 immutable handoff revision, 새 Contract digest, receipt, owner/deadline |
| responded | Producer/Orchestrator | incorporated | unique downstream effect와 evidence |
| responded | control plane | closed | authorized rejected/declined response evidence |
| responded | control plane | needs_approval | blocker bundle과 suspendedFromState |
| responded | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| incorporated | independent verifier | verified | PASS verification ID와 exact target digest |
| incorporated | Orchestrator | queued | verifier FAIL ID, 새 immutable revision/Contract/receipt와 새 round |
| incorporated | control plane | needs_approval | unresolved critical/conflict bundle |
| incorporated | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| verified | control plane | closed | resolution=verified |
| verified | Owner/Orchestrator | cancelled | reason, principal 또는 trusted system identity |
| needs_approval | Owner | suspendedFromState | decision, reason, evidence digest; 목적 state의 기존 조건을 다시 검사 |
| needs_approval | Owner | cancelled | reason, principal |

표에 없는 edge는 409다. expired, cancelled, closed는 terminal이며 어떠한 actor도 되돌리지 못한다.

비terminal owner 기본은 proposed=`system/router`, queued=`system/worker`, delivered|acknowledged|working=`agent/recipient`, responded=`system/router`, incorporated=`system/review_gate`, verified=`system/router`, needs_approval=`owner/principal`이다. terminal은 owner 세 column, next action, deadline을 모두 null로 만든다. Owner cancel은 모든 trusted nonterminal에서 허용한다. system cancel은 parent Issue/Project cancel, recipient deactivate, policy disable cascade에만 허용하고 `parent_issue_cancelled|project_cancelled|recipient_deactivated|policy_disabled`와 causation event ID가 필수다. 이미 저장된 response/evidence/history는 보존하며 late response/incorporation은 409다.

같은 root의 추가 질의나 verifier FAIL 재작업은 `current_revision + 1` child를 만든 뒤 deterministic routing service가 receipt와 `responded|incorporated → queued`를 같은 transaction에서 소유한다. 다른 service는 receipt/queued를 직접 만들지 않는다. terminal collaboration retry는 기존 root를 되살리지 않는다. 새 handoff ID/revision 1을 만들고 `supersedes_handoff_id`와 기존 correlation ID를 결속한 뒤 routing service를 호출한다.

`collaboration_state_events`는 from/to state, from/to version, actor, reason, `receipt_id`, `response_id`, `manifest_id`, `verification_run_id`, `decision_id`, evidence digest, idempotency key, created_at을 immutable로 저장한다. target state별 필요한 FK 조합을 check/transition service가 강제한다. `(company_id, handoff_id, to_version)`과 `(company_id, idempotency_key)`가 unique다.

`control_idempotency_records`는 `company_id`, `key`, `operation`, `request_sha256`, `http_status`, `response_json`, `created_at`을 가지며 `PRIMARY KEY(company_id,key)`다. 같은 key와 같은 operation/request digest는 저장된 status/body를 그대로 반환하고, operation 또는 digest가 다르면 409다.

`collaboration_incorporations`는 response, downstream issue/work product, evidence object 또는 verification run, effect kind/target을 저장하고 `(company_id, handoff_id, handoff_revision, effect_kind, effect_target_id)` unique로 중복 반영을 막는다.

`collaboration_decisions`는 `id`, tenant/handoff/current revision, question, `allowed_actions`, `approved_transition`, `side_effect_plan`, `impact_preview`, evidence digest, status/status_version, 별도 `event_version`, decided action/reason/principal/time을 저장한다. 계획 JSON은 decision 생성 뒤 immutable이고 status/version과 결정 metadata만 CAS update한다. 사용자 override는 일반 `verified`가 아니라 별도 `override` action/event다.

decision JSON은 additionalProperties=false이며 다음 strict shape다.

```text
approvedTransition? {
  aggregateType: collaboration | issue | mode | alert
  aggregateId: UUID
  fromState: string
  toState: string
  expectedVersion: integer>=0
  requiredEvidenceIds: unique UUID[]
}
sideEffectPlan: 0..10 array<
  { type=create_revision, sourceRevision, targetRevision } |
  { type=create_handoff, kind, recipientAgentId } |
  { type=create_evidence_request, requirements[], responseDeadlineAt } |
  { type=issue_transition, issueId, fromState, toState, expectedVersion } |
  { type=mode_transition, scopeType, scopeId, fromMode, toMode, expectedVersion }
>
impactPreview { summaries: 1..20 string[], affectedIds: unique UUID[], irreversibleActions: [] }
```

`request_evidence` requirements는 1..20개의 `{ id, description, acceptedMediaTypes, verifierKeys }`이고 새 decision에 `suspendedFromState`와 만족 predicate digest를 저장한다. evidence response 뒤 재개는 모든 requirement verifier PASS와 같은 predicate digest를 다시 확인하며, approval 자체가 목적 state evidence를 대신하지 않는다. irreversibleActions는 이 범위에서 항상 빈 배열이고 값이 있으면 needs_approval로도 실행하지 않는다.

#### routing policy와 decision

- `agent_collaboration_capability_revisions`: company/Agent/revision, supported kind/schema/verifier, risk ceiling, max concurrent, effective/expiry, canonical digest, approved principal/time. immutable unique `(company_id,agent_id,revision)`.
- `agent_collaboration_capability_heads`: `(company_id,agent_id)` PK, current revision, CAS용 head version, 별도 event version. 신규 Agent는 head 없음=default deny다.
- `collaboration_routing_policy_revisions`: company, scope `company|project`, scope ID, revision, allowed work types, maxAgents/maxHandoffs/maxRounds/concurrent/cost, effective/expiry, canonical digest, approved principal/time. immutable하다.
- `collaboration_routing_policy_heads`: `(company_id,scope_type,scope_id)` PK, current revision, CAS용 head version, 별도 event version. project head가 company head보다 우선하며 둘 다 없으면 default deny다.
- `collaboration_routing_decisions`: handoff revision, capability/policy revision, routing plan ID/revision/digest와 edge ordinal, outcome `admitted | declined | needs_approval | expired`, reason code, evaluated inputs digest, capacity snapshot, created_at. decision은 immutable하다. evaluated input의 topology/protocol/participant/edge는 caller 값을 복사하지 않고 referenced immutable plan과 현재 handoff graph에서 service가 계산한다.

Owner provisioning은 immutable revision insert+head expected-version CAS+audit+outbox를 한 transaction에서 수행한다. active head가 가리키고 effective≤now<expiry인 revision만 사용한다. capability body는 supportedKinds/schemaNames/verifierKeys, `riskCeiling=low|medium`, maxConcurrentHandoffs 1..12, effectiveAt, expiresAt?, expectedHeadVersion, idempotencyKey다. policy body는 scope, allowedWorkTypes, maxAgents 1..3, maxHandoffs 1..3, maxRounds=1, maxConcurrentHandoffs 1..12, maxCostCents, effectiveAt, expiresAt, expectedHeadVersion, idempotencyKey다.

reason은 아래 순서의 첫 실패 하나만 primary로 저장한다.

```text
routing_policy_missing, routing_policy_not_effective, work_type_not_allowlisted,
recipient_inactive, capability_missing, kind_not_supported, schema_not_supported,
verifier_not_supported, independence_violation, project_scope_mismatch,
deadline_expired, routing_plan_mismatch, cycle_detected, max_depth_exceeded, max_agents_exceeded,
max_handoffs_exceeded, max_rounds_exceeded, budget_exceeded,
capacity_exhausted, admitted
```

admitted는 receipt 생성 후 queued, deadline_expired는 expired, policy/capability/budget/capacity 문제는 needs_approval(suspendedFromState=proposed), 나머지 영구 부적격은 closed/resolution=declined로 간다. 모든 결과는 routing decision/audit/outbox를 남긴다. LLM text는 근거가 아니다. receipt 생성과 queued 전이는 routing service만 하며 create/revise/add/retry/rework는 proposed revision을 만든 뒤 이 service를 호출한다. evaluator 직전 repository는 routing plan의 participant·edge 집합과 같은 correlation에서 **그 exact plan ID/revision을 참조하는 각 handoff root의 current revision** source/recipient/edge ordinal만 비교한다. 과거 plan/root/revision은 현재 parity count에서 제외하되 audit history로 보존한다. B와 unscored는 exact 2 participants/1 current root, C는 exact 3 participants/2 current roots이고 role, 순서, 독립성, Contract limits가 하나라도 다르면 `routing_plan_mismatch`로 거부한다.

#### claim과 synthesis

- `collaboration_claims`: response revision에 속한 claim, evidence manifest IDs, uncertainty, normalized digest.
- `collaboration_claim_stances`: claim별 Agent stance `accept | reject | unknown`, rationale, evidence IDs.
- `collaboration_syntheses`: `accepted | accepted_with_conditions | rejected | inconclusive | needs_approval`, accepted/rejected claim IDs, unresolved risks, source meeting revision, digest.
- `agent_meeting_contributions.confidence`는 nullable legacy column으로 남기되 신규 write와 UI 사용을 중단한다.
- migration 053은 `confidence`의 default와 NOT NULL을 제거한다. legacy 값은 보존하지만 신규 insert는 NULL만 허용하는 trigger를 둔다.

#### projection, alert, mode

- `collaboration_projection_generations`: tenant/projection name, generation UUID, schema version, source snapshot descriptor, status `building|ready|active|failed`, row count/checksum, built-through aggregate-version map digest, timestamps.
- `collaboration_projection_heads`: natural key `(company_id,projection_name)`, active generation ID, pointer version. pointer CAS가 atomic swap이다.
- 모든 projection row는 `(company_id,generation_id,entity_id)` key를 가지며 generation 밖 row를 읽지 않는다.
- `collaboration_overview_projection`: collaboration별 queue rank, state, owner, deadline, bottleneck, freshness, source version, snapshot token.
- `collaboration_decision_projection`: decision question, recommendation, opposition, unresolved risk, expected version, evidence digest.
- `agent_collaboration_workload_projection`: Agent별 working/queued/stale/failure 수와 oldest wait.
- `collaboration_projection_failures`: aggregate/version/error fingerprint/retry/dead-letter.
- `collaboration_alerts`: dedup key, kind, severity, lifecycle `open | acknowledged | snoozed | resolved`, owner, next action, CAS용 status version, 별도 event version, timestamps.

055는 mode 설정과 승인을 한 mutable row에 섞지 않고 다음 table을 만든다.

- `collaboration_mode_policy_revisions`: immutable policy payload. 필수 column은 `id`, `company_id`, `scope_type=company|project|work_type`, nullable `scope_project_id`, nullable `scope_work_type=specification|implementation|seeded_defect_review|conflict_synthesis`, `revision`, `intended_mode=shadow|limited_auto`, `allowed_work_types`, strict JSON `allowed_routing_cells`, `routing_allowlist_sha256`, `query_sha256`, `quality_threshold_sha256`, `allowed_kinds`, `sample_cap`, `max_duration_days`, `max_concurrent_attempts`, `max_attempts_per_parent_issue`, `max_agents`, `max_handoffs`, `max_rounds`, `decision_deadline_seconds`, `per_attempt_cost_ceiling_cents`, `total_cost_ceiling_cents`, `kill_switch_mode=disable|force_solo`, `effective_at`, `expires_at`, canonical `policy_payload`, `policy_sha256`, `created_by_principal_id`, `created_at`이다. routing cell은 `{ workType, topology=B|C, protocol=contract_v1 }` exact tuple이고 tuple identity는 unique다. allowed_routing_cells는 referenced G4 holdout routing allowlist의 non-empty 부분집합이고 `routing_allowlist_sha256`는 그 전체 holdout allowlist의 digest다. allowed_work_types는 allowed_routing_cells의 distinct workType projection과 정확히 같으며 별도 권한 목록으로 확대할 수 없다. `query_sha256`는 이 revision이 평가할 frozen cohort query를, `quality_threshold_sha256`는 OPS-001A1이 만든 immutable live-outcome threshold artifact를 pin한다. limited-auto의 allowedKinds는 정확히 `[independent_review]`이며 모든 selected tuple의 G4 source cell과 실제 plan reviewer edge도 그 kind여야 한다. scope XOR은 company면 두 nullable field가 모두 NULL, project면 same-company Project만 non-null, work_type이면 work type만 non-null이다. `UNIQUE NULLS NOT DISTINCT(company_id,scope_type,scope_project_id,scope_work_type,revision)`과 `(company_id,id)` unique를 둔다. create service는 scope advisory lock에서 `MAX(revision)+1`을 server-side로 할당한다. payload/digest와 scalar column은 같아야 하며 insert 뒤 update/delete를 거부한다.
- `collaboration_mode_policy_approvals`: immutable Owner decision. 필수 column은 `id`, `company_id`, `policy_revision_id`, `policy_sha256`, canonical decision record의 `approval_sha256`, `decision=approved|rejected`, `reason`, `holdout_receipt_sha256`, nullable `shadow_pilot_receipt_sha256`, `usability_receipt_sha256`, `degradation_engine_receipt_sha256`, `independent_review_receipt_sha256`, `evidence_bundle_sha256`, `decided_by_principal_id`, `decided_at`이다. `degradation_engine_receipt_sha256`는 현재 code/config에서 OPS-003A가 먼저 만든 engine/self-test PASS receipt만 가리키며, 뒤에 생성되는 OPS-003B 실제 drill의 `degradation-policy-receipt.json`을 절대 가리키지 않는다. `(company_id,policy_revision_id)` unique라서 rejected policy는 수정·재승인하지 않고 새 revision으로 대체한다. limited-auto approval은 다섯 선행 receipt digest가 모두 non-null이고 현재 reviewed artifact와 일치해야 한다. shadow approval은 holdout/usability/degradation-engine/independent-review digest를 요구하고 shadow-pilot digest는 NULL이어야 한다.
- `collaboration_reactivation_eligibility_receipts`: scheduler가 만드는 immutable one-shot 승격 gate다. 필수 column은 `id`, tenant/scope, `source_degradation_transition_id`, `source_degradation_transition_sha256`, `source_degradation_occurred_at`, `reactivation_source_mode=shadow|disable|force_solo`, nullable recovery-preparation transition/audit/outbox ID, `policy_revision_id`, `policy_sha256`, `approval_id`, `approval_sha256`, `fix_verifier_sha256`, `fix_verifier_finished_at`, `holdout_receipt_sha256`, `holdout_started_at`, `holdout_finished_at`, `independent_review_receipt_sha256`, `independent_review_finished_at`, `policy_created_at`, `owner_approval_decided_at`, `expected_mode_head_version`, `current_mode=shadow`, `source_deployment_ceiling=shadow|limited_auto`, `deployment_ceiling=limited_auto`, `deployment_id`, `deployment_manifest_sha256`, `deployment_revision`, `deployment_status_sha256`, nullable `deployment_approval_sha256`, nullable `deployment_approval_issued_at`, nullable `deployment_preparation_receipt_sha256`, nullable `deployment_preparation_started_at`, nullable `deployment_preparation_finished_at`, `code_sha256`, `config_sha256`, `query_sha256`, `eligible_at`, `expires_at`, `validation_result=pass`, canonical `eligibility_payload`, `eligibility_sha256`, `idempotency_key`, `created_by_system_key=collaboration_degradation_scheduler_v1`, `created_at`이다. eligibility_payload의 모든 scalar/array는 같은 row column과 exact equality이고 eligibility_sha256는 그 canonical JSON digest다. `(company_id,source_degradation_transition_id,policy_revision_id)`와 `(company_id,idempotency_key)`는 unique다. 같은 canonical input과 key의 scheduler replay는 같은 row를 반환하고 다른 input은 conflict다. 만료 뒤 재발급은 금지하며 새 holdout/review/Owner approval을 결속한 새 policy revision으로만 다시 시도한다.

  scheduler는 current mode head와 source degradation transition row를 lock하고 DB `transaction_timestamp()`을 한 번 읽어 `eligible_at=created_at=transaction_timestamp()`으로 직접 설정한다. caller나 artifact가 보낸 eligibility timestamp는 거부한다. source degradation은 해당 scope의 아직 해소되지 않은 최신 system downgrade여야 하고 `source_degradation_occurred_at=source transition.created_at`, `eligible_at-source_degradation_occurred_at>=7 days`여야 한다. evidence timestamp는 caller 복사값이 아니라 referenced immutable source에서 server가 파생한다. `fix_verifier_finished_at=fix generic receipt.finishedAt`, `holdout_started_at/finished_at=holdout specialized receipt.startedAt/finishedAt`, `policy_created_at=policy row.created_at`, `independent_review_finished_at=review receipt.finishedAt`, `owner_approval_decided_at=approval row.decided_at`과 exact equality여야 한다. `holdout_started_at<=holdout_finished_at`, `fix_verifier_finished_at > source_degradation_occurred_at`, `holdout_started_at >= fix_verifier_finished_at`, 새 holdout digest가 source policy의 holdout digest와 다름, `holdout_finished_at < policy_created_at`, `independent_review_finished_at > policy_created_at`, `owner_approval_decided_at > independent_review_finished_at`을 모두 검사하며 approval은 exact 새 holdout/policy/review와 현재 code/config/query의 선행 degradation-engine receipt digest를 참조해야 한다. 새 blind holdout의 full-paired guardrail, 현재 code/config/query와 API/Worker ceiling·deployment revision·health status digest도 모두 PASS여야 한다. source가 disable 또는 force_solo이면 exact Owner `<source>→shadow` 준비 transition 세 ID를 요구하고 source shadow이면 금지한다. source_deployment_ceiling이 shadow이면 `deployment_approval_issued_at=deployment approval.issuedAt`, `deployment_preparation_started_at/finished_at=preparation specialized receipt.startedAt/finishedAt`, `deployment_approval_issued_at > source_degradation_occurred_at`, `deployment_preparation_started_at>=deployment_approval_issued_at`, `deployment_preparation_started_at<=deployment_preparation_finished_at<=eligible_at`인 PASS `phase=reactivation_preparation` receipt와 그 approval digest를 요구하며 exact deployment/status와 일치시킨다. source ceiling이 limited_auto이면 이 다섯 nullable deployment field가 모두 NULL이어야 한다.

  eligibility insert trigger는 `(company_id,source_degradation_transition_id)`에서 transaction advisory lock을 잡고, 같은 source downgrade에 대해 consumption이 없고 DB now보다 늦게 만료되는 기존 row가 하나라도 있으면 policy revision이 달라도 insert를 거부한다. scheduler repository도 같은 lock/query를 먼저 수행한다. 이로써 valid unconsumed eligibility는 source downgrade당 최대 한 건이고 current-mode read의 단일 DTO 선택이 결정론적이다. 기존 row가 만료된 뒤에도 새 holdout/review/Owner approval을 결속한 새 policy revision만 다음 row를 만들 수 있다. insert 직전 `policy.expires_at > eligible_at`을 검사하고 그렇지 않으면 row를 만들지 않은 채 `needs_approval`로 끝낸다. 통과한 경우에만 `expires_at=least(policy.expires_at,eligible_at+interval '24 hours')`로 계산하고 DB constraint `expires_at>eligible_at`을 적용하며 insert 뒤 update/delete를 거부한다.
- `collaboration_reactivation_eligibility_consumptions`: `id`, `company_id`, `eligibility_id`, `activation_transition_id`, `consumed_by_principal_id`, `consumed_at`을 저장한다. `(company_id,eligibility_id)`와 `(company_id,activation_transition_id)`는 각각 unique다. reactivation transition과 consumption은 같은 transaction에서만 insert하며 update/delete를 금지한다.
- `collaboration_mode_heads`: natural key `(company_id,scope_type,scope_project_id,scope_work_type)`를 `UNIQUE NULLS NOT DISTINCT`로 보장하고 `current_mode=force_solo|shadow|disable|limited_auto`, nullable `active_policy_revision_id`, nullable `active_approval_id`, `status_version`, `event_version`, `reason_code`, `actor_type=principal|system`, nullable `actor_principal_id`, nullable `actor_system_key`, `effective_at`, `updated_at`을 가진다. actor 두 ID는 type에 따라 정확히 하나만 존재한다. system actor는 `collaboration_degradation_scheduler_v1`만 허용하며 `shadow|disable|force_solo` 강등만 수행한다. `limited_auto`는 같은 scope·digest의 approved policy/approval 두 FK가 필수다. fail-safe `shadow|disable|force_solo`는 policy 없이도 허용하되 승인된 pilot policy를 사용하는 shadow는 두 FK를 함께 저장한다.
- `collaboration_mode_transitions`: `id`, tenant/scope, from/to mode와 version, nullable policy/approval ID, nullable policy/approval digest, nullable reactivation eligibility ID/digest, `actor_type`, nullable actor principal/system identity, reason code, idempotency key, evidence digest, created_at을 저장하는 immutable history다. actor XOR와 system actor의 강등 전용 constraint는 mode head와 같다. 모든 `to_mode=limited_auto`는 반드시 `from_mode=shadow`인 Owner transition이어야 한다. pending system-downgrade lineage가 있으면 그 `shadow→limited_auto`에 same-tenant eligibility ID/digest가 필수이고, lineage가 없는 최초 shadow activation과 다른 transition에서는 두 eligibility field를 금지한다. `(company_id,idempotency_key)`와 `(company_id,scope...,to_version)`이 unique다.
- `collaboration_quality_window_evaluations`: fixed-window 선택을 보존하는 immutable scheduler ledger다. 필수 column은 tenant/scope, `policy_revision_id`, `policy_sha256`, `approval_id`, `approval_sha256`, `activation_transition_id`, `window_ordinal>=1`, `anchor_at`, `window_start`, `window_end`, `query_sha256`, `quality_threshold_sha256`, `cohort_sha256`, `outcome_ledger_sha256`, `observed_attempts`, `status=pass|fail|insufficient_data`, 실패 criterion 이름 배열, `evaluated_at`, canonical payload/digest다. `(company_id,scope...,activation_transition_id,window_ordinal)`은 `UNIQUE NULLS NOT DISTINCT`이고 update/delete를 거부한다. scheduler는 닫힌 다음 ordinal을 순서대로 정확히 한 번 평가해 insufficient window도 ledger에 남기며, 임의 두 window를 골라 재평가할 수 없다.
- `collaboration_automation_admission_decisions`: limited-auto와 shadow가 동일 pure evaluator를 실행할 때마다 생성하는 immutable 판정이다. 필수 column은 tenant/scope, handoff/revision, `routing_plan_id`, `routing_plan_revision`, `routing_plan_sha256`, `work_type`, `topology=B|C`, `protocol=contract_v1`, canonical tuple의 `routing_cell_sha256`, kind, `requested_action=route|close`, candidate effect digest, mode head version, nullable policy/approval ID와 두 digest, outcome=`admitted|needs_approval|mode_degraded|shadow_only`, reason code, evaluated-input digest, strict canonical `actual_graph_payload`, `actual_graph_sha256`, capacity/cost snapshot, `authoritative_mutation`, nullable attempt ID, idempotency key, created_at이다. actual graph payload는 `{ schemaVersion:1, routingPlanId, routingPlanRevision, routingPlanSha256, participants:[{agentId,role=primary|specialist|reviewer}], edges:[{ordinal,handoffId,handoffRevision,sourceAgentId,recipientAgentId,kind,edgeSha256}] }`만 가지며 participants는 role order, edges는 ordinal order다. repository가 plan row와 각 edge root의 locked current revision에서 payload/digest를 만들고 같은 transaction의 admission decision에 snapshot한다. evaluated input canonical object는 repository가 만든 `selectedRoutingCell={workType,topology,protocol}`, routing plan identity와 이 actual graph digest를 필수로 포함한다. request body나 model output에 selectedRoutingCell/routingPlan/actualGraph가 있으면 400이며 evaluator가 caller 값을 선택하지 않는다. shadow에서는 `outcome=shadow_only`, `authoritative_mutation=false`, attempt ID NULL만 허용한다.
- `collaboration_automation_attempts`: admitted cohort의 immutable root다. 필수 column은 `id`, `company_id`, `policy_revision_id`, `approval_id`, `policy_sha256`, `approval_sha256`, `mode_transition_id`, `admission_decision_id`, `handoff_id`, `handoff_revision`, `parent_issue_id`, `routing_plan_id`, `routing_plan_revision`, `routing_plan_sha256`, `actual_graph_sha256`, `work_type`, `topology=B`, `protocol=contract_v1`, `routing_cell_sha256`, `kind`, `requested_action`, `candidate_effect_sha256`, `automation_admitted_at`, `decision_deadline_seconds`, `decision_deadline`, `observation_cutoff_at`, `reserved_cost_cents`, `code_sha256`, `config_sha256`, `query_sha256`, holdout/shadow/usability/degradation-engine/independent-review receipt digest, `idempotency_key`, `created_at`이다. limited-auto v1 attempt는 B plan만 허용한다. attempt의 plan/tuple/actual-graph digest는 admission decision snapshot과 policy `allowed_routing_cells` member에 모두 같고 query_sha256는 policy revision의 query_sha256와 같아야 한다. repository는 DB `transaction_timestamp()`을 한 번 읽어 `automation_admitted_at=created_at`으로 설정하고 `decision_deadline_seconds=policy.decision_deadline_seconds`, `decision_deadline=automation_admitted_at+decision_deadline_seconds*interval '1 second'`, `observation_cutoff_at=decision_deadline+interval '7 days'`로 파생한다. caller timestamp를 금지하고 service, policy-FK validation trigger, row CHECK로 네 값의 exact equality를 강제한다. `reserved_cost_cents>=0`, `UNIQUE(company_id,handoff_id,handoff_revision)`, `UNIQUE(company_id,idempotency_key)`를 둔다. admission row는 실패·취소되어도 삭제하지 않고 P6 분모에 남긴다.
- `collaboration_automation_attempt_events`: append-only attempt ledger다. 필수 column은 `id`, `company_id`, `attempt_id`, `sequence`, `routing_plan_id`, `routing_plan_revision`, `routing_plan_sha256`, `routing_cell_sha256`, `event_type=started|responded|incorporated|verified|closed|reopened|overridden|failed|expired|cancelled|no_decision|cutoff_classified`, nullable `outcome=sustained|reopened|overridden|failed|expired|cancelled|no_decision`, nullable `actual_cost_cents CHECK(actual_cost_cents>=0)`, nullable source event/evidence ID와 digest, `idempotency_key`, `occurred_at`이다. routing plan/cell identity는 attempt root와 같아야 하고 outbox payload는 root의 workType/topology/protocol/plan identity도 함께 복제·검증한다. `(company_id,attempt_id,sequence)`, `(company_id,attempt_id,idempotency_key)` unique, source event가 있으면 `(company_id,attempt_id,source_event_id)` unique, `UNIQUE(company_id,attempt_id) WHERE event_type='cutoff_classified'` partial unique를 둔다. `cutoff_classified` event만 outcome을 가지며 `occurred_at>=observation_cutoff_at`을 service와 integration test가 강제한다. event append는 attempt row를 `FOR UPDATE`해 다음 sequence를 할당하고 update/delete를 금지한다. cutoff scheduler는 deadline과 cutoff가 지난 뒤 모든 terminal/provider cost event의 coverage를 검사하고, 누락이면 분류 event를 추정 생성하지 않고 `limited_auto_telemetry_incomplete`로 shadow 강등한다.

pending system-downgrade lineage는 scope transition의 `to_version` 순서에서 가장 최근 `to_mode=limited_auto` 뒤에 `actor_type=system AND from_mode=limited_auto AND to_mode IN (shadow,disable,force_solo)` transition이 있고, 그 source transition을 참조한 eligibility consumption+limited_auto transition이 아직 없는 상태다. 중간 Owner `disable|force_solo→shadow` 준비 transition, deployment 변경, 새 policy/approval은 lineage를 해소하지 않는다. mode-transition service와 scheduler는 같은 repository query와 scope lock으로 이 값을 계산하며 request flag나 UI 값으로 대체하지 않는다. pending lineage 동안 `disable|force_solo→limited_auto` direct edge는 eligibility 유무와 무관하게 409이고, 일반 transition table에도 존재하지 않는다.

`R2STUDIO_COLLABORATION_AUTO_CLOSE_MODE`은 DB policy와 별개인 deployment authority ceiling이며 허용값은 `shadow|limited_auto`, 미설정 기본은 `shadow`다. SYS-001C 단계에서는 parser가 `shadow`만 허용하고, `OPS-001A1`이 두 값 parser와 아래 effective-mode 순수 함수를 추가한다.

- ceiling이 `shadow`면 DB head가 `limited_auto`라도 effective mode는 `shadow`며 attempt·비용 reservation·권위 mutation은 0이다. API는 `LIMITED_AUTO_CEILING_REACHED` 409를 반환하고 configured/effective mode를 함께 내보낸다.
- DB head의 `disable|force_solo|shadow`는 ceiling이 `limited_auto`여도 그대로 effective mode가 된다. ceiling은 더 넓은 권한을 자동 활성화하지 않고 DB mode를 축소할 수만 있다.
- ceiling을 `limited_auto`로 높이는 deployment 변경/재시작은 §2.6 `deployment_ceiling` approval receipt가 exact deployment revision, 변경 action, rollback action, 유효 기간을 pin한 경우에만 수행한다. DB mode는 재시작 후에도 shadow로 남고 별도 Owner mode-transition이 성공해야 limited-auto가 된다.
- API와 Worker는 부팅 시 해당 문자열을 strict parse하고 `/api/system/status`에 configured ceiling, DB configured mode, effective mode, deployment revision을 모두 표시한다. 두 process의 ceiling/revision이 다르면 release-ready=false다. 이때 DB mode가 disable 또는 force_solo면 그 더 제한적인 값을 유지하고, DB mode가 shadow 또는 limited_auto일 때만 effective mode를 shadow로 낮춘다.

#### limited-auto hard ceiling과 admission transaction

Owner policy는 아래 v1 hard ceiling을 낮출 수만 있고 높일 수 없다.

- limited-auto v1의 `allowed_kinds`는 정확히 `[independent_review]`이고 allowed_routing_cells는 blind holdout PASS receipt의 exact routing tuple allowlist 중 **topology B** tuple만 고른 non-empty 부분집합이다. consult/apply_reuse/delegate_implementation의 unscored plan, challenge와 topology C는 shadow/offline 비교에만 사용한다. C는 세 Agent·두 handoff가 필요해 maxHandoffs=1과 양립할 수 없다. allowed_work_types는 B tuple들의 distinct projection일 뿐이다.
- `sample_cap`은 1..100, `max_duration_days`는 1..56, `max_concurrent_attempts`는 1..3, `max_attempts_per_parent_issue=1`이다.
- Contract 상한은 `maxAgents<=2`, `maxHandoffs<=1`, `maxRounds=1`, risk=`low`, external action=0이다.
- `decision_deadline_seconds`는 300..86400, `per_attempt_cost_ceiling_cents`는 0..1000000, `total_cost_ceiling_cents`는 per-attempt ceiling 이상 1000000 이하이며 parent contract·Agent/company budget의 더 낮은 값도 통과해야 한다.
- scope, acceptance criterion, verifier, execution budget을 자동 변경하지 않는다. live source apply, candidate 승인, parent Issue `in_review|done`, 외부 action은 limited-auto가 수행할 수 없다.
- 자동 close는 complete provenance, schema-valid response, objective verifier PASS, unresolved critical/conflict 0, scope/budget change 0일 때만 가능하다.

admission service는 tenant shared advisory lock과 mode head row lock을 잡고 다음 순서로 판정한다. `(1)` mode/head expected version, `(2)` active policy·approval·digest·scope, `(3)` effective/expiry, `(4)` handoff revision이 pin한 immutable routing plan과 같은 correlation의 실제 participant/handoff/role/independence/edge count parity, `(5)` 그 plan에서 server가 계산한 canonical selectedRoutingCell의 exact `allowed_routing_cells` membership과 kind/risk/provenance/verifier/conflict/scope/budget, `(6)` parent·concurrency·sample·duration ceiling, `(7)` policy reserved-cost 합계와 Agent/company budget이다. request나 model output이 tuple/plan identity를 선택하지 못한다. topology B exact 2-Agent/1-handoff가 아니거나 workType만 일치하고 topology/protocol/plan digest가 다르면 허용하지 않는다. topology C는 shadow decision까지만 허용하고 limited-auto에서는 `limited_auto_routing_cell_denied`다. 모두 통과할 때만 admission decision, attempt root, 비용 reservation, 권위 routing/close mutation, audit, outbox를 한 transaction에 commit한다. provider 호출 중에는 DB transaction을 유지하지 않고, 실제 비용은 attempt event와 원 provider run에 결속한다. actual cost가 reserved cost를 넘으면 safety violation으로 분류한다.

reason code와 실패 동작은 다음으로 고정한다.

| reason code | 권위 mutation | 결과 |
|---|---:|---|
| `limited_auto_admitted` | 허용 | attempt 생성 뒤 승인된 route/close 한 건만 수행 |
| `limited_auto_mode_inactive`, `limited_auto_policy_missing`, `limited_auto_approval_missing` | 0 | 409, mode/row 추정 생성 금지 |
| `limited_auto_policy_digest_mismatch`, `limited_auto_provenance_incomplete`, `limited_auto_actual_cost_overrun` | 0 | admission 전 위반은 decision과 함께, admitted 뒤 cost overrun은 attempt event와 함께 `disable`·safety alert/audit/outbox를 원자 commit |
| `limited_auto_policy_not_effective`, `limited_auto_policy_expired`, `limited_auto_sample_cap`, `limited_auto_duration_cap`, `limited_auto_total_cost_cap`, `limited_auto_telemetry_incomplete` | 0 | `shadow`로 강등하고 현재 요청은 needs_approval |
| `limited_auto_kind_denied`, `limited_auto_work_type_denied`, `limited_auto_routing_cell_denied`, `limited_auto_risk_denied`, `limited_auto_verifier_missing`, `limited_auto_conflict`, `limited_auto_scope_change`, `limited_auto_budget_change`, `limited_auto_parent_cap`, `limited_auto_concurrency_cap` | 0 | mode는 유지하고 현재 요청만 needs_approval |

한 요청에서 여러 조건이 동시에 실패하면 safety 위반 행 → inactive/missing 행 → shadow 강등 행 → 현재 요청 거절 행 순서와 각 행의 reason-code 열 순서로 첫 code를 고른다. 이미 admitted된 attempt에서 늦게 발견된 safety 위반도 기존 needs-approval/shadow 판정보다 우선하며 `disable > shadow > mode 유지` 순으로 가장 강한 강등을 적용한다. reason code를 임의 generic error로 치환하지 않는다.

shadow는 위 evaluator와 reason code를 byte-identical input digest로 실행하지만 admission attempt, 비용 reservation, receipt/Issue/lifecycle mutation을 만들지 않고 `authoritative_mutation=false` decision만 저장한다. 모든 limited-auto 권위 event는 `attempt_id`, policy revision/digest, approval ID/digest, selected routing tuple/digest가 없거나 attempt root와 다르면 repository에서 거부한다.

055 schema는 `OBS-002A`만 소유하고, 세 mode-policy endpoint는 `OBS-002E`가 strict Owner-only API로 구현한다. policy create는 `{ scopeType, scopeProjectId?, scopeWorkType?, intendedMode, allowedWorkTypes, allowedRoutingCells, routingAllowlistSha256, querySha256, qualityThresholdSha256, allowedKinds, sampleCap, maxDurationDays, maxConcurrentAttempts, maxAttemptsPerParentIssue, maxAgents, maxHandoffs, maxRounds, decisionDeadlineSeconds, perAttemptCostCeilingCents, totalCostCeilingCents, killSwitchMode, effectiveAt, expiresAt, expectedHeadVersion, expectedLatestPolicyRevision, idempotencyKey }`만 받으며 ID/revision/digest/approval은 server-owned다. allowedRoutingCells는 G4 receipt의 exact tuple array 부분집합이고 routingAllowlistSha256는 그 source receipt allowlist digest이며 allowedWorkTypes는 selected tuple의 distinct projection과 같아야 한다. `intendedMode=limited_auto`이면 모든 tuple의 topology는 B, `allowedKinds=[independent_review]`, maxAgents=2, maxHandoffs=1이어야 하고 각 tuple의 G4 benchmark source plan도 independent_review reviewer edge여야 한다. C tuple과 challenge plan은 shadow/offline 평가에만 남긴다. querySha256는 OPS-000/OPS-001A3가 동결·review한 cohort query digest, qualityThresholdSha256는 OPS-001A1의 frozen live-outcome threshold artifact digest여야 하고 OPS-003A engine receipt도 policy approval 전에 current code/config/query와 그 digest를 함께 검증해야 한다. policy decision은 `{ decision=approved|rejected, reason, expectedPolicySha256, holdoutReceiptSha256, shadowPilotReceiptSha256?, usabilityReceiptSha256, degradationEngineReceiptSha256, independentReviewReceiptSha256, idempotencyKey }`만 받는다. mode transition은 `{ scopeType, scopeProjectId?, scopeWorkType?, targetMode, reason, reasonCode, expectedVersion, idempotencyKey, evidenceDigest, policyRevisionId?, policySha256?, approvalId?, approvalSha256?, reactivationEligibilityId?, reactivationEligibilitySha256? }`만 받는다. `limited_auto`와 승인된 pilot `shadow` activation에는 네 policy/approval field가 모두 필수이고 같은 scope·digest의 approved row여야 하며, policy 없는 fail-safe 강등에서는 네 field를 모두 금지한다. policy/approval을 쓰는 최초 activation에서 evidenceDigest는 approval row의 `evidence_bundle_sha256`, pending downgrade 뒤 reactivation에서는 eligibility row의 `eligibility_sha256`와 exact equality여야 하며 다른 digest는 409다. targetMode=limited_auto는 current mode가 shadow일 때만 허용한다. repository가 pending system-downgrade lineage를 발견하면 그 `shadow→limited_auto`에 두 reactivation eligibility field가 필수이고, lineage 없는 최초 `shadow→limited_auto`와 다른 transition에서는 둘 다 금지한다. policy create, Owner decision, mode activation은 서로 다른 transaction/idempotency key/audit event여야 하며 한 endpoint가 자기 생성 policy를 동시에 승인·활성화할 수 없다. system downgrade와 eligibility 생성은 public API가 아니라 degradation scheduler repository method만 호출한다.

reactivation transition endpoint는 먼저 `(company_id,idempotency_key)` record를 확인한다. 같은 operation/request digest의 완료 record가 있으면 eligibility의 현재 consumed 상태를 다시 판정하지 않고 저장된 최초 status/body를 그대로 반환하며, key가 같고 digest가 다르면 409다. 새 요청만 scope advisory lock, source degradation과 같은 transaction advisory lock, mode head/eligibility row lock 아래 DB `transaction_timestamp()`으로 `now>=eligible_at`과 `now<expires_at`, `now-source_degradation_occurred_at>=7 days`를 다시 계산한다. 이어 eligibility row의 company/scope, canonical digest, `expected_mode_head_version=expectedVersion`, unconsumed, current mode shadow, exact policy/approval/query, source degradation lineage, ordered fresh evidence PASS와 request `evidenceDigest=eligibility_sha256`를 검사한다. API·Worker의 current configured ceiling, active deployment ID/manifest digest/revision과 static status digest는 eligibility에 pin된 `limited_auto`/ID/manifest/revision/digest와 exact equality여야 하며 health snapshot도 아직 fresh/release-ready여야 한다. 검증과 final mode head CAS, transition, eligibility consumption, audit, outbox, 성공 idempotency record 중 하나라도 실패하면 모두 rollback한다. 임의 evidenceDigest, 과거 approval, 미래 eligibleAt, 이미 소비된 eligibility의 새 요청, eligibility 생성 뒤 head/deployment/status 변경, failed deployment-preparation receipt는 409이고 authoritative mutation은 0이다.

reactivation 409 code는 `REACTIVATION_ELIGIBILITY_REQUIRED`, `REACTIVATION_ELIGIBILITY_INVALID`, `REACTIVATION_ELIGIBILITY_EXPIRED`, `REACTIVATION_ELIGIBILITY_CONSUMED`, `REACTIVATION_HEAD_DRIFT`로 고정하며 위 검증 순서의 첫 실패를 반환한다.

세 API의 실패 contract도 고정한다. strict shape/scope XOR/ceiling/시간 역전은 400, Owner membership 부재는 403, 다른 tenant 또는 존재하지 않는 ID는 정보 비노출 404, stale head/revision·digest drift·중복 decision·같은 idempotency key의 다른 body·expired approval은 409다. 성공 응답은 저장된 policy/approval/head ID·revision/version·digest와 audit/outbox ID만 반환한다. 오류는 §6의 `collaborationApiErrorV1`을 사용하며 DB constraint/stack/credential은 노출하지 않는다. 응답 유실 재시도는 같은 idempotency key와 byte-identical canonical body만 허용한다.

rebuild는 REPEATABLE READ source snapshot에서 inactive generation을 만든 뒤 outbox를 aggregate별 version으로 catch-up한다. 모든 source mutation repository는 tenant별 shared transaction advisory lock을 취하고, final verifier/swap은 같은 key의 exclusive transaction advisory lock을 짧게 취한다. exclusive lock 안에서 source `event_version` map과 generation version map/checksum을 다시 비교하고 일치할 때만 head pointer를 CAS swap한다. global sequence/UUID 순서를 high-watermark로 사용하지 않는다.

## 6. 고정 TypeScript 계약

`src/shared/collaboration-contract.ts`가 DB/API/Worker/UI 생성 타입의 단일 source다. 최소 export는 다음과 같다.

- `collaborationKinds`, `collaborationKindSchema`, `CollaborationKind`
- `collaborationLifecycleStates`, `collaborationLifecycleStateSchema`, `CollaborationLifecycleState`
- `collaborationResponseOutcomes`, `CollaborationResponseOutcome`
- `collaborationContractV1Schema`, `CollaborationContractV1`
- `collaborationResponseV1Schema`, `CollaborationResponseV1`
- `collaborationRoutingPlanV1Schema`, `CollaborationRoutingPlanV1`, `deriveRoutingPlanV1`
- `canonicalizeCollaborationPayload(value)` — object key 정렬, UTF-8, 줄바꿈 LF
- `digestCollaborationPayload(value)` — canonical bytes SHA-256
- `collaborationRuntimeContextSchema`
- `collaborationRuntimeResultSchema`
- `actionOwnerV1Schema`, `ActionOwnerV1`
- `collaborationApiErrorV1Schema`, `CollaborationApiErrorV1`

모든 object는 strict이며 JSON Schema `additionalProperties=false`와 일치한다. optional field는 생략만 허용하고 명시된 nullable field 외 `null`은 금지한다. 모든 문자열은 trim 후 길이를 검사하고 CRLF/CR을 LF로 정규화한다. canonicalizer는 `undefined`, sparse array, duplicate semantic key, `NaN`, `Infinity`, `-Infinity`, `-0`을 거부하고 parse/정규화가 끝난 값만 digest한다.

Contract v1 필수 shape:

```text
schemaVersion=1
scope { companyId, projectId, parentIssueId, followUpIssueId?, meetingId?, correlationId }
source
  { kind=human, principalId }
  | { kind=runtime, agentId, runId, executionContract { issueId, revision, sha256 } }
  | { kind=contract, agentId, executionContract { issueId, revision, sha256 } }
kind consult | independent_review | apply_reuse | delegate_implementation | challenge
workType specification | implementation | seeded_defect_review | conflict_synthesis
routingPlan { id, revision, sha256, topology: unscored | B | C, protocol: contract_v1,
              edgeOrdinal: 1 | 2, edgeRole: specialist | reviewer | reuser | implementer }
question                     // 정확히 한 개, 3..2000자
reason                       // 3..2000자
recipient { agentId, selectionReason, requiredIndependence }
artifacts[] { manifestId, role, relativePath, sha256, byteSize, mediaType }
expectedOutput { schemaName, acceptanceCriteria[], verifierKeys[] }
limits { priority, deadlineAt, maxAgents, maxHandoffs, maxRounds, maxIterations, maxFailures, maxRuntimeSeconds, maxCostCents, maxExternalActions }
stopConditions[]
escalationConditions[]
```

모든 object는 추가 key를 금지한다. UUID는 lowercase canonical UUID, digest는 64 lowercase hex, timestamp는 RFC3339 UTC다. field별 고정 제약은 다음과 같다.

- `scope.followUpIssueId`와 `meetingId`만 optional이다. correlation은 server가 root 생성 전에 발급하므로 revision 1에도 필수다. handoff ID, handoff revision, receipt ID, future run ID는 Contract payload에 넣지 않고 DB identity/FK로 결속한다.
- `routingPlan`은 server-owned이며 public input으로 받을 수 없다. ID/revision/digest/topology/protocol은 050의 immutable plan row와 같고 edgeOrdinal의 from/to/role은 이 Contract의 source·recipient·kind와 같아야 한다. B는 edgeOrdinal=1·edgeRole=reviewer만, C는 ordinal 1 specialist와 ordinal 2 reviewer를 정확히 한 번씩 사용한다. unscored는 kind별 specialist/reuser/implementer edge 하나만 허용하고 routing allowlist에서 금지한다. Contract limits는 B에서 maxAgents=2/maxHandoffs=1, C에서 maxAgents=3/maxHandoffs=2, unscored에서 maxAgents=2/maxHandoffs=1과 정확히 같아야 하며 실제 correlation graph가 계획보다 적거나 많아도 verifier FAIL이다.
- source union은 정확히 한 branch만 허용한다. human은 Agent/run/executionContract 금지, runtime은 principal 금지 및 execution run/Agent/Issue와 일치, contract는 principal/run 금지 및 stored execution-contract digest와 일치한다.
- `recipient.selectionReason`은 3..1000자, `requiredIndependence=none|different_agent|different_principal_and_agent`다. independent_review/challenge는 `different_principal_and_agent`, 나머지는 최소 `different_agent`다.
- `artifacts`는 1..32개 input manifest snapshot이며 `role=input`, unique manifestId, normalized relative path, byteSize 1..10,485,760, §5.2 MIME allowlist만 허용한다. source object를 직접 ID로 넣지 않는다.
- `acceptanceCriteria`는 1..20개의 `{ id, statement, verifierKeys }`다. id는 같은 Contract 안에서 unique한 `AC-[A-Z0-9][A-Z0-9-]{0,62}`, statement는 3..2000자, verifierKeys는 1..8 unique string이다. `expectedOutput.verifierKeys`는 모든 criterion verifierKeys의 byte-sort unique union과 정확히 같고 1..16개다.
- schemaName은 kind table 값과 정확히 일치한다. priority는 `low|normal|high|critical`, deadlineAt은 생성 시각보다 미래다. maxAgents 1..3, maxHandoffs 1..3, maxRounds 0..1, maxIterations 1..20, maxFailures 0..5, maxRuntimeSeconds 1..86,400, maxCostCents 0..1,000,000, maxExternalActions 0..100이다. 0보다 큰 비용·external action은 별도 유효 approval digest 없이는 routing needs_approval이다.
- stopConditions는 1..20개의 `{ code, description }`, escalationConditions는 1..20개의 `{ code, description, ownerType }`다. code는 `deadline_reached|iteration_limit|failure_limit|cost_limit|external_action_limit|no_progress|missing_evidence|scope_change|conflict|dependency_unavailable`, ownerType은 `agent|owner|system`이며 code는 각 배열에서 unique다.

Response v1 필수 shape:

```text
schemaVersion=1
handoffId
contractRevision
responseRevision
responderAgentId
sourceRunId
kind
schemaName
acknowledgedReceiptIds[]      // 1..12, unique
outcome answered | needs_information | declined | blocked
claims[] { id, text, evidenceManifestIds[], counterexample?, selfReportedUncertainty? }
knownUnknowns[]
recommendation? { summary, alternatives[], followUpActions[] }
details?                      // answered일 때만 아래 kind별 strict union
requestForInformation? { requestedPrincipalType, requestedPrincipalId?, requestedSystemKey?, questions[], deadlineAt }
decline? { code, reason }
blocker? { code, unblockOwnerType, unblockOwnerId?, unblockSystemKey?, unblockCondition }
```

`kind`는 immutable request revision의 kind, `schemaName`은 request의 `expectedOutput.schemaName`과 정확히 같아야 한다. responseRevision은 1 이상의 연속 정수이고 responderAgentId/sourceRunId/outcome은 DB column과 payload가 일치해야 한다. Runtime은 자신에게 전달된 receipt ID를 최소 1개 echo해야 하며 알 수 없는 ID, 중복 ID, 다른 Agent receipt, 다른 run reservation은 전체 response를 configuration error로 거부한다. claims는 최대 50개, claim id는 response 안에서 unique한 `CL-[A-Z0-9-]{1,63}`, text 3..5000자, evidenceManifestIds 1..32 unique UUID, counterexample 3..5000자, selfReportedUncertainty integer 0..100이다. knownUnknowns는 최대 20개 unique 3..2000자다.

outcome별 XOR는 다음과 같다.

| outcome | 필수 | 금지 |
|---|---|---|
| `answered` | claims 1개 이상, recommendation, kind details | requestForInformation, decline, blocker |
| `needs_information` | requestForInformation | recommendation, details, decline, blocker |
| `declined` | decline | recommendation, details, requestForInformation, blocker |
| `blocked` | blocker | recommendation, details, requestForInformation, decline |

recommendation summary는 3..5000자다. alternatives는 0..10개의 `{ id, summary, tradeoff, mutualExclusionGroup? }`이며 id unique, 각 text 3..2000자, 같은 mutualExclusionGroup은 상호 배타 대안 2개 이상일 때만 쓴다. followUpActions는 0..20개의 `{ id, action, ownerType, ownerId?, ownerSystemKey?, evidenceManifestIds[] }`이며 ownerType별 ID XOR를 강제한다. requestForInformation의 principal type은 `agent|owner|system`, questions는 1..10개 unique 3..2000자이고 해당 owner ID/system key XOR를 강제한다. decline code는 `out_of_scope|unsupported_capability|conflict_of_interest|budget_exceeded|deadline_impossible`; blocker code는 `missing_credential|dependency_unavailable|missing_evidence|scope_approval|required_human_decision|budget_exhausted`다.

kind별 `expectedOutput.schemaName`과 필수 body는 다음으로 고정한다.

| kind | schemaName | `details` 필수 shape | 금지 |
|---|---|---|---|
| `consult` | `consultation.response.v1` | `{ answer, alternativeIds[], citedClaimIds[] }` | workspace 수정, 승인 판정 |
| `independent_review` | `independent-review.response.v1` | `{ criterionFindings[] { criterionId, verdict, severity, evidenceManifestIds[], counterexample? }, overallVerdict }` | 원본 수정, Producer와 동일 principal |
| `apply_reuse` | `reuse-application.response.v1` | `{ sourceManifestIds[], compatibility, appliedEffects[] { effectKind, effectTargetId }, compatibilityVerificationRunId }` | source 없는 “재사용”, 게임 파일 hard-code |
| `delegate_implementation` | `delegated-implementation.response.v1` | `{ candidateReceiptManifestId, changeManifestIds[], verifierRunIds[], remainingRisks[] }` | live source 직접 반영, 자기 승인 |
| `challenge` | `challenge.response.v1` | `{ challengedClaimIds[], stance, counterEvidenceManifestIds[], round }`, stance=`accept|reject|unknown`, round=1 | 새로운 무관 scope, 2회 이상 round |

consult answer는 3..10000자이고 alternativeIds/citedClaimIds는 각각 unique하다. review finding은 Contract criterion을 정확히 한 번씩 포함하며 verdict=`pass|fail|needs_evidence|not_applicable`, severity=`critical|high|medium|low|info`, overallVerdict=`pass|fail|needs_approval`이다. fail/needs_evidence에는 evidence 또는 counterexample이 필수이고 critical/high fail이 있으면 overall pass를 금지한다. reuse compatibility=`compatible|compatible_with_changes|incompatible`; incompatible에는 appliedEffects가 0이어야 한다. effectKind=`issue_update|work_product|decision_input|candidate_change`다. implementation remainingRisks는 `{severity,summary,evidenceManifestIds[]}` 최대 20개다. challenge의 reject stance에는 counterEvidenceManifestIds 1개 이상이 필수다.

이 다섯 schema는 `collaborationResponseV1Schema`의 outcome→kind 이중 discriminator로 검증한다. 자유문자 response를 success로 취급하지 않는다.

`issue_execution_contracts.collaboration_plan_format_version`은 기존 format 1~3 row/digest를 수정하지 않는다. 신규 format 4만 `CollaborationPlanDirectiveV1`을 사용한다.

```text
{ schemaVersion=1, requests: 0..3 array<{
  localId unique string,
  kind,
  workType,
  question,
  reason,
  recipient: { agentId } | { capabilityQuery { requiredKind, requiredSchemaName } },
  sourceArtifactCriterionIds unique string[],
  expectedOutput,
  limits,
  stopConditions,
  escalationConditions
}> }
```

directive는 아직 생성되지 않은 handoff/run/receipt/correlation/meeting ID나 provenance를 포함하지 않는다. trusted collaboration 생성 service가 localId와 현재 execution-contract revision/digest, server identity, published source manifest를 결속해 Contract v1을 materialize한다. format 1~3 payload는 byte-for-byte 유지하고 format 4 parser로 묵시 변환하지 않는다.

## 7. 고정 API 계약

모든 projection 응답은 다음 metadata를 포함한다.

```text
observedAt
projectionSnapshot
projectionSchemaVersion
unprocessedBacklog
oldestCommittedUnprocessedAgeMs
freshness: fresh | delayed | stale | rebuilding
```

### 7.1 조회

| endpoint | 최소 역할 | 응답 책임 |
|---|---|---|
| `GET /api/system/status` | viewer | API/Worker/Runner/projection 판정과 마지막 관측 시각 |
| `GET /api/collaboration/overview` | viewer redacted, operator 전체 | decision/stale/blocked/in-progress queue와 workload 요약 |
| `GET /api/collaboration/bottlenecks` | operator | SLA, evidence, receipt drift, owner 누락, retry 병목 |
| `GET /api/collaboration/decisions` | Owner | 결정 질문, 추천/반대, 위험, expectedVersion, digest |
| `GET /api/collaborations/:id` | scope viewer 또는 operator | Evidence Thread 전체; viewer는 raw message/path/blob redacted |
| `GET /api/agents/:id/collaboration-timeline` | viewer redacted, operator 전체 | workload와 최근 collaboration transition |
| `GET /api/collaboration-modes/current` | Owner | authoritative mode head, active policy/approval, pending downgrade와 현재 one-shot reactivation eligibility ID/digest/expiry/blocker |
| `GET /api/collaboration-evidence/:id` | authorized operator/Owner | immutable bytes, `ETag: "sha256:<64hex>"`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` |

collection은 `limit 1..100`, stable sort와 opaque `cursor`를 사용한다. cursor에는 projection snapshot과 endpoint별 tuple이 결속된다: overview `(queueRank ASC, deadlineAt ASC NULLS LAST, id ASC)`, bottlenecks `(severityRank ASC, detectedAt ASC, id ASC)`, decisions `(deadlineAt ASC NULLS LAST, createdAt ASC, id ASC)`, agent timeline `(occurredAt DESC, eventId DESC)`. cursor generation이 current head와 다르면 409 `PROJECTION_SNAPSHOT_CHANGED`와 새 snapshot을 반환하며 묵시적으로 첫 page를 주지 않는다. 이전 generation은 head swap 뒤 24시간 read-only로 보존한 후 active cursor가 없어야 GC한다.

DTO 최소 field는 다음으로 고정한다.

- overview item: `id`, `issueIdentifier`, `projectName`, `kind`, `state`, `resolution`, `trustState`, `currentActionOwner`, `nextAction`, `deadlineAt`, `stateEnteredAt`, `waitMs`, `bottleneckCodes`, `decisionRequired`, `sourceSummary`, `evidenceCompleteness`.
- bottleneck: `id`, `kind`, `severity`, `detectedAt`, `owner`, `nextAction`, `unblockCondition`, `collaborationId`, `issueId`, `sourceEvidenceIds`.
- decision: `id`, `collaborationId`, `question`, `recommendedAction`, `opposingClaimIds`, `unresolvedRiskIds`, `impactPreview`, `allowedActions`, `expectedVersion`, `evidenceDigest`.
- detail: `collaboration`, `contractRevision`, `thread.nodes`, `thread.edges`, `claims`, `incorporations`, `verification`, `decisionHistory`, `alerts`.
- thread node: `id`, `type`, `actor`, `occurredAt`, `title`, `summary`, `sourceIds`, `artifactLinks`, `digest`, `trustState`.
- thread edge: `from`, `to`, `relation=continues|responds_to|disagrees_with|incorporates|verifies|decides`.
- agent timeline: `agent`, `capacity`, `queuedCount`, `workingCount`, `staleCount`, `oldestWaitMs`, `recentFailures`, `events`.
- current mode: `scope`, `head { currentMode, statusVersion, activePolicyRevisionId, activeApprovalId, updatedAt }`, `configuredCeiling`, `effectiveMode`, `deployment { id, manifestSha256, revision, statusSha256, observedAt, releaseReady }`, `pendingSystemDowngrade { transitionId, transitionSha256, occurredAt, sourceMode } | null`, `reactivationEligibility { id, sha256, policyRevisionId, policySha256, approvalId, approvalSha256, expectedModeHeadVersion, eligibleAt, expiresAt, deploymentId, deploymentManifestSha256, deploymentRevision, deploymentStatusSha256 } | null`, `reactivationBlockerCodes[]`, `nextAction`.

`GET /api/collaboration-modes/current` query는 strict `{ scopeType, scopeProjectId?, scopeWorkType? }` XOR만 받는다. projection이 아니라 scope advisory lock 없는 authoritative read transaction에서 mode head, pending lineage, exact current deployment status와 아직 소비되지 않고 `DB now>=eligible_at AND DB now<expires_at`인 eligibility를 함께 읽고 `Cache-Control: no-store`로 반환한다. 같은 source downgrade/policy에 eligibility는 최대 한 건이며 없으면 ID/SHA를 추정하지 않고 null과 blocker code를 반환한다. UI는 transition 직전에 이 endpoint를 다시 읽어 `expectedVersion`, eligibility ID/SHA, evidenceDigest를 채우며 stale 409에서는 서버가 반환한 current snapshot으로만 갱신한다.

`reactivationBlockerCodes`는 byte-sorted unique subset of `NO_PENDING_DOWNGRADE | MODE_NOT_SHADOW | COOLDOWN_PENDING | FIX_VERIFIER_MISSING | FRESH_HOLDOUT_MISSING | POLICY_MISSING | POLICY_EXPIRED | INDEPENDENT_REVIEW_MISSING | OWNER_APPROVAL_MISSING | DEPLOYMENT_NOT_READY | ELIGIBILITY_NOT_ISSUED | ELIGIBILITY_EXPIRED | ELIGIBILITY_CONSUMED`인 닫힌 union이다. valid eligibility가 있으면 빈 배열과 `nextAction=submit_reactivation`, 없으면 최소 한 code와 `nextAction=wait|fix|run_holdout|create_policy|request_review|request_approval|prepare_deployment|refresh` 중 하나를 server가 결정한다. client가 blocker나 nextAction을 계산하지 않는다.

### 7.2 mutation

| endpoint | 소유 카드 | 역할 |
|---|---|---|
| `POST /api/collaborations` | `COL-002B` | operator/Owner |
| `POST /api/agents/:id/collaboration-capability-revisions` | `COL-006A` | Owner |
| `POST /api/collaboration-routing-policy-revisions` | `COL-006A` | Owner |
| `POST /api/collaboration-decisions/:id/actions` | `COL-004B` | Owner |
| `POST /api/collaborations/:id/retries` | `COL-004B` | operator/Owner |
| `POST /api/collaborations/:id/cancellations` | `COL-004B` | Owner |
| `POST /api/collaboration-mode-policy-revisions` | `OBS-002E` | Owner |
| `POST /api/collaboration-mode-policy-revisions/:id/decisions` | `OBS-002E` | Owner |
| `POST /api/collaboration-modes/transitions` | `OBS-002E` | Owner |
| `PATCH /api/alerts/:id` | `OBS-002D` | operator/Owner |

모든 body는 strict Zod discriminated union이며 추가 key는 400이다. `POST /api/collaborations`가 받는 field는 다음뿐이다.

```text
projectId, parentIssueId, followUpIssueId?, continuesCollaborationId?
recipientAgentId, requestedFromAgentId?
kind, workType, question, reason, sourceEvidenceObjectIds[]
expectedOutput { schemaName, acceptanceCriteria[], verifierKeys[] }
limits { priority, deadlineAt, maxAgents, maxHandoffs, maxRounds, maxIterations, maxFailures, maxRuntimeSeconds, maxCostCents, maxExternalActions }
stopConditions[], escalationConditions[], idempotencyKey
```

`companyId`, `correlationId`, `sourceKind`, `sourcePrincipalId`, `fromAgentId`, topology, protocol, participant/edge 목록, routing plan ID/digest와 그 밖의 digest는 server-owned라 input에 있으면 400이다. server는 인증 principal과 membership을 결속하고, `continuesCollaborationId`가 있으면 검증된 기존 correlation을 상속하며 아니면 새 correlation을 만든다. `sourceEvidenceObjectIds`의 current bytes/digest/verifier를 재검증하고 §5.2 `route-plan-v1` 결정 함수를 실행해 immutable routing plan, 새 revision 소유의 input manifest snapshot과 Contract v1 revision 1을 같은 transaction에서 만든다. 최초 public request는 kind에 따라 B 또는 unscored plan만 만들며 C 전환은 별도 authorized decision이 새 plan revision과 두 Contract edge를 원자 생성한다. `followUpIssueId`가 생략된 revision 1은 `target_issue_id=NULL`, lifecycle `proposed`로만 저장된다. routing accept가 follow-up Issue를 만들면 revision 1을 수정하지 않고 해당 ID를 Contract scope와 `target_issue_id`에 넣은 revision 2 및 동일 evidence object를 참조하는 새 immutable input manifest snapshot을 만든다. raw workspace artifact는 이 API가 읽지 않으며 먼저 Worker→Runner evidence publish를 거쳐야 한다.

capability/policy provisioning body는 §5.2의 field만 허용한다. Owner membership, revision canonical digest, expected head version, effective/expiry를 검증하고 immutable revision과 head CAS를 한 transaction에 둔다. 같은 idempotency key+payload는 저장 응답, 다른 payload는 409다. active revision이 없으면 server가 capability/policy를 추정하거나 자동 seed하지 않는다.

decision action 공통 field는 `action`, `reason(3..5000)`, `expectedVersion`, `idempotencyKey`, `evidenceDigest`다. action별 추가 field와 effect는 다음으로 고정한다.

| action | 추가 field | effect |
|---|---|---|
| `approve` | 없음 | decision의 immutable `approved_transition`과 precomputed side effect만 적용 |
| `reject` | 없음 | response evidence가 있으면 `closed/rejected`, 아니면 `needs_approval` 유지 |
| `request_evidence` | `requirements[]`, `responseDeadlineAt` | `needs_approval`, 새 evidence 요청 decision |
| `add_specialist` | `agentId`, `question`, `responseDeadlineAt` | 같은 correlation의 새 `consult` handoff |
| `add_reviewer` | `agentId`, `criterionIds[]`, `responseDeadlineAt` | 같은 correlation의 새 `independent_review` handoff |
| `revise_scope` | `replacement { question, reason, sourceEvidenceObjectIds[], expectedOutput, limits, stopConditions[], escalationConditions[] }` | 같은 root의 새 immutable proposed revision 뒤 routing service 호출 |
| `pause_issue` | `issueExpectedVersion` | 기존 Issue state service로 `paused` |
| `resume_issue` | `issueExpectedVersion`, `resumeTarget=todo` | 기존 Issue state service로 `todo` |
| `reassign_issue` | `issueExpectedVersion`, `agentId` | Issue assignment CAS |
| `cancel_collaboration` | 없음 | 비terminal root를 `cancelled` |
| `override` | `overridePolicyId`, `targetAction=approve|reject|cancel_collaboration`, `supportingEvidenceIds[]` | policy와 evidence가 허용한 targetAction만 실행; verifier/provenance 조건 우회 금지 |

decision row는 `allowed_actions`, `approved_transition`, `side_effect_plan`, `impact_preview`, `evidence_digest`를 immutable JSON/digest로 저장한다. 요청 action이 allowlist나 plan에 없으면 409다.

cancel body는 `{ reason, expectedVersion, idempotencyKey }`만 허용한다. Owner는 모든 trusted nonterminal state를 cancel할 수 있다. system cascade는 `parent_issue_cancelled|project_cancelled|recipient_deactivated|policy_disabled` reason과 causation event가 있을 때만 같다. queued/delivered receipt는 같은 transaction에서 cancelled 처리하고 acknowledged 이후 receipt/response/evidence는 이력으로 보존한다. late response/incorporation은 409다. decision action과 legacy PATCH도 이 cancellation service만 호출한다.

retry body는 `reason`, `expectedVersion`, `idempotencyKey`, `responseDeadlineAt`이다. `responded|incorporated`에서는 같은 root에 새 revision/receipt를 만들고 queued로 전이한다. terminal에서는 새 root를 만들고 `supersedes_handoff_id`와 correlation을 상속한다. 그 외 state는 409다.

mode-policy create/decision body는 §5.2의 strict 형식을 그대로 쓴다. mode transition body는 `{ scopeType, scopeProjectId?, scopeWorkType?, targetMode, reason, reasonCode, expectedVersion, idempotencyKey, evidenceDigest, policyRevisionId?, policySha256?, approvalId?, approvalSha256?, reactivationEligibilityId?, reactivationEligibilitySha256? }`만 받는다. `scopeType=company`이면 scope optional 두 field를 모두 금지하고, `project`는 `scopeProjectId`만, `work_type`은 `scopeWorkType`만 필수다. Owner가 `limited_auto` 또는 pilot `shadow`를 활성화할 때는 policy/approval ID·SHA 네 field가 모두 필수이며 active head/scope/digest/approval/effective/expiry/allowlist가 일치하지 않으면 409다. 최초 policy activation의 evidenceDigest는 approval `evidence_bundle_sha256`, pending system-downgrade lineage 뒤 재활성화의 evidenceDigest는 eligibility `eligibility_sha256`와 같아야 한다. 모든 targetMode=limited_auto는 current mode=shadow일 때만 허용한다. pending system-downgrade lineage 뒤 limited_auto 재활성화에는 eligibility ID·SHA가 추가로 필수이고 service가 §5.2 one-shot contract를 검증·소비한다. lineage 없는 최초 shadow→limited_auto와 다른 transition은 eligibility 두 field를 금지한다. Owner의 `disable|force_solo`와 scheduler의 fail-safe `shadow|disable|force_solo`는 policy/approval·eligibility field를 모두 금지한다. scheduler는 public body를 위조하지 않고 고정 system actor/reason code를 쓰는 repository method로만 강등하며 eligibility 생성은 별도 internal repository method다. alert body는 `{ action=acknowledge, ...common } | { action=snooze, snoozedUntil, ...common } | { action=resolve, resolutionEvidenceId, ...common }`이며 common은 `reason`, `expectedVersion`, `idempotencyKey`다.

성공은 새 state/version, `auditEventId`, `outboxEventId`, 입력 idempotency key를 반환한다. 같은 key와 같은 operation/request digest 재호출은 `control_idempotency_records`의 status/body를 반환하고, 다른 payload는 409다. stale expectedVersion도 409이며 server current snapshot을 포함한다. cross-tenant 존재는 404로 숨기고 same-tenant 권한 부족은 403이다.

모든 오류는 strict `CollaborationApiErrorV1`을 반환한다.

```text
{ schemaVersion=1, error, code, requestId, retryable, details? }
code = VALIDATION_ERROR | AUTHENTICATION_REQUIRED | FORBIDDEN | NOT_FOUND |
       STATE_CONFLICT | IDEMPOTENCY_CONFLICT | PROJECTION_SNAPSHOT_CHANGED |
       ROUTING_DECLINED | ROUTING_NEEDS_APPROVAL | POLICY_NOT_APPROVED |
       POLICY_DIGEST_MISMATCH | LIMITED_AUTO_CEILING_REACHED |
       REACTIVATION_ELIGIBILITY_REQUIRED | REACTIVATION_ELIGIBILITY_INVALID |
       REACTIVATION_ELIGIBILITY_EXPIRED | REACTIVATION_ELIGIBILITY_CONSUMED |
       REACTIVATION_HEAD_DRIFT |
       LEGACY_TRANSITION_GONE | RATE_LIMITED | DEPENDENCY_UNAVAILABLE | INTERNAL_ERROR
details =
  { kind=validation, issues[] { path, code, message } } |
  { kind=state_conflict, expectedVersion, currentVersion, currentState, allowedActions[] } |
  { kind=idempotency_conflict, operation, storedRequestSha256, receivedRequestSha256 } |
  { kind=projection_snapshot, requestedSnapshot, currentSnapshot } |
  { kind=routing, routingDecisionId, reasonCode } |
  { kind=policy, policyRevisionId?, expectedSha256?, actualSha256? } |
  { kind=ceiling, ceiling, configured, observed } |
  { kind=reactivation, eligibilityId?, sourceDegradationTransitionId?, expectedModeHeadVersion?, currentModeHeadVersion? } |
  { kind=retry, retryAfterMs }
```

validation/unknown key=400, unauthenticated=401, same-tenant forbidden=403, missing/cross-tenant=404(details 없음), stale state/idempotency/policy/projection/ceiling과 reactivation gate 실패=409, legacy accepted/completed mutation=410, rate limit=429, dependency/readiness=503, unexpected=500이다. 500에는 DB message, path, stack, SQLSTATE를 노출하지 않는다.

기존 `PATCH /api/collaboration-handoffs/:id`는 `cancelled`만 신규 cancel action으로 위임하고 deprecation header를 붙인다. `accepted`와 `completed`는 410으로 닫으며 transport acknowledge나 evidence 없는 완료를 사람이 만들 수 없다. 기존 GET은 신규 projection과 shadow parity가 0 mismatch인 한 release 동안 유지한다.

### 7.3 명령별 machine receipt

모든 신규 명령과 execution-only deployment action은 generic `output/collaboration/<run-id>/receipt.json`과 아래 전용 receipt를 함께 생성한다.

| 명령 계열 | 전용 receipt / schema 소유 카드 | 필수 `metrics` |
|---|---|---|
| quickstart/E2E/integration | `execution-receipt.json` / `TEST-001A` | profile, service digests, assertion counts, cleanup resource counts |
| health provisioning | `component-health-provisioning-receipt.json` / `OBS-000C2` | deployment/manifest identity, company·expectation counts, transaction/no-op, DSN·session·startup 차단 |
| deployment ceiling·initial activation 또는 reactivation preparation | `deployment-activation-receipt.json` / `OPS-001A3` | phase, approval/action/status digest, API·Worker ceiling/revision, pre-transition zero baseline, 조건부 mode transition/rollback |
| telemetry | `telemetry-contract-receipt.json` / `OBS-000C5` | policy version, fixture expected/passed, component state counts, export coverage |
| projection | `projection-rebuild-receipt.json` / `OBS-001A5` | old/new generation, source/projection row count+checksum, aggregate-version-map digest, backlog before/after, swap CAS result |
| UI | `ui-collaboration-receipt.json`, `screenshots/`, `traces/`, `axe.json` / `UX-000` | browser/Playwright/axe versions, viewport별 spec/pass/fail, retry, console/overflow/axe counts |
| usability | `usability-receipt.json` / `UX-004` | mode, fixture/answer-key digest, seeded 30-trial order, 7개 응답·timestamp·audit ID, correct/total, critical omissions, task medians, route/modal transitions |
| stress | `stress-receipt.json` / `EVAL-001A` | seed, duration, injection별 count, loss/duplicate/drift, peak resources, cleanup |
| soak | `soak-receipt.json` / `EVAL-001B` | config/code/image/schema digest, elapsed/downtime, checkpoint chain, 시작/종료 source-projection parity, resume count, storage growth, failures |
| calibration/holdout | `benchmark-receipt.json` / `EVAL-002A1` | mode, corpus/rubric/evaluator/threshold digests, cell sample/score/CI, actual-cost coverage, recall/FPR/agreement, safety veto |
| shadow/automation | `shadow-pilot-receipt.json` 또는 `automation-pilot-receipt.json` / `OPS-000` | window/cutoff, eligible denominator, outcome counts, KPI numerators/rates, attribution/cost/telemetry coverage |
| degradation engine self-test | `degradation-engine-receipt.json` / `OPS-003A` | code/config/query/live-threshold digest, known-answer fixture counts, transition predicate coverage, fail-open count |
| degradation/reactivation drill | `degradation-policy-receipt.json` / `OPS-003B` | injected condition, before/after mode, transition audit/outbox IDs, cooldown, fix/holdout/Owner approval digests |

모든 전용 schema의 top level은 `schemaVersion=1`, 동일 `runId`, `kind`, `configSha256`, `startedAt`, `finishedAt`, 위 strict `metrics`, `result`, `reasons[]`이며 추가 key를 금지한다. count는 integer >=0, rate/coverage는 0..1 number, duration은 integer millisecond, digest는 64 lowercase hex다. generic receipt의 `specializedReceiptSha256`가 canonical specialized JSON과 일치해야 한다.

전용 `metrics`는 아래의 닫힌 shape를 쓴다. 아래에서 `count`는 0 이상 integer, `rate`는 0..1 number, `bytes/ms/cents`는 0 이상 integer, `digest`는 64 lowercase hex, `id`는 UUID, `time`은 RFC3339 UTC다. array의 key는 명시된 identity로 unique이며 object/array 요소도 추가 key를 금지한다.

```text
execution.metrics = {
  stackProfile: control_plane | full_execution | runner,
  services: [{ name: string, buildRevision: 40-hex | null, imageDigest: sha256-digest | null }],
  assertions: { planned: count, passed: count, failed: count, skipped: count },
  cleanupResources: { containers: count, volumes: count, networks: count, tempRoots: count, leases: count },
  liveDsnAttempts: count
}

provisioning.metrics = {
  deploymentId: id, buildRevision: 40-hex, manifestSha256: digest,
  profile: control_plane | full_execution,
  transaction: { outcome: committed | idempotent_noop | rolled_back,
                 previousActiveCount: count, resultingActiveCount: count,
                 stateBeforeSha256: digest, stateAfterSha256: digest },
  companies: { expected: count, provisioned: count },
  expectations: { expectedPerCompany: 4, inserted: count, matched: count, missing: count },
  databaseCredentialKind: migrator, runtimeDsnFallbackAttempts: count, lingeringMigratorSessions: count,
  startupAttemptsAfterProvisionFailure: { api: count, worker: count, runner: count }
}

deploymentActivation.metrics = {
  phase: initial_activation | reactivation_preparation,
  approvalId: id, approvalSha256: digest,
  sourceDegradationTransitionId: id | null,
  sourceDegradationTransitionSha256: digest | null,
  fromCeiling: shadow, toCeiling: limited_auto,
  deploymentId: id, deploymentManifestSha256: digest, deploymentRevision: 40-hex,
  applyAction: string, rollbackAction: string,
  services: [{ name: api | worker, restartStatus: not_started | succeeded | failed,
               restartAttemptedAt: time | null,
               observation: { configuredCeiling: shadow | limited_auto,
                              deploymentId: id, deploymentManifestSha256: digest,
                              deploymentRevision: 40-hex, restartedAt: time,
                              healthSnapshotId: id, healthReceivedAt: time,
                              statusObservedAt: time } | null }],
  expectedStatusSha256: digest, observedStatusSha256: digest | null,
  preModeTransition: { scopeSha256: digest, policyRevisionId: id,
                       windowStart: time, windowEnd: time, querySha256: digest,
                       dbConfiguredMode: shadow, effectiveMode: shadow,
                       automationAttempts: count, costReservations: count,
                       authoritativeMutations: count },
  modeTransition: { attempted: boolean, transitionId: id | null,
                    resultingDbMode: shadow | limited_auto, resultingEffectiveMode: shadow | limited_auto },
  rollback: { attempted: boolean, action: string | null, result: not_needed | succeeded | failed },
  externalActions: count
}

telemetry.metrics = {
  policyVersion: "component-health-v1",
  fixtures: { provisioningExpected: 5, provisioningPassed: count, stateReporterExpected: 16, stateReporterPassed: count },
  states: { notConfigured: count, unknown: count, healthy: count, degraded: count, down: count },
  activeFullExecutionCompanies: count,
  companiesWithExactlyFourExpectations: count,
  invalidReporterAccepted: count,
  export: { expectedSeries: count, exportedSeries: count, coverage: rate }
}

projection.metrics = {
  projectionName: string, oldGenerationId: id | null, newGenerationId: id,
  source: { rowCount: count, checksum: digest, aggregateVersionMapSha256: digest },
  projection: { rowCount: count, checksum: digest, aggregateVersionMapSha256: digest },
  backlog: { before: count, after: count },
  swap: { attempted: boolean, expectedHeadVersion: count, resultingHeadVersion: count, committed: boolean }
}

ui.metrics = {
  versions: { browser: string, playwright: string, axe: string },
  viewports: [
    { name: desktop, width: 1440, height: 900, assertions: count, passed: count, failed: count },
    { name: tablet, width: 768, height: 1024, assertions: count, passed: count, failed: count },
    { name: mobile, width: 390, height: 844, assertions: count, passed: count, failed: count }
  ],
  retries: 0, consoleErrors: count, horizontalOverflows: count,
  axe: { serious: count, critical: count }, screenshotCount: count, traceCount: count
}

usability.metrics = {
  mode: synthetic | human, fixtureSha256: digest, answerKeySha256: digest,
  randomizationSeed: integer >= 0, practiceTrials: 2, trials: count,
  trialResults: [{ trialId: id, scenarioKey: string, fixtureVariant: 1 | 2 | 3, orderIndex: integer 1..30,
                   responseSha256: digest,
                   questionResults: [{ questionId: integer 1..7, correct: boolean, critical: boolean }],
                   overviewReadyAt: time, targetOpenedAt: time, comprehensionSubmittedAt: time,
                   actionCommittedAt: time, answerKeyDisclosedAt: time,
                   routeModalTransitions: count, actionAuditId: id }],
  correctAnswers: count, totalAnswers: count, criticalOmissions: count,
  mediansMs: { targetDiscovery: ms, situationComprehension: ms, actionCompletion: ms },
  maxRouteModalTransitionsPerTrial: count
}

stress.metrics = {
  seed: integer >= 0, plannedDurationMs: ms, actualDurationMs: ms,
  injections: { concurrentTransition: count, retryStorm: count, workerRestart: count, runnerRestart: count,
                databaseInterruption: count, leaseBoundary: count, deadlineExpiryBoundary: count, browserSessionExpiry: count },
  integrity: { orphanLeases: count, duplicateEffects: count, permanentLosses: count, projectionDrifts: count },
  peak: { memoryBytes: bytes, databaseBytes: bytes, logBytes: bytes }, cleanupLeftovers: count
}

soak.metrics = {
  configSha256: digest, codeSha256: digest, imageSetSha256: digest, schemaSha256: digest,
  plannedElapsedMs: ms, actualElapsedMs: ms, downtimeMs: ms,
  checkpoints: { count: count, chainSha256: digest, resumeCount: count },
  startParity: { sourceRowCount: count, sourceChecksum: digest,
                 projectionRowCount: count, projectionChecksum: digest },
  endParity: { sourceRowCount: count, sourceChecksum: digest,
               projectionRowCount: count, projectionChecksum: digest },
  growth: { memoryBytes: bytes, databaseBytes: bytes, logBytes: bytes },
  budgets: { memoryBytes: bytes, databaseBytes: bytes, logBytes: bytes },
  failures: count, orphanLeases: count, duplicateEffects: count, permanentLosses: count, projectionDrifts: count
}

benchmarkThresholdArtifact = {
  schemaVersion: 1, sourceCalibrationMeasurementReceiptSha256: digest,
  corpusSha256: digest, rubricSetSha256: digest, evaluatorSha256: digest,
  expectedCells: [{ workType: specification | implementation | seeded_defect_review | conflict_synthesis,
                    topology: A | B | C, protocol: solo | free_text | contract_v1,
                    reviewerKind: independent_review | null,
                    requiredPairs: integer 30..200,
                    minimumLiftMedian: number -100..100 | null,
                    minimumCiLowerExclusive: number -100..100 | null,
                    maximumMedianCostRatio: number 0..1.5 | null,
                    maximumP95CostRatio: number 0..2 | null,
                    maximumMedianCycleTimeRatio: number 0..2 | null,
                    seededDefect: { minimumRecall: rate, minimumRecallLift: number -1..1,
                                    maximumFalsePositiveRate: rate } | null }],
  minimumWeightedKappa: 0.70
}

degradationOutcomeThresholdArtifact = {
  schemaVersion: 1,
  windowing: { anchor: active_limited_auto_transition_created_at,
               widthMs: 604800000, membershipTimestamp: observation_cutoff_at,
               selection: all_consecutive_non_overlapping,
               minimumAttemptsPerWindow: 30 },
  criteria: [
    { name: failed_expired_cancelled_no_decision_rate, comparator: lte, threshold: 0.05 },
    { name: override_reopen_rate, comparator: lte, threshold: 0.05 }
  ]
}

benchmark.metrics = {
  mode: calibrate | holdout, corpusSha256: digest, rubricSetSha256: digest, evaluatorSha256: digest,
  thresholdSha256: digest | null, blind: boolean, bootstrapResamples: 10000, confidenceLevel: 0.95,
  cells: [{ workType: specification | implementation | seeded_defect_review | conflict_synthesis,
            topology: A | B | C, protocol: solo | free_text | contract_v1,
            reviewerKind: independent_review | null,
            requiredPairs: count, plannedPairs: count, pairedTrials: count, missingPairs: count, executionFailures: count,
            soloMedian: number 0..100, treatmentMedian: number 0..100,
            liftMedian: number -100..100, ciLower: number -100..100, ciUpper: number -100..100,
            minimumLiftMedian: number -100..100 | null, minimumCiLowerExclusive: number -100..100 | null,
            seededDefect: { trials: count, truePositives: count, falseNegatives: count,
                            falsePositives: count, trueNegatives: count,
                            recall: rate, soloRecall: rate, recallLift: number -1..1,
                            falsePositiveRate: rate, minimumRecall: rate | null,
                            minimumRecallLift: number -1..1 | null, maximumFalsePositiveRate: rate | null } | null,
            actualCostEligible: count, actualCostCovered: count, actualCostCoverage: rate,
            medianCostRatio: number >= 0, maximumMedianCostRatio: number 0..1.5 | null,
            p95CostRatio: number >= 0, maximumP95CostRatio: number 0..2 | null,
            medianCycleTimeRatio: number >= 0, maximumMedianCycleTimeRatio: number 0..2 | null,
            hardVerifierFailures: count,
            provenanceViolations: count, approvalBypasses: count,
            telemetryEligible: count, telemetryCovered: count, telemetryCoverage: rate,
            gateResult: calibration_only | pass | fail | insufficient_data }],
  agreement: [{ workType: specification | implementation | seeded_defect_review | conflict_synthesis,
                eligibleOutputs: count, requiredDoubleScoredOutputs: count, actualDoubleScoredOutputs: count,
                doubleScoredRate: rate, selectionSha256: digest, marginalVarianceNonZero: boolean,
                weightedKappa: number -1..1 | null, status: measured | insufficient_data }],
  routingPlanEvidence: { eligibleTreatmentTrials: count, coveredTreatmentTrials: count,
                         coverage: rate, ledgerSha256: digest,
                         kindMismatches: count, challengeTrials: count },
  routingAllowlist: [{ workType: specification | implementation | seeded_defect_review | conflict_synthesis,
                       topology: B | C, protocol: contract_v1 }],
  routingAllowlistSha256: digest
}

pilot.metrics =
  { mode: shadow, windowStart: time, windowEnd: time, observationCutoff: time, cohortSha256: digest,
    policyRevisionId: id, policySha256: digest, approvalSha256: digest,
    activationTransitionId: id, activationModeHeadVersion: count,
    querySha256: digest, activatedAt: time,
    parentIssues: count, eligibleHandoffs: count, observedIncorporations: count,
    outcomes: { useful: count, notUseful: count, declined: count, expired: count, cancelled: count,
                systemFailure: count, noResponse: count },
    usefulRate: rate, reworkNumerator: count, reworkDenominator: count, reworkRate: rate,
    unknownAttribution: count,
    seededReview: { thresholdSha256: digest, trials: count, truePositives: count, falseNegatives: count,
                    falsePositives: count, trueNegatives: count, recall: rate,
                    soloBaseline: { holdoutReceiptSha256: digest, cellSha256: digest,
                                    trials: count, truePositives: count, falseNegatives: count, recall: rate },
                    recallLift: number -1..1, falsePositiveRate: rate,
                    minimumRecall: rate, minimumRecallLift: number -1..1, maximumFalsePositiveRate: rate },
    criticalDecisions: { opportunities: count, missed: count },
    evidence: { eligible: count, traced: count, coverage: rate },
    stale24h: { eligible: count, stale: count, rate: rate },
    exceptionDrills: [{ class: handoff_sla | evidence_missing_stale | cas_conflict | agent_runner_unavailable |
                              scope_budget_approval | projection_stale,
                        planned: 3, passed: count, failed: count }],
    actualCost: { eligible: count, covered: count, coverage: rate },
    telemetry: { eligible: count, covered: count, coverage: rate } }
  | { mode: automation, windowStart: time, windowEnd: time, observationCutoff: time, cohortSha256: digest,
      policyRevisionId: id, policySha256: digest, approvalSha256: digest,
      activationTransitionId: id, activationModeHeadVersion: count,
      querySha256: digest, qualityThresholdSha256: digest,
      sampleCap: 100, maxDurationDays: 56, activatedAt: time,
      attempts: count, cutoffClassifiedAttempts: count,
      attemptsAboveSampleCap: count, admissionsAfterDurationCap: count,
      outcomes: { sustained: count, reopened: count, overridden: count, failed: count,
                  expired: count, cancelled: count, noDecision: count },
      overrideReopenRate: rate, failedExpiredNoDecisionRate: rate, unknownOutcomes: count,
      provenance: { eligible: count, covered: count, coverage: rate, violations: count },
      approval: { eligible: count, covered: count, coverage: rate, bypasses: count },
      routingPlanLedgerSha256: digest, actualGraphLedgerSha256: digest,
      routingPlanParity: { eligible: count, covered: count, coverage: rate,
                           mismatches: count, topologyCAttempts: count },
      holdoutReceiptSha256: digest,
      guardrails: [{ workType: specification | implementation | seeded_defect_review | conflict_synthesis,
                     topology: B, protocol: contract_v1, attempts: count,
                     pairedTrials: count, requiredPairedTrials: count, thresholdSha256: digest,
                     liftMedian: number -100..100, ciLower: number -100..100,
                     minimumLiftMedian: number -100..100, minimumCiLowerExclusive: number -100..100,
                     actualCostEligible: count, actualCostCovered: count, actualCostCoverage: rate,
                     medianCostRatio: number >= 0, maximumMedianCostRatio: number 0..1.5,
                     p95CostRatio: number >= 0, maximumP95CostRatio: number 0..2,
                     medianCycleTimeRatio: number >= 0, maximumMedianCycleTimeRatio: number 0..2 }],
      telemetry: { eligible: count, covered: count, coverage: rate } }

degradationEngine.metrics = {
  codeSha256: digest, configSha256: digest, querySha256: digest,
  outcomeThresholdSha256: digest,
  fixtures: { expected: count, passed: count, failed: count, skipped: count },
  predicates: { safety: count, ceiling: count, telemetry: count, quality: count,
                cooldown: count, freshEvidence: count, oneShotConsumption: count },
  failOpenCount: count
}

degradation.metrics = {
  cases: [{ condition: safety | ceiling | telemetry | quality | reactivation,
            beforeMode: force_solo | shadow | disable | limited_auto,
            afterMode: force_solo | shadow | disable | limited_auto,
            transitionId: id, transitionCreatedAt: time,
            auditEventId: id, outboxEventId: id, alertId: id | null,
            transitionActorType: system | principal,
            transitionActorPrincipalId: id | null,
            transitionActorSystemKey: collaboration_degradation_scheduler_v1 | null,
            cooldownElapsedMs: ms, fixVerifierSha256: digest | null, holdoutSha256: digest | null,
            policyRevisionSha256: digest | null, independentReviewSha256: digest | null,
            ownerApprovalSha256: digest | null,
            fixVerifierFinishedAt: time | null,
            holdoutStartedAt: time | null, holdoutFinishedAt: time | null,
            policyCreatedAt: time | null, independentReviewFinishedAt: time | null,
            ownerApprovalDecidedAt: time | null,
            reactivationEligibilityId: id | null,
            reactivationEligibilitySha256: digest | null,
            reactivationSourceMode: shadow | disable | force_solo | null,
            sourceDegradationTransitionId: id | null,
            sourceDegradationTransitionSha256: digest | null,
            sourceDegradationOccurredAt: time | null,
            recoveryPreparationTransitionId: id | null,
            recoveryPreparationAuditEventId: id | null,
            recoveryPreparationOutboxEventId: id | null,
            beforeDeploymentCeiling: shadow | limited_auto,
            afterDeploymentCeiling: shadow | limited_auto,
            deploymentId: id | null,
            deploymentManifestSha256: digest | null,
            deploymentRevision: 40-hex | null,
            deploymentStatusSha256: digest | null,
            deploymentApprovalSha256: digest | null,
            deploymentPreparationReceiptSha256: digest | null }],
  qualityWindows: [{ index: 1 | 2, windowOrdinal: integer >= 1,
                     policyActivationTransitionId: id, anchorAt: time,
                     windowStart: time, windowEnd: time, observationCutoff: time,
                     cohortSha256: digest, outcomeLedgerSha256: digest, providerCostLedgerSha256: digest,
                     querySha256: digest,
                     observedAttempts: count, cutoffClassifiedAttempts: count,
                     outcomes: { sustained: count, reopened: count, overridden: count, failed: count,
                                 expired: count, cancelled: count, noDecision: count },
                     provenance: { eligible: count, covered: count, coverage: rate },
                     approval: { eligible: count, covered: count, coverage: rate },
                     actualCost: { eligible: count, covered: count, coverage: rate },
                     telemetry: { eligible: count, covered: count, coverage: rate },
                     thresholdSha256: digest,
                     criteria: [{ name: override_reopen_rate | failed_expired_cancelled_no_decision_rate,
                                  observed: number, comparator: lte,
                                  threshold: number, passed: boolean }] }]
}
```

`execution.metrics.services`에서 R2Studio API/Worker/Runner/Runtime는 `buildRevision`이 non-null이고, PostgreSQL 같은 외부 image service는 `buildRevision=null`과 non-null `imageDigest`를 쓴다. 첫 projection build만 `oldGenerationId=null`을 허용한다.

provisioning PASS는 receipt의 buildRevision이 입력 manifest의 top-level buildRevision과 같고 transaction outcome이 committed 또는 idempotent_noop이며 resultingActiveCount=1, companies.expected=companies.provisioned, expectations.expectedPerCompany=4, expectations.matched=`4*companies.expected`, expectations.missing=0, runtimeDsnFallbackAttempts=0, lingeringMigratorSessions=0을 요구한다. `transaction.outcome=idempotent_noop`이면 inserted=0, stateBeforeSha256=stateAfterSha256이고 existing deployment ID/buildRevision/manifest digest가 입력과 같아야 한다. committed이면 같은 transaction에서 이전 active를 내리고 새 deployment와 expectation을 결속해야 한다. provision 실패 receipt에서는 transaction outcome=rolled_back, stateBeforeSha256=stateAfterSha256, API/Worker/Runner startup attempt가 모두 0이어야 하며 rollback 뒤 active deployment·expectation 수가 시작 snapshot과 같아야 한다.

deploymentActivation의 services는 api와 worker가 정확히 한 번씩 존재해야 한다. restartStatus=not_started는 restartAttemptedAt=null·observation=null, failed는 non-null restartAttemptedAt·observation=null, succeeded는 non-null restartAttemptedAt와 observation을 요구한다. 공통 deployment PASS는 approval/action/deployment ID/manifest/revision이 work order와 일치해야 한다. 두 service는 restartStatus=succeeded, observation.configuredCeiling=limited_auto, 동일한 observation deployment ID/manifest/revision을 가져야 하고 각각 `restartAttemptedAt<=restartedAt<=healthReceivedAt<=statusObservedAt`이어야 한다. health snapshot의 DB `received_at=healthReceivedAt`이고 active deployment FK/manifest/revision이 observation과 같아야 한다. `observedStatusSha256`는 두 관측값에서 timestamp/healthSnapshotId를 제외해 만든 §2.6 static status projection digest이며 expectedStatusSha256와 같아야 한다. preModeTransition의 scope/policy/query는 receipt를 발급하기 전에 work order와 Owner approval이 pin한 planned activation tuple과 exact equality이고 `windowStart<windowEnd`인 half-open DB query로 세 count를 재계산하며 DB/effective mode는 둘 다 shadow이고 세 count는 0이어야 한다. `phase=initial_activation`에서는 source degradation 두 field가 NULL이고 `windowStart=policy.created_at`, `windowEnd=min(api.healthReceivedAt,worker.healthReceivedAt)`이다. 이 branch만 modeTransition attempted=true, non-null transitionId, resulting DB/effective mode=limited_auto를 요구하며 생성된 transition의 scope/policy/query/evidence도 planned tuple과 다시 exact equality여야 한다. `phase=reactivation_preparation`에서는 source degradation 두 field가 eligibility가 사용할 pending downgrade와 일치하고 `windowStart=source degradation transition.created_at`, `windowEnd=min(api.healthReceivedAt,worker.healthReceivedAt)`이다. 이 branch는 eligibility와 최종 transition보다 먼저 만들어지므로 아직 존재하지 않는 transition ID를 참조하거나 비교하지 않는다. modeTransition attempted=false, transitionId=null, resulting DB/effective mode=shadow를 요구하고, 이후 scheduler가 eligibility를 만들 때 receipt scope/policy/query를 candidate eligibility와 대조하며 Owner final transition에서 다시 exact equality를 검사한다. 이 receipt 자체가 승격을 수행할 수 없다. 두 PASS branch 모두 rollback은 `{ attempted:false, action:null, result:not_needed }`, externalActions<=min(4, approval scope 상한)이어야 한다. 배포/status 단계가 실패하면 observedStatusSha256는 status snapshot 생성 전일 때만 null일 수 있고 modeTransition.attempted=false, transitionId=null, resulting DB/effective mode=shadow를 유지한다. rollback을 실행한 경우 action은 approval의 rollbackAction과 같아야 하며 rollback failure도 숨기지 않고 top-level FAIL reason으로 기록한다. 승인 부재·만료는 외부 action과 specialized receipt를 만들지 않고 `needs_approval` checkpoint만 남긴다.

deploymentActivation.rollback은 strict XOR다. apply action이 어느 service에도 효과를 내기 전에 중단된 경우와 전체 성공의 no-rollback 경우만 `{ attempted:false, action:null, result:not_needed }`를 허용한다. 한 service라도 restart/config 변경이 시작된 뒤 전체 성공 predicate를 만족하지 못하면 `{ attempted:true, action:<approval.rollbackAction>, result:succeeded|failed }`만 허용한다. attempted=false와 non-null action 또는 succeeded/failed, attempted=true와 null action 또는 not_needed 조합은 schema-invalid다.

human usability PASS는 practiceTrials=2, trials=trialResults 길이=30, `(scenarioKey,fixtureVariant)` 조합이 10×3으로 중복 없이 존재하고 orderIndex가 1..30의 permutation이어야 한다. 각 trial에는 questionId 1..7이 정확히 한 번씩 있고 `answerKeyDisclosedAt>actionCommittedAt`이어야 하며 correctAnswers와 criticalOmissions는 questionResults에서, 세 median은 timestamp 차에서, max transition은 trialResults에서 재계산한다. totalAnswers=210, correctAnswers>=189, criticalOmissions=0, medians는 각각 10,000/30,000/90,000ms 이하, maxRouteModalTransitionsPerTrial<=3이고 action audit 30건이 source API와 일치해야 한다. synthetic mode는 같은 shape의 versioned known-answer만 허용하며 실제 사람 gate receipt로 사용할 수 없다.

soak PASS는 startParity와 endParity 각각에서 source/projection row count와 checksum이 일치하고, growth의 세 값이 각 budget 이하이며 failures·orphanLeases·duplicateEffects·permanentLosses·projectionDrifts가 모두 0이어야 한다. checkpoint resume는 config/code/image/schema digest가 같을 때만 chain에 포함하고 downtime을 actual elapsed와 availability 판정에서 제외하지 않는다.

benchmark calibrate receipt는 실행 전후 항상 `thresholdSha256=null`이고 `blind=false`인 immutable **measurement receipt**다. 이 receipt를 finalized한 뒤 별도 threshold artifact를 한 번 생성하며 artifact의 `sourceCalibrationMeasurementReceiptSha256`가 그 finalized receipt digest를 참조한다. measurement receipt를 threshold digest로 갱신하거나 artifact가 자신을 간접 참조하게 만들지 않는다. holdout만 frozen threshold artifact digest를 non-null `thresholdSha256`로 참조하고 `blind=true`여야 한다. 반대 조합은 schema-valid여도 gate FAIL이다. `protocol=solo`는 topology A에서만, `free_text|contract_v1`은 B/C에서만 허용한다. topology A는 reviewerKind=null, B/C는 reviewerKind=independent_review만 허용한다. routingPlanEvidence ledger는 모든 B/C trial의 trial ID, cell key, plan ID/revision/digest, reviewer edge handoff/revision/kind, participant/edge parity digest를 byte sort한 canonical rows의 digest다. eligibleTreatmentTrials는 모든 B/C paired/missing/execution-failure trial slot, coveredTreatmentTrials는 ledger에서 exact plan evidence가 있는 slot 수이며 coverage=`covered/eligible`이다. 각 cell은 `plannedPairs=pairedTrials+missingPairs`, `executionFailures<=missingPairs`여야 한다. `actualCostEligible>0`, `actualCostCovered<=actualCostEligible`, `actualCostCoverage=actualCostCovered/actualCostEligible`이고 비용 gate PASS는 covered=eligible과 coverage=1을 요구한다. telemetry도 eligible>0, covered<=eligible, coverage=covered/eligible이고 PASS는 1을 요구한다. thresholdSha256가 non-null인 holdout branch에서 cell의 minimum lift/CI와 maximum cost/cycle 값은 `(workType,topology,protocol)` key로 동결 threshold artifact와 byte-equivalent여야 하고 maximum은 각각 1.5/2/2 hard ceiling을 넘을 수 없다. calibrate branch의 다섯 값은 calibration config의 proposal을 기록할 뿐 승격 판정에 쓰지 않는다. seededDefect는 `workType=seeded_defect_review`에서만 non-null이다. 그 object는 `TP+FN=trials`, `FP+TN=trials`, recall·soloRecall·lift·FPR을 raw count와 solo cell에서 재계산하고 B/C에서 frozen artifact의 minimum/maximum과 비교한다. 다른 work type은 seededDefect=null이고, topology A solo cell은 `soloRecall=recall`, `recallLift=0`으로 baseline을 고정한다. agreement row는 work type별 정확히 하나다. `requiredDoubleScoredOutputs = eligibleOutputs < 30 ? eligibleOutputs : min(eligibleOutputs, max(30, ceil(eligibleOutputs * 0.20)))`이고 actual은 required와 같아야 한다. eligibleOutputs=0일 때만 doubleScoredRate=0으로 기록하고, 그 밖에는 `actualDoubleScoredOutputs/eligibleOutputs`를 쓴다. eligibleOutputs 0..29는 marginal variance와 무관하게 status=`insufficient_data`다. 이 구간에서 variance가 있으면 numeric kappa를 보존하고, variance가 0이면 `weightedKappa=null`과 `marginalVarianceNonZero=false`를 쓴다. eligibleOutputs>=30일 때 variance가 0이면 동일하게 null/insufficient_data이고, variance가 있을 때만 numeric kappa와 status=`measured`를 요구한다. `selectionSha256`는 config seed와 선택된 output ID 정렬 목록의 canonical digest다.

`benchmarkThresholdArtifact`와 그 JSON Schema는 additionalProperties=false다. expectedCells는 네 work type 각각에 대해 `(A,solo)`, `(B,free_text)`, `(B,contract_v1)`, `(C,free_text)`, `(C,contract_v1)` 다섯 arm을 가진 정확히 20개 key의 byte-sorted 배열이며 누락·중복·추가 cell을 금지한다. P4 corpus와 harness의 모든 B/C treatment plan은 reviewer edge kind가 `independent_review`여야 하고 challenge row가 하나라도 섞이면 전체 receipt가 FAIL이다. 이 invariant 때문에 cell/allowlist key에서 kind를 생략해도 independent_review 외 권한으로 해석할 수 없다. A/solo expected cell과 receipt cell의 reviewerKind는 null, 모든 B/C expected/receipt cell은 independent_review로 byte-equivalent여야 한다. routingPlanEvidence는 eligibleTreatmentTrials>0, coveredTreatmentTrials=eligibleTreatmentTrials, coverage=1, kindMismatches=0, challengeTrials=0이어야 한다. ledgerSha256는 source DB/fixture에서 B/C trial ID, exact cell key, plan ID/revision/digest, reviewer edge handoff/revision/kind와 participant-edge parity digest를 다시 읽어 byte sort한 canonical rows의 digest와 같아야 한다. receipt가 self-reported ledger digest만 비교하거나 missing/failure trial slot을 분모에서 빼면 FAIL이다. A/solo cell의 다섯 lift/cost/cycle threshold와 seededDefect threshold는 모두 null이고, B/C cell의 다섯 threshold는 모두 non-null이다. seededDefect threshold는 `workType=seeded_defect_review`인 B/C cell에서만 non-null이다. threshold가 동결된 receipt는 cell key 집합이 expectedCells와 정확히 같고 각 `requiredPairs=plannedPairs=expectedCells.requiredPairs`여야 한다. `requiredPairs` 축소, receipt cell 생략, config와 artifact의 cell-set drift는 표본 부족이 아니라 FAIL이다. thresholdSha256는 이 strict artifact의 canonical JSON digest이고 corpus/rubric/evaluator digest도 receipt와 일치해야 한다.

`degradationOutcomeThresholdArtifact`와 JSON Schema도 additionalProperties=false다. OPS-001A1이 code/config/query digest와 무관한 정적 운영 기준으로 `ops/collaboration/degradation-outcome-threshold-v1.json`을 한 번 finalize하고 canonical digest를 계산한다. criteria는 위 두 row가 name byte order로 정확히 한 번씩 존재하고 두 threshold는 모두 정확히 `0.05`여야 한다. windowing 값도 위 literal과 byte-equivalent여야 한다. 이후 OPS-001A3가 policy config와 frozen query에 이 digest를 넣고, OPS-003A의 engine receipt가 current code/config/query와 이 artifact digest를 함께 pin한다. `degradation-engine-receipt.json`의 `outcomeThresholdSha256`, 모든 mode policy의 `quality_threshold_sha256`, Owner approval details의 `qualityThresholdSha256`, automation receipt와 quality-window receipt의 thresholdSha256는 모두 이 canonical digest와 exact equality여야 한다. 값을 바꾸려면 artifact부터 새 version으로 만들고 policy config, engine receipt, 새 policy revision, independent review, Owner approval을 모두 새로 만들며 기존 policy를 수정하지 않는다.

holdout cell의 `gateResult`는 다음 순서로만 계산한다. missing pair/execution failure, frozen required pair 미달, actual-cost/telemetry/routing-plan evidence coverage 미달, 또는 해당 work type agreement가 `measured`가 아니면 `insufficient_data`다. 데이터가 충분하지만 hard verifier/provenance/approval count나 routing-plan kind/parity mismatch가 0이 아니거나 B/C cell의 lift·CI·비용·cycle이 frozen minimum/maximum을 벗어나면 `fail`이다. seeded-defect B/C cell은 여기에 frozen recall·recall-lift·false-positive 기준까지 모두 통과해야 한다. topology A solo baseline은 데이터 완전성·agreement·세 hard count 0만으로 `pass`를 판정하고 routing 후보로 쓰지 않는다. 나머지 충분한 cell만 `pass`다. holdout 전체 PASS는 20개 cell 중 `insufficient_data`가 0이고 각 cell actual-cost/telemetry coverage=1, 모든 work type의 agreement가 measured이고 weighted kappa>=0.70, 모든 실행 cell의 세 hard count가 0, routingPlanEvidence의 eligible=covered>0·coverage=1·kindMismatches=challengeTrials=0과 independently recomputed ledger digest가 일치하고, `routingAllowlist`가 `gateResult=pass`인 B/C `contract_v1` cell의 `(workType,topology,protocol)`을 byte sort한 exact 집합, `routingAllowlistSha256`가 그 canonical JSON digest, 그리고 allowlist에 서로 다른 work type이 최소 2개인 경우에만 가능하다. free-text와 topology A는 비교 arm이며 allowlist에 들어갈 수 없고, `fail|insufficient_data` cell도 제외한다. calibrate cell은 모두 `gateResult=calibration_only`, allowlist는 빈 배열과 그 canonical digest로 고정한다.

shadow pilot의 outcome count 합은 `eligibleHandoffs`와 정확히 같아야 한다. shadow receipt의 policy revision/digest와 approval digest는 `OPS-001B2`가 활성화한 mode head의 exact immutable row와 같아야 한다. `activationTransitionId`는 OPS-001B2의 exact `targetMode=shadow` transition이고 `activationModeHeadVersion`은 그 row의 to-version이며 `activatedAt=transition.created_at`이다. 같은 policy가 과거에 활성화됐던 다른 transition/time을 선택할 수 없다. query digest는 그 policy의 querySha256 및 `OPS-000`에서 동결해 `OPS-001A3`가 review한 shadow cohort query와 같아야 한다. `windowStart=activatedAt`으로 고정하며 `windowStart<windowEnd<=observationCutoff<=genericReceipt.finishedAt`이어야 한다. cohort의 모든 decision은 그 단일 policy/approval과 activation mode-head version 이후를 참조하고 `windowStart<=createdAt<windowEnd`여야 한다. pre-window/post-window row, 다른 activation/policy/approval row, query drift가 하나라도 섞이면 집계하지 않고 FAIL한다. automation pilot은 outcome count 합=`cutoffClassifiedAttempts`, `cutoffClassifiedAttempts+unknownOutcomes=attempts`여야 한다. shadow PASS는 `windowEnd-windowStart>=2,419,200,000ms`, parent Issue 50 이상, eligible handoff와 observed incorporation 각각 30 이상, `usefulRate=useful/eligibleHandoffs>=0.60`, `reworkDenominator=observedIncorporations`, `reworkRate=reworkNumerator/reworkDenominator<=0.15`, unknownAttribution 0을 요구한다. seeded review는 trial 30 이상, `TP+FN=trials`, `FP+TN=trials`, `recall=TP/(TP+FN)`, `falsePositiveRate=FP/(FP+TN)`을 재계산한다. soloBaseline은 G4 holdout의 seeded-defect A/solo cell canonical digest·raw TP/FN/trials와 byte-equivalent이고 `soloBaseline.truePositives+soloBaseline.falseNegatives=soloBaseline.trials`여야 한다. `soloBaseline.recall=soloBaseline.truePositives/(soloBaseline.truePositives+soloBaseline.falseNegatives)`, `recallLift=recall-soloBaseline.recall`로 재계산한다. 이 값들을 receipt의 minimum/maximum과 비교하고 그 세 threshold와 thresholdSha256가 G4에서 동결된 threshold artifact와 일치해야 한다. 어떤 recall/FPR 분모든 0이면 `insufficient_data`다. critical decision opportunity는 10 이상이고 missed=0, evidence는 eligible>0·eligible=traced·coverage=1, stale24h는 eligible>0이고 `rate=stale/eligible<0.05`여야 한다. actualCost와 telemetry는 각각 eligible>0, covered=eligible, coverage=`covered/eligible`=1이어야 한다. exceptionDrills는 여섯 class가 정확히 한 번씩 존재하고 각 row가 planned=3, passed=3, failed=0이어야 한다.

automation PASS는 하나의 exact policy/approval digest에서 `sampleCap=100`, `maxDurationDays=56`, attempts=cutoffClassifiedAttempts=100, attemptsAboveSampleCap=0, admissionsAfterDurationCap=0이어야 한다. `activationTransitionId`는 OPS-002A4의 exact `shadow→limited_auto` transition이고 `activationModeHeadVersion`은 그 row의 to-version이며 `activatedAt=transition.created_at`이다. 같은 policy의 다른 활성화 시점을 선택할 수 없다. qualityThresholdSha256는 active policy, Owner approval, degradation engine receipt가 pin한 live-outcome threshold artifact digest와 같다. 각 attempt는 `automationAdmittedAt=createdAt=DB transaction time`, policy에서 복제·검증한 decisionDeadlineSeconds, `decisionDeadline=automationAdmittedAt+decisionDeadlineSeconds`, `observationCutoffAt=decisionDeadline+7일`을 만족해야 하며 한 건이라도 drift면 FAIL이다. admission half-open window는 `activatedAt <= automationAdmittedAt < activatedAt+4,838,400,000ms`이며 report `finishedAt`은 모든 decision deadline+7일 cutoff를 기다리므로 그 뒤일 수 있다. `finishedAt-activatedAt>=4,838,400,000ms`, `overrideReopenRate=(reopened+overridden)/cutoffClassifiedAttempts<=0.05`, `failedExpiredNoDecisionRate=(failed+expired+noDecision)/cutoffClassifiedAttempts<=0.05`, unknownOutcomes=0이어야 한다. provenance, approval, telemetry는 각각 eligible=attempts, covered=eligible, coverage=`covered/eligible`=1이고 provenance.violations와 approval.bypasses는 0이어야 한다. guardrail identity는 activated policy의 topology-B-only `allowedRoutingCells`와 exact tuple 집합으로 같고 그 policy 값은 G4 holdout receipt의 `routingAllowlist` 부분집합이어야 하며, `allowedWorkTypes`는 tuple work type의 distinct projection과 같고 서로 다른 work type을 최소 2개 포함해야 한다. 각 admitted plan의 reviewer edge kind는 independent_review여야 하며 challenge attempt가 하나라도 있으면 FAIL이다.

routingPlanLedgerSha256는 `(automationAdmittedAt ASC,attemptId ASC)`로 정렬한 `{attemptId,admissionDecisionId,routingPlanId,routingPlanRevision,routingPlanSha256,routingCellSha256}` 100개 canonical row의 digest다. actualGraphLedgerSha256는 같은 sort key의 `{attemptId,admissionDecisionId,actualGraphSha256,actualGraphPayload}` row digest이며 payload는 admission transaction이 잠근 당시의 immutable snapshot만 사용한다. 이후 current root revision이 바뀌어도 과거 snapshot을 대체하거나 현재 graph를 소급 join하지 않는다. report는 attempt actual_graph_sha256, admission decision payload/digest, plan/edge immutable source를 대조해 두 ledger를 독립 재계산한다. routingPlanParity는 eligible=attempts=covered, coverage=1, mismatches=0, topologyCAttempts=0이어야 한다. 모든 attempt/event의 routing plan identity와 admission 당시 actual 2-Agent/1-handoff graph parity가 일치해야 한다. guardrail attempts 합은 100이다. 각 row는 `pairedTrials>=requiredPairedTrials>0`, frozen threshold/holdout digest와 minimum lift/CI 일치, liftMedian>=minimumLiftMedian, ciLower>minimumCiLowerExclusive, actualCostEligible>0, actualCostCovered=actualCostEligible, actualCostCoverage=1, 각 observed ratio가 같은 row의 maximum 이하이고 maximumMedianCostRatio<=1.5, maximumP95CostRatio<=2, maximumMedianCycleTimeRatio<=2여야 한다. 56일에 100개 미만이거나 paired sample이 부족하면 `insufficient_data`, 충분한 표본의 KPI 위반은 FAIL이며 같은 revision의 admission을 연장하지 않는다. cap 이후 admit가 한 건이라도 있으면 단순 표본 부족이 아니라 FAIL이다.

automation receipt의 querySha256는 activated policy revision의 query_sha256, OPS-000/OPS-001A3 frozen query file digest, 100개 모든 attempt root의 query_sha256와 정확히 같아야 한다. 하나라도 누락되거나 다른 query의 attempt가 섞이면 coverage에서 제외하지 않고 FAIL한다. guardrail 각 row의 tuple와 attempts count는 attempt root의 selected routing tuple에서 group-by해 재계산한다.

degradation engine self-test PASS는 fixture expected=passed, failed=skipped=0, 일곱 predicate count가 각각 1 이상이고 failOpenCount=0이며 code/config/query digest가 현재 build와 exact equality이고 outcomeThresholdSha256가 같은 run에서 검증한 `degradationOutcomeThresholdArtifact` digest와 같을 때만 가능하다. 이 receipt는 mode policy 승인보다 먼저 finalize되는 engine 검증 증거이며 실제 mode transition, Owner approval, reactivation eligibility를 포함하거나 뒤의 `degradation-policy-receipt.json`을 참조하지 않는다.

degradation receipt는 condition별 case를 하나씩 가져야 한다. safety case는 beforeMode=limited_auto·afterMode=disable, ceiling과 telemetry와 quality case는 beforeMode=limited_auto·afterMode=shadow, reactivation의 최종 transition은 반드시 beforeMode=shadow·afterMode=limited_auto다. 비-reactivation case는 cooldownElapsedMs=0이고 fix/holdout/policy/review/approval digest와 여섯 freshness timestamp, eligibility ID/digest, 세 source-degradation field, reactivationSourceMode와 recovery-preparation 세 ID, deployment ID/manifest/revision/status/approval/preparation digest가 모두 null이며 alert ID가 non-null이다. 이 네 강등 case의 actor는 `transitionActorType=system`, principal ID null, system key=`collaboration_degradation_scheduler_v1`여야 한다.

비-reactivation case는 deployment ceiling을 변경하지 않으므로 `beforeDeploymentCeiling=afterDeploymentCeiling`이어야 한다. 특히 shadow→limited_auto ceiling 변화를 두 deployment digest null로 표현할 수 없다.

reactivation case만 fix/holdout/policy/review/approval digest, 여섯 freshness timestamp, eligibility ID/digest, 세 source-degradation field, deployment ID/manifest/revision/status digest가 모두 non-null이고 alertId=null이다. source degradation transition은 같은 scope의 이 receipt 내 safety|ceiling|telemetry|quality case 중 하나의 transitionId/createdAt/canonical DB row digest와 같고 `sourceDegradationOccurredAt=source transition.created_at`이어야 하며 `cooldownElapsedMs=reactivation.transitionCreatedAt-sourceDegradationOccurredAt>=604,800,000`을 재계산한다. receipt의 fixVerifierFinishedAt, holdoutStartedAt/FinishedAt, policyCreatedAt, independentReviewFinishedAt, ownerApprovalDecidedAt은 각각 referenced fix receipt.finishedAt, holdout receipt.startedAt/finishedAt, policy DB created_at, review receipt.finishedAt, approval DB decided_at과 exact equality여야 한다. `holdoutStartedAt<=holdoutFinishedAt`, `fixVerifierFinishedAt>sourceDegradationOccurredAt`, `holdoutStartedAt>=fixVerifierFinishedAt`, `holdoutFinishedAt<policyCreatedAt`, `independentReviewFinishedAt>policyCreatedAt`, `ownerApprovalDecidedAt>independentReviewFinishedAt`이어야 하고 새 holdout digest는 source policy의 holdout digest와 달라야 한다. approval은 exact 새 holdout/policy/review와 현재 code/config의 선행 `degradation-engine-receipt.json`을 참조한다. eligibility row는 §5.2 strict shape, top-level internal validation PASS였고 final transition DB now 기준 eligible/unexpired, exact scope/policy/approval/source/preparation/deployment identity/status digest와 expected from-version을 가리켜야 한다. 같은 source downgrade에 valid unconsumed eligibility가 다른 policy를 포함해 이 row 외 0건이어야 한다. consumption row의 eligibility와 activationTransitionId는 각각 case의 ID와 transitionId이고 한 건만 존재해야 한다. 최종 transition은 항상 immediate beforeMode=shadow·afterMode=limited_auto이고 actor는 `transitionActorType=principal`, system key null, 새 approval을 내린 Owner의 non-null principal ID여야 하며 scheduler는 이 transition을 호출하지 않는다. `reactivationSourceMode=shadow`이면 recovery-preparation 세 ID가 모두 null이다. source mode가 disable 또는 force_solo이면 새 policy/approval을 참조하는 별도 Owner `<source>→shadow` transition/audit/outbox를 먼저 commit하고 그 세 ID를 모두 기록해야 한다. 이 준비 transition 뒤 authoritative mutation·attempt는 0이다. `disable|force_solo→limited_auto` direct edge는 항상 invalid다. 다른 source/preparation 조합도 invalid다. reactivation에서 `beforeDeploymentCeiling=shadow`이면 준비 transition 뒤 `afterDeploymentCeiling=limited_auto`로 올리고 새 `deployment_ceiling` Owner approval과 그 approval에 결속된 `phase=reactivation_preparation` receipt digest가 모두 non-null이어야 한다. referenced preparation receipt는 top-level result=pass, 공통 deployment/status predicate PASS, modeTransition.attempted=false, transitionId=null, resulting mode shadow여야 한다. receipt의 deployment approval issuedAt과 preparation startedAt/finishedAt은 eligibility 복사값과 exact equality이고 `startedAt<=finishedAt`이어야 하며, eligibility row도 같은 두 digest와 `deploymentId`/`deploymentManifestSha256`/`deploymentRevision`/`deploymentStatusSha256`를 pin해야 한다. `beforeDeploymentCeiling=limited_auto`이면 after도 limited_auto이고 deployment approval/preparation digest는 receipt와 eligibility에서 모두 null이어야 하지만 current deployment identity/status digest는 계속 non-null로 pin한다. 다른 ceiling 조합과 조건부 두 digest 중 하나만 존재하는 경우는 invalid다. 각 transition/audit/outbox ID는 같은 scope/from/to/reason/correlation과 명시된 actor를 가리켜야 한다.

quality case의 expected shadow transition 증거에는 chronological index 1·2의 qualityWindow가 정확히 두 개 필요하고 다른 condition은 이 배열을 소비하지 않는다. 두 row는 같은 active policy/approval과 `policyActivationTransitionId`를 가리키며 `anchorAt`은 그 limited-auto transition의 DB `created_at`이다. frozen window algorithm은 ordinal `n>=1`에 대해 `windowStart=anchorAt+(n-1)*604,800,000ms`, `windowEnd=anchorAt+n*604,800,000ms`인 7일 half-open 구간 하나뿐이다. membership은 같은 policy/approval/activation에 속하고 `windowStart <= automation_attempt.observation_cutoff_at < windowEnd`인 모든 attempt root를 frozen query로 선택한다. scheduler는 window가 닫힌 뒤 ordinal 순서대로 한 번만 평가하고 pass/fail/insufficient_data를 `collaboration_quality_window_evaluations`에 저장한다. receipt의 두 window는 `windowOrdinal[2]=windowOrdinal[1]+1`, index와 ordinal의 시간순서 일치, ledger row exact digest 일치를 요구하므로 정상·insufficient window 건너뛰기, 경계 이동, 재평가, bad-row cherry-pick을 금지한다.

각 window는 observedAttempts=cutoffClassifiedAttempts>=30, outcome 합=observedAttempts, provenance/approval/actualCost/telemetry 각각 eligible=observedAttempts·covered=eligible·coverage=1, 동일 threshold·query digest를 요구하며 window 1의 end는 window 2의 start와 같고 두 cohort의 attempt root 교집합은 0이어야 한다. 두 window 모두 `windowStart<windowEnd<=observationCutoff<=qualityCase.transitionCreatedAt`이어야 한다. window에 속한 eligible root의 cutoff classification이 누락되면 해당 window를 quality 계산에서 빼지 않고 telemetry incomplete 강등으로 처리한다. outcomeLedgerSha256는 정렬된 attempt/outcome rows, providerCostLedgerSha256는 정렬된 actual-cost rows, cohortSha256는 membership rows의 canonical digest이며 querySha256는 current approved policy가 pin한 frozen cohort query와 같아야 한다. thresholdSha256는 그 policy, Owner approval, degradation engine receipt가 pin한 `degradationOutcomeThresholdArtifact` digest와 같아야 한다. criteria는 artifact의 byte order대로 `failed_expired_cancelled_no_decision_rate`와 `override_reopen_rate`가 정확히 한 번씩 존재하고 comparator는 둘 다 `lte`, threshold는 각각 정확히 0.05다. 첫 observed 값은 `(failed+expired+cancelled+noDecision)/observedAttempts`, 둘째는 `(overridden+reopened)/observedAttempts`로 재계산한다. observed/threshold로 passed를 재계산하고 두 window에서 `passed=false`인 criterion name 집합의 교집합이 non-empty여야 강등 검증 receipt가 PASS다. 서로 다른 criterion이 window별로 한 번씩만 실패한 교차 실패는 강등하지 않는다. 이때 receipt PASS는 품질 KPI PASS가 아니라 같은 기준의 연속 미달을 감지해 expected shadow 전이가 일어났다는 뜻이다. 비연속 window, 29개, 누락 outcome, threshold/query/source digest drift, 정상 또는 insufficient window가 사이에 낀 경우에는 quality 조건으로 강등하지 않는다. lift·CI·비용·cycle은 현재 window에 paired comparator가 없으므로 이 두 live outcome rate로 합성하지 않는다. release 전에는 P6 guardrail receipt, 재활성화 전에는 결함 수정 뒤 새 blind holdout의 full paired receipt에서 동일 lift·CI·비용·cycle 기준을 재검증하며 실패하면 release 또는 재활성화를 차단한다.

`reasons`는 `{ code, message, evidenceSha256? }` 요소의 unique array다. `result=pass`는 빈 reasons와 해당 schema branch의 위 PASS predicate를 모두 요구한다. 실행 harness의 assertion failed/skipped와 cleanup leftover, telemetry invalid reporter, UI retry/console/overflow/serious·critical axe, stress·soak integrity failure처럼 verifier 실패를 뜻한다고 명시된 count는 0이어야 한다. 반면 `pilot.outcomes.failed|expired|noDecision` 같은 업무 outcome count는 0을 강제하지 않고 해당 KPI rate 상한으로 판정한다. `result=fail`은 최소 한 개의 reason을, `insufficient_data|insufficient_attribution`은 해당 코드와 실제/필요 분모를 각각 필수로 한다. `configSha256`는 별도 config file이 없을 때도 null을 쓰지 않고 해당 명령의 strict canonical 빈 config `{}` bytes digest를 쓴다.

generic receipt의 exact type은 다음과 같다.

```text
schemaVersion: 1
command: non-empty string
runId: UUID
gitRevision: 40 lowercase hex
lockfileSha256: 64 lowercase hex
schemaManifestSha256: 64 lowercase hex
imageDigests: object<string, "sha256:" + 64 lowercase hex>
runtimeDigest: 64 lowercase hex | null
verifierDigest: 64 lowercase hex
promptDigests: object<string, 64 lowercase hex>
skillDigests: object<string, 64 lowercase hex>
model: string | null
startedAt, finishedAt: RFC3339
assertions, passed, failed, skipped: integer >= 0
exitCode: 0 | 1 | 2
result: "pass" | "fail" | "insufficient_data" | "insufficient_attribution"
specializedReceiptPath: repository-relative string
specializedReceiptSha256: 64 lowercase hex
cleanup: { status: "clean" | "failed", checkedResources: string[], leftovers: string[] }
```

canonical JSON은 object key를 code-point 오름차순으로 재귀 정렬하고 array 순서를 보존하며 공백 없이 UTF-8/LF로 serialize한 bytes다. SHA-256은 이 bytes의 lowercase hex다. `schemaManifestSha256`은 `db/migrations/*.sql`과 `schemas/*.json`의 repository-relative path를 byte sort한 뒤 각 line을 `<path>\0<file-sha256>\n`으로 만든 bytes의 SHA-256이다. container를 쓰지 않으면 `imageDigests={}`, Runtime을 쓰지 않으면 `runtimeDigest=null`, prompt/Skill을 쓰지 않으면 각각 `{}`, model/provider를 쓰지 않으면 `model=null`이다. cleanup 잔존 검사에서는 현재 receipt output directory만 제외한다. exit code는 0=pass, 1=fail, 2=`insufficient_data | insufficient_attribution`이며 exit 2는 승격 보류이지 PASS가 아니다.

## 8. 원자 작업 카드

이 절에서 heading으로 정의된 leaf 카드만 dispatcher가 실행할 수 있다. 아래 **umbrella alias는 dispatch 불가 epic label**이며 work order, checkpoint, review receipt, commit의 소유자가 될 수 없다. umbrella 완료 여부는 열거된 leaf 전부의 PASS receipt로만 계산한다. 문서·API·명령·migration·gate의 소유권은 반드시 leaf ID를 가리키며 dispatcher는 umbrella ID가 들어온 work order를 거부한다.

| dispatch 불가 umbrella alias | dispatch 가능한 leaf 카드 |
|---|---|
| **`OBS-000B`** | `OBS-000B1`, `OBS-000B2`, `OBS-000B3` |
| **`OBS-000C`** | `OBS-000C1`, `OBS-000C2`, `OBS-000C3`, `OBS-000C4`, `OBS-000C5` |
| **`STORAGE-001A`** | `STORAGE-001A1`, `STORAGE-001A2`, `STORAGE-001A3`, `STORAGE-001A4`, `STORAGE-001A5` |
| **`STORAGE-001B`** | `STORAGE-001B1`, `STORAGE-001B2`, `STORAGE-001B3`, `STORAGE-001B4` |
| **`COL-004A`** | `COL-004A1`, `COL-004A2`, `COL-004A3` |
| **`COL-006`** | `COL-006A`, `COL-006B`, `COL-006C`, `COL-006D`, `COL-006E` |
| **`COL-007`** | `COL-007A`, `COL-007B`, `COL-007C`, `COL-007D` |
| **`OBS-001A`** | `OBS-001A1`, `OBS-001A2`, `OBS-001A3`, `OBS-001A4`, `OBS-001A5` |
| **`OBS-002`** | `OBS-002A`, `OBS-002B`, `OBS-002C`, `OBS-002D`, `OBS-002E` |

### Wave 0 — 안전 기반과 재현 harness

#### `BASE-000` 기준선 동결

- 의존성: 없음.
- 변경 허용: `docs/PROJECT_STATUS.md`, `docs/ROADMAP.md`만.
- 실행: `npm run typecheck`, `npm test`, `npm run build`, 두 Compose config, `git diff --check`만 실행하고 revision, OS/Node/npm/Docker version, pass/fail/skip 수를 checkpoint에 기록한다. explicit disposable DSN이 없는 현재 `npm run test:integration`과 standalone tenant 명령은 실행하지 않고 `legacy_harness_unsafe`로 기록한다.
- 금지: 결함 수정, dependency update, runtime/output 정리.
- 수락 `BASE-000-AC1`: 모든 명령 결과가 재현 가능하고 실패는 숨기지 않음.
- 수락 `BASE-000-AC2`: 기존 dirty file SHA와 directory manifest SHA가 보존됨.
- 인계: 다음 `TEST-001A`.

#### `TEST-001A` test-owned integration harness core와 receipt schema

- 의존성: `BASE-000` review.
- 변경 허용: `scripts/collaboration/harness.ts`, `scripts/collaboration/integration.ts`, `scripts/collaboration/work-order-validator.ts`, `src/shared/collaboration-test-receipt.ts`, `schemas/collaboration-work-order-v1.json`, `schemas/collaboration-dispatcher-attestation-v1.json`, `schemas/collaboration-checkpoint-v1.json`, `schemas/collaboration-review-receipt-v1.json`, `schemas/collaboration-gate-receipt-v1.json`, `schemas/collaboration-approval-receipt-v1.json`, `schemas/collaboration-execution-receipt-v1.json`, `test/fixtures/collaboration/compose.yml`, `test/integration/collaboration-harness.test.ts`, `test/collaboration-test-receipt.test.ts`, `package.json`, `.github/workflows/verify.yml`, `docs/DEVELOPMENT.md`.
- 구현: UUID 기반 Compose project, random published port, 전용 DB/volumes/network/agents/projects/stage/candidate/evidence roots, bounded readiness, signal-safe cleanup과 §2/§7.3 strict receipt writer를 제공한다. 호출자 `.env`와 모든 live DSN을 제거한 environment에서 subprocess를 띄운다. 기존 raw `test:integration` value는 `test:integration:cases`, 기존 raw `test:tenant-reference-integrity` value는 `test:tenant-reference-integrity:cases`로 byte-for-byte 이동한다. wrapper의 `all|collaboration|tenant` mode가 하나의 test-owned stack 안에서 해당 cases를 실행한다. `collaboration` mode는 `test/integration/` direct child 중 filename이 `collaboration-`으로 시작하고 `.test.ts`로 끝나는 regular file을 byte sort한 뒤 각 literal path를 `tsx --test` argv로 전달한다. shell glob은 쓰지 않고 기본 `npm test`와 분리한다. dispatcher-attestation/work-order/checkpoint/review/gate/approval/execution schema마다 valid와 additional-key/type/digest invalid known-answer를 둔다. `work-order-validator.ts`는 §2.1의 zero-placeholder contract digest, attestation digest, repository-relative non-symlink `validatorSourcePath`와 source digest를 검증하는 이후 카드의 유일한 validator source다.
- verifier: receipt known-answer/hash/schema test와 harness success, forced assertion failure, SIGTERM, inherited live DSN canary 네 경우. `npm run test:integration`과 `npm run test:tenant-reference-integrity`가 모두 wrapper를 경유하는지 script assertion으로 검사한다.
- 수락 `TEST-001A-AC1`: 네 경우 잔존 resource 0, live DSN 접속 attempt 0, receipt schema/hash known-answer 일치, revision/config/service digest와 cleanup 결과 존재.
- 인계: `SYS-001A`.

#### `SYS-001A` host/Compose DSN·workspace 정합

- 의존성: `TEST-001A` review.
- 변경 허용: `docker-compose.yml`, `.env.example`, `src/server/app.ts`, `src/worker/workspace-policy.ts`, `test/workspace-policy.test.ts`, `test/integration.test.ts`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현:
  1. Compose 내부 DSN은 `R2STUDIO_COMPOSE_{MIGRATOR,BOOTSTRAP,API,WORKER,DATABASE_ADMIN}_URL` namespace만 읽고 host가 `postgres`가 아니면 startup/config test가 거부한다. host용 `R2STUDIO_*_DATABASE_URL`과 `DATABASE_URL`을 Compose service에 전달하지 않는다. host example은 `127.0.0.1`을 사용한다.
  2. API에 `agents`, `projects` root를 read/write mount하고 Runner stage에는 같은 host root를 read-only mount한다. Worker에는 두 raw root를 mount하지 않는다.
  3. `DEFAULT_AGENT_WORKSPACE_ROOT_KEY="agents"`, `DEFAULT_PROJECT_WORKSPACE_ROOT_KEY="projects"`를 분리한다. Project `workspace:null`은 `projects/<project-slug>`, Agent 기본은 `agents/<agent-slug>/workspace`이며 explicit override는 그대로 검증한다. 개발 기본 root map에도 두 root를 모두 둔다.
  4. API와 Runner가 같은 logical root key를 각자의 최소 권한으로 해석하고 Worker mount가 0인지 static assertion을 추가한다. round-trip은 `SYS-001D`가 소유한다.
- verifier: `npx tsx --test test/workspace-policy.test.ts`, `npm run test:integration`, 공통 gate. unit test가 `docker compose --profile runner config --format json`을 parse해 각 service DSN host, API/Runner-stage volume source/destination/read-only, Worker raw mount 0을 assertion한다.
- 수락 `SYS-001A-AC1`: host DSN이 container에 주입되는 사례 0, API/Runner-stage의 선언됐지만 mount되지 않은 root 0, Worker raw workspace mount 0. round-trip은 `SYS-001D`의 미충족 AC로 인계.
- 인계: `SYS-001B1`.

#### `SYS-001B1` build revision 정합

- 의존성: `SYS-001A`.
- 변경 허용: `src/shared/build-provenance.ts`, `src/server/readiness.ts`, `src/server/runtime-config.ts`, `src/worker/health-server.ts`, `src/worker/index.ts`, `src/shared/runner-contract.ts`, `src/runner/app.ts`, `src/runner/index.ts`, `Dockerfile`, `docker-compose.yml`, `test/readiness.test.ts`, `test/runtime-config.test.ts`, `test/worker-health-server.test.ts`, `test/runner-service.test.ts`, `docs/OPERATIONS.md`.
- 구현: API/Worker/Runner health가 같은 `buildRevision`을 노출하고 full-execution verifier가 clean HEAD SHA, OCI revision label, 세 health 값을 비교한다. 임의 문자열은 verified Git provenance로 인정하지 않는다.
- verifier: 일치, API mismatch, Worker mismatch, Runner mismatch, dirty source, `development-unverified` fixture.
- 수락 `SYS-001B1-AC1`: 일치만 ready, 나머지 5개는 503 또는 release-ready=false, 응답에 관측 값과 mismatch reason 존재.
- 인계: `SYS-001B2`.

#### `SYS-001B2` candidate writer fail-closed

- 의존성: `SYS-001B1`.
- 변경 허용: `src/planner-bridge.ts`, `src/runner/index.ts`, `src/runner/live-writer-config.ts`, `src/runner/host-codex-oauth-candidate-writer-provider.ts`, `src/runner/candidate-writer-executor.ts`, `src/runner/app.ts`, `src/shared/runner-contract.ts`, `docker-compose.yml`, `.env.example`, `test/live-writer-config.test.ts`, `test/host-codex-oauth-candidate-writer-provider.test.ts`, `test/planner-bridge-candidate-writer.test.ts`, `test/candidate-writer-executor.test.ts`, `test/runner-service.test.ts`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: Runner entrypoint와 host bridge가 같은 승인 manifest canonical SHA를 load하고 generic planner token fallback을 제거한다. manifest+writer control URL+전용 writer token이 모두 있을 때만 provider를 만든다. bridge request/receipt에는 `requestId, manifestSha256, providerKind, model, upstreamOrigin, maxCostCents, maxRuntimeSeconds, maxChangedFiles, maxChangedBytes, workspaceScopeDigest`를 모두 넣고 양쪽이 manifest와 동일성을 검증한다. local HTTP bridge URL은 control endpoint일 뿐 provider `upstreamOrigin`으로 취급하지 않는다. 현재 host Codex bridge는 `providerKind=codex_cli`만 지원하며 `openai_responses` manifest는 별도 provider가 생길 때까지 capability off다. actual cost를 bridge가 측정·상한 강제하고 receipt에 넣을 수 없으면 writer call을 시작하지 않는다. executor는 scope/runtime/change bytes/files가 manifest 부분집합인지 다시 검사한다.
- verifier: missing manifest/token/URL 3건, planner-token-only 1건, scope/runtime/file/byte overflow 4건과 valid manifest 1건.
- 수락 `SYS-001B2-AC1`: valid 1건만 capability 광고·실행, invalid 8건과 manifest/model/origin/cost mismatch writer attempt 0, planner token fallback 0.
- 인계: `SYS-001B3`.

#### `SYS-001B3` hard budget enforcement

- 의존성: `SYS-001B2`.
- 변경 허용: `src/worker/budget-policy.ts`, `src/worker/worker.ts`, `test/worker-budget-policy.test.ts`, `test/worker-parallel-heartbeat.test.ts`, `test/integration.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: 코드에 박힌 최소 3회 보정 없이 contract의 maxIterations/maxFailures/maxRuntimeSeconds/maxCostCents를 그대로 판정한다. 상한 도달은 다음 checkout과 reservation을 원자적으로 막고 개별 runtime은 contract timeout에서 종료한다.
- verifier: 각 경계 `limit-1`, `limit`, `limit+1`, concurrent checkout 두 건, cost reservation rollback fixture.
- 수락 `SYS-001B3-AC1`: 상한에서 새 run/reservation 0, limit-1만 허용, concurrent 초과 0.
- 인계: `SYS-001C`.

#### `SYS-001C` 자동 완료 shadow 전환

- 의존성: `SYS-001B3`.
- migration: `044_collaboration_shadow_decisions.sql`.
- 변경 허용: `db/migrations/044_collaboration_shadow_decisions.sql`, `src/worker/review-completion-policy.ts`, `src/worker/worker.ts`, `src/worker/runtime.ts`, `test/executive-completion.test.ts`, `test/integration.test.ts`, `.env.example`, `docker-compose.yml`, `docs/LOOP_ENGINEERING.md`, `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/OPERATIONS.md`.
- 구현:
  1. bootstrap 환경변수 `R2STUDIO_COLLABORATION_AUTO_CLOSE_MODE`는 이 카드에서 literal `shadow`만 허용하며 기본값도 `shadow`다. 다른 값은 startup configuration error다.
  2. Reviewer PASS가 follow-up Issue/handoff/meeting을 terminal로 바꾸는 branch를 shadow record insert로 교체한다.
  3. `limited_auto` parser/evaluator는 `OPS-001A1`, authoritative Worker branch는 055 이후 `OPS-001A3`가 소유한다. 이 카드에서는 아직 존재하지 않는 policy table을 조회하거나 미래 mode를 흉내 내지 않는다.
- verifier: integration fixture에서 Reviewer PASS 전후 Issue/handoff/meeting status와 version이 동일하고 shadow row만 한 건 생기는지 검사.
- 수락 `SYS-001C-AC1`: authoritative mutation 0, shadow row provenance coverage 100%.
- 인계: `SYS-001D`.

#### `SYS-001D` quickstart E2E 명령

- 의존성: `SYS-001A`, `SYS-001B1`, `SYS-001B2`, `SYS-001B3`, `SYS-001C`.
- 변경 허용: `.gitignore`, `package.json`, `scripts/collaboration/harness.ts`, `scripts/collaboration/quickstart-e2e.ts`, `test/fixtures/collaboration/compose.yml`, `.github/workflows/verify.yml`, `docs/DEVELOPMENT.md`, `docs/OPERATIONS.md`.
- 구현: `npm run test:e2e:quickstart`를 추가한다. host control-plane과 Compose full-execution을 분리하고 dynamic project/port/temp roots를 사용한다. 기본 Project workspace에서 API create → Runner stage snapshot/read round-trip을 포함한다. 성공·실패 모두 receipt/log/state/cleanup을 남긴다.
- verifier: `npm run test:e2e:quickstart` 1회, 자동 retry 0.
- 수락 `SYS-001D-AC1`: assertion FAIL 0, skip 0, container/volume/network/temp root 잔존 0.
- 인계: `TEST-001B`.

#### `TEST-001B` deterministic Runtime fixture

- 의존성: `SYS-001D`.
- 변경 허용: `test/fixtures/collaboration/runtime-fixture.ts`, `test/fixtures/collaboration/runtime-script-v1.json`, `test/fixtures/collaboration/runtime-fixture.test.ts`, `scripts/collaboration/harness.ts`, `docs/DEVELOPMENT.md`.
- 구현: run별 Bearer token, request/run ID, scripted delay/error/result를 검사하는 HTTP Runtime을 만든다. 이 시점에는 아직 없는 Contract v1을 흉내 내지 않고 현재 Runtime schema만 반환한다.
- verifier: valid, wrong token, wrong request/run, unexpected call, timeout, replay fixture.
- 수락 `TEST-001B-AC1`: valid 1 PASS, negative 5/5 fail-closed, 호출 transcript와 digest receipt 존재.
- 인계: `TEST-001C`.

#### `TEST-001C` test-only sealed candidate producer

- 의존성: `TEST-001B`.
- 변경 허용: `test/fixtures/collaboration/candidate-producer.ts`, `test/fixtures/collaboration/candidate-producer.test.ts`, `src/shared/runner-contract.ts`, `test/candidate-receipt.test.ts`, `test/candidate-workspace.test.ts`, `docs/DEVELOPMENT.md`.
- 구현: 기존 candidate workspace manager로 stage copy → allowlisted 고정 artifact 작성 → seal → schema-valid full receipt를 만든다. production Runner HTTP operation이나 feature flag를 추가하지 않는다.
- verifier: valid receipt PASS와 path/generation/image/digest/seal mismatch 각각 FAIL.
- 수락 `TEST-001C-AC1`: production bypass 0, negative 5/5 fail-closed.
- 인계: `TEST-001D`.

#### `TEST-001D` collaboration shadow E2E

- 의존성: `TEST-001C`.
- 변경 허용: `scripts/collaboration/collaboration-e2e.ts`, `test/fixtures/collaboration/scenarios/shadow-happy-path.json`, `package.json`, `.github/workflows/verify.yml`, `docs/DEVELOPMENT.md`.
- 구현: Project → Issue → handoff → receiver run → review PASS를 API/Worker/Runner 실제 경계로 수행하고 shadow 결과에서 끝낸다.
- verifier: `npm run test:e2e:collaboration`.
- 수락 `TEST-001D-AC1`: follow-up `in_review`, handoff legacy status `accepted`, meeting `open`, 모든 version 불변, shadow row 1건, skip 0, cleanup 0.
- 인계: `G0` gate review 뒤 `OBS-000A`.

### Wave 1 — 전달 무결성과 신뢰 가능한 evidence

#### `OBS-000A` transactional outbox

- 의존성: `G0` PASS gate receipt.
- migration: `045_collaboration_outbox.sql`.
- 변경 허용: `db/migrations/045_collaboration_outbox.sql`, `src/shared/collaboration-events.ts`, `schemas/collaboration-event-v1.json`, `src/server/collaboration/outbox.ts`, `src/worker/review-completion-policy.ts`, `src/worker/worker.ts`, `test/collaboration-outbox.test.ts`, `test/integration/collaboration-outbox.test.ts`, `docs/DATA_MODEL.md`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: §5.2 outbox, handoff/receipt/meeting `event_version`, complete v1 event catalog/schema, canonical emitter를 추가한다. catalog 전체의 payload parser와 event union exhaustiveness를 먼저 만들되 이 카드에서는 기존 source mutation을 아직 전부 연결하지 않고 SYS-001C의 Worker shadow decision insert만 같은 transaction에 연결한다. shadow insert event는 aggregate version 1이다.
- verifier: catalog event type별 valid 1건과 missing required ID/additional payload key/wrong aggregate type negative, JSON Schema↔TypeScript parity, rollback 시 source/outbox 둘 다 0, commit 시 둘 다 1, immutable payload update 거부, duplicate aggregate version 거부.
- 수락 `OBS-000A-AC1`: catalog 41개 event의 schema/type exhaustiveness PASS, negative fixture 전부 거부, transaction·immutability·RLS/tenant assertion PASS.
- 인계: `OBS-000B1`.

**`OBS-000B` — 기존 collaboration DML repository 수렴 umbrella (dispatch 불가)**

#### `OBS-000B1` repository transaction primitive와 DML 경계

- 의존성: `OBS-000A`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `test/collaboration-repository-boundary.test.ts`, `test/integration/collaboration-observability-repository.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: handoff, receipt, meeting, shadow decision별 repository transaction primitive를 만들고 source mutation, `event_version` 증가, audit, outbox insert의 원자 계약을 한 곳에 고정한다. production `src/` 정적 검사는 repository와 outbox processing metadata helper 밖의 해당 table 직접 INSERT/UPDATE/DELETE를 거부하고 migration, fixture, read-only SELECT만 제외한다.
- verifier: `npx tsx --test test/collaboration-repository-boundary.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-observability-repository.test.ts`를 실행해 commit/forced rollback과 aggregate-version 충돌을 검증한다.
- 수락 `OBS-000B1-AC1`: repository primitive의 commit은 source/audit/outbox가 모두 1이고 forced rollback은 모두 0이며 허용 위치 밖 직접 DML 검출 누락이 0이다.
- 인계: `OBS-000B2`.

#### `OBS-000B2` API collaboration DML 수렴

- 의존성: `OBS-000B1`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/app.ts`, `test/collaboration-repository-boundary.test.ts`, `test/collaboration-api.test.ts`, `test/integration/collaboration-observability-api.test.ts`, `docs/ARCHITECTURE.md`, `docs/API.md`.
- 구현: 기존 API의 handoff·receipt·meeting 생성과 수락·취소·review·critique mutation을 `OBS-000B1` primitive로 옮긴다. route handler는 validation/wiring만 담당하고 source table SQL이나 독립 audit/outbox write를 수행하지 않는다.
- verifier: `npx tsx --test test/collaboration-api.test.ts test/collaboration-repository-boundary.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-observability-api.test.ts`를 실행하고 각 API mutation의 강제 outbox 실패를 주입한다.
- 수락 `OBS-000B2-AC1`: 대상 API mutation의 audit/outbox coverage가 100%이고 강제 실패 partial commit과 route 직접 DML이 모두 0이다.
- 인계: `OBS-000B3`.

#### `OBS-000B3` Worker collaboration DML 수렴

- 의존성: `OBS-000B2`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/review-completion-policy.ts`, `src/worker/worker.ts`, `test/collaboration-repository-boundary.test.ts`, `test/integration/collaboration-observability-worker.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: 기존 Worker의 handoff·receipt·meeting·shadow-decision mutation을 repository primitive로 수렴하고, 작업 종료 뒤 production 전체 DML scan을 다시 고정한다. Worker는 outbox processing metadata helper 외 source/outbox SQL을 직접 실행하지 않는다.
- verifier: `npx tsx --test test/collaboration-repository-boundary.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-observability-worker.test.ts`를 실행해 review/critique/shadow와 forced rollback 경로를 검증한다.
- 수락 `OBS-000B3-AC1`: 기존 API·Worker collaboration source transition 전체의 outbox coverage가 100%이고 partial commit과 허용 위치 밖 직접 DML이 모두 0이다.
- 인계: `OBS-000C1`.

**`OBS-000C` — component health·telemetry contract umbrella (dispatch 불가)**

#### `OBS-000C1` component-health schema와 순수 판정 계약

- 의존성: `OBS-000B3`.
- migration: `046_component_health_snapshots.sql`.
- 변경 허용: `db/migrations/046_component_health_snapshots.sql`, `src/shared/telemetry-contract.ts`, `schemas/collaboration-telemetry-v1.json`, `test/telemetry-contract.test.ts`, `test/collaboration-health.test.ts`, `test/integration/collaboration-health-schema.test.ts`, `docs/DATA_MODEL.md`, `docs/SECURITY.md`.
- 구현: §5.2의 deployment, expectation, health snapshot table·constraint·index·immutability·RLS·grant와 future-company trigger를 migration 하나에 만든다. strict snapshot/status parser와 시간·reporter·capability를 입력으로 받는 순수 상태 판정기를 구현하며 HTTP probe나 startup wiring은 추가하지 않는다.
- verifier: `npx tsx --test test/telemetry-contract.test.ts test/collaboration-health.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-health-schema.test.ts`를 실행해 fresh/second apply, PUBLIC 0, API/Worker grant, cross-tenant, future-company, invalid reporter/sequence/time을 검사한다.
- 수락 `OBS-000C1-AC1`: 046 schema/RLS/grant/trigger negative가 모두 PASS하고 상태 판정 fixture는 missing=`not_configured`를 포함해 expected 결과와 100% 일치한다.
- 인계: `OBS-000C2`.

#### `OBS-000C2` health manifest one-shot provisioning

- 의존성: `OBS-000C1`.
- 변경 허용: `scripts/collaboration/provision-health.ts`, `src/server/index.ts`, `schemas/collaboration-health-provisioning-receipt-v1.json`, `docker-compose.yml`, `.env.example`, `package.json`, `test/integration/collaboration-health-provisioning.test.ts`, `docs/OPERATIONS.md`.
- 구현: strict manifest를 `R2STUDIO_MIGRATOR_DATABASE_URL`로 적용하는 `npm run provision:component-health`를 등록하고 §7.3의 generic receipt와 `component-health-provisioning-receipt.json`을 함께 생성한다. script는 한 transaction의 `SET LOCAL ROLE r2studio_schema_owner`만 사용하고 즉시 종료하며 다른 runtime DSN fallback을 금지한다. same ID+digest는 no-op, same ID+다른 digest는 fail, 새 deployment는 advisory lock과 한 transaction으로 기존 active를 내리고 현재 company expectation 네 개를 만들며 Compose startup은 migrate→provision 순서와 실패 차단을 강제한다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-health-provisioning.test.ts`를 실행해 same/split digest, 새 deployment grace, existing/future company, forced rollback 다섯 fixture, wrong API/Worker/bootstrap DSN 거부, commit/rollback 후 migrator session 0과 specialized/generic receipt digest를 검사하고 `docker compose config --quiet`를 실행한다.
- 수락 `OBS-000C2-AC1`: provisioning 5 fixture가 exact 결과와 일치하고 runtime DSN fallback·잔존 migrator session·provision 실패 뒤 API/Worker/Runner startup attempt가 모두 0이며 specialized/generic receipt digest가 일치한다.
- 인계: `OBS-000C3`.

#### `OBS-000C3` Worker·Runner authenticated health reporting

- 의존성: `OBS-000C2`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/collaboration/health-reporter.ts`, `src/worker/health-server.ts`, `src/worker/worker.ts`, `src/worker/runner-client.ts`, `src/runner/app.ts`, `src/runner/index.ts`, `src/shared/runner-contract.ts`, `test/collaboration-repository-boundary.test.ts`, `test/worker-health-server.test.ts`, `test/runner-service.test.ts`, `test/integration/collaboration-health-reporter.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: Worker self/projection identity와 authenticated API/Runner nonce-echo probe를 수집해 active expectation별 tenant snapshot을 Worker만 기록한다. snapshot 전용 repository primitive가 validated snapshot insert와 immutable aggregate-version 1의 `collaboration.component_health.observed` audit/outbox를 한 transaction에 commit한다. Worker는 이 primitive만 호출하고 source/outbox SQL을 직접 쓰지 않는다. Runner는 DB credential 없이 health를 반환하고 API가 Runner를 직접 probe하지 않으며 process UUID와 reporter sequence replay를 fail-closed한다.
- verifier: `npx tsx --test test/collaboration-repository-boundary.test.ts test/worker-health-server.test.ts test/runner-service.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-health-reporter.test.ts`를 실행해 wrong token/nonce/deployment/build/policy/reporter-kind, duplicate sequence, delayed/recovery, snapshot insert 직후·audit 직후·outbox 직후 forced failure rollback을 검사한다.
- 수락 `OBS-000C3-AC1`: 유효한 네 subject snapshot·audit·outbox만 각각 1건 저장되고 세 forced failure에서 모두 0건이며, 잘못된 reporter/source 조합과 replay snapshot, 허용 위치 밖 health source/outbox DML, Runner DB 접속 attempt가 모두 0이다.
- 인계: `OBS-000C4`.

#### `OBS-000C4` system-status read API

- 의존성: `OBS-000C3`.
- 변경 허용: `src/server/collaboration/health.ts`, `src/server/app.ts`, `test/integration/collaboration-system-status.test.ts`, `docs/API.md`.
- 구현: active deployment expectation과 snapshot만 읽는 viewer용 `GET /api/system/status`를 추가한다. DB `received_at` 기준으로 네 component와 종합 상태·마지막 관측 시각을 반환하고 old deployment, grace, duplicate reporter, missing telemetry를 §5.2 순수 판정에 그대로 위임한다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-system-status.test.ts`를 실행해 cold start, grace 직전/직후, healthy/degraded/down, old deployment, auth와 cross-tenant 응답을 검사한다.
- 수락 `OBS-000C4-AC1`: 상태 fixture 전부가 exact HTTP body/status와 일치하고 telemetry 누락을 healthy로 반환한 사례가 0이다.
- 인계: `OBS-000C5`.

#### `OBS-000C5` telemetry contract 명령과 receipt

- 의존성: `OBS-000C4`.
- 변경 허용: `schemas/collaboration-telemetry-receipt-v1.json`, `scripts/collaboration/telemetry-contract.ts`, `test/fixtures/collaboration/health-profile-full-execution-v1.json`, `test/telemetry-contract.test.ts`, `test/integration/collaboration-health.test.ts`, `package.json`, `.github/workflows/verify.yml`, `docs/OPERATIONS.md`.
- 구현: 5개 provisioning fixture와 16개 상태/reporter fixture를 실행하고 generic receipt에 digest로 결속된 strict `telemetry-contract-receipt.json`을 쓰는 `npm run test:telemetry:contract`를 등록한다. full-execution은 company별 expectation 네 개와 exporter completeness를 검사하며 unique tenant/object ID를 metric label에 넣지 않는다.
- verifier: `npm run test:telemetry:contract`, `npx tsx --test test/telemetry-contract.test.ts`를 실행하고 receipt schema/additional-key/digest negative와 fixture count를 대조한다.
- 수락 `OBS-000C5-AC1`: provisioning 5개와 상태/reporter 16개가 전부 PASS하고 active full-execution company별 expectation이 정확히 4개이며 specialized/generic receipt digest가 일치한다.
- 인계: `COL-001A`.

#### `COL-001A` delivery identity schema

- 의존성: `OBS-000C5`.
- migration: `047_collaboration_delivery_integrity.sql`.
- 변경 허용: `db/migrations/047_collaboration_delivery_integrity.sql`, `src/shared/collaboration-events.ts`, `src/shared/collaboration-delivery.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/app.ts`, `src/worker/worker.ts`, `test/collaboration-delivery.test.ts`, `test/integration/collaboration-delivery.test.ts`, `test/tenant-reference-integrity.test.ts`, `docs/DATA_MODEL.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/OPERATIONS.md`.
- 구현: §5.2의 immutable handoff revision/project/target/correlation/trust base, root current pointer/supersedes FK, receipt reservation column, delivery attempt, incorporation ledger를 추가한다. receipt는 revision table의 `(company_id,handoff_id,revision,to_agent_id)`를 composite FK로 참조한다. migration preflight는 drift sample 한 건이라도 있으면 rollback한다. 기존 API/Worker legacy create repository는 root와 revision 1 `legacy_untrusted`를 같은 transaction에서 dual-write하도록 즉시 바꿔 deferred root→revision FK를 만족시킨다. trusted path는 열지 않는다.
- verifier: fresh apply, second apply no-op, checksum, wrong company/project/target/recipient/revision, legacy drift preflight rollback.
- 수락 `COL-001A-AC1`: invalid FK 5/5 SQLSTATE 23503, migration partial apply 0, 기존/신규 legacy row revision 1 coverage 100%, root-only commit 0, trusted insert 0.
- 인계: `STORAGE-001A1`.

#### `COL-001B` scoped reservation·prompt isolation

> 설명 grouping은 COL-001이지만 정규 dispatch는 Contract/lifecycle/trusted create/routing이 준비된 `COL-006E` 뒤다.

- 의존성: `COL-006E`.
- 변경 허용: `src/shared/collaboration-delivery.ts`, `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/collaboration/inbox.ts`, `src/worker/collaboration/prompt-context.ts`, `src/worker/prompt.ts`, `src/worker/worker.ts`, `src/server/app.ts`, `test/collaboration-inbox.test.ts`, `test/prompt.test.ts`, `test/integration/collaboration-delivery.test.ts`, `docs/TASK_CONTRACT_V0.1.md`, `docs/ARCHITECTURE.md`.
- 구현: current Issue가 immutable revision의 non-null `target_issue_id`이고 Project가 일치하며 `trust_state=trusted`인 receipt만 transaction에서 최대 12건 reserve한다. selected IDs만 delivered로 갱신한다. follow-up Issue 생성과 target 결속은 이미 `COL-006E`가 끝냈으므로 이 카드의 delivery 경로는 revision이나 Contract를 수정하지 않는다. target 없는 receipt가 발견되면 invariant violation으로 격리하고 dispatch하지 않는다. prompt는 JSON 한 줄 데이터와 `<untrusted_collaboration_context>` 비권위 경계로 렌더한다. 사용자용 inbox transport PATCH는 405로 닫는다.
- verifier: Project A/B sentinel 격리, 13건 두 run, legacy untrusted, target 없는 receipt, wrong target, prompt instruction canary, manual PATCH.
- 수락 `COL-001B-AC1`: cross-project/legacy/wrong-target content 0, 두 batch overlap 0, 13번째 둘째 batch 포함, selected 밖 delivered 0, manual transport mutation 405.
- 인계: `COL-001C`.

#### `COL-001C` acknowledgement·effective-once crash recovery

- 의존성: `COL-001B`.
- 변경 허용: `src/shared/collaboration-delivery.ts`, `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/runtime.ts`, `src/worker/collaboration/inbox.ts`, `src/worker/worker.ts`, `test/runtime.test.ts`, `test/collaboration-delivery.test.ts`, `test/integration/collaboration-delivery.test.ts`, `docs/TASK_CONTRACT_V0.1.md`, `docs/ARCHITECTURE.md`.
- 구현: Runtime invocation에 structured deliveries를 넣고 result에는 `acknowledgedReceiptIds`만 추가한다. application ack는 예약 run/recipient/revision을 검증하고 receipt/attempt idempotency로 acknowledgement만 effective-once 처리한다. 047의 `collaboration_incorporations` ledger에는 아직 쓰지 않으며 의미적 downstream effect는 `COL-004C`가 response/manifest/verifier와 함께 소유한다. Contract v1 response semantics는 만들지 않는다.
- verifier: reservation commit 전/후, dispatch 전/후, ack commit 전/후, unknown/wrong-Agent echo, TTL 회수.
- 수락 `COL-001C-AC1`: permanent loss 0, duplicate delivery·acknowledgement 0, incorporation row 생성 0, invalid echo 2/2 fail-closed, lease expiry 후 bounded 재전달.
- 인계: `COL-005C`.

**`STORAGE-001A` — Runner bounded evidence publisher umbrella (dispatch 불가)**

#### `STORAGE-001A1` evidence schema·RLS·quota

- 의존성: `COL-001A`.
- migration: `048_collaboration_evidence_store.sql`.
- 변경 허용: `db/migrations/048_collaboration_evidence_store.sql`, `test/integration/collaboration-evidence-schema.test.ts`, `test/tenant-reference-integrity.test.ts`, `docs/DATA_MODEL.md`, `docs/SECURITY.md`, `docs/OPERATIONS.md`.
- 구현: §5.2의 blob→source object→revision artifact, quota, publish reservation, retention·GC metadata를 048 한 파일에 만든다. named constraint/index, tenant composite FK, immutability trigger, PUBLIC 0, API SELECT, Worker 최소 DML, Runner DB 권한 0과 existing/future-company quota row를 고정하며 filesystem/API 경로는 추가하지 않는다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-evidence-schema.test.ts test/tenant-reference-integrity.test.ts`를 실행해 fresh/second apply, preflight rollback, RLS/grant, quota/generation/state/immutability negative를 검사한다.
- 수락 `STORAGE-001A1-AC1`: 048 object·constraint·index·RLS·grant 검사가 전부 PASS하고 invalid tenant/state/quota write와 partial migration이 0이다.
- 인계: `STORAGE-001A2`.

#### `STORAGE-001A2` evidence request·receipt 순수 계약

- 의존성: `STORAGE-001A1`.
- 변경 허용: `src/shared/evidence-contract.ts`, `test/evidence-contract.test.ts`, `docs/SECURITY.md`.
- 구현: source pin, publisher request, publish/purge receipt의 strict 타입과 canonical digest, 여섯 MIME allowlist, size·relative-path·storage-key validation을 순수 함수로 만든다. absolute path, traversal, symlink intent, 원문 credential과 additional key를 fail-closed한다.
- verifier: `npx tsx --test test/evidence-contract.test.ts`로 valid MIME 6개와 invalid UTF-8/JSON, extension/magic, traversal, absolute path, byte limit, digest/additional-key known-answer를 실행한다.
- 수락 `STORAGE-001A2-AC1`: valid MIME 6/6 PASS, negative fixture 전부 거부, canonical request/receipt digest known-answer가 100% 일치한다.
- 인계: `STORAGE-001A3`.

#### `STORAGE-001A3` Runner streaming content publisher

- 의존성: `STORAGE-001A2`.
- 변경 허용: `src/runner/evidence-store.ts`, `src/runner/evidence-publisher.ts`, `test/evidence-store.test.ts`.
- 구현: candidate/stage exact pin과 allowlisted 상대 경로만 열어 bounded streaming hash를 계산하고 `.publishing/<requestId>` 임시 파일에서 content-addressed key로 atomic rename한 뒤 0444로 seal한다. symlink·generation·expected hash drift와 concurrent same digest를 안전하게 거부하거나 dedup한다.
- verifier: `npx tsx --test test/evidence-store.test.ts`의 streaming size 경계, traversal/symlink, hash mismatch, concurrent same digest, rename 전후 failure injection을 실행한다.
- 수락 `STORAGE-001A3-AC1`: partial/unsealed final file이 0이고 valid publish의 bytes·SHA·size·MIME가 receipt 입력과 일치하며 concurrent same digest 결과가 byte-identical하다.
- 인계: `STORAGE-001A4`.

#### `STORAGE-001A4` fsync journal·startup reconciliation

- 의존성: `STORAGE-001A3`.
- 변경 허용: `src/runner/evidence-store.ts`, `src/runner/evidence-journal.ts`, `src/runner/evidence-publisher.ts`, `test/evidence-journal.test.ts`, `test/evidence-store.test.ts`, `docs/OPERATIONS.md`.
- 구현: §5.2 journal 경로에 64KiB 이하 strict record를 temp write→file fsync→atomic rename→directory fsync 순서로 저장하고 mode 0440을 강제한다. content만 있거나 journal만 있는 crash 양방향을 startup reconciliation으로 복구하며 token·absolute path·원문 payload를 기록하지 않는다.
- verifier: `npx tsx --test test/evidence-journal.test.ts test/evidence-store.test.ts`로 각 fsync/rename 경계 crash, corrupt/oversize journal, same request/different payload, replay를 실행한다.
- 수락 `STORAGE-001A4-AC1`: journal/content crash 지점 전부가 단일 sealed content와 byte-identical receipt로 수렴하고 secret·absolute path journal 유출이 0이다.
- 인계: `STORAGE-001A5`.

#### `STORAGE-001A5` Runner evidence endpoint·mount wiring

- 의존성: `STORAGE-001A4`.
- 변경 허용: `src/runner/contracts.ts`, `src/runner/app.ts`, `src/runner/index.ts`, `src/shared/runner-contract.ts`, `src/worker/runner-client.ts`, `docker-compose.yml`, `.env.example`, `test/runner-service.test.ts`, `scripts/runner-compose-e2e.ts`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: authenticated bounded publish endpoint와 strict client adapter를 연결하고 Runner evidence volume만 RW로 mount한다. Worker의 evidence/raw workspace volume mount와 Runner DB credential은 0으로 유지하며 이 카드에서는 DB reservation/binding과 API evidence read mount를 만들지 않는다.
- verifier: `npx tsx --test test/runner-service.test.ts`, `npx tsx scripts/runner-compose-e2e.ts`, `docker compose --profile runner config --format json` 정적 assertion으로 auth/replay/timeout, Runner RW, Worker mount 0, Runner DB env 0을 검사한다.
- 수락 `STORAGE-001A5-AC1`: authenticated valid publish만 성공하고 invalid auth/request/replay는 bytes 0이며 Runner RW·Worker raw mount 0·Runner DB credential 0 계약이 모두 PASS한다.
- 인계: `STORAGE-001B1`.

**`STORAGE-001B` — evidence DB 결속·read API umbrella (dispatch 불가)**

#### `STORAGE-001B1` Worker quota reservation·Runner 호출 경계

- 의존성: `STORAGE-001A5`.
- 변경 허용: `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/collaboration/evidence-publisher.ts`, `src/worker/runner-client.ts`, `src/worker/worker.ts`, `test/integration/collaboration-evidence-reservation.test.ts`, `docs/OPERATIONS.md`.
- 구현: quota/blob row lock으로 distinct-blob charge와 active same-SHA reservation을 원자 생성하고 transaction commit 뒤에만 authenticated Runner를 호출한다. 실패·timeout은 bounded release/expiry로 회수하며 Runner network 대기 중 DB transaction을 유지하지 않는다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-evidence-reservation.test.ts`로 new/existing/pending digest, concurrent quota, expired takeover, Runner timeout, release rollback과 open-transaction probe를 실행한다.
- 수락 `STORAGE-001B1-AC1`: distinct-blob quota double charge와 network 중 open transaction이 0이고 실패 후 reserved/used SQL 재계산이 저장 값과 일치한다.
- 인계: `STORAGE-001B2`.

#### `STORAGE-001B2` publish receipt 검증·object/manifest 결속

- 의존성: `STORAGE-001B1`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/collaboration/evidence-publisher.ts`, `src/worker/worker.ts`, `test/collaboration-evidence.test.ts`, `test/integration/collaboration-evidence-binding.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: Runner receipt의 request/generation/source pin/SHA/size/MIME/capability를 다시 검증한 뒤 `source_object`는 blob+object까지만, `revision_artifact`는 existing object와 exact immutable revision manifest까지 quota·audit·outbox와 같은 binding transaction에 commit한다. 같은 request+payload는 저장 결과를 재생하고 다른 payload는 409다.
- verifier: `npx tsx --test test/collaboration-evidence.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-evidence-binding.test.ts`로 두 mode, cross-project/revisionless manifest, forged/stale receipt, bind crash, idempotency conflict를 실행한다.
- 수락 `STORAGE-001B2-AC1`: 두 publish mode만 계약대로 commit되고 cross-project·revisionless·forged binding과 partial quota/object/manifest/audit/outbox commit이 모두 0이다.
- 인계: `STORAGE-001B3`.

#### `STORAGE-001B3` evidence read API·read-only mount

- 의존성: `STORAGE-001B2`.
- 변경 허용: `src/server/collaboration/evidence.ts`, `src/server/collaboration/authorization.ts`, `src/server/app.ts`, `docker-compose.yml`, `test/integration/collaboration-evidence-api.test.ts`, `docs/API.md`, `docs/SECURITY.md`.
- 구현: API에 evidence volume을 read-only로 mount하고 authorized operator/Owner가 evidence object identity로만 bytes를 읽게 한다. exact ETag, attachment, nosniff를 반환하고 absent는 metadata/digest와 410이며 raw storage key, journal, absolute path는 모든 역할에서 숨긴다.
- verifier: test-owned PostgreSQL/API에서 `npx tsx --test test/integration/collaboration-evidence-api.test.ts`로 Owner/operator 200, viewer 403, cross-tenant 404, absent 410, conditional ETag, traversal/journal 접근과 Compose read-only mount를 검사한다.
- 수락 `STORAGE-001B3-AC1`: 역할별 HTTP status/header/bytes가 exact contract와 일치하고 raw key·journal·absolute path 유출과 API write 가능한 mount가 0이다.
- 인계: `STORAGE-001B4`.

#### `STORAGE-001B4` evidence concurrency·crash 통합 회귀

- 의존성: `STORAGE-001B3`.
- 변경 허용: `src/server/collaboration/repository.ts`, `src/worker/collaboration/evidence-publisher.ts`, `test/integration/collaboration-evidence.test.ts`, `docs/OPERATIONS.md`.
- 구현: 048 schema부터 reserve→publish→bind→read까지의 concurrency/crash/forged-receipt 회귀 suite를 완성하고 매 scenario 뒤 quota `used_bytes/reserved_bytes`와 distinct blob SQL 재계산을 비교한다. 발견된 결함은 이 카드가 허용한 repository/Worker 결속 코드 안에서만 수정한다.
- verifier: test-owned PostgreSQL/API/Worker/Runner에서 `npx tsx --test test/integration/collaboration-evidence.test.ts`를 자동 retry 없이 실행한다.
- 수락 `STORAGE-001B4-AC1`: 전체 evidence integration에서 skip·partial binding·quota drift·byte/hash mismatch가 모두 0이고 failure cleanup 뒤 reservation이 남지 않는다.
- 인계: `STORAGE-001C`.

#### `STORAGE-001C` evidence retention·orphan recovery

- 의존성: `STORAGE-001B4`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/runner/evidence-journal.ts`, `src/runner/evidence-retention.ts`, `src/runner/contracts.ts`, `src/runner/app.ts`, `src/worker/runner-client.ts`, `src/worker/collaboration/evidence-retention.ts`, `src/worker/worker.ts`, `test/collaboration-evidence-retention.test.ts`, `test/runner-service.test.ts`, `test/integration/collaboration-retention.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: §5.2의 effective retention/keyset/lease/backoff대로 physical blob만 tombstone·purge하고 source object/manifest metadata는 보존한다. authenticated Runner purge receipt digest를 결속한 뒤에만 absent/used_bytes를 commit한다. DB-unbound journal은 24시간 뒤 reconcile한다. Worker에는 volume을 mount하지 않는다.
- verifier: 7/90/365일 경계, nonterminal/unexpired link, 24시간 orphan 경계, batch 100/101과 cursor resume, claim crash, purge-response 뒤 DB crash, 실패 1~6회 backoff/alert, retry success와 idempotent replay.
- 수락 `STORAGE-001C-AC1`: nonterminal·unexpired reference bytes 삭제 0, metadata 삭제 0, batch/cursor/claim recovery PASS, failure 시 quota·metadata 유실 0, orphan purge와 1m~24h retry/alert가 exact contract와 일치.
- 인계: `COL-002A`.

#### `COL-002A` provenance schema·legacy quarantine

- 의존성: `STORAGE-001C`.
- migration: `049_collaboration_provenance.sql`.
- 변경 허용: `db/migrations/049_collaboration_provenance.sql`, `src/shared/collaboration-provenance.ts`, `test/integration/collaboration-provenance.test.ts`, `test/tenant-reference-integrity.test.ts`, `docs/DATA_MODEL.md`, `docs/SECURITY.md`, `docs/OPERATIONS.md`.
- 구현: §5.2 provenance column/FK/check를 immutable revision에 추가하고 root `from_agent_id`를 nullable로 바꾼다. 기존 revision은 모두 legacy read-only이며 source/hash를 추정하지 않는다. 이 카드에서는 API/Worker trusted 생성 path를 열지 않는다. trusted revision에 아직 없는 Contract v1 payload를 채우기 위한 bypass도 만들지 않는다.
- verifier: fresh/second apply, human membership tenant FK, forged run Agent, forged execution-contract digest, legacy reserve, root 과거 revision 보존.
- 수락 `COL-002A-AC1`: legacy nonterminal dispatch 0, historical row 보존, incomplete trusted insert 100% 거부, production trusted create callsite 0.
- 인계: `COL-003`.

#### `COL-003` collaboration artifact namespace

- 의존성: `COL-002A`.
- 변경 허용: `src/shared/collaboration-artifact.ts`, `src/shared/verifier-registry.ts`, `src/worker/collaboration/prompt-context.ts`, `src/worker/collaboration/routing.ts`, `src/worker/worker.ts`, `src/worker/verifiers.ts`, `test/evidence-gate.test.ts`, `test/collaboration-artifact.test.ts`, `test/integration/collaboration-artifact-namespace.test.ts`, `docs/ARCHITECTURE.md`, `docs/TASK_CONTRACT_V0.1.md`.
- 구현: kind별 `.r2studio/collaboration/<correlationId>/<handoffId>/r<handoffRevision>/<phase>/<issueId>.<extension>` exact path와 digest-pinned downstream criterion을 생성한다. mapping은 `consult→answer/json/consultation.response.v1/consultation.response.v1`, `independent_review→review/json/independent-review.response.v1/independent-review.response.v1`, `apply_reuse→reuse/json/reuse-application.response.v1/reuse-application.response.v1`, `delegate_implementation→implementation/json/delegated-implementation.response.v1/delegated-implementation.response.v1`, `challenge→challenge/json/challenge.response.v1/challenge.response.v1`로 고정한다. 마지막 값은 verifier key다. correlation ID는 연관 review/challenge가 공유한다. legacy 공용 path 사용을 제거한다.
- verifier: 동일 workspace 병렬 meeting 2건, 같은 handoff revision 1/2, stale legacy file, stale revision path/digest, explicit reuse snapshot.
- 수락 `COL-003-AC1`: cross-meeting PASS 0, stale file PASS 0, manifest digest와 verifier digest 일치.
- 인계: `G1` gate review 뒤 `COL-005A`.

### Wave 2 — Contract, lifecycle, routing, synthesis

#### `COL-005A` Collaboration Contract v1 순수 schema

- 의존성: `G1` PASS gate receipt.
- 변경 허용: `src/shared/collaboration-contract.ts`, `schemas/collaboration-contract-v1.json`, `schemas/collaboration-response-v1.json`, `test/collaboration-contract.test.ts`, `docs/TASK_CONTRACT_V0.1.md`, `docs/ARCHITECTURE.md`.
- 구현: §6의 Zod/JSON Schema/canonical digest와 server-only `deriveRoutingPlanV1` 순수 함수를 구현하고 두 schema의 parity test를 둔다. public parser는 routing plan 관련 key를 모두 거부한다.
- verifier: valid kind 5개, B/C participant·edge·limit exact shape, missing/extra field, caller-supplied topology/protocol/plan, two-key-order same digest, line-ending normalization, invalid receipt/outcome.
- 수락 `COL-005A-AC1`: valid 5 PASS, negative fixture 전부 거부, canonical digest deterministic.
- 인계: `COL-005B`.

#### `COL-005B` contract·response 불변 저장

- 의존성: `COL-005A`.
- migration: `050_collaboration_contract_v1.sql`.
- 변경 허용: `db/migrations/050_collaboration_contract_v1.sql`, `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/issue-execution-contract.ts`, `src/worker/collaboration/responses.ts`, `src/worker/runtime.ts`, `test/execution-contract.test.ts`, `test/runtime.test.ts`, `test/integration/collaboration-contract.test.ts`, `docs/DATA_MODEL.md`, `docs/API.md`, `docs/TASK_CONTRACT_V0.1.md`, `docs/OPERATIONS.md`.
- 구현: immutable routing plan과 그 ID/revision/digest/edge ordinal을 포함한 handoff Contract v1 payload, response canonical JSON/digest를 DB에 저장하고 update/delete를 trigger로 거부한다. `issue_execution_contracts.collaboration_plan_format_version`을 추가해 기존 contract digest를 바꾸지 않고 신규 plan만 v1 shape를 사용한다. runtime response source run과 recipient를 결속한다. production trusted 생성 path는 아직 열지 않는다.
- verifier: duplicate revision, mutated plan/payload, wrong participant/edge/run/agent, plan/Contract digest mismatch, B/C count·limit mismatch, tenant mismatch.
- 수락 `COL-005B-AC1`: plan/Contract/response immutable 100%, invalid participant·edge·digest·tenant case 전부 거부.
- 인계: `COL-004A1`.

#### `COL-002B` trusted provenance 생성 활성화

- 의존성: `COL-004A3`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/shared/collaboration-provenance.ts`, `src/server/collaboration/authorization.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/app.ts`, `src/worker/worker.ts`, `src/worker/collaboration/inbox.ts`, `web/src/app.tsx`, `test/collaboration-api.test.ts`, `test/integration/collaboration-provenance.test.ts`, `docs/API.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`.
- 구현: human/runtime/execution-contract 세 source path가 완전한 provenance, kind에서 server-derived한 B 또는 unscored routing plan, Contract v1, input manifest snapshot을 한 transaction에서 만들 때만 lifecycle `proposed`인 `trusted` revision을 생성한다. runtime은 source run Agent/Issue/execution contract와 일치시키고 human은 인증 membership을 결속한다. public body는 §7.2만 허용하며 `fromAgentId`, topology, protocol, participant/edge/plan identity 등 server-owned field는 400이다. create/audit/outbox event와 root pointer는 같은 transaction이지만 receipt와 queued 전이는 만들지 않고 `COL-006D/E` routing에 맡긴다.
- verifier: 세 trusted source path, caller `fromAgentId`/topology/protocol/plan 400, forged principal company, forged run Agent, forged execution-contract digest, post-create artifact 변경, forced rollback.
- 수락 `COL-002B-AC1`: 신규 trusted provenance+Contract+manifest coverage 100%, 위조 4종 거부, partial root/revision/manifest/outbox 0, create 직후 receipt 0/state=proposed.
- 인계: `COL-006A`.

#### `COL-005C` legacy collaboration request compatibility

- 의존성: `COL-001C`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/worker/runtime.ts`, `src/worker/worker.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `test/runtime.test.ts`, `test/integration/collaboration-contract.test.ts`, `docs/TASK_CONTRACT_V0.1.md`, `docs/ROADMAP.md`.
- 구현: `R2STUDIO_LEGACY_COLLABORATION_REQUEST_MODE=off|shadow`만 허용한다. 기존 Runtime `collaborationRequests`는 off에서 거부하고 shadow에서만 `legacy_untrusted` quarantine record로 남긴다. 누락 field에 default를 넣어 trusted Contract v1으로 승격하지 않는다. 다른 env 값은 startup configuration error다.
- verifier: off, shadow, invalid env, incomplete v1, forged v1 digest fixture.
- 수락 `COL-005C-AC1`: legacy trusted 승격 0, off 처리 0, shadow quarantine provenance 명시, invalid env startup fail.
- 인계: `COL-004B`.

**`COL-004A` — 권위 lifecycle state machine umbrella (dispatch 불가)**

#### `COL-004A1` lifecycle schema·preflight

- 의존성: `COL-005B`, `OBS-000B3`.
- migration: `051_collaboration_lifecycle.sql`.
- 변경 허용: `db/migrations/051_collaboration_lifecycle.sql`, `test/integration/collaboration-lifecycle-schema.test.ts`, `test/tenant-reference-integrity.test.ts`, `docs/DATA_MODEL.md`, `docs/OPERATIONS.md`.
- 구현: §5.2 lifecycle root column, immutable state event, incorporation evidence 확장, decision, control idempotency, immutable legacy migration report와 named constraint/index/RLS/grant를 051 한 파일에 추가한다. drift preflight는 legacy row ID와 reason을 출력하고 전체 transaction을 rollback하며 legacy 상태를 추정 변환하지 않는다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-lifecycle-schema.test.ts test/tenant-reference-integrity.test.ts`를 실행해 fresh/second apply, drift preflight, tenant FK, immutability, PUBLIC 0, API/Worker column grant를 검사한다.
- 수락 `COL-004A1-AC1`: 051 schema/RLS/grant/preflight negative가 모두 PASS하고 legacy row 변경·partial apply·근거 없는 trusted nonterminal row가 0이다.
- 인계: `COL-004A2`.

#### `COL-004A2` 순수 lifecycle transition 판정기

- 의존성: `COL-004A1`.
- 변경 허용: `src/server/collaboration/state-machine.ts`, `test/collaboration-state-machine.test.ts`, `docs/ARCHITECTURE.md`, `docs/LOOP_ENGINEERING.md`.
- 구현: §5.2 transition table을 typed 상수와 순수 판정기로 그대로 옮기고 trusted nonterminal owner/next-action/deadline, transition별 evidence, needs_approval suspend/resume, terminal 불변을 검증한다. 이 카드는 DB write나 route를 추가하지 않는다.
- verifier: `npx tsx --test test/collaboration-state-machine.test.ts`로 허용·금지 edge 전체와 stale/skip, evidence 누락, suspend/resume, legacy read-only fixture를 table-driven 실행한다.
- 수락 `COL-004A2-AC1`: 허용 edge 전부만 PASS하고 금지·skip·evidence 누락·legacy mutation 전부가 결정론적 reason code로 거부된다.
- 인계: `COL-004A3`.

#### `COL-004A3` lifecycle repository CAS·audit·outbox

- 의존성: `COL-004A2`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/service.ts`, `src/server/collaboration/outbox.ts`, `test/integration/collaboration-lifecycle.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: 모든 lifecycle mutation을 한 service와 repository CAS로 연결하고 state event, decision/evidence, control idempotency, legacy mirror, audit, outbox를 같은 transaction에 둔다. 같은 key+payload는 저장 응답을 재생하고 다른 payload와 stale version은 409이며 `legacy_untrusted`는 read-only다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-lifecycle.test.ts`를 실행해 전체 edge, concurrent CAS, same/different idempotency payload, outbox failure rollback과 legacy mutation을 검사한다.
- 수락 `COL-004A3-AC1`: lifecycle 성공의 state/audit/outbox coverage가 100%이고 stale·duplicate-conflict·forced rollback의 partial commit과 legacy write가 모두 0이다.
- 인계: `COL-002B`.

#### `COL-004B` mutation API·RBAC·idempotency

- 의존성: `COL-005C`, `COL-004A3`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/authorization.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `src/server/app.ts`, `web/src/app.tsx`, `test/collaboration-api.test.ts`, `test/web-issue-flow.test.ts`, `test/integration/collaboration-api.test.ts`, `docs/API.md`, `docs/SECURITY.md`.
- 구현: §7.2 중 decision action, retry, **cancellation endpoint**, legacy handoff PATCH를 추가한다. `add_specialist`는 기존 reviewer edge가 있는 B plan에서만 새 immutable C plan revision, 새 specialist root와 기존 review 요구를 재발행한 새 reviewer root, 두 edge binding/Contract를 같은 transaction에 준비하고 routing service로 넘긴다. 기존 B plan/root/Contract를 수정하지 않으며 C의 두 root 중 하나만 생성되면 전체 rollback한다. cancel body와 system cascade reason/causation을 strict 검증하고 queued/delivered receipt cancel을 root transition과 같은 transaction에 두며 acknowledged 이후 이력은 보존하고 late response/incorporation은 409다. mode와 alert mutation은 `OBS-002D/E`까지 만들지 않는다. legacy PATCH는 cancelled만 같은 cancellation service에 위임하고 accepted/completed는 410이다. raw message/artifact/decision 권한을 분리한다.
- verifier: Owner/operator/reviewer/approver/viewer matrix, B→C plan revision과 exact 3 participants/2 edges, one-edge rollback, cross-tenant 404와 same-tenant 403, same-key same-payload, same-key different-payload, stale CAS, evidence 없는 complete, direct/decision/legacy cancel, 네 system cascade reason, queued/delivered receipt cancel, acknowledged 이력 보존, late response 409, terminal retry 새 root.
- 수락 `COL-004B-AC1`: expected status code와 cancellation matrix가 일치하고 evidence-less complete·late post-cancel effect가 0이며 모든 성공에 audit/outbox ID가 존재한다.
- 인계: `COL-004C`.

#### `COL-004C` Worker response·incorporation·verification 결속

- 의존성: `COL-004B`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/worker/collaboration/responses.ts`, `src/worker/worker.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `test/collaboration-responses.test.ts`, `test/integration/collaboration-responses.test.ts`, `scripts/collaboration/collaboration-e2e.ts`, `docs/ARCHITECTURE.md`, `docs/LOOP_ENGINEERING.md`.
- 구현: acknowledged/responded/incorporated/verified를 각각 정확한 receipt/response/effect/verifier evidence에만 전이한다. response outcome mapping은 상위 계획 §6.2 그대로다.
- verifier: answered, needs_information Agent/Owner, declined, blocked Agent/Owner, missing verification, duplicate incorporation.
- 수락 `COL-004C-AC1`: 6 outcome branch 일치, 중복 effect 0, 근거 없는 later state 0.
- 인계: `COL-007A`.

**`COL-006` — routing guardrail umbrella (dispatch 불가)**

#### `COL-006A` routing schema·capability/policy provisioning API

- 의존성: `COL-002B`, `COL-004A3`.
- migration: `052_collaboration_routing.sql`.
- 변경 허용: `db/migrations/052_collaboration_routing.sql`, `src/shared/collaboration-events.ts`, `src/server/collaboration/authorization.ts`, `src/server/collaboration/routing.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `src/server/app.ts`, `test/integration/collaboration-routing-schema.test.ts`, `test/integration/collaboration-routing-provisioning.test.ts`, `docs/API.md`, `docs/DATA_MODEL.md`, `docs/SECURITY.md`.
- 구현: versioned capability/policy revision·head와 routing decision schema/RLS/grant를 052에 만들고 §7.2의 두 Owner-only provisioning endpoint를 구현한다. routing decision은 050 routing plan ID/revision/digest/edge ordinal FK를 필수로 가진다. immutable revision+head CAS+audit+outbox는 한 transaction이며 active revision을 추정·seed하지 않고 strict body, tenant membership, effective/expiry, canonical digest, idempotency를 검증한다.
- verifier: test-owned PostgreSQL/API에서 `npx tsx --test test/integration/collaboration-routing-schema.test.ts test/integration/collaboration-routing-provisioning.test.ts`로 fresh/second apply, RLS/grant, create/activate, stale head, same/different payload, cross-tenant 404와 same-tenant 403을 실행한다.
- 수락 `COL-006A-AC1`: 052 schema/RLS/grant와 두 provisioning API matrix가 전부 PASS하고 mutable revision·head CAS 우회·unauthorized provisioning이 0이다.
- 인계: `COL-006B`.

#### `COL-006B` 순수 deterministic routing evaluator

- 의존성: `COL-006A`.
- 변경 허용: `src/shared/collaboration-routing.ts`, `test/collaboration-routing.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: kind output schema, immutable routing plan/actual graph parity, capability/independence, priority/deadline, capacity, project scope, cycle, depth/fan-out/round/budget과 기본 maxAgents=3/maxHandoffs=3/maxRounds=1을 typed 입력과 결정론적 reason code로 판정한다. selected topology/protocol은 plan에서만 유도하며 LLM 자유문자, caller tuple, DB/network를 순수 evaluator 입력으로 사용하지 않는다.
- verifier: `npx tsx --test test/collaboration-routing.test.ts`로 five kinds와 B exact 2/1, C exact 3/2, missing/extra participant·edge, role/ordinal/independence drift, unsupported capability, producer=reviewer, expired deadline, cycle, depth, fan-out, round, budget, capacity 및 입력 순서 permutation을 실행한다.
- 수락 `COL-006B-AC1`: positive five kinds가 PASS하고 모든 negative fixture의 exact reason code와 permutation 결과가 일치하며 게임 전용 verifier 오선택이 0이다.
- 인계: `COL-006C`.

#### `COL-006C` non-admitted routing decision persistence

- 의존성: `COL-006B`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/routing.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `test/integration/collaboration-routing-decision.test.ts`, `docs/OPERATIONS.md`.
- 구현: proposed root/parent Issue/current revision, referenced routing plan과 같은 correlation의 actual graph, active capability/policy를 lock해 server-derived evaluator 입력 digest를 만들고 declined·expired·needs_approval 결과를 immutable decision, audit, outbox와 한 transaction에 저장한다. non-admitted 경로는 Issue/revision/receipt/queued transition을 만들지 않는다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-routing-decision.test.ts`로 모든 negative reason, active revision 누락, concurrent policy head change, forced outbox rollback과 idempotent replay를 실행한다.
- 수락 `COL-006C-AC1`: non-admitted decision/audit/outbox coverage가 100%이고 target Issue·revision·receipt·queued mutation과 partial commit이 모두 0이다.
- 인계: `COL-006D`.

#### `COL-006D` supplied-target routing admission

- 의존성: `COL-006C`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/routing.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `test/integration/collaboration-routing-admission.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: current revision에 valid `target_issue_id`가 이미 있으면 revision 1 bytes와 root pointer를 바꾸지 않고 해당 target-bearing revision 및 routing plan/edge를 참조하는 receipt, accepted routing decision, `proposed→queued`, audit, outbox를 같은 CAS transaction에 commit한다. plan과 실제 participant/handoff/role parity가 다르면 receipt 전에 거부한다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-routing-admission.test.ts`로 five kinds, wrong project/target/revision, concurrent root/policy change, forced receipt/outbox rollback과 replay를 실행한다.
- 수락 `COL-006D-AC1`: supplied-target positive 5건은 revision 1 receipt로 queued되고 revision/root bytes drift, wrong-target receipt, partial admission이 모두 0이다.
- 인계: `COL-006E`.

#### `COL-006E` missing-target revision synthesis·routing E2E

- 의존성: `COL-006D`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/server/collaboration/routing.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `src/worker/worker.ts`, `test/integration/collaboration-routing.test.ts`, `scripts/collaboration/collaboration-e2e.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: target이 없으면 follow-up Issue와 target/Contract scope 및 기존 routing plan/edge가 결속된 `current_revision+1` immutable child, 동일 evidence object의 새 input manifest snapshot, root pointer CAS를 만든다. 선택된 revision만 참조하는 receipt와 accepted decision, `proposed→queued`, audit, outbox를 같은 transaction에 두며 revision 1을 UPDATE하지 않는다. C plan은 두 edge가 모두 준비되고 exact graph parity가 확인되기 전에는 어느 edge도 admit하지 않는다.
- verifier: test-owned full execution에서 `npx tsx --test test/integration/collaboration-routing.test.ts`, `npm run test:e2e:collaboration`을 실행해 revision 2 happy path, pointer-CAS/Issue/manifest/receipt/outbox failure rollback, retry와 supplied-target 회귀를 검사한다.
- 수락 `COL-006E-AC1`: missing-target은 정확히 Issue 1+revision 2+manifest 1+revision 2 receipt 1로 수렴하고 revision 1 bytes·partial graph·duplicate target이 0이며 routing E2E가 skip 없이 PASS한다.
- 인계: `COL-001B`.

**`COL-007` — claim matrix·meeting synthesis umbrella (dispatch 불가)**

#### `COL-007A` claim·stance·synthesis schema

- 의존성: `COL-004C`.
- migration: `053_collaboration_claim_synthesis.sql`.
- 변경 허용: `db/migrations/053_collaboration_claim_synthesis.sql`, `test/integration/collaboration-meeting-schema.test.ts`, `test/tenant-reference-integrity.test.ts`, `docs/DATA_MODEL.md`, `docs/OPERATIONS.md`.
- 구현: claim, stance, synthesis table·enum·constraint·RLS·grant를 053에 만들고 047 correlation composite FK를 유지한다. legacy unique index는 방어적으로 제거하고 `(company_id,meeting_id,created_at,id)` non-unique index를 보장하며 기존 handoff correlation drift가 하나라도 있으면 migration 전체를 rollback한다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-meeting-schema.test.ts test/tenant-reference-integrity.test.ts`로 fresh/second apply, drift preflight, subset/correlation/tenant FK, immutability, RLS/grant와 index definition을 검사한다.
- 수락 `COL-007A-AC1`: 053 schema/preflight/RLS/grant/index 검사가 전부 PASS하고 correlation drift·invalid subset·partial apply가 0이다.
- 인계: `COL-007B`.

#### `COL-007B` conflict trigger·claim normalization

- 의존성: `COL-007A`.
- 변경 허용: `src/shared/collaboration-meeting.ts`, `test/collaboration-meeting.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: substantive conflict, 복수 대안 trade-off, human explicit comparison만 meeting trigger로 분류하고 agreement는 열지 않는다. claim/stance/evidence를 canonical digest로 정규화하고 duplicate claim과 fixed 60/70 confidence 입력을 거부한다.
- verifier: `npx tsx --test test/collaboration-meeting.test.ts`로 agreement, substantive conflict, duplicate/reordered claim, missing evidence, explicit comparison과 fixed-confidence fixture를 실행한다.
- 수락 `COL-007B-AC1`: trigger/normalization fixture가 exact 결과와 일치하고 agreement meeting과 duplicate claim, 신규 confidence 60/70 입력이 모두 0이다.
- 인계: `COL-007C`.

#### `COL-007C` meeting·claim·stance persistence

- 의존성: `COL-007B`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/worker/collaboration/meeting.ts`, `src/worker/worker.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `test/integration/collaboration-meeting-persistence.test.ts`, `docs/OPERATIONS.md`.
- 구현: trigger된 meeting과 normalized claim/stance/evidence를 동일 company/correlation 안에서만 저장하고 source mutation, audit, outbox를 한 transaction에 둔다. agreement와 duplicate digest는 write 0, concurrent 동일 trigger는 단일 meeting으로 수렴한다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-meeting-persistence.test.ts`로 agreement, conflict, duplicate/concurrent trigger, cross-company/correlation, forced outbox rollback을 실행한다.
- 수락 `COL-007C-AC1`: conflict만 단일 meeting으로 commit되고 agreement·duplicate·cross-scope write와 partial audit/outbox commit이 모두 0이다.
- 인계: `COL-007D`.

#### `COL-007D` synthesis·query·confidence 제거

- 의존성: `COL-007C`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/worker/collaboration/meeting.ts`, `src/worker/worker.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `src/server/collaboration/queries.ts`, `src/server/app.ts`, `web/src/app.tsx`, `test/integration/collaboration-meeting.test.ts`, `scripts/collaboration/collaboration-e2e.ts`, `docs/ARCHITECTURE.md`, `docs/API.md`.
- 구현: synthesis enum과 unresolved critical/verifier conflict/scope-budget change의 needs_approval 규칙을 적용하고 accepted/rejected claim은 기존 집합의 부분집합으로만 저장한다. read API/UI에서 fixed confidence write·query·표시를 제거하고 evidence trace를 노출한다.
- verifier: test-owned full execution에서 `npx tsx --test test/integration/collaboration-meeting.test.ts`, `npm run test:e2e:collaboration`을 실행해 agreement/no-meeting, conflict, unresolved critical, verifier conflict, scope/budget change와 redacted query/UI를 검사한다.
- 수락 `COL-007D-AC1`: 불필요 meeting·critical 자동 수용·신규 fixed-confidence row/UI가 모두 0이고 claim-evidence trace coverage 100%로 synthesis E2E가 PASS한다.
- 인계: `G2` gate review 뒤 `OBS-001A1`.

### Wave 3 — projection과 협업 관제 UI

**`OBS-001A` — ordered projector·rebuild umbrella (dispatch 불가)**

#### `OBS-001A1` projection schema·순수 reducer 계약

- 의존성: G2 PASS gate receipt.
- migration: `054_collaboration_projections.sql`.
- 변경 허용: `db/migrations/054_collaboration_projections.sql`, `src/shared/collaboration-projection.ts`, `test/collaboration-projection.test.ts`, `test/integration/collaboration-projection-schema.test.ts`, `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`.
- 구현: projection generation/head, overview/thread/claim/workload projection과 projector failure의 named constraint/index/RLS/grant를 054에 만든다. 41종 event union을 exhaustive 처리하는 순수 reducer와 aggregate next-version/failure 상태 타입을 정의하고 DB/Worker wiring은 추가하지 않는다.
- verifier: `npx tsx --test test/collaboration-projection.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-projection-schema.test.ts`를 실행해 fresh/second apply, RLS/grant, head/generation/CAS/immutability negative와 41종 exhaustive fixture를 검사한다.
- 수락 `OBS-001A1-AC1`: 054 schema/RLS/grant와 41종 reducer known-answer가 전부 PASS하고 catalog 미처리 event와 invalid head/generation write가 0이다.
- 인계: `OBS-001A2`.

#### `OBS-001A2` source mutation shared advisory-lock 경계

- 의존성: `OBS-001A1`.
- 변경 허용: `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `test/collaboration-repository-boundary.test.ts`, `test/integration/collaboration-projection-lock.test.ts`, `docs/ARCHITECTURE.md`.
- 구현: collaboration source mutation repository의 transaction entry가 tenant별 shared advisory lock을 반드시 획득하게 하고 lock 없이 mutation primitive에 진입하는 callsite를 정적 차단한다. outbox processing metadata는 source mutation이 아니므로 명시된 별도 helper 경계를 유지한다.
- verifier: `npx tsx --test test/collaboration-repository-boundary.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-projection-lock.test.ts`로 tenant별 shared/shared 동시성, exclusive 대기, rollback unlock과 lock bypass scan을 실행한다.
- 수락 `OBS-001A2-AC1`: production source mutation의 shared-lock coverage가 100%이고 same-tenant exclusive overlap과 허용 helper 밖 lock bypass가 0이다.
- 인계: `OBS-001A3`.

#### `OBS-001A3` ordered online projector

- 의존성: `OBS-001A2`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/shared/collaboration-projection.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/worker/collaboration/collaboration-projector.ts`, `src/worker/worker.ts`, `test/integration/collaboration-projector.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: aggregate별 exact next version만 claim해 active generation projection과 outbox processed mark를 원자 commit한다. N 실패는 retry/dead-letter로 기록하고 같은 aggregate의 N+1은 defer하되 다른 aggregate는 진행하며 apply 뒤 crash replay는 effective-once로 수렴한다.
- verifier: test-owned PostgreSQL/Worker에서 `npx tsx --test test/integration/collaboration-projector.test.ts`로 projector 2개, commit inversion, duplicate delivery, N fail/N+1 defer, 다른 aggregate 진행, apply 전후 crash를 실행한다.
- 수락 `OBS-001A3-AC1`: online projection의 duplicate·skip·out-of-order apply와 projection/processed partial commit이 모두 0이고 실패 aggregate만 순서대로 차단된다.
- 인계: `OBS-001A4`.

#### `OBS-001A4` rebuild snapshot·catch-up·parity

- 의존성: `OBS-001A3`.
- 변경 허용: `src/shared/collaboration-projection.ts`, `src/server/collaboration/projection.ts`, `src/worker/collaboration/collaboration-projector.ts`, `test/integration/collaboration-projection-rebuild.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: REPEATABLE READ source snapshot으로 inactive generation을 만들고 outbox를 aggregate version으로 catch-up한 뒤 source/projection row count, checksum, aggregate-version map을 비교한다. rebuild 중 read는 old active generation을 계속 제공하고 global sequence/UUID를 high-watermark로 사용하지 않는다.
- verifier: test-owned PostgreSQL/API/Worker에서 `npx tsx --test test/integration/collaboration-projection-rebuild.test.ts`로 rebuild 중 source write/read, commit inversion, restart, checksum/version drift와 backlog catch-up을 실행한다.
- 수락 `OBS-001A4-AC1`: inactive generation이 source parity에 도달하고 rebuild 중 old generation read 중단·event skip·global-order 의존이 모두 0이다.
- 인계: `OBS-001A5`.

#### `OBS-001A5` exclusive swap·rebuild command receipt

- 의존성: `OBS-001A4`.
- 변경 허용: `src/server/collaboration/projection.ts`, `scripts/collaboration/projection-rebuild.ts`, `schemas/collaboration-projection-receipt-v1.json`, `test/integration/collaboration-projection.test.ts`, `package.json`, `.github/workflows/verify.yml`, `docs/OPERATIONS.md`.
- 구현: final parity 비교와 head pointer CAS에만 tenant exclusive advisory lock을 짧게 사용하고 실패 시 old head를 유지한다. `npm run test:projection:rebuild`와 strict specialized receipt를 등록하고 generic receipt에 canonical digest로 결속하며 old generation은 24시간 read-only 보존한다.
- verifier: `npm run test:projection:rebuild`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-projection.test.ts`를 실행해 concurrent source mutation, stale head CAS, failed parity, successful swap, old cursor/read와 receipt digest를 검사한다.
- 수락 `OBS-001A5-AC1`: parity 일치 때만 단일 head swap이 발생하고 stale/failed rebuild의 head 변경이 0이며 old-generation serving과 specialized/generic receipt digest가 PASS한다.
- 인계: `OBS-001B`.

#### `OBS-001B` collaboration read API

- 의존성: `OBS-001A5`.
- 변경 허용: `src/server/collaboration/queries.ts`, `src/server/collaboration/authorization.ts`, `src/server/app.ts`, `test/collaboration-api.test.ts`, `test/integration/collaboration-read-api.test.ts`, `docs/API.md`, `docs/SECURITY.md`.
- 구현: §7.1 endpoint와 stable cursor를 구현한다. legacy endpoint와 shadow parity counter를 기록한다.
- verifier: pagination insert-between-pages, viewer redaction canary, operator full view, cross-tenant, stale/rebuilding metadata, parity.
- 수락 `OBS-001B-AC1`: duplicate/skip page 0, secret/raw path leak 0, mismatch 0, metadata coverage 100%.
- 인계: `OBS-002A`.

**`OBS-002` — metric·alert·mode control umbrella (dispatch 불가)**

#### `OBS-002A` alert·mode-policy·ledger schema

- 의존성: `OBS-001B`.
- migration: `055_collaboration_alerts_and_modes.sql`.
- 변경 허용: `db/migrations/055_collaboration_alerts_and_modes.sql`, `test/integration/collaboration-alert-mode-schema.test.ts`, `test/tenant-reference-integrity.test.ts`, `docs/DATA_MODEL.md`, `docs/SECURITY.md`, `docs/OPERATIONS.md`.
- 구현: §5.2의 alert lifecycle, immutable mode-policy revision/Owner approval과 quality-threshold digest, mode head/transition, source-downgrade advisory-lock trigger·원본 timestamp exact equality·unique issuance를 가진 reactivation eligibility/one-shot consumption, 050 routing plan identity와 immutable actual-graph snapshot을 결속한 limited-auto admission decision·attempt/event ledger, DB-now admission/deadline/cutoff constraint, immutable fixed quality-window ordinal evaluation ledger, topology-B-only hard ceiling, named index/constraint, RLS와 exact API/Worker grant를 055 한 파일에 만든다. rejected policy 재승인, 같은 source+policy eligibility 재발급, 같은 source의 동시 valid eligibility, eligibility 이중 소비, attempt/event/quality-window update/delete, duplicate activation+ordinal, scope XOR와 human membership tenant drift를 DB에서 거부하며 실행 evaluator/API는 추가하지 않는다.
- verifier: test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-alert-mode-schema.test.ts test/tenant-reference-integrity.test.ts`로 fresh/second apply, preflight, PUBLIC 0, RLS/grant, scope XOR, B-only ceiling, plan/actual-graph FK·digest, immutable/rejected policy, quality-threshold digest column/payload parity, eligibility source timestamp drift·같은 source 다른-policy concurrency·expiry/reissue, attempt admittedAt/deadline/cutoff drift, duplicate attempt/event와 duplicate quality-window ordinal, cross-tenant FK를 검사한다.
- 수락 `OBS-002A-AC1`: 055 schema/RLS/grant/constraint negative가 전부 PASS하고 policy/approval/mode/eligibility one-shot/attempt·event·quality-window ledger 우회와 partial migration이 0이다.
- 인계: `OBS-002B`.

#### `OBS-002B` metric allowlist·export completeness

- 의존성: `OBS-002A`.
- 변경 허용: `src/shared/collaboration-metrics.ts`, `src/server/collaboration/health.ts`, `test/collaboration-telemetry.test.ts`, `test/integration/collaboration-metrics.test.ts`, `docs/OPERATIONS.md`.
- 구현: versioned metric name/label allowlist와 bounded aggregation을 구현하고 company/Issue/run/handoff 등 unique ID label을 거부한다. exporter가 필수 series/label을 누락하면 completeness 결과를 unhealthy로 반환하며 alert write는 다음 카드에 맡긴다.
- verifier: `npx tsx --test test/collaboration-telemetry.test.ts`, test-owned PostgreSQL에서 `npx tsx --test test/integration/collaboration-metrics.test.ts`로 allowlist, cardinality canary, denominator 0, exporter drop/stale/partial payload를 실행한다.
- 수락 `OBS-002B-AC1`: 허용 metric만 export되고 cardinality violation과 unique-ID label이 0이며 missing/partial telemetry를 complete 또는 healthy로 판정한 사례가 0이다.
- 인계: `OBS-002C`.

#### `OBS-002C` alert evaluator·dedup·auto-resolve

- 의존성: `OBS-002B`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/worker/collaboration/collaboration-alert-evaluator.ts`, `src/worker/worker.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `test/integration/collaboration-alert-evaluator.test.ts`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`.
- 구현: SLA, repeated failure, ownerless blocked, receipt drift, amplification, outbox age, telemetry incomplete의 7종을 versioned 정책으로 평가하고 dedup/open/auto-resolve를 source mutation+audit+outbox 한 transaction에 둔다. 적용 시 attempt 6 이상 기존 `gc_retry`를 keyset 재생해 `evidence_gc_failed` dedup alert를 열고 offset pagination을 쓰지 않는다.
- verifier: test-owned PostgreSQL/Worker에서 `npx tsx --test test/integration/collaboration-alert-evaluator.test.ts`로 7종 threshold 경계, duplicate/concurrent evaluation, recovery resolve, exporter drop, GC 5/6회와 replay 100/101 cursor를 실행한다.
- 수락 `OBS-002C-AC1`: 7종 alert와 GC replay가 exact dedup/state로 수렴하고 duplicate open·누락 auto-resolve·audit/outbox partial commit이 모두 0이다.
- 인계: `OBS-002D`.

#### `OBS-002D` alert lifecycle API·authorization

- 의존성: `OBS-002C`.
- 변경 허용: `src/server/collaboration/authorization.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `src/server/app.ts`, `test/integration/collaboration-alert-api.test.ts`, `docs/API.md`, `docs/SECURITY.md`.
- 구현: §7.2 `PATCH /api/alerts/:id`의 strict acknowledge/snooze/resolve union과 operator/Owner authorization을 구현한다. resolve evidence, expectedVersion, same-key request digest를 검증하고 alert mutation, audit, outbox를 한 CAS transaction에 두며 cross-tenant 존재는 404로 숨긴다.
- verifier: test-owned API/PostgreSQL에서 `npx tsx --test test/integration/collaboration-alert-api.test.ts`로 Owner/operator/viewer, cross-tenant 404/same-tenant 403, action별 strict body, stale CAS, idempotent replay/conflict와 missing resolve evidence를 실행한다.
- 수락 `OBS-002D-AC1`: alert API role/status matrix가 exact contract와 일치하고 authorization 우회·evidence 없는 resolve·CAS/idempotency partial mutation이 모두 0이다.
- 인계: `OBS-002E`.

#### `OBS-002E` mode-policy API·mode transition·telemetry 회귀

- 의존성: `OBS-002D`.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/shared/collaboration-mode.ts`, `src/server/collaboration/authorization.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `src/server/collaboration/health.ts`, `src/server/app.ts`, `test/collaboration-mode.test.ts`, `test/integration/collaboration-mode.test.ts`, `test/integration/collaboration-telemetry.test.ts`, `scripts/collaboration/telemetry-contract.ts`, `.github/workflows/verify.yml`, `docs/API.md`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: §5.2/§7.1/§7.2의 authoritative current-mode read, policy create, Owner decision, mode transition을 구현하며 mutation 셋은 각각 별도 transaction/idempotency/audit/outbox로 두고 authorization은 이 카드가 소유한다. current-mode read는 Owner만 접근하고 pending source downgrade와 valid unconsumed eligibility ID/digest/expiry 또는 blocker를 source row에서 반환한다. scope/digest/effective/expiry/approval/expected head를 strict 검증한다. targetMode=limited_auto는 current mode=shadow에서만 허용한다. pending system-downgrade lineage 뒤 shadow→limited_auto는 one-shot eligibility ID/digest·expected head·policy/approval/evidence/deployment identity/ceiling을 다시 검증해 transition과 consumption을 원자 commit하고, lineage 없는 최초 activation과 다른 transition의 eligibility field는 거부한다. `disable|force_solo→limited_auto` direct transition은 항상 409다. `OPS-001A1` 전에는 deployment ceiling parser가 literal `shadow`만 허용하므로 `limited_auto` transition은 승인 유무와 무관하게 `LIMITED_AUTO_CEILING_REACHED` 409이고 attempt·비용 reservation·권위 mutation은 0이다. `/api/system/status`에는 configured ceiling=`shadow`, DB configured mode, effective mode=`shadow`, deployment ID/manifest/revision을 함께 노출한다. telemetry contract에는 055/alert/mode/ceiling/eligibility negative 회귀만 추가하고 limited-auto evaluator는 아직 실행하지 않는다.
- verifier: `npx tsx --test test/collaboration-mode.test.ts`, test-owned API/PostgreSQL에서 `npx tsx --test test/integration/collaboration-mode.test.ts test/integration/collaboration-telemetry.test.ts`, 이어서 `npm run test:telemetry:contract`를 실행해 Owner/비Owner, create/approve/activate 분리, rejected 재승인, stale head/digest/idempotency, 승인 없는 activation, 승인됐지만 ceiling이 shadow인 activation, current-mode read의 scope XOR/Owner/valid·expired·consumed·missing eligibility/blocker/no-store, pending downgrade에서 eligibility 누락·임의 digest·expired·consumed·head drift와 transition/consumption forced rollback, system-status configured/DB/effective/deployment-revision 조합을 검사한다.
- 수락 `OBS-002E-AC1`: policy/approval/mode/one-shot eligibility authorization·CAS·audit/outbox matrix와 telemetry 회귀가 전부 PASS하고 카드 종료 시 configured/effective mode가 모두 shadow이며 limited-auto active row·automation attempt·비용 reservation·권위 automation mutation이 모두 0이다.
- 인계: `UX-000`.

#### `UX-000` browser·접근성 test toolchain

- 의존성: `OBS-002E`.
- 변경 허용: `package.json`, `package-lock.json`, `scripts/collaboration/ui-e2e.ts`, `schemas/collaboration-ui-receipt-v1.json`, `test/collaboration.playwright.config.ts`, `test/e2e/collaboration-harness.spec.ts`, `test/fixtures/collaboration/ui-harness-scenario.json`, `.github/workflows/verify.yml`, `docs/DEVELOPMENT.md`, `docs/WEB_DESIGN_QUALITY.md`.
- 구현: `npm install --save-dev --save-exact @playwright/test @axe-core/playwright`로 package/lockfile을 pin한다. local browser는 `npx playwright install chromium`, CI는 `npx playwright install --with-deps chromium`을 사용한다. `test:ui:collaboration`을 등록하고 기존 Web의 test-owned API/login smoke, retries=0, trace/screenshot/axe receipt, 1440/768/390 viewport를 검증한다.
- verifier: `npm run test:ui:collaboration`.
- 수락 `UX-000-AC1`: harness smoke 3 viewport PASS, browser/Playwright/axe version과 digest receipt 존재, console error·horizontal overflow·axe serious/critical 0, retry 0.
- 인계: `UX-001A`.

#### `UX-001A` frontend 분리·협업 관제 shell

- 의존성: `UX-000`.
- 변경 허용: `web/src/app.tsx`, `web/src/collaboration/types.ts`, `web/src/collaboration/api.ts`, `web/src/collaboration/workspace.tsx`, `web/src/collaboration/collaboration.css`, `web/src/styles.css`, `web/src/main.tsx`, `test/web-collaboration-shell.test.ts`, `test/e2e/collaboration-harness.spec.ts`, `test/fixtures/collaboration/ui-harness-scenario.json`, `docs/ARCHITECTURE.md`.
- 구현: 최상위 `협업 관제` tab을 추가하고 collaboration API polling/freshness/error boundary를 분리한다. 기존 업무/프로젝트/조직 화면 동작을 유지한다.
- verifier: `npx tsx --test test/web-collaboration-shell.test.ts`, `npm run test:ui:collaboration`의 normal/stale/unreachable fixture.
- 수락 `UX-001A-AC1`: 기존 주요 tab 접근 유지, polling 5/30초, stale timestamp 노출, API 불가 시 host recovery runbook 표시.
- 인계: `UX-001B`.

#### `UX-001B` decision inbox·kill switch

- 의존성: `UX-001A`.
- 변경 허용: `web/src/collaboration/decision-inbox.tsx`, `web/src/collaboration/workspace.tsx`, `web/src/collaboration/api.ts`, `web/src/collaboration/types.ts`, `web/src/collaboration/collaboration.css`, `test/e2e/collaboration-decision-inbox.spec.ts`, `test/fixtures/collaboration/ui-decision-scenarios.json`, `docs/OPERATIONS.md`.
- 구현: decision required/evidence missing/review delayed/in-progress queue, impact preview, approve/reject/request evidence/cancel, mode switch를 만든다. mode panel은 authoritative current-mode endpoint가 준 pending downgrade, eligibility 유효 시간과 blocker를 표시하고 reactivation 직전 refetch한 ID/SHA/expectedVersion을 사용한다. 임의 ID/digest 입력란은 만들지 않는다. conflict는 overwrite하지 않고 최신 snapshot을 보여 준다.
- verifier: `npm run test:ui:collaboration`; queue recall/precision fixture, 401/403/409/429/500/timeout, double-click, response lost then refetch, eligibility valid/expired/consumed/null과 stale-head re-fetch.
- 수락 `UX-001B-AC1`: critical recall 100%, actionable precision >=90%, duplicate mutation 0, action 결과 audit ID 표시, valid eligibility 없이는 reactivation submit 0이다.
- 인계: `UX-002`.

#### `UX-002` Evidence Thread

- 의존성: `UX-001B`.
- 변경 허용: `web/src/collaboration/evidence-thread.tsx`, `web/src/collaboration/workspace.tsx`, `web/src/collaboration/types.ts`, `web/src/collaboration/collaboration.css`, `test/e2e/collaboration-evidence-thread.spec.ts`, `test/fixtures/collaboration/ui-evidence-scenarios.json`, `docs/ARCHITECTURE.md`.
- 구현: proposal → handoff/artifact → response → disagreement fork → incorporation → verifier → decision을 시간순 graph로 표현한다. node는 source ID/digest/observed time을 가진다.
- verifier: `npm run test:ui:collaboration`; linear, fork, missing evidence, stale evidence, legacy untrusted, redacted viewer fixture; 1440/768/390 screenshot/DOM.
- 수락 `UX-002-AC1`: 7개 상황 질문의 데이터 모두 한 화면에서 접근, hash/source link 누락 0, viewport overflow 0.
- 인계: `UX-003`.

#### `UX-003` claim matrix·workload·system health

- 의존성: `UX-002`.
- 변경 허용: `web/src/collaboration/claim-matrix.tsx`, `web/src/collaboration/workload.tsx`, `web/src/collaboration/system-health.tsx`, `web/src/collaboration/workspace.tsx`, `web/src/collaboration/collaboration.css`, `test/e2e/collaboration-overview.spec.ts`, `test/fixtures/collaboration/ui-overview-scenarios.json`, `docs/WEB_DESIGN_QUALITY.md`.
- 구현: claim×Agent stance, unresolved critical, Agent queue/oldest wait/failure, component freshness를 표시한다. self-reported uncertainty는 품질 신뢰도로 표시하지 않는다.
- verifier: `npm run test:ui:collaboration`; fixed confidence absence, status text/icon/pattern, keyboard navigation, live region, reduced motion.
- 수락 `UX-003-AC1`: `신뢰도 60/70` UI 0, 색상 단독 의미 0, critical focus reachable, freshness 모든 panel에 존재.
- 인계: `UX-004`.

#### `UX-004` browser·접근성·usability gate

- 의존성: `UX-003`.
- 변경 허용: `package.json`, `scripts/collaboration/ui-e2e.ts`, `scripts/collaboration/usability.ts`, `schemas/collaboration-usability-receipt-v1.json`, `test/fixtures/collaboration/ui-decision-scenarios.json`, `test/fixtures/collaboration/ui-evidence-scenarios.json`, `test/fixtures/collaboration/ui-overview-scenarios.json`, `test/fixtures/collaboration/usability-v1.json`, `.github/workflows/verify.yml`, `docs/DEVELOPMENT.md`, `docs/OPERATIONS.md`, `docs/WEB_DESIGN_QUALITY.md`.
- 구현: pin된 UX-000 toolchain 위에서 전체 UI matrix를 재실행하고 `eval:usability:collaboration`에 deterministic `--self-test`와 실제 `--study-config` mode를 추가한다. browser retry=0, trace/screenshot/axe receipt를 보존한다.
- verifier: `npm run test:ui:collaboration`; `npm run eval:usability:collaboration -- --self-test`.
- 수락 `UX-004-AC1`: 자동 UI matrix PASS, axe serious/critical 0, keyboard/viewport/reduced-motion PASS, usability known-answer와 30-trial receipt schema PASS. 실제 사람 수치는 구현 수락 조건이 아니다.
- 인계: 자동 G3A review 뒤 `EVAL-001A`; 별도 `UX-GATE-HUMAN`에는 reviewed config로 30 trial을 실행해 상위 계획 §10.6 기준을 판정한다. 사람이 없으면 그 gate만 exit 2이며 운영 승격은 보류한다.

#### `UX-GATE-HUMAN` 실제 Owner usability 실행

- 종류: 실행-only gate. repository 변경과 commit은 0이며 output receipt/checkpoint만 생성한다.
- 의존성: `UX-004` PASS review와 G3A PASS gate receipt. 정규 직렬 schedule에서는 G5A 뒤 실행하지만 승인된 참가자가 준비되면 EVAL/OPS 엔진 구현과 병렬 실행할 수 있다.
- 승인: work order의 `approvalReceipts`에 Owner가 승인한 study config digest, 참가자/데이터 취급, 비용, 종료일, 최대 30 human trial을 pin한다. 승인 또는 참가자가 없으면 명령을 시작하지 않고 exit 2 `insufficient_data`다.
- 변경 허용: 없음.
- 실행: 점수 제외 연습 2건 뒤 `npm run eval:usability:collaboration -- --study-config=test/fixtures/collaboration/usability-v1.json`을 사용해 10 scenario × 서로 다른 3 fixture를 seed 순서로 총 30 trial 기록한다. 참가자는 Web/control-plane UI만 사용하며 shell, Docker CLI, SQL을 제공받지 않는다. 각 trial은 answer-key 공개 전 7개 응답, queue 탐색·상황 이해·action commit timestamp, route/modal count, action audit ID를 deidentified receipt에 기록한다.
- verifier: `schemas/collaboration-usability-receipt-v1.json` strict validation, fixture/config/answer-key digest 일치, 30개 unique trial, 공개된 fixture 재사용 0, API audit ID 30건 read-only 대조.
- 수락 `UX-GATE-HUMAN-AC1`: 189/210 이상, critical fact 누락 0, 대상 탐색 median 10초 이하, 상황 이해 median 30초 이하, action 완료 median 90초 이하, trial별 route/modal 전환 3회 이하.
- 인계: PASS receipt는 `OPS-001B1` work order가 pin한다. fail/insufficient_data면 운영 pilot을 시작하지 않는다.

### Wave 4 — stress, benchmark, pilot, 강등

#### `EVAL-001A` accelerated stress

- 의존성: `G3A` PASS gate receipt.
- 변경 허용: `src/evaluation/collaboration/fault-harness.ts`, `scripts/collaboration/stress.ts`, `schemas/collaboration-stress-receipt-v1.json`, `test/collaboration-fault-harness.test.ts`, `test/fixtures/collaboration/stress-pr.json`, `package.json`, `.github/workflows/verify.yml`, `docs/DEVELOPMENT.md`, `docs/OPERATIONS.md`.
- 구현: 15분 동안 concurrent transition, retry storm, Worker/Runner kill/restart, DB interruption, lease/deadline/expiry boundary, browser session expiry를 deterministic seed schedule로 주입한다.
- verifier: `npm run test:stress:collaboration -- --config=test/fixtures/collaboration/stress-pr.json`.
- 수락 `EVAL-001A-AC1`: orphan/duplicate/permanent loss/projection drift 0, 25분 job timeout 이내, cleanup 0.
- 인계: `EVAL-001B`.

#### `EVAL-001B` nightly·promotion soak

- 의존성: `EVAL-001A`.
- 변경 허용: `src/evaluation/collaboration/fault-harness.ts`, `scripts/collaboration/soak.ts`, `schemas/collaboration-soak-receipt-v1.json`, `test/collaboration-fault-harness.test.ts`, `test/fixtures/collaboration/soak-self-test.json`, `test/fixtures/collaboration/soak-nightly.json`, `test/fixtures/collaboration/soak-promotion.json`, `.github/workflows/collaboration-nightly.yml`, `package.json`, `docs/OPERATIONS.md`.
- 구현: 2시간 nightly와 checkpoint/resume 가능한 7일 promotion config를 만든다. 같은 code/image/schema/config digest에서만 resume한다.
- verifier: 구현 수락은 `npm run test:soak:collaboration -- --config=test/fixtures/collaboration/soak-self-test.json`. 별도 P3-RUN gate가 nightly와 promotion exact config를 실행한다.
- 수락 `EVAL-001B-AC1`: self-test의 checkpoint integrity, digest mismatch resume 거부, downtime 포함, storage growth budget 판정. 실제 2시간/7일 receipt 없이는 P3-RUN PASS 금지지만 엔진 구현 카드를 막지 않는다.
- 인계: `EVAL-002A1`; scheduler는 별도로 P3-RUN을 시작할 수 있다.

#### `P3-RUN` nightly·7일 promotion soak 실제 실행

- 종류: 실행-only gate. repository 변경과 commit은 0이며 output receipt/checkpoint만 생성한다.
- 의존성: `EVAL-001B` PASS review.
- 병렬화: `EVAL-002A1`, `EVAL-002A2`와 병렬 실행할 수 있지만 `EVAL-002A3`은 이 카드의 PASS receipt를 기다린다.
- 승인: work order의 `approvalReceipts`에 Owner가 승인한 persistent host, exact image/code/schema/config digest, provider 비용, resource budget, 7일 종료 시각을 pin한다. 승인된 budget envelope가 없으면 `needs_approval`이다.
- 변경 허용: 없음.
- 실행: `npm run test:soak:collaboration -- --config=test/fixtures/collaboration/soak-nightly.json`을 정확히 1회 완료한 뒤, 동일 digest에서 `npm run test:soak:collaboration -- --config=test/fixtures/collaboration/soak-promotion.json`을 시작해 7일 elapsed time을 채운다. process restart는 checkpoint resume로만 허용하고 downtime도 elapsed/availability에 포함한다. config/code/image/schema digest가 바뀌면 기존 chain을 이어 쓰지 않고 FAIL receipt를 남긴다.
- verifier: nightly와 promotion의 generic/specialized receipt schema·digest chain, versioned fault injection count, 시작/종료 elapsed time, source/projection checksum, resource growth, cleanup을 독립 read-only evaluator로 대조한다.
- 수락 `P3-RUN-AC1`: nightly 2시간과 promotion 7일 모두 완료, orphan lease·duplicate effect·permanent loss·projection drift 0, 전후 source/projection checksum 일치, memory/DB/log 증가량이 승인된 선형 budget 이내, receipt의 skip 0.
- 인계: PASS receipt는 `EVAL-002A3` work order가 pin한다. 실패 또는 불충분 표본은 해당 soak config부터 새 승인과 새 run ID로 재시작한다.

#### `EVAL-002A1` calibration·holdout engine

- 의존성: `EVAL-001B` review; P3-RUN 완료는 불필요.
- 변경 허용: `src/evaluation/collaboration/statistics.ts`, `src/evaluation/collaboration/rubric.ts`, `scripts/collaboration/benchmark.ts`, `scripts/collaboration/holdout-evaluator.ts`, `schemas/collaboration-benchmark-receipt-v1.json`, `schemas/collaboration-benchmark-threshold-v1.json`, `test/collaboration-benchmark.test.ts`, `test/fixtures/collaboration/benchmark-engine-self-test.json`, `test/fixtures/collaboration/benchmark-engine-known-answer.jsonl`, `package.json`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: A/B/C topology와 B/C protocol factor, randomized paired trial, role/corpus/rubric/evaluator digest, quality/cost/cycle/safety, 상위 계획 §9.2의 exact pairing/order, 10,000회 bootstrap percentile CI, alpha/power/MDE 표본 계산, quadratic-weighted kappa, protected holdout label adapter를 구현한다. 모든 B/C treatment plan의 reviewer edge kind를 independent_review로 제한하고 source plan/handoff ledger를 독립 재계산하는 routingPlanEvidence를 만든다. 두 JSON Schema는 §7.3 `benchmark.metrics`, `benchmarkThresholdArtifact`, XOR와 exact 20-cell/requiredPairs/reviewerKind/evidence 계약을 그대로 구현한다. provider 0인 synthetic known-answer만 포함하며 실제 rubric/corpus/threshold를 만들지 않는다.
- verifier: `npm run eval:collaboration:calibrate -- --config=test/fixtures/collaboration/benchmark-engine-self-test.json`; SHA-counter ordering/bootstrap index/percentile index/MDE 30·200 경계, double-evaluation total 29/30/150/151 경계, numeric/null kappa와 분모 0, exact 20-cell set·requiredPairs 축소/누락/추가/중복, A reviewerKind non-null/B·C null·challenge kind, routing-plan ledger 누락·digest/parity mismatch, holdout blind=false 거부, missing-pair count known-answer, sealed synthetic label adapter negative test.
- 수락 `EVAL-002A1-AC1`: ordering·bootstrap·CI·MDE·kappa known answer가 byte-for-byte 일치하고 routing-plan evidence eligible=covered>0·coverage=1·kind/parity mismatch=challenge=0이다. missing pair/hard failure/kappa 분모 0/missing actual cost 또는 routing evidence 누락은 `insufficient_data`, leakage/digest/kind mismatch는 거부하며 threshold artifact 생성은 0이다.
- 인계: `EVAL-002A2`.

#### `EVAL-002A2` 독립 corpus·rubric·holdout curation

- 의존성: `EVAL-002A1` review.
- 변경 허용: `test/fixtures/collaboration/benchmark-calibration.json`, `test/fixtures/collaboration/benchmark-calibration-corpus.jsonl`, `test/fixtures/collaboration/rubric-spec-v1.json`, `test/fixtures/collaboration/rubric-implementation-v1.json`, `test/fixtures/collaboration/rubric-review-v1.json`, `test/fixtures/collaboration/rubric-synthesis-v1.json`, `test/fixtures/collaboration/benchmark-holdout.json`, `test/fixtures/collaboration/benchmark-holdout-manifest.json`, `docs/OPERATIONS.md`.
- 구현: 실제 calibration corpus/rubric와 label 없는 holdout manifest/config를 만든다. 모든 B/C treatment trial은 reviewer edge kind independent_review를 명시하고 challenge trial은 0이어야 한다. 상위 계획 §9.2의 NFKC/lowercase/whitespace normalization, normalized SHA 분리, code-point 5-gram Jaccard 0.80 경계를 독립 pure validator로 적용한다. 구현 Agent는 protected holdout answer key를 읽거나 만들지 않는다. 구현 checkpoint 뒤 서로 다른 principal의 `corpus_curation`, `corpus_review` approval receipt가 정확히 같은 8개 repository file digest와 protected bundle digest를 승인해야 한다. 두 principal은 구현 principal 및 서로를 `excludedPrincipalIds`에 넣는다. Owner의 별도 `protected_labels` receipt는 bundle digest, read-only mount, repository answer key 0을 승인한다.
- verifier: engine의 `--validate-only`, corpus/holdout case ID 교집합 0, normalized-input SHA 교집합 0, Jaccard exact rational `3/4` 허용·`4/5`와 `1/1` 거부, 단문자·Unicode whitespace known-answer, repository·log·prompt·screenshot 안 answer/label key scan 0.
- 수락 `EVAL-002A2-AC1`: case/hash/near-duplicate leakage가 모두 0이고 Curator·Reviewer·구현자가 모두 다른 principal이며, 세 approval receipt의 8개 repository file digest와 protected label digest가 일치하고 모두 유효함.
- 인계: P3-RUN PASS와 provider 비용 Owner 승인 뒤 `EVAL-002A3`.

#### `EVAL-002A3` calibration 실행·threshold 동결

- 의존성: `EVAL-002A2` PASS approval, P3-RUN의 2시간/7일 receipt PASS, Owner provider 비용 승인.
- 변경 허용: 없음. output receipt/checkpoint만 생성한다.
- 실행: `npm run eval:collaboration:calibrate -- --config=test/fixtures/collaboration/benchmark-calibration.json` 정확히 1회 실행한다. engine/corpus/rubric digest가 approval과 다르면 시작하지 않는다. 명령은 `thresholdSha256=null`인 calibration measurement receipt를 먼저 atomic finalize한다. 그 immutable receipt의 canonical digest가 확정된 뒤에만 별도 `benchmark-threshold-v1.json`을 만들고 `sourceCalibrationMeasurementReceiptSha256`에 그 digest를 넣어 atomic finalize한다. calibration receipt를 다시 쓰거나 threshold digest를 calibration receipt에 역참조하지 않는다.
- 수락 `EVAL-002A3-AC1`: actual cost와 routing-plan evidence coverage 100%, kind mismatch/challenge 0, 충분 표본 또는 exit 2다. 성공 시 measurement receipt digest→threshold artifact digest의 단방향 chain과 reviewerKind가 결속된 strict 20-cell threshold artifact를 freeze한다. 두 파일의 생성 순서·digest를 checkpoint가 증명하고 hash cycle/후속 수정은 0이다. exit 2면 threshold artifact를 생성하지 않고 재실행 조건을 명시해 승격 보류한다.
- 인계: PASS일 때만 `EVAL-002B`.

#### `EVAL-002B` blind holdout

- 의존성: `EVAL-002A3` threshold freeze.
- 변경 허용: 없음. output receipt/checkpoint만 생성한다. engine, test, config, manifest 변경이 필요하면 threshold를 폐기하고 `EVAL-002A1` 또는 `EVAL-002A2`부터 재시작한다.
- 실행: calibration data와 분리된 blind holdout을 정확히 1회 판정한다. repository config에는 case ID/input/evaluator-key digest만 있고 label은 `R2STUDIO_HOLDOUT_LABELS_PATH` protected read-only evaluator volume에서만 읽는다. Producer와 evaluator credential을 분리한다.
- verifier: `npm run eval:collaboration:holdout -- --config=test/fixtures/collaboration/benchmark-holdout.json`.
- 수락 `EVAL-002B-AC1`: holdout leakage 0, work-type×topology×protocol의 frozen-threshold `gateResult` 전부 재현, actual cost와 routing-plan evidence coverage 100% 아니면 보류, reviewerKind=independent_review와 kind/parity mismatch=challenge=0을 재계산한다. PASS인 B/C contract-v1 tuple만 byte sort한 exact `routingAllowlist`와 canonical digest를 생성하고 서로 다른 work type을 최소 2개 포함한다. hard verifier/provenance/approval 위반 또는 allowlist/digest/kind drift가 있으면 FAIL이다.
- 인계: PASS receipt를 `G4` gate review에 전달하고, `G4` PASS 뒤 `OPS-000`.

#### `OPS-000` frozen pilot report engine

- 의존성: `G4` PASS gate receipt.
- 변경 허용: `scripts/collaboration/pilot-report.ts`, `schemas/collaboration-pilot-receipt-v1.json`, `test/collaboration-pilot-report.test.ts`, `package.json`, `docs/OPERATIONS.md`.
- 구현: read-only DB principal로 shadow decision과 automation admission/attempt/event ledger에서 cohort/cutoff/KPI/attribution을 계산하는 한 report engine을 만든다. automation에서는 DB-now admittedAt·policy-derived deadline/cutoff와 admission-time actual-graph snapshot ledger도 독립 재계산한다. 두 명령은 `--check-readiness`에서 row를 변경하지 않고 표본·기간·cutoff·digest drift만 판정하고, `--final`에서 readiness PASS인 동일 cohort snapshot에 대해서만 최종 receipt를 만든다. declined/expired/cancelled/system failure/no-response를 분모에서 제거하지 않고 denominator 0, unknown attribution, missing actual cost 또는 graph evidence는 exit 2다. `cutoff_classified` 없는 attempt를 성공으로 추정하지 않고 두 npm report 명령을 함께 등록한다.
- verifier: shadow와 automation known-answer dataset을 사용해 P5 27/28일·49/50 parent·29/30 handoff/incorporation/review·9/10 critical·traceability/stale 5%·6 class 2/3 경계, frozen threshold가 0.80/0.10/0.10인 fixture의 recall 0.79/0.80·lift 0.09/0.10·FPR 0.10/0.11 경계, 그리고 값이 다른 두 번째 frozen threshold fixture를 검사한다. P6는 99/100 sample·55/56일·cutoff 미경과·cap 이후 admission·admittedAt/deadline/cutoff ±1ms·actual-graph snapshot 누락/변조/후속 root revision·ledger sort/digest·lift/CI·cost 1.5/2.0·cycle 2.0 경계를 검사한다. denominator 0, incomplete attribution/cost, pre-activation 또는 mixed-policy shadow row, query drift, closed-only biased query canary, readiness와 final 사이 cohort digest drift도 포함한다.
- 수락 `OPS-000-AC1`: known-answer 일치, fail-open 0, engine source/query/verifier digest freeze receipt 생성, `--check-readiness` DB write 0.
- 인계: `OPS-001A1`.

**`OPS-001A` shadow policy·dormant limited-auto executor umbrella**

`OPS-001A`는 `OPS-001A1`~`OPS-001A3`의 review receipt가 모두 있어야 완료다. dispatcher는 세 카드를 합치거나 동시에 dispatch할 수 없고, 후속 카드는 앞 카드가 freeze한 schema·reason code·public 함수 signature를 무단 변경할 수 없다.

#### `OPS-001A1` strict policy schema·pure evaluator

- 의존성: `OPS-000` review.
- 변경 허용: `src/shared/collaboration-mode.ts`, `src/worker/review-completion-policy.ts`, `ops/collaboration/degradation-outcome-threshold-v1.json`, `schemas/collaboration-degradation-outcome-threshold-v1.json`, `test/collaboration-mode.test.ts`, `test/collaboration-shadow-policy.test.ts`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: §5.2의 policy scalar와 hard ceiling을 strict parse하고 DB/network를 사용하지 않는 pure evaluator를 만든다. 입력은 mode head, policy revision, approval, repository가 immutable routing plan과 actual graph에서 유도한 canonical `selectedRoutingCell={workType,topology,protocol}`, routing plan identity/participant-edge parity digest, Contract/provenance/verifier/conflict, telemetry, parent/concurrency/sample/duration/cost snapshot이며 출력은 `outcome`, 고정 reason code, `authoritativeMutation`, 요구 mode transition, needs_approval bundle이다. selectedRoutingCell의 세 field와 canonical digest가 exact policy tuple member가 아니거나 plan/actual graph가 다르면 `limited_auto_routing_cell_denied`다. limited-auto에서 topology C 또는 reviewer edge kind가 independent_review가 아닌 plan도 같은 code로 거부한다. shadow와 limited-auto는 같은 함수와 canonical input digest를 사용한다. config의 값이 hard ceiling을 넘으면 startup/configuration error이며 낮은 값을 server가 상향 보정하지 않는다. code/query와 독립된 strict `degradation-outcome-threshold-v1.json`을 §7.3 literal 값으로 finalize하고 digest를 review receipt에 남긴다. `R2STUDIO_COLLABORATION_AUTO_CLOSE_MODE` parser를 exact `shadow|limited_auto`와 default `shadow`로 확장하고, deployment ceiling과 DB head 중 더 제한적인 값을 고르는 `resolveEffectiveCollaborationMode` 순수 함수를 export한다. ceiling은 DB mode를 확대할 수 없으며 mismatch/unknown input은 fail-open하지 않는다. shadow/automation policy JSON은 아직 만들지 않고 query가 freeze되는 OPS-001A3에서 생성한다.
- verifier: `npm test`; 모든 §5.2 reason code 단일 fixture, caller tuple 무시/거부, workType 동일·topology/protocol/plan 불일치, B 2/1 및 C 3/2 participant-edge parity와 C limited-auto 거부, tuple digest drift, 두 조건 동시 실패의 고정 우선순위, boundary-1/boundary/boundary+1, unknown/extra/null key, shadow/limited 동일 입력 digest, ceiling×DB-mode 전체 행렬, unset/unknown deployment ceiling과 mismatch fail-safe를 검사한다.
- 수락 `OPS-001A1-AC1`: 모든 reason code와 boundary expected 결과가 일치하고 schema fail-open·evaluator DB/network call이 0이며 deployment ceiling이 DB mode를 확장하는 경우도 0이다. static live-outcome threshold artifact/schema가 exact literal로 freeze되고 policy config placeholder는 0이다.
- 인계: `OPS-001A2`.

#### `OPS-001A2` admission·attempt ledger transaction

- 의존성: `OPS-001A1` review.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/shared/collaboration-mode.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `test/integration/collaboration-automation-policy.test.ts`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: §5.2 순서대로 mode head/policy, handoff revision의 routing plan과 actual correlation graph를 lock하고 server-derived selected routing tuple/digest와 participant-edge parity를 exact 검증한다. role-order participant와 ordinal-order edge row의 canonical actual-graph payload/digest를 admission decision에 immutable snapshot하고 evaluated-input digest에 포함한다. admitted일 때만 같은 plan/tuple/actual-graph digest의 attempt root, DB-now admittedAt와 policy-derived deadline/cutoff, 비용 reservation, 권위 mutation, audit, outbox를 원자 commit한다. attempt event append는 attempt lock과 sequence unique를 사용하고 root plan/tuple digest를 복제·대조한다. 동일 idempotency key+digest는 같은 decision/attempt를 반환하고 다른 digest는 409다. forced failure 지점은 decision 뒤, attempt 뒤, reservation 뒤, source mutation 뒤, outbox 뒤 다섯 곳이다. 이 카드는 Worker scheduler와 mode activation을 연결하지 않는다.
- verifier: `npm run test:integration:collaboration`; 동시 admission 4개로 concurrency 3 상한, parent 중복, sample 100/101, total cost exact/+1, caller-supplied tuple/graph/timestamp, workType-only match·topology/protocol/plan/digest mismatch, B participant/edge/role/independence drift, C limited-auto, actual-graph canonical order/digest와 admission 뒤 root revision 변경 불변성, admittedAt DB-now·deadlineSeconds policy drift·deadline/cutoff ±1ms, decision→attempt→event plan/tuple/graph drift, 같은/different idempotency, event sequence race, 다섯 forced rollback, RLS/tenant/FK/update-delete negative.
- 수락 `OPS-001A2-AC1`: ceiling 초과 admission 0, partial attempt/reservation/source/outbox 0, duplicate attempt/event 0, admittedAt/deadline/cutoff drift와 actual-graph evidence mismatch 0, approval/provenance FK coverage 100%.
- 인계: `OPS-001A3`.

#### `OPS-001A3` dormant executor·shadow parity·query freeze

- 의존성: `OPS-001A2` review.
- 변경 허용: `src/worker/review-completion-policy.ts`, `src/worker/worker.ts`, `src/server/index.ts`, `src/server/collaboration/health.ts`, `src/server/collaboration/service.ts`, `src/server/app.ts`, `.env.example`, `docker-compose.yml`, `ops/collaboration/shadow-policy-v1.json`, `ops/collaboration/automation-policy-v1.json`, `ops/collaboration/shadow-cohort.sql`, `ops/collaboration/automation-cohort.sql`, `ops/collaboration/deployment-actions-v1.json`, `schemas/collaboration-deployment-actions-v1.json`, `schemas/collaboration-deployment-activation-receipt-v1.json`, `test/collaboration-mode.test.ts`, `test/collaboration-shadow-policy.test.ts`, `test/collaboration-deployment-activation-receipt.test.ts`, `test/integration/collaboration-mode.test.ts`, `test/integration/collaboration-automation-policy.test.ts`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: Worker 실제 review completion 경로에 pure evaluator를 한 번 연결한다. shadow는 admission decision만 기록하고 권위 mutation·attempt·비용 reservation을 만들지 않는다. limited-auto branch는 active approved policy가 있고 API·Worker가 같은 configured ceiling/deployment revision을 보고할 때만 `OPS-001A2` transaction을 호출하도록 구현하지만 이 카드가 deployment ceiling 변경이나 policy 생성·승인·활성화를 수행하지 않는다. API와 Worker는 부팅 시 ceiling을 strict parse하고 status/reporting에 configured ceiling, DB configured mode, effective mode, deployment revision을 결속한다. 값 불일치·reporter stale이면 release-ready=false이며 DB disable|force_solo는 그대로 유지하고 나머지만 effective shadow로 낮춘다. deployment action registry는 shell text가 아니라 운영자가 구현한 exact apply/rollback action ID, 실행 adapter, 허용 service 집합만 strict 등록하고 §7.3 deployment-activation receipt schema/validator를 제공한다. cohort SQL은 OPS-000 input 계약만 반환하고 attempt 실패·취소·no-decision을 제거하지 않는다. 구현과 query digest가 확정된 뒤 같은 카드 안에서 shadow/automation policy JSON을 실제 digest로 생성하고 OPS-001A1 threshold artifact digest를 넣는다. placeholder, 미래 receipt digest, 미확정 hash는 금지한다.
- verifier: `npm test`; `npm run test:integration:collaboration`; shadow/limited parity, no-policy 409, restart/idempotency, all-negative reason, shadow attempt/reservation/source mutation 0, cohort SQL known-answer에 더해 API/Worker same-ceiling·same-revision 정상 경로와 ceiling/revision mismatch·stale reporter·unset default의 fail-safe, deployment registry unknown ID/raw command/additional key와 activation receipt success/partial/rollback known-answer를 검사한다.
- 수락 `OPS-001A3-AC1`: shadow authoritative mutation과 dormant limited-auto bypass가 0이고 API/Worker ceiling·deployment revision 불일치가 release-ready PASS 또는 effective limited-auto를 만드는 경우도 0이며 config/query/evaluator source digest가 review receipt에 고정된다.
- 인계: 독립 review 뒤 `OPS-003A`. Owner policy 승인은 아직 수행하지 않는다.

#### `OPS-003A` degradation runtime engine

- 의존성: `OPS-001A3` review; policy file approval은 아직 없어도 된다.
- 변경 허용: `src/shared/collaboration-events.ts`, `src/shared/collaboration-mode.ts`, `src/worker/collaboration/collaboration-alert-evaluator.ts`, `src/worker/collaboration/collaboration-degradation-scheduler.ts`, `src/worker/worker.ts`, `src/server/collaboration/repository.ts`, `src/server/collaboration/outbox.ts`, `src/server/collaboration/service.ts`, `scripts/collaboration/degradation-policy.ts`, `schemas/collaboration-degradation-receipt-v1.json`, `schemas/collaboration-reactivation-eligibility-v1.json`, `test/fixtures/collaboration/degradation-policy-v1.json`, `test/collaboration-degradation-policy.test.ts`, `test/integration/collaboration-degradation-policy.test.ts`, `package.json`, `.github/workflows/verify.yml`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- 구현: policy/approval/provenance digest 또는 actual-cost overrun safety 위반은 즉시 disable, sample/duration/total-cost ceiling과 telemetry incomplete는 shadow로 강등한다. OPS-001A1에서 freeze한 exact 7일 fixed-window/두 0.05 criterion threshold artifact를 current policy config와 검증한다. scheduler는 active limited-auto transition 시각을 anchor로 한 모든 닫힌 7일 window를 ordinal 순서대로 한 번씩 ledger에 기록한다. 각 window의 frozen query membership은 `observation_cutoff_at`으로 정하고, 각각 30개 이상인 인접한 두 sufficient window에서 같은 criterion이 두 번 연속 미달이면 shadow로 강등한다. lift·CI·비용·cycle은 live window rate로 합성하지 않고 release 전 P6 receipt, 재활성화 전 새 blind holdout에서 별도 판정한다. known-answer test 완료 뒤 threshold artifact digest와 current code/config/query를 pin한 선행 `degradation-engine-receipt.json`을 만들며 policy approval은 이 digest만 참조한다. scheduler는 current shadow mode head를 lock하고 DB now 기준 7일 cooldown, source downgrade 뒤 완료된 fix verifier, 그 뒤 시작한 새 blind holdout, holdout 뒤 생성한 새 policy revision, policy 뒤 완료한 independent review, review 뒤 내린 새 Owner approval과 조건부 deployment-preparation PASS를 순서와 exact digest로 검증한다. 이어 §5.2 strict immutable reactivation eligibility row와 audit/outbox, alert next action만 한 transaction에 만들며 mode를 승격하지 않는다. policy가 eligibility 발급 시각에 이미 만료됐거나 즉시 만료되면 eligibility를 만들지 않는다. 실제 disable|force_solo→shadow 준비 transition과 마지막 shadow→limited_auto activation은 Owner principal API만 수행하고 non-shadow→limited_auto는 항상 거부한다. 강등 mode mutation/audit/outbox는 repository transaction이며 system actor를 `collaboration_degradation_scheduler_v1`로 고정하고 원 attempt/admission decision, policy/approval/threshold digest와 §7.3 quality-window receipt를 기록한다. 과거 approval 재사용은 거부한다.
- verifier: `npm run test:collaboration:degradation-policy -- --config=test/fixtures/collaboration/degradation-policy-v1.json`; Worker scheduler integration, restart recovery, disable/shadow CAS race, quality 7일-1ms/정확히 7일 boundary·ordinal 순차 처리·1/2 window·29/30 attempt·비연속 window·중간 정상/insufficient window·두 criterion 교차 실패·threshold/query/policy digest drift·cherry-pick 시도, cooldown 7일-1ms/정확히 7일, stale head/source degradation, failed deployment-preparation, policy expiry=eligibleAt/1ms 뒤, eligibility duplicate/expiry, disable/force_solo direct limited-auto 거부, scheduler의 limited_auto transition 0, expired/old approval reactivation negative.
- 수락 `OPS-003A-AC1`: transition/hysteresis known-answer PASS, fail-open 0, fixed-window ordinal 누락·중복·cherry-pick 0, 모든 mode transition audit/outbox 기록, restart duplicate 0, old approval reactivation 0이며 current code/config/query/threshold의 immutable `degradation-engine-receipt.json`이 실제 drill/Owner approval보다 먼저 존재한다.
- 인계: `G5A`.

**`OPS-001B` internal shadow pilot umbrella**

`OPS-001B`는 `OPS-001B1`~`OPS-001B4`의 execution receipt가 모두 있어야 완료다. 네 카드는 repository를 변경하지 않는다.

#### `OPS-001B1` shadow policy draft 등록

- 의존성: `G5A` PASS와 `UX-GATE-HUMAN` PASS.
- 변경 허용: 없음.
- 실행: work order가 G4/G5A/usability receipt와 reviewed `shadow-policy-v1.json` digest를 pin한 경우에만 Owner credential로 policy-create API를 한 번 호출한다. config의 query/quality-threshold digest는 OPS-001A3 frozen query와 OPS-001A1 artifact, G5A engine receipt가 pin한 값과 각각 같아야 한다. intended mode는 shadow이며 같은 evaluator scalar를 기록하되 `authoritativeMutation=false`라 어떤 limited-auto 권한도 부여하지 않는다. 생성 응답, policy ID/revision/digest, audit/outbox ID를 execution receipt에 고정한다.
- 수락 `OPS-001B1-AC1`: immutable draft digest가 reviewed file과 일치하고 approval/mode transition/automation attempt는 0. 선행 gate receipt나 Owner credential이 없으면 API를 호출하지 않고 needs_approval.
- 인계: `OPS-001B2`.

#### `OPS-001B2` shadow policy Owner 승인·activation

- 의존성: `OPS-001B1` PASS와 별도 Owner 승인 의사.
- 변경 허용: 없음.
- 실행: policy-decision API의 `decision=approved` 호출과 mode-transition API의 `targetMode=shadow` 호출을 서로 다른 idempotency key/transaction으로 정확히 한 번씩 수행한다. approval body는 holdout/usability/degradation-engine/independent-review digest를 pin하고 shadow-pilot digest는 생략한다. activation body는 exact policy ID/digest와 응답의 approval ID/digest, `evidenceDigest=approval.evidence_bundle_sha256`를 다시 보낸다.
- 수락 `OPS-001B2-AC1`: approval audit/outbox가 activation보다 먼저 commit, mode head가 exact policy/approval을 참조, limited-auto/attempt row 0. 어느 호출이 실패해도 다음 호출을 실행하지 않는다.
- 인계: `OPS-001B3`.

#### `OPS-001B3` shadow 표본·기간 readiness

- 의존성: `OPS-001B2` PASS.
- 변경 허용: 없음.
- 실행: 4주 window 동안 frozen config/query로 shadow를 운용한 뒤 `npm run report:collaboration:shadow -- --config=ops/collaboration/shadow-policy-v1.json --check-readiness`를 실행한다. 최소 50 parent Issue, cutoff를 지난 eligible handoff 30건, six exception class 각 3회, telemetry coverage를 검사한다.
- 수락 `OPS-001B3-AC1`: readiness PASS와 cohort/config/query/code, exact activated policy revision/digest, approval digest, activation transition ID/to-version/time 고정. pre-activation 또는 mixed-activation/policy row는 표본에서 빼지 않고 FAIL한다. 기간·표본 미달은 exit 2 `insufficient_data`이며 다음 카드를 dispatch하지 않는다.
- 인계: `OPS-001B4`.

#### `OPS-001B4` shadow 최종 report

- 의존성: `OPS-001B3` PASS와 동일 cohort snapshot digest.
- 변경 허용: 없음.
- 실행: `npm run report:collaboration:shadow -- --config=ops/collaboration/shadow-policy-v1.json --final`을 정확히 한 번 실행한다.
- 수락 `OPS-001B4-AC1`: 상위 계획 P5 수치 전부 PASS, 분모 0/unknown attribution/missing actual cost 0, source/config/query/cohort와 policy/approval/activation digest drift 0. drift면 OPS-001B3부터 다시 판정한다.
- 인계: `G5`.

**`OPS-002A` limited-auto policy·approval·activation umbrella**

`OPS-002A`는 `OPS-002A1`~`OPS-002A4`를 순서대로 실행한다. policy create, independent review, Owner approval, activation을 합친 work order는 invalid다.

#### `OPS-002A1` limited-auto policy draft 등록

- 의존성: `G5` PASS. work order는 G4/G5/G5A와 P5 shadow receipt, reviewed automation policy/config/query/live-quality-threshold digest, Owner가 제안한 exact `(workType,topology=B,protocol=contract_v1)` routing tuple allowlist·그 distinct work-type projection·sample cap·기간·비용·kill-switch 값을 pin한다. G4에서 PASS한 C tuple과 challenge plan은 shadow/offline 증거로만 남고 이 policy 입력에 넣지 않는다.
- 변경 허용: 없음.
- 실행: Owner credential로 policy-create API를 한 번 호출해 intended mode limited_auto의 immutable draft만 만든다. G6 승격용 v1 pilot은 `sampleCap=100`, `maxDurationDays=56`, `maxConcurrentAttempts<=3`, `maxAttemptsPerParentIssue=1`을 사용한다. Owner가 sample/duration을 더 낮춘 policy는 안전한 축소 pilot에는 쓸 수 있지만 `OPS-002B1`을 dispatch할 수 없고, G6를 원하면 새 revision·review·approval·activation baseline으로 다시 시작한다.
- 수락 `OPS-002A1-AC1`: `allowedRoutingCells`가 G4 `routingAllowlist` 중 topology B인 tuple의 non-empty 부분집합이고 topology C가 0이며 `allowedWorkTypes`가 그 exact distinct projection이다. allowedKinds와 모든 source/actual reviewer edge kind는 independent_review이고 challenge는 0이다. draft는 maxAgents=2/maxHandoffs=1 등 hard ceiling 이내이고 G6 승격용이면 서로 다른 work type 최소 2개·sample/duration 정확히 100/56이다. query와 quality-threshold를 포함한 모든 pinned receipt/config digest가 일치하고 approval/mode transition/admission attempt는 0이어야 한다. 입력이 ceiling을 넘거나 tuple/projection/kind가 다르면 400/409 receipt를 남기고 중단한다.
- 인계: `OPS-002A2`.

#### `OPS-002A2` independent policy review gate

- 종류: 실행-only 독립 review. repository와 control-plane mutation은 0이다.
- 의존성: `OPS-002A1` PASS.
- 변경 허용: 없음.
- 실행: draft 생성 principal·Owner와 다른 Reviewer가 read-only API/receipt로 policy payload/digest, G4 holdout의 exact tuple `routingAllowlist`와 digest, policy `allowedRoutingCells`가 topology-B-only 부분집합인지, `allowedWorkTypes` distinct projection, maxAgents=2/maxHandoffs=1 hard ceiling, cost budget, kill switch, expiry, code/config/query/G5 digest를 대조한다.
- 수락 `OPS-002A2-AC1`: mismatch 0인 signed review receipt와 exact policy ID/revision/digest 존재. Reviewer가 독립하지 않거나 read model이 stale이면 needs_approval/blocked로 중단한다.
- 인계: `OPS-002A3`.

#### `OPS-002A3` Owner approval

- 의존성: `OPS-002A2` PASS와 명시적 Owner 승인.
- 변경 허용: 없음.
- 실행: Owner credential로 policy-decision API를 한 번 호출한다. body에 holdout, P5 shadow pilot, usability, 현재 code/config의 선행 degradation-engine, `OPS-002A2` review receipt digest와 expected policy digest를 모두 보낸다.
- 수락 `OPS-002A3-AC1`: immutable approved row가 exact draft와 다섯 evidence digest를 참조하고 canonical approval digest가 응답/audit/outbox에서 일치한다. mode는 아직 shadow이며 automation attempt 0. 승인 누락/거절/digest drift면 activation을 dispatch하지 않는다.
- 인계: `OPS-002A4`.

#### `OPS-002A4` limited-auto activation

- 의존성: `OPS-002A3` PASS와 아직 유효한 policy effective/expiry window.
- 변경 허용: 없음.
- 실행: 이 execution-only work order는 `maxExternalActions=4`이고, 아직 유효한 별도 `deployment_ceiling` approval receipt가 `{ fromCeiling=shadow, toCeiling=limited_auto, deploymentId, deploymentManifestSha256, deploymentRevision, applyAction, rollbackAction, affectedServices=[api,worker], expectedStatusSha256 }`를 exact pin해야 한다. receipt가 없거나 digest/유효 기간/action이 다르면 외부 action·machine receipt 없이 `needs_approval`로 끝낸다. 승인된 registry apply action으로 API·Worker ceiling을 함께 올리고 재시작한 뒤 `/api/system/status`와 Worker health snapshot에서 두 process의 ceiling/deployment ID/manifest/revision 일치, release-ready, DB mode=shadow, effective mode=shadow, attempt=0을 확인한다. 그 뒤에만 Owner credential로 `POST /api/collaboration-modes/transitions`에 exact policy revision/digest, approval ID/digest, `evidenceDigest=approval.evidence_bundle_sha256`, `targetMode=limited_auto`, expected mode-head version을 한 번 보내고 activation 직전 sample/active/reserved-cost가 모두 0인 cohort baseline snapshot을 고정한다. 배포 일부 실패나 status 불일치는 승인된 rollback action을 실행하거나 DB shadow를 유지한 채 중단하며 mode transition을 보내지 않는다. action을 시작한 run은 성공·실패 모두 generic receipt와 `phase=initial_activation`인 §7.3 `deployment-activation-receipt.json`을 남긴다.
- 수락 `OPS-002A4-AC1`: deployment approval/apply/status digest와 API·Worker ceiling/revision이 일치하고, API/mode head/transition/audit/outbox가 같은 policy/approval/version을 가리키며 baseline 이후 admission만 cohort에 포함되고 bypass는 0이다. generic/specialized receipt digest도 일치해야 하며 응답 유실 때 같은 idempotency key로만 조회/재호출한다.
- 인계: `OPS-002B1`.

**`OPS-002B` limited automation pilot umbrella**

#### `OPS-002B1` 표본·기간·cutoff readiness

- 의존성: sample/duration이 정확히 100/56인 `OPS-002A4` PASS 뒤 activation부터 최소 56일 경과. 더 낮은 축소 policy면 `insufficient_data`로 끝내고 `OPS-002A1`의 새 revision부터 다시 시작한다.
- 변경 허용: 없음.
- 실행: `npm run report:collaboration:automation -- --config=ops/collaboration/automation-policy-v1.json --check-readiness`를 실행한다. 서로 다른 attempt root 정확히 100개가 policy sample cap 안에서 DB-now admit됐고 각 attempt의 policy-derived deadline/cutoff, 하나의 `cutoff_classified` event와 admission-time actual-graph snapshot이 있으며 모든 cutoff가 지났는지 검사한다.
- 수락 `OPS-002B1-AC1`: 하나의 policy revision에서 100/100 attempt의 policy/approval/provenance/config/query/cost/actual-graph attribution coverage 100%, admittedAt/deadline/cutoff drift 0, outcome unknown·attemptsAboveSampleCap·admissionsAfterDurationCap 0이다. 99건, 55일, cutoff 하나 미경과 또는 graph evidence 누락은 exit 2이고 cap 초과 admission, timestamp/digest drift는 FAIL이며 final report를 dispatch하지 않는다.
- 인계: `OPS-002B2`.

#### `OPS-002B2` limited-auto 최종 report

- 의존성: `OPS-002B1` PASS와 동일 cohort snapshot digest.
- 변경 허용: 없음.
- 실행: `npm run report:collaboration:automation -- --config=ops/collaboration/automation-policy-v1.json --final`을 정확히 한 번 실행해 `sustained|reopened|overridden|failed|expired|cancelled|no_decision`을 모두 분류하고 100개 admission-time graph snapshot ledger를 재계산한다.
- 수락 `OPS-002B2-AC1`: 상위 계획 P6 수치와 allowlist별 lift/CI·비용·cycle guardrail이 전부 PASS하고 actual cost/provenance/approval/telemetry/actual-graph coverage 100%, graph parity mismatch와 closed-only 분모 사용·sample/duration cap 이후 admission 0이다. timestamp/ledger/readiness-final cohort digest drift면 OPS-002B1부터 다시 판정한다.
- 인계: `G6`.

#### `OPS-003B` degradation·reactivation 운영 drill

- 의존성: `G6` PASS.
- 변경 허용: 없음. frozen degradation engine/config만 사용한다.
- 실행: work order는 명시적 staging drill 승인과 `maxExternalActions=4`를 pin한다. safety, ceiling, telemetry, quality 네 조건의 실제 `disable|shadow` 강등을 staging cohort에서 각각 수행한다. source downgrade가 commit된 뒤 fix verifier를 완료하고, 그 뒤에 EVAL-002A2와 같은 독립 Curator/Reviewer/protected-label 승인을 받은 새 holdout config·bundle digest를 work order에 pin해 `npm run eval:collaboration:holdout -- --config=<work-order의 literal new-holdout-config>`를 정확히 한 번 실행한다. 새 holdout은 source policy holdout과 digest가 달라야 한다. 새 holdout PASS가 finalize된 뒤에만 새 policy revision을 생성하고, 그 뒤 독립 review, 그 뒤 새 Owner approval을 순서대로 commit한다. source mode가 disable 또는 force_solo이면 Owner principal이 새 policy/approval을 참조해 `<source>→shadow` 준비 transition을 먼저 수행하고 source downgrade 이후 half-open query에서 authority mutation·attempt 0을 확인한다. non-shadow→limited_auto direct 요청은 보내지 않으며 negative fixture에서 409를 확인한다. deployment ceiling이 shadow라면 source downgrade 뒤 발급된 새 `deployment_ceiling` approval으로 registry apply/status 절차만 실행하고 `phase=reactivation_preparation`, source degradation ID/digest와 exact zero-baseline window, top-level PASS, modeTransition.attempted=false인 specialized receipt를 만든다. 그 다음 최소 7일이 지난 시점에 scheduler가 DB transaction time으로 source downgrade/cooldown/준비 transition/ordered fresh evidence/정책/approval/deployment 상태를 모두 대조해 24시간 one-shot reactivation eligibility row를 만든 뒤 멈춘다. policy expiry가 그 발급 시각보다 뒤가 아니면 row를 만들지 않는다. 마지막 `shadow→limited_auto` transition은 Owner principal이 exact eligibility ID/digest와 `evidenceDigest=eligibility.eligibility_sha256`를 보내 원자 소비하며 OPS-002A3 또는 과거 deployment approval을 재사용하지 않는다.
- verifier: `npm run test:collaboration:degradation-policy -- --config=test/fixtures/collaboration/degradation-policy-v1.json` receipt와 staging admission decision/mode transition/audit/outbox/alert를 대조한다. future eligibleAt, 7일-1ms, source/fix/holdout/policy/review/approval timestamp 복사값 ±1ms, holdout/preparation start>finish, fix-before-downgrade, holdout-before-fix, old holdout digest, policy-before-holdout-finish, review-before-policy, approval-before-review, deployment-approval-before-downgrade, 같은 source의 같은/different-policy 동시 issuance, expired reissue, eligibility 뒤 deployment/status drift, same-key replay와 different-key reuse를 모두 negative fixture로 실행한다.
- 수락 `OPS-003B-AC1`: 네 강등과 재활성화 모두 expected mode, fail-open 0, old approval reuse 0, digest drift 0. 네 강등 actor는 scheduler system, 재활성화 actor는 Owner principal이고 scheduler의 승격 transition은 0이어야 한다. source disable/force_solo이면 별도 Owner `<source>→shadow` transition/audit/outbox 세 ID가 모두 case receipt에 있고, source shadow이면 셋 모두 null이어야 한다. non-shadow→limited_auto direct transition은 0이다. 재활성화 직전 ceiling이 shadow였다면 새 deployment Owner approval과 top-level PASS인 reactivation-preparation receipt digest가 eligibility와 case receipt에 존재하고 실제 배포/status와 일치해야 하며, 이미 limited_auto ceiling이었다면 둘 다 null이어야 한다. eligibility는 final transition에서 정확히 한 번 소비된다. 성공 요청과 같은 idempotency key·byte-identical body의 재호출은 최초 성공 status/body를 반환하고 consumption/transition은 여전히 한 건이다. 같은 key+다른 body는 409 `IDEMPOTENCY_CONFLICT`, 다른 key로 이미 소비된 eligibility를 쓰면 409 `REACTIVATION_ELIGIBILITY_CONSUMED`이며 mutation은 0이다.
- 인계: 최종 독립 review와 사람 운영 승인.

## 9. 단계 gate와 병렬화

dispatcher의 정규 실행 순서는 다음 한 줄로 고정한다.

```text
BASE-000 → TEST-001A → SYS-001A → SYS-001B1 → SYS-001B2 → SYS-001B3 → SYS-001C → SYS-001D → TEST-001B → TEST-001C → TEST-001D → G0 → OBS-000A → OBS-000B1 → OBS-000B2 → OBS-000B3 → OBS-000C1 → OBS-000C2 → OBS-000C3 → OBS-000C4 → OBS-000C5 → COL-001A → STORAGE-001A1 → STORAGE-001A2 → STORAGE-001A3 → STORAGE-001A4 → STORAGE-001A5 → STORAGE-001B1 → STORAGE-001B2 → STORAGE-001B3 → STORAGE-001B4 → STORAGE-001C → COL-002A → COL-003 → G1 → COL-005A → COL-005B → COL-004A1 → COL-004A2 → COL-004A3 → COL-002B → COL-006A → COL-006B → COL-006C → COL-006D → COL-006E → COL-001B → COL-001C → COL-005C → COL-004B → COL-004C → COL-007A → COL-007B → COL-007C → COL-007D → G2 → OBS-001A1 → OBS-001A2 → OBS-001A3 → OBS-001A4 → OBS-001A5 → OBS-001B → OBS-002A → OBS-002B → OBS-002C → OBS-002D → OBS-002E → UX-000 → UX-001A → UX-001B → UX-002 → UX-003 → UX-004 → G3A → EVAL-001A → EVAL-001B → EVAL-002A1 → EVAL-002A2 → P3-RUN → EVAL-002A3 → EVAL-002B → G4 → OPS-000 → OPS-001A1 → OPS-001A2 → OPS-001A3 → OPS-003A → G5A → UX-GATE-HUMAN → OPS-001B1 → OPS-001B2 → OPS-001B3 → OPS-001B4 → G5 → OPS-002A1 → OPS-002A2 → OPS-002A3 → OPS-002A4 → OPS-002B1 → OPS-002B2 → G6 → OPS-003B → G7
```

§8 표의 9개 bold umbrella alias와 `OPS-001A`, `OPS-001B`, `OPS-002A`, `OPS-002B`는 상위 계획과의 추적성을 위한 label일 뿐 dispatcher가 실행할 카드가 아니다. dispatcher는 위 canonical sequence의 leaf 카드만 dispatch하고 각 카드의 checkpoint와 pinned receipt가 없으면 다음 leaf로 진행하지 않는다.

`G0|G1|G2|G3A|G4|G5A|G5|G6|G7` token은 구현 카드가 아니라 반드시 별도 principal이 수행하는 gate review다. 해당 token의 PASS gate receipt가 생기기 전에는 오른쪽 카드를 dispatch하지 않는다. 한 카드의 구현 checkpoint와 pinned independent review receipt가 모두 없으면 다음 카드를 dispatch하지 않는다. 유일한 예외는 아래 표의 **fixture/문서 조사**이고, 조사 Agent는 production file을 수정하거나 commit하지 않는다.

카드 commit은 review 단위이지 배포 단위가 아니다. 047은 기존 전달을 `legacy_untrusted`로 멈추고 049는 schema/quarantine만 추가하며, 050 적용 뒤 `COL-002B`가 trusted 생성 경로를 연다. 이 중간 commit을 운영 환경에 단독 배포하지 않고 Wave gate의 migration+binary 조합만 배포 후보로 삼는다. 배포/rollback 세부는 §11.2를 따른다.

작업 구현 자체는 다음 범위에서만 병렬화할 수 있다.

| 병렬 가능 | 병렬 금지 이유 |
|---|---|
| `SYS-001A` 문서와 `SYS-001B1` test fixture 조사 | 같은 production file 동시 수정 금지 |
| `OBS-000C1` health pure policy test와 `COL-001A` fixture 설계 | migration 적용 순서는 고정 |
| `COL-005A` JSON Schema와 state-machine test matrix 설계 | storage/lifecycle 구현은 순차 |
| UI fixture 작성과 projection API 문서 작성 | UI production code는 API freeze 후 |
| P3-RUN soak와 `EVAL-002A1/A2` engine·curation | calibration 실행은 둘 다 PASS 후 |

승격 gate:

| Gate | 필수 완료 카드 | 필수 machine receipt |
|---|---|---|
| G0 | `BASE-000`, `TEST-001A`, `SYS-001A`, `SYS-001B1`, `SYS-001B2`, `SYS-001B3`, `SYS-001C`, `SYS-001D`, `TEST-001B`, `TEST-001C`, `TEST-001D` | common, disposable integration, quickstart, collaboration shadow E2E |
| G1 | `OBS-000A`, `OBS-000B1`, `OBS-000B2`, `OBS-000B3`, `OBS-000C1`, `OBS-000C2`, `OBS-000C3`, `OBS-000C4`, `OBS-000C5`, `COL-001A`, `STORAGE-001A1`, `STORAGE-001A2`, `STORAGE-001A3`, `STORAGE-001A4`, `STORAGE-001A5`, `STORAGE-001B1`, `STORAGE-001B2`, `STORAGE-001B3`, `STORAGE-001B4`, `STORAGE-001C`, `COL-002A`, `COL-003` | outbox/telemetry, immutable revision FK, evidence quota/retention, provenance quarantine |
| G2 | `COL-005A`, `COL-005B`, `COL-004A1`, `COL-004A2`, `COL-004A3`, `COL-002B`, `COL-006A`, `COL-006B`, `COL-006C`, `COL-006D`, `COL-006E`, `COL-001B`, `COL-001C`, `COL-005C`, `COL-004B`, `COL-004C`, `COL-007A`, `COL-007B`, `COL-007C`, `COL-007D` | contract/state/routing, delivery crash/effective-once, response/synthesis integration+E2E |
| G3A | `OBS-001A1`, `OBS-001A2`, `OBS-001A3`, `OBS-001A4`, `OBS-001A5`, `OBS-001B`, `OBS-002A`, `OBS-002B`, `OBS-002C`, `OBS-002D`, `OBS-002E`, `UX-000`, `UX-001A`, `UX-001B`, `UX-002`, `UX-003`, `UX-004` | projection rebuild, UI, accessibility, usability self-test |
| UX-GATE-HUMAN | `UX-004` 뒤 독립 사용자 실험 | 30-trial usability receipt |
| P3-RUN | `EVAL-001B` 뒤 scheduler run | 2시간 nightly와 7일 promotion soak |
| G4 | `EVAL-001A`, `EVAL-001B`, `P3-RUN`, `EVAL-002A1`, `EVAL-002A2`, `EVAL-002A3`, `EVAL-002B` | stress, soak, curator approval, calibration, blind holdout |
| G5A | `OPS-000`, `OPS-001A1`, `OPS-001A2`, `OPS-001A3`, `OPS-003A` | frozen report schema, pure admission evaluator, atomic attempt ledger, shadow parity, degradation self-test |
| G5 | `UX-GATE-HUMAN`, `OPS-001B1`, `OPS-001B2`, `OPS-001B3`, `OPS-001B4` | 30-trial usability, shadow policy registration/Owner approval/mode activation audit, 50 parent Issue + 4주 readiness와 final receipt |
| G6 | `OPS-002A1`, `OPS-002A2`, `OPS-002A3`, `OPS-002A4`, `OPS-002B1`, `OPS-002B2` | limited-auto policy draft, independent review, Owner approval, activation baseline, 한 policy revision의 cutoff-classified attempt 정확히 100개 + activation 후 최소 56일 readiness와 final receipt |
| G7 | `OPS-003B` | 실제 degradation/reactivation receipt, one-shot eligibility 소비, 조건부 새 deployment approval·preparation receipt, 전체 digest 재검증 |

각 gate에서 별도 Reviewer가 다음을 확인한다.

- 카드별 허용 파일 위반 0.
- 모든 migration/route/state edge의 tenant, RLS, RBAC, CAS negative test.
- integration/E2E `skip 0`.
- checkpoint digest와 현재 git/lockfile/schema/image digest 일치.
- 문서가 현재 구현과 계획을 구분.
- 미해결 P0/P1 결함 0.

## 10. 필수 test matrix

| 영역 | 반드시 포함할 실패 주입 |
|---|---|
| scope | 같은 Agent, 다른 Project sentinel/message/manifest |
| delivery | 13 receipts, reserve lease expiry, selected-only update |
| crash | reserve commit 전/후, runtime dispatch 전/후, response/effect commit 전/후 |
| provenance | forged human actor, wrong run Agent, wrong contract digest, legacy active row |
| evidence | traversal, symlink, over quota, media/hash mismatch, source delete/change |
| state | 모든 illegal edge, missing evidence, stale version, duplicate idempotency, skip state |
| routing | unsupported role, producer=reviewer, cycle, fan-out, depth, budget, expired deadline |
| meeting | no conflict, substantive conflict, critical unresolved, verifier conflict |
| projection | two projectors, commit inversion, N fail/N+1, apply-crash, rebuild catch-up |
| API | 400, 401, 403, 404, 409, 429, 500, timeout, response loss |
| UI | queue label, stale/partial data, keyboard, live region, reduced motion, 1440/768/390 |
| operations | Worker/Runner down, DB interruption, retry storm, session expiry, exporter drop |
| evaluation | denominator 0, missing actual cost, unknown attribution, holdout leakage |

## 11. 실패와 rollback 규칙

### 11.1 즉시 중단

다음은 같은 반복에서 우회하지 않는다.

- migration이 기존 row를 손실하거나 provenance를 추정해야 통과함.
- API/Worker runtime role에 owner/BYPASSRLS/superuser 권한이 필요함.
- test가 live DB, live `.env`, 사용자 runtime workspace를 사용함.
- Runner/Worker에 host Docker socket·OAuth·evidence write 권한이 계획과 다르게 확장됨.
- evidence 없는 완료나 Owner 승인 우회를 허용해야 happy path가 통과함.
- dependency major upgrade가 필요하지만 카드에 승인되지 않음.
- 기존 사용자 변경과 허용 파일이 겹침.

### 11.2 rollback

- migration은 down migration을 만들지 않는다. 배포 전 disposable DB에서 forward migration을 검증한다.
- production 적용 후 rollback은 이전 app image가 additive schema를 무시할 수 있을 때만 app rollback으로 수행한다.
- 051 lifecycle authoritative write 이후에는 이전 API/Worker image로 rollback하지 않는다. mode를 `shadow|disable`로 강등하고 immutable rows를 보존한 채 forward-fix한다.
- 047 장애는 delivery를 pause하고 reservation TTL만 회수한다. 기존 recipient-wide bulk delivery로 돌아가지 않는다.
- evidence 장애는 publisher/retention을 중지하고 blob과 metadata를 보존한다.
- column/table drop, enum 축소, legacy endpoint 제거는 이 플레이북 범위 밖 후속 release다.
- mode는 DB `disable` 또는 `shadow`로 강등하며 row를 삭제하지 않는다.
- evidence object는 tombstone 뒤 retention job이 처리하며 수동 `rm`을 금지한다.

### 11.3 blocked checkpoint 예시

```text
상태: blocked
조건: COL-004A1 migration preflight가 legacy handoff 2건의 recipient mismatch를 발견
관찰: handoff IDs와 constraint 이름, read-only query 결과 첨부
수행하지 않은 것: row 수정, 삭제, recipient 추정, constraint 완화
해제 조건: Owner가 각 row의 취소 또는 검증 가능한 재발행을 결정
다음 action: 동일 revision에서 migration을 다시 실행
```

## 12. 최종 운영 가능 판정

코드가 빌드되고 UI가 보이는 것만으로 운영 가능 판정을 내리지 않는다. 다음을 전부 만족해야 한다.

1. G0~G7 receipt가 현재 code/prompt/Skill/model/schema/lockfile/image/runtime/verifier digest와 일치한다.
2. 잘못된 Project 전달, 영구 유실, duplicate downstream effect, stale artifact PASS, 승인 우회가 0이다.
3. 모든 active trusted collaboration은 source→contract→artifact→response→incorporation→verification→decision을 추적할 수 있다.
4. 사용자는 터미널·SQL 없이 30초 안에 상황을 이해하고 90초 안에 CAS 기반 action을 끝낼 수 있다.
5. blind holdout에서 승인된 작업 유형만 collaboration routing allowlist에 있다.
6. shadow와 limited automation cohort가 최소 표본·기간·비용·안전 기준을 통과했다.
7. 결함 시 mode가 fail-safe로 강등되고 재활성화에는 cooldown, 재검증, Owner 승인이 필요하다.
8. 독립 Reviewer와 사람이 최종 승인했다.

첫 실행 대상은 `BASE-000`이다. 구현 Agent에게 전체 계획과 `BASE-000` 프롬프트만 전달하고, 그 Agent가 다음 카드를 선행 구현하지 못하게 한다.
