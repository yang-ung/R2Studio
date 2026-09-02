# 프로젝트 개발 현황

기준일: 2026-09-02

소스 기준: `39bd6c0` (`feat: add Prime continuity capabilities (#1)`)

제품 단계: `0.1.0` 내부 운영 프로토타입 — 프로덕션 승격 불가

이 문서는 현재 checkout의 코드·migration·자동 검증 결과를 운영 판단용으로 요약한다. 구현 완료와 현재 환경에서 재검증 완료는 구분한다. 세부 계약은 [아키텍처](ARCHITECTURE.md), [운영 가이드](OPERATIONS.md), [보안 모델](SECURITY.md), 후속 범위는 [로드맵](ROADMAP.md)을 따른다.

## 현재 제공 경로

| 영역 | 구현 상태 | 현재 범위 |
|---|---|---|
| Issue 실행 | 구현 | 수락 기준·실행 계약 revision·checkout lease·비용 사전 차단·checkpoint·CAS 상태 전이를 사용한다. Builder PASS는 `in_review`까지만 전이하며, 인증된 owner/reviewer의 별도 결정이 있어야 `done`이 된다. |
| 검증과 provenance | 구현 | trusted runner가 stage 또는 sealed candidate의 고정 target에서 registry batch를 실행한다. Builder/Reviewer는 generation/candidate pin과 local verifier image ID가 일치해야 한다. |
| 후보 변경 경계 | 부분 구현 | candidate workspace seal, strict receipt, writer/receipt operation과 승인 manifest parser가 있다. 기본 Worker에는 live provider credential·writer executor를 연결하지 않으며 `candidate_required`는 fail-closed한다. |
| 데이터·권한 | 부분 구현 | API/Worker/migrator/bootstrap DB role 분리, tenant RLS, tenant reference 무결성, ACL/default-ACL/SECURITY DEFINER/migration checksum drift fail-closed, bootstrap binding lifecycle을 구현했다. |
| 직원 운영 | 구현 | prompt profile revision, project-scoped Wiki, 역할별 Skill, heartbeat 정책, 협업 handoff와 대표 회의/분해 흐름을 제공한다. |
| Prime continuity | 부분 구현 | verifier PASS 근거에 결속한 learning proposal, Issue 기반 inbox receipt, Goal/run 읽기 모델을 제공한다. proposal의 활성화·rollback은 owner 승인만 가능하며, 메시지는 실행 권한·계약·완료 근거를 바꾸지 못한다. |
| 프로젝트 납품 | 부분 구현 | 대표가 검증된 Issue를 집계해 Project/Goal을 완료 처리한다. `web_game`은 gameplay QA, `web_app`과 `web_game`은 독립 web UI QA gate를 추가로 요구한다. |
| 운영 UI | 구현 | Issue 중심 보드·상세 탭·활동·댓글·Wiki·Skill·프로젝트 gate를 React 대시보드에서 제공한다. 2026-09-02에 shadcn 스타일의 공통 UI로 통합했다. |

## 최근 반영 사항

2026-09-01~02의 HEAD 이력에 반영된 핵심 변화는 다음과 같다.

- 대표 heartbeat가 협업 요청을 회의·handoff·후속 Issue로 구조화하고, 검증과 납품 gate가 충족된 Project/Goal만 내부 집계 완료로 올린다.
- 게임 프로젝트는 브라우저 입력·screenshot·console 관찰이 필요한 gameplay QA gate를, 웹 제품은 구현자와 다른 reviewer의 세 viewport UI evidence가 필요한 web UI QA gate를 사용한다.
- 게임 개발과 웹 UI 품질을 위한 provenance 포함 Skill 카탈로그와 역할별 기본 배정을 추가했다.
- candidate writer 요청과 receipt 요청을 분리하고 sealed workspace에서만 receipt를 만들도록 경계를 강화했다. 이 경계는 실제 provider 실행 권한이 아니다.
- 대시보드의 Issue 상세·활동·보드 화면을 정리하고 최근 UI 스타일을 통합했다.
- Prime continual harness와 A2A의 안전한 일부를 추가했다. 학습 제안은 PASS evidence와 owner 승인에 결속하고, inbox receipt와 Goal timeline은 상태 전이 권한과 분리한다. persistent REPL·자율 source apply는 범위 밖이다.

