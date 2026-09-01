-- 공개 Skill은 권한이 아니라 검증 가능한 업무 절차로만 반입한다.
-- 이 migration은 디자인 담당자와 독립 finish gate를 함께 설치해 구현자가 자기 화면을 통과시키지 못하게 한다.
INSERT INTO public.skills (
  company_id, slug, title, description, content_markdown, scope, scope_ref, version, status, source,
  origin_name, origin_url, origin_revision, license_spdx, selection_reason, objective,
  acceptance_criteria, verification_plan, recommended_roles
)
VALUES
(
  '00000000-0000-4000-8000-000000000001', 'web-design-system', '웹 운영 화면 디자인 시스템',
  '업무 중심 웹 화면의 그리드, 여백, 타이포그래피, 컴포넌트 상태를 토큰으로 통일하는 디자인 Skill입니다.',
  E'# 적용 시점\n새 웹 화면을 만들기 전, 화면별 CSS가 흩어졌거나 행·열 정렬이 흔들릴 때 사용한다.\n\n# 작업 절차\n1. 사용자·첫 읽기 객체·주 행동을 한 문장씩 정한다.\n2. 4px 단위 토큰 위에 8px/12px/16px/24px/32px 간격만 선택해 여백을 정한다.\n3. 화면을 제목, 핵심 상태, 주 행동, 보조 정보 순서의 grid로 나눈다.\n4. 카드·버튼·입력·상태 badge의 높이와 padding을 같은 토큰으로 맞춘다.\n5. 좁은 화면에서는 담당자·상태·다음 행동을 남기고 보조 메타데이터를 접는다.\n\n# 필수 산출물\n- `docs/ui-design-contract.md`: 사용자, 첫 읽기, 주 행동, 밀도, grid, 금지 패턴\n- `docs/ui-tokens.md`: 색상, 간격, 타이포그래피, 상태 규칙\n\n# 금지\n- 모든 정보를 같은 크기의 카드로 나열하지 않는다.\n- 장식 목적의 hero, gradient, 과도한 radius를 추가하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'hueyexe/frontend-agent-skills', 'https://github.com/hueyexe/frontend-agent-skills', '2841c079dd8a9c634882227194dc42e25227710d', 'MIT',
  'design-system·information architecture·component 패턴을 업무 보드의 행·열 정렬과 반응형 정보 우선순위로 재구성했다.',
  '운영자가 첫 화면에서 업무 상태를 읽고 다음 행동을 선택할 수 있는 일관된 웹 디자인 시스템을 만든다.',
  '["ui-design-contract.md에 사용자·첫 읽기·주 행동·반응형 우선순위가 있다.", "간격과 컴포넌트 치수가 정해진 token scale로 설명된다.", "데스크톱·태블릿·모바일에서 수평 overflow 없이 핵심 행이 정렬된다."]'::jsonb,
  '["CSS token lint가 off-scale spacing과 임의 색상 drift를 검사한다.", "1440px·768px·390px screenshot에서 grid, overflow, 핵심 정보 보존을 확인한다."]'::jsonb,
  ARRAY['UI Designer', 'UX Architect', 'Frontend Developer']
),
(
  '00000000-0000-4000-8000-000000000001', 'web-visual-composition', '웹 정보 위계와 시각 구성',
  '중요 업무·상태·행동을 한 화면 안에서 구분 가능하게 배치하는 시각 구성 Skill입니다.',
  E'# 적용 시점\n업무 보드·상세 화면·설정 화면에서 무엇을 먼저 봐야 하는지 불분명하거나 콘텐츠가 길어질 때 사용한다.\n\n# 작업 절차\n1. 첫 viewport에서 읽어야 할 상태 하나와 행동 하나만 정한다.\n2. 제목, 상태, 담당자, 다음 행동을 같은 행의 기준선에 맞춘다.\n3. 본문은 13–16px, 보조 메타데이터는 11–12px로 분리하고 줄 간격을 유지한다.\n4. 색상은 상태와 위험 신호에만 사용하고, 보조 정보는 대비를 낮춘다.\n5. 길어진 설명은 상세 화면으로 보내고 보드에는 식별자·요약·담당자만 남긴다.\n\n# 필수 산출물\n- `docs/ui-design-contract.md`의 hierarchy·금지 패턴 섹션\n- 화면별 desktop/mobile screenshot\n\n# 금지\n- 동일한 시각 무게의 카드 그리드로 우선순위를 숨기지 않는다.\n- 색상만으로 상태를 전달하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'hueyexe/frontend-agent-skills', 'https://github.com/hueyexe/frontend-agent-skills', '2841c079dd8a9c634882227194dc42e25227710d', 'MIT',
  'ui-visual-composition의 hierarchy·spacing·typography 원칙을 R2Studio의 Jira형 운영 보드에 맞췄다.',
  '업무 상태와 다음 행동의 우선순위를 시각적으로 분명하게 만든다.',
  '["첫 viewport에 업무 상태와 주 행동이 동시에 보인다.", "각 보드 카드가 식별자·제목·담당자·상태를 일정한 행 구조로 보인다.", "본문과 보조 정보의 글자 크기·대비·여백이 계층을 만든다."]'::jsonb,
  '["독립 Reviewer가 3개 viewport screenshot으로 baseline·행 정렬·정보 위계를 검토한다.", "keyboard focus와 상태 label이 색상 외 텍스트로 식별되는지 확인한다."]'::jsonb,
  ARRAY['UI Designer', 'UI Finish-Gate Reviewer', 'UX Architect', 'Frontend Developer']
),
(
  '00000000-0000-4000-8000-000000000001', 'web-accessibility-foundations', '웹 가독성·접근성 기반',
  '여백, 대비, 키보드 focus, 반응형 재배치를 함께 검사하는 웹 UI 품질 Skill입니다.',
  E'# 적용 시점\n웹 UI를 완료 후보로 올리기 전과 form·dialog·탭·보드를 변경한 뒤 사용한다.\n\n# 작업 절차\n1. 1440px, 768px, 390px에서 같은 업무 흐름을 캡처한다.\n2. 페이지와 주요 scroll container의 horizontal overflow를 검사한다.\n3. Tab 키로 주 행동, 탭, dialog 닫기, 입력 focus가 보이는지 확인한다.\n4. 본문 텍스트 대비 4.5:1, 큰 텍스트와 UI 경계 3:1을 목표로 확인한다.\n5. 실패는 viewport·요소·관찰·수정 요청으로 기록한다.\n\n# 필수 산출물\n- `ui-qa-scenarios.json`\n- `ui-qa-evidence.json`\n- `ui-qa-desktop.png`, `ui-qa-tablet.png`, `ui-qa-mobile.png`\n- `ui-qa-report.md`\n\n# 금지\n- screenshot 하나나 모델의 미적 판단만으로 PASS하지 않는다.\n- 화면을 단순히 세로 카드로 쌓아 desktop의 정보 우선순위를 잃지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'hueyexe/frontend-agent-skills', 'https://github.com/hueyexe/frontend-agent-skills', '2841c079dd8a9c634882227194dc42e25227710d', 'MIT',
  'accessibility-inclusive-design의 keyboard·semantic·resilient layout 원칙과 W3C whitespace 지침을 실행 증거 계약으로 바꿨다.',
  '가독성과 접근성을 실제 viewport·focus·overflow 증거로 검증한다.',
  '["세 viewport의 screenshot과 console 오류 상태가 저장된다.", "각 viewport에서 document와 주요 container의 horizontal overflow가 없다.", "주요 제어의 keyboard focus와 텍스트 상태 label이 관찰된다."]'::jsonb,
  '["browser QA가 각 viewport의 screenshot·scroll metrics·console 오류를 기록한다.", "Reviewer가 WCAG 대비·focus·상태 label 기준으로 PASS/HOLD를 판정한다."]'::jsonb,
  ARRAY['UI Designer', 'UI Finish-Gate Reviewer', 'QA Engineer', 'Frontend Developer']
),
(
  '00000000-0000-4000-8000-000000000001', 'web-design-finish-gate', '웹 디자인 독립 Finish Gate',
  '구현자와 분리된 UI reviewer가 화면 evidence를 점수와 HOLD/PASS 결정으로 바꾸는 Skill입니다.',
  E'# 적용 시점\n웹 UI Issue가 구현·기능 테스트를 마치고 검토로 넘어가기 전 사용한다.\n\n# 작업 절차\n1. `ui-design-contract.md`에서 사용자, 첫 읽기, 주 행동, 금지 패턴을 읽는다.\n2. 1440px·768px·390px screenshot과 overflow·console evidence를 먼저 확인한다.\n3. 제품 맥락, 위계, 행·열 정렬, 여백, 가독성, 상태, 반응형을 0–4로 각각 채점한다.\n4. 3점 미만 항목 또는 overflow·focus·console 오류는 HOLD로 판정한다.\n5. finding은 `Before → After → Why → viewport/요소` 형식으로 최대 여섯 건만 남긴다.\n\n# 필수 산출물\n- `ui-qa-report.md`의 `## Decision`, `## Evidence`, `## Required before PASS`, `## PASS criteria` 섹션\n\n# 금지\n- “깔끔하다”, “모던하다” 같은 근거 없는 평으로 통과시키지 않는다.\n- 작성자와 같은 직원이 자신의 UI Finish Gate를 PASS하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'humbleteam/design-review', 'https://github.com/humbleteam/design-review', 'e2bc40583741d387a13b0be35a4f406adf3f62d2', 'MIT',
  '점수화된 UX critique와 Before/After/Why 형식을 기존 Reviewer evidence gate에 결합했다.',
  '웹 UI의 완료 주장을 독립 reviewer의 관찰 가능한 HOLD/PASS 결정으로 바꾼다.',
  '["Reviewer와 구현자가 다른 Agent다.", "각 finding이 screenshot 또는 DOM 관찰과 viewport를 가진다.", "점수 3 미만, overflow, console 오류, focus 실패가 남으면 HOLD다."]'::jsonb,
  '["Reviewer verifier run과 ui-qa-report.md를 대조한다.", "Issue review는 모든 UI QA artifact와 PASS criteria가 충족된 뒤에만 승인한다."]'::jsonb,
  ARRAY['UI Finish-Gate Reviewer', 'Reviewer', 'QA Engineer']
)
ON CONFLICT (company_id, slug, version) DO NOTHING;

