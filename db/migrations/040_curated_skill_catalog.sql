ALTER TABLE public.skills
  ADD COLUMN origin_name TEXT,
  ADD COLUMN origin_url TEXT,
  ADD COLUMN origin_revision TEXT,
  ADD COLUMN license_spdx TEXT,
  ADD COLUMN selection_reason TEXT,
  ADD COLUMN objective TEXT,
  ADD COLUMN acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN verification_plan JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN recommended_roles TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE public.skills
  ADD CONSTRAINT skills_acceptance_criteria_array_check CHECK (jsonb_typeof(acceptance_criteria) = 'array'),
  ADD CONSTRAINT skills_verification_plan_array_check CHECK (jsonb_typeof(verification_plan) = 'array'),
  ADD CONSTRAINT skills_import_provenance_check CHECK (
    source <> 'import' OR (
      origin_name IS NOT NULL AND char_length(origin_name) BETWEEN 2 AND 180 AND
      origin_url ~ '^https://github[.]com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/?$' AND
      origin_revision ~ '^[0-9a-f]{7,64}$' AND
      license_spdx IS NOT NULL
    )
  );

CREATE INDEX skills_origin_idx ON public.skills(company_id, source, origin_name, updated_at DESC);

ALTER TABLE public.projects
  ADD COLUMN game_engine_profile TEXT NOT NULL DEFAULT 'auto'
    CHECK (game_engine_profile IN ('auto', 'vanilla_canvas', 'phaser_2d', 'godot_2d', 'unity_3d'));