## 검증 기준선

2026-09-02 현재 checkout에서 실행한 결과다.

| 명령 | 결과 | 해석 |
|---|---|---|
| `npm run typecheck` | PASS | server와 web TypeScript 정적 검증 통과 |
| `npm test` | PASS — 200 pass, 44 skipped | 단위·정적 회귀는 통과했다. skip 44건은 PostgreSQL/API 의존 통합 테스트이므로 통합 통과 근거가 아니다. |
| `npm run build` | PASS | Vite production build 통과 |
| `docker compose config --quiet` | PASS | Compose 계약 파싱 통과 |
| `npm run test:integration` | BLOCKED — 0/40 pass | localhost PostgreSQL의 관리자 인증이 테스트 기본 DSN과 달라 모든 테스트가 시작 단계에서 `password authentication failed for user \"postgres\"`로 실패했다. 기능 실패로 판정하지 않았으며, 통합 검증 미완료 상태다. |

## 현재 환경 관찰

실행 중인 기본 Compose 스택은 healthy 상태의 PostgreSQL/API/Worker와 runner 서비스를 보이지만, 이미지 revision이 `4af9d65` 또는 `f9d91d5`로 현재 HEAD `a1db778`과 일치하지 않는다. 따라서 이 스택의 health는 최신 checkout의 release-ready 근거가 아니다.

작업 트리에는 `output/`, `runtime/projects/dicefolk-roguelite/`, `runtime/projects/neon-tetris-roguelite/`의 untracked 산출물이 있다. 이 현황 정리는 해당 산출물을 변경하거나 검증 대상으로 포함하지 않는다.

## 미충족 조건과 다음 행동

1. **재현 가능한 통합 기준선 복구**: 테스트 전용 PostgreSQL 관리자 DSN을 안전하게 제공하거나, 테스트용 Compose stack을 새로 기동한다. 이어서 `npm run test:integration`이 skip 없이 통과해야 한다.
2. **HEAD 기반 컨테이너 검증**: 현재 checkout revision으로 API/Worker/Web/runner image를 build·기동하고 `/api/ready`와 Worker readiness를 확인한다. 기존 스택 교체는 실행 중 데이터·서비스에 영향을 주므로 운영자 승인 후 수행한다.
3. **실제 runner E2E**: `npm run test:e2e:runner`, `npm run test:e2e:compose-ready`를 HEAD 기반 격리 stack에서 통과시켜 Docker sandbox와 readiness 경로를 재확인한다.
4. **UI 납품 gate 실증**: 1440px·768px·390px screenshot, overflow·keyboard focus·console evidence를 수집하고 구현자와 다른 reviewer가 web UI QA를 판정한다.
5. **P0-4c 승인 전까지 live writer 금지**: provider, egress, secret reference, immutable non-root image, timeout/revoke/cleanup evidence가 승인·검증되기 전에는 candidate writer capability, provider credential, source apply를 열지 않는다. 상세는 [P0-4c 승인 게이트](P0_4C_APPROVAL_GATE.md)를 따른다.

## 배포 판단

현재 상태는 내부 개발·검증 계속 단계다. 정적/단위 품질 gate는 통과했으나, 최신 HEAD의 PostgreSQL/API 통합 및 실제 Compose E2E 증거가 없고 P0-4c live writer와 프로덕션 격리/증거 보존 경계도 완성되지 않았다. 따라서 `in_review`이며 배포·live provider activation·source apply는 `needs_approval`로 유지한다.
