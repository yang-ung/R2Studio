-- Agent 지식은 프로젝트(동일 repository) 소유로 기록하고, 저위험 학습은 즉시 재사용한다.
ALTER TABLE public.memory_proposals
  ADD COLUMN project_id UUID;
ALTER TABLE public.wiki_pages
  ADD COLUMN source_project_id UUID;

ALTER TABLE public.memory_proposals
  ADD CONSTRAINT memory_proposals_company_project_fkey
  FOREIGN KEY (company_id, project_id) REFERENCES public.projects(company_id, id) ON DELETE CASCADE;
ALTER TABLE public.wiki_pages
  ADD CONSTRAINT wiki_pages_company_source_project_fkey
  FOREIGN KEY (company_id, source_project_id) REFERENCES public.projects(company_id, id) ON DELETE CASCADE;

ALTER TABLE public.wiki_pages DROP CONSTRAINT wiki_pages_source_check;
ALTER TABLE public.wiki_pages
  ADD CONSTRAINT wiki_pages_source_check CHECK (source IN ('human', 'approved_agent', 'agent_autonomous', 'import'));

CREATE INDEX memory_proposals_project_status_idx ON public.memory_proposals(company_id, project_id, status, created_at DESC);
CREATE INDEX wiki_pages_project_selection_idx ON public.wiki_pages(company_id, source_project_id, status, updated_at DESC);

GRANT INSERT, UPDATE ON public.wiki_pages TO r2studio_worker;
