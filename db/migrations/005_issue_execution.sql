ALTER TABLE heartbeat_runs ADD COLUMN IF NOT EXISTS issue_id UUID REFERENCES issues(id) ON DELETE SET NULL;
CREATE INDEX heartbeat_runs_issue_idx ON heartbeat_runs(issue_id, started_at DESC);

CREATE TABLE issue_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_id UUID REFERENCES heartbeat_runs(id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  artifacts JSONB NOT NULL DEFAULT '[]',
  verification JSONB NOT NULL DEFAULT '[]',
  blockers JSONB NOT NULL DEFAULT '[]',
  next_action TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX issue_checkpoints_issue_idx ON issue_checkpoints(issue_id, created_at DESC);
