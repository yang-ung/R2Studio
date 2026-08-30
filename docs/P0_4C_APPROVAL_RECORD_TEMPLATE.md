# P0-4c Live Candidate Writer 승인 기록 템플릿

상태: `draft`

이 문서는 실제 provider credential 또는 source apply 권한을 저장하지 않는다. 운영자는 secret 원문 대신 secret manager reference, TTL, 회전·즉시 revoke 절차만 기록한다. 모든 항목이 채워지고 책임자가 승인하기 전에는 runner가 writer/codex capability를 광고해서는 안 된다.

## 승인 범위

| 항목 | 승인 값 | 책임자 | 확인일 |
|---|---|---|---|
| provider·모델·비용 계정 | 미정 | 미정 | 미정 |
| provider HTTPS origin allowlist | 미정 | 미정 | 미정 |
| writer OCI image immutable digest | 미정 | 미정 | 미정 |
| image SBOM·서명 또는 검토 근거 | 미정 | 미정 | 미정 |
| credential secret reference | 미정 | 미정 | 미정 |
| credential TTL·회전·즉시 revoke runbook | 미정 | 미정 | 미정 |
| candidate scope include/exclude | 미정 | 미정 | 미정 |
| 변경 파일·총 byte·Runtime·비용 상한 | 미정 | 미정 | 미정 |
| source apply 별도 승인자 | 미정 | 미정 | 미정 |

## 고정 불변조건

- writer job에는 candidate volume의 현재 execution exact subpath만 쓰기 가능하게 mount한다.
- source/stage/host workspace, Docker socket, DB/API/bootstrap/runner token은 writer job에 전달하지 않는다.
- writer job은 non-root, read-only root filesystem, capability drop, resource·timeout 제한과 provider-only egress를 사용한다.
- candidate seal 실패·timeout·scope/symlink/entry/byte 위반은 receipt와 `in_review` 승격을 만들지 않는다.
- source apply, Git push, 외부 메시지, 결제, 권한 변경은 이 승인 범위 밖이며 별도 human approval이 필요하다.

## 활성화 전 verifier 기록

| 수락 기준 | 명령 또는 독립 verifier | 결과 | 증거 위치 |
|---|---|---|---|
| manifest 누락 시 capability 비광고 | runner config/parser·authenticated health regression | 미실행 | 미정 |
| writer mount/credential/network inspect | disposable Docker inspect E2E | 미실행 | 미정 |
| timeout·abort 뒤 job cleanup | writer timeout/cancel E2E | 미실행 | 미정 |
| secret redaction | response·DB·log scanner regression | 미실행 | 미정 |
| seal fault-injection fail-closed | candidate writer regression | 미실행 | 미정 |
| Builder→Reviewer receipt binding | isolated PostgreSQL/API integration | 미실행 | 미정 |
| source pointer/Git ref 불변 | read-only candidate diff E2E | 미실행 | 미정 |

## 승인

이 기록의 모든 `미정` 값이 실제 검토된 값으로 대체되고 위 verifier가 모두 PASS한 뒤에만 상태를 `approved`로 바꾼다. 승인자는 source apply나 production rollout을 승인하는 것이 아니라, non-production live candidate writer를 구현·검증할 권한만 부여한다.

| 승인자 | 승인 시각 | 범위 | 서명/변경 기록 |
|---|---|---|---|
| 미정 | 미정 | 미정 | 미정 |
