-- 협업 요청을 단순 전달이 아닌, 재검토 가능한 회의 단위로 남긴다.
CREATE TABLE agent_meetings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  issue_id UUID NOT NULL,
  executive_agent_id UUID NOT NULL,
  agenda TEXT NOT NULL CHECK (char_length(agenda) BETWEEN 3 AND 4000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'decided', 'needs_approval', 'cancelled')),
  decision_markdown TEXT,
  decision_reason TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'decided') = (decided_at IS NOT NULL)),
  FOREIGN KEY (company_id, issue_id) REFERENCES issues(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, executive_agent_id) REFERENCES agents(company_id, id) ON DELETE RESTRICT
);
CREATE INDEX agent_meetings_issue_idx ON agent_meetings(company_id, issue_id, created_at DESC);
CREATE TRIGGER agent_meetings_updated_at BEFORE UPDATE ON agent_meetings FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE agent_meeting_contributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id UUID NOT NULL REFERENCES agent_meetings(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('proposal', 'review', 'objection', 'recommendation')),
  body_markdown TEXT NOT NULL CHECK (char_length(body_markdown) BETWEEN 3 AND 12000),
  confidence SMALLINT NOT NULL DEFAULT 50 CHECK (confidence BETWEEN 0 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, agent_id) REFERENCES agents(company_id, id) ON DELETE RESTRICT
);
CREATE INDEX agent_meeting_contributions_meeting_idx ON agent_meeting_contributions(meeting_id, created_at ASC);

ALTER TABLE agent_collaboration_handoffs ADD COLUMN meeting_id UUID REFERENCES agent_meetings(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX agent_collaboration_handoffs_meeting_id_unique ON agent_collaboration_handoffs(meeting_id) WHERE meeting_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON public.agent_meetings TO r2studio_api, r2studio_worker;
GRANT SELECT, INSERT ON public.agent_meeting_contributions TO r2studio_api, r2studio_worker;
ALTER TABLE public.agent_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_meeting_contributions ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.agent_meetings FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_tenant_access_allowed(company_id)) WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
CREATE POLICY r2studio_tenant_isolation ON public.agent_meeting_contributions FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_tenant_access_allowed(company_id)) WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
