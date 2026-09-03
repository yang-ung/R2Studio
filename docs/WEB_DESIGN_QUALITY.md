# 웹 디자인 품질 운영 규약

## 목표

R2Studio의 웹 화면은 장식용 대시보드가 아니라 운영자가 **현재 상태를 읽고 다음 행동을 결정**하는 도구다. UI 완성은 CSS가 빌드되는 상태가 아니라, 역할이 분리된 디자인·구현·검토와 실제 화면 증거가 존재하는 상태다.

## 역할

| 역할 | 책임 | 기본 Skill |
| --- | --- | --- |
| UI Designer | 디자인 계약, 토큰, 화면 계층, 컴포넌트 규격 | `web-design-system`, `web-visual-composition`, `web-accessibility-foundations` |
| Frontend Developer | 계약에 맞는 최소 구현과 상태 연결 | `web-design-system`, `web-visual-composition`을 명시 배정할 수 있음 |
| UI Finish-Gate Reviewer | 구현자와 분리된 화면 evidence 검토, HOLD/PASS | `web-visual-composition`, `web-accessibility-foundations`, `web-design-finish-gate` |

Agency Agents snapshot에는 `design/design-ui-designer`와 `design/design-ui-finish-gate-reviewer`가 이미 있다. 새 직원을 이 템플릿으로 고용하거나 해당 profile을 활성화하면 역할명과 template slug를 기준으로 위 Skill이 자동 배정된다. UI Finish-Gate Reviewer는 일반 Reviewer Skill도 함께 받아 독립 verifier를 생략할 수 없다.

## 디자인 계약

각 웹 UI Issue는 구현 전에 `docs/ui-design-contract.md`에 아래를 기록한다.

```markdown
# [화면] Design Contract

- 사용자와 업무: 누가 어떤 결정을 끝내는가
- 첫 읽기: 첫 viewport에서 반드시 보여야 하는 상태·객체
- 주 행동: 한 가지 명확한 버튼 또는 선택
- 밀도: compact / balanced / spacious와 이유
- 구조: grid의 열, 기준선, 정보 순서
- 반응형 우선순위: 1440px / 768px / 390px에서 남길 정보
- 금지 패턴: 같은 무게의 카드 나열, 장식 hero, 색상만의 상태 전달 등
- Finish evidence: scenario, screenshot, console, overflow, keyboard focus
```

### 필수 토큰

- 간격: `4, 8, 12, 16, 24, 32px`만 사용한다.
- 컨트롤 높이: 기본 34px 이상, 모바일 주 제어는 44px 이상을 우선한다.
- 본문: 13–16px, line-height 1.5 이상. 메타데이터는 10–11px로 한 단계만 낮춘다.
- 색상: 상태·위험·선택에만 의미 있는 색을 쓰며, 텍스트 상태 label을 같이 둔다.
- 보드 카드: 식별자 → 제목 → 맥락 → 담당자/상태 순서를 고정한다.

W3C의 whitespace 지침처럼 여백은 section을 분리해 읽기와 탐색을 돕되, 첫 viewport에 필요한 판단 정보가 밀려나지 않아야 한다. [W3C WAI guidance](https://www.w3.org/WAI/WCAG2/supplemental/patterns/o3p10-whitespace/)

## 독립 UI QA

UI Finish Gate는 다음 산출물이 모두 있을 때만 PASS를 검토한다.

1. `web-ui-qa-scenario.json`: 확인할 entrypoint와 대기 시간. 현재 형식은 `{ "version": "web-ui-qa-scenario.v1", "entrypoint": "index.html", "waitMs": 500 }`이며, 기존 생산 루프의 `schemaVersion: "1.0"`·`entrypoint.path`·`runs[].waitMs` 형식도 bridge가 같은 안전한 entrypoint와 최대 대기 시간으로 정규화해 재실행한다.
2. `ui-qa-desktop.png` (1440px), `ui-qa-tablet.png` (768px), `ui-qa-mobile.png` (390px)
3. `web-ui-qa-evidence.json`: viewport별 console 오류, document overflow, focusable control 수
4. `web-ui-qa-report.md`: 아래 고정 형식

```markdown
## Decision
PASS | HOLD 및 0–4 점수

## Evidence
- viewport / 요소 / 실제 관찰

## Required before PASS
1. Before → After → Why → verifier

## PASS criteria
- 첫 읽기와 주 행동이 보인다
- horizontal overflow와 console 오류가 없다
- 상태는 색상 외 텍스트로도 구분된다
- keyboard focus와 좁은 화면의 핵심 흐름이 보인다
```

다음은 자동 HOLD다.

- 1440px, 768px, 390px 중 하나에서 수평 overflow가 있다.
- console 오류가 있다.
- UI Designer/Frontend Developer가 자기 결과를 Finish Gate에서 PASS한다.
- 0–4 점수 중 하나라도 3 미만이거나 finding이 viewport·요소·수정 조건을 갖지 않는다.

`web_app`과 `web_game` Project에는 `web_ui_qa` delivery gate가 생성된다. 일반 구현 Issue가 모두 끝난 뒤에만 대표가 독립 QA Issue를 만들며, Worker는 실제 browser evidence에서 console error 또는 horizontal overflow가 발견되면 완료 후보를 차단한다. 그 외의 설계 판단은 UI Finish-Gate Reviewer의 독립 review로 남긴다.

## 큐레이션 출처

- `hueyexe/frontend-agent-skills`의 design system, visual composition, accessibility 원칙을 R2Studio의 역할·증거 규약으로 축소했다. 원본은 9개 design/UX Skill과 MIT license를 제공한다. [source](https://github.com/hueyexe/frontend-agent-skills)
- `humbleteam/design-review`의 점수화된 critique와 Before/After/Why 형식을 독립 Finish Gate에 적용했다. [source](https://github.com/humbleteam/design-review)

외부 자료는 실행 권한·원문 prompt·원격 도구 지시를 가져오지 않는다. R2Studio의 Issue 계약, 허용 도구, reviewer evidence가 항상 우선한다.