-- 기존 역할과 새로 생성되는 Agent 모두 동일한 큐레이션 규칙을 사용한다.
INSERT INTO public.agent_skill_assignments (agent_id, skill_id, required, enabled)
SELECT agent.id, skill.id, FALSE, TRUE
  FROM public.agents AS agent
  JOIN public.skills AS skill
    ON skill.company_id = agent.company_id
   AND skill.status = 'approved'
   AND skill.slug = ANY (
     CASE
       WHEN agent.role ILIKE '%ui finish%' OR agent.role ILIKE '%design reviewer%' OR agent.role ILIKE '%visual qa%' OR agent.role ILIKE '%디자인 qa%'
         THEN ARRAY['web-visual-composition', 'web-accessibility-foundations', 'web-design-finish-gate']
       WHEN agent.role ILIKE '%ui designer%' OR agent.role ILIKE '%ux architect%' OR agent.role ILIKE '%ux researcher%' OR agent.role ILIKE '%웹 디자인%' OR agent.role ILIKE '%ui 디자인%'
         THEN ARRAY['web-design-system', 'web-visual-composition', 'web-accessibility-foundations']
       ELSE ARRAY[]::TEXT[]
     END
   )
 WHERE agent.company_id = '00000000-0000-4000-8000-000000000001'
ON CONFLICT (agent_id, skill_id) DO UPDATE SET enabled = TRUE;
