# P0-4c Live Candidate Writer 승인 게이트

상태: `needs_approval`

이 문서는 실제 AI/Codex가 후보 workspace를 변경하는 provider를 연결하기 전에 필요한 사람 승인, 구현 범위, 수락 기준을 고정한다. 현재 기본 Worker와 runner는 이 기능을 제공하지 않으며 `candidate_required` Issue는 provider 부재로 fail-closed한다.

승인 값과 verifier 결과는 [승인 기록 템플릿](P0_4C_APPROVAL_RECORD_TEMPLATE.md)을 복사해 별도 운영 기록으로 작성한다. secret 원문이나 credential 값은 이 저장소에 기록하지 않는다.

## 승인 전제

운영자는 다음 결정을 기록해야 한다.

1. provider: 사용할 Codex/AI provider, 모델, credential 발급 주체와 비용 계정
2. egress: provider의 정확한 HTTPS origin과 DNS/egress enforcement 방식
3. credential: secret manager 또는 read-only secret mount, TTL·회전·즉시 revoke 절차
4. writer image: non-root execution image의 immutable digest, SBOM/서명 또는 검토 근거
5. scope: writer가 수정할 candidate volume의 allowlist와 금지 경로, 최대 bytes·파일 수·runtime·비용
6. delivery: source apply는 범위 밖이며, 후보 diff 검토와 Reviewer PASS 뒤에도 별도 사람 승인을 요구한다

결정 하나라도 없으면 live writer capability를 광고하거나 provider credential을 runner/Worker에 주입하지 않는다.

## 구현 계약

- Worker는 Runtime 결과·checkpoint·API 입력에서 candidate execution ID, writer command, raw path, credential을 받지 않는다.
- trusted runner만 current stage를 새 candidate workspace에 복사하고, provider는 그 candidate workspace 하나만 쓰기 가능하게 받는다.
- writer process는 non-root, Docker socket·DB/API/bootstrap/runner token 없는 별도 execution job이어야 한다.
- runner supervisor만 provider credential을 read-only로 전달하며, worker와 verifier job에는 전달하지 않는다.
- provider egress는 승인된 origin만 허용하고 기본은 deny다. source/stage volume과 host workspace는 writer에 mount하지 않는다.
- writer 종료 뒤 `CandidateWorkspaceManager`가 scope, 민감 경로, symlink, size, manifest/content digest를 seal한다. seal 실패와 timeout은 receipt를 만들지 않는다.
- source apply, Git push, 외부 메시지, 결제, 권한 변경은 writer capability에 포함하지 않는다.

## 수락 기준과 verifier

| 수락 기준 | 실제 verifier |
|---|---|
| 승인 manifest·provider image digest·egress origin·secret reference가 모두 없으면 runner health가 `codex`/writer capability를 광고하지 않는다 | runner config parser unit 및 authenticated health regression |
| writer job이 candidate volume exact subpath 외 source/stage/host mount, Docker socket, DB/API/bootstrap/runner token을 받지 않는다 | Docker create payload·inspect E2E |
| writer job이 non-root, read-only root, capability drop, resource/timeout 제한, provider-only egress를 강제한다 | Docker inspect 및 timeout cleanup E2E |
| credential은 process log, Runner HTTP response, DB, checkpoint, artifact에 나타나지 않는다 | redaction fixture·container inspect·log scanner regression |
| provider 실패·timeout·scope/symlink/byte 위반은 candidate manifest, receipt, Issue `in_review`를 만들지 않는다 | candidate writer fault-injection·Worker/PostgreSQL integration |
| sealed receipt는 현재 Builder Issue/run/contract/workspace/scope와 exact match할 때만 검증으로 소비되고 source apply는 발생하지 않는다 | existing receipt binding integration + source volume fingerprint assertion |
| 사람이 source apply를 승인하지 않으면 candidate diff/review bundle만 제공되고 source pointer·Git ref는 변하지 않는다 | read-only diff E2E 및 source/stage/current pointer digest assertion |

## 실행 순서

1. 운영자가 위 승인 전제를 결정하고 immutable provider image·secret reference·egress 정책을 제공한다.
2. non-root writer executor와 closed configuration parser를 구현한다. approval manifest 부재는 startup failure가 아니라 capability 부재여야 한다.
3. fixture provider로 모든 negative/inspect/cleanup verifier를 통과시킨다.
4. 격리된 non-production credential로 one Issue를 candidate-only로 실행하고, seal·verification·Reviewer evidence만 확인한다.
5. 독립 Reviewer와 사람이 source apply 또는 production rollout을 별도로 승인한다.

현재 단계에서는 1번 운영자 결정이 없으므로 live provider activation을 수행하지 않는다.

## 구현된 연결 경계

- Runner는 strict `candidate_writer`와 `candidate_receipt` operation을 분리한다. writer 요청은 Issue/run/계약 binding, logical workspace, scope, 업무 지시문만 받고 raw path·command·environment·credential을 거부한다.
- `FixedCandidateWriterExecutor`는 runner가 현재 trusted stage와 freshness를 다시 확인한 뒤 private publishing workspace를 만들고, runner 내부에서 주입한 provider에만 그 물리 경로를 전달한다. provider 실패, scope 위반, seal 실패에는 receipt가 없다.
- 기본 Compose runner는 `candidate_receipt`만 제공하고 `candidate_writer`는 제공하지 않는다. approved manifest만 읽어서는 capability가 열리지 않는다. non-root image, provider-only egress, secret mount/rotation/revoke가 실제로 검증된 provider를 주입한 뒤에만 writer를 연결한다.
- Worker 기본 조립은 `RunnerCandidateReceiptProvider`를 사용한다. `candidate_required` checkout은 writer capability를 live preflight하고, 부재면 Runtime·lease·비용 예약 전에 `candidate_writer_unavailable`으로 중단한다.

`src/runner/live-writer-config.ts`는 `R2STUDIO_LIVE_WRITER_APPROVAL_MANIFEST_FILE`의 approved JSON manifest를 closed schema로 읽는다. 경로 미설정은 capability 비광고이며, 상대 경로·JSON 오류·draft 상태·비HTTPS origin·mutable image digest·자동 source apply 권한은 fail-closed다. 현재 executor가 없으므로 유효 manifest를 읽어도 runner는 writer/codex capability를 광고하지 않는다.
