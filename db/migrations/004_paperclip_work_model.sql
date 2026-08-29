CREATE TABLE goals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  parent_goal_id UUID REFERENCES goals(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'paused', 'achieved', 'cancelled')),
  owner_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  target_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER goals_updated_at BEFORE UPDATE ON goals FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX goals_company_status_idx ON goals(company_id, status, updated_at DESC);

CREATE TABLE projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  goal_id UUID REFERENCES goals(id) ON DELETE SET NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planned', 'active', 'paused', 'completed', 'cancelled')),
  workspace_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, slug)
);
CREATE TRIGGER projects_updated_at BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX projects_company_goal_idx ON projects(company_id, goal_id, status);

CREATE TABLE issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  goal_id UUID REFERENCES goals(id) ON DELETE SET NULL,
  parent_issue_id UUID REFERENCES issues(id) ON DELETE SET NULL,
  assignee_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  identifier TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  acceptance_criteria JSONB NOT NULL DEFAULT '[]',
  status task_status NOT NULL DEFAULT 'todo',
  priority SMALLINT NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  execution_lock_id UUID,
  status_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  UNIQUE(company_id, identifier)
);
CREATE TRIGGER issues_updated_at BEFORE UPDATE ON issues FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX issues_execution_idx ON issues(company_id, assignee_agent_id, status, priority, updated_at);
CREATE INDEX issues_tree_idx ON issues(parent_issue_id, status);

CREATE TABLE issue_dependencies (
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  blocker_issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(issue_id, blocker_issue_id),
  CHECK(issue_id <> blocker_issue_id)
);

CREATE TABLE issue_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('human', 'agent', 'system')),
  actor_id UUID,
  body_markdown TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE work_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  produced_by_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('file', 'url', 'commit', 'test_report', 'document', 'other')),
  title TEXT NOT NULL,
  reference TEXT NOT NULL,
  verification TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX work_products_issue_idx ON work_products(issue_id, created_at DESC);

CREATE TABLE activity_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  issue_id UUID REFERENCES issues(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('human', 'agent', 'system')),
  actor_id UUID,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX activity_events_company_created_idx ON activity_events(company_id, created_at DESC);
CREATE INDEX activity_events_issue_created_idx ON activity_events(issue_id, created_at DESC);

ALTER TABLE agents ADD COLUMN IF NOT EXISTS manager_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL;

INSERT INTO goals (id, company_id, title, description, status, owner_agent_id)
VALUES ('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000001', 'R2Studio AI 회사 운영', '검증 가능한 자율 AI 조직을 운영한다.', 'active', '00000000-0000-4000-8000-000000000011')
ON CONFLICT DO NOTHING;
INSERT INTO projects (id, company_id, goal_id, slug, name, description, status)
VALUES ('00000000-0000-4000-8000-000000000301', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 'core', 'Core Platform', 'R2Studio 제어 플레인', 'active')
ON CONFLICT (company_id, slug) DO NOTHING;
UPDATE agents SET manager_agent_id = CASE WHEN slug IN ('builder', 'reviewer') THEN '00000000-0000-4000-8000-000000000011'::uuid ELSE NULL END WHERE company_id = '00000000-0000-4000-8000-000000000001'::uuid;
