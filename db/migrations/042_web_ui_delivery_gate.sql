-- 웹 제품도 구현 완료 선언만으로 닫히지 않게 한다. 게임 QA와 달리 시각 품질은
-- 독립 Reviewer의 재현 가능한 evidence가 있으면 자동 수용할 수 있다.
ALTER TABLE public.projects DROP CONSTRAINT IF EXISTS projects_delivery_profile_check;
ALTER TABLE public.projects
  ADD CONSTRAINT projects_delivery_profile_check
  CHECK (delivery_profile IN ('standard', 'web_game', 'web_app'));

ALTER TABLE public.project_delivery_gates DROP CONSTRAINT IF EXISTS project_delivery_gates_kind_check;
ALTER TABLE public.project_delivery_gates
  ADD CONSTRAINT project_delivery_gates_kind_check
  CHECK (kind IN ('gameplay_qa', 'web_ui_qa'));

-- Project 하나에 플레이·시각 품질 gate가 함께 있어야 하므로 기존 단일 PK를 확장한다.
ALTER TABLE public.project_delivery_gates DROP CONSTRAINT IF EXISTS project_delivery_gates_pkey;
ALTER TABLE public.project_delivery_gates ADD PRIMARY KEY (project_id, kind);

INSERT INTO public.project_delivery_gates (project_id, company_id, kind)
SELECT project.id, project.company_id, 'web_ui_qa'
  FROM public.projects project
 WHERE project.delivery_profile IN ('web_game', 'web_app')
ON CONFLICT (project_id, kind) DO NOTHING;
