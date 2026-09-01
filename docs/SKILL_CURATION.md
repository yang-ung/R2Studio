# 외부 Skill 큐레이션 운영 규약

## 목표

R2Studio는 공개 저장소의 prompt나 `SKILL.md`를 실행 권한으로 직접 가져오지 않는다. 외부 자료는 역할별 실행 지침으로 재구성하고, 각 지침을 **출처·고정 revision·라이선스·목표·수락 기준·검증 계획**과 함께 `skills`에 저장한다. Skill은 Agent 정책이나 Issue 실행 계약보다 높은 권한을 가질 수 없다.

## 현재 적용 카탈로그

| 출처 | 고정 revision | 적용 Skill | 적용 역할 |
| --- | --- | --- | --- |
| `Donchitos/Claude-Code-Game-Studios` (MIT) | `984023ddac0d5e27624f2baacde6105e45de375f` | 핵심 루프, 밸런스, 플레이테스트, 프로토타입, 아트 방향, 성능 예산 | Game Designer, Gameplay Developer, Technical Artist, QA |
| `addyosmani/agent-skills` (MIT) | `d2c37ef6225dd8726cdd369a8030307f48592d26` | 명세 기반 분해, 점진 구현, 브라우저 증거, 결함 복구 | 대표, Builder, Gameplay Developer, QA, Reviewer |
| `mattpocock/skills` (MIT) | `6654f6b60cd9d5be8b54c6fafe44346dabeb3b76` | 독립 검토 게이트 | Reviewer, QA, 대표 |
| `photonstorm/phaser` (MIT) | `02d8931b626d9764c133cbb3fbf99966c03c757c` | 프로젝트별 엔진 결정 규칙 | Game Designer, Gameplay Developer, Technical Artist, 대표 |

원본 문장을 대량 복사하지 않는다. R2Studio의 실행 계약, 증거 gate, Markdown 보고서 형식에 맞춘 파생 지침만 보관한다.

## 활성화와 역할 배정

1. migration `040_curated_skill_catalog.sql`은 승인된 큐레이션 Skill을 기본 회사에 설치한다.
2. 기존 Agent는 현재 역할명에 맞는 Skill을 자동 배정한다.
3. Agency Agents 템플릿으로 새 직원을 고용하거나 새 prompt profile을 활성화하면 역할 템플릿과 역할명을 기준으로 승인된 기본 Skill을 다시 동기화한다.
4. `POST /api/agents/:id/sync-curated-skills`는 기존 직원의 기본 Skill을 명시적으로 재동기화한다.
5. 작업 시작 시 Worker는 해당 직원에게 배정되고 승인된 Skill만 prompt에 넣는다. 각 Skill의 목표·수락 기준·검증 방법과 고정 revision이 함께 표시된다.

`required` assignment는 prompt 우선순위만 나타내며, 파일·네트워크·배포 권한을 넓히지 않는다. 실제 실행 권한은 Agent 정책과 Issue의 `executionContract.allowedTools` 교집합으로만 정한다.

## 게임 엔진 프로필

게임 엔진은 회사 전역 기본값이 아니라 `projects.game_engine_profile`로 관리한다.

| 프로필 | 사용 조건 | 최소 검증 |
| --- | --- | --- |
| `auto` | 대표와 Game Designer가 기술 계획에서 결정 | `docs/game-technical-plan.md`에 선택·대안·QA 방법 기록 |
| `vanilla_canvas` | 작은 2D 퍼즐·카드·미니게임 | browser 입력·렌더링·재시작 QA |
| `phaser_2d` | 장면·입력·물리·모바일 브라우저가 필요한 2D 웹게임 | npm build와 실제 browser gameplay QA |
| `godot_2d` | 데스크톱·모바일 내보내기가 필요한 2D/경량 3D | headless export·대상 플랫폼 실행 QA |
| `unity_3d` | 별도 에셋·빌드·성능 파이프라인을 갖춘 본격 3D | 재현 가능한 batch build·플레이 QA·성능 예산 |

엔진 프로필은 Worker prompt에 프로젝트 기술 전제로 들어간다. `auto`는 구현자가 임의로 결정하는 값이 아니며, Game Designer 또는 대표가 기술 계획으로 먼저 결정해야 한다.

## 웹 디자인 품질 Skill

`041_web_design_quality_loop.sql`은 UI Designer, UX 역할, UI Finish-Gate Reviewer에 다음 Skill을 역할별로 자동 배정한다.

- `web-design-system`: 8px 계열 여백, grid, 정보 구조, 반응형 계약
- `web-visual-composition`: 첫 읽기, 행·열 정렬, 타이포그래피, 상태 위계
- `web-accessibility-foundations`: 1440/768/390 viewport, overflow, focus, 상태 label 증거
- `web-design-finish-gate`: 구현자와 분리된 score/HOLD/PASS 검토

세부 산출물과 자동 HOLD 기준은 [WEB_DESIGN_QUALITY.md](WEB_DESIGN_QUALITY.md)에 있다.

## 새 외부 Skill 반입 기준

다음 조건을 모두 만족해야 `import` Skill로 승인한다.

1. 원 저장소 URL, commit SHA, 라이선스가 확인된다.
2. 외부 지침에서 도구 실행·네트워크·credential·배포·설치 명령을 분리하고 제거한다.
3. 목표와 수락 기준이 R2Studio Issue verifier 또는 사람 승인으로 판정 가능하다.
4. 최소 한 명의 적용 역할과 필요한 산출물이 명확하다.
5. 샘플 Issue에서 Builder/Reviewer 또는 browser evidence로 효과를 검증한다.

커뮤니티 star, Reddit, Threads 언급은 후보 탐색 신호일 뿐 승인 근거나 실행 권한이 아니다.