INSERT INTO public.skills (
  company_id, slug, title, description, content_markdown, scope, scope_ref, version, status, source,
  origin_name, origin_url, origin_revision, license_spdx, selection_reason, objective,
  acceptance_criteria, verification_plan, recommended_roles
)
VALUES
(
  '00000000-0000-4000-8000-000000000001', 'game-core-loop', '게임 핵심 재미 루프 설계',
  '게임 기획자가 플레이어의 반복 행동과 보상을 검증 가능한 가설로 만들기 위한 운영 스킬입니다.',
  E'# 적용 시점\n새 웹게임의 기획 착수, 핵심 재미가 불분명한 수정, 플레이테스트 후 방향 전환 때 사용한다.\n\n# 작업 절차\n1. 한 세션 안에서 플레이어가 반복할 행동·위험·보상을 한 문장씩 정의한다.\n2. 첫 60초 학습, 5분 세션 목표, 장기 해금 동기를 분리한다.\n3. 실패가 다음 시도를 더 잘하게 만드는 정보 또는 선택을 주는지 확인한다.\n4. 구현 가능한 메커닉만 Issue로 분해하고, 각 Issue에 관찰 가능한 수락 기준을 둔다.\n\n# 필수 산출물\n- `game-design.md`: 핵심 루프, 플레이어 가설, 실패·보상 구조\n- `gameplay-qa-scenario.json`: 핵심 루프를 실제로 재생하는 최소 입력 시나리오\n\n# 금지\n- 재미를 모델의 선언이나 장황한 장르 설명으로 판정하지 않는다.\n- 구현 범위 밖의 기능을 수락 기준에 섞지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'Donchitos/Claude-Code-Game-Studios', 'https://github.com/Donchitos/Claude-Code-Game-Studios', '984023ddac0d5e27624f2baacde6105e45de375f', 'MIT',
  '게임 기획·프로토타입·플레이테스트를 분리한 스튜디오 워크플로에서 핵심 루프 설계 절차를 재구성했다.',
  '플레이어가 이해하고 반복할 수 있는 핵심 재미 루프를 구현 가능한 업무로 만든다.',
  '["60초 안에 조작·목표·피드백을 설명하는 핵심 루프가 game-design.md에 있다.", "핵심 행동을 재현하는 browser QA 시나리오가 있다.", "각 기획 가설이 구현 Issue 또는 검증 항목에 연결된다."]'::jsonb,
  '["game-design.md의 핵심 루프와 Issue 수락 기준을 Reviewer가 대조한다.", "gameplay-qa-scenario.json을 host browser에서 실제 재생한다."]'::jsonb,
  ARRAY['Game Designer', 'Level Designer', 'Economy Designer']
),
(
  '00000000-0000-4000-8000-000000000001', 'game-balance-review', '게임 밸런스 가설 검토',
  '위험·보상·진행 수치를 설명 가능한 가설과 플레이 증거로 관리하는 게임 밸런싱 스킬입니다.',
  E'# 적용 시점\n점수·체력·적 등장·보상·난이도를 정하거나 플레이가 너무 쉽거나 어렵다는 관찰이 생길 때 사용한다.\n\n# 작업 절차\n1. 조정 대상과 플레이어 행동 변화를 한 번에 하나만 고른다.\n2. 시작값, 조정값, 기대 관찰값을 표로 기록한다.\n3. 최소 세 번의 재현 시나리오에서 조작감·실패율·회복 가능성을 관찰한다.\n4. 숫자를 바꾼 이유와 되돌릴 조건을 `balance-notes.md`에 남긴다.\n\n# 필수 산출물\n- `balance-notes.md`: 가설, 값, 관찰, 다음 조정\n\n# 금지\n- 근거 없는 난수 조정이나 “더 재밌어 보임”을 결론으로 쓰지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'Donchitos/Claude-Code-Game-Studios', 'https://github.com/Donchitos/Claude-Code-Game-Studios', '984023ddac0d5e27624f2baacde6105e45de375f', 'MIT',
  'balance-check 워크플로를 R2Studio의 실제 플레이 증거·checkpoint 규약에 맞게 축소했다.',
  '난이도와 보상 수치를 재현 가능한 관찰로 조정한다.',
  '["조정 전후 값과 기대 관찰값이 balance-notes.md에 있다.", "최소 세 재현 시나리오의 관찰이 기록돼 있다.", "되돌릴 조건과 다음 검증이 명시돼 있다."]'::jsonb,
  '["Reviewer가 수치 변경과 balance-notes.md를 대조한다.", "QA가 지정 시나리오를 재생하고 관찰을 기록한다."]'::jsonb,
  ARRAY['Game Designer', 'Economy Designer', 'Level Designer']
),
(
  '00000000-0000-4000-8000-000000000001', 'game-playtest-evidence', '게임 플레이테스트 증거',
  '실제 조작·오류·재미 관찰을 분리해 게임 QA 보고서로 남기는 스킬입니다.',
  E'# 적용 시점\n기능 구현 후, 난이도 또는 조작감 변경 후, 출시 수용 전 사용한다.\n\n# 작업 절차\n1. 실제 입력 순서만 담은 `gameplay-qa-scenario.json`을 준비한다.\n2. host browser에서 시나리오를 실행해 screenshot과 console 오류를 수집한다.\n3. 조작 반응, 목표 이해, 반복 동기, 불공정함을 관찰과 해석으로 분리해 쓴다.\n4. 재현 가능한 결함은 입력·기대·실제 결과로 적고 후속 Issue로 넘긴다.\n\n# 필수 산출물\n- `gameplay-qa-evidence.json`\n- `gameplay-qa-screenshot.png`\n- `gameplay-qa-report.md`\n\n# 금지\n- 브라우저 증거 없이 보고서만으로 QA를 통과시키지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'Donchitos/Claude-Code-Game-Studios', 'https://github.com/Donchitos/Claude-Code-Game-Studios', '984023ddac0d5e27624f2baacde6105e45de375f', 'MIT',
  'playtest-report와 qa-plan의 산출물 형식을 기존 browser evidence gate에 맞춰 재구성했다.',
  '플레이 가능성과 재미 가설을 실제 브라우저 관찰로 검증한다.',
  '["정해진 scenario, evidence JSON, screenshot, Markdown 보고서가 모두 존재한다.", "browser console 오류가 없다.", "결함은 재현 절차와 후속 판단을 가진다."]'::jsonb,
  '["host browser Playwright 실행과 artifact verifier를 모두 통과한다.", "Reviewer가 보고서의 관찰을 evidence hash와 대조한다."]'::jsonb,
  ARRAY['Game Designer', 'QA Engineer', 'Tester', 'Reviewer']
),
(
  '00000000-0000-4000-8000-000000000001', 'game-prototype-delivery', '게임 프로토타입 납품',
  '기획 가설을 가장 작은 플레이 가능한 HTML/TypeScript 산출물로 바꾸는 구현 스킬입니다.',
  E'# 적용 시점\n핵심 루프를 처음 구현하거나, 새 메커닉을 검증할 때 사용한다.\n\n# 작업 절차\n1. 구현할 가설 하나와 범위 밖 항목을 `implementation.md`에 고정한다.\n2. 입력, 게임 상태, 렌더링, 피드백을 분리해 최소 변경으로 구현한다.\n3. 시작·입력·실패·재시작 경로를 자동 시나리오로 검증한다.\n4. 실패하면 기능을 더하지 말고 재현 가능한 결함부터 고친다.\n\n# 필수 산출물\n- `index.html`\n- `game.js` 또는 TypeScript 빌드 산출물\n- `implementation.md`\n\n# 금지\n- 설명 문서만 만들고 플레이 가능한 진입점을 남기지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'Donchitos/Claude-Code-Game-Studios', 'https://github.com/Donchitos/Claude-Code-Game-Studios', '984023ddac0d5e27624f2baacde6105e45de375f', 'MIT',
  'prototype·dev-story 워크플로를 R2Studio의 file verifier와 browser QA에 맞게 축소했다.',
  '하나의 핵심 메커닉을 실제 플레이 가능한 프로토타입으로 납품한다.',
  '["브라우저 진입점과 게임 동작 파일이 존재한다.", "implementation.md가 구현 범위·조작·검증·제한을 설명한다.", "핵심 입력 시나리오가 실제로 동작한다."]'::jsonb,
  '["workspace.file.v1로 세 산출물을 확인한다.", "browser QA가 시작·입력·실패·재시작을 실행한다."]'::jsonb,
  ARRAY['Gameplay Developer', 'Game Developer', 'Builder']
),
(
  '00000000-0000-4000-8000-000000000001', 'game-engine-decision', '프로젝트별 게임 엔진 결정',
  '게임 목표·배포 대상·QA 가능성에 맞춰 Canvas, Phaser, Godot, Unity 중 하나를 선택하는 기술 결정 스킬입니다.',
  E'# 적용 시점\n새 게임 프로젝트 시작 시와 플랫폼 또는 렌더링 요구가 달라질 때 사용한다.\n\n# 결정 규칙\n- 작은 2D 퍼즐·카드·텍스트 중심 게임: `vanilla_canvas`\n- 2D 웹게임, 장면·입력·물리·모바일 브라우저 요구: `phaser_2d`\n- 2D/경량 3D를 데스크톱·모바일로 내보낼 필요: `godot_2d`\n- 대규모 3D와 별도 빌드·에셋 파이프라인이 준비된 경우: `unity_3d`\n\n# 필수 산출물\n- `docs/game-technical-plan.md`: 선택, 대안, QA 방식, 성능 예산, 되돌릴 조건\n\n# 금지\n- 유행이나 개인 선호만으로 엔진을 선택하지 않는다.\n- 프로젝트가 웹게임인데 Godot C# 웹 내보내기를 선택하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'R2Studio 엔진 큐레이션', 'https://github.com/photonstorm/phaser', '02d8931b626d9764c133cbb3fbf99966c03c757c', 'MIT',
  'Phaser의 브라우저 2D 적합성과 Godot의 CLI·다중 플랫폼 장점을 프로젝트별 선택 규칙으로 정리했다.',
  '프로젝트에 맞는 엔진과 검증 방법을 선택해 구현·QA의 기술 전제를 통일한다.',
  '["engine profile과 선택 근거가 technical plan에 있다.", "대안과 선택하지 않은 이유가 있다.", "선택한 엔진에 맞는 build·browser·성능 verifier가 연결된다."]'::jsonb,
  '["Reviewer가 목표·플랫폼·technical plan의 선택 근거를 대조한다.", "프로젝트 pipeline의 QA 방식이 engine profile과 일치하는지 확인한다."]'::jsonb,
  ARRAY['Game Designer', 'Gameplay Developer', 'Technical Artist', 'Executive']
),
(
  '00000000-0000-4000-8000-000000000001', 'game-art-direction', '게임 아트 방향과 에셋 규격',
  '게임의 시각 언어와 에셋 제약을 구현 가능한 규격으로 고정하는 기술 아트 스킬입니다.',
  E'# 적용 시점\n새 아트 스타일을 정하거나 에셋이 늘어나기 전에 사용한다.\n\n# 작업 절차\n1. 색상, 실루엣, UI 대비, 피드백 우선순위를 한 페이지 아트 브리프로 정한다.\n2. 스프라이트 크기, 투명 배경, 파일명, 최대 용량을 에셋 규격으로 정한다.\n3. 게임 상태가 색만으로 전달되지 않는지 확인한다.\n4. 화면 캡처로 읽기성·시각적 우선순위를 검토한다.\n\n# 필수 산출물\n- `art-direction.md`\n- `asset-spec.md`\n\n# 금지\n- 저작권이나 출처가 불명확한 에셋을 산출물에 포함하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'Donchitos/Claude-Code-Game-Studios', 'https://github.com/Donchitos/Claude-Code-Game-Studios', '984023ddac0d5e27624f2baacde6105e45de375f', 'MIT',
  'art-bible·asset-spec 절차를 웹게임 에셋과 접근성 기준에 맞춰 재구성했다.',
  '시각 품질을 기능 구현과 성능 예산 안에서 일관되게 유지한다.',
  '["아트 방향과 에셋 규격 문서가 존재한다.", "핵심 상태가 색상 외 신호로도 구분된다.", "화면 캡처 검토 근거가 있다."]'::jsonb,
  '["Reviewer가 screenshot과 art-direction.md의 대비·우선순위를 대조한다.", "asset audit으로 규격 위반 파일을 확인한다."]'::jsonb,
  ARRAY['Technical Artist', 'Game Designer', 'UI Designer']
),
(
  '00000000-0000-4000-8000-000000000001', 'game-performance-budget', '게임 성능 예산',
  '프레임 시간·초기 로딩·에셋 크기를 측정 가능한 예산으로 관리하는 스킬입니다.',
  E'# 적용 시점\n시각 효과, 에셋, 엔진 의존성을 추가하거나 저사양 브라우저 대응이 필요할 때 사용한다.\n\n# 작업 절차\n1. 목표 기기와 frame time, 초기 로드 시간, 번들·에셋 용량 예산을 정한다.\n2. 가장 비싼 장면과 입력 시나리오를 하나씩 측정한다.\n3. 효과·텍스처·객체 생성을 한 번에 하나만 조정한다.\n4. 측정 전후 수치와 품질 손실을 기록한다.\n\n# 필수 산출물\n- `performance-budget.md`\n\n# 금지\n- 측정 없이 최적화했다고 보고하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'Donchitos/Claude-Code-Game-Studios', 'https://github.com/Donchitos/Claude-Code-Game-Studios', '984023ddac0d5e27624f2baacde6105e45de375f', 'MIT',
  'perf-profile 워크플로를 현재 browser QA와 프로젝트 문서에 맞춰 재구성했다.',
  '성능 저하를 기능 추가 이전에 수치로 발견하고 예산 안에서 조정한다.',
  '["대상 환경과 세 종류 이상의 성능 예산이 문서화돼 있다.", "측정 시나리오와 전후 수치가 기록돼 있다.", "초과 시 완화 또는 rollback 조건이 있다."]'::jsonb,
  '["QA가 지정 장면의 browser 실행을 재현한다.", "Reviewer가 성능 보고의 수치와 실행 조건을 대조한다."]'::jsonb,
  ARRAY['Technical Artist', 'Gameplay Developer', 'Game Audio Engineer']
),
(
  '00000000-0000-4000-8000-000000000001', 'engineering-spec-driven-delivery', '명세 기반 업무 분해',
  '모호한 요청을 범위·수락 기준·검증·중단 조건이 있는 Issue로 바꾸는 공통 엔지니어링 스킬입니다.',
  E'# 적용 시점\n대표가 자연어 목표를 Issue로 분해하거나 구현자가 큰 변경을 시작하기 전에 사용한다.\n\n# 작업 절차\n1. 사용자 가치와 변경하지 않을 범위를 분리한다.\n2. 수락 기준마다 독립 verifier 또는 사람 이관 기준을 붙인다.\n3. 가장 작은 수직 슬라이스부터 Issue를 만들고 의존성을 명시한다.\n4. 예산·실패·외부 결정의 stop condition을 실행 계약에 넣는다.\n\n# 필수 산출물\n- Issue 설명, 구조화 acceptance criteria, execution contract\n\n# 금지\n- “잘 만들기”, “완성하기”처럼 판정할 수 없는 기준을 등록하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'addyosmani/agent-skills', 'https://github.com/addyosmani/agent-skills', 'd2c37ef6225dd8726cdd369a8030307f48592d26', 'MIT',
  'spec-driven-development와 planning-and-task-breakdown을 R2Studio Issue 계약으로 재구성했다.',
  '모든 실행 업무를 검증 가능한 작은 Issue와 명시적 중단 조건으로 바꾼다.',
  '["각 Issue가 scope, 수락 기준, verifier, 예산, escalation을 가진다.", "각 수락 기준이 PASS/FAIL 또는 사람 이관으로 판정된다.", "선행 Issue와 후속 Issue의 의존성이 명시된다."]'::jsonb,
  '["API schema가 execution contract와 criteria를 검증한다.", "Reviewer가 Issue와 Goal 수락 기준의 대응을 대조한다."]'::jsonb,
  ARRAY['Executive', 'Project Manager', 'Gameplay Developer', 'Builder']
),
(
  '00000000-0000-4000-8000-000000000001', 'engineering-incremental-delivery', '점진 구현과 회귀 방지',
  '한 번의 실행에서 최소 변경·관찰·검증을 완료하도록 구현 작업을 제한하는 공통 스킬입니다.',
  E'# 적용 시점\n파일 변경이 필요한 모든 Builder Issue에 사용한다.\n\n# 작업 절차\n1. 미충족 수락 기준 하나만 선택한다.\n2. 현재 상태를 읽고 최소 변경을 수행한다.\n3. 변경에 맞는 테스트·빌드·브라우저 관찰을 실행한다.\n4. 산출물, 검증, 제한, 다음 행동을 checkpoint에 남긴다.\n\n# 금지\n- 검증 실패 상태에서 무관한 기능을 추가하지 않는다.\n- 모델의 자기평가를 완료 근거로 사용하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'addyosmani/agent-skills', 'https://github.com/addyosmani/agent-skills', 'd2c37ef6225dd8726cdd369a8030307f48592d26', 'MIT',
  'incremental-implementation과 test-driven-development의 반복 규칙을 R2Studio checkpoint 규약에 맞췄다.',
  '작은 변경과 독립 검증을 반복해 회귀와 무근거 완료를 막는다.',
  '["한 checkpoint가 하나의 미충족 수락 기준을 대상으로 한다.", "변경 뒤 관련 verifier 결과가 있다.", "실패 시 원인·rollback·다음 행동이 분리돼 있다."]'::jsonb,
  '["등록 verifier batch와 checkpoint artifact를 함께 확인한다.", "Reviewer가 변경 범위와 수락 기준을 대조한다."]'::jsonb,
  ARRAY['Gameplay Developer', 'Builder']
),
(
  '00000000-0000-4000-8000-000000000001', 'engineering-browser-evidence', '브라우저 실행 증거',
  'UI·웹게임 기능을 실제 브라우저 입력과 콘솔 상태로 검증하는 공통 스킬입니다.',
  E'# 적용 시점\n브라우저에서 동작하는 기능, UI, 게임 조작을 변경했을 때 사용한다.\n\n# 작업 절차\n1. 재현 가능한 입력 choreography와 기대 관찰값을 정한다.\n2. 실제 브라우저에서 실행하고 screenshot과 console 상태를 수집한다.\n3. 오류가 있으면 통과시키지 않고 가장 짧은 재현 절차를 남긴다.\n4. 관찰값을 기능 수락 기준과 연결한다.\n\n# 금지\n- 정적 코드 읽기 또는 임의 screenshot 하나로 상호작용 품질을 판정하지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'addyosmani/agent-skills', 'https://github.com/addyosmani/agent-skills', 'd2c37ef6225dd8726cdd369a8030307f48592d26', 'MIT',
  'browser-testing-with-devtools를 host browser evidence·console fail-closed 정책에 맞게 재구성했다.',
  '브라우저 상호작용을 실제 입력·오류·화면 증거로 검증한다.',
  '["입력 시나리오와 기대 관찰이 있다.", "실제 screenshot과 console 오류 상태가 저장된다.", "오류가 있으면 PASS가 아닌 blocker 또는 결함으로 기록된다."]'::jsonb,
  '["host browser 실행이 evidence JSON과 screenshot hash를 만든다.", "artifact verifier가 evidence·screenshot 존재를 확인한다."]'::jsonb,
  ARRAY['QA Engineer', 'Tester', 'Reviewer', 'Gameplay Developer']
),
(
  '00000000-0000-4000-8000-000000000001', 'engineering-review-gate', '독립 검토 게이트',
  '명세·변경·실행 증거를 작성자와 분리된 관점에서 검토하는 품질 게이트 스킬입니다.',
  E'# 적용 시점\nIssue가 수락 기준을 충족했다고 주장하기 전과 중요한 설계 변경 뒤 사용한다.\n\n# 작업 절차\n1. 요구사항과 수락 기준을 먼저 읽고, 구현 결과는 나중에 본다.\n2. 각 기준을 산출물·테스트·브라우저 증거와 독립적으로 연결한다.\n3. 누락, 회귀, 과도한 범위, 재현 불가한 주장을 구분한다.\n4. PASS, 수정 요청, 사람 이관 중 하나를 근거와 함께 남긴다.\n\n# 금지\n- 작성자의 설명이나 checkpoint만으로 통과시키지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'mattpocock/skills', 'https://github.com/mattpocock/skills', '6654f6b60cd9d5be8b54c6fafe44346dabeb3b76', 'MIT',
  'code-review와 to-spec의 독립 대조 원칙을 R2Studio Reviewer verifier gate에 맞춰 재구성했다.',
  '완료 주장과 실제 수락 근거를 분리해 독립 검토한다.',
  '["모든 수락 기준이 별도 evidence와 연결된다.", "작성자와 다른 Reviewer verifier run이 존재한다.", "판정·근거·알려진 제한이 Markdown comment에 남는다."]'::jsonb,
  '["Reviewer verifier batch가 Builder의 pin된 target에서 재실행된다.", "review action이 현재 criteria·contract·provenance를 다시 확인한다."]'::jsonb,
  ARRAY['Reviewer', 'QA Engineer', 'Executive']
),
(
  '00000000-0000-4000-8000-000000000001', 'engineering-debug-recovery', '결함 진단과 복구',
  '오류를 재현·분류·최소 수정·회귀 검증으로 처리하는 공통 복구 스킬입니다.',
  E'# 적용 시점\n테스트·빌드·브라우저 실행이 실패하거나 같은 실패가 반복될 때 사용한다.\n\n# 작업 절차\n1. 오류 메시지, 입력, 환경, 기대·실제 결과를 최소 재현으로 고정한다.\n2. 원인을 계약·환경·코드·데이터로 분류한다.\n3. 한 가설만 바꾸고 동일 재현 절차를 다시 실행한다.\n4. 수정 뒤 회귀 verifier를 실행하고 같은 failure fingerprint가 사라졌는지 기록한다.\n\n# 금지\n- 원인 확인 없이 재시도 횟수만 늘리지 않는다.',
  'company', NULL, 1, 'approved', 'import',
  'addyosmani/agent-skills', 'https://github.com/addyosmani/agent-skills', 'd2c37ef6225dd8726cdd369a8030307f48592d26', 'MIT',
  'debugging-and-error-recovery를 R2Studio의 failure fingerprint와 stop condition에 맞게 재구성했다.',
  '반복 실패를 근거 있는 최소 복구 작업으로 전환한다.',
  '["최소 재현과 failure class가 checkpoint에 있다.", "한 번에 하나의 원인 가설만 검증한다.", "수정 후 같은 verifier 또는 browser scenario가 재실행된다."]'::jsonb,
  '["동일 failure fingerprint가 해소됐는지 Worker 기록을 비교한다.", "Reviewer가 재현 절차와 회귀 결과를 대조한다."]'::jsonb,
  ARRAY['Gameplay Developer', 'Builder', 'QA Engineer', 'Reviewer']
)
ON CONFLICT (company_id, slug, version) DO NOTHING;

