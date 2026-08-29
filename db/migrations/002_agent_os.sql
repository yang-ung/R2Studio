ALTER TYPE task_status ADD VALUE IF NOT EXISTS 'needs_approval';
ALTER TYPE task_status ADD VALUE IF NOT EXISTS 'failed';

CREATE TABLE departments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  policy_markdown TEXT NOT NULL DEFAULT '',
  UNIQUE(company_id, slug)
);

ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS runtime_type TEXT NOT NULL DEFAULT 'deterministic' CHECK (runtime_type IN ('deterministic', 'openai_responses', 'codex_cli', 'http')),
  ADD COLUMN IF NOT EXISTS model TEXT,
  ADD COLUMN IF NOT EXISTS workspace_path TEXT,
  ADD COLUMN IF NOT EXISTS codex_home_path TEXT,
  ADD COLUMN IF NOT EXISTS max_runtime_seconds INTEGER NOT NULL DEFAULT 900 CHECK (max_runtime_seconds BETWEEN 30 AND 7200),
  ADD COLUMN IF NOT EXISTS max_monthly_cents INTEGER NOT NULL DEFAULT 5000 CHECK (max_monthly_cents >= 0),
  ADD COLUMN IF NOT EXISTS monthly_spend_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_spend_cents >= 0),
  ADD COLUMN IF NOT EXISTS allowed_tools JSONB NOT NULL DEFAULT '[]';

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS project_slug TEXT NOT NULL DEFAULT 'core',
  ADD COLUMN IF NOT EXISTS run_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS requires_review BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS requires_approval BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE wiki_pages
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'company' CHECK (scope IN ('company', 'department', 'agent', 'project')),
  ADD COLUMN IF NOT EXISTS scope_ref TEXT,
  ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS authority TEXT NOT NULL DEFAULT 'reference' CHECK (authority IN ('policy', 'decision', 'learned', 'reference')),
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'human' CHECK (source IN ('human', 'approved_agent', 'import'));

CREATE INDEX wiki_pages_selection_idx ON wiki_pages(company_id, status, scope, authority, updated_at DESC);
CREATE INDEX wiki_pages_tags_idx ON wiki_pages USING GIN(tags);

CREATE TABLE skills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  content_markdown TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('company', 'department', 'agent', 'project')),
  scope_ref TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  status proposal_status NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'human' CHECK (source IN ('human', 'approved_agent', 'import')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, slug, version)
);
CREATE TRIGGER skills_updated_at BEFORE UPDATE ON skills FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE agent_skill_assignments (
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  skill_id UUID NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  required BOOLEAN NOT NULL DEFAULT FALSE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY(agent_id, skill_id)
);

CREATE TABLE task_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_id UUID REFERENCES heartbeat_runs(id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  artifacts JSONB NOT NULL DEFAULT '[]',
  verification JSONB NOT NULL DEFAULT '[]',
  blockers JSONB NOT NULL DEFAULT '[]',
  next_action TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX task_checkpoints_task_idx ON task_checkpoints(task_id, created_at DESC);

CREATE TABLE approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  task_id UUID REFERENCES tasks(id) ON DELETE CASCADE,
  requested_by_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('external_action', 'budget_override', 'task_completion', 'skill_change')),
  payload JSONB NOT NULL,
  status proposal_status NOT NULL DEFAULT 'pending',
  decision_note TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX approvals_queue_idx ON approvals(company_id, status, created_at DESC);

CREATE TABLE agent_execution_locks (
  agent_id UUID PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES heartbeat_runs(id) ON DELETE CASCADE,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

INSERT INTO departments (id, company_id, slug, name, policy_markdown)
VALUES ('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000001', 'engineering', 'Engineering', '# Engineering Policy\n\n모든 변경은 검증 가능한 산출물과 리뷰를 거쳐야 한다.')
ON CONFLICT (company_id, slug) DO NOTHING;

UPDATE agents SET department_id = '00000000-0000-4000-8000-000000000101', runtime_type = CASE slug WHEN 'builder' THEN 'codex_cli' WHEN 'reviewer' THEN 'codex_cli' ELSE 'openai_responses' END, model = CASE slug WHEN 'cto' THEN 'gpt-5.6-terra' ELSE NULL END, allowed_tools = CASE slug WHEN 'builder' THEN '["filesystem", "git", "test"]'::jsonb WHEN 'reviewer' THEN '["filesystem", "git", "test"]'::jsonb ELSE '[]'::jsonb END
WHERE company_id = '00000000-0000-4000-8000-000000000001';

UPDATE wiki_pages SET authority = CASE category WHEN 'charter' THEN 'policy' WHEN 'policy' THEN 'policy' ELSE 'reference' END, scope = 'company', source = 'human';
