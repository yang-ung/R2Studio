-- 게임처럼 체험 품질이 제품 완료의 일부인 Project는 파일 존재 여부만으로 닫지 않는다.
-- delivery_profile은 Project 생성 시점에 고정하며, gate 상태는 대표 Worker와 사용자 승인만 전이한다.
ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS delivery_profile TEXT NOT NULL DEFAULT 'standard'
  CHECK (delivery_profile IN ('standard', 'web_game'));

CREATE TABLE project_delivery_gates (
  project_id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('gameplay_qa')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'needs_approval', 'passed', 'blocked')),
  qa_issue_id UUID,
  decision_note TEXT,
  decided_by_actor_id UUID,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT project_delivery_gates_company_project_fkey
    FOREIGN KEY (company_id, project_id) REFERENCES public.projects(company_id, id) ON DELETE CASCADE,
  CONSTRAINT project_delivery_gates_company_issue_fkey
    FOREIGN KEY (company_id, qa_issue_id) REFERENCES public.issues(company_id, id) ON DELETE SET NULL,
  CONSTRAINT project_delivery_gates_decision_check CHECK (
    (status = 'passed' AND decision_note IS NOT NULL AND decided_at IS NOT NULL)
    OR status <> 'passed'
  )
);
CREATE INDEX project_delivery_gates_company_status_idx
  ON project_delivery_gates(company_id, status, updated_at ASC);
CREATE TRIGGER project_delivery_gates_updated_at
  BEFORE UPDATE ON project_delivery_gates FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 기존 게임 결과물은 새 게이트 바깥에 남지 않게 보수적으로 web_game으로 분류한다.
-- 이름/slug/설명에 게임 식별자가 없는 일반 Project는 자동으로 승격하지 않는다.
UPDATE public.projects
   SET delivery_profile = 'web_game'
 WHERE delivery_profile = 'standard'
   AND (slug ~* '(game|tetris|roguelite)' OR name ~* '(게임|테트리스|로그라이크|game)' OR description ~* '(게임|테트리스|로그라이크|game)');

INSERT INTO project_delivery_gates (project_id, company_id, kind)
SELECT project.id, project.company_id, 'gameplay_qa'
  FROM public.projects project
 WHERE project.delivery_profile = 'web_game'
ON CONFLICT (project_id) DO NOTHING;

GRANT SELECT, INSERT, UPDATE ON public.project_delivery_gates TO r2studio_api;
GRANT SELECT, UPDATE ON public.project_delivery_gates TO r2studio_worker;
ALTER TABLE public.project_delivery_gates ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.project_delivery_gates FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_tenant_access_allowed(company_id))
  WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
