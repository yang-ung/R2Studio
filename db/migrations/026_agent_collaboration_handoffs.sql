CREATE TABLE agent_collaboration_handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  issue_id UUID NOT NULL,
  from_agent_id UUID NOT NULL,
  to_agent_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review', 'reuse', 'consultation')),
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 3 AND 2000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'completed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CHECK (from_agent_id <> to_agent_id),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  FOREIGN KEY (company_id, issue_id) REFERENCES issues(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, from_agent_id) REFERENCES agents(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, to_agent_id) REFERENCES agents(company_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_collaboration_handoffs_recipient_idx ON agent_collaboration_handoffs(company_id, to_agent_id, status, created_at DESC);
CREATE INDEX agent_collaboration_handoffs_issue_idx ON agent_collaboration_handoffs(company_id, issue_id, created_at DESC);
CREATE TRIGGER agent_collaboration_handoffs_updated_at BEFORE UPDATE ON agent_collaboration_handoffs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE ON public.agent_collaboration_handoffs TO r2studio_api;
GRANT SELECT ON public.agent_collaboration_handoffs TO r2studio_worker;
ALTER TABLE public.agent_collaboration_handoffs ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.agent_collaboration_handoffs FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_tenant_access_allowed(company_id))
  WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
