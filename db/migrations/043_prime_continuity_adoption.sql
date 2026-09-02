-- Prime의 self-refine/A2A 개념을 실행 권한과 분리한다. 제안과 수신 확인은
-- evidence·tenant·human approval에 결속되며, Runtime이 활성 정책을 직접 바꾸지 못한다.
ALTER TABLE public.agent_collaboration_handoffs
  ADD CONSTRAINT agent_collaboration_handoffs_company_id_id_key UNIQUE (company_id, id);

CREATE TABLE learning_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  issue_id UUID NOT NULL,
  source_agent_id UUID,
  heartbeat_run_id UUID,
  verification_run_id UUID NOT NULL,
  execution_contract_revision INTEGER NOT NULL CHECK (execution_contract_revision >= 1),
  execution_contract_sha256 TEXT NOT NULL CHECK (execution_contract_sha256 ~ '^[0-9a-f]{64}$'),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('memory', 'prompt_profile', 'skill', 'subagent_spec')),
  scope TEXT NOT NULL CHECK (scope IN ('issue', 'project', 'company')),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 3 AND 180),
  rationale TEXT NOT NULL CHECK (char_length(rationale) BETWEEN 10 AND 5000),
  expected_outcome TEXT NOT NULL CHECK (char_length(expected_outcome) BETWEEN 10 AND 2000),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'rejected', 'rolled_back')),
  decision_note TEXT,
  decided_at TIMESTAMPTZ,
  decided_by_principal_id UUID REFERENCES auth_principals(id),
  rollback_of_id UUID REFERENCES learning_proposals(id),
  applied_target_id UUID,
  applied_revision INTEGER,
  rollback_state JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status IN ('approved', 'rejected', 'rolled_back')) = (decided_at IS NOT NULL)),
  FOREIGN KEY (company_id, issue_id) REFERENCES issues(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, source_agent_id) REFERENCES agents(company_id, id) ON DELETE SET NULL,
  FOREIGN KEY (company_id, heartbeat_run_id) REFERENCES heartbeat_runs(company_id, id) ON DELETE SET NULL,
  FOREIGN KEY (company_id, verification_run_id) REFERENCES issue_verification_runs(company_id, id) ON DELETE RESTRICT
);
CREATE INDEX learning_proposals_company_status_idx ON learning_proposals(company_id, status, created_at DESC);
CREATE INDEX learning_proposals_issue_idx ON learning_proposals(company_id, issue_id, created_at DESC);
CREATE TRIGGER learning_proposals_updated_at BEFORE UPDATE ON learning_proposals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE agent_subagent_specs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL,
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,80}$'),
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('approved', 'active', 'retired')),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 3 AND 180),
  instructions_markdown TEXT NOT NULL CHECK (char_length(instructions_markdown) BETWEEN 20 AND 50000),
  invocation_when TEXT NOT NULL CHECK (char_length(invocation_when) BETWEEN 10 AND 2000),
  content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  source_learning_proposal_id UUID UNIQUE REFERENCES learning_proposals(id) ON DELETE RESTRICT,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, agent_id, slug, version),
  UNIQUE(company_id, id)
);
CREATE UNIQUE INDEX agent_subagent_specs_one_active_idx ON agent_subagent_specs(agent_id, slug) WHERE status = 'active';
CREATE INDEX agent_subagent_specs_active_idx ON agent_subagent_specs(company_id, agent_id, status, slug, version DESC);

GRANT SELECT, INSERT, UPDATE ON public.agent_subagent_specs TO r2studio_api;
GRANT SELECT ON public.agent_subagent_specs TO r2studio_worker;
ALTER TABLE public.agent_subagent_specs ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.agent_subagent_specs FOR ALL TO r2studio_api, r2studio_worker USING (public.r2studio_tenant_access_allowed(company_id)) WITH CHECK (public.r2studio_tenant_access_allowed(company_id));

CREATE TABLE agent_inbox_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  handoff_id UUID NOT NULL,
  recipient_agent_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'acknowledged', 'acted', 'expired', 'cancelled')),
  status_version INTEGER NOT NULL DEFAULT 1 CHECK (status_version >= 1),
  delivered_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  acted_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, handoff_id),
  FOREIGN KEY (company_id, handoff_id) REFERENCES agent_collaboration_handoffs(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, recipient_agent_id) REFERENCES agents(company_id, id) ON DELETE CASCADE,
  CHECK ((status <> 'delivered' OR delivered_at IS NOT NULL) AND (status <> 'acknowledged' OR acknowledged_at IS NOT NULL) AND (status <> 'acted' OR acted_at IS NOT NULL))
);
CREATE INDEX agent_inbox_receipts_recipient_idx ON agent_inbox_receipts(company_id, recipient_agent_id, status, created_at DESC);
CREATE TRIGGER agent_inbox_receipts_updated_at BEFORE UPDATE ON agent_inbox_receipts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

GRANT SELECT, INSERT, UPDATE ON public.learning_proposals, public.agent_inbox_receipts TO r2studio_api;
GRANT SELECT, INSERT ON public.learning_proposals TO r2studio_worker;
GRANT SELECT, INSERT, UPDATE ON public.agent_inbox_receipts TO r2studio_worker;
ALTER TABLE public.learning_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_inbox_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.learning_proposals FOR ALL TO r2studio_api USING (public.r2studio_tenant_access_allowed(company_id)) WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
CREATE POLICY r2studio_worker_insert_learning_proposals ON public.learning_proposals FOR INSERT TO r2studio_worker WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
CREATE POLICY r2studio_tenant_isolation ON public.agent_inbox_receipts FOR ALL TO r2studio_api, r2studio_worker USING (public.r2studio_tenant_access_allowed(company_id)) WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