INSERT INTO public.agent_skill_assignments (agent_id, skill_id, required, enabled)
SELECT agent.id, skill.id, FALSE, TRUE
FROM public.agents AS agent
JOIN public.skills AS skill
  ON skill.company_id = agent.company_id
  AND skill.status = 'approved'
  AND skill.slug = ANY (
    CASE
      WHEN agent.role ILIKE '%game designer%' OR agent.role ILIKE '%게임 기획%' OR agent.role ILIKE '%level designer%' OR agent.role ILIKE '%economy designer%'
        THEN ARRAY['game-core-loop', 'game-balance-review', 'game-playtest-evidence', 'game-engine-decision']
      WHEN agent.role ILIKE '%technical artist%' OR agent.role ILIKE '%기술 아티스트%'
        THEN ARRAY['game-art-direction', 'game-performance-budget', 'game-engine-decision']
      WHEN agent.role ILIKE '%game developer%' OR agent.role ILIKE '%gameplay developer%' OR agent.role ILIKE '%게임 개발%' OR agent.role ILIKE '%builder%'
        THEN ARRAY['game-prototype-delivery', 'engineering-spec-driven-delivery', 'engineering-incremental-delivery', 'engineering-debug-recovery', 'game-engine-decision']
      WHEN agent.role ILIKE '%reviewer%' OR agent.role ILIKE '%qa%' OR agent.role ILIKE '%test%' OR agent.role ILIKE '%검증%'
        THEN ARRAY['engineering-review-gate', 'engineering-browser-evidence', 'game-playtest-evidence', 'engineering-debug-recovery']
      WHEN agent.role ILIKE '%대표%' OR agent.role ILIKE '%executive%' OR agent.role ILIKE '%cto%'
        THEN ARRAY['engineering-spec-driven-delivery', 'game-engine-decision', 'engineering-review-gate']
      ELSE ARRAY[]::TEXT[]
    END
  )
ON CONFLICT (agent_id, skill_id) DO UPDATE SET enabled = TRUE;
